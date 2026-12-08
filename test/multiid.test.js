import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-multi-'))
delete process.env.DATABASE_URL
process.env.ENCRYPTION_KEY = 'test-key'
process.env.ADMIN_PASSWORD = 'letmein'
const { initStorage, kvGet, kvSet, encrypt } = await import('../src/storage.js')
const { AccountManager } = await import('../src/accounts.js')
const { JobEngine } = await import('../src/jobs.js')
const { createServer } = await import('../src/server.js')
const { handleCommand } = await import('../src/commands.js')
await initStorage()

const cookies = (id) => [{ key: 'c_user', value: id }, { key: 'xs', value: 'x' + id }, { key: 'datr', value: 'd' }]
const sent = [] // [accountId, thread, text]
const loginFn = (o, opts, cb) => {
  const uid = o.appState.find((c) => c.key === 'c_user').value
  cb(null, {
    getCurrentUserID: () => uid,
    getAppState: () => o.appState,
    listenMqtt: () => () => {},
    sendMessage: (text, thread, done) => (sent.push([uid, String(thread), text]), done(null, {})),
    getUserInfo: (id, done) => done(null, { [id]: { name: `Person ${id}` } }),
    getThreadList: (n, before, tags, done) => done(null, []),
  })
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms))
const FAR = () => Date.now() + 3_600_000

function newSystem() {
  const manager = new AccountManager({ loginFn, staggerMs: 0 })
  const engine = new JobEngine({ send: (t, x, a) => manager.send(a, t, x), listThreads: (a) => manager.listTargets(a) })
  manager.engine = engine
  return { manager, engine }
}

test('two accounts connect; each has its own login, name and welcome message', async () => {
  const { manager, engine } = newSystem()
  assert.equal((await manager.add(cookies('1001'))).isNew, true)
  assert.equal((await manager.add(cookies('1002'))).isNew, true)
  await wait(40)
  assert.deepEqual(manager.list().map((a) => [a.id, a.name, a.state]), [['1001', 'Person 1001', 'online'], ['1002', 'Person 1002', 'online']])
  assert.ok(sent.some(([a, t]) => a === '1001' && t === '1001')) // 1001 messaged its own inbox
  assert.ok(sent.some(([a, t]) => a === '1002' && t === '1002'))
  assert.equal((await manager.add(cookies('1001'))).isNew, false) // same account again = cookie refresh, not a 3rd account
  assert.equal(manager.list().length, 2)
  assert.deepEqual(manager.summary(), { total: 2, online: 2, state: 'online' })
  engine.shutdown()
})

test('the account limit is enforced', async () => {
  const manager = new AccountManager({ loginFn, staggerMs: 0, max: 2 })
  await manager.add(cookies('2001'))
  await manager.add(cookies('2002'))
  assert.match((await manager.add(cookies('2003'))).error, /up to 2 accounts/)
  assert.equal(manager.list().length, 2)
})

test('each account sees and controls only its own jobs; messages go out through the right account', async () => {
  const { manager, engine } = newSystem()
  await manager.add(cookies('3001'))
  await manager.add(cookies('3002'))
  const A = engine.forAccount('3001'), B = engine.forAccount('3002')
  await A.addConvo({ thread: '55', text: 'from A', delayMs: 3_600_000, startAt: FAR(), origin: '55' })
  await B.addConvo({ thread: '66', text: 'from B', delayMs: 3_600_000, startAt: FAR(), origin: '66' })
  assert.match(A.convoStatus({}), /from A/)
  assert.ok(!/from B/.test(A.convoStatus({})))
  assert.match(B.convoStatus({}), /from B/)
  // through the real command handler
  const out = []
  await handleCommand('+Convo Status', { threadID: '55', engine: A, reply: async (x) => out.push(x) })
  assert.ok(out[0].includes('from A') && !out[0].includes('from B'))
  assert.equal((await B.stopConvo('1')).length, 0) // convo 1 is A's: B cannot stop it
  assert.equal((await A.stopConvo('2')).length, 0) // convo 2 is B's: A cannot stop it
  assert.equal((await A.stopConvo('all')).length, 1) // "all" means all of A's
  assert.equal((await B.stopConvo('2')).length, 1)
  // sending: an account's job goes out through that account's login
  sent.length = 0
  await manager.send('3002', '77', 'hello via B')
  assert.deepEqual(sent.at(-1), ['3002', '77', 'hello via B'])
  engine.shutdown()
})

test('disconnecting an account deletes its cookies and jobs, and leaves the others alone', async () => {
  const { manager, engine } = newSystem()
  await manager.add(cookies('4001'))
  await manager.add(cookies('4002'))
  await engine.forAccount('4001').addConvo({ thread: '1', text: 'a', delayMs: 3_600_000, startAt: FAR(), origin: '1' })
  await engine.forAccount('4002').addConvo({ thread: '2', text: 'b', delayMs: 3_600_000, startAt: FAR(), origin: '2' })
  assert.ok(await kvGet('appstate:4001'))
  assert.equal(await manager.remove('4001'), true)
  assert.equal(await kvGet('appstate:4001'), null)
  assert.deepEqual(manager.list().map((a) => a.id), ['4002'])
  assert.equal(engine.forAccount('4001').convos.size, 0)
  assert.equal(engine.forAccount('4002').convos.size, 1)
  assert.equal(await manager.remove('4001'), false)
  engine.shutdown()
})

test('restart: accounts come back; the old single login becomes the first account with its prefix and jobs', async () => {
  await kvSet('accounts', '[]') // start from a clean list (earlier tests saved accounts)
  // what the one-account version left behind
  await kvSet('appstate', encrypt(JSON.stringify(cookies('5001'))))
  await kvSet('prefix', '.')
  const { manager, engine } = newSystem()
  await engine.addConvo({ thread: '9', text: 'old job', delayMs: 3_600_000, startAt: FAR(), origin: '9' }) // no owner yet
  await manager.start()
  for (let i = 0; i < 50 && manager.list()[0]?.state !== 'online'; i++) await wait(20)
  assert.deepEqual(manager.list().map((a) => [a.id, a.state]), [['5001', 'online']])
  assert.equal(await kvGet('appstate'), null) // moved
  assert.ok(await kvGet('appstate:5001'))
  assert.equal(manager.bots.get('5001').prefix, '.')
  assert.equal(engine.forAccount('5001').convos.size, 1) // the old job now belongs to it
  engine.shutdown()
  // a second start reads the saved list
  const again = newSystem()
  await again.manager.start()
  for (let i = 0; i < 50 && again.manager.list()[0]?.state !== 'online'; i++) await wait(20)
  assert.equal(again.manager.list()[0].id, '5001')
  assert.equal(again.manager.list()[0].name, 'Person 5001')
})

test('dashboard API: password needed for everything; add, list and disconnect by id', async () => {
  const { manager, engine } = newSystem()
  const server = createServer(manager)
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${server.address().port}`
  const post = async (p, body) => {
    const r = await fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    return [r.status, await r.json()]
  }
  try {
    assert.equal((await post('/api/session', {}))[0], 401)
    assert.equal((await post('/api/appstate', { password: 'nope', appstate: cookies('6001') }))[0], 401)
    assert.equal((await post('/api/disconnect', { password: 'nope', id: '6001' }))[0], 401)
    assert.equal(manager.list().length, 0) // nothing was added by the refused requests
    assert.ok(!(await (await fetch(base + '/api/status')).text()).includes('Person'))
    assert.equal((await fetch(base + '/health/bot')).status, 503) // no account yet

    let [code, body] = await post('/api/appstate', { password: 'letmein', appstate: cookies('6001') })
    assert.equal(code, 200)
    assert.equal(body.ok, true)
    ;[code, body] = await post('/api/appstate', { password: 'letmein', appstate: cookies('6002') })
    assert.equal(body.accounts.length, 2)
    await wait(40)
    ;[code, body] = await post('/api/session', { password: 'letmein' })
    assert.deepEqual(body.accounts.map((a) => a.name), ['Person 6001', 'Person 6002'])
    assert.equal((await fetch(base + '/health/bot')).status, 200)

    assert.equal((await post('/api/disconnect', { password: 'letmein' }))[0], 400) // two accounts: say which
    ;[code, body] = await post('/api/disconnect', { password: 'letmein', id: '6001' })
    assert.equal(code, 200)
    assert.deepEqual(body.accounts.map((a) => a.id), ['6002'])
    assert.equal((await post('/api/disconnect', { password: 'letmein', id: '6001' }))[0], 404)
  } finally {
    server.close()
    engine.shutdown()
  }
})
