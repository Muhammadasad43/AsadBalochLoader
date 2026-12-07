import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { bold } from '../src/format.js'
import { helpText, handleCommand, formatGroups, formatInbox } from '../src/commands.js'
import { JobEngine } from '../src/jobs.js'
import { Bot } from '../src/bot.js'
import { createServer } from '../src/server.js'
import { initStorage } from '../src/storage.js'

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-'))
delete process.env.DATABASE_URL
process.env.ENCRYPTION_KEY = 'test-key'
await initStorage()

test('bold() gives real bold letters and digits, leaves the rest', () => {
  assert.equal(bold('Help 1+'), '𝗛𝗲𝗹𝗽 𝟭+')
  assert.equal(bold('ÄÖ—'), 'ÄÖ—')
})

test('help is short, has bold headings and every command', () => {
  const h = helpText('+')
  for (const w of ['Convo', 'Scheduler', 'IDs', 'ChatGPT', 'Settings', 'Formats']) assert.ok(h.includes(bold(w)), w)
  for (const c of ['+Convo [ID]', '+Convo Status', '+Stop Convo1', '+Scheduler [ID]', '+Scheduler Status', '+TakeGroupID', '+TakeInboxID', '+ChatGPT <question>', '+ChangePrefix']) assert.ok(h.includes(c), c)
  assert.ok(h.split("\n").length <= 40)
  assert.ok(helpText('.').includes('.Convo [ID]'))
})

test('list outputs have bold headings', () => {
  const t = [{ threadID: '1', name: 'Team', isGroup: true, memberCount: 3 }, { threadID: '2', name: 'Ali', isGroup: false }]
  assert.ok(formatGroups(t).startsWith(`👥 ${bold('Your groups')} (1)`))
  assert.ok(formatInbox(t).startsWith(`💬 ${bold('Your inbox')} (1)`))
})

test('+Convo Status shows the chat name (group and inbox), +Scheduler Status too', async () => {
  const engine = new JobEngine({ send: async () => {} })
  const far = Date.now() + 3_600_000
  await engine.addConvo({ thread: '111', text: 'hi', delayMs: 5000, startAt: far, origin: '111' })
  await engine.addConvo({ thread: '222', text: 'yo', delayMs: 5000, startAt: far, origin: '111' })
  await engine.addSchedule({ thread: '111', text: 'later', at: far, origin: '111' })
  const out = []
  const names = { 111: 'Family Group', 222: 'Ali Raza' }
  const ctx = { threadID: '111', engine, reply: async (x) => out.push(x), threadName: async (id) => names[id] }
  await handleCommand('+Convo Status', ctx)
  await handleCommand('+Scheduler Status', ctx)
  engine.shutdown()
  assert.match(out[0], /Chat: Family Group\nID: 111/)
  assert.match(out[0], /Chat: Ali Raza\nID: 222/)
  assert.ok(out[0].includes(bold('Convo 1')))
  assert.match(out[1], /Chat: Family Group/)
  assert.ok(out[1].includes(bold('Scheduler 1')))
})

test('status still works when a name cannot be found', async () => {
  const engine = new JobEngine({ send: async () => {} })
  await engine.addConvo({ thread: '333', text: 'hi', delayMs: 5000, startAt: Date.now() + 3_600_000, origin: '333' })
  const out = []
  await handleCommand('+Convo Status', { threadID: '333', engine, reply: async (x) => out.push(x), threadName: async () => { throw new Error('nope') } })
  await handleCommand('+Convo Status', { threadID: '333', engine, reply: async (x) => out.push(x) })
  engine.shutdown()
  assert.match(out[0], /Chat: \(name unavailable\)/)
  assert.match(out[1], /Chat: \(name unavailable\)/)
})

test('Bot.threadName: group name, 1-to-1 name, fallback, cache', async () => {
  const bot = new Bot()
  bot.state = 'online'
  bot.ownID = '9'
  let calls = 0
  bot.api = {
    getThreadInfo: (id, cb) => {
      calls++
      if (id === 'g') return cb(null, { name: 'Cousins', isGroup: true })
      if (id === 'p') return cb(null, { name: '', isGroup: false, userInfo: [{ id: '9', name: 'Me' }, { id: 'p', name: 'Sara Khan' }] })
      cb(new Error('e2ee'))
    },
    getUserInfo: (id, cb) => cb(null, id === 'x' ? { x: { name: 'Fallback Person' } } : {}),
  }
  assert.equal(await bot.threadName('g'), 'Cousins')
  assert.equal(await bot.threadName('p'), 'Sara Khan')
  assert.equal(await bot.threadName('x'), 'Fallback Person')
  assert.equal(await bot.threadName('zzz'), '')
  const before = calls
  await bot.threadName('g')
  assert.equal(calls, before) // cached
})

test('Bot loads the account display name', async () => {
  const bot = new Bot({ loginFn: (o, opts, cb) => cb(null, {
    getCurrentUserID: () => '42', listenMqtt: () => () => {}, getAppState: () => [], sendMessage: (t, id, cb2) => cb2(null, {}),
    getUserInfo: (id, cb2) => cb2(null, { 42: { name: 'Asad Baloch' } }),
  }) })
  await bot.connect([{ key: 'c_user', value: '42' }])
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(bot.status().name, 'Asad Baloch')
  await bot.clearCookies()
  assert.equal(bot.status().name, '')
})

// ── dashboard API: nothing without the password ──
async function withServer(bot, fn) {
  process.env.ADMIN_PASSWORD = 'secret'
  const server = createServer(bot)
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${server.address().port}`
  const post = (p, body) => fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  try { await fn(base, post) } finally { server.close() }
}

test('public status reveals nothing; session/disconnect need the password', async () => {
  let cleared = 0
  const bot = { status: () => ({ state: 'online', detail: '', name: 'Asad Baloch' }), clearCookies: async () => { cleared++ } }
  await withServer(bot, async (base, post) => {
    const pub = await (await fetch(base + '/api/status')).text()
    assert.ok(!pub.includes('Asad') && !pub.includes('online'))
    const no = await post('/api/session', {})
    assert.equal(no.status, 401)
    assert.ok(!(await no.text()).includes('Asad'))
    assert.equal((await post('/api/disconnect', { password: 'wrong' })).status, 401)
    assert.equal(cleared, 0)
    const ok = await (await post('/api/session', { password: 'secret' })).json()
    assert.equal(ok.name, 'Asad Baloch')
    assert.equal(ok.state, 'online')
    assert.equal((await post('/api/disconnect', { password: 'secret' })).status, 200)
    assert.equal(cleared, 1)
  })
})

test('dashboard pages are static and contain no account data', async () => {
  await withServer({ status: () => ({ state: 'online', name: 'Asad Baloch' }) }, async (base) => {
    for (const p of ['/', '/assets/app.js', '/assets/app.css']) {
      const r = await fetch(base + p)
      assert.equal(r.status, 200)
      assert.ok(!(await r.text()).includes('Asad Baloch'))
    }
    const html = await (await fetch(base + '/')).text()
    assert.match(html, /id="loginCard"/)
    assert.match(html, /id="panel" hidden/)
  })
})
