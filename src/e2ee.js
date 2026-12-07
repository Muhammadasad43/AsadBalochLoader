// End-to-end encrypted chats (Messenger "secret"/E2EE threads).
//
// The normal bot (fca-unofficial) cannot see E2EE chats at all. This file adds a second, small connection
// with `meta-messenger.js` that ONLY handles E2EE chats: it reads your commands there and answers there.
// Everything else (normal chats, groups, jobs, dashboard) keeps running on the old connection, untouched.
//
// - Chats are remembered the first time an E2EE message is seen in them, so +Convo / +Scheduler can also
//   send into a remembered E2EE chat (bot.send() picks the right connection by thread ID).
// - The E2EE "device" is stored encrypted, so a restart does not register a new device every time.
// - Set E2EE_ENABLED=false to switch this off. If the library cannot load, the bot just runs without E2EE.

import { kvGet, kvSet, encrypt, decrypt } from './storage.js'

const MAX_CHATS = 500
const STALE_MS = 60_000 // ignore E2EE messages older than this when the connection (re)starts

const cookieObject = (appState) => {
  const o = {}
  for (const c of appState || []) {
    const k = c && (c.key ?? c.name)
    if (k && c.value != null) o[k] = String(c.value)
  }
  return o
}

export class E2ee {
  // run(body, threadID): runs a command typed in an E2EE chat (the bot answers through bot.send)
  constructor({ run, getPrefix = () => '+', now = Date.now } = {}) {
    this.run = run
    this.getPrefix = getPrefix
    this.now = now
    this.enabled = process.env.E2EE_ENABLED !== 'false'
    this.client = null
    this.uid = null
    this.ready = false
    this.chats = new Map() // threadID -> chat JID
    this.chatsLoaded = false
    this.saveTimer = null
    this.seen = new Set()
    this.startedAt = 0
    this.starting = null
  }

  has(threadID) {
    return this.chats.has(String(threadID))
  }

  async #loadChats() {
    if (this.chatsLoaded) return
    this.chatsLoaded = true
    try {
      const raw = await kvGet('e2ee:chats')
      for (const [id, jid] of Object.entries(raw ? JSON.parse(raw) : {})) this.chats.set(String(id), String(jid))
    } catch (e) {
      console.log(`[e2ee] could not load the remembered chats: ${e?.message || e}`)
    }
  }

  #remember(id, jid) {
    if (!id || !jid || this.chats.get(id) === jid) return
    this.chats.set(id, jid)
    if (this.chats.size > MAX_CHATS) this.chats.delete(this.chats.keys().next().value)
    clearTimeout(this.saveTimer)
    this.saveTimer = setTimeout(() => {
      kvSet('e2ee:chats', JSON.stringify(Object.fromEntries(this.chats))).catch(() => {})
    }, 2000)
    this.saveTimer.unref?.()
  }

  async #saveDevice(uid, deviceData) {
    if (!deviceData) return
    try {
      await kvSet('e2ee:device', encrypt(JSON.stringify({ uid, data: deviceData })))
    } catch {}
  }

  // Starts (or keeps) the E2EE connection for these cookies. Never throws.
  async start(appState) {
    if (!this.enabled) return
    const cookies = cookieObject(appState)
    const uid = cookies.c_user
    if (!uid || !cookies.xs) return
    if (this.client && this.uid === uid) return // already running for this account
    if (this.starting) return this.starting
    this.starting = this.#start(cookies, uid)
      .catch((e) => console.log(`[e2ee] could not start: ${String(e?.message || e).slice(0, 200)}`))
      .finally(() => {
        this.starting = null
      })
    return this.starting
  }

  async #start(cookies, uid) {
    await this.stop()
    let lib
    try {
      lib = await import('meta-messenger.js')
    } catch (e) {
      console.log(`[e2ee] off: meta-messenger.js is not available (${String(e?.message || e).slice(0, 120)})`)
      this.enabled = false
      return
    }
    await this.#loadChats()

    let deviceData
    try {
      const raw = await kvGet('e2ee:device')
      if (raw) {
        const d = JSON.parse(decrypt(raw))
        if (d.uid === uid) deviceData = d.data
      }
    } catch {}

    const client = new lib.Client(cookies, { enableE2EE: true, logLevel: 'none', autoReconnect: true, ...(deviceData ? { deviceData } : {}) })
    this.startedAt = this.now()
    this.uid = uid
    this.client = client
    this.ready = false

    client.on('deviceDataChanged', ({ deviceData: d }) => this.#saveDevice(uid, d))
    client.on('e2eeConnected', () => {
      this.ready = true
      console.log('[e2ee] connected - encrypted chats are now readable')
      try {
        this.#saveDevice(uid, client.getDeviceData())
      } catch {}
    })
    client.on('disconnected', () => {
      this.ready = false
    })
    client.on('error', (e) => {
      console.log(`[e2ee] ${String(e?.message || e).slice(0, 200)}`)
    })
    client.on('e2eeMessage', (m) => {
      this.#onMessage(m).catch((e) => console.log(`[e2ee] message error: ${e?.message || e}`))
    })

    await client.connect() // throws when Facebook refuses the cookies; start() logs it
    console.log('[e2ee] connecting…')
  }

  async stop() {
    const c = this.client
    this.client = null
    this.ready = false
    this.uid = null
    clearTimeout(this.saveTimer)
    try {
      await c?.disconnect()
    } catch {}
  }

  async send(threadID, text) {
    const jid = this.chats.get(String(threadID))
    if (!this.client || !this.ready) throw new Error('E2EE is not connected yet')
    if (!jid) throw new Error('this chat is not a known E2EE chat')
    await this.client.sendE2EEMessage(jid, String(text))
  }

  async #onMessage(m) {
    const threadID = String(m.threadId)
    this.#remember(threadID, m.chatJid)
    if (String(m.senderId) !== this.uid) return // only YOU can give commands
    const body = typeof m.text === 'string' ? m.text.trim() : ''
    if (!body.startsWith(this.getPrefix())) return
    if (Number(m.timestampMs) && Number(m.timestampMs) < this.startedAt - STALE_MS) return // old message replayed on reconnect
    if (m.id) {
      if (this.seen.has(m.id)) return
      this.seen.add(m.id)
      if (this.seen.size > 500) this.seen.delete(this.seen.values().next().value)
    }
    await this.run(body, threadID)
  }
}
