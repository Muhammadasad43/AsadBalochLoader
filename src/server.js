// Tiny web server (no framework): the cookie page + a few JSON endpoints.

import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { normalizeAppState } from './appstate.js'
import { storageInfo } from './storage.js'
import { newSession, parseSession } from './sessions.js'

const PUBLIC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public')
const FILES = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/assets/app.css': ['app.css', 'text/css; charset=utf-8'],
  '/assets/app.js': ['app.js', 'text/javascript; charset=utf-8'],
}
const MAX_BODY = 512 * 1024

const sha = (s) => crypto.createHash('sha256').update(String(s)).digest()
const passwordOk = (given) => {
  const real = process.env.ADMIN_PASSWORD
  return Boolean(real) && typeof given === 'string' && crypto.timingSafeEqual(sha(given), sha(real))
}

// 8 wrong passwords per 10 minutes per IP
const fails = new Map()
function blocked(ip) {
  const f = fails.get(ip)
  return Boolean(f && f.count >= 8 && Date.now() - f.first < 10 * 60_000)
}
function noteFail(ip) {
  const f = fails.get(ip)
  if (!f || Date.now() - f.first > 10 * 60_000) fails.set(ip, { count: 1, first: Date.now() })
  else f.count++
}

const HEADERS = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-store',
  'content-security-policy': "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; frame-ancestors 'none'",
}

function json(res, code, obj) {
  res.writeHead(code, { ...HEADERS, 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(obj))
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (c) => {
      size += c.length
      if (size > MAX_BODY) {
        reject(new Error('too big'))
        req.destroy()
        return
      }
      chunks.push(c)
    })
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'))
      } catch {
        reject(new Error('bad json'))
      }
    })
    req.on('error', reject)
  })
}

// A single Bot (the old one-account setup, still used by tests) behaves like a manager with one account.
function singleAccount(bot) {
  const one = () => {
    const s = bot.status()
    return [{ id: s.id || 'main', name: s.name || '', state: s.state, detail: s.detail }]
  }
  return {
    list: one,
    summary: () => {
      const s = bot.status()
      return { total: s.state === 'no-cookies' ? 0 : 1, online: s.state === 'online' ? 1 : 0, state: s.state }
    },
    add: async (appState) => (await bot.useAppState(appState), { id: bot.status().id || 'main', isNew: true, bot }),
    remove: async () => (await bot.clearCookies(), true),
    adoptLegacy: async () => 0,
  }
}

// mgr = the AccountManager (several accounts)
export function createServer(mgrOrBot) {
  const mgr = typeof mgrOrBot.list === 'function' ? mgrOrBot : singleAccount(mgrOrBot)
  return http.createServer(async (req, res) => {
    const url = (req.url || '/').split('?')[0]
    const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim()
    try {
      // Render + UptimeRobot (GET or HEAD). Always 200 so the service never gets restarted for a Facebook problem.
      if ((req.method === 'GET' || req.method === 'HEAD') && url === '/health') {
        res.writeHead(200, { ...HEADERS, 'content-type': 'text/plain' })
        return res.end('ok')
      }
      // Second UptimeRobot monitor: 503 while the Facebook bot is not online, so you get alerted.
      if ((req.method === 'GET' || req.method === 'HEAD') && url === '/health/bot') {
        const s = mgr.summary()
        const up = s.total > 0 && s.online === s.total
        res.writeHead(up ? 200 : 503, { ...HEADERS, 'content-type': 'text/plain' })
        return res.end(up ? (s.total > 1 ? `ok online (${s.total} accounts)` : 'ok online') : `bot ${s.state}`)
      }
      if (req.method === 'GET' && FILES[url]) {
        const [file, type] = FILES[url]
        res.writeHead(200, { ...HEADERS, 'content-type': type })
        return res.end(fs.readFileSync(path.join(PUBLIC, file)))
      }
      // Public: shows nothing about the bot or the account. Everything else needs the admin password.
      if (req.method === 'GET' && url === '/api/status') {
        return json(res, 200, { locked: !process.env.ADMIN_PASSWORD })
      }

      if (req.method === 'POST' && (url === '/api/session' || url === '/api/appstate' || url === '/api/disconnect')) {
        if (!process.env.ADMIN_PASSWORD) return json(res, 503, { ok: false, error: 'The server has no ADMIN_PASSWORD yet. Set it in Render, then try again.' })
        if (blocked(ip)) return json(res, 429, { ok: false, error: 'Too many wrong passwords. Wait 10 minutes.' })
        let body
        try {
          body = await readJson(req)
        } catch (e) {
          return json(res, 400, { ok: false, error: e.message === 'too big' ? 'That is too large.' : 'Bad request.' })
        }
        if (!passwordOk(body.password)) {
          noteFail(ip)
          return json(res, 401, { ok: false, error: 'Wrong password.' })
        }
        // The browser session: a person only ever sees and controls the accounts of their own session ID.
        let sess = null
        if (body.session !== undefined && body.session !== null && String(body.session).trim() !== '') {
          sess = parseSession(body.session)
          if (!sess) return json(res, 400, { ok: false, error: 'That session ID is not valid.' })
        }
        const overview = () => {
          const accounts = mgr.list(sess)
          const bad = accounts.find((a) => a.state !== 'online')
          // state / detail / name (of the first account) are kept for older clients
          return { session: sess, accounts, storage: storageInfo(), state: !accounts.length ? 'no-cookies' : bad ? bad.state : 'online', detail: bad?.detail || '', name: accounts[0]?.name || '' }
        }
        if (url === '/api/session') {
          if (!sess) sess = newSession() // a new browser: a fresh session ID
          await mgr.adoptLegacy?.(sess)
          return json(res, 200, { ok: true, ...overview() })
        }
        if (!sess) return json(res, 400, { ok: false, error: 'Missing session ID. Reload the page and log in again.' })

        if (url === '/api/disconnect') {
          const list = mgr.list(sess)
          const id = body.id !== undefined ? String(body.id) : list.length === 1 ? String(list[0].id) : ''
          if (!id) return json(res, 400, { ok: false, error: 'Say which account to disconnect.', ...overview() })
          const removed = await mgr.remove(id, sess)
          if (!removed) return json(res, 404, { ok: false, error: 'That account is not connected.', ...overview() })
          return json(res, 200, { ok: true, message: 'Account disconnected. Its cookies and jobs were deleted.', ...overview() })
        }

        const n = normalizeAppState(body.appstate)
        if (n.error) return json(res, 400, { ok: false, error: n.error })
        const r = await mgr.add(n.appState, sess)
        if (r.error) return json(res, 400, { ok: false, error: r.error, ...overview() })
        const s = r.bot.status()
        if (s.state === 'cookies-invalid') return json(res, 200, { ok: false, error: s.detail || 'Facebook did not accept these cookies.', ...overview() })
        const message = s.state === 'online' ? (r.isNew ? 'Account connected. Check its Messenger inbox.' : 'Cookies updated. Connected.') : 'Cookies saved. Connecting…'
        return json(res, 200, { ok: true, message, ...overview() })
      }

      json(res, 404, { ok: false, error: 'Not found' })
    } catch (e) {
      console.log(`[server] ${req.method} ${url} error: ${e?.message || e}`)
      json(res, 500, { ok: false, error: 'Server error' })
    }
  })
}
