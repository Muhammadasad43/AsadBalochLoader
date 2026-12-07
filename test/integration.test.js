import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-'))
process.env.DATA_DIR = dir
process.env.ADMIN_PASSWORD = 'letmein'
process.env.ENCRYPTION_KEY = 'unit-test-key'
process.env.MIN_DELAY_MS = '100'
delete process.env.DATABASE_URL

const { initStorage, kvGet } = await import('../src/storage.js')
const { Bot } = await import('../src/bot.js')
const { JobEngine } = await import('../src/jobs.js')
const { createServer } = await import('../src/server.js')
const { formatWhen } = await import('../src/time.js')

await initStorage()

const sent = []
let api
const loginFn = (creds, opts, cb) => {
  assert.equal(opts.selfListen, true, 'must listen to your own messages')
  api = {
    getCurrentUserID: () => '100001',
    getAppState: () => creds.appState,
    sendMessage: (text, thread, done) => { sent.push([String(thread), text]); done(null, {}) },
    getThreadList: (limit, before, tags, done) => {
      const all = {
        INBOX: [
          { threadID: 'GA', name: 'Cousins', isGroup: true, participantIDs: ['100001', '2', '3', '4'], timestamp: '300' },
          { threadID: 'PB', name: null, isGroup: false, participantIDs: ['100001', '77'], userInfo: [{ id: '100001', name: 'Me' }, { id: '77', name: 'Bilal' }], timestamp: '200' },
          { threadID: 'GC', name: 'Work', isGroup: true, participantIDs: ['100001', '5'], timestamp: '100' },
        ],
        ARCHIVED: [{ threadID: 'GD', name: 'Old gang', isGroup: true, participantIDs: ['100001', '8', '9'], timestamp: '50' }],
      }[tags[0]]
      // two chats per page, like a paged API
      const page = before ? all.filter((t) => Number(t.timestamp) < Number(before)) : all
      setTimeout(() => done(null, page.slice(0, 2)), 1)
    },
    listenMqtt: (h) => { api.handler = h; return () => {} },
  }
  setTimeout(() => cb(null, api), 5)
}
const bot = new Bot({ loginFn })
const engine = new JobEngine({ send: (t, x) => bot.send(t, x) })
bot.engine = engine
const server = createServer(bot)
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const base = `http://127.0.0.1:${server.address().port}`
const post = async (p, body) => { const r = await fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }); return [r.status, await r.json()] }
const wait = (ms) => new Promise((r) => setTimeout(r, ms))
const COOKIES = [
  { name: 'c_user', value: '100001' }, { name: 'xs', value: 'SECRET-XS-VALUE' }, { name: 'datr', value: 'abc' },
]
const own = (body, thread = 'G1') => api.handler(null, { type: 'message', senderID: '100001', threadID: thread, body, messageID: 'm' + Math.random() })
const lastTo = (thread) => [...sent].reverse().find((s) => s[0] === thread)?.[1]
// newest message to a thread matching a pattern (a running convo sends its own messages in between)
const newestMatch = (thread, re) => [...sent].reverse().find((s) => s[0] === thread && re.test(s[1]))?.[1] || ''

test.after(() => { engine.shutdown(); server.close() })

test('page and health', async () => {
  const html = await (await fetch(base + '/')).text()
  assert.match(html, /LowfixBaloch Nexus/); assert.match(html, /Paste your Appstate\.json/)
  assert.equal(await (await fetch(base + '/health')).text(), 'ok')
  assert.equal((await (await fetch(base + '/api/status')).json()).state, 'no-cookies')
  assert.equal((await fetch(base + '/assets/app.js')).status, 200)
})

test('cookie upload: password, validation, encryption, connected message', async () => {
  assert.equal((await post('/api/appstate', { password: 'wrong', appstate: COOKIES }))[0], 401)
  assert.equal((await post('/api/appstate', { password: 'letmein', appstate: 'not json' }))[0], 400)
  assert.equal((await post('/api/appstate', { password: 'letmein', appstate: [{ name: 'datr', value: 'x' }, { name: 'a', value: 'b' }, { name: 'c', value: 'd' }] }))[0], 400)
  const [code, body] = await post('/api/appstate', { password: 'letmein', appstate: JSON.stringify(COOKIES) })
  assert.equal(code, 200); assert.equal(body.state, 'online')
  assert.equal(sent[0][0], '100001', 'connected message goes to your own ID')
  assert.match(sent[0][1], /Welcome to LowfixBaloch Nexus Bot/); assert.match(sent[0][1], /Bot Connected Successfully ✅/)
  const stored = await kvGet('appstate')
  assert.ok(stored.startsWith('v1:')); assert.ok(!stored.includes('SECRET-XS-VALUE') && !stored.includes('c_user'))
  assert.ok(!fs.readFileSync(path.join(dir, 'kv.json'), 'utf8').includes('SECRET-XS-VALUE'))
  assert.equal((await (await fetch(base + '/api/status')).json()).state, 'online')
})

test('only the owner can run commands', async () => {
  const before = sent.length
  await api.handler(null, { type: 'message', senderID: '555', threadID: 'G1', body: '+Help', messageID: 'x1' })
  await wait(30)
  assert.equal(sent.length, before)
  own('+Help'); await wait(30)
  assert.match(lastTo('G1'), /^Welcome to LowfixBaloch Nexus Bot/)
})

test('convo runs, reports status, stops', async () => {
  own('+Convo "ping" 100ms', 'GRP9'); await wait(60)
  assert.match(newestMatch('GRP9', /started/), /Convo 1 started/)
  await wait(500)
  const pings = sent.filter((s) => s[0] === 'GRP9' && s[1] === 'ping').length
  assert.ok(pings >= 3, `expected several pings, got ${pings}`)
  own('+Convo Status', 'GRP9'); await wait(60)
  assert.match(newestMatch('GRP9', /^Convo 1:/), /Convo 1: GroupID: GRP9 Message: ping\nDelay: 100ms\nTime: /)
  own('+Stop Convo1', 'GRP9'); await wait(60)
  assert.match(newestMatch('GRP9', /Stopped/), /Stopped Convo 1/)
  const n = sent.filter((s) => s[1] === 'ping').length
  await wait(300)
  assert.equal(sent.filter((s) => s[1] === 'ping').length, n, 'no pings after stop')
  own('+Convo Status', 'GRP9'); await wait(60)
  assert.equal(lastTo('GRP9'), 'No convos running.')
})

test('convo to another thread, with a delayed start', async () => {
  const startAt = Date.now() + 400
  const r = await engine.addConvo({ thread: 'OTHER', text: 'later', delayMs: 100, startAt, origin: 'G1' })
  await wait(250); assert.equal(sent.filter((s) => s[0] === 'OTHER').length, 0, 'not started yet')
  await wait(450); assert.ok(sent.filter((s) => s[0] === 'OTHER').length >= 2)
  assert.match(engine.convoStatus(), new RegExp(`Convo ${r.job.id}: GroupID: OTHER`))
  await engine.stopConvo('all')
})

test('scheduler sends once at its time, status, cancel', async () => {
  const r = await engine.addSchedule({ thread: 'INBOX', text: 'ring ring', at: Date.now() + 300, origin: 'G1' })
  assert.equal(sent.filter((s) => s[0] === 'INBOX').length, 0)
  await wait(700)
  assert.equal(sent.filter((s) => s[0] === 'INBOX' && s[1] === 'ring ring').length, 1)
  assert.equal(engine.schedules.size, 0, 'done jobs are removed')
  own('+Scheduler "far away" 11:59PM 31-Dec-2099', 'INBOX'); await wait(40)
  assert.match(lastTo('INBOX'), /Scheduler \d+ set/)
  own('+Scheduler Status', 'INBOX'); await wait(40)
  assert.match(lastTo('INBOX'), /Scheduler \d+: GroupID: INBOX Message: far away\nTime: 31-Dec-2099 11:59PM/)
  own('+Stop Scheduler all', 'INBOX'); await wait(40)
  assert.match(lastTo('INBOX'), /Cancelled Scheduler/)
  assert.ok(r.job.id >= 1)
})

test('jobs survive a restart', async () => {
  await engine.addConvo({ thread: 'KEEP', text: 'still here', delayMs: 3_600_000, startAt: Date.now() + 3_600_000, origin: 'G1' })
  await engine.addSchedule({ thread: 'KEEP', text: 'future', at: Date.now() + 7_200_000, origin: 'G1' })
  const e2 = new JobEngine({ send: async () => {} })
  await e2.load()
  assert.match(e2.convoStatus(), /GroupID: KEEP Message: still here/)
  assert.match(e2.scheduleStatus(), /GroupID: KEEP Message: future/)
  assert.ok(e2.nextConvo > 1 && e2.nextSchedule > 1, 'numbers are not reused')
  e2.shutdown(); await engine.stopConvo('all'); await engine.stopSchedule('all')
})

test('+TakeGroupID / +TakeInboxID work from someone else\'s inbox and answer there', async () => {
  own('+TakeGroupID', 'PERSON55'); await wait(150)
  const g = newestMatch('PERSON55', /Your groups/)
  assert.match(g, /Your groups \(3\)/)
  assert.match(g, /Cousins\n.*Members: 4\n.*GA/); assert.match(g, /Work\n.*Members: 2/); assert.match(g, /Old gang\n.*Members: 3/)
  assert.doesNotMatch(g, /Bilal/)
  own('+TakeInboxID', 'GROUPX'); await wait(150)
  const i = newestMatch('GROUPX', /Your inbox/)
  assert.match(i, /Your inbox \(1\)/); assert.match(i, /Bilal\n.*PB/)
  assert.equal(sent.filter((s) => s[0] === 'G1' && /Your (groups|inbox)/.test(s[1])).length, 0, 'answer only where asked')
})

test('+ChangePrefix works from anywhere, is saved, and survives a restart', async () => {
  own('+ChangePrefix .', 'PERSON8'); await wait(80)
  assert.match(newestMatch('PERSON8', /Prefix changed/), /Prefix changed to: \./)
  assert.equal(await kvGet('prefix'), '.')
  const before = sent.length
  own('+Help', 'PERSON8'); await wait(60)
  assert.equal(sent.length, before, 'the old prefix is ignored')
  own('.HELP', 'PERSON8'); await wait(60)
  assert.match(newestMatch('PERSON8', /^Welcome/), /Current Prefix: {5}\.\n/)
  own('.takegroupid', 'GZ'); await wait(150)
  assert.match(newestMatch('GZ', /Your groups/), /Your groups/)
  const b2 = new Bot({ loginFn }); await b2.loadPrefix()
  assert.equal(b2.prefix, '.')
  own('.ChangePrefix +', 'PERSON8'); await wait(80)
  assert.equal(await kvGet('prefix'), '+')
})

test('an expired Facebook session is reported, then cookies can be deleted', async () => {
  api.handler(new Error('Not logged in'))
  await wait(30)
  assert.equal(bot.status().state, 'cookies-invalid')
  const [code, body] = await post('/api/disconnect', { password: 'letmein' })
  assert.equal(code, 200); assert.ok(body.ok)
  assert.equal(await kvGet('appstate'), null)
  assert.equal(bot.status().state, 'no-cookies')
})
