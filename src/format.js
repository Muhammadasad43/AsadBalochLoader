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
