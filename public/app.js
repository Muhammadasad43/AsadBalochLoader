// Admin login, the list of connected accounts, and the + button to connect another one.
// The password lives only in memory, so every page load asks for it again.

let pw = null
let poll = null
let sess = null // this browser's session ID: it decides which accounts this page shows
try { sess = localStorage.getItem('nexus.session') } catch {}
const $ = (id) => document.getElementById(id)
const loginCard = $('loginCard'), panel = $('panel'), loginMsg = $('loginMsg'), msg = $('msg')
const list = $('list'), box = $('appstate'), addBox = $('addBox'), warn = $('warn')
const LABEL = { online: 'online', connecting: 'connecting…', reconnecting: 'reconnecting…', 'no-cookies': 'no cookies', 'cookies-invalid': 'cookies rejected' }

function say(el, text, ok) {
  el.textContent = text
  el.className = 'msg ' + (ok ? 'ok' : 'err')
}

async function api(path, extra = {}) {
  const r = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: pw, session: sess, ...extra }) })
  return { status: r.status, j: await r.json().catch(() => ({})) }
}

// ── session ID (top right): tap to copy, Import to use the ID of another browser ──
const bar = document.createElement('div')
bar.className = 'sessBar'
bar.hidden = true
const barLabel = document.createElement('span')
barLabel.className = 'sessLabel'
barLabel.textContent = 'Session ID (tap to copy)'
const idBtn = document.createElement('button')
idBtn.type = 'button'
idBtn.className = 'sessId'
const impBtn = document.createElement('button')
impBtn.type = 'button'
impBtn.className = 'link sessImp'
impBtn.textContent = 'Import another ID'
bar.append(barLabel, idBtn, impBtn)
document.body.append(bar)

function setSession(s) {
  if (!s) return
  sess = s
  try { localStorage.setItem('nexus.session', s) } catch {}
  idBtn.textContent = s
  bar.hidden = false
}

idBtn.addEventListener('click', async () => {
  let ok = false
  try { await navigator.clipboard.writeText(sess); ok = true } catch {
    const t = document.createElement('input')
    t.value = sess
    document.body.append(t)
    t.select()
    try { ok = document.execCommand('copy') } catch {}
    t.remove()
  }
  barLabel.textContent = ok ? 'Copied ✓' : 'Could not copy: select it by hand'
  setTimeout(() => { barLabel.textContent = 'Session ID (tap to copy)' }, 2000)
})

impBtn.addEventListener('click', async () => {
  const v = (prompt('Paste a session ID (NX-…). This browser will then show that session\'s accounts.') || '').trim()
  if (!v) return
  if (!confirm(`Switch to that session? You will only see its accounts.\n\nSave your current ID first if you need it again:\n${sess}`)) return
  const old = sess
  sess = v
  try {
    const { j } = await api('/api/session')
    if (j.ok) { render(j); say(msg, 'Session switched.', true) } else { sess = old; say(msg, j.error || 'Could not switch.', false) }
  } catch {
    sess = old
    say(msg, 'Could not reach the server.', false)
  }
})

// ── the account list ──
function render(j) {
  if (j.session) setSession(j.session)
  if (j.storage) {
    warn.hidden = j.storage.mode !== 'memory'
    warn.textContent = j.storage.mode === 'memory' ? '⚠️ Database unreachable. The bot keeps running from memory; changes are saved when the database is back.' : ''
  }
  if (!Array.isArray(j.accounts)) return
  list.replaceChildren()
  for (const a of j.accounts) {
    const li = document.createElement('li')
    li.className = 'acct'
    const who = document.createElement('div')
    who.className = 'who'
    const name = document.createElement('span')
    name.className = 'name'
    name.textContent = a.name || `Account ${a.id}` // the name comes from Facebook: always shown as plain text
    const pill = document.createElement('span')
    pill.className = 'pill'
    pill.dataset.state = a.state
    pill.textContent = LABEL[a.state] || a.state
    who.append(name, pill)
    const del = document.createElement('button')
    del.className = 'btn danger'
    del.type = 'button'
    del.textContent = 'Disconnect'
    del.addEventListener('click', () => {
      if (confirm(`Disconnect ${a.name || 'this account'}? Its cookies and running jobs are deleted.`)) act('/api/disconnect', { id: a.id }, del)
    })
    li.append(who, del)
    list.append(li)
  }
  $('count').textContent = j.accounts.length ? `(${j.accounts.length})` : ''
  $('empty').hidden = j.accounts.length > 0
  if (!j.accounts.length) addBox.hidden = false // first account: the form is already open
}

function lock(text) {
  pw = null
  clearInterval(poll)
  panel.hidden = true
  bar.hidden = true
  loginCard.hidden = false
  $('password').value = ''
  box.value = ''
  addBox.hidden = true
  msg.textContent = ''
  if (text) say(loginMsg, text, false)
}

async function refresh() {
  try {
    const { status, j } = await api('/api/session')
    if (status === 401) return lock('Password no longer valid.')
    if (j.ok) render(j)
  } catch {}
}

// ── login ──
$('loginForm').addEventListener('submit', async (e) => {
  e.preventDefault()
  const btn = $('unlock')
  pw = $('password').value
  btn.disabled = true
  try {
    const { status, j } = await api('/api/session')
    if (j.ok) {
      $('password').value = ''
      loginMsg.textContent = ''
      loginCard.hidden = true
      panel.hidden = false
      render(j)
      clearInterval(poll)
      poll = setInterval(refresh, 8000)
    } else {
      pw = null
      say(loginMsg, status === 401 ? 'Wrong password.' : j.error || 'Could not log in.', false)
    }
  } catch {
    pw = null
    say(loginMsg, 'Could not reach the server.', false)
  } finally {
    btn.disabled = false
  }
})

// ── actions ──
async function act(path, extra, button) {
  button.disabled = true
  try {
    const { status, j } = await api(path, extra)
    if (status === 401) return lock('Wrong password.')
    say(msg, j.message || j.error || 'Done.', Boolean(j.ok))
    render(j)
    setTimeout(refresh, 3000) // the display name arrives a moment after connecting
    return j
  } catch {
    say(msg, 'Could not reach the server.', false)
  } finally {
    button.disabled = false
  }
}

$('plus').addEventListener('click', () => {
  addBox.hidden = !addBox.hidden
  if (!addBox.hidden) box.focus()
})
$('cancel').addEventListener('click', () => {
  box.value = ''
  msg.textContent = ''
  addBox.hidden = true
})
box.addEventListener('input', () => {
  const n = box.value.trim() ? (box.value.match(/"(?:key|name)"\s*:/g) || []).length : 0
  $('cookieCount').textContent = n ? `${n} cookie${n === 1 ? '' : 's'} detected` : ''
})
$('connect').addEventListener('click', async (e) => {
  if (!box.value.trim()) return say(msg, 'Paste the appstate.json first.', false)
  const j = await act('/api/appstate', { appstate: box.value }, e.target)
  if (j && j.ok) { // the cookies are on the server now: do not leave them in the page
    box.value = ''
    $('cookieCount').textContent = ''
    addBox.hidden = true
  }
})
$('lock').addEventListener('click', () => lock(''))

fetch('/api/status').then((r) => r.json()).then((s) => {
  if (s.locked) {
    say(loginMsg, 'ADMIN_PASSWORD is not set on the server.', false)
    $('unlock').disabled = true
  }
}).catch(() => {})
