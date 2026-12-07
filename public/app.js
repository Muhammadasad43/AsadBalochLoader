// Animated title, background, auto-growing cookie box, status polling.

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

// ── cookie box grows with its content ──
const box = document.getElementById('appstate')
const count = document.getElementById('count')
function grow() {
  box.style.height = 'auto'
  box.style.height = Math.min(box.scrollHeight, 340) + 'px'
  const n = box.value.trim() ? (box.value.match(/"(?:key|name)"\s*:/g) || []).length : 0
  count.textContent = box.value.trim() ? `${n} cookie${n === 1 ? '' : 's'} detected · ${box.value.length.toLocaleString()} characters` : 'The box grows as you paste.'
}
box.addEventListener('input', grow)
box.addEventListener('paste', () => setTimeout(grow, 0))

// ── status ──
const pill = document.getElementById('pill')
const msg = document.getElementById('msg')
const LABEL = { online: 'online ✅', connecting: 'connecting…', reconnecting: 'reconnecting…', 'no-cookies': 'no cookies yet', 'cookies-invalid': 'cookies rejected', loading: 'checking…' }
function show(text, ok) { msg.textContent = text; msg.className = 'msg ' + (ok ? 'ok' : 'err') }
async function refresh() {
  try {
    const s = await (await fetch('/api/status')).json()
    pill.dataset.state = s.state
    pill.textContent = LABEL[s.state] || s.state
    if (s.locked) show('Set ADMIN_PASSWORD on the server before you can save cookies.', false)
    else if (s.state === 'cookies-invalid' && s.detail && !msg.textContent) show(s.detail, false)
  } catch { pill.dataset.state = 'loading'; pill.textContent = 'offline' }
}
refresh(); setInterval(refresh, 5000)

// ── actions ──
const pw = document.getElementById('password')
async function post(url, body, button) {
  button.disabled = true
  try {
    const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    const j = await r.json().catch(() => ({}))
    show(j.message || j.error || 'Done.', Boolean(j.ok))
    return j
  } catch { show('Could not reach the server.', false) }
  finally { button.disabled = false; refresh() }
}
document.getElementById('connect').addEventListener('click', async (e) => {
  if (!box.value.trim()) return show('Paste your appstate.json first.', false)
  const j = await post('/api/appstate', { password: pw.value, appstate: box.value }, e.target)
  if (j && j.ok) { box.value = ''; grow() } // the cookies are on the server now; do not leave them in the page
})
document.getElementById('disconnect').addEventListener('click', (e) => {
  if (confirm('Delete the stored cookies and disconnect the bot?')) post('/api/disconnect', { password: pw.value }, e.target)
})
