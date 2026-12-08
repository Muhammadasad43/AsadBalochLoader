// Saved messages from files: every  cp/<Name>.txt  in the repo becomes the saved message <Name>
// (e.g. cp/Math1.txt -> Math1, used with +Convo Math1 50s). Runs at every start.
// A file is imported only when its content changed since the last import, so a later +CPEdit in
// Messenger is not overwritten by an unchanged file.

import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { kvGet, kvSet } from './storage.js'
import { checkName } from './cps.js'
import { CP_MAX_CHARS } from './cplong.js'

const NEVER_A_PREFIX = '\u0000' // the real command prefix is checked when the saved message is used

export async function importCpFiles(store, dir = process.env.CP_DIR || path.join(process.cwd(), 'cp')) {
  let files
  try {
    files = fs.readdirSync(dir).filter((f) => /\.txt$/i.test(f))
  } catch {
    return [] // no cp/ folder: nothing to import
  }
  await store.ready()
  const done = []
  for (const file of files.sort()) {
    const nm = checkName(file.replace(/\.txt$/i, ''))
    if (nm.error) {
      console.log(`[cpfiles] ${file}: skipped. ${nm.error}`)
      continue
    }
    let text = fs.readFileSync(path.join(dir, file), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim()
    if (!text) {
      console.log(`[cpfiles] ${file}: skipped, the file is empty`)
      continue
    }
    const hash = crypto.createHash('sha256').update(text).digest('hex')
    const key = `cpfile:${nm.name.toLowerCase()}`
    if ((await kvGet(key)) === hash && store.get(nm.name) !== undefined) continue // unchanged

    let cutNote = ''
    if (text.length > CP_MAX_CHARS) {
      // cut at a line break, so the last message is not half a message
      const at = text.lastIndexOf('\n', CP_MAX_CHARS)
      text = text.slice(0, at > 0 ? at : CP_MAX_CHARS).trimEnd()
      cutNote = ` (file is longer than CP_MAX_CHARS=${CP_MAX_CHARS}; kept the first ${text.length} characters)`
    }
    const exists = store.get(nm.name) !== undefined
    const r = exists ? await store.edit(nm.name, text, NEVER_A_PREFIX) : await store.save(nm.name, text, NEVER_A_PREFIX)
    if (r?.error) {
      console.log(`[cpfiles] ${file}: ${r.error}`)
      continue
    }
    await kvSet(key, hash)
    const n = text.split('\n').filter((l) => l.trim()).length
    console.log(`[cpfiles] ${exists ? 'updated' : 'saved'} "${nm.name}" from ${file}: ${n} messages${cutNote}`)
    done.push({ name: nm.name, messages: n })
  }
  return done
}
