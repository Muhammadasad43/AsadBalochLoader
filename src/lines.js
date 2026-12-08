// A text with line breaks is several messages: every non-empty line is one message.
// Used by Convo (one line per delay, then back to the first line), Scheduler and BroadCast (all lines, once).

export const LINE_GAP_MS = Math.max(500, Number(process.env.LINE_GAP_MS) || 2000) // pause between lines sent in one go

export function splitLines(text) {
  const lines = String(text ?? '')
    .split(/\r\n|\r|\n/)
    .map((l) => l.trim())
    .filter(Boolean)
  return lines.length ? lines : [String(text ?? '').trim()]
}

// One-line preview for status/confirmation texts: "first line… (12 messages)"
export function previewText(text, max = 60) {
  const lines = splitLines(text)
  const first = lines[0].length > max ? lines[0].slice(0, max) + '…' : lines[0]
  return lines.length > 1 ? `${first} (${lines.length} messages)` : first
}
