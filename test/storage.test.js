import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-st-'))
process.env.DATA_DIR = dir
process.env.ENCRYPTION_KEY = 'unit-test-key'
process.env.DB_TIMEOUT_MS = '300'
process.env.DB_RETRY_MS = '80'
delete process.env.DATABASE_URL

// a stand-in for pg.Pool that can be switched off, or made to hang
function fakePool() {
  const rows = new Map()
  const p = {
    rows, down: false, hang: false, calls: 0,
    async query(sql, params) {
      p.calls++
      if (p.hang) return new Promise(() => {})
      if (p.down) throw new Error('connection refused')
      if (/^CREATE TABLE/.test(sql)) return { rows: [] }
      if (/^SELECT value/.test(sql)) return { rows: rows.has(params[0]) ? [{ value: rows.get(params[0]) }] : [] }
      if (/^INSERT INTO nexus_kv/.test(sql)) { rows.set(params[0], params[1]); return { rows: [] } }
      if (/^DELETE FROM nexus_kv/.test(sql)) { rows.delete(params[0]); return { rows: [] } }
      throw new Error('unexpected sql ' + sql)
    },
  }
  return p
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms))
let n = 0
const fresh = () => import(`../src/storage.js?run=${++n}`) // a new module instance = a "restart"

test('database up: values reach Postgres and the local file', async () => {
  const st = await fresh(); const pool = fakePool()
  await st.initStorage({ pool })
  assert.equal(st.storageInfo().mode, 'database')
  await st.kvSet('a', '1'); await st.kvSet('b', '2'); await st.kvDelete('b')
  assert.equal(pool.rows.get('a'), '1'); assert.ok(!pool.rows.has('b'))
  assert.equal(await st.kvGet('a'), '1'); assert.equal(await st.kvGet('b'), null)
  const file = JSON.parse(fs.readFileSync(path.join(dir, 'kv.json'), 'utf8'))
  assert.equal(file.data.a, '1')
})

test('database dies: nothing throws, data stays usable, one notice, then it recovers by itself', async () => {
  const st = await fresh(); const pool = fakePool()
  await st.initStorage({ pool })
  const events = []; st.onStorageChange((e) => events.push(e.mode))
  await st.kvSet('keep', 'before')

  pool.down = true
  await st.kvSet('jobs', 'JOBS-1')                   // must not throw
  assert.equal(st.storageInfo().mode, 'memory')
  assert.equal(await st.kvGet('jobs'), 'JOBS-1')
  assert.equal(await st.kvGet('keep'), 'before')
  await st.kvSet('jobs', 'JOBS-2'); await st.kvDelete('keep')
  assert.equal(await st.kvGet('jobs'), 'JOBS-2'); assert.equal(await st.kvGet('keep'), null)
  assert.deepEqual(events, ['memory'], 'only one notice')
  assert.ok(st.storageInfo().pending >= 2)

  const callsWhileDown = pool.calls
  for (let i = 0; i < 20; i++) await st.kvGet('jobs')
  assert.equal(pool.calls, callsWhileDown, 'no database calls (no stalls) while it is down')

  pool.down = false
  await wait(400)
  assert.equal(st.storageInfo().mode, 'database'); assert.deepEqual(events, ['memory', 'database'])
  assert.equal(pool.rows.get('jobs'), 'JOBS-2'); assert.ok(!pool.rows.has('keep'), 'deletion was replayed too')
  assert.equal(st.storageInfo().pending, 0)
})

test('a database that hangs is treated like a dead one', async () => {
  const st = await fresh(); const pool = fakePool()
  await st.initStorage({ pool })
  pool.hang = true
  const t0 = Date.now()
  await st.kvSet('x', 'y')
  assert.ok(Date.now() - t0 < 1500, 'the bot is not blocked for long')
  assert.equal(st.storageInfo().mode, 'memory'); assert.equal(await st.kvGet('x'), 'y')
  pool.hang = false
  await wait(500)
  assert.equal(st.storageInfo().mode, 'database'); assert.equal(pool.rows.get('x'), 'y')
})

test('start-up with a dead database works and uses the local file after a restart', async () => {
  const a = await fresh(); const poolA = fakePool()
  await a.initStorage({ pool: poolA })
  poolA.down = true
  await a.kvSet('appstate', 'v1:ENCRYPTED'); await a.kvSet('prefix', '.')

  const b = await fresh(); const poolB = fakePool(); poolB.down = true
  await b.initStorage({ pool: poolB })           // must not throw
  assert.equal(b.storageInfo().mode, 'memory')
  assert.equal(await b.kvGet('appstate'), 'v1:ENCRYPTED'); assert.equal(await b.kvGet('prefix'), '.')

  const c = await fresh(); const poolC = fakePool()    // database healthy again at the next start
  await c.initStorage({ pool: poolC })
  assert.equal(c.storageInfo().mode, 'database')
  assert.equal(poolC.rows.get('prefix'), '.', 'changes made while it was down are pushed on start-up')
})

test('an empty new database is re-seeded from the local copy', async () => {
  const a = await fresh(); const old = fakePool()
  await a.initStorage({ pool: old })
  await a.kvSet('jobs', 'SAVED')
  const b = await fresh(); const empty = fakePool()
  await b.initStorage({ pool: empty })
  assert.equal(await b.kvGet('jobs'), 'SAVED')
  await wait(50)
  assert.equal(empty.rows.get('jobs'), 'SAVED')
})

test('without any database it just uses the file', async () => {
  const st = await fresh()
  await st.initStorage()
  assert.equal(st.storageInfo().mode, 'file')
  await st.kvSet('k', 'v'); assert.equal(await st.kvGet('k'), 'v')
})

test('encryption round trip', async () => {
  const st = await fresh()
  assert.equal(st.decrypt(st.encrypt('secret cookies')), 'secret cookies')
  assert.ok(!st.encrypt('secret cookies').includes('secret'))
})
