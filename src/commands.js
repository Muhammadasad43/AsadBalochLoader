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
//   +ChatGPT <question> / +ChatGPT reset
//   +TakeGroupID                              list your groups (name, members, ID)
//   +TakeInboxID                              list your people/inbox chats (name, thread ID)
//   +ChangePrefix <new prefix>                change the character commands start with
//   +Help

import { parseDelay, parseWhen, formatDelay, formatWhen } from './time.js'
import { MIN_DELAY_MS, MAX_DELAY_MS, SCOPE_LABEL } from './jobs.js'
import { askChatGPT, resetChat, generateImage } from './chatgpt.js'
import { bold, fixMarkdown } from './format.js'
import { splitLines, previewText } from './lines.js'
import { checkTextLong as checkText, CP_MAX_CHARS } from './cplong.js'

export const WELCOME = 'Welcome to LowfixBaloch Nexus Bot'

export const DEFAULT_PREFIX = '💀'

export function helpText(p = DEFAULT_PREFIX) {
  return [
    bold('LowfixBaloch Nexus Bot'),
    `Prefix: ${p}`,
    '',
    `🔁 ${bold('Convo')}`,
    `${p}Convo [ID] [HaterName: Ali] "message" [delay] [time]`,
    `${p}Convo [ID] [HaterName: Ali] Name [delay] [time]`,
    `${p}Convo Status`,
    `${p}Stop Convo1 · ${p}Stop Convo all`,
    '',
    `⏰ ${bold('Scheduler')}`,
    `${p}Scheduler [ID] [HaterName: Ali] "message" <time>`,
    `${p}Scheduler [ID] [HaterName: Ali] Name <time>`,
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
    `${p}NexusDisconnect` + ' (disconnects THIS account from the bot, deletes its data)',
    '',
    `🕒 ${bold('Formats')}`,
    'Delay: 5s · 2min · 1h (no delay = 45s)',
    'HaterName: that name + a space goes in front of every message line',
    `In a group, anyone may use ${p}ChatGPT. Reply to one of its answers to keep asking, without typing it again.`,
    `${p}ChatGPT generate image of <description> — makes a picture`,
    `${p}ChatGPT bolo/say/repeat <text> — says that text back, no AI used`,
    'Time: 3:26PM · 3:26PM 30-Dec (PKT)',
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

// Optional thread ID, then the "quoted message". Returns { target, text, after } or { error }.
function takeTargetAndMessage(rest, prefix = '+', lookup) {
  let r = rest.trim()
  let target = null
  const tm = r.match(/^(\d{5,})\s+(?=\S)/)
  if (tm) {
    target = tm[1]
    r = r.slice(tm[0].length)
  }

  // optional  [HaterName: Some Name]  (brackets optional): that name goes in front of every message line
  let hater = ''
  const hb = r.match(/^\[\s*hater\s*(?:name)?\s*:\s*([^\]]*?)\s*\]\s*/i)
  if (hb) {
    hater = hb[1].trim()
    r = r.slice(hb[0].length)
    if (!hater) return { error: 'Write the hater name after HaterName: (e.g. [HaterName: Ali]).' }
  } else {
    const hm = r.match(/^hater\s*(?:name)?\s*:\s*/i)
    if (hm) {
      const after = r.slice(hm[0].length)
      // without brackets the name runs until a quote mark or the name of a saved message
      let cut = -1
      let k = 0
      for (const w of after.matchAll(/\S+/g)) {
        if (k > 0 && (new RegExp(`^${Q}`).test(w[0]) || (lookup && lookup(w[0]) !== undefined))) { cut = w.index; break }
        if (k === 0 && new RegExp(`^${Q}`).test(w[0])) break
        k++
      }
      if (cut < 0) return { error: 'After the hater name put the message in "quotes" or a saved name. Tip: [HaterName: Ali] Math1 5s' }
      hater = after.slice(0, cut).trim()
      r = after.slice(cut)
    }
  }
  if (hater) {
    if (hater.length > 60) return { error: 'The hater name is too long (max 60 characters).' }
    if (hater.startsWith(prefix)) return { error: `The hater name cannot start with "${prefix}" (it would be read as a command).` }
  }
  const withHater = (txt) => (hater ? splitLines(txt).map((l) => `${hater} ${l}`).join('\n') : txt)

  if (!new RegExp(`^${Q}`).test(r)) {
    if (!lookup) return { error: 'Put the message inside "quotes".' }
    // not in quotes: it must be the name of a saved message
    const nm = r.match(/^([\p{L}\p{N}_-]{1,30})(?=\s|$)/u)
    if (!nm) return { error: `Put the message inside "quotes", or use a saved name (${prefix}CPList).` }
    const saved = lookup(nm[1])
    if (saved === undefined) return { error: `No saved message called "${nm[1]}". Put the message in "quotes", or save it with ${prefix}CPSave ${nm[1]} > text` }
    const c = checkText(saved, prefix)
    if (c.error) return { error: `The saved message "${nm[1]}": ${c.error} Fix it with ${prefix}CPEdit ${nm[1]} > new text` }
    return { target, text: withHater(c.text), after: r.slice(nm[0].length).trim() }
  }
  const last = Math.max(r.lastIndexOf('"'), r.lastIndexOf('”'), r.lastIndexOf('“'))
  if (last <= 0) return { error: 'Close the message with a quote mark.' }
  const text = r.slice(1, last).trim()
  if (!text) return { error: 'The message is empty.' }
  if (text.length > CP_MAX_CHARS) return { error: `The message is too long (max ${CP_MAX_CHARS} characters).` }
  if (text.trimStart().startsWith(prefix)) return { error: `The message cannot start with "${prefix}" (it would be read as a command).` }
  return { target, text: withHater(text), after: r.slice(last + 1).trim() }
}

const DEFAULT_DELAY_MS = 45_000
const stripBrackets = (s) => s.trim().replace(/^\[\s*/, '').replace(/\s*\]$/, '').trim()

export function parseConvoArgs(rest, nowMs = Date.now(), prefix = '+', lookup) {
  const t = takeTargetAndMessage(rest, prefix, lookup)
  if (t.error) return t
  // no delay given = DEFAULT_DELAY_MS (45s); what follows the message is then read as the start time (if any)
  const dm = t.after.match(/^(\d+(?:\.\d+)?)\s*([a-z]+)\s*(.*)$/i)
  const given = dm ? parseDelay(dm[1] + dm[2]) : null
  let delayMs = DEFAULT_DELAY_MS
  let timeRaw = ''
  if (given !== null) {
    delayMs = given
    timeRaw = dm[3] || ''
  } else {
    timeRaw = t.after
    if (stripBrackets(timeRaw) && parseWhen(stripBrackets(timeRaw), nowMs).error) {
      return { error: dm ? `I do not know the delay unit "${dm[2]}". Use ms, s, min or h.` : 'After the message give the delay (e.g. 5s, 2min) or a start time. Without a delay it is 45s.' }
    }
  }
  if (delayMs < MIN_DELAY_MS) return { error: `The minimum delay is ${formatDelay(MIN_DELAY_MS)}.` }
  if (delayMs > MAX_DELAY_MS) return { error: 'The maximum delay is 24 hours.' }

  let startAt = nowMs
  let shifted = false
  const timeStr = stripBrackets(timeRaw)
  if (timeStr) {
    const w = parseWhen(timeStr, nowMs)
    if (w.error) return { error: w.error }
    if (w.ms <= nowMs) return { error: 'That start time has already passed.' }
    startAt = w.ms
    shifted = w.shifted
  }
  return { target: t.target, text: t.text, delayMs, startAt, shifted, immediate: !timeStr }
}

export function parseSchedulerArgs(rest, nowMs = Date.now(), prefix = '+', lookup) {
  const t = takeTargetAndMessage(rest, prefix, lookup)
  if (t.error) return t
  const timeStr = stripBrackets(t.after)
  if (!timeStr) return { error: 'Give the time after the message, e.g. 3:26PM or 3:26PM 30-Dec.' }
  const w = parseWhen(timeStr, nowMs)
  if (w.error) return { error: w.error }
  if (w.ms <= nowMs) return { error: 'That time has already passed.' }
  return { target: t.target, text: t.text, at: w.ms, shifted: w.shifted }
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
    return { scope, mode, text: p.text, delayMs: p.delayMs, startAt: p.startAt, shifted: p.shifted, immediate: p.immediate }
  }
  const t = takeTargetAndMessage(r, prefix, lookup)
  if (t.error) return t
  if (t.target) return noId
  const timeStr = stripBrackets(t.after)
  if (!timeStr) return { scope, mode, text: t.text, delayMs: 0, startAt: nowMs, shifted: false, immediate: true }
  const w = parseWhen(timeStr, nowMs)
  if (w.error) return { error: w.error }
  if (w.ms <= nowMs) return { error: 'That start time has already passed.' }
  return { scope, mode, text: t.text, delayMs: 0, startAt: w.ms, shifted: w.shifted, immediate: false }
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
      const lines = items.map((c, i) => `${i + 1}. ${c.name} — ${splitLines(c.text).length} message(s) — ${oneLine(c.text, 40)}`)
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
    if ((m = T.match(new RegExp(`^\\+\\s*cp\\s*edit\\s+${CPNAME}\\s*>\\s*([\\s\\S]*)$`, 'iu')))) {
      const r = await cps.edit(m[1], m[2], P)
      return void (await reply(r.error ? `⚠️ ${r.error}` : `✏️ ${bold('Updated')} ${r.item.name} (${r.item.text.length} characters)${trimNote(r)}`))
    }
  } catch (e) {
    return void (await reply(`⚠️ Could not use your saved messages: ${String(e?.message || e).slice(0, 120)}`))
  }
  await reply(`⚠️ Use:\n${P}CPSave Math1 > your text\n${P}CPEdit Math1 > new text\n${P}CPUnsave Math1\n${P}CPList`)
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

// "bolo X" / "say X" / "repeat X" / "say it" (replying to a message): echoes X literally, no AI call.
// Returns the text to send, or null when q is not one of these triggers.
function literalSayText(q, quoted) {
  const m = String(q || '').match(/^(?:bolo|say|repeat|kaho)\b\s*(?:(?:it|that|yeh|ye)\b)?\s*[:.\-]?\s*([\s\S]*)$/i)
  if (!m) return null
  let text = m[1].trim().replace(/^["'.\s]+|["'.\s]+$/g, '')
  if (!text) text = String(quoted || '').trim()
  return text || null
}

export async function handleCommand(text, { isOwner = true, quoted = '', quotedFromMe = false, images = [], groupName = '', askerName = '', history = [], threadID, engine, reply, replyAI, replyImage, disconnectSelf, listThreads, threadName, threadInfo, cps, prefix = DEFAULT_PREFIX, setPrefix, nowMs = Date.now() }) {
  const P = prefix
  const raw = text.trim()
  if (!raw.startsWith(P)) return false
  // inside, every command is matched in its "+" form, so one set of patterns serves any prefix
  const T = '+' + raw.slice(P.length).trimStart()
  let m
  const say = replyAI || reply

  // anyone but the owner may use ChatGPT only
  if (!isOwner && !/^\+\s*chatgpt\b/i.test(T)) return false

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
  } else if (/^\+\s*nexus\s*disconnect\b/i.test(T)) {
    if (!/confirm\s*$/i.test(T)) {
      await reply(
        `⚠️ This disconnects THIS Facebook account from the bot: its login, running Convo/Scheduler/Broadcast jobs and this chat's ChatGPT memory are deleted. This cannot be undone.\n\nTo go ahead: ${P}NexusDisconnect confirm`
      )
    } else if (!disconnectSelf) {
      await reply('⚠️ Disconnecting is not available right now.')
    } else {
      await reply('👋 Disconnecting this account now. It will stop responding.')
      disconnectSelf().catch(() => {})
    }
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
  } else if (/^\+\s*cp\s*(?:save|edit|unsave|delete|list)\b/i.test(T)) {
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
        lookup = (n) => cps.get(n)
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
    const r = await engine.addBroadcast({ scope: p.scope, text: p.text, mode: p.mode, delayMs: p.delayMs, startAt: p.startAt, origin: threadID })
    if (r.error) return await reply(`⚠️ ${r.error}`), true
    const j = r.job
    const gap = engine.gapMs || 5000
    await reply(
      `✅ ${bold(`Broadcast ${j.id} ${p.immediate ? 'started' : 'set'}`)}\nTo: ${SCOPE_LABEL[j.scope]} (${count})\nMessage: ${previewText(j.text, 80)}\n` +
        `${j.mode === 'convo' ? `Mode: repeating\nDelay: ${formatDelay(j.delayMs)}` : 'Mode: one time'}\n` +
        `Starts: ${p.immediate ? 'now' : formatWhen(j.startAt, nowMs) + shiftNote(p.shifted)}\n` +
        `Pace: 1 message per ${formatDelay(gap)} (about ${formatDelay(count * gap)} per round)\n\nStop it with ${P}Stop Broadcast${j.id}`
    )
  } else if (/^\+\s*convo\b/i.test(T)) {
    const rest = T.replace(/^\+\s*convo/i, '').trim()
    if (!rest || /^help$/i.test(rest)) return await reply(helpText(P)), true
    let lookup
    if (cps) {
      try {
        await cps.ready()
        lookup = (n) => cps.get(n)
      } catch (e) {
        return await reply(`⚠️ Could not load your saved messages: ${String(e?.message || e).slice(0, 120)}`), true
      }
    }
    const p = parseConvoArgs(rest, nowMs, P, lookup)
    if (p.error) return await reply(`⚠️ ${p.error}\n\nExample: ${P}Convo "Hello" 5s 3:26PM`), true
    const r = await engine.addConvo({ thread: p.target || threadID, text: p.text, delayMs: p.delayMs, startAt: p.startAt, origin: threadID })
    if (r.error) return await reply(`⚠️ ${r.error}`), true
    const j = r.job
    await reply(
      `✅ ${bold(`Convo ${j.id} started`)}\n${await targetLines(j.thread, threadInfo)}\nMessage: ${previewText(j.text, 80)}\nDelay: ${formatDelay(j.delayMs)}\n` +
        `${splitLines(j.text).length > 1 ? `Sends: line by line, ${splitLines(j.text).length} messages, then starts again from the first\n` : ''}Starts: ${p.immediate ? 'now' : formatWhen(j.startAt, nowMs) + shiftNote(p.shifted)}\n\nStop it with ${P}Stop Convo${j.id}`
    )
  } else if (/^\+\s*scheduler\b/i.test(T)) {
    const rest = T.replace(/^\+\s*scheduler/i, '').trim()
    if (!rest || /^help$/i.test(rest)) return await reply(helpText(P)), true
    let lookup
    if (cps) {
      try {
        await cps.ready()
        lookup = (n) => cps.get(n)
      } catch (e) {
        return await reply(`⚠️ Could not load your saved messages: ${String(e?.message || e).slice(0, 120)}`), true
      }
    }
    const p = parseSchedulerArgs(rest, nowMs, P, lookup)
    if (p.error) return await reply(`⚠️ ${p.error}\n\nExample: ${P}Scheduler "Good morning" 7:30AM 30-Dec`), true
    const r = await engine.addSchedule({ thread: p.target || threadID, text: p.text, at: p.at, origin: threadID })
    if (r.error) return await reply(`⚠️ ${r.error}`), true
    const j = r.job
    await reply(
      `✅ ${bold(`Scheduler ${j.id} set`)}\n${await targetLines(j.thread, threadInfo)}\nMessage: ${previewText(j.text, 80)}\n` +
        `${splitLines(j.text).length > 1 ? `Sends: all ${splitLines(j.text).length} lines, first to last, once\n` : ''}Time: ${formatWhen(j.at, nowMs)}${shiftNote(p.shifted)}\n\nCancel it with ${P}Stop Scheduler${j.id}`
    )
  } else if (/^\+\s*chatgpt\b/i.test(T)) {
    let q = T.replace(/^\+\s*chatgpt/i, '').trim()
    if (/^(reset|clear|new)$/i.test(q)) {
      if (!isOwner) return await reply('⚠️ Only the owner can reset the ChatGPT memory.'), true
      resetChat(threadID)
      return await reply(`🧹 ${bold('ChatGPT')} memory for this chat is cleared.`), true
    }
    // replying to a message with the command (or just replying to one of its own answers): it gets that message too
    if (!q && quoted) q = 'Translate this message to English and explain what it means.'
    if (!q && !images.length) return await reply(`Ask something, e.g. ${P}ChatGPT what is the capital of Japan?\nOr reply to a message with ${P}ChatGPT what does he say\nOr just reply to one of my answers to keep asking, without typing ${P}ChatGPT again.`), true

    // "bolo X" / "say X" / "repeat X" / "say it" (replying to something): says X back, literally, no AI call
    const lit = literalSayText(q, quoted)
    if (lit !== null) return await say(lit), true

    // "generate/draw/make an image of X"
    const img = q.match(/^(?:generate|create|make|draw)\s+(?:an?\s+|some\s+)?(?:image|picture|photo|art)(?:\s+of)?\s*[:,-]?\s*(.+)$/i)
    if (img) {
      const r = await generateImage(img[1].trim())
      if (r.error) return await reply(`⚠️ ${r.error}`), true
      if (!replyImage) return await reply('⚠️ Sending images is not available right now.'), true
      try {
        await replyImage(r.filePath, '')
      } catch (e) {
        await reply(`⚠️ Could not send the image: ${String(e?.message || e).slice(0, 150)}`)
      } finally {
        r.cleanup?.()
      }
      return true
    }

    const prompt = quoted
      ? `I am replying to this chat message${quotedFromMe ? ' (written by me)' : ''}:\n\"\"\"\n${quoted}\n\"\"\"\n\nMy request: ${q || '(see the attached image)'}`
      : q || 'Describe this image, and read out any text it contains.'
    const r = await askChatGPT(threadID, prompt, { images, context: { groupName, askerName, history } })
    await say(r.error ? `⚠️ ${r.error}` : fixMarkdown(r.answer))
  } else {
    return false // unknown "+something": ignore, it may just be normal chat
  }
  return true
}
