// Parses and runs the Messenger commands. Only the account owner's own messages reach this file.
//
//   +Convo [ID] "message" <delay> [time]      repeat a message
//   +Convo Status / +Stop Convo1 / +Stop Convo all
//   +Scheduler [ID] "message" <time>          send once, later
//   +Scheduler Status / +Stop Scheduler1 / +Stop Scheduler all
//   +BroadCast [inbox|groups|all] 1 "message" [time]          send to many chats once
//   +BroadCast [inbox|groups|all] convo "message" <delay> [time]   send to many chats again and again
//   +BroadCast Status / +Stop Broadcast1 / +Stop Broadcast all
//   +CPSave Name > text / +CPEdit Name > text / +CPUnsave Name / +CPList    saved messages: use Name instead of "message"
//   +CPLines Name > text    a saved message whose every line is sent as its own message (Convo loops, Scheduler/BroadCast send once)
//   +ChatGPT <question> / +ChatGPT reset
//   +TakeGroupID                              list your groups (name, members, ID)
//   +TakeInboxID                              list your people/inbox chats (name, thread ID)
//   +ChangePrefix <new prefix>                change the character commands start with
//   +Help

import { parseDelay, parseWhen, formatDelay, formatWhen } from './time.js'
import { MIN_DELAY_MS, MAX_DELAY_MS, SCOPE_LABEL, LINES_GAP_MS } from './jobs.js'
import { askChatGPT, resetChat } from './chatgpt.js'
import { bold } from './format.js'
import { checkTextLong as checkText, CP_MAX_CHARS, checkLines } from './cplong.js'

export const WELCOME = 'Welcome to LowfixBaloch Nexus Bot'

export const DEFAULT_PREFIX = '+'

export function helpText(p = DEFAULT_PREFIX) {
  return [
    bold('LowfixBaloch Nexus Bot'),
    `Prefix: ${p}`,
    '',
    `🔁 ${bold('Convo')}`,
    `${p}Convo [ID] "message" <delay> [time]`,
    `${p}Convo [ID] Name <delay> [time]`,
    `${p}Convo Status`,
    `${p}Stop Convo1 · ${p}Stop Convo all`,
    '',
    `⏰ ${bold('Scheduler')}`,
    `${p}Scheduler [ID] "message" <time>`,
    `${p}Scheduler [ID] Name <time>`,
    `${p}Scheduler Status`,
    `${p}Stop Scheduler1 · ${p}Stop Scheduler all`,
    '',
    `📣 ${bold('Broadcast')}`,
    `${p}BroadCast [inbox|groups|all] 1 "message" [time]`,
    `${p}BroadCast [inbox|groups|all] convo "message" <delay> [time]`,
    `${p}BroadCast Status`,
    `${p}Stop Broadcast1 · ${p}Stop Broadcast all`,
    '',
    `📋 ${bold('Saved messages')}`,
    `${p}CPSave Name > text`,
    `${p}CPLines Name > lines (each line = 1 message)`,
    `${p}CPEdit Name > text`,
    `${p}CPUnsave Name`,
    `${p}CPList`,
    '',
    `🆔 ${bold('IDs')}`,
    `${p}TakeGroupID`,
    `${p}TakeInboxID`,
    '',
    `🤖 ${bold('ChatGPT')}`,
    `${p}ChatGPT <question>`,
    `${p}ChatGPT reset`,
    '',
    `⚙️ ${bold('Settings')}`,
    `${p}ChangePrefix <symbol>`,
    '',
    `🕒 ${bold('Formats')}`,
    'Delay: 5s · 2min · 1h',
    'Time: 3:26PM · 3:26PM 30-Dec (PKT)',
    'Broadcast to: inbox (people) · groups · all (default)',
    '[ ] = optional · Name = a saved message',
  ].join('\n')
}

export const HELP = helpText(DEFAULT_PREFIX)

// A prefix is 1-3 characters, no English letters, no whitespace, no quote marks.
export function validatePrefix(raw) {
  const chars = [...String(raw || '').trim()]
  if (!chars.length) return { error: 'Write the new prefix after the command, e.g. ChangePrefix .' }
  if (chars.length > 3) return { error: 'The prefix can have at most 3 characters.' }
  const bad = chars.find((c) => /[A-Za-z\s"“”„]/.test(c))
  if (bad) return { error: 'The prefix cannot contain English letters, spaces or quote marks. Use a symbol like . ! # $ / ~ or a digit or emoji.' }
  return { prefix: chars.join('') }
}

// ── +TakeGroupID / +TakeInboxID ─────────────────────────────────────
const cleanName = (n) => String(n || '').replace(/\s+/g, ' ').trim()

export function formatGroups(threads, p = '+') {
  const groups = threads.filter((t) => t.isGroup)
  if (!groups.length) return '👥 You are not in any groups (or none could be loaded).'
  const lines = groups.map((g, i) => {
    const n = g.memberCount
    return `${i + 1}. ${cleanName(g.name) || '(unnamed group)'}\n   👤 Members: ${n ?? '?'}\n   🆔 ${g.threadID}`
  })
  return `👥 ${bold('Your groups')} (${groups.length})\n\n${lines.join('\n\n')}\n\nUse an ID like: ${p}Convo <ID> "message" 5s`
}

export function formatInbox(threads, p = '+') {
  const people = threads.filter((t) => !t.isGroup)
  if (!people.length) return '💬 No personal chats could be loaded.'
  const lines = people.map((p, i) => `${i + 1}. ${cleanName(p.name) || '(unknown person)'}\n   🆔 ${p.threadID}`)
  return `💬 ${bold('Your inbox')} (${people.length})\n\n${lines.join('\n\n')}\n\nUse an ID like: ${p}Convo <ID> "message" 5s`
}

const Q = '["“”„]'

// Finds saved messages by name; lookup.lines(name) gives the lines of a line-by-line one (or null).
const makeLookup = (cps) => {
  const f = (n) => cps.get(n)
  f.lines = (n) => cps.getLines?.(n) ?? null
  return f
}

// the "Message:" line of a confirmation
const msgText = (j) => (j.lines ? `${j.label} (${j.lines.length} lines)` : j.text.length > 80 ? j.text.slice(0, 80) + '…' : j.text)

// Optional thread ID, then the "quoted message". Returns { target, text, after } or { error }.
function takeTargetAndMessage(rest, prefix = '+', lookup) {
  let r = rest.trim()
  let target = null
  const tm = r.match(/^(\d{5,})\s+(?=\S)/)
  if (tm) {
    target = tm[1]
    r = r.slice(tm[0].length)
  }
  if (!new RegExp(`^${Q}`).test(r)) {
    if (!lookup) return { error: 'Put the message inside "quotes".' }
    // not in quotes: it must be the name of a saved message
    const nm = r.match(/^([\p{L}\p{N}_-]{1,30})(?=\s|$)/u)
    if (!nm) return { error: `Put the message inside "quotes", or use a saved name (${prefix}CPList).` }
    const saved = lookup(nm[1])
    if (saved === undefined) return { error: `No saved message called "${nm[1]}". Put the message in "quotes", or save it with ${prefix}CPSave ${nm[1]} > text` }
    const lines = lookup.lines?.(nm[1])
    if (lines) {
      const lc = checkLines(lines, prefix)
      if (lc.error) return { error: `The saved message "${nm[1]}": ${lc.error}` }
      return { target, text: nm[1], lines, label: nm[1], after: r.slice(nm[0].length).trim() }
    }
    const c = checkText(saved, prefix)
    if (c.error) return { error: `The saved message "${nm[1]}": ${c.error} Fix it with ${prefix}CPEdit ${nm[1]} > new text` }
    return { target, text: c.text, after: r.slice(nm[0].length).trim() }
  }
  const last = Math.max(r.lastIndexOf('"'), r.lastIndexOf('”'), r.lastIndexOf('“'))
  if (last <= 0) return { error: 'Close the message with a quote mark.' }
  const text = r.slice(1, last).trim()
  if (!text) return { error: 'The message is empty.' }
  if (text.length > CP_MAX_CHARS) return { error: `The message is too long (max ${CP_MAX_CHARS} characters).` }
  if (text.trimStart().startsWith(prefix)) return { error: `The message cannot start with "${prefix}" (it would be read as a command).` }
  return { target, text, after: r.slice(last + 1).trim() }
}

const stripBrackets = (s) => s.trim().replace(/^\[\s*/, '').replace(/\s*\]$/, '').trim()

export function parseConvoArgs(rest, nowMs = Date.now(), prefix = '+', lookup) {
  const t = takeTargetAndMessage(rest, prefix, lookup)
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
  return { target: t.target, text: t.text, lines: t.lines, label: t.label, delayMs, startAt, shifted, immediate: !timeStr }
}

export function parseSchedulerArgs(rest, nowMs = Date.now(), prefix = '+', lookup) {
  const t = takeTargetAndMessage(rest, prefix, lookup)
  if (t.error) return t
  const timeStr = stripBrackets(t.after)
  if (!timeStr) return { error: 'Give the time after the message, e.g. 3:26PM or 3:26PM 30-Dec.' }
  const w = parseWhen(timeStr, nowMs)
  if (w.error) return { error: w.error }
  if (w.ms <= nowMs) return { error: 'That time has already passed.' }
  return { target: t.target, text: t.text, lines: t.lines, label: t.label, at: w.ms, shifted: w.shifted }
}

// +BroadCast [inbox|groups|all] 1 "message" [time]   or   +BroadCast [inbox|groups|all] convo "message" <delay> [time]
export function parseBroadcastArgs(rest, nowMs = Date.now(), prefix = '+', lookup) {
  let r = rest.trim()
  let scope = 'all'
  let m = r.match(/^(inbox|chats?|people|dms?|groups?|all)(?=\s)\s*/i)
  if (m) {
    const w = m[1].toLowerCase()
    scope = w.startsWith('group') ? 'groups' : w === 'all' ? 'all' : 'inbox'
    r = r.slice(m[0].length)
  }
  m = r.match(/^(1|once|single|convo)(?=\s)\s*/i)
  if (!m) return { error: 'After BroadCast say how often: 1 (one time) or convo (repeat).' }
  const mode = m[1].toLowerCase() === 'convo' ? 'convo' : 'once'
  r = r.slice(m[0].length)
  const noId = { error: 'A broadcast goes to all your chats, so do not give an ID. Use inbox, groups or all.' }

  if (mode === 'convo') {
    const p = parseConvoArgs(r, nowMs, prefix, lookup)
    if (p.error) return p
    if (p.target) return noId
    return { scope, mode, text: p.text, lines: p.lines, label: p.label, delayMs: p.delayMs, startAt: p.startAt, shifted: p.shifted, immediate: p.immediate }
  }
  const t = takeTargetAndMessage(r, prefix, lookup)
  if (t.error) return t
  if (t.target) return noId
  const timeStr = stripBrackets(t.after)
  if (!timeStr) return { scope, mode, text: t.text, lines: t.lines, label: t.label, delayMs: 0, startAt: nowMs, shifted: false, immediate: true }
  const w = parseWhen(timeStr, nowMs)
  if (w.error) return { error: w.error }
  if (w.ms <= nowMs) return { error: 'That start time has already passed.' }
  return { scope, mode, text: t.text, lines: t.lines, label: t.label, delayMs: 0, startAt: w.ms, shifted: w.shifted, immediate: false }
}

const shiftNote = (shifted) => (shifted ? ' (tomorrow, because that time has passed today)' : '')

// text: the full message. threadID: the chat it was typed in. reply(text) answers in that chat.
// ── +CPSave / +CPEdit / +CPUnsave / +CPList ────────────────────────
const CPNAME = '([\\p{L}\\p{N}_-]+)'
const oneLine = (t, n) => {
  const x = String(t).replace(/\s+/g, ' ').trim()
  return x.length > n ? x.slice(0, n) + '…' : x
}

// a saved text longer than the limit is cut automatically: say how much was kept
const trimNote = (r) => (r?.trimmed ? `\n\n⚠️ The text was longer than the limit, so I kept the first ${r.trimmed.kept} characters and cut ${r.trimmed.cut}.` : '')

async function runCp(T, { cps, reply, P }) {
  let m
  try {
    if (/^\+\s*cp\s*list\s*$/i.test(T)) {
      await cps.ready()
      const items = cps.list()
      if (!items.length) return void (await reply(`📋 No saved messages yet.\n\nSave one: ${P}CPSave Math1 > your text`))
      const lines = items.map((c, i) => `${i + 1}. ${c.name} — ${c.lineCount ? `${c.lineCount} lines · ${oneLine(c.text, 30)}` : oneLine(c.text, 50)}`)
      return void (await reply(`📋 ${bold('Saved messages')} (${items.length})\n\n${lines.join('\n')}`))
    }
    if ((m = T.match(new RegExp(`^\\+\\s*cp\\s*(?:unsave|delete)\\s+${CPNAME}\\s*$`, 'iu')))) {
      const r = await cps.remove(m[1])
      return void (await reply(r.error ? `⚠️ ${r.error}` : `🗑️ ${bold('Deleted')} ${r.item.name}`))
    }
    if ((m = T.match(new RegExp(`^\\+\\s*cp\\s*save\\s+${CPNAME}\\s*>\\s*([\\s\\S]*)$`, 'iu')))) {
      const r = await cps.save(m[1], m[2], P)
      return void (await reply(r.error ? `⚠️ ${r.error}` : `✅ ${bold('Saved')} ${r.item.name} (${r.item.text.length} characters)${trimNote(r)}\n\nUse it: ${P}Convo ${r.item.name} 5s`))
    }
    if ((m = T.match(new RegExp(`^\\+\\s*cp\\s*lines\\s+${CPNAME}\\s*>\\s*([\\s\\S]*)$`, 'iu')))) {
      const r = await cps.putLines(m[1], m[2], P)
      return void (await reply(r.error ? `⚠️ ${r.error}` : `✅ ${bold(r.updated ? 'Updated' : 'Saved')} ${r.item.name} (${r.lines} lines, each sent as its own message)${trimNote(r)}\n\nUse it: ${P}Convo ${r.item.name} 50s`))
    }
    if ((m = T.match(new RegExp(`^\\+\\s*cp\\s*edit\\s+${CPNAME}\\s*>\\s*([\\s\\S]*)$`, 'iu')))) {
      const r = await cps.edit(m[1], m[2], P)
      return void (await reply(r.error ? `⚠️ ${r.error}` : `✏️ ${bold('Updated')} ${r.item.name} (${r.item.text.length} characters)${trimNote(r)}`))
    }
  } catch (e) {
    return void (await reply(`⚠️ Could not use your saved messages: ${String(e?.message || e).slice(0, 120)}`))
  }
  await reply(`⚠️ Use:\n${P}CPSave Math1 > your text\n${P}CPLines Math1 > line 1 (new line) line 2 …\n${P}CPEdit Math1 > new text\n${P}CPUnsave Math1\n${P}CPList`)
}

// Looks up the chat name of every chat a job runs in: { threadID: name }
async function namesFor(jobs, getName) {
  const ids = [...new Set([...(jobs?.values?.() ?? [])].map((j) => j.thread))]
  const out = {}
  if (!getName || !ids.length) return out
  await Promise.all(
    ids.map(async (id) => {
      try {
        const n = cleanName(await getName(id))
        if (n) out[id] = n
      } catch {}
    })
  )
  return out
}

// "Chat: Name / ChatID: …" for a 1-to-1 chat, "Group: Name / GroupID: …" for a group.
async function targetLines(thread, threadInfo) {
  if (!threadInfo) return `GroupID: ${thread}`
  let info = null
  try {
    info = await threadInfo(thread)
  } catch {}
  const label = info?.isGroup === true ? 'Group' : 'Chat'
  const name = cleanName(info?.name)
  return `${name ? `${label}: ${name}\n` : ''}${label}ID: ${thread}`
}

export async function handleCommand(text, { threadID, engine, reply, listThreads, threadName, threadInfo, cps, prefix = DEFAULT_PREFIX, setPrefix, nowMs = Date.now() }) {
  const P = prefix
  const raw = text.trim()
  if (!raw.startsWith(P)) return false
  // inside, every command is matched in its "+" form, so one set of patterns serves any prefix
  const T = '+' + raw.slice(P.length).trimStart()
  let m

  if (/^\+\s*help\s*$/i.test(T) || /^\+\s*commands\s*$/i.test(T)) {
    await reply(helpText(P))
  } else if ((m = T.match(/^\+\s*chan?ge\s*prefix(?:\s+(.*))?$/i))) {
    const v = validatePrefix(m[1])
    if (v.error) return await reply(`⚠️ ${v.error}\n\nCurrent prefix: ${P}\nExample: ${P}ChangePrefix .`), true
    if (!setPrefix) return await reply('⚠️ Changing the prefix is not available right now.'), true
    try {
      await setPrefix(v.prefix)
    } catch (e) {
      return await reply(`⚠️ Could not save the new prefix: ${String(e?.message || e).slice(0, 120)}`), true
    }
    await reply(`✅ ${bold('Prefix changed')} to: ${v.prefix}\n\nFrom now on start commands with ${v.prefix} (e.g. ${v.prefix}Help, ${v.prefix}ChangePrefix ${P}).`)
  } else if (/^\+\s*take\s*group\s*ids?\s*$/i.test(T) || /^\+\s*take\s*inbox\s*ids?\s*$/i.test(T)) {
    const wantGroups = /group/i.test(T)
    if (!listThreads) return await reply('⚠️ Chat list is not available right now.'), true
    let threads
    try {
      threads = await listThreads()
    } catch (e) {
      return await reply(`⚠️ Could not load your chats: ${String(e?.message || e).slice(0, 150)}`), true
    }
    await reply(wantGroups ? formatGroups(threads, P) : formatInbox(threads, P))
  } else if (/^\+\s*cp\s*(?:save|edit|lines|unsave|delete|list)\b/i.test(T)) {
    if (!cps) return await reply('⚠️ Saved messages are not available right now.'), true
    await runCp(T, { cps, reply, P })
  } else if (/^\+\s*convo\s*status\s*$/i.test(T)) {
    await reply(engine.convoStatus(await namesFor(engine.convos, threadName)))
  } else if (/^\+\s*scheduler\s*status\s*$/i.test(T)) {
    await reply(engine.scheduleStatus(await namesFor(engine.schedules, threadName)))
  } else if ((m = T.match(/^\+\s*stop\s*convo\s*#?\s*(\d+|all)?\s*$/i))) {
    if (!m[1]) return await reply(`Say which one: ${P}Stop Convo1 (see ${P}Convo Status), or ${P}Stop Convo all.`), true
    const gone = await engine.stopConvo(m[1].toLowerCase())
    await reply(gone.length ? `🛑 ${bold('Stopped')} ${gone.map((c) => `Convo ${c.id} (${c.sent} sent)`).join(', ')}.` : `No running Convo ${m[1]}.`)
  } else if ((m = T.match(/^\+\s*stop\s*scheduler\s*#?\s*(\d+|all)?\s*$/i))) {
    if (!m[1]) return await reply(`Say which one: ${P}Stop Scheduler1 (see ${P}Scheduler Status), or ${P}Stop Scheduler all.`), true
    const gone = await engine.stopSchedule(m[1].toLowerCase())
    await reply(gone.length ? `🛑 ${bold('Cancelled')} ${gone.map((s) => `Scheduler ${s.id}`).join(', ')}.` : `No scheduled Scheduler ${m[1]}.`)
  } else if (/^\+\s*broad\s*cast\s*status\s*$/i.test(T)) {
    await reply(engine.broadcastStatus())
  } else if ((m = T.match(/^\+\s*stop\s*broad\s*cast\s*#?\s*(\d+|all)?\s*$/i))) {
    if (!m[1]) return await reply(`Say which one: ${P}Stop Broadcast1 (see ${P}BroadCast Status), or ${P}Stop Broadcast all.`), true
    const gone = await engine.stopBroadcast(m[1].toLowerCase())
    await reply(gone.length ? `🛑 ${bold('Stopped')} ${gone.map((b) => `Broadcast ${b.id} (${b.sent} sent)`).join(', ')}.` : `No running Broadcast ${m[1]}.`)
  } else if (/^\+\s*broad\s*cast\b/i.test(T)) {
    const rest = T.replace(/^\+\s*broad\s*cast/i, '').trim()
    if (!rest || /^help$/i.test(rest)) return await reply(helpText(P)), true
    let lookup
    if (cps) {
      try {
        await cps.ready()
        lookup = makeLookup(cps)
      } catch (e) {
        return await reply(`⚠️ Could not load your saved messages: ${String(e?.message || e).slice(0, 120)}`), true
      }
    }
    const p = parseBroadcastArgs(rest, nowMs, P, lookup)
    if (p.error) return await reply(`⚠️ ${p.error}\n\nExamples:\n${P}BroadCast 1 "Hello" 3:26PM\n${P}BroadCast groups convo "Hello" 40s`), true
    let count
    try {
      count = (await engine.targets(p.scope)).length
    } catch (e) {
      return await reply(`⚠️ Could not load your chats: ${String(e?.message || e).slice(0, 150)}`), true
    }
    if (!count) return await reply('⚠️ There are no chats to send to for that choice.'), true
    const r = await engine.addBroadcast({ scope: p.scope, text: p.text, lines: p.lines, label: p.label, mode: p.mode, delayMs: p.delayMs, startAt: p.startAt, origin: threadID })
    if (r.error) return await reply(`⚠️ ${r.error}`), true
    const j = r.job
    const gap = engine.gapMs || 5000
    await reply(
      `✅ ${bold(`Broadcast ${j.id} ${p.immediate ? 'started' : 'set'}`)}\nTo: ${SCOPE_LABEL[j.scope]} (${count})\nMessage: ${msgText(j)}\n` +
        `${j.mode === 'convo' ? `Mode: repeating\nDelay: ${formatDelay(j.delayMs)}` : 'Mode: one time'}\n` +
        `Starts: ${p.immediate ? 'now' : formatWhen(j.startAt, nowMs) + shiftNote(p.shifted)}\n` +
        `Pace: 1 message per ${formatDelay(gap)} (about ${formatDelay(count * (j.lines?.length || 1) * gap)} per round${j.lines ? `, every chat gets all ${j.lines.length} lines` : ''})\n\nStop it with ${P}Stop Broadcast${j.id}`
    )
  } else if (/^\+\s*convo\b/i.test(T)) {
    const rest = T.replace(/^\+\s*convo/i, '').trim()
    if (!rest || /^help$/i.test(rest)) return await reply(helpText(P)), true
    let lookup
    if (cps) {
      try {
        await cps.ready()
        lookup = makeLookup(cps)
      } catch (e) {
        return await reply(`⚠️ Could not load your saved messages: ${String(e?.message || e).slice(0, 120)}`), true
      }
    }
    const p = parseConvoArgs(rest, nowMs, P, lookup)
    if (p.error) return await reply(`⚠️ ${p.error}\n\nExample: ${P}Convo "Hello" 5s 3:26PM`), true
    const r = await engine.addConvo({ thread: p.target || threadID, text: p.text, lines: p.lines, label: p.label, delayMs: p.delayMs, startAt: p.startAt, origin: threadID })
    if (r.error) return await reply(`⚠️ ${r.error}`), true
    const j = r.job
    await reply(
      `✅ ${bold(`Convo ${j.id} started`)}\n${await targetLines(j.thread, threadInfo)}\nMessage: ${msgText(j)}\nDelay: ${formatDelay(j.delayMs)}${j.lines ? ' per line, then it starts again from line 1' : ''}\n` +
        `Starts: ${p.immediate ? 'now' : formatWhen(j.startAt, nowMs) + shiftNote(p.shifted)}\n\nStop it with ${P}Stop Convo${j.id}`
    )
  } else if (/^\+\s*scheduler\b/i.test(T)) {
    const rest = T.replace(/^\+\s*scheduler/i, '').trim()
    if (!rest || /^help$/i.test(rest)) return await reply(helpText(P)), true
    let lookup
    if (cps) {
      try {
        await cps.ready()
        lookup = makeLookup(cps)
      } catch (e) {
        return await reply(`⚠️ Could not load your saved messages: ${String(e?.message || e).slice(0, 120)}`), true
      }
    }
    const p = parseSchedulerArgs(rest, nowMs, P, lookup)
    if (p.error) return await reply(`⚠️ ${p.error}\n\nExample: ${P}Scheduler "Good morning" 7:30AM 30-Dec`), true
    const r = await engine.addSchedule({ thread: p.target || threadID, text: p.text, lines: p.lines, label: p.label, at: p.at, origin: threadID })
    if (r.error) return await reply(`⚠️ ${r.error}`), true
    const j = r.job
    await reply(
      `✅ ${bold(`Scheduler ${j.id} set`)}\n${await targetLines(j.thread, threadInfo)}\nMessage: ${msgText(j)}\n` +
        `Time: ${formatWhen(j.at, nowMs)}${shiftNote(p.shifted)}${j.lines ? `\nSends all ${j.lines.length} lines in order, once (${formatDelay(LINES_GAP_MS)} apart)` : ''}\n\nCancel it with ${P}Stop Scheduler${j.id}`
    )
  } else if (/^\+\s*chatgpt\b/i.test(T)) {
    const q = T.replace(/^\+\s*chatgpt/i, '').trim()
    if (!q) return await reply(`Ask something, e.g. ${P}ChatGPT what is the capital of Japan?`), true
    if (/^(reset|clear|new)$/i.test(q)) {
      resetChat(threadID)
      return await reply(`🧹 ${bold('ChatGPT')} memory for this chat is cleared.`), true
    }
    const r = await askChatGPT(threadID, q)
    await reply(r.error ? `⚠️ ${r.error}` : r.answer)
  } else {
    return false // unknown "+something": ignore, it may just be normal chat
  }
  return true
}
