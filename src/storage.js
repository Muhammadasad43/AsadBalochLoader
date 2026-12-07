// Small key/value store + encryption.
// Uses Postgres when DATABASE_URL is set (Render), otherwise a JSON file in ./data (local testing).
// Facebook cookies are ALWAYS encrypted (AES-256-GCM) before they are stored.

import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

let pool = null
let filePath = null

export async function initStorage() {
  const url = process.env.DATABASE_URL
  if (url) {
    const { default: pg } = await import('pg')
    const cfg = { connectionString: url, max: 3, keepAlive: true }
    // external Render URLs need SSL; internal ones and URLs with sslmode= are handled by pg itself
    if (!/sslmode=/.test(url) && /\.render\.com/.test(url)) cfg.ssl = { rejectUnauthorized: false }
    pool = new pg.Pool(cfg)
    // an idle connection dropped by the host must not crash the bot; the pool opens a new one
    pool.on('error', (e) => console.log(`[storage] idle connection error: ${e?.message || e}`))
    await pool.query('CREATE TABLE IF NOT EXISTS nexus_kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
    console.log('[storage] using Postgres')
  } else {
    const dir = process.env.DATA_DIR || path.join(process.cwd(), 'data')
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    filePath = path.join(dir, 'kv.json')
    console.log(`[storage] DATABASE_URL not set - using ${filePath} (lost when the host restarts)`)
  }
}

function readFile() {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'))
  } catch {
    return {}
  }
}

function writeFile(obj) {
  const tmp = filePath + '.tmp'
  fs.writeFileSync(tmp, JSON.stringify(obj), { mode: 0o600 })
  fs.renameSync(tmp, filePath)
}

export async function kvGet(key) {
  if (pool) {
    const r = await pool.query('SELECT value FROM nexus_kv WHERE key = $1', [key])
    return r.rows[0]?.value ?? null
  }
  return readFile()[key] ?? null
}

export async function kvSet(key, value) {
  if (pool) {
    await pool.query(
      'INSERT INTO nexus_kv (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value',
      [key, value]
    )
    return
  }
  const o = readFile()
  o[key] = value
  writeFile(o)
}

export async function kvDelete(key) {
  if (pool) {
    await pool.query('DELETE FROM nexus_kv WHERE key = $1', [key])
    return
  }
  const o = readFile()
  delete o[key]
  writeFile(o)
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
