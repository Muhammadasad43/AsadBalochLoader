// Parses and runs the Messenger commands. Only the account owner's own messages reach this file.
//
//   +Convo [ID] "message" <delay> [time]      repeat a message
//   +Convo Status / +Stop Convo1 / +Stop Convo all
//   +Scheduler [ID] "message" <time>          send once, later
//   +Scheduler Status / +Stop Scheduler1 / +Stop Scheduler all
//   +ChatGPT <question> / +ChatGPT reset
//   +Help

import { parseDelay, parseWhen, formatDelay, formatWhen } from './time.js'
import { MIN_DELAY_MS, MAX_DELAY_MS } from './jobs.js'
import { askChatGPT, resetChat } from './chatgpt.js'

export const WELCOME = 'Welcome to LowfixBaloch Nexus Bot'

export const HELP =
  `${WELCOME}\n\n` +
  '📌 Commands (work in any chat or group)\n\n' +
  '🔁 +Convo [ID] "message" <delay> [time]\n' +
  '   e.g. +Convo 18393838383847 "Hello mic testing!" 5s 3:26PM\n' +
  '   No ID = this chat. No time = start now.\n' +
  '   +Convo Status · +Stop Convo1 · +Stop Convo all\n\n' +
  '⏰ +Scheduler [ID] "message" <time>\n' +
  '   e.g. +Scheduler "Good morning" 7:30AM 30-Dec\n' +
  '   +Scheduler Status · +Stop Scheduler1 · +Stop Scheduler all\n\n' +
  '🤖 +ChatGPT <question>   (+ChatGPT reset starts a new chat)\n\n' +
  'Delay units: ms, s/sec/seconds, m/min/minutes, h/hours.\n' +
  'Times are Pakistan time (PKT). 13:01 and 1:01PM both work.'

const Q = '["“”„]'

// Optional thread ID, then the "quoted message". Returns { target, text, after } or { error }.
function takeTargetAndMessage(rest) {
  let r = rest.trim()
  let target = null
  const tm = r.match(new RegExp(`^(\\d{5,})\\s+(?=${Q})`))
  if (tm) {
    target = tm[1]
    r = r.slice(tm[0].length)
  }
  if (!new RegExp(`^${Q}`).test(r)) return { error: 'Put the message inside "quotes".' }
  const last = Math.max(r.lastIndexOf('"'), r.lastIndexOf('”'), r.lastIndexOf('“'))
  if (last <= 0) return { error: 'Close the message with a quote mark.' }
  const text = r.slice(1, last).trim()
  if (!text) return { error: 'The message is empty.' }
  if (text.length > 4000) return { error: 'The message is too long (max 4000 characters).' }
  if (text.trimStart().startsWith('+')) return { error: 'The message cannot start with "+" (it would be read as a command).' }
  return { target, text, after: r.slice(last + 1).trim() }
}

const stripBrackets = (s) => s.trim().replace(/^\[\s*/, '').replace(/\s*\]$/, '').trim()

export function parseConvoArgs(rest, nowMs = Date.now()) {
  const t = takeTargetAndMessage(rest)
  if (t.error) return t
  const dm = t.after.match(/^(\d+(?:\.\d+)?)\s*([a-z]+)\s*(.*)$/i)
  if (!dm) return { error: 'After the message give the delay, e.g. 5s, 2min, 1000ms.' }
  const delayMs = parseDelay(dm[1] + dm[2])
  if (delayMs === null) return { error: `I do not know the delay unit "${dm[2]}". Use ms, s, min or h.` }
  if (delayMs < MIN_DELAY_MS) return { error: `The minimum delay is ${formatDelay(MIN_DELAY_MS)}.` }
  if (delayMs > MAX_DELAY_MS) return { error: 'The maximum delay is 24 hours.' }

  let startAt = nowMs
  let shifted = false
  const timeStr = stripBrackets(dm[3] || '')
  if (timeStr) {
    const w = parseWhen(timeStr, nowMs)
    if (w.error) return { error: w.error }
    if (w.ms <= nowMs) return { error: 'That start time has already passed.' }
    startAt = w.ms
    shifted = w.shifted
  }
  return { target: t.target, text: t.text, delayMs, startAt, shifted, immediate: !timeStr }
}

export function parseSchedulerArgs(rest, nowMs = Date.now()) {
  const t = takeTargetAndMessage(rest)
  if (t.error) return t
  const timeStr = stripBrackets(t.after)
  if (!timeStr) return { error: 'Give the time after the message, e.g. 3:26PM or 3:26PM 30-Dec.' }
  const w = parseWhen(timeStr, nowMs)
  if (w.error) return { error: w.error }
  if (w.ms <= nowMs) return { error: 'That time has already passed.' }
  return { target: t.target, text: t.text, at: w.ms, shifted: w.shifted }
}

const shiftNote = (shifted) => (shifted ? ' (tomorrow, because that time has passed today)' : '')

// text: the full message. threadID: the chat it was typed in. reply(text) answers in that chat.
export async function handleCommand(text, { threadID, engine, reply, nowMs = Date.now() }) {
  const T = text.trim()
  if (!T.startsWith('+')) return false
  let m

  if (/^\+\s*help\s*$/i.test(T) || /^\+\s*commands\s*$/i.test(T)) {
    await reply(HELP)
  } else if (/^\+\s*convo\s*status\s*$/i.test(T)) {
    await reply(engine.convoStatus())
  } else if (/^\+\s*scheduler\s*status\s*$/i.test(T)) {
    await reply(engine.scheduleStatus())
  } else if ((m = T.match(/^\+\s*stop\s*convo\s*#?\s*(\d+|all)?\s*$/i))) {
    if (!m[1]) return await reply('Say which one: +Stop Convo1 (see +Convo Status), or +Stop Convo all.'), true
    const gone = await engine.stopConvo(m[1].toLowerCase())
    await reply(gone.length ? `🛑 Stopped ${gone.map((c) => `Convo ${c.id} (${c.sent} sent)`).join(', ')}.` : `No running Convo ${m[1]}.`)
  } else if ((m = T.match(/^\+\s*stop\s*scheduler\s*#?\s*(\d+|all)?\s*$/i))) {
    if (!m[1]) return await reply('Say which one: +Stop Scheduler1 (see +Scheduler Status), or +Stop Scheduler all.'), true
    const gone = await engine.stopSchedule(m[1].toLowerCase())
    await reply(gone.length ? `🛑 Cancelled ${gone.map((s) => `Scheduler ${s.id}`).join(', ')}.` : `No scheduled Scheduler ${m[1]}.`)
  } else if (/^\+\s*convo\b/i.test(T)) {
    const rest = T.replace(/^\+\s*convo/i, '').trim()
    if (!rest || /^help$/i.test(rest)) return await reply(HELP), true
    const p = parseConvoArgs(rest, nowMs)
    if (p.error) return await reply(`⚠️ ${p.error}\n\nExample: +Convo "Hello" 5s 3:26PM`), true
    const r = await engine.addConvo({ thread: p.target || threadID, text: p.text, delayMs: p.delayMs, startAt: p.startAt, origin: threadID })
    if (r.error) return await reply(`⚠️ ${r.error}`), true
    const j = r.job
    await reply(
      `✅ Convo ${j.id} started\nGroupID: ${j.thread}\nMessage: ${j.text.length > 80 ? j.text.slice(0, 80) + '…' : j.text}\nDelay: ${formatDelay(j.delayMs)}\n` +
        `Starts: ${p.immediate ? 'now' : formatWhen(j.startAt, nowMs) + shiftNote(p.shifted)}\n\nStop it with +Stop Convo${j.id}`
    )
  } else if (/^\+\s*scheduler\b/i.test(T)) {
    const rest = T.replace(/^\+\s*scheduler/i, '').trim()
    if (!rest || /^help$/i.test(rest)) return await reply(HELP), true
    const p = parseSchedulerArgs(rest, nowMs)
    if (p.error) return await reply(`⚠️ ${p.error}\n\nExample: +Scheduler "Good morning" 7:30AM 30-Dec`), true
    const r = await engine.addSchedule({ thread: p.target || threadID, text: p.text, at: p.at, origin: threadID })
    if (r.error) return await reply(`⚠️ ${r.error}`), true
    const j = r.job
    await reply(
      `✅ Scheduler ${j.id} set\nGroupID: ${j.thread}\nMessage: ${j.text.length > 80 ? j.text.slice(0, 80) + '…' : j.text}\n` +
        `Time: ${formatWhen(j.at, nowMs)}${shiftNote(p.shifted)}\n\nCancel it with +Stop Scheduler${j.id}`
    )
  } else if (/^\+\s*chatgpt\b/i.test(T)) {
    const q = T.replace(/^\+\s*chatgpt/i, '').trim()
    if (!q) return await reply('Ask something, e.g. +ChatGPT what is the capital of Japan?'), true
    if (/^(reset|clear|new)$/i.test(q)) {
      resetChat(threadID)
      return await reply('🧹 ChatGPT memory for this chat is cleared.'), true
    }
    const r = await askChatGPT(threadID, q)
    await reply(r.error ? `⚠️ ${r.error}` : r.answer)
  } else {
    return false // unknown "+something": ignore, it may just be normal chat
  }
  return true
}
