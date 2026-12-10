// Facebook Messenger connection (via the unofficial fca library, logged in with cookies).

import fs from 'node:fs'
import { createRequire } from 'node:module'
import { kvGet, kvSet, kvDelete, encrypt, decrypt, storageInfo } from './storage.js'
import { handleCommand, WELCOME, DEFAULT_PREFIX } from './commands.js'
import { LongCpStore as CpStore } from './cplong.js'
import { resetChat } from './chatgpt.js'
import { nextMidnightPKT } from './time.js'

const MAX_TIMER_MS = 2 ** 31 - 1

const require = createRequire(import.meta.url)

// Every account gets its OWN copy of the library (fresh module state), so one account's login can never
// overwrite the session data of another account.
function defaultLogin() {
  for (const k of Object.keys(require.cache)) if (k.includes('fca-unofficial')) delete require.cache[k]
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
  // id = the Facebook user id of this account (set by accounts.js). Without an id the bot uses the old single-account keys.
  constructor({ loginFn, now = Date.now, id = null, name = '', cps = null, onName = null, onDisconnectSelf = null } = {}) {
    this.loginFn = loginFn || null // lazy: the real library is only loaded when needed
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
    this.id = id ? String(id) : null
    this.appKey = this.id ? `appstate:${this.id}` : 'appstate' // where this account's (encrypted) cookies are stored
    this.prefixKey = this.id ? `prefix:${this.id}` : 'prefix'
    this.onName = onName
    this.onDisconnectSelf = onDisconnectSelf // set by accounts.js: fully disconnects and wipes this account
    this.cps = cps || new CpStore() // saved messages (+CPSave); accounts.js shares one store between all accounts
    this.name = name || '' // display name of the connected Facebook account (shown on the dashboard)
    this.nameCache = new Map() // threadID -> { name, at }
    this.aiCool = new Map() // senderID -> time of their last ChatGPT use (other people in groups)
    this.seenThreads = new Map() // threadID -> { isGroup } for chats with live activity (fallback chat list)
    this.userNames = new Map() // userID -> display name (lazy lookup; gives ChatGPT a sense of who is talking)
    this.history = new Map() // threadID -> last ~16 messages seen [{ who, text }] (context for ChatGPT, not just commands)
    this.aiMsgIds = new Map() // threadID -> Set of messageIDs this bot sent as an AI answer (so a plain reply continues it)
    this.purgeTimer = null
    this.warnedNoDelete = false
    this.watchdogTimer = null
    this.stateSeen = { state: null, since: now() }
  }

  status() {
    return { id: this.id, state: this.state, detail: this.detail, name: this.name }
  }

  #remember(id, info) {
    this.nameCache.set(id, info)
    if (this.nameCache.size > 400) this.nameCache.delete(this.nameCache.keys().next().value) // stay small
  }

  // Message yourself (your own inbox). Never throws.
  async notifyOwner(text) {
    try {
      if (this.ownID) await this.send(this.ownID, text)
    } catch {}
  }

  // What one chat is: { name, isGroup }. name is '' when it cannot be found; isGroup is null when unknown.
  async threadInfo(threadID, timeoutMs = 12_000) {
    const id = String(threadID)
    const hit = this.nameCache.get(id)
    if (hit && this.now() - hit.at < 60 * 60 * 1000) return { name: hit.name, isGroup: hit.isGroup }
    const api = this.api
    if (!api || this.state !== 'online') return { name: '', isGroup: null }
    const ask = (fn) => Promise.race([new Promise((res, rej) => fn((err, v) => (err ? rej(err) : res(v)))), new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), timeoutMs).unref?.())])
    let name = ''
    let isGroup = null
    try {
      if (typeof api.getThreadInfo === 'function') {
        const info = await ask((cb) => api.getThreadInfo(id, cb))
        name = String(info?.name || info?.threadName || '').trim()
        if (typeof info?.isGroup === 'boolean') isGroup = info.isGroup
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
        if (name && isGroup === null) isGroup = false // only a person can be looked up as a user
      } catch {}
    }
    if (name || isGroup !== null) this.#remember(id, { name, isGroup, at: this.now() })
    return { name, isGroup }
  }

  // The name of one chat (group name, or the person's name for a 1-to-1 chat). '' when it cannot be found.
  async threadName(threadID) {
    return (await this.threadInfo(threadID)).name
  }

  // Display name of the logged-in account (best effort, for the dashboard).
  #loadName(api) {
    const uid = this.ownID
    if (!uid || typeof api.getUserInfo !== 'function') return
    new Promise((res, rej) => api.getUserInfo(uid, (err, info) => (err ? rej(err) : res(info))))
      .then((info) => {
        const n = String(info?.[uid]?.name || '').trim()
        if (n && api === this.api && n !== this.name) {
          this.name = n
          try {
            this.onName?.(n)
          } catch {}
        }
      })
      .catch(() => {})
  }

  // ── sending ─────────────────────────────────────────────────────────
  async send(threadID, text) {
    const api = this.api
    if (!api || this.state !== 'online') throw new Error('not connected to Facebook')
    let last
    for (const part of chunk(text)) {
      last = await new Promise((resolve, reject) => {
        api.sendMessage(part, String(threadID), (err, info) => (err ? reject(err instanceof Error ? err : new Error(err.error || JSON.stringify(err))) : resolve(info)))
      })
    }
    return last
  }

  // Sends a local image file (with an optional caption). UNTESTED against a live account: fca-unofficial-style
  // libraries usually accept { body, attachment: fs.createReadStream(path) }, but this has not been confirmed here.
  async sendImage(threadID, filePath, caption = '') {
    const api = this.api
    if (!api || this.state !== 'online') throw new Error('not connected to Facebook')
    return new Promise((resolve, reject) => {
      api.sendMessage({ body: caption || '', attachment: fs.createReadStream(filePath) }, String(threadID), (err, info) =>
        err ? reject(err instanceof Error ? err : new Error(err.error || JSON.stringify(err))) : resolve(info)
      )
    })
  }

  #rememberUserName(id) {
    const key = String(id)
    if (this.userNames.has(key) || !this.api || typeof this.api.getUserInfo !== 'function') return
    this.userNames.set(key, '') // placeholder, so we do not ask twice at once
    this.api.getUserInfo(key, (err, info) => {
      const n = String(info?.[key]?.name || '').trim()
      if (n) this.userNames.set(key, n)
    })
  }

  #pushHistory(threadID, who, text) {
    if (!text) return
    const h = this.history.get(threadID) || []
    h.push({ who, text: String(text).slice(0, 300) })
    while (h.length > 16) h.shift()
    this.history.set(threadID, h)
  }

  #markAiMessage(threadID, messageID) {
    if (!messageID) return
    const s = this.aiMsgIds.get(threadID) || new Set()
    s.add(messageID)
    if (s.size > 40) s.delete(s.values().next().value)
    this.aiMsgIds.set(threadID, s)
  }

  // ── daily chat purge (12 AM PKT) ─────────────────────────────────────
  // Deletes every chat this account can see from ITS OWN side, every day, silently (no message is sent about
  // it, to anyone). NOTE: this is UNVERIFIED — it depends on the login library exposing a deleteThread()
  // method, which has not been confirmed for @dongdev/fca-unofficial. If it is missing, this logs a warning
  // once and does nothing further; nothing in the bot breaks either way. Also note "deleting a thread" on
  // Messenger normally only removes it from YOUR OWN inbox — it does not delete it for the other person.
  #scheduleDailyPurge() {
    clearTimeout(this.purgeTimer)
    const wait = Math.min(Math.max(1000, nextMidnightPKT(this.now()) - this.now()), MAX_TIMER_MS)
    this.purgeTimer = setTimeout(() => this.#runDailyPurge().finally(() => this.#scheduleDailyPurge()), wait)
    this.purgeTimer.unref?.()
  }

  async #runDailyPurge() {
    if (!this.api || this.state !== 'online') return // will be retried at tomorrow's scheduled time
    if (typeof this.api.deleteThread !== 'function') {
      if (!this.warnedNoDelete) {
        this.warnedNoDelete = true
        console.log(`[bot ${this.id}] daily purge: this login library has no deleteThread(); skipping (nothing else is affected)`)
      }
      return
    }
    let threads
    try {
      threads = await this.listThreads(2000)
    } catch (e) {
      console.log(`[bot ${this.id}] daily purge: could not list chats: ${e?.message || e}`)
      return
    }
    let ok = 0
    let fail = 0
    for (const t of threads) {
      try {
        await new Promise((resolve, reject) => this.api.deleteThread(t.threadID, (err) => (err ? reject(err) : resolve())))
        ok++
      } catch {
        fail++
      }
      await new Promise((r) => setTimeout(r, 400)) // gentle pace, not all at once
    }
    console.log(`[bot ${this.id}] daily purge: removed ${ok} chat(s) from this account's inbox${fail ? `, ${fail} failed` : ''}`)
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
          for (let attempt = 0; ; attempt++) {
            try {
              list = await new Promise((resolve, reject) =>
                api.getThreadList([50, 20, 10][attempt], before, [tag], (err, l) => (err ? reject(err instanceof Error ? err : new Error(err.error || JSON.stringify(err))) : resolve(l || [])))
              )
              break
            } catch (e) {
              if (attempt >= 2 || !/invalid response/i.test(String(e?.message || e))) throw e
              await new Promise((r) => setTimeout(r, 2500)) // Facebook sometimes answers badly once: try again
            }
          }
        } catch (e) {
          console.log(`[bot ${this.id}] getThreadList(${tag}) failed: ${String(e?.message || e).slice(0, 300)}`)
          if (tag === 'INBOX' && byId.size === 0) {
            // Facebook refuses the chat list for this account: fall back to the chats seen live since connecting
            for (const [id, t] of this.seenThreads) byId.set(id, { threadID: id, name: this.nameCache.get(id)?.name || '', isGroup: t.isGroup, memberCount: undefined })
            if (byId.size) { console.log(`[bot ${this.id}] using ${byId.size} chats seen live instead`); break }
            throw e
          }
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
          if (name) this.#remember(String(t.threadID), { name: String(name).trim(), at: this.now() })
        }
        const last = list[list.length - 1]
        if (!last?.timestamp || list.length < 2) break
        before = last.timestamp
      }
    }
    return [...byId.values()]
  }

  // Every chat a broadcast may go to (your own "message yourself" chat is left out).
  async listTargets() {
    return (await this.listThreads(2000)).filter((t) => t.threadID !== this.ownID)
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

  stopWatchdog() {
    clearInterval(this.watchdogTimer)
    this.watchdogTimer = null
  }

  // ── command prefix (saved, so it survives restarts) ─────────────────
  async loadPrefix() {
    try {
      const p = await kvGet(this.prefixKey)
      if (p) this.prefix = p
    } catch (e) {
      console.log(`[bot] could not load the prefix: ${e?.message || e}`)
    }
  }

  async setPrefix(p) {
    await kvSet(this.prefixKey, p)
    this.prefix = p
  }

  // ── life cycle ──────────────────────────────────────────────────────
  async start() {
    await this.loadPrefix()
    const enc = await kvGet(this.appKey)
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
    if (this.#cookiesAreOtherAccount(appState)) return
    await this.connect(appState)
  }

  async useAppState(appState) {
    await kvSet(this.appKey, encrypt(JSON.stringify(appState)))
    this.retries = 0
    if (this.#cookiesAreOtherAccount(appState)) return
    await this.connect(appState)
  }

  async clearCookies() {
    this.wantSeq = (this.wantSeq || 0) + 1
    await this.disconnect()
    await kvDelete(this.appKey)
    this.state = 'no-cookies'
    this.detail = ''
    this.name = ''
    // this account's own caches and ChatGPT memory: no reason to keep them for an account that is gone
    for (const t of this.history.keys()) resetChat(t)
    this.history.clear()
    this.aiMsgIds.clear()
    this.nameCache.clear()
    this.userNames.clear()
    this.seenThreads.clear()
    this.aiCool.clear()
  }

  async disconnect() {
    this.session++
    clearTimeout(this.retryTimer)
    clearInterval(this.saveTimer)
    clearTimeout(this.purgeTimer)
    try {
      if (typeof this.stopListening === 'function') this.stopListening()
      else if (typeof this.stopListening?.stopListening === "function") this.stopListening.stopListening()
    } catch {}
    this.stopListening = null
    this.api = null
    this.ownID = null
  }

  async connectNow(appState) {
    await this.disconnect()
    const mySession = this.session
    this.state = this.retries ? 'reconnecting' : 'connecting'
    this.detail = ''
    let api
    try {
      const login = this.loginFn || (this.ownLogin ??= defaultLogin())
      api = await new Promise((resolve, reject) => {
        // a login that never answers must not leave the bot stuck in "connecting" forever
        const t = setTimeout(() => reject(new Error('login timed out')), LOGIN_TIMEOUT_MS)
        login(
          { appState },
          { listenEvents: true, selfListen: true, logLevel: 'silent', autoMarkRead: false, autoMarkDelivery: false, online: false, autoReconnect: false },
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
    if (this.#wrongAccount()) return
    this.state = 'online'
    this.detail = ''
    this.retries = 0
    console.log('[bot] connected to Facebook')
    this.#loadName(api)
    this.#scheduleDailyPurge()

    this.stopListening = api.listenMqtt((err, event) => {
      if (mySession !== this.session) return
      if (err) return this.#onListenError(err, appState)
      if (event?.threadID && (event.type === 'message' || event.type === 'message_reply')) {
        this.seenThreads.set(String(event.threadID), { isGroup: event.isGroup === true })
        if (this.seenThreads.size > 300) this.seenThreads.delete(this.seenThreads.keys().next().value)
      }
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
      if (this.id && !fresh.some((c) => c.key === "c_user" && String(c.value) === this.id)) return
      if (Array.isArray(fresh) && fresh.some((c) => c.key === 'c_user') && fresh.some((c) => c.key === 'xs')) {
        kvSet(this.appKey, encrypt(JSON.stringify(fresh))).catch(() => {})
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
    clearTimeout(this.retryTimer)
    this.disconnect().then(() => {
      clearTimeout(this.retryTimer)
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
    const fromOwner = String(event.senderID) === this.ownID
    const threadID0 = String(event.threadID)
    const body = typeof event.body === 'string' ? event.body.trim() : ''

    // a light memory of the chat (every message, not only commands): gives ChatGPT a sense of what is going on
    if (body) {
      this.#rememberUserName(event.senderID)
      this.#pushHistory(threadID0, fromOwner ? 'me' : this.userNames.get(String(event.senderID)) || String(event.senderID), body)
    }

    const isCommand = body.startsWith(this.prefix)
    // a plain reply to one of the bot's own AI answers continues that conversation, without typing the command again
    const mr0 = event.messageReply
    const continuesAi = !isCommand && Boolean(body) && mr0 && this.aiMsgIds.get(threadID0)?.has(mr0.messageID)
    if (!isCommand && !continuesAi) return
    // Everyone else may use ONLY the ChatGPT command (or continue one), and only inside groups. Everything else is YOU only.
    if (!fromOwner) {
      if (event.isGroup !== true) return
      if (isCommand && !/^\+\s*chatgpt\b/i.test('+' + body.slice(this.prefix.length).trimStart())) return
    }

    const id = event.messageID
    if (id) {
      if (this.seen.has(id)) return
      this.seen.add(id)
      if (this.seen.size > 500) this.seen.delete(this.seen.values().next().value)
    }

    // Facebook can deliver the same message twice (for example as "message" and as "message_reply", with
    // different IDs). The same text in the same chat within a few seconds is treated as ONE command.
    const now = Date.now()
    this.recent ??= new Map()
    const dupKey = `${event.threadID}|${event.senderID}|${body}`
    if (now - (this.recent.get(dupKey) || 0) < 8000) {
      console.log(`[bot] ignored a duplicate of the same command (${event.type})`)
      return
    }
    this.recent.set(dupKey, now)
    if (this.recent.size > 100) for (const [k, t] of this.recent) if (now - t > 8000) this.recent.delete(k)

    // one ChatGPT question per person every 15 seconds (keeps the free AI quota safe)
    if (!fromOwner) {
      const last = this.aiCool.get(String(event.senderID)) || 0
      if (now - last < 15_000) return
      this.aiCool.set(String(event.senderID), now)
      if (this.aiCool.size > 200) for (const [k, t] of this.aiCool) if (now - t > 15_000) this.aiCool.delete(k)
    }

    const threadID = threadID0
    const reply = (t) => this.send(threadID, t)
    const replyAI = async (t) => {
      const info = await this.send(threadID, t)
      this.#markAiMessage(threadID, info?.messageID)
      return info
    }
    const replyImage = async (filePath, caption) => {
      const info = await this.sendImage(threadID, filePath, caption)
      this.#markAiMessage(threadID, info?.messageID)
      return info
    }
    // when the command is a reply to a message, that message's text goes along too (used by +ChatGPT)
    const mr = mr0
    const quoted = typeof mr?.body === 'string' ? mr.body.trim().slice(0, 3000) : ''
    const quotedFromMe = Boolean(mr) && String(mr.senderID) === String(event.senderID) // written by the person asking
    const images = Array.isArray(event.attachments) ? event.attachments.filter((a) => a?.type === 'photo' && a.url).map((a) => a.url) : []
    const bodyForCommand = isCommand ? body : `${this.prefix}ChatGPT ${body}`
    let groupName = ''
    if (event.isGroup === true) {
      try { groupName = (await this.threadInfo(threadID, 4000)).name } catch {}
    }
    const askerName = fromOwner ? 'the account owner' : this.userNames.get(String(event.senderID)) || 'a group member'
    try {
      await handleCommand(bodyForCommand, {
        isOwner: fromOwner,
        quoted,
        quotedFromMe,
        images,
        groupName,
        askerName,
        history: this.history.get(threadID) || [],
        threadID,
        engine: this.engine,
        reply,
        replyAI,
        replyImage,
        disconnectSelf: this.onDisconnectSelf ? () => this.onDisconnectSelf() : null,
        listThreads: () => this.listThreads(),
        threadName: (id) => this.threadName(id),
        threadInfo: (id) => this.threadInfo(id, 6000),
        cps: this.cps,
        prefix: this.prefix,
        setPrefix: (p) => this.setPrefix(p),
      })
    } catch (e) {
      console.log(`[bot] command error: ${e?.message || e}`)
      await reply('⚠️ Something went wrong with that command.').catch(() => {})
    }
  }

  // One login at a time per account. Two logins of the same account side by side made Facebook list the
  // same device twice. A request that waits in line is skipped when a newer one arrives.
  connect(appState) {
    const want = (this.wantSeq = (this.wantSeq || 0) + 1)
    this.loginChain = (this.loginChain || Promise.resolve())
      .catch(() => {})
      .then(() => (want === this.wantSeq ? this.connectNow(appState) : undefined))
    return this.loginChain
  }

  // Cookies of another Facebook account are never used by this account.
  #cookiesAreOtherAccount(appState) {
    if (!this.id || !Array.isArray(appState)) return false
    const c = appState.find((x) => (x.key ?? x.name) === 'c_user')
    if (c && String(c.value) === this.id) return false
    this.state = 'cookies-invalid'
    this.detail = 'These cookies belong to a different Facebook account, so they were not used.'
    console.log(`[bot ${this.id}] refused cookies of another account`)
    return true
  }

  #wrongAccount() {
    if (!this.id || this.ownID === this.id) return false
    console.log(`[bot ${this.id}] logged in as ${this.ownID} instead: refused`)
    this.disconnect()
    this.state = 'cookies-invalid'
    this.detail = 'Facebook logged in as a different account than this one, so the login was refused.'
    return true
  }
}
