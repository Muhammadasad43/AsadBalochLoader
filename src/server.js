// Tiny web server (no framework): the cookie page + a few JSON endpoints.

import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { normalizeAppState } from './appstate.js'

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

export function createServer(bot) {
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
        const s = bot.status()
        res.writeHead(s.state === 'online' ? 200 : 503, { ...HEADERS, 'content-type': 'text/plain' })
        return res.end(s.state === 'online' ? 'ok online' : `bot ${s.state}`)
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

      if (req.method === 'POST' && (url === '/api/session' || url === '/api/appstate' || url === '/api/disconnect' || url === '/api/cpupload')) {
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
        if (url === '/api/session') {
          const s = bot.status()
          return json(res, 200, { ok: true, state: s.state, detail: s.detail, name: s.name })
        }
        if (url === '/api/cpupload') {
          // "Math1.txt" -> a saved message called Math1 whose lines are sent one by one
          let name = String(body.name || '').replace(/\.[^.]*$/, '').normalize().replace(/[^\p{L}\p{N}_-]+/gu, '_').replace(/^_+|_+$/g, '').slice(0, 30) || 'File'
          if (/^\d+$/.test(name)) name = 'f' + name
          if (typeof body.text !== 'string' || !body.text.trim()) return json(res, 200, { ok: false, error: `${name}: the file is empty.` })
          if (!bot.cps) return json(res, 200, { ok: false, error: 'Saved messages are not available right now.' })
          const r = await bot.cps.putLines(name, body.text, bot.prefix || '+')
          if (!r || r.error) return json(res, 200, { ok: false, error: `${name}: ${r?.error || 'could not be saved.'}` })
          const cut = r.trimmed ? ` (too long: kept ${r.trimmed.kept} characters)` : ''
          return json(res, 200, { ok: true, message: `${r.updated ? 'Updated' : 'Saved'} ${r.item.name} · ${r.lines} lines${cut}` })
        }
        if (url === '/api/disconnect') {
          await bot.clearCookies()
          return json(res, 200, { ok: true, state: 'no-cookies', name: '', message: 'Cookies deleted. The bot is disconnected.' })
        }
        const n = normalizeAppState(body.appstate)
        if (n.error) return json(res, 400, { ok: false, error: n.error })
        await bot.useAppState(n.appState)
        const s = bot.status()
        if (s.state === 'cookies-invalid') return json(res, 200, { ok: false, state: s.state, name: s.name, error: s.detail || 'Facebook did not accept these cookies.' })
        return json(res, 200, { ok: true, state: s.state, name: s.name, message: s.state === 'online' ? 'Connected. Check your Messenger.' : 'Cookies saved. Connecting…' })
      }

      json(res, 404, { ok: false, error: 'Not found' })
    } catch (e) {
      console.log(`[server] ${req.method} ${url} error: ${e?.message || e}`)
      json(res, 500, { ok: false, error: 'Server error' })
    }
  })
}
