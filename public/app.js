// Admin login gate, animated title + background, one account panel.

// ── title: split into letters so each one animates in ──
const title = document.getElementById('title')
const text = title.textContent
title.textContent = ''
;[...text].forEach((c, i) => {
  const s = document.createElement('span')
  s.className = c === ' ' ? 'sp' : 'ch'
  s.style.setProperty('--i', i)
  s.textContent = c === ' ' ? '\u00A0' : c
  s.setAttribute('aria-hidden', 'true')
  title.appendChild(s)
})

// ── background: drifting green particles with soft links ──
const cv = document.getElementById('bg')
const g = cv.getContext('2d')
let W, H, dots
function resize() {
  W = cv.width = innerWidth
  H = cv.height = innerHeight
  const n = Math.min(70, Math.floor((W * H) / 20000))
  dots = Array.from({ length: n }, () => ({ x: Math.random() * W, y: Math.random() * H, vx: (Math.random() - .5) * .35, vy: (Math.random() - .5) * .35, r: Math.random() * 1.6 + .6 }))
}
function frame() {
  g.clearRect(0, 0, W, H)
  for (const d of dots) {
    d.x += d.vx; d.y += d.vy
    if (d.x < 0 || d.x > W) d.vx *= -1
    if (d.y < 0 || d.y > H) d.vy *= -1
    g.beginPath(); g.arc(d.x, d.y, d.r, 0, 6.283); g.fillStyle = 'rgba(57,255,136,.7)'; g.fill()
  }
  for (let i = 0; i < dots.length; i++) for (let j = i + 1; j < dots.length; j++) {
    const a = dots[i], b = dots[j], dist = Math.hypot(a.x - b.x, a.y - b.y)
    if (dist < 130) { g.strokeStyle = `rgba(57,255,136,${.16 * (1 - dist / 130)})`; g.beginPath(); g.moveTo(a.x, a.y); g.lineTo(b.x, b.y); g.stroke() }
  }
  requestAnimationFrame(frame)
}
addEventListener('resize', resize)
resize()
if (!matchMedia('(prefers-reduced-motion: reduce)').matches) frame()

// ── state: the password lives only in memory, so every page load asks for it again ──
let pw = null
let poll = null
const $ = (id) => document.getElementById(id)
const loginCard = $('loginCard'), panel = $('panel'), loginMsg = $('loginMsg'), msg = $('msg')
const pill = $('pill'), who = $('who'), box = $('appstate'), count = $('count')
const LABEL = { online: 'online ✅', connecting: 'connecting…', reconnecting: 'reconnecting…', 'no-cookies': 'no cookies', 'cookies-invalid': 'cookies rejected', loading: 'checking…' }

function say(el, text, ok) { el.textContent = text; el.className = 'msg ' + (ok ? 'ok' : 'err') }

// ── cookie box grows with its content ──
function grow() {
  box.style.height = 'auto'
  box.style.height = Math.min(box.scrollHeight, 340) + 'px'
  const n = box.value.trim() ? (box.value.match(/"(?:key|name)"\s*:/g) || []).length : 0
  count.textContent = box.value.trim() ? `${n} cookie${n === 1 ? '' : 's'} detected` : ''
}
box.addEventListener('input', grow)
box.addEventListener('paste', () => setTimeout(grow, 0))

// ── talking to the server (every request carries the admin password) ──
async function api(path, extra = {}) {
  const r = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: pw, ...extra }) })
  return { status: r.status, j: await r.json().catch(() => ({})) }
}

function render(s) {
  pill.dataset.state = s.state || 'loading'
  pill.textContent = LABEL[s.state] || s.state || ''
  who.textContent = s.name ? `Connected as ${s.name}` : s.state === 'no-cookies' ? 'No account connected' : s.state === 'online' ? 'Connected' : 'Account'
}

function lock(text) {
  pw = null
  clearInterval(poll)
  panel.hidden = true
  $('files').hidden = true
  $('txtFiles').value = ''
  $('cpMsg').textContent = ''
  loginCard.hidden = false
  $('password').value = ''
  box.value = ''
  grow()
  msg.textContent = ''
  if (text) say(loginMsg, text, false)
}

async function refresh() {
  try {
    const { status, j } = await api('/api/session')
    if (status === 401) return lock('Password no longer valid.')
    if (j.ok) render(j)
  } catch { pill.dataset.state = 'loading'; pill.textContent = 'offline' }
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
      $('files').hidden = false
      render(j)
      clearInterval(poll)
      poll = setInterval(refresh, 5000)
    } else {
      pw = null
      say(loginMsg, status === 401 ? 'Wrong password.' : j.error || 'Could not log in.', false)
    }
  } catch { pw = null; say(loginMsg, 'Could not reach the server.', false) }
  finally { btn.disabled = false }
})

// ── actions ──
async function act(path, extra, button) {
  button.disabled = true
  try {
    const { status, j } = await api(path, extra)
    if (status === 401) return lock('Wrong password.')
    say(msg, j.message || j.error || 'Done.', Boolean(j.ok))
    if (j.state) render(j)
    setTimeout(refresh, 3000) // the display name arrives a moment after connecting
    return j
  } catch { say(msg, 'Could not reach the server.', false) }
  finally { button.disabled = false }
}
$('connect').addEventListener('click', async (e) => {
  if (!box.value.trim()) return say(msg, 'Paste your appstate.json first.', false)
  const j = await act('/api/appstate', { appstate: box.value }, e.target)
  if (j && j.ok) { box.value = ''; grow() } // the cookies are on the server now; do not leave them in the page
})
$('disconnect').addEventListener('click', (e) => {
  if (confirm('Delete the cookies and disconnect the bot?')) act('/api/disconnect', {}, e.target)
})
$('lock').addEventListener('click', () => lock(''))

// ── .txt files -> saved messages (every line of the file is one message) ──
$('upload').addEventListener('click', async (e) => {
  const files = [...$('txtFiles').files]
  const out = $('cpMsg')
  if (!files.length) return say(out, 'Choose a .txt file first.', false)
  e.target.disabled = true
  const done = []
  let allOk = true
  try {
    for (const f of files) {
      const { status, j } = await api('/api/cpupload', { name: f.name, text: await f.text() })
      if (status === 401) return lock('Wrong password.')
      if (!j.ok) allOk = false
      done.push(j.message || j.error || 'Could not save ' + f.name)
    }
    say(out, done.join('\n'), allOk)
    if (allOk) $('txtFiles').value = ''
  } catch { say(out, 'Could not reach the server.', false) }
  finally { e.target.disabled = false }
})

// ── is the server ready? ──
fetch('/api/status').then((r) => r.json()).then((s) => {
  if (s.locked) { say(loginMsg, 'ADMIN_PASSWORD is not set on the server.', false); $('unlock').disabled = true }
}).catch(() => {})
