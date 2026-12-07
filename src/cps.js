// Saved messages ("CP"): a name for a long message, so +Convo / +Scheduler can use the name instead of the text.
// Stored with the other bot data (storage.js), so they survive restarts.

import { kvGet, kvSet } from './storage.js'

const KEY = 'cps'
export const MAX_CP_LENGTH = 4000
export const CP_NAME = /^[\p{L}\p{N}_-]{1,30}$/u
const RESERVED = new Set(['status', 'help', 'all']) // words that already mean something after +Convo / +Stop

// A usable name: letters, digits, _ or -, up to 30 characters, not only digits (that would look like a chat ID).
export function checkName(raw) {
  const name = String(raw || '').trim()
  if (!CP_NAME.test(name)) return { error: 'A name can use letters, digits, _ and - (up to 30 characters).' }
  if (/^\d+$/.test(name)) return { error: 'A name cannot be only digits (it would look like a chat ID). Add a letter, e.g. Math1.' }
  if (RESERVED.has(name.toLowerCase())) return { error: `"${name}" is reserved. Pick another name.` }
  return { name }
}

export function checkText(raw, prefix = '+') {
  const text = String(raw ?? '').trim()
  if (!text) return { error: 'The text is empty.' }
  if (text.length > MAX_CP_LENGTH) return { error: `The text is too long (max ${MAX_CP_LENGTH} characters).` }
  if (text.startsWith(prefix)) return { error: `The text cannot start with "${prefix}" (it would be read as a command).` }
  return { text }
}

export class CpStore {
  constructor({ max } = {}) {
    this.items = null // lower-case name -> { name, text }
    this.max = max ?? (Number(process.env.MAX_CPS) || 100)
    this.chain = Promise.resolve() // one change at a time
  }

  // Loads once. If the database cannot be read this THROWS (and never starts from an empty list),
  // so a temporary problem can never wipe the saved messages.
  async ready() {
    if (this.items) return
    const raw = await kvGet(KEY)
    const obj = raw ? JSON.parse(raw) : {}
    this.items = new Map(Object.entries(obj).map(([k, v]) => [k, { name: String(v.name || k), text: String(v.text ?? '') }]))
  }

  get(name) {
    return this.items?.get(String(name).toLowerCase())?.text
  }

  list() {
    return [...(this.items?.values() ?? [])].sort((a, b) => a.name.localeCompare(b.name))
  }

  #change(fn) {
    const run = this.chain.then(async () => {
      await this.ready()
      return fn()
    })
    this.chain = run.catch(() => {})
    return run
  }

  async #persist(next) {
    await kvSet(KEY, JSON.stringify(Object.fromEntries(next)))
    this.items = next
  }

  save(rawName, rawText, prefix = '+') {
    return this.#change(async () => {
      const n = checkName(rawName)
      if (n.error) return n
      const t = checkText(rawText, prefix)
      if (t.error) return t
      const key = n.name.toLowerCase()
      if (this.items.has(key)) return { error: `${this.items.get(key).name} already exists. Change it with ${prefix}CPEdit ${this.items.get(key).name} > new text` }
      if (this.items.size >= this.max) return { error: `You already have ${this.items.size} saved messages (limit ${this.max}). Delete one first.` }
      const next = new Map(this.items).set(key, { name: n.name, text: t.text })
      await this.#persist(next)
      return { item: next.get(key) }
    })
  }

  edit(rawName, rawText, prefix = '+') {
    return this.#change(async () => {
      const key = String(rawName || '').trim().toLowerCase()
      const old = this.items.get(key)
      if (!old) return { error: `No saved message called "${String(rawName).trim()}". Save it with ${prefix}CPSave ${String(rawName).trim()} > text` }
      const t = checkText(rawText, prefix)
      if (t.error) return t
      const next = new Map(this.items).set(key, { name: old.name, text: t.text })
      await this.#persist(next)
      return { item: next.get(key) }
    })
  }

  remove(rawName) {
    return this.#change(async () => {
      const key = String(rawName || '').trim().toLowerCase()
      const old = this.items.get(key)
      if (!old) return { error: `No saved message called "${String(rawName).trim()}".` }
      const next = new Map(this.items)
      next.delete(key)
      await this.#persist(next)
      return { item: old }
    })
  }
}
