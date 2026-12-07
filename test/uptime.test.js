import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createServer } from '../src/server.js'
import { startKeepAlive } from '../src/keepalive.js'
import { Bot } from '../src/bot.js'
import { initStorage } from '../src/storage.js'

async function withServer(state, fn) {
  const server = createServer({ status: () => ({ state, detail: '' }) })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${server.address().port}`
  try {
    await fn(base)
  } finally {
    server.close()
  }
}

test('/health answers GET and HEAD with 200 "ok"', async () => {
  await withServer('reconnecting', async (base) => {
    const g = await fetch(`${base}/health`)
    assert.equal(g.status, 200)
    assert.equal(await g.text(), 'ok')
    const h = await fetch(`${base}/health`, { method: 'HEAD' })
    assert.equal(h.status, 200)
  })
})

test('/health/bot is 200 only while the bot is online', async () => {
  await withServer('online', async (base) => {
    const r = await fetch(`${base}/health/bot`)
    assert.equal(r.status, 200)
    assert.match(await r.text(), /ok/)
  })
  await withServer('cookies-invalid', async (base) => {
    const r = await fetch(`${base}/health/bot`)
    assert.equal(r.status, 503)
    assert.match(await r.text(), /cookies-invalid/)
  })
})

test('keepalive is off without a URL', () => {
  assert.equal(startKeepAlive({ url: '' }), null)
})

test('keepalive pings /health and survives failures', async () => {
  const seen = []
  let fail = false
  const k = startKeepAlive({
    url: 'https://example.onrender.com/',
    everyMs: 1_000_000,
    fetchFn: async (u) => {
      seen.push(u)
      if (fail) throw new Error('down')
      return { ok: true, status: 200 }
    },
  })
  await k.ping()
  fail = true
  await k.ping() // must not throw
  await k.ping()
  k.stop()
  assert.deepEqual(seen, Array(3).fill('https://example.onrender.com/health'))
})

test('watchdog restarts a connection that is stuck', async () => {
  process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-'))
  delete process.env.DATABASE_URL
  await initStorage()
  let t = 0
  const bot = new Bot({ now: () => t })
  bot.state = 'connecting'
  bot.startWatchdog(10, 500)
  await new Promise((r) => setTimeout(r, 40)) // first tick records the state
  t = 1000 // pretend 1 second passed
  await new Promise((r) => setTimeout(r, 60))
  clearInterval(bot.watchdogTimer)
  assert.equal(bot.state, 'no-cookies') // start() ran: nothing stored, so it settled here
})

test('a login that never answers times out instead of hanging', async () => {
  process.env.LOGIN_TIMEOUT_MS = '50'
  const { Bot: FreshBot } = await import('../src/bot.js?timeout')
  const bot = new FreshBot({ loginFn: () => {} })
  await bot.connect([{ key: 'c_user', value: '1' }, { key: 'xs', value: '2' }])
  clearTimeout(bot.retryTimer)
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(bot.state, 'reconnecting')
  assert.match(bot.detail, /timed out/)
})
