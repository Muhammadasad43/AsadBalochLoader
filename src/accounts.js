// Several Facebook accounts in one bot.
//
// Every account is its own Bot: its own login, its own commands/prefix, its own jobs (convos, schedulers,
// broadcasts) - an account never sees or controls another account's jobs. Kept light for a free Render service:
//   • one shared saved-message store (+CPSave) and one shared job engine,
//   • accounts log in one after another (not all at once) when the bot starts,
//   • at most MAX_ACCOUNTS accounts (default 100). Nothing is prepared in advance: a Bot (and everything it needs)
//     is only created when an account is connected.
//   • every account belongs to the browser session that connected it (see sessions.js).
//
// Stored: "accounts" = [{ id, name }], and per account "appstate:<id>" (encrypted cookies) and "prefix:<id>".

import { kvGet, kvSet, kvDelete, decrypt } from './storage.js'
import { Bot } from './bot.js'
import { LongCpStore } from './cplong.js'
import { accountIdOf } from './appstate.js'
import { ownerKey } from './sessions.js'

const INDEX_KEY = 'accounts'

export class AccountManager {
  constructor({ loginFn, now, staggerMs = 3000, max } = {}) {
    this.loginFn = loginFn || null
    this.now = now
    this.staggerMs = staggerMs
    this.max = max ?? Math.max(1, Number(process.env.MAX_ACCOUNTS) || 100)
    this.engine = null // the JobEngine (set by index.js before start())
    this.cps = new LongCpStore() // one saved-message library for every account
    this.bots = new Map() // facebook user id -> Bot
    this.watchdog = false
  }

  #makeBot(id, name) {
    const bot = new Bot({ loginFn: this.loginFn, now: this.now, id, name, cps: this.cps, onName: () => this.#saveIndex(), onDisconnectSelf: () => this.remove(id) })
    bot.engine = this.engine ? this.engine.forAccount(id) : null
    return bot
  }

  async #saveIndex() {
    try {
      await kvSet(INDEX_KEY, JSON.stringify([...this.bots.values()].map((b) => ({ id: b.id, name: b.name, owner: b.owner || '' }))))
    } catch (e) {
      console.log(`[accounts] could not save the account list: ${e?.message || e}`)
    }
  }

  // The single login of the older, one-account version becomes the first account.
  async #migrateLegacy(index) {
    let legacy
    try {
      legacy = await kvGet('appstate')
    } catch {
      return
    }
    if (!legacy) return
    let id = null
    try {
      id = accountIdOf(JSON.parse(decrypt(legacy)))
    } catch {
      return // cannot be read (ENCRYPTION_KEY changed?): leave it alone
    }
    if (!id) return
    if (!index.some((a) => String(a.id) === id)) {
      await kvSet(`appstate:${id}`, legacy)
      index.unshift({ id, name: '' })
      const pre = await kvGet('prefix')
      if (pre && !(await kvGet(`prefix:${id}`))) await kvSet(`prefix:${id}`, pre)
      console.log('[accounts] the existing login is now the first account')
    }
    await kvDelete('appstate')
  }

  async start() {
    let index = []
    try {
      const raw = await kvGet(INDEX_KEY)
      index = raw ? JSON.parse(raw) : []
    } catch (e) {
      console.log(`[accounts] could not read the account list: ${e?.message || e}`)
    }
    index = (Array.isArray(index) ? index : []).filter((a) => a && /^\d+$/.test(String(a.id)))
    await this.#migrateLegacy(index)

    let i = 0
    for (const a of index) {
      const bot = this.#makeBot(String(a.id), a.name || '')
      bot.owner = a.owner || ''
      this.bots.set(bot.id, bot)
      if (this.watchdog) bot.startWatchdog()
      const kick = () => bot.start().catch((e) => console.log(`[accounts] start error: ${e?.message || e}`))
      const delay = i++ * this.staggerMs // log in one after another: gentle on a small server
      if (delay) setTimeout(kick, delay)
      else kick()
    }
    if (index.length) {
      await this.engine?.adoptOrphans(index[0].id) // jobs from before accounts existed belong to the first account
      await this.#saveIndex()
    }
  }

  // list(session): only the accounts that session connected. list() with no argument: every account.
  list(session) {
    const own = session === undefined ? null : ownerKey(session)
    return [...this.bots.values()].filter((b) => own === null || b.owner === own).map((b) => ({ id: b.id, name: b.name, state: b.state, detail: b.detail }))
  }

  // For /health/bot: ok only when there is at least one account and every account is online.
  summary() {
    const list = this.list()
    if (!list.length) return { total: 0, online: 0, state: 'no-cookies' }
    const bad = list.find((a) => a.state !== 'online')
    return { total: list.length, online: list.filter((a) => a.state === 'online').length, state: bad ? bad.state : 'online' }
  }

  // Adds an account (or refreshes the cookies of one that is already connected).
  async add(appState, session) {
    const id = accountIdOf(appState)
    if (!id) return { error: 'The c_user cookie is missing, so this is not a logged-in Facebook session.' }
    const owner = session === undefined ? null : ownerKey(session)
    let bot = this.bots.get(id)
    const isNew = !bot
    if (!isNew && owner && bot.owner && bot.owner !== owner) {
      return { error: 'This Facebook account is already connected from another session. Open the page with the session ID you used before to manage it.' }
    }
    if (isNew) {
      if (this.bots.size >= this.max) return { error: `You can connect up to ${this.max} accounts. Disconnect one first (or raise MAX_ACCOUNTS).` }
      bot = this.#makeBot(id, '')
      bot.owner = owner || ''
      this.bots.set(id, bot)
      if (this.watchdog) bot.startWatchdog()
      await this.#saveIndex()
    } else if (owner && !bot.owner) {
      bot.owner = owner // an account from before sessions existed
      await this.#saveIndex()
    }
    await bot.useAppState(appState)
    return { id, isNew, bot }
  }

  // Disconnects an account: its cookies, settings and running jobs are deleted.
  async remove(id, session) {
    const bot = this.bots.get(String(id))
    if (!bot) return false
    if (session !== undefined && bot.owner !== ownerKey(session)) return false // not this session's account
    bot.stopWatchdog()
    await bot.clearCookies()
    await kvDelete(bot.prefixKey)
    this.bots.delete(bot.id)
    await this.#saveIndex()
    await this.engine?.dropAccount(bot.id)
    return true
  }

  // Accounts connected before sessions existed have no owner: the first session that opens the page takes them.
  async adoptLegacy(session) {
    const owner = ownerKey(session)
    let n = 0
    for (const b of this.bots.values()) if (!b.owner) { b.owner = owner; n++ }
    if (n) {
      console.log(`[accounts] ${n} older account(s) now belong to the first session that opened the page`)
      await this.#saveIndex()
    }
    return n
  }

  #pick(account) {
    const bot = account ? this.bots.get(String(account)) : this.bots.values().next().value // no owner = the first account
    if (!bot) throw new Error('that Facebook account is not connected')
    return bot
  }

  send(account, thread, text) {
    return this.#pick(account).send(thread, text)
  }

  listTargets(account) {
    return this.#pick(account).listTargets()
  }

  // A message to the owner's own inbox of every connected account (e.g. "the database is down").
  notifyAll(text) {
    for (const b of this.bots.values()) b.notifyOwner(text)
  }

  startWatchdog() {
    this.watchdog = true
    for (const b of this.bots.values()) b.startWatchdog()
  }

  async disconnectAll() {
    await Promise.allSettled([...this.bots.values()].map((b) => (b.stopWatchdog(), b.disconnect())))
  }
}
