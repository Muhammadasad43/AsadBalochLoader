// Running convos (repeat a message), scheduled messages and broadcasts. All survive restarts (stored via storage.js).

import { kvGet, kvSet } from './storage.js'
import { formatDelay, formatWhen } from './time.js'
import { bold } from './format.js'

const envNum = (name, dflt) => {
  const n = Number(process.env[name])
  return Number.isFinite(n) && n >= 0 ? n : dflt
}
export const MIN_DELAY_MS = envNum('MIN_DELAY_MS', 1000)
export const MAX_DELAY_MS = 24 * 60 * 60 * 1000
const MAX_CONVOS = envNum('MAX_CONVOS', 5)
const MAX_SCHEDULES = envNum('MAX_SCHEDULES', 50)
const MAX_BROADCASTS = envNum('MAX_BROADCASTS', 3)
// Broadcasts send to many chats, so they are paced: one message per gap, shared by all running broadcasts.
export const BROADCAST_GAP_MS = Math.max(1000, envNum('BROADCAST_GAP_MS', 5000))
const BROADCAST_FAIL_STREAK = 10 // this many rejected sends in a row = Facebook is blocking us: stop
export const SCOPE_LABEL = { all: 'All chats', inbox: 'Inbox chats', groups: 'Groups' }
// a saved message sent line by line from Scheduler / BroadCast: pause between two lines
export const LINES_GAP_MS = Math.max(1000, envNum('LINES_GAP_MS', 3000))
const FAIL_STOP_MS = 10 * 60 * 1000
const MISSED_AFTER_MS = 10 * 60 * 1000
const MAX_TIMER_MS = 2 ** 31 - 1

export class JobEngine {
  // send(threadID, text) must return a promise and throw when not connected
  // listThreads() returns every chat [{ threadID, isGroup, … }] (used by broadcasts)
  constructor({ send, listThreads }) {
    this.send = send
    this.listThreads = listThreads
    this.broadcasts = new Map()
    this.nextBroadcast = 1
    this.nextSlot = 0 // earliest time the next broadcast message may go out
    this.gapMs = BROADCAST_GAP_MS
    this.convos = new Map()
    this.schedules = new Map()
    this.nextConvo = 1
    this.nextSchedule = 1
  }

  // ── persistence ─────────────────────────────────────────────────────
  async #save() {
    const state = {
      nextConvo: this.nextConvo,
      nextSchedule: this.nextSchedule,
      convos: [...this.convos.values()].map(({ id, thread, text, delayMs, startAt, origin, lines, label, pos }) => ({ id, thread, text, delayMs, startAt, origin, lines, label, pos })),
      schedules: [...this.schedules.values()].map(({ id, thread, text, at, origin, lines, label, idx }) => ({ id, thread, text, at, origin, lines, label, idx })),
      nextBroadcast: this.nextBroadcast,
      broadcasts: [...this.broadcasts.values()].map(({ id, scope, mode, text, delayMs, startAt, origin, sent, failed, rounds, pending, roundTotal, roundDone, lines, label, lineIdx }) => ({ id, scope, mode, text, delayMs, startAt, origin, sent, failed, rounds, pending, roundTotal, roundDone, lines, label, lineIdx })),
    }
    try {
      await kvSet('jobs', JSON.stringify(state))
    } catch (e) {
      console.log(`[jobs] could not save: ${e?.message || e}`)
    }
  }

  async load() {
    let state = null
    try {
      const raw = await kvGet('jobs')
      state = raw ? JSON.parse(raw) : null
    } catch (e) {
      console.log(`[jobs] could not load: ${e?.message || e}`)
    }
    if (!state) return
    this.nextConvo = state.nextConvo || 1
    this.nextSchedule = state.nextSchedule || 1
    let i = 0
    for (const c of state.convos || []) {
      const job = this.#newConvo(c)
      this.convos.set(job.id, job)
      this.#armConvo(job, 4000 + i++ * 700) // let the Facebook connection come up first
    }
    for (const s of state.schedules || []) {
      const job = { ...s, timer: null, stopped: false, tries: 0 }
      this.schedules.set(job.id, job)
      if (!(job.idx > 0) && Date.now() - job.at > MISSED_AFTER_MS) {
        this.schedules.delete(job.id)
        setTimeout(() => this.#tell(job.origin, `⚠️ Scheduler ${job.id} was missed (the bot was offline at ${formatWhen(job.at)}). Nothing was sent.`), 8000)
      } else {
        this.#armSchedule(job, 4000 + i++ * 700)
      }
    }
    this.nextBroadcast = state.nextBroadcast || 1
    for (const b of state.broadcasts || []) {
      const job = this.#newBroadcast(b)
      if (!job.pending && job.mode === 'once' && Date.now() - job.startAt > MISSED_AFTER_MS) {
        setTimeout(() => this.#tell(job.origin, `⚠️ Broadcast ${job.id} was missed (the bot was offline at ${formatWhen(job.startAt)}). Nothing was sent.`), 8000)
        continue
      }
      this.broadcasts.set(job.id, job)
      this.#armBroadcast(job, 4000 + i++ * 700)
    }
    await this.#save()
    if (this.convos.size || this.schedules.size || this.broadcasts.size) {
      console.log(`[jobs] restored ${this.convos.size} convo(s), ${this.schedules.size} scheduled message(s), ${this.broadcasts.size} broadcast(s)`)
    }
  }

  async #tell(thread, text) {
    try {
      await this.send(thread, text)
    } catch {
      /* the chat is unreachable: nothing more to do */
    }
  }

  // ── convos ──────────────────────────────────────────────────────────
  // a saved message sent line by line: { lines: [...], label: 'Math1' }; text is then just its name
  #newConvo(c) {
    const lines = linesOf(c.lines)
    return { id: c.id, thread: String(c.thread), text: lines ? String(c.label || c.text || '') : c.text, lines, label: lines ? String(c.label || '') : '', pos: lines ? (Number(c.pos) || 0) % lines.length : 0, delayMs: c.delayMs, startAt: c.startAt, origin: String(c.origin || c.thread), sent: 0, timer: null, stopped: false, failSince: 0, lastErr: null }
  }

  async addConvo({ thread, text, delayMs, startAt, origin, lines, label }) {
    if (this.convos.size >= MAX_CONVOS) return { error: `You already have ${this.convos.size} convos running (limit ${MAX_CONVOS}). Stop one first.` }
    const job = this.#newConvo({ id: this.nextConvo++, thread, text, delayMs, startAt, origin, lines, label })
    this.convos.set(job.id, job)
    this.#armConvo(job, Math.max(0, startAt - Date.now()))
    await this.#save()
    return { job }
  }

  #armConvo(c, wait) {
    clearTimeout(c.timer)
    c.timer = setTimeout(() => {
      this.#tickConvo(c).catch((e) => console.log(`[convo ${c.id}] error: ${e?.message || e}`))
    }, Math.min(wait, MAX_TIMER_MS))
  }

  async #tickConvo(c) {
    if (c.stopped) return
    if (c.startAt - Date.now() > 1000) return this.#armConvo(c, c.startAt - Date.now()) // started early by a long timer
    const began = Date.now()
    try {
      await this.send(c.thread, c.lines ? c.lines[c.pos] : c.text)
      if (c.lines) {
        c.pos = (c.pos + 1) % c.lines.length // after the last line it starts again with the first
        await this.#save()
      }
      c.sent += 1
      c.failSince = 0
      c.lastErr = null
    } catch (e) {
      c.lastErr = String(e?.message || e)
      if (!c.failSince) c.failSince = began
      console.log(`[convo ${c.id}] send failed: ${c.lastErr}`)
      if (began - c.failSince > FAIL_STOP_MS) {
        this.#dropConvo(c)
        await this.#save()
        await this.#tell(c.origin, `🛑 Convo ${c.id} stopped: it could not send for 10 minutes (${c.lastErr}).`)
        return
      }
    }
    if (c.stopped) return
    const wait = c.failSince ? Math.max(c.delayMs, 2000) : Math.max(c.delayMs - (Date.now() - began), 100)
    this.#armConvo(c, wait)
  }

  #dropConvo(c) {
    c.stopped = true
    clearTimeout(c.timer)
    this.convos.delete(c.id)
  }

  async stopConvo(which) {
    const list = which === 'all' ? [...this.convos.values()] : [this.convos.get(Number(which))].filter(Boolean)
    for (const c of list) this.#dropConvo(c)
    if (list.length) await this.#save()
    return list
  }

  // ── scheduled messages ──────────────────────────────────────────────
  async addSchedule({ thread, text, at, origin, lines, label }) {
    if (this.schedules.size >= MAX_SCHEDULES) return { error: `Too many scheduled messages (limit ${MAX_SCHEDULES}).` }
    const ls = linesOf(lines)
    const job = { id: this.nextSchedule++, thread: String(thread), text: ls ? String(label || text || '') : text, lines: ls, label: ls ? String(label || '') : '', idx: 0, at, origin: String(origin || thread), timer: null, stopped: false, tries: 0 }
    this.schedules.set(job.id, job)
    this.#armSchedule(job, Math.max(0, at - Date.now()))
    await this.#save()
    return { job }
  }

  #armSchedule(s, wait) {
    clearTimeout(s.timer)
    s.timer = setTimeout(() => {
      const left = s.at - Date.now()
      if (left > 1000) return this.#armSchedule(s, left) // long wait: the timer was capped, keep waiting
      this.#fireSchedule(s).catch((e) => console.log(`[scheduler ${s.id}] error: ${e?.message || e}`))
    }, Math.min(wait, MAX_TIMER_MS))
  }

  async #fireSchedule(s) {
    if (s.stopped) return
    try {
      if (s.lines) {
        // every line is its own message, first to last, once (a retry carries on where it stopped)
        while (s.idx < s.lines.length) {
          if (s.stopped) return
          await this.send(s.thread, s.lines[s.idx])
          s.idx += 1
          s.tries = 0
          if (s.idx < s.lines.length) {
            await this.#save()
            await this.#nap(s, LINES_GAP_MS)
          }
        }
      } else await this.send(s.thread, s.text)
      if (s.stopped) return
      s.stopped = true
      this.schedules.delete(s.id)
      await this.#save()
      console.log(`[scheduler ${s.id}] sent`)
    } catch (e) {
      s.tries += 1
      console.log(`[scheduler ${s.id}] send failed (${s.tries}/5): ${e?.message || e}`)
      if (s.tries >= 5) {
        s.stopped = true
        this.schedules.delete(s.id)
        await this.#save()
        await this.#tell(s.origin, `❌ Scheduler ${s.id} could not be sent: ${e?.message || e}`)
        return
      }
      this.#armSchedule(s, 30_000)
    }
  }

  async stopSchedule(which) {
    const list = which === 'all' ? [...this.schedules.values()] : [this.schedules.get(Number(which))].filter(Boolean)
    for (const s of list) {
      s.stopped = true
      clearTimeout(s.timer)
      this.schedules.delete(s.id)
    }
    if (list.length) await this.#save()
    return list
  }

  // ── broadcasts ──────────────────────────────────────────────────────
  // One message to many chats (scope: all | inbox | groups). mode "once" = a single round, "convo" = a round every delayMs.
  // The list of chats is read when each round starts, so new chats are included.
  #newBroadcast(b) {
    return {
      id: b.id, scope: SCOPE_LABEL[b.scope] ? b.scope : 'all', mode: b.mode === 'convo' ? 'convo' : 'once', text: linesOf(b.lines) ? String(b.label || b.text || '') : b.text, delayMs: b.delayMs || 0,
      lines: linesOf(b.lines), label: linesOf(b.lines) ? String(b.label || '') : '', lineIdx: Number(b.lineIdx) || 0,
      startAt: b.startAt, origin: String(b.origin), sent: b.sent || 0, failed: b.failed || 0, rounds: b.rounds || 0,
      pending: Array.isArray(b.pending) ? b.pending.map(String) : null, roundTotal: b.roundTotal || 0, roundDone: b.roundDone || 0,
      timer: null, stopped: false, halted: false, running: false, failSince: 0, streak: 0, lastErr: null,
    }
  }

  async targets(scope) {
    if (!this.listThreads) throw new Error('the chat list is not available')
    const all = await this.listThreads()
    return all.filter((t) => (scope === 'groups' ? t.isGroup : scope === 'inbox' ? !t.isGroup : true))
  }

  async addBroadcast({ scope, text, mode, delayMs, startAt, origin, lines, label }) {
    if (this.broadcasts.size >= MAX_BROADCASTS) return { error: `You already have ${this.broadcasts.size} broadcasts running (limit ${MAX_BROADCASTS}). Stop one first.` }
    const job = this.#newBroadcast({ id: this.nextBroadcast++, scope, text, mode, delayMs, startAt, origin, lines, label })
    this.broadcasts.set(job.id, job)
    this.#armBroadcast(job, Math.max(0, startAt - Date.now()))
    await this.#save()
    return { job }
  }

  #armBroadcast(b, wait) {
    clearTimeout(b.timer)
    b.timer = setTimeout(() => {
      this.#runBroadcast(b).catch((e) => console.log(`[broadcast ${b.id}] error: ${e?.message || e}`))
    }, Math.min(wait, MAX_TIMER_MS))
  }

  // waits (in short steps, so a stop is noticed quickly) for this broadcast's turn to send
  async #slot(b) {
    const at = Math.max(Date.now(), this.nextSlot)
    this.nextSlot = at + this.gapMs
    await this.#nap(b, at - Date.now())
  }

  async #nap(b, ms) {
    const end = Date.now() + ms
    while (!b.stopped && !b.halted) {
      const left = end - Date.now()
      if (left <= 0) return
      await new Promise((r) => setTimeout(r, Math.min(left, 1000)))
    }
  }

  async #endBroadcast(b, note) {
    b.stopped = true
    clearTimeout(b.timer)
    this.broadcasts.delete(b.id)
    await this.#save()
    if (note) await this.#tell(b.origin, note)
  }

  async #runBroadcast(b) {
    if (b.stopped || b.halted || b.running) return
    const left = b.startAt - Date.now()
    if (left > 1000) return this.#armBroadcast(b, left) // long wait: the timer was capped, keep waiting
    b.running = true
    try {
      const began = Date.now()
      if (!b.pending) {
        let list
        try {
          list = await this.targets(b.scope)
        } catch (e) {
          b.lastErr = String(e?.message || e)
          if (!b.failSince) b.failSince = Date.now()
          console.log(`[broadcast ${b.id}] could not load the chats: ${b.lastErr}`)
          if (Date.now() - b.failSince > FAIL_STOP_MS) return await this.#endBroadcast(b, `🛑 Broadcast ${b.id} stopped: could not load your chats for 10 minutes (${b.lastErr}).`)
          return this.#armBroadcast(b, 30_000)
        }
        if (b.stopped || b.halted) return
        b.failSince = 0
        b.pending = list.map((t) => String(t.threadID))
        b.roundTotal = b.pending.length
        b.roundDone = 0
        await this.#save()
      }
      while (b.pending.length && !b.stopped && !b.halted) {
        await this.#slot(b)
        if (b.stopped || b.halted) return
        try {
          await this.send(b.pending[0], b.lines ? b.lines[b.lineIdx] : b.text)
          b.sent += 1
          if (b.lines && b.lineIdx + 1 < b.lines.length) b.lineIdx += 1 // next line of the same chat
          else {
            b.lineIdx = 0
            b.roundDone += 1
            b.pending.shift()
          }
          b.failSince = 0
          b.streak = 0
          b.lastErr = null
        } catch (e) {
          const msg = String(e?.message || e)
          b.lastErr = msg
          if (/not connected/i.test(msg)) {
            // connection problem, not this chat's fault: wait and try the same chat again
            if (!b.failSince) b.failSince = Date.now()
            console.log(`[broadcast ${b.id}] waiting for Facebook: ${msg}`)
            if (Date.now() - b.failSince > FAIL_STOP_MS) return await this.#endBroadcast(b, `🛑 Broadcast ${b.id} stopped: not connected to Facebook for 10 minutes. ${b.sent} sent so far.`)
            await this.#nap(b, 15_000)
            continue
          }
          console.log(`[broadcast ${b.id}] could not send to ${b.pending[0]}: ${msg.slice(0, 120)}`)
          b.failed += 1
          b.roundDone += 1
          b.pending.shift()
          b.lineIdx = 0 // skip the rest of this chat
          b.streak += 1
          if (b.streak >= BROADCAST_FAIL_STREAK) {
            return await this.#endBroadcast(b, `🛑 Broadcast ${b.id} stopped: Facebook rejected ${BROADCAST_FAIL_STREAK} messages in a row (${msg.slice(0, 100)}). ${b.sent} sent so far.`)
          }
        }
        await this.#save()
      }
      if (b.stopped || b.halted) return
      b.rounds += 1
      b.pending = null
      if (b.mode === 'once') {
        return await this.#endBroadcast(b, `✅ Broadcast ${b.id} finished: ${b.sent} sent${b.failed ? `, ${b.failed} failed` : ''}.`)
      }
      b.startAt = Math.max(began + b.delayMs, Date.now() + 100)
      await this.#save()
      this.#armBroadcast(b, b.startAt - Date.now())
    } finally {
      b.running = false
    }
  }

  async stopBroadcast(which) {
    const list = which === 'all' ? [...this.broadcasts.values()] : [this.broadcasts.get(Number(which))].filter(Boolean)
    for (const b of list) {
      b.stopped = true
      clearTimeout(b.timer)
      this.broadcasts.delete(b.id)
    }
    if (list.length) await this.#save()
    return list
  }

  // ── status text ─────────────────────────────────────────────────────
  // names: { threadID: "chat name" } (looked up by the caller)
  convoStatus(names = {}) {
    if (!this.convos.size) return 'No convos running.'
    return [...this.convos.values()]
      .sort((a, b) => a.id - b.id)
      .map((c) => {
        const waiting = c.startAt > Date.now()
        return (
          `${bold(`Convo ${c.id}`)}\n` +
          `${chatLines(c.thread, names)}\n` +
          `Message: ${msgOf(c)}${c.lines ? ` • next: line ${c.pos + 1}` : ''}\n` +
          `Delay: ${formatDelay(c.delayMs)}\n` +
          `Time: ${formatWhen(c.startAt)}\n` +
          `Status: ${waiting ? 'waiting to start' : `running • ${c.sent} sent`}${c.failSince ? ' • ⚠️ retrying' : ''}`
        )
      })
      .join('\n\n')
  }

  scheduleStatus(names = {}) {
    if (!this.schedules.size) return 'No scheduled messages.'
    return [...this.schedules.values()]
      .sort((a, b) => a.id - b.id)
      .map((s) => `${bold(`Scheduler ${s.id}`)}\n${chatLines(s.thread, names)}\nMessage: ${msgOf(s)}\nTime: ${formatWhen(s.at)}`)
      .join('\n\n')
  }

  broadcastStatus() {
    if (!this.broadcasts.size) return 'No broadcasts running.'
    return [...this.broadcasts.values()]
      .sort((a, b) => a.id - b.id)
      .map((b) => {
        const waiting = !b.pending && b.startAt > Date.now()
        const state = b.pending ? `sending • ${b.roundDone}/${b.roundTotal} this round` : waiting ? (b.rounds ? 'waiting for the next round' : 'waiting to start') : 'starting'
        return (
          `${bold(`Broadcast ${b.id}`)}\n` +
          `To: ${SCOPE_LABEL[b.scope]}\n` +
          `Message: ${msgOf(b)}\n` +
          `${b.mode === 'convo' ? `Mode: repeating every ${formatDelay(b.delayMs)}` : 'Mode: one time'}\n` +
          `${b.rounds ? 'Next' : 'Time'}: ${formatWhen(b.startAt)}\n` +
          `Status: ${state} • ${b.sent} sent total${b.failed ? ` • ${b.failed} failed` : ''}${b.failSince ? ' • ⚠️ retrying' : ''}`
        )
      })
      .join('\n\n')
  }

  shutdown() {
    for (const b of this.broadcasts.values()) {
      b.halted = true
      clearTimeout(b.timer)
    }
    for (const c of this.convos.values()) clearTimeout(c.timer)
    for (const s of this.schedules.values()) clearTimeout(s.timer)
  }
}

const chatLines = (id, names) => `Chat: ${names?.[id] || '(name unavailable)'}\nID: ${id}`
const preview = (t) => (t.length > 60 ? t.slice(0, 60) + '…' : t)
const linesOf = (l) => (Array.isArray(l) && l.length ? l.map(String) : null)
const msgOf = (j) => (j.lines ? `${j.label} · ${j.lines.length} lines` : preview(j.text))
