// Running convos (repeat a message) and scheduled messages. Both survive restarts (stored via storage.js).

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
const FAIL_STOP_MS = 10 * 60 * 1000
const MISSED_AFTER_MS = 10 * 60 * 1000
const MAX_TIMER_MS = 2 ** 31 - 1

export class JobEngine {
  // send(threadID, text) must return a promise and throw when not connected
  constructor({ send }) {
    this.send = send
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
      convos: [...this.convos.values()].map(({ id, thread, text, delayMs, startAt, origin }) => ({ id, thread, text, delayMs, startAt, origin })),
      schedules: [...this.schedules.values()].map(({ id, thread, text, at, origin }) => ({ id, thread, text, at, origin })),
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
      if (Date.now() - job.at > MISSED_AFTER_MS) {
        this.schedules.delete(job.id)
        setTimeout(() => this.#tell(job.origin, `⚠️ Scheduler ${job.id} was missed (the bot was offline at ${formatWhen(job.at)}). Nothing was sent.`), 8000)
      } else {
        this.#armSchedule(job, 4000 + i++ * 700)
      }
    }
    await this.#save()
    if (this.convos.size || this.schedules.size) {
      console.log(`[jobs] restored ${this.convos.size} convo(s), ${this.schedules.size} scheduled message(s)`)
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
  #newConvo(c) {
    return { id: c.id, thread: String(c.thread), text: c.text, delayMs: c.delayMs, startAt: c.startAt, origin: String(c.origin || c.thread), sent: 0, timer: null, stopped: false, failSince: 0, lastErr: null }
  }

  async addConvo({ thread, text, delayMs, startAt, origin }) {
    if (this.convos.size >= MAX_CONVOS) return { error: `You already have ${this.convos.size} convos running (limit ${MAX_CONVOS}). Stop one first.` }
    const job = this.#newConvo({ id: this.nextConvo++, thread, text, delayMs, startAt, origin })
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
      await this.send(c.thread, c.text)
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
  async addSchedule({ thread, text, at, origin }) {
    if (this.schedules.size >= MAX_SCHEDULES) return { error: `Too many scheduled messages (limit ${MAX_SCHEDULES}).` }
    const job = { id: this.nextSchedule++, thread: String(thread), text, at, origin: String(origin || thread), timer: null, stopped: false, tries: 0 }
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
      await this.send(s.thread, s.text)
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
          `Message: ${preview(c.text)}\n` +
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
      .map((s) => `${bold(`Scheduler ${s.id}`)}\n${chatLines(s.thread, names)}\nMessage: ${preview(s.text)}\nTime: ${formatWhen(s.at)}`)
      .join('\n\n')
  }

  shutdown() {
    for (const c of this.convos.values()) clearTimeout(c.timer)
    for (const s of this.schedules.values()) clearTimeout(s.timer)
  }
}

const chatLines = (id, names) => `Chat: ${names?.[id] || '(name unavailable)'}\nID: ${id}`
const preview = (t) => (t.length > 60 ? t.slice(0, 60) + '…' : t)
