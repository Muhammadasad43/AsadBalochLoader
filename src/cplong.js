// Long saved messages for +CPSave / +CPEdit.
//
// cps.js only accepts up to 4000 characters. This file lifts that limit WITHOUT touching cps.js or the
// messages you already saved: a text longer than 4000 characters is
//   • trimmed automatically to CP_MAX_CHARS (default 20000 — about the most a Messenger message can hold),
//   • compressed (gzip) and stored on its own under the key "cplong:<name>" (so it also survives a lost database,
//     see storage.js),
//   • registered in cps.js under the same name with a short preview, so +CPList, +CPUnsave and the name rules
//     keep working exactly as before.
// +Convo / +Scheduler get the full text back through get(). When the bot sends it, it is cut into
// MESSAGE_CHUNK-sized messages (see bot.js).
//
// Texts of 4000 characters or less go through cps.js exactly as before.

import zlib from 'node:zlib'
import { CpStore, checkText as baseCheck } from './cps.js'
import { kvGet, kvSet, kvDelete } from './storage.js'

export const BASE_LIMIT = 4000 // what cps.js accepts on its own
const envMax = Number(process.env.CP_MAX_CHARS)
export const CP_MAX_CHARS = Math.min(Math.max(Number.isFinite(envMax) && envMax > 0 ? Math.floor(envMax) : 20_000, BASE_LIMIT), 200_000)

const INDEX_KEY = 'cplong:index'
const LINES_KEY = 'cplong:lines' // names of the saved messages that are sent line by line
const STUB_CHARS = 600
const STUB_MARK = ' …[long text]'
const longKey = (lowerName) => `cplong:${lowerName}`

// ── compression ───────────────────────────────────────────────────────
export function pack(text) {
  const raw = Buffer.from(String(text), 'utf8')
  const gz = zlib.gzipSync(raw, { level: 9 })
  return gz.length < raw.length * 0.9 ? 'gz1:' + gz.toString('base64') : 'raw:' + text
}

export function unpack(stored) {
  const s = String(stored)
  if (s.startsWith('gz1:')) return zlib.gunzipSync(Buffer.from(s.slice(4), 'base64')).toString('utf8')
  if (s.startsWith('raw:')) return s.slice(4)
  throw new Error('unknown long-text format')
}

// ── checks (same idea as cps.js, but with the higher limit and auto-trim) ──
export function longCheck(text, prefix = '+') {
  let t = String(text ?? '').trim()
  if (!t) return { error: 'The text is empty.' }
  if (t.startsWith(prefix)) return { error: `The text cannot start with "${prefix}" (it would be read as a command).` }
  let trimmed = null
  if (t.length > CP_MAX_CHARS) {
    let cut = CP_MAX_CHARS
    const prev = t.charCodeAt(cut - 1)
    if (prev >= 0xd800 && prev <= 0xdbff) cut-- // never split an emoji in two
    trimmed = { kept: cut, cut: t.length - cut }
    t = t.slice(0, cut).trimEnd()
  }
  return { text: t, trimmed }
}

// ── line-by-line messages (e.g. a Math1.txt file): every line is its own message ──
export const splitLines = (text) =>
  String(text ?? '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean)

// a line that starts with the prefix would be read as a command when the bot sends it
export function checkLines(lines, prefix = '+') {
  const i = lines.findIndex((l) => l.startsWith(prefix))
  return i >= 0 ? { error: `Line ${i + 1} starts with "${prefix}" (it would be read as a command). Remove that line or change your prefix.` } : {}
}

export function linesCheck(raw, prefix = '+') {
  let t = String(raw ?? '').replace(/\r\n?/g, '\n')
  let trimmed = null
  if (t.length > CP_MAX_CHARS) {
    let cut = t.lastIndexOf('\n', CP_MAX_CHARS) // cut between two lines, never inside one
    if (cut < 1) cut = CP_MAX_CHARS
    trimmed = { kept: cut, cut: t.length - cut }
    t = t.slice(0, cut)
  }
  const lines = splitLines(t)
  if (!lines.length) return { error: 'The text is empty.' }
  const c = checkLines(lines, prefix)
  if (c.error) return c
  return { text: lines.join('\n'), lines, trimmed }
}

// drop-in for cps.js' checkText: short texts keep the original rules, long ones use longCheck
export function checkTextLong(text, prefix = '+') {
  if (String(text ?? '').length <= BASE_LIMIT) return baseCheck(text, prefix)
  const c = longCheck(text, prefix)
  return c.error ? { error: c.error } : { text: c.text }
}

const stubOf = (full) => {
  let cut = STUB_CHARS
  const prev = full.charCodeAt(cut - 1)
  if (prev >= 0xd800 && prev <= 0xdbff) cut--
  return full.slice(0, cut) + STUB_MARK
}

// ── the store ─────────────────────────────────────────────────────────
export class LongCpStore extends CpStore {
  #long = new Map() // lower-case name -> full text
  #lines = new Set() // lower-case names sent line by line
  #loaded = null

  async ready() {
    if (!this.#loaded) {
      this.#loaded = this.#load().catch((e) => {
        this.#loaded = null
        throw e
      })
    }
    return this.#loaded
  }

  async #load() {
    await super.ready()
    let names = []
    try {
      names = JSON.parse((await kvGet(INDEX_KEY)) || '[]')
    } catch {}
    for (const n of Array.isArray(names) ? names : []) {
      try {
        const v = await kvGet(longKey(n))
        if (v) this.#long.set(n, unpack(v))
      } catch (e) {
        console.log(`[cplong] could not read the long text "${n}": ${e?.message || e}`)
      }
    }
    try {
      for (const n of JSON.parse((await kvGet(LINES_KEY)) || '[]')) this.#lines.add(String(n))
    } catch {}
  }

  async #markLines(name, on) {
    const key = String(name).toLowerCase()
    if (this.#lines.has(key) === on) return
    on ? this.#lines.add(key) : this.#lines.delete(key)
    await kvSet(LINES_KEY, JSON.stringify([...this.#lines]))
  }

  isLines(name) {
    return this.#lines.has(String(name).toLowerCase())
  }

  // The lines of a line-by-line saved message, or null when it is a normal one.
  getLines(name) {
    if (!this.isLines(name)) return null
    const t = this.get(name)
    const lines = t === undefined ? [] : splitLines(t)
    return lines.length ? lines : null
  }

  // Saves (or replaces) a message whose lines are sent one by one. Used by +CPLines and the dashboard upload.
  async putLines(name, text, prefix = '+') {
    await this.ready()
    const c = linesCheck(text, prefix)
    if (c.error) return { error: c.error }
    const key = String(name ?? '').trim().toLowerCase()
    const exists = Boolean(this.items?.has(key))
    const r = await (exists ? this.edit(name, c.text, prefix) : this.save(name, c.text, prefix))
    if (!r || r.error) return r
    await this.#markLines(r.item?.name ?? name, true)
    return { ...r, lines: c.lines.length, updated: exists, trimmed: c.trimmed || r.trimmed }
  }

  async #saveIndex() {
    await kvSet(INDEX_KEY, JSON.stringify([...this.#long.keys()]))
  }

  async #dropLong(name) {
    const key = String(name).toLowerCase()
    if (!this.#long.has(key)) return
    this.#long.delete(key)
    await kvDelete(longKey(key))
    await this.#saveIndex()
  }

  // kind: 'save' | 'edit'
  async #putLong(kind, name, text, prefix) {
    const c = longCheck(text, prefix)
    if (c.error) return { error: c.error }
    const r = await super[kind](name, stubOf(c.text), prefix) // name rules, duplicates, limits: all still cps.js' job
    if (!r || r.error) return r
    const key = String(r.item?.name ?? name).toLowerCase()
    this.#long.set(key, c.text)
    await kvSet(longKey(key), pack(c.text))
    await this.#saveIndex()
    return { ...r, item: { ...r.item, name: r.item?.name ?? name, text: c.text }, trimmed: c.trimmed || undefined }
  }

  async save(name, text, prefix) {
    await this.ready()
    if (String(text ?? '').trim().length <= BASE_LIMIT) {
      const r = await super.save(name, text, prefix)
      if (r && !r.error) await this.#dropLong(name)
      return r
    }
    return this.#putLong('save', name, text, prefix)
  }

  async edit(name, text, prefix) {
    await this.ready()
    if (String(text ?? '').trim().length <= BASE_LIMIT) {
      const r = await super.edit(name, text, prefix)
      if (r && !r.error) await this.#dropLong(name)
      return r
    }
    return this.#putLong('edit', name, text, prefix)
  }

  async remove(name) {
    await this.ready()
    const r = await super.remove(name)
    if (r && !r.error) {
      await this.#dropLong(name)
      await this.#markLines(name, false)
    }
    return r
  }

  get(name) {
    const full = this.#long.get(String(name).toLowerCase())
    if (full !== undefined) return full
    const v = super.get(name)
    if (typeof v === 'string' && v.endsWith(STUB_MARK)) {
      console.log(`[cplong] the full text of "${name}" is missing - only its preview is left, so it is not used`)
      return undefined
    }
    return v
  }

  list() {
    return super.list().map((i) => {
      const full = this.#long.get(String(i?.name ?? '').toLowerCase())
      const lineCount = this.#lines.has(String(i?.name ?? '').toLowerCase()) ? splitLines(full ?? i.text).length : 0
      return { ...i, ...(full === undefined ? {} : { text: full }), ...(lineCount ? { lineCount } : {}) }
    })
  }
}
