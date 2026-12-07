import test from 'node:test'
import assert from 'node:assert/strict'
process.env.MIN_DELAY_MS = '1000'
const { parseConvoArgs, parseSchedulerArgs, handleCommand, HELP, helpText, validatePrefix } = await import('../src/commands.js')

const NOW = Date.UTC(2026, 11, 7, 5, 0) // 10:00 PKT
const pkt = (y, mo, d, h, mi) => Date.UTC(y, mo - 1, d, h, mi) - 5 * 3600 * 1000

test('convo: full form from the spec', () => {
  const p = parseConvoArgs('18393838383847 "Hello mic testing! " 5s 3:26PM', NOW)
  assert.deepEqual([p.target, p.text, p.delayMs, p.startAt], ['18393838383847', 'Hello mic testing!', 5000, pkt(2026, 12, 7, 15, 26)])
})
test('convo: no ID -> this chat, no time -> now', () => {
  const p = parseConvoArgs('"Hi there" 2min', NOW)
  assert.equal(p.target, null); assert.equal(p.startAt, NOW); assert.equal(p.immediate, true); assert.equal(p.delayMs, 120000)
})
test('convo: unit spellings', () => {
  for (const [u, ms] of [['5minutes', 300000], ['5 minute', 300000], ['5m', 300000], ['5seconds', 5000], ['1000ms', 1000], ['1 millisecond', undefined]]) {
    const p = parseConvoArgs(`"x" ${u}`, NOW)
    if (ms) assert.equal(p.delayMs, ms, u); else assert.ok(p.error, u + ' is under the minimum')
  }
})
test('convo: date and 13:01PM', () => {
  assert.equal(parseConvoArgs('"x" 5s 13:01PM', NOW).startAt, pkt(2026, 12, 7, 13, 1))
  assert.equal(parseConvoArgs('"x" 5s 5:30PM 30-Dec', NOW).startAt, pkt(2026, 12, 30, 17, 30))
  assert.equal(parseConvoArgs('"x" 5s [5:30PM 30-Dec]', NOW).startAt, pkt(2026, 12, 30, 17, 30))
})
test('convo: errors', () => {
  assert.ok(parseConvoArgs('Hello 5s', NOW).error)
  assert.ok(parseConvoArgs('"x"', NOW).error)
  assert.ok(parseConvoArgs('"x" 5', NOW).error)
  assert.ok(parseConvoArgs('"x" 5parsecs', NOW).error)
  assert.ok(parseConvoArgs('"x" 500ms', NOW).error) // below 1s minimum
  assert.ok(parseConvoArgs('"+Help" 5s', NOW).error) // would trigger the bot itself
  assert.ok(parseConvoArgs('"x" 5s 9:00AM 1-Jan-2020', NOW).error) // past
})
test('scheduler', () => {
  const p = parseSchedulerArgs('1234567890 "Good morning" 7:30AM 30-Dec', NOW)
  assert.deepEqual([p.target, p.text, p.at], ['1234567890', 'Good morning', pkt(2026, 12, 30, 7, 30)])
  assert.equal(parseSchedulerArgs('"Hi" 3:26PM', NOW).target, null)
  assert.ok(parseSchedulerArgs('"Hi"', NOW).error)
  assert.ok(parseSchedulerArgs('"Hi" 9:00AM 1-Jan-2020', NOW).error)
})

function fakeEngine() {
  const calls = []
  const rec = (n, v) => async (...a) => (calls.push([n, ...a]), v ?? [])
  return {
    calls,
    addConvo: async (j) => (calls.push(['addConvo', j]), { job: { id: 1, ...j, thread: j.thread } }),
    addSchedule: async (j) => (calls.push(['addSchedule', j]), { job: { id: 2, ...j } }),
    stopConvo: async (w) => (calls.push(['stopConvo', w]), w === '9' ? [] : [{ id: Number(w) || 1, sent: 3 }]),
    stopSchedule: async (w) => (calls.push(['stopSchedule', w]), [{ id: Number(w) || 1 }]),
    convoStatus: () => 'CONVO-STATUS', scheduleStatus: () => 'SCHED-STATUS',
  }
}
async function run(text, thread = 'T1') {
  const engine = fakeEngine(); const out = []
  const handled = await handleCommand(text, { threadID: thread, engine, reply: async (t) => out.push(t), nowMs: NOW })
  return { engine, out, handled }
}

test('handler: help has the welcome line on top', async () => {
  const { out } = await run('+Help')
  assert.ok(out[0].startsWith('Welcome to LowfixBaloch Nexus Bot'))
  assert.equal(out[0], HELP)
})
test('handler: convo without ID starts in the chat the command was typed in', async () => {
  const { engine, out } = await run('+Convo "Hello" 5s', 'GROUP42')
  assert.equal(engine.calls[0][1].thread, 'GROUP42'); assert.match(out[0], /Convo 1 started/)
})
test('handler: convo with an ID', async () => {
  const { engine } = await run('+Convo 18393838383847 "Hello" 5s 3:26PM', 'T1')
  assert.equal(engine.calls[0][1].thread, '18393838383847')
})
test('handler: stop / status variants', async () => {
  for (const t of ['+Stop Convo1', '+Stop Convo 1', '+StopConvo1', '+stop convo1']) {
    const { engine } = await run(t); assert.deepEqual(engine.calls[0], ['stopConvo', '1'], t)
  }
  assert.deepEqual((await run('+Stop Convo all')).engine.calls[0], ['stopConvo', 'all'])
  assert.match((await run('+Stop Convo9')).out[0], /No running Convo 9/)
  assert.deepEqual((await run('+Stop Scheduler2')).engine.calls[0], ['stopSchedule', '2'])
  assert.equal((await run('+Convo Status')).out[0], 'CONVO-STATUS')
  assert.equal((await run('+ConvoStatus')).out[0], 'CONVO-STATUS')
  assert.equal((await run('+Scheduler Status')).out[0], 'SCHED-STATUS')
})
test('handler: scheduler uses the current chat', async () => {
  const { engine, out } = await run('+Scheduler "Good morning" 7:30AM 30-Dec', 'INBOX7')
  assert.equal(engine.calls[0][1].thread, 'INBOX7'); assert.match(out[0], /Scheduler 2 set/)
})
test('handler: normal chat and unknown commands are ignored', async () => {
  assert.equal((await run('hello +Convo')).handled, false)
  assert.equal((await run('+1 pls')).handled, false)
})
test('handler: chatgpt without a key and with a mocked API', async () => {
  delete process.env.OPENAI_API_KEY
  assert.match((await run('+ChatGPT hi')).out[0], /OPENAI_API_KEY/)
  process.env.OPENAI_API_KEY = 'test'
  const real = globalThis.fetch
  globalThis.fetch = async (url, init) => ({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content: 'Tokyo' } }] }), _u: url, _b: init.body })
  try {
    const r = await run('+ChatGPT capital of Japan?', 'CHAT1')
    assert.equal(r.out[0], 'Tokyo')
    assert.match((await run('+ChatGPT reset', 'CHAT1')).out[0], /cleared/)
  } finally { globalThis.fetch = real }
})

const THREADS = [
  { threadID: 'G1', name: 'Family  Group', isGroup: true, memberCount: 7 },
  { threadID: 'P1', name: 'Ali Khan', isGroup: false, memberCount: 2 },
  { threadID: 'G2', name: '', isGroup: true, memberCount: 3 },
]
async function runLists(text, thread = 'X') {
  const out = []
  const handled = await handleCommand(text, { threadID: thread, engine: fakeEngine(), reply: async (t) => out.push(t), listThreads: async () => THREADS, nowMs: NOW })
  return { out, handled }
}
test('handler: +TakeGroupID lists groups with member counts, in the chat it was typed', async () => {
  for (const t of ['+TakeGroupID', '+takegroupid', '+Take Group ID', '+TakeGroupIDs']) {
    const { out, handled } = await runLists(t)
    assert.equal(handled, true, t)
    assert.match(out[0], /Your groups \(2\)/); assert.match(out[0], /Family Group/); assert.match(out[0], /Members: 7/)
    assert.match(out[0], /\bG1\b/); assert.match(out[0], /\(unnamed group\)/); assert.doesNotMatch(out[0], /Ali Khan/)
  }
})
test('handler: +TakeInboxID lists people with thread IDs', async () => {
  const { out } = await runLists('+TakeInboxID')
  assert.match(out[0], /Your inbox \(1\)/); assert.match(out[0], /Ali Khan/); assert.match(out[0], /\bP1\b/); assert.doesNotMatch(out[0], /Family/)
})
test('handler: Take*ID reports a load failure instead of crashing', async () => {
  const out = []
  await handleCommand('+TakeGroupID', { threadID: 'X', engine: fakeEngine(), reply: async (t) => out.push(t), listThreads: async () => { throw new Error('boom') } })
  assert.match(out[0], /Could not load your chats: boom/)
})
test('help lists the new commands', () => {
  assert.match(HELP, /\+TakeGroupID/); assert.match(HELP, /\+TakeInboxID/)
})

async function runP(text, prefix, extra = {}) {
  const engine = fakeEngine(); const out = []
  const handled = await handleCommand(text, { threadID: 'T1', engine, reply: async (t) => out.push(t), listThreads: async () => THREADS, prefix, nowMs: NOW, ...extra })
  return { engine, out, handled }
}
test('help shows the current prefix', () => {
  assert.match(HELP, /^Welcome to LowfixBaloch Nexus Bot\nCurrent Prefix: {5}\+\n/)
  assert.match(helpText('.'), /Current Prefix: {5}\.\n/); assert.match(helpText('.'), /\.Convo \[ID\]/); assert.match(helpText('.'), /\.ChangePrefix/)
  assert.match(HELP, /\+ChangePrefix/)
})
test('validatePrefix: symbols yes, letters/spaces no', () => {
  for (const ok of ['.', '!', '#', '$', '/', '~', '1', '!!', '🔥', '@#$']) assert.equal(validatePrefix(ok).prefix, ok, ok)
  for (const bad of ['', '   ', 'a', 'Z', '.a', 'ab', '!!!!', '. .', '"']) assert.ok(validatePrefix(bad).error, JSON.stringify(bad))
})
test('+ChangePrefix saves the new prefix and answers with it', async () => {
  let saved = null
  const r = await runP('+ChangePrefix .', '+', { setPrefix: async (p) => (saved = p) })
  assert.equal(saved, '.'); assert.match(r.out[0], /Prefix changed to: \./)
  assert.equal((await runP('+chageprefix !', '+', { setPrefix: async (p) => (saved = p) })).out.length, 1); assert.equal(saved, '!')
  assert.equal((await runP('+CHANGEPREFIX 🔥', '+', { setPrefix: async (p) => (saved = p) })).out.length, 1); assert.equal(saved, '🔥')
})
test('+ChangePrefix rejects letters and keeps the old prefix', async () => {
  let saved = null
  for (const t of ['+ChangePrefix abc', '+ChangePrefix', '+ChangePrefix a.', '+ChangePrefix . .']) {
    const r = await runP(t, '+', { setPrefix: async (p) => (saved = p) })
    assert.match(r.out[0], /⚠️/, t)
  }
  assert.equal(saved, null)
})
test('a new prefix replaces the old one everywhere', async () => {
  assert.equal((await runP('+Help', '.')).handled, false, 'old prefix no longer works')
  const h = await runP('.Help', '.'); assert.equal(h.handled, true); assert.equal(h.out[0], helpText('.'))
  assert.equal((await runP('. Help', '.')).handled, true)
  assert.deepEqual((await runP('.Stop Convo1', '.')).engine.calls[0], ['stopConvo', '1'])
  assert.equal((await runP('.Convo Status', '.')).out[0], 'CONVO-STATUS')
  const c = await runP('.Convo "Hi" 5s', '.'); assert.match(c.out[0], /Stop it with \.Stop Convo1/)
  assert.match((await runP('.TakeGroupID', '.')).out[0], /Your groups/)
  assert.match((await runP('.ChangePrefix +', '.', { setPrefix: async () => {} })).out[0], /Prefix changed to: \+/)
  // a message may start with + now, but not with the current prefix
  assert.ok(!parseConvoArgs('"+hello" 5s', NOW, '.').error)
  assert.ok(parseConvoArgs('".hello" 5s', NOW, '.').error)
  assert.ok(parseConvoArgs('"+hello" 5s', NOW, '+').error)
})
test('every command is case-insensitive', async () => {
  for (const t of ['+HELP', '+hElP', '+COMMANDS']) assert.equal((await run(t)).out[0], HELP, t)
  assert.equal((await run('+CONVO STATUS')).out[0], 'CONVO-STATUS')
  assert.equal((await run('+sChEdUlEr StAtUs')).out[0], 'SCHED-STATUS')
  assert.deepEqual((await run('+STOP CONVO ALL')).engine.calls[0], ['stopConvo', 'all'])
  assert.deepEqual((await run('+STOP SCHEDULER2')).engine.calls[0], ['stopSchedule', '2'])
  assert.match((await runP('+TAKEGROUPID', '+')).out[0], /Your groups/)
  assert.match((await runP('+takeinboxid', '+')).out[0], /Your inbox/)
  const c = await run('+CONVO 18393838383847 "Hello" 5S 3:26PM'); assert.equal(c.engine.calls[0][1].delayMs, 5000)
  assert.equal(parseConvoArgs('"x" 5 SECONDS 3:26PM', NOW).delayMs, 5000)
  assert.equal(parseConvoArgs('"x" 5MIN 5:30PM 30-DEC', NOW).startAt, pkt(2026, 12, 30, 17, 30))
  assert.equal(parseSchedulerArgs('"x" TOMORROW 9AM', NOW).at, pkt(2026, 12, 8, 9, 0))
  assert.equal(parseSchedulerArgs('"x" 7:30am 30-dec', NOW).at, pkt(2026, 12, 30, 7, 30))
  assert.match((await run('+CHATGPT RESET', 'C9')).out[0], /cleared/)
})
