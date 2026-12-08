// Line-by-line saved messages (e.g. Math1.txt): Convo loops, Scheduler and BroadCast send once.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'lines-'))
process.env.ENCRYPTION_KEY = 'test-key'
process.env.BROADCAST_GAP_MS = '1000'
process.env.LINES_GAP_MS = '1000'
delete process.env.DATABASE_URL

const { initStorage } = await import('../src/storage.js')
await initStorage()
const { LongCpStore } = await import('../src/cplong.js')
const { JobEngine } = await import('../src/jobs.js')
const { parseConvoArgs, handleCommand } = await import('../src/commands.js')
const wait = (ms) => new Promise((r) => setTimeout(r, ms))

const FILE = 'Q1: 2+2\r\n\r\n  Q2: 3+3  \nQ3: 5+5\n'
const cps = new LongCpStore()

test('a .txt file becomes a saved message: one line = one message', async () => {
  const r = await cps.putLines('Math1', FILE, '💀')
  assert.equal(r.lines, 3)
  assert.deepEqual(cps.getLines('math1'), ['Q1: 2+2', 'Q2: 3+3', 'Q3: 5+5'])
  assert.equal(cps.list().find((i) => i.name === 'Math1').lineCount, 3)
  assert.equal((await cps.save('Plain', 'one\ntwo', '💀')).error, undefined)
  assert.equal(cps.getLines('Plain'), null) // normal saved messages are unchanged
  assert.match((await cps.putLines('Bad', 'ok\n💀Help', '💀')).error, /Line 2 starts with/)
  assert.equal((await cps.putLines('Math1', 'A\nB', '💀')).updated, true) // same name replaces it
  await cps.putLines('Math1', FILE, '💀')
})

test('Convo/Scheduler/BroadCast parsing hands the lines over', async () => {
  const lookup = (n) => cps.get(n)
  lookup.lines = (n) => cps.getLines(n)
  const p = parseConvoArgs('Math1 50s', Date.now(), '💀', lookup)
  assert.deepEqual([p.label, p.lines.length, p.delayMs], ['Math1', 3, 50000])
})

test('Convo goes through the lines, then starts again from the first', async () => {
  const sent = []
  const e = new JobEngine({ send: async (t, x) => sent.push([t, x]) })
  const { job } = await e.addConvo({ thread: 'T', text: 'Math1', lines: ['a', 'b', 'c'], label: 'Math1', delayMs: 1000, startAt: Date.now(), origin: 'T' })
  await wait(4300)
  assert.match(e.convoStatus(), /Math1 · 3 lines/)
  await e.stopConvo('all')
  assert.deepEqual(sent.map((s) => s[1]).slice(0, 5), ['a', 'b', 'c', 'a', 'b'])
  e.shutdown()
})

test('Scheduler sends every line once, in order', async () => {
  const sent = []
  const e = new JobEngine({ send: async (t, x) => sent.push([t, x, Date.now()]) })
  await e.addSchedule({ thread: 'T', text: 'Math1', lines: ['a', 'b', 'c'], label: 'Math1', at: Date.now() + 50, origin: 'T' })
  await wait(3500)
  assert.deepEqual(sent.map((s) => s[1]), ['a', 'b', 'c'])
  assert.ok(sent[1][2] - sent[0][2] >= 950)
  assert.equal(e.schedules.size, 0)
  e.shutdown()
})

test('BroadCast sends all lines to every chat once', async () => {
  const sent = []
  const threads = [{ threadID: 'A', isGroup: false }, { threadID: 'B', isGroup: true }]
  const e = new JobEngine({ send: async (t, x) => sent.push([t, x]), listThreads: async () => threads })
  await e.addBroadcast({ scope: 'all', text: 'Math1', lines: ['a', 'b'], label: 'Math1', mode: 'once', delayMs: 0, startAt: Date.now(), origin: 'ORIGIN' })
  await wait(5500)
  assert.deepEqual(sent.filter((s) => s[0] !== 'ORIGIN'), [['A', 'a'], ['A', 'b'], ['B', 'a'], ['B', 'b']])
  assert.match(sent.find((s) => s[0] === 'ORIGIN')[1], /4 sent/)
  e.shutdown()
})

test('commands: +CPLines saves, +Convo confirms with the line count', async () => {
  const out = []
  const engine = new JobEngine({ send: async () => {} })
  const ctx = { threadID: 'T', engine, cps, prefix: '💀', reply: async (t) => out.push(t) }
  await handleCommand('💀CPLines Math2 > one\ntwo\nthree', ctx)
  assert.match(out[0], /3 lines, each sent as its own message/)
  await handleCommand('💀Convo Math2 50s', ctx)
  assert.match(out[1], /Message: Math2 \(3 lines\)/)
  assert.match(out[1], /Delay: 50s per line, then it starts again from line 1/)
  await handleCommand('💀Scheduler Math2 11:59PM', ctx)
  assert.match(out[2], /Sends all 3 lines in order, once/)
  await handleCommand('💀CPList', ctx)
  assert.match(out[3], /Math1 — 3 lines/)
  await engine.stopConvo('all'); await engine.stopSchedule('all'); engine.shutdown()
})
