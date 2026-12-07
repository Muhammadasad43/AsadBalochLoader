// Facebook Messenger connection (via the unofficial fca library, logged in with cookies).

import { createRequire } from 'node:module'
import { kvGet, kvSet, kvDelete, encrypt, decrypt, storageInfo } from './storage.js'
import { handleCommand, WELCOME, DEFAULT_PREFIX } from './commands.js'
import { LongCpStore as CpStore } from './cplong.js'
import { E2ee } from './e2ee.js'

const require = createRequire(import.meta.url)

function defaultLogin() {
  const mod = require('@dongdev/fca-unofficial')
  const fn = typeof mod === 'function' ? mod : mod.login || mod.default
  if (typeof fn !== 'function') throw new Error('Could not find login() in @dongdev/fca-unofficial')
  return fn
}

// Facebook's limit per message is much higher, but one send of ~4000 characters is the safe default.
// Raise it with the MESSAGE_CHUNK env var (up to 19000) if you want long saved texts sent as ONE message.
const CHUNK_SIZE = Math.min(Math.max(Number(process.env.MESSAGE_CHUNK) || 4000, 500), 19000)

const chunk = (text, size = CHUNK_SIZE) => {
  const out = []
  let rest = String(text)
  while (rest.length > size) {
    let cut = rest.lastIndexOf('\n', size)
    if (cut < size / 2) cut = size
    const prev = rest.charCodeAt(cut - 1)
    if (prev >= 0xd800 && prev <= 0xdbff) cut-- // never split an emoji / bold letter in two
    out.push(rest.slice(0, cut))
    rest = rest.slice(cut).replace(/^\n/, '')
  }
  out.push(rest)
  return out
}

// shown after "Bot Connected" while the database is unreachable
const dbNotice = () =>
  storageInfo().mode === 'memory'
    ? '\n\n⚠️ The database is not reachable right now. The bot keeps working from memory (convos, schedules, saved messages and settings), but changes are only kept until the next restart. I keep retrying.'
    : ''

const LOGIN_TIMEOUT_MS = Number(process.env.LOGIN_TIMEOUT_MS) || 90_000

const COOKIE_PROBLEM = /not logged in|checkpoint|login[_ ]blocked|login approval|appstate|c_user/i

export class Bot {
  constructor({ loginFn, now = Date.now, e2ee } = {}) {
    this.loginFn = loginFn || null // lazy: the real library is only loaded when needed
    // encrypted (E2EE) chats run on a second connection; it is only started automatically for the real login
    this.e2ee = e2ee || new E2ee({ getPrefix: () => this.prefix, run: (body, threadID) => this.runCommand(body, threadID), now })
    this.e2eeAuto = !loginFn && !e2ee
    this.engine = null
    this.api = null
    this.ownID = null
    this.state = 'no-cookies' // no-cookies | connecting | online | reconnecting | cookies-invalid
    this.detail = ''
    this.stopListening = null
    this.retryTimer = null
    this.retries = 0
    this.session = 0 // bumps on every (re)connect so stale listeners can be ignored
    this.seen = new Set()
    this.saveTimer = null
    this.now = now
    this.prefix = DEFAULT_PREFIX
    this.cps = new CpStore() // saved messages (+CPSave)
    this.name = '' // display name of the connected Facebook account (shown on the dashboard)
    this.nameCache = new Map() // threadID -> { name, at }
    this.watchdogTimer = null
    this.stateSeen = { state: null, since: now() }
  }

  status() {
    return { state: this.state, detail: this.detail, name: this.name }
  }

  // Message yourself (your own inbox). Never throws.
  async notifyOwner(text) {
    try {
      if (this.ownID) await this.send(this.ownID, text)
    } catch {}
  }

  // The name of one chat (group name, or the person's name for a 1-to-1 chat). '' when it cannot be found.
  async threadName(threadID) {
    const id = String(threadID)
    const hit = this.nameCache.get(id)
    if (hit && this.now() - hit.at < 60 * 60 * 1000) return hit.name
    const api = this.api
    if (!api || this.state !== 'online') return ''
    const ask = (fn) => Promise.race([new Promise((res, rej) => fn((err, v) => (err ? rej(err) : res(v)))), new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 12_000).unref?.())])
    let name = ''
    try {
      if (typeof api.getThreadInfo === 'function') {
        const info = await ask((cb) => api.getThreadInfo(id, cb))
        name = String(info?.name || info?.threadName || '').trim()
        const users = Array.isArray(info?.userInfo) ? info.userInfo : []
        const others = users.filter((u) => String(u.id) !== this.ownID)
        if (!name && info?.isGroup !== true && others.length) name = others[0].name || ''
        if (!name && others.length) name = others.slice(0, 3).map((u) => u.firstName || u.name).filter(Boolean).join(', ')
      }
    } catch {}
    if (!name && typeof api.getUserInfo === 'function') {
      try {
        const u = await ask((cb) => api.getUserInfo(id, cb))
        name = String(u?.[id]?.name || '').trim()
      } catch {}
    }
    if (name) this.nameCache.set(id, { name, at: this.now() })
    return name
  }

  // Display name of the logged-in account (best effort, for the dashboard).
  #loadName(api) {
    const uid = this.ownID
    if (!uid || typeof api.getUserInfo !== 'function') return
    new Promise((res, rej) => api.getUserInfo(uid, (err, info) => (err ? rej(err) : res(info))))
      .then((info) => {
        const n = String(info?.[uid]?.name || '').trim()
        if (n && api === this.api) this.name = n
      })
      .catch(() => {})
  }

  // ── sending ─────────────────────────────────────────────────────────
  async send(threadID, text) {
    if (this.e2ee.has(threadID)) {
      // a remembered end-to-end encrypted chat: it can only be written through the E2EE connection
      for (const part of chunk(text)) await this.e2ee.send(threadID, part)
      return
    }
    const api = this.api
    if (!api || this.state !== 'online') throw new Error('not connected to Facebook')
    for (const part of chunk(text)) {
      await new Promise((resolve, reject) => {
        api.sendMessage(part, String(threadID), (err, info) => (err ? reject(err instanceof Error ? err : new Error(err.error || JSON.stringify(err))) : resolve(info)))
      })
    }
  }


  // All chats you can see (inbox + archived), newest first. Each: { threadID, name, isGroup, memberCount }.
  async listThreads(maxThreads = 500) {
    const api = this.api
    if (!api || this.state !== 'online') throw new Error('not connected to Facebook')
    if (typeof api.getThreadList !== 'function') throw new Error('this login library cannot list chats')
    const byId = new Map()
    for (const tag of ['INBOX', 'ARCHIVED']) {
      let before = null
      for (let page = 0; page < 40 && byId.size < maxThreads; page++) {
        let list
        try {
          list = await new Promise((resolve, reject) =>
            api.getThreadList(50, before, [tag], (err, l) => (err ? reject(err instanceof Error ? err : new Error(err.error || JSON.stringify(err))) : resolve(l || [])))
          )
        } catch (e) {
          if (tag === 'INBOX' && byId.size === 0) throw e // inbox failing means nothing worked
          break // archived list is best-effort
        }
        const fresh = list.filter((t) => t && t.threadID && !byId.has(String(t.threadID)))
        if (!fresh.length) break
        for (const t of fresh) {
          const ids = Array.isArray(t.participantIDs) ? t.participantIDs : []
          const isGroup = t.isGroup === true || (t.isGroup == null && ids.length > 2)
          let name = t.name
          if (!name && !isGroup && Array.isArray(t.userInfo)) {
            const other = t.userInfo.find((u) => String(u.id) !== this.ownID) || t.userInfo[0]
            name = other?.name
          }
          byId.set(String(t.threadID), { threadID: String(t.threadID), name: name || '', isGroup, memberCount: ids.length || undefined })
          if (name) this.nameCache.set(String(t.threadID), { name: String(name).trim(), at: this.now() })
        }
        const last = list[list.length - 1]
        if (!last?.timestamp || list.length < 2) break
        before = last.timestamp
      }
    }
    return [...byId.values()]
  }

  // Safety net: if the bot sits in "connecting"/"reconnecting" for too long, start a fresh connection attempt.
  startWatchdog(everyMs = 60_000, stuckMs = 10 * 60_000) {
    clearInterval(this.watchdogTimer)
    this.watchdogTimer = setInterval(() => {
      const t = this.now()
      if (this.stateSeen.state !== this.state) {
        this.stateSeen = { state: this.state, since: t }
        return
      }
      const waiting = this.state === 'connecting' || this.state === 'reconnecting'
      if (waiting && t - this.stateSeen.since > stuckMs) {
        console.log(`[bot] watchdog: stuck in "${this.state}" for ${Math.round((t - this.stateSeen.since) / 1000)}s - trying again`)
        this.stateSeen = { state: this.state, since: t }
        this.start().catch((e) => console.log(`[bot] watchdog restart error: ${e?.message || e}`))
      }
    }, everyMs)
    this.watchdogTimer.unref?.()
  }

  // ── command prefix (saved, so it survives restarts) ─────────────────
  async loadPrefix() {
    try {
      const p = await kvGet('prefix')
      if (p) this.prefix = p
    } catch (e) {
      console.log(`[bot] could not load the prefix: ${e?.message || e}`)
    }
  }

  async setPrefix(p) {
    await kvSet('prefix', p)
    this.prefix = p
  }

  // ── life cycle ──────────────────────────────────────────────────────
  async start() {
    await this.loadPrefix()
    const enc = await kvGet('appstate')
    if (!enc) {
      this.state = 'no-cookies'
      return
    }
    let appState
    try {
      appState = JSON.parse(decrypt(enc))
    } catch {
      this.state = 'cookies-invalid'
      this.detail = 'Stored cookies cannot be decrypted (ENCRYPTION_KEY changed?). Paste them again.'
      return
    }
    await this.connect(appState)
  }

  async useAppState(appState) {
    await kvSet('appstate', encrypt(JSON.stringify(appState)))
    this.retries = 0
    await this.connect(appState)
  }

  async clearCookies() {
    await this.disconnect()
    await this.e2ee.stop()
    await kvDelete('appstate')
    this.state = 'no-cookies'
    this.detail = ''
    this.name = ''
  }

  async disconnect() {
    this.session++
    clearTimeout(this.retryTimer)
    clearInterval(this.saveTimer)
    try {
      if (typeof this.stopListening === 'function') this.stopListening()
    } catch {}
    this.stopListening = null
    this.api = null
    this.ownID = null
  }

  async connect(appState) {
    await this.disconnect()
    const mySession = this.session
    this.state = this.retries ? 'reconnecting' : 'connecting'
    this.detail = ''
    let api
    try {
      const login = this.loginFn || defaultLogin()
      api = await new Promise((resolve, reject) => {
        // a login that never answers must not leave the bot stuck in "connecting" forever
        const t = setTimeout(() => reject(new Error('login timed out')), LOGIN_TIMEOUT_MS)
        login(
          { appState },
          { listenEvents: true, selfListen: true, logLevel: 'silent', autoMarkRead: false, autoMarkDelivery: false, online: false },
          (err, a) => {
            clearTimeout(t)
            err ? reject(err) : resolve(a)
          }
        )
      })
    } catch (e) {
      if (mySession !== this.session) return
      const msg = String(e?.error || e?.message || e)
      console.log(`[bot] login failed: ${msg.slice(0, 200)}`)
      if (COOKIE_PROBLEM.test(msg)) {
        this.state = 'cookies-invalid'
        this.detail = 'Facebook did not accept these cookies. Log in to Facebook, then paste fresh appstate.json.'
        return
      }
      return this.#retryLater(appState, msg)
    }
    if (mySession !== this.session) return

    this.api = api
    this.ownID = String(api.getCurrentUserID())
    this.state = 'online'
    this.detail = ''
    this.retries = 0
    console.log('[bot] connected to Facebook')
    this.#loadName(api)
    if (this.e2eeAuto) this.e2ee.start(appState).catch(() => {})

    this.stopListening = api.listenMqtt((err, event) => {
      if (mySession !== this.session) return
      if (err) return this.#onListenError(err, appState)
      this.#onEvent(event).catch((e) => console.log(`[bot] event error: ${e?.message || e}`))
    })

    // keep the stored cookies fresh (Facebook rotates some of them)
    this.#saveCookies(api)
    this.saveTimer = setInterval(() => this.#saveCookies(api), 6 * 60 * 60 * 1000)
    this.saveTimer.unref?.()

    try {
      await this.send(this.ownID, `${WELCOME}\n\nBot Connected Successfully ✅\nCurrent Prefix:     ${this.prefix}\n\nSend ${this.prefix}Help in any chat to see the commands.${dbNotice()}`)
    } catch (e) {
      console.log(`[bot] could not send the connected message: ${e?.message || e}`)
    }
  }

  #saveCookies(api) {
    try {
      const fresh = api.getAppState()
      if (Array.isArray(fresh) && fresh.some((c) => c.key === 'c_user') && fresh.some((c) => c.key === 'xs')) {
        kvSet('appstate', encrypt(JSON.stringify(fresh))).catch(() => {})
      }
    } catch {}
  }

  #onListenError(err, appState) {
    const msg = String(err?.error || err?.message || err)
    console.log(`[bot] listen error: ${msg.slice(0, 200)}`)
    if (COOKIE_PROBLEM.test(msg)) {
      this.disconnect()
      this.state = 'cookies-invalid'
      this.detail = 'Facebook logged this session out. Paste fresh appstate.json.'
      return
    }
    this.#retryLater(appState, msg)
  }

  #retryLater(appState, why) {
    this.disconnect().then(() => {
      this.retries += 1
      this.state = 'reconnecting'
      this.detail = String(why).slice(0, 120)
      const wait = Math.min(15_000 * 2 ** Math.min(this.retries - 1, 4), 5 * 60_000)
      console.log(`[bot] reconnecting in ${Math.round(wait / 1000)}s`)
      this.retryTimer = setTimeout(() => this.connect(appState).catch(() => {}), wait)
    })
  }

  // ── incoming events ─────────────────────────────────────────────────
  async #onEvent(event) {
    if (!event || (event.type !== 'message' && event.type !== 'message_reply')) return
    if (String(event.senderID) !== this.ownID) return // only YOU can give commands
    const body = typeof event.body === 'string' ? event.body.trim() : ''
    if (!body.startsWith(this.prefix)) return

    const id = event.messageID
    if (id) {
      if (this.seen.has(id)) return
      this.seen.add(id)
      if (this.seen.size > 500) this.seen.delete(this.seen.values().next().value)
    }

    await this.runCommand(body, String(event.threadID))
  }

  // Runs one command typed in a chat (normal or E2EE). Answers go back through send(), which picks the right connection.
  async runCommand(body, threadID) {
    const reply = (t) => this.send(threadID, t)
    try {
      await handleCommand(body, { threadID, engine: this.engine, reply, listThreads: () => this.listThreads(), threadName: (id) => this.threadName(id), cps: this.cps, prefix: this.prefix, setPrefix: (p) => this.setPrefix(p) })
    } catch (e) {
      console.log(`[bot] command error: ${e?.message || e}`)
      await reply('⚠️ Something went wrong with that command.').catch(() => {})
    }
  }
}
