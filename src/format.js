// Real bold text for Messenger. Messenger has no fonts or markdown, so headings use the Unicode
// "Mathematical Sans-Serif Bold" letters and digits: they display as genuine bold type on every phone.
export function bold(text) {
  let out = ''
  for (const ch of String(text)) {
    const c = ch.codePointAt(0)
    if (c >= 65 && c <= 90) out += String.fromCodePoint(0x1d5d4 + c - 65) // A-Z
    else if (c >= 97 && c <= 122) out += String.fromCodePoint(0x1d5ee + c - 97) // a-z
    else if (c >= 48 && c <= 57) out += String.fromCodePoint(0x1d7ec + c - 48) // 0-9
    else out += ch
  }
  return out
}

// ChatGPT answers use markdown (**bold**, ### headings, "* " bullets). Messenger Lite and many other places show
// those symbols as they are, so turn them into real bold characters / plain bullets.
export function fixMarkdown(text) {
  return String(text)
    .replace(/^(\s*)[*+]\s+/gm, '$1• ') // "* item" -> "• item"
    .replace(/^#{1,6}\s+(.+?)\s*#*\s*$/gm, (_, t) => bold(t.replace(/\*\*/g, ''))) // ### Heading -> bold line
    .replace(/\*{3}([^\n]+?)\*{3}/g, (_, t) => bold(t)) // ***text***
    .replace(/\*\*([\s\S]+?)\*\*/g, (_, t) => bold(t)) // **text**
    .replace(/\*\*/g, '') // a lone ** left over
}
