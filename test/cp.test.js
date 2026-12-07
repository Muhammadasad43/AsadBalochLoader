import { test as baseTest } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { CpStore, checkName } from '../src/cps.js'
import { handleCommand, helpText, parseConvoArgs, parseSchedulerArgs } from '../src/commands.js'
import { bold } from '../src/format.js'
import { Bot } from '../src/bot.js'
import { initStorage, kvGet, kvSet } from '../src/storage.js'

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-'))
delete process.env.DATABASE_URL
process.env.ENCRYPTION_KEY = 'test-key'
await initStorage()

const test = (name, fn) => baseTest(name, async (t) => {
  await kvSet('cps', '{}')
  return fn(t)
})

const FANCY = 'Hello 👋 𝓕𝓪𝓷𝓬𝔂 text\nLine 2 with "quotes", >, and ＋ symbols 🎉\n\n  Line 4'

// A fake engine that records what the commands ask for
function fakeEngine() {
  const calls = []
  return {
    calls,
    convos: new Map(),
    schedules: new Map(),
    addConvo: async (a) => (calls.push(['convo', a]), { job: { id: 1, thread: a.thread, text: a.text, delayMs: a.delayMs, startAt: a.startAt } }),
    addSchedule: async (a) => (calls.push(['sched', a]), { job: { id: 1, thread: a.thread, text: a.text, at: a.at } }),
  }
}
const run = async (text, ctx = {}) => {
  const out = []
  const engine = ctx.engine || fakeEngine()
  await handleCommand(text, { threadID: '777', engine, reply: async (x) => out.push(x), cps: ctx.cps, prefix: ctx.prefix, nowMs: Date.UTC(2026, 11, 7, 10, 0, 0) })
  return { out, engine }
}

test('names: valid, digits-only and reserved are refused', () => {
  assert.equal(checkName('Math1').name, 'Math1')
  assert.equal(checkName('Ünï_cødé-2').name, 'Ünï_cødé-2')
  assert.ok(checkName('12345').error)
  assert.ok(checkName('Status').error)
  assert.ok(checkName('has space').error)
  assert.ok(checkName('x'.repeat(31)).error)
})

test('+CPSave keeps the text exactly (emoji, fancy fonts, quotes, new lines)', async () => {
  const cps = new CpStore()
  const { out } = await run(`+CPSave Math1 > ${FANCY}`, { cps })
  assert.match(out[0], new RegExp(bold('Saved')))
  assert.equal(cps.get('Math1'), FANCY.trim())
  assert.equal(cps.get('math1'), FANCY.trim()) // not case sensitive
})

test('saved messages survive a restart', async () => {
  const cps = new CpStore()
  await run('+CPSave Keep1 > stays', { cps })
  const again = new CpStore()
  await again.ready()
  assert.equal(again.get('keep1'), 'stays')
})

test('+CPSave refuses a duplicate; +CPEdit changes it; +CPEdit on a missing name fails', async () => {
  const cps = new CpStore()
  await run('+CPSave A1 > one', { cps })
  assert.match((await run('+CPSave A1 > two', { cps })).out[0], /already exists/)
  assert.equal(cps.get('A1'), 'one')
  assert.match((await run('+CPEdit a1 > two', { cps })).out[0], new RegExp(bold('Updated')))
  assert.equal(cps.get('A1'), 'two')
  assert.match((await run('+CPEdit Nope > x', { cps })).out[0], /No saved message called "Nope"/)
})

test('+CPUnsave deletes; deleting a missing one says so', async () => {
  const cps = new CpStore()
  await run('+CPSave Del1 > x', { cps })
  assert.match((await run('+CPUnsave Del1', { cps })).out[0], new RegExp(bold('Deleted')))
  assert.equal(cps.get('Del1'), undefined)
  assert.match((await run('+CPUnsave Del1', { cps })).out[0], /No saved message/)
  assert.equal(JSON.parse(await kvGet('cps')).del1, undefined)
})

test('+CPList shows names, previews and a bold heading', async () => {
  const cps = new CpStore()
  await run('+CPSave Zed > last one', { cps })
  await run('+CPSave Alpha > first one', { cps })
  const { out } = await run('+CPList', { cps })
  assert.ok(out[0].includes(bold('Saved messages')))
  assert.ok(out[0].indexOf('Alpha') < out[0].indexOf('Zed'))
  assert.match(out[0], /Alpha — first one/)
})

test('bad CP commands give a usage hint and save nothing', async () => {
  const cps = new CpStore()
  const before = cps.list().length
  assert.match((await run('+CPSave Math1', { cps })).out[0], /Use:/)
  assert.match((await run('+CPSave Math1 >', { cps })).out[0], /empty/)
  assert.match((await run('+CPSave 12345 > hi', { cps })).out[0], /only digits/)
  assert.match((await run('+CPSave X1 > +Convo hi', { cps })).out[0], /cannot start with/)
  assert.equal(cps.list().length, before)
})

test('+Convo Name 5s uses the saved text in this chat', async () => {
  const cps = new CpStore()
  await run('+CPSave Math1 > Solve 2+2 🧮', { cps })
  const { engine, out } = await run('+Convo Math1 5s', { cps })
  assert.equal(engine.calls.length, 1, out.join('|'))
  const a = engine.calls[0][1]
  assert.equal(a.text, 'Solve 2+2 🧮')
  assert.equal(a.thread, '777')
  assert.equal(a.delayMs, 5000)
})

test('+Convo ID Name delay time, and +Scheduler with and without ID', async () => {
  const cps = new CpStore()
  await run('+CPSave Math1 > Solve it', { cps })
  let r = await run('+Convo 18393838383847 math1 5s 3:26PM', { cps })
  assert.equal(r.engine.calls[0][1].thread, '18393838383847')
  assert.equal(r.engine.calls[0][1].text, 'Solve it')
  assert.ok(r.engine.calls[0][1].startAt > Date.UTC(2026, 11, 7, 10, 0, 0))
  r = await run('+Scheduler Math1 7:30AM 30-Dec', { cps })
  assert.equal(r.engine.calls[0][0], 'sched')
  assert.equal(r.engine.calls[0][1].text, 'Solve it')
  assert.equal(r.engine.calls[0][1].thread, '777')
  r = await run('+Scheduler 18393838383847 Math1 7:30AM 30-Dec', { cps })
  assert.equal(r.engine.calls[0][1].thread, '18393838383847')
})

test('the old "quoted message" way still works, also with a saved store present', async () => {
  const cps = new CpStore()
  let r = await run('+Convo "Hello there" 5s', { cps })
  assert.equal(r.engine.calls[0][1].text, 'Hello there')
  r = await run('+Convo 18393838383847 "Hello there" 5s', { cps })
  assert.equal(r.engine.calls[0][1].thread, '18393838383847')
  assert.equal(parseConvoArgs('"Hi" 5s', Date.now(), '+').text, 'Hi') // no lookup: unchanged
  assert.match(parseConvoArgs('hello 5s', Date.now(), '+').error, /quotes/) // no lookup: old error
})

test('unknown name, deleted name and edited name', async () => {
  const cps = new CpStore()
  let r = await run('+Convo Ghost 5s', { cps })
  assert.match(r.out[0], /No saved message called "Ghost"/)
  assert.equal(r.engine.calls.length, 0)
  await run('+CPSave Tmp1 > v1', { cps })
  await run('+CPEdit Tmp1 > v2', { cps })
  r = await run('+Convo Tmp1 5s', { cps })
  assert.equal(r.engine.calls[0][1].text, 'v2')
  await run('+CPUnsave Tmp1', { cps })
  r = await run('+Convo Tmp1 5s', { cps })
  assert.match(r.out[0], /No saved message/)
})

test('works with any prefix', async () => {
  const cps = new CpStore()
  const ctx = { cps, prefix: '.' }
  assert.match((await run('.CPSave P1 > dotted', ctx)).out[0], new RegExp(bold('Saved')))
  const r = await run('.Convo P1 5s', ctx)
  assert.equal(r.engine.calls[0][1].text, 'dotted')
  assert.match((await run('.CPSave P2 > .starts with dot', ctx)).out[0], /cannot start with "\."/)
  assert.match((await run('.CPList', ctx)).out[0], /P1/)
  assert.ok(helpText('.').includes('.CPSave Name > text'))
})

test('help lists the CP commands and stays short', () => {
  const h = helpText('+')
  for (const c of ['+CPSave Name > text', '+CPEdit Name > text', '+CPUnsave Name', '+CPList', '+Convo [ID] Name', '+Scheduler [ID] Name']) assert.ok(h.includes(c), c)
  assert.ok(h.includes(bold('Saved messages')))
  assert.ok(h.split('\n').length <= 40)
})

test('a database problem never wipes the saved messages', async () => {
  await kvSet('cps', '{ this is broken')
  const cps = new CpStore()
  const r = await run('+CPSave Safe1 > x', { cps })
  assert.match(r.out[0], /Could not use your saved messages/)
  assert.equal(await kvGet('cps'), '{ this is broken') // untouched
  await kvSet('cps', '{}')
})

test('limit on how many can be saved', async () => {
  await kvSet('cps', '{}')
  const cps = new CpStore({ max: 2 })
  await run('+CPSave L1 > a', { cps })
  await run('+CPSave L2 > b', { cps })
  assert.match((await run('+CPSave L3 > c', { cps })).out[0], /limit 2/)
})

test('two saves at the same moment both land', async () => {
  await kvSet('cps', '{}')
  const cps = new CpStore()
  await Promise.all([cps.save('Race1', 'a'), cps.save('Race2', 'b'), cps.save('Race3', 'c')])
  assert.deepEqual(cps.list().map((c) => c.name), ['Race1', 'Race2', 'Race3'])
  assert.equal(Object.keys(JSON.parse(await kvGet('cps'))).length, 3)
})

test('end to end through the Bot: owner sends +CPSave, bot replies in that chat', async () => {
  await kvSet('cps', '{}')
  const sent = []
  let listener
  const api = {
    getCurrentUserID: () => '42', getAppState: () => [], getUserInfo: (i, cb) => cb(null, {}),
    sendMessage: (t, id, cb) => (sent.push([id, t]), cb(null, {})),
    listenMqtt: (fn) => ((listener = fn), () => {}),
  }
  const bot = new Bot({ loginFn: (o, opts, cb) => cb(null, api) })
  bot.engine = fakeEngine()
  await bot.connect([{ key: 'c_user', value: '42' }])
  sent.length = 0
  listener(null, { type: 'message', senderID: '42', threadID: '555', messageID: 'm1', body: '+CPSave Math1 > Hi 😀' })
  await new Promise((r) => setTimeout(r, 50))
  assert.equal(sent[0][0], '555')
  assert.match(sent[0][1], new RegExp(bold('Saved')))
  assert.equal(bot.cps.get('Math1'), 'Hi 😀')
  listener(null, { type: 'message', senderID: '99', threadID: '555', messageID: 'm2', body: '+CPUnsave Math1' }) // someone else: ignored
  await new Promise((r) => setTimeout(r, 30))
  assert.equal(bot.cps.get('Math1'), 'Hi 😀')
})
