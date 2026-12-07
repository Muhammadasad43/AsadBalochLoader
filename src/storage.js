// Key/value store + encryption — built so the bot NEVER depends on the database being alive.
//
// Every value lives in memory and is mirrored to a local file (data/kv.json). Postgres (DATABASE_URL) is a
// best-effort copy on top of that:
//   • database up          -> reads/writes go to Postgres (and the memory + file mirror stay in sync)
//   • database down/full   -> the bot keeps running from memory + the local file; writes are remembered
//                             and pushed to Postgres automatically when it comes back
//   • restart while down   -> the local file is loaded again (as long as the host kept it)
// Facebook cookies are ALWAYS encrypted (AES-256-GCM) before they are stored, so the mirror is as safe as the DB.

import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

const DB_TIMEOUT_MS = Number(process.env.DB_TIMEOUT_MS) || 10_000
const RETRY_BASE_MS = Number(process.env.DB_RETRY_MS) || 30_000

let pool = null
let filePath = null
let mode = 'file' // 'database' | 'memory' (database configured but unreachable) | 'file' (no database configured)
let reason = ''
let since = Date.now()
let mirrorWarned = false
let retryTimer = null
let retryStep = 0
let flushing = false

const mem = new Map() // key -> value (always the newest local copy)
const dirty = new Set() // keys whose newest value (or deletion) is not in Postgres yet
const listeners = new Set()

// ── events ────────────────────────────────────────────────────────────
// fn({ mode, reason }) is called whenever the mode changes ('memory' = database lost, 'database' = back)
export function onStorageChange(fn) {
  listeners.add(fn)
  return () => listeners.delete(fn)
}
function setMode(next, why = '') {
  if (mode === next) return
  mode = next
  reason = why
  since = Date.now()
  for (const fn of listeners) {
    try {
      fn({ mode, reason })
    } catch {}
  }
}
export function storageInfo() {
  return { mode, reason, pending: dirty.size, since }
}

// ── local file mirror ─────────────────────────────────────────────────
function loadMirror() {
  if (!filePath) return
  try {
    const j = JSON.parse(fs.readFileSync(filePath, 'utf8'))
    const data = j && j.v === 2 && j.data && typeof j.data === 'object' ? j.data : j // v2 file, or the old flat format
    for (const [k, v] of Object.entries(data || {})) if (typeof v === 'string') mem.set(k, v)
    if (j && j.v === 2 && Array.isArray(j.dirty)) for (const k of j.dirty) dirty.add(String(k))
  } catch {
    /* no file yet, or unreadable: start empty */
  }
}

function saveMirror() {
  if (!filePath) return
  try {
    const tmp = filePath + '.tmp'
    fs.writeFileSync(tmp, JSON.stringify({ v: 2, data: Object.fromEntries(mem), dirty: [...dirty] }), { mode: 0o600 })
    fs.renameSync(tmp, filePath)
  } catch (e) {
    if (!mirrorWarned) {
      mirrorWarned = true
      console.log(`[storage] cannot write the local file copy: ${e?.message || e}`)
    }
  }
}

// ── database helpers ──────────────────────────────────────────────────
function db(sql, params) {
  let timer
  const timeout = new Promise((_, rej) => {
    timer = setTimeout(() => rej(new Error('database timed out')), DB_TIMEOUT_MS)
  })
  return Promise.race([pool.query(sql, params), timeout]).finally(() => clearTimeout(timer))
}

const UPSERT = 'INSERT INTO nexus_kv (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value'
const short = (e) => String(e?.message || e).replace(/postgres(ql)?:\/\/\S+/gi, 'postgres://…').slice(0, 140)

function markDown(e) {
  const why = short(e)
  if (mode !== 'memory') console.log(`[storage] database unavailable (${why}) - running from memory and the local file; will keep retrying`)
  setMode('memory', why)
  scheduleRetry()
}

function scheduleRetry() {
  if (retryTimer || !pool) return
  const wait = Math.min(RETRY_BASE_MS * 2 ** retryStep, 5 * 60_000)
  retryStep = Math.min(retryStep + 1, 4)
  retryTimer = setTimeout(async () => {
    retryTimer = null
    try {
      await db('CREATE TABLE IF NOT EXISTS nexus_kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
      await flushDirty()
      if (dirty.size === 0) {
        retryStep = 0
        console.log('[storage] database is back - everything saved while it was down has been written to it')
        setMode('database')
      } else scheduleRetry()
    } catch (e) {
      scheduleRetry()
    }
  }, wait)
  retryTimer.unref?.()
}

// Push every locally-newer key (value or deletion) to Postgres. Throws if the database fails again.
async function flushDirty() {
  if (flushing) return
  flushing = true
  try {
    for (const key of [...dirty]) {
      const has = mem.has(key)
      const sent = has ? mem.get(key) : null
      if (has) await db(UPSERT, [key, sent])
      else await db('DELETE FROM nexus_kv WHERE key = $1', [key])
      // only forget the key if nothing newer was written while we were sending it
      if ((mem.has(key) ? mem.get(key) : null) === sent) dirty.delete(key)
    }
    saveMirror()
  } finally {
    flushing = false
  }
}

// ── start-up (never throws: a broken database must not stop the bot from starting) ──
export async function initStorage(opts = {}) {
  const dir = process.env.DATA_DIR || path.join(process.cwd(), 'data')
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    filePath = path.join(dir, 'kv.json')
  } catch (e) {
    filePath = null
    console.log(`[storage] cannot use ${dir}: ${e?.message || e} (memory only)`)
  }
  loadMirror()

  const url = process.env.DATABASE_URL
  pool = opts.pool || null
  if (!pool && url) {
    try {
      const { default: pg } = await import('pg')
      const cfg = { connectionString: url, max: 3, keepAlive: true, connectionTimeoutMillis: DB_TIMEOUT_MS, idleTimeoutMillis: 30_000 }
      // external Render URLs need SSL; internal ones and URLs with sslmode= are handled by pg itself
      if (!/sslmode=/.test(url) && /\.render\.com/.test(url)) cfg.ssl = { rejectUnauthorized: false }
      pool = new pg.Pool(cfg)
      // an idle connection dropped by the host must not crash the bot; the pool opens a new one
      pool.on('error', (e) => console.log(`[storage] idle connection error: ${short(e)}`))
    } catch (e) {
      console.log(`[storage] could not set up Postgres: ${short(e)}`)
    }
  }
  if (!pool) {
    setMode('file')
    console.log(`[storage] no database - using ${filePath || 'memory only'} (kept until the host restarts)`)
    return
  }

  try {
    await db('CREATE TABLE IF NOT EXISTS nexus_kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
    await flushDirty() // anything written while the database was down before this restart
    setMode('database')
    console.log('[storage] using Postgres (with a local copy as a safety net)')
  } catch (e) {
    markDown(e)
  }
}

// ── public API ────────────────────────────────────────────────────────
export async function kvGet(key) {
  if (pool && mode === 'database' && !dirty.has(key)) {
    try {
      const r = await db('SELECT value FROM nexus_kv WHERE key = $1', [key])
      const v = r.rows[0]?.value ?? null
      if (v === null) {
        // the database has nothing but we still hold a copy (new/empty database): keep it and re-seed
        if (mem.has(key)) {
          dirty.add(key)
          saveMirror()
          flushDirty().catch(markDown)
          return mem.get(key)
        }
        return null
      }
      if (mem.get(key) !== v) {
        mem.set(key, v)
        saveMirror()
      }
      return v
    } catch (e) {
      markDown(e)
    }
  }
  return mem.has(key) ? mem.get(key) : null
}

export async function kvSet(key, value) {
  const v = String(value)
  mem.set(key, v)
  if (pool) {
    if (mode === 'database') {
      try {
        await db(UPSERT, [key, v])
        dirty.delete(key)
      } catch (e) {
        dirty.add(key)
        markDown(e)
      }
    } else dirty.add(key)
  }
  saveMirror()
}

export async function kvDelete(key) {
  mem.delete(key)
  if (pool) {
    if (mode === 'database') {
      try {
        await db('DELETE FROM nexus_kv WHERE key = $1', [key])
        dirty.delete(key)
      } catch (e) {
        dirty.add(key)
        markDown(e)
      }
    } else dirty.add(key)
  }
  saveMirror()
}

// ─── encryption ───────────────────────────────────────────────────────
let cachedKey = null
let cachedFor = null
function key() {
  const secret = process.env.ENCRYPTION_KEY || process.env.ADMIN_PASSWORD
  if (!secret) throw new Error('Set ENCRYPTION_KEY (or ADMIN_PASSWORD) so cookies can be encrypted.')
  if (cachedFor !== secret) {
    cachedKey = crypto.scryptSync(secret, 'lowfixbaloch-nexus-v1', 32)
    cachedFor = secret
  }
  return cachedKey
}

export function encrypt(plain) {
  const iv = crypto.randomBytes(12)
  const c = crypto.createCipheriv('aes-256-gcm', key(), iv)
  const enc = Buffer.concat([c.update(String(plain), 'utf8'), c.final()])
  return 'v1:' + Buffer.concat([iv, c.getAuthTag(), enc]).toString('base64')
}

export function decrypt(token) {
  if (!String(token).startsWith('v1:')) throw new Error('unknown format')
  const raw = Buffer.from(String(token).slice(3), 'base64')
  const d = crypto.createDecipheriv('aes-256-gcm', key(), raw.subarray(0, 12))
  d.setAuthTag(raw.subarray(12, 28))
  return Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString('utf8')
}
