import test from 'node:test'
import assert from 'node:assert/strict'
import { parseDelay, parseWhen, formatClock, formatDelay, formatWhen } from '../src/time.js'

// 2026-12-07 10:00 PKT = 05:00 UTC
const NOW = Date.UTC(2026, 11, 7, 5, 0)
const pkt = (y, mo, d, h, mi) => Date.UTC(y, mo - 1, d, h, mi) - 5 * 3600 * 1000

test('delay units', () => {
  const t = (s, ms) => assert.equal(parseDelay(s), ms, s)
  t('5s', 5000); t('5 sec', 5000); t('5seconds', 5000); t('3.2s', 3200)
  t('5m', 300000); t('5min', 300000); t('5minute', 300000); t('5minutes', 300000)
  t('500ms', 500); t('250 millisecond', 250); t('1h', 3600000); t('2 hours', 7200000)
  assert.equal(parseDelay('5'), null)
  assert.equal(parseDelay('5x'), null)
})

test('formatting', () => {
  assert.equal(formatClock(pkt(2026, 12, 7, 16, 50)), '4:50PM')
  assert.equal(formatClock(pkt(2026, 12, 7, 0, 5)), '12:05AM')
  assert.equal(formatWhen(pkt(2026, 12, 7, 16, 50), NOW), '4:50PM')
  assert.equal(formatWhen(pkt(2026, 12, 30, 16, 50), NOW), '30-Dec-2026 4:50PM')
  assert.equal(formatDelay(4000), '4s'); assert.equal(formatDelay(300000), '5min'); assert.equal(formatDelay(500), '500ms')
})

test('time of day', () => {
  assert.equal(parseWhen('3:26PM', NOW).ms, pkt(2026, 12, 7, 15, 26))
  assert.equal(parseWhen('3:26 pm', NOW).ms, pkt(2026, 12, 7, 15, 26))
  assert.equal(parseWhen('13:01', NOW).ms, pkt(2026, 12, 7, 13, 1))
  assert.equal(parseWhen('13:01PM', NOW).ms, pkt(2026, 12, 7, 13, 1), '13:01PM is 1:01PM')
  assert.equal(parseWhen('13:01AM', NOW).ms, pkt(2026, 12, 7, 13, 1))
  assert.equal(parseWhen('11:30PM', NOW).ms, pkt(2026, 12, 7, 23, 30))
  assert.equal(parseWhen('12:00AM', NOW).shifted, true) // midnight today already passed
  assert.ok(parseWhen('25:00', NOW).error)
  assert.ok(parseWhen('3:75PM', NOW).error)
})

test('dates', () => {
  assert.equal(parseWhen('5:30PM 30-Dec', NOW).ms, pkt(2026, 12, 30, 17, 30))
  assert.equal(parseWhen('30-Dec-2027 5:30PM', NOW).ms, pkt(2027, 12, 30, 17, 30))
  assert.equal(parseWhen('Dec 30 7:15 AM', NOW).ms, pkt(2026, 12, 30, 7, 15))
  assert.equal(parseWhen('2026-12-30 9:00AM', NOW).ms, pkt(2026, 12, 30, 9, 0))
  assert.equal(parseWhen('tomorrow 9am', NOW).ms, pkt(2026, 12, 8, 9, 0))
  const past = parseWhen('9:00AM today', NOW)
  assert.equal(past.shifted, false) // an explicit date is never moved...
  assert.ok(past.ms < NOW) // ...so the command parsers reject it as already passed
  assert.ok(parseWhen('31-Nov 5:00PM', NOW).error)
})

test('past time today moves to tomorrow', () => {
  const r = parseWhen('9:30AM', NOW) // it is 10:00AM
  assert.equal(r.shifted, true)
  assert.equal(r.ms, pkt(2026, 12, 8, 9, 30))
})
