// Browser sessions: every browser gets a random session ID (NX-xxxxxxxx-xxxxxxxx-xxxxxxxx-xxxxxxxx).
// A connected Facebook account belongs to the session that connected it, and a session only ever sees its own accounts.
// The server stores only a hash of the ID (the "owner key"), never the ID itself.
import crypto from 'node:crypto'

const RE = /^NX-[0-9a-f]{8}(?:-[0-9a-f]{8}){3}$/

export function newSession() {
  const h = crypto.randomBytes(16).toString('hex')
  return `NX-${h.slice(0, 8)}-${h.slice(8, 16)}-${h.slice(16, 24)}-${h.slice(24)}`
}

// Returns the cleaned-up session ID, or null when it is not a valid one.
export function parseSession(raw) {
  const t = String(raw ?? '').trim().toLowerCase()
  const n = t.startsWith('nx-') ? 'NX-' + t.slice(3) : t
  return RE.test(n) ? n : null
}

export function ownerKey(session) {
  return crypto.createHash('sha256').update('nexus-session:' + String(session)).digest('hex').slice(0, 32)
}
