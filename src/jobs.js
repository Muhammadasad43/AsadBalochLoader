// Running convos (repeat a message), scheduled messages and broadcasts. All survive restarts (stored via storage.js).

import { kvGet, kvSet } from './storage.js'
import { formatDelay, formatWhen } from './time.js'
import { bold } from './format.js'
import { splitLines, previewText, LINE_GAP_MS } from './lines.js'

const acct = (a) => (a ? String(a) : null) // the Facebook account a job belongs to (null = before accounts existed)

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
    this.nextSlots = new Map() // per account: earliest time its next broadcast message may go out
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
      convos: [...this.convos.values()].map(({ id, thread, text, delayMs, startAt, origin, account, next }) => ({ id, thread, text, delayMs, startAt, origin, account, next })),
      schedules: [...this.schedules.values()].map(({ id, thread, text, at, origin, account }) => ({ id, thread, text, at, origin, account })),
      nextBroadcast: this.nextBroadcast,
      broadcasts: [...this.broadcasts.values()].map(({ id, scope, mode, text, delayMs, startAt, origin, account, sent, failed, rounds, pending, roundTotal, roundDone }) => ({ id, scope, mode, text, delayMs, startAt, origin, account, sent, failed, rounds, pending, roundTotal, roundDone })),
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
      const job = { ...s, account: acct(s.account), timer: null, stopped: false, tries: 0 }
      this.schedules.set(job.id, job)
      if (Date.now() - job.at > MISSED_AFTER_MS) {
        this.schedules.delete(job.id)
        setTimeout(() => this.#tell(job.origin, `⚠️ Scheduler ${job.id} was missed (the bot was offline at ${formatWhen(job.at)}). Nothing was sent.`, job.account), 8000)
      } else {
        this.#armSchedule(job, 4000 + i++ * 700)
      }
    }
    this.nextBroadcast = state.nextBroadcast || 1
    for (const b of state.broadcasts || []) {
      const job = this.#newBroadcast(b)
      if (!job.pending && job.mode === 'once' && Date.now() - job.startAt > MISSED_AFTER_MS) {
        setTimeout(() => this.#tell(job.origin, `⚠️ Broadcast ${job.id} was missed (the bot was offline at ${formatWhen(job.startAt)}). Nothing was sent.`, job.account), 8000)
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

  async #tell(thread, text, account) {
    try {
      await this.send(thread, text, account)
    } catch {
      /* the chat is unreachable: nothing more to do */
    }
  }

  // ── convos ──────────────────────────────────────────────────────────
  #newConvo(c) {
    return { id: c.id, thread: String(c.thread), text: c.text, delayMs: c.delayMs, startAt: c.startAt, origin: String(c.origin || c.thread), account: acct(c.account), sent: 0, next: c.next || 0, timer: null, stopped: false, failSince: 0, lastErr: null }
  }

  // The jobs of one account (an account never sees or controls another account's jobs).
  #mine(map, account) {
    const a = acct(account)
    return [...map.values()].filter((j) => j.account === a)
  }

  async addConvo({ thread, text, delayMs, startAt, origin, account }) {
    const mine = this.#mine(this.convos, account).length
    if (mine >= MAX_CONVOS) return { error: `You already have ${mine} convos running (limit ${MAX_CONVOS}). Stop one first.` }
    const job = this.#newConvo({ id: this.nextConvo++, thread, text, delayMs, startAt, origin, account })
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
      // a text with line breaks is several messages: one line per tick, then back to the first line
      const lines = splitLines(c.text)
      await this.send(c.thread, lines[c.next % lines.length], c.account)
      c.next = (c.next + 1) % lines.length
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
        await this.#tell(c.origin, `🛑 Convo ${c.id} stopped: it could not send for 10 minutes (${c.lastErr}).`, c.account)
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

  async stopConvo(which, account) {
    const a = acct(account)
    const list = which === 'all' ? this.#mine(this.convos, a) : [this.convos.get(Number(which))].filter((c) => c && c.account === a)
    for (const c of list) this.#dropConvo(c)
    if (list.length) await this.#save()
    return list
  }

  // ── scheduled messages ──────────────────────────────────────────────
  async addSchedule({ thread, text, at, origin, account }) {
    if (this.#mine(this.schedules, account).length >= MAX_SCHEDULES) return { error: `Too many scheduled messages (limit ${MAX_SCHEDULES}).` }
    const job = { id: this.nextSchedule++, thread: String(thread), text, at, origin: String(origin || thread), account: acct(account), timer: null, stopped: false, tries: 0 }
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
      // every line is one message, sent first to last (a retry continues where it stopped)
      const lines = splitLines(s.text)
      s.lineIdx = s.lineIdx || 0
      while (s.lineIdx < lines.length) {
        if (s.stopped) return
        await this.send(s.thread, lines[s.lineIdx], s.account)
        s.lineIdx += 1
        if (s.lineIdx < lines.length) await new Promise((r) => setTimeout(r, LINE_GAP_MS))
      }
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
        await this.#tell(s.origin, `❌ Scheduler ${s.id} could not be sent: ${e?.message || e}`, s.account)
        return
      }
      this.#armSchedule(s, 30_000)
    }
  }

  async stopSchedule(which, account) {
    const a = acct(account)
    const list = which === 'all' ? this.#mine(this.schedules, a) : [this.schedules.get(Number(which))].filter((s) => s && s.account === a)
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
      id: b.id, account: acct(b.account), scope: SCOPE_LABEL[b.scope] ? b.scope : 'all', mode: b.mode === 'convo' ? 'convo' : 'once', text: b.text, delayMs: b.delayMs || 0,
      startAt: b.startAt, origin: String(b.origin), sent: b.sent || 0, failed: b.failed || 0, rounds: b.rounds || 0,
      pending: Array.isArray(b.pending) ? b.pending.map(String) : null, roundTotal: b.roundTotal || 0, roundDone: b.roundDone || 0,
      timer: null, stopped: false, halted: false, running: false, failSince: 0, streak: 0, lastErr: null, lineIdx: 0,
    }
  }

  async targets(scope, account) {
    if (!this.listThreads) throw new Error('the chat list is not available')
    const all = await this.listThreads(acct(account))
    return all.filter((t) => (scope === 'groups' ? t.isGroup : scope === 'inbox' ? !t.isGroup : true))
  }

  async addBroadcast({ scope, text, mode, delayMs, startAt, origin, account }) {
    const mine = this.#mine(this.broadcasts, account).length
    if (mine >= MAX_BROADCASTS) return { error: `You already have ${mine} broadcasts running (limit ${MAX_BROADCASTS}). Stop one first.` }
    const job = this.#newBroadcast({ id: this.nextBroadcast++, scope, text, mode, delayMs, startAt, origin, account })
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
    const k = b.account || ''
    const at = Math.max(Date.now(), this.nextSlots.get(k) || 0)
    this.nextSlots.set(k, at + this.gapMs)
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

  // Sends every line of the text to the chat at the front of the queue, first to last.
  // Returns false when the broadcast was stopped half way. A retry continues at the line where it stopped.
  async #sendLines(b) {
    const lines = splitLines(b.text)
    while (b.lineIdx < lines.length) {
      await this.send(b.pending[0], lines[b.lineIdx], b.account)
      b.lineIdx += 1
      if (b.lineIdx < lines.length) {
        await this.#nap(b, LINE_GAP_MS)
        if (b.stopped || b.halted) return false
      }
    }
    b.lineIdx = 0
    return true
  }

  async #endBroadcast(b, note) {
    b.stopped = true
    clearTimeout(b.timer)
    this.broadcasts.delete(b.id)
    await this.#save()
    if (note) await this.#tell(b.origin, note, b.account)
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
          list = await this.targets(b.scope, b.account)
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
          if (!(await this.#sendLines(b))) return
          b.sent += 1
          b.roundDone += 1
          b.pending.shift()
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
          b.lineIdx = 0
          b.pending.shift()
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

  async stopBroadcast(which, account) {
    const a = acct(account)
    const list = which === 'all' ? this.#mine(this.broadcasts, a) : [this.broadcasts.get(Number(which))].filter((b) => b && b.account === a)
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
  convoStatus(names = {}, account) {
    const mine = this.#mine(this.convos, account)
    if (!mine.length) return 'No convos running.'
    return mine
      .sort((a, b) => a.id - b.id)
      .map((c) => {
        const waiting = c.startAt > Date.now()
        return (
          `${bold(`Convo ${c.id}`)}\n` +
          `${chatLines(c.thread, names)}\n` +
          `Message: ${preview(c.text)}\n` +
          `Delay: ${formatDelay(c.delayMs)}\n` +
          `Time: ${formatWhen(c.startAt)}\n` +
          `Status: ${waiting ? 'waiting to start' : `running • ${c.sent} sent`}${c.failSince ? ' • ⚠️ retrying' : ''}`
        )
      })
      .join('\n\n')
  }

  scheduleStatus(names = {}, account) {
    const mine = this.#mine(this.schedules, account)
    if (!mine.length) return 'No scheduled messages.'
    return mine
      .sort((a, b) => a.id - b.id)
      .map((s) => `${bold(`Scheduler ${s.id}`)}\n${chatLines(s.thread, names)}\nMessage: ${preview(s.text)}\nTime: ${formatWhen(s.at)}`)
      .join('\n\n')
  }

  broadcastStatus(account) {
    const mine = this.#mine(this.broadcasts, account)
    if (!mine.length) return 'No broadcasts running.'
    return mine
      .sort((a, b) => a.id - b.id)
      .map((b) => {
        const waiting = !b.pending && b.startAt > Date.now()
        const state = b.pending ? `sending • ${b.roundDone}/${b.roundTotal} this round` : waiting ? (b.rounds ? 'waiting for the next round' : 'waiting to start') : 'starting'
        return (
          `${bold(`Broadcast ${b.id}`)}\n` +
          `To: ${SCOPE_LABEL[b.scope]}\n` +
          `Message: ${preview(b.text)}\n` +
          `${b.mode === 'convo' ? `Mode: repeating every ${formatDelay(b.delayMs)}` : 'Mode: one time'}\n` +
          `${b.rounds ? 'Next' : 'Time'}: ${formatWhen(b.startAt)}\n` +
          `Status: ${state} • ${b.sent} sent total${b.failed ? ` • ${b.failed} failed` : ''}${b.failSince ? ' • ⚠️ retrying' : ''}`
        )
      })
      .join('\n\n')
  }

  // ── accounts ────────────────────────────────────────────────────────
  // The engine as ONE Facebook account sees it: the same methods (so commands.js needs no changes),
  // but it only lists and controls that account's own jobs.
  forAccount(account) {
    const a = acct(account)
    const e = this
    const mapOf = (m) => new Map(e.#mine(m, a).map((j) => [j.id, j]))
    return {
      get gapMs() { return e.gapMs },
      get convos() { return mapOf(e.convos) },
      get schedules() { return mapOf(e.schedules) },
      get broadcasts() { return mapOf(e.broadcasts) },
      addConvo: (o) => e.addConvo({ ...o, account: a }),
      stopConvo: (w) => e.stopConvo(w, a),
      convoStatus: (n) => e.convoStatus(n, a),
      addSchedule: (o) => e.addSchedule({ ...o, account: a }),
      stopSchedule: (w) => e.stopSchedule(w, a),
      scheduleStatus: (n) => e.scheduleStatus(n, a),
      addBroadcast: (o) => e.addBroadcast({ ...o, account: a }),
      stopBroadcast: (w) => e.stopBroadcast(w, a),
      broadcastStatus: () => e.broadcastStatus(a),
      targets: (scope) => e.targets(scope, a),
    }
  }

  // Jobs saved before accounts existed have no owner: give them to this account.
  async adoptOrphans(account) {
    const a = acct(account)
    if (!a) return 0
    let n = 0
    for (const j of [...this.convos.values(), ...this.schedules.values(), ...this.broadcasts.values()]) {
      if (!j.account) {
        j.account = a
        n++
      }
    }
    if (n) await this.#save()
    return n
  }

  // An account was disconnected from the dashboard: stop everything it was running.
  async dropAccount(account) {
    const a = acct(account)
    if (!a) return 0
    let n = 0
    for (const map of [this.convos, this.schedules, this.broadcasts]) {
      for (const j of this.#mine(map, a)) {
        j.stopped = true
        clearTimeout(j.timer)
        map.delete(j.id)
        n++
      }
    }
    this.nextSlots.delete(a)
    if (n) await this.#save()
    return n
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
const preview = (t) => previewText(t, 60)
