import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-cp-'))
process.env.CP_MAX_CHARS = '20000'
const { pack, unpack, longCheck, checkTextLong, CP_MAX_CHARS } = await import('../src/cplong.js')
const mk = (n) => ('Lorem ipsum dolor sit amet. ').repeat(Math.ceil(n / 28)).slice(0, n)

test('compression round trip (text, Urdu, emoji, tiny)', () => {
  for (const t of [mk(9000), 'اسلام علیکم '.repeat(900), '😀'.repeat(500), 'a'.repeat(10)]) assert.equal(unpack(pack(t)), t)
  assert.ok(pack(mk(9000)).length < 9000 / 2, 'repeated text compresses well')
})

test('limit is 20000 and longer text is trimmed automatically', () => {
  assert.equal(CP_MAX_CHARS, 20000)
  const r = longCheck(mk(30000), '+')
  assert.equal(r.trimmed.kept, 20000); assert.ok(r.text.length <= 20000)
  assert.equal(longCheck(mk(10000), '+').trimmed, null)
})

test('an emoji at the cut point is not split in two', () => {
  const r = longCheck('a'.repeat(19999) + '😀' + 'b'.repeat(50), '+')
  assert.equal(r.text.length, 19999)
})

test('empty text and text starting with the prefix are refused', () => {
  assert.ok(longCheck('   ', '+').error)
  assert.ok(longCheck('+Help ' + mk(5000), '+').error)
  assert.ok(checkTextLong(mk(6000), '+').text.length >= 5999)
})
