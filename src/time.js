// Time helpers. Everything the user sees or types is Pakistan time (PKT, UTC+5, no DST).

export const PKT_OFFSET_MS = 5 * 60 * 60 * 1000
const DAY_MS = 24 * 60 * 60 * 1000
const pad = (n) => String(n).padStart(2, '0')

// The ms timestamp of the next midnight, Pakistan time.
export function nextMidnightPKT(nowMs = Date.now()) {
  const p = pktParts(nowMs)
  return Date.UTC(p.y, p.mo - 1, p.d + 1) - PKT_OFFSET_MS
}

export function pktParts(ms) {
  const d = new Date(ms + PKT_OFFSET_MS)
  return { y: d.getUTCFullYear(), mo: d.getUTCMonth() + 1, d: d.getUTCDate(), h: d.getUTCHours(), mi: d.getUTCMinutes() }
}

const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

// "4:50PM"
export function formatClock(ms) {
  const p = pktParts(ms)
  const h12 = p.h % 12 === 0 ? 12 : p.h % 12
  return `${h12}:${pad(p.mi)}${p.h < 12 ? 'AM' : 'PM'}`
}

// "4:50PM" for today, "30-Dec-2026 4:50PM" for another day
export function formatWhen(ms, nowMs = Date.now()) {
  const a = pktParts(ms)
  const b = pktParts(nowMs)
  if (a.y === b.y && a.mo === b.mo && a.d === b.d) return formatClock(ms)
  return `${pad(a.d)}-${MON[a.mo - 1]}-${a.y} ${formatClock(ms)}`
}

// ─── delays ───────────────────────────────────────────────────────────
const UNITS = [
  [/^(?:ms|msec|msecs|millisecond|milliseconds)$/i, 1],
  [/^(?:s|sec|secs|second|seconds)$/i, 1000],
  [/^(?:m|min|mins|minute|minutes)$/i, 60_000],
  [/^(?:h|hr|hrs|hour|hours)$/i, 3_600_000],
]

// "5s" | "5 sec" | "5min" | "5minutes" | "500ms" | "1.5h"  ->  milliseconds, or null
export function parseDelay(raw) {
  const m = String(raw || '').trim().match(/^(\d+(?:\.\d+)?)\s*([a-z]+)$/i)
  if (!m) return null
  const unit = UNITS.find(([re]) => re.test(m[2]))
  return unit ? Math.round(Number(m[1]) * unit[1]) : null
}

export function formatDelay(ms) {
  if (ms < 1000) return `${ms}ms`
  if (ms % 3_600_000 === 0) return `${ms / 3_600_000}h`
  if (ms % 60_000 === 0) return `${ms / 60_000}min`
  return `${+(ms / 1000).toFixed(3)}s`
}

// ─── time of day + optional date ──────────────────────────────────────
const MONTH_NAMES = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december']
function monthFromWord(w) {
  const x = w.toLowerCase()
  if (x.length < 3) return 0
  const i = MONTH_NAMES.findIndex((n) => n.startsWith(x))
  return i === -1 ? 0 : i + 1
}

const TIME_TOKEN = /^(\d{1,2})(?::(\d{2}))?(am|pm|a|p)?$/i

// "3:26PM" | "13:01" | "13:01PM" (= 1:01PM) | "5:30PM 30-Dec" | "tomorrow 9am" | "Dec 30 2026 7:15 AM"
// Returns { ms, shifted, assumedMeridiem } or { error }.
export function parseWhen(input, nowMs = Date.now()) {
  const now = pktParts(nowMs)
  const cleaned = String(input)
    .trim()
    .replace(/(\d)\s+(am|pm)\b/gi, '$1$2')
    .replace(/(\d)(st|nd|rd|th)\b/gi, '$1')
  const tokens = cleaned.split(/[\s,]+/).filter(Boolean)

  let timeTok = null
  let timeIdx = -1
  for (let i = 0; i < tokens.length; i++) {
    const m = tokens[i].match(TIME_TOKEN)
    if (m && (m[2] !== undefined || m[3] !== undefined)) {
      timeTok = m
      timeIdx = i
      break
    }
  }
  if (!timeTok) return { error: 'I could not find a time like 3:26PM or 15:26.' }
  tokens.splice(timeIdx, 1)

  const hour = Number(timeTok[1])
  const minute = timeTok[2] !== undefined ? Number(timeTok[2]) : 0
  const mer = timeTok[3] ? timeTok[3].toLowerCase()[0] : null
  if (minute > 59) return { error: 'Minutes must be 0-59.' }
  if (hour > 23) return { error: 'Hour must be 0-23.' }
  let hour24
  let assumedMeridiem = false
  if (hour > 12 || hour === 0) {
    hour24 = hour // 24-hour clock; a stray AM/PM is ignored ("13:01PM" means 1:01PM)
  } else if (mer) {
    hour24 = (hour % 12) + (mer === 'p' ? 12 : 0)
  } else {
    hour24 = (hour % 12) + (now.h >= 12 ? 12 : 0) // no AM/PM: same half of the day as right now
    assumedMeridiem = true
  }

  const dateStr = tokens.join(' ').replace(/[-\/.]/g, ' ').trim()
  const parts = dateStr ? dateStr.split(/\s+/) : []
  const dateGiven = parts.length > 0
  const words = parts.filter((p) => /^[a-z]+$/i.test(p))
  const nums = parts.filter((p) => /^\d+$/.test(p))
  if (words.length + nums.length !== parts.length) return { error: `I could not understand the date "${tokens.join(' ')}".` }

  let year = now.y
  let month = now.mo
  let day = now.d
  const monthWord = words.find((w) => monthFromWord(w))
  const dayWord = words.find((w) => /^(today|tomorrow|tmrw|tmr)$/i.test(w))
  const unknown = words.filter((w) => w !== monthWord && w !== dayWord)
  if (unknown.length) return { error: `I could not understand "${unknown[0]}" in the date.` }

  const asYear = (s) => (s.length <= 2 ? 2000 + Number(s) : Number(s))
  if (dayWord) {
    if (dayWord.toLowerCase() !== 'today') {
      const t = pktParts(nowMs + DAY_MS)
      year = t.y; month = t.mo; day = t.d
    }
  } else if (monthWord) {
    month = monthFromWord(monthWord)
    if (nums.length === 1) {
      if (nums[0].length === 4 || Number(nums[0]) > 31) year = asYear(nums[0])
      else day = Number(nums[0])
    } else if (nums.length === 2) {
      if (nums[0].length === 4) { year = asYear(nums[0]); day = Number(nums[1]) }
      else { day = Number(nums[0]); year = asYear(nums[1]) }
    } else if (nums.length > 2) return { error: 'Too many numbers in the date.' }
  } else if (nums.length === 1) {
    day = Number(nums[0])
  } else if (nums.length === 2) {
    day = Number(nums[0]); month = Number(nums[1])
  } else if (nums.length === 3) {
    if (nums[0].length === 4) { year = asYear(nums[0]); month = Number(nums[1]); day = Number(nums[2]) }
    else { day = Number(nums[0]); month = Number(nums[1]); year = asYear(nums[2]) }
  } else if (nums.length > 3) return { error: 'Too many numbers in the date.' }

  const check = new Date(Date.UTC(year, month - 1, day))
  if (month < 1 || month > 12 || check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) {
    return { error: `${pad(day)}/${pad(month)}/${year} is not a valid date.` }
  }

  let ms = Date.UTC(year, month - 1, day, hour24, minute) - PKT_OFFSET_MS

  // No date given and that time already passed today: use tomorrow.
  let shifted = false
  if (ms <= nowMs && !dateGiven) {
    const t = pktParts(nowMs + DAY_MS)
    const h = assumedMeridiem ? hour % 12 : hour24
    ms = Date.UTC(t.y, t.mo - 1, t.d, h, minute) - PKT_OFFSET_MS
    shifted = true
  }
  return { ms, shifted, assumedMeridiem, dateGiven }
}
