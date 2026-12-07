// Backup keep-awake: the service pings its own public /health URL every few minutes.
// Render's free web service sleeps after 15 minutes without incoming traffic; UptimeRobot is the main
// pinger and this is the second line of defence if one of its checks is missed.
// Render sets RENDER_EXTERNAL_URL automatically. Set SELF_URL to use another address.

export function startKeepAlive({ url = process.env.SELF_URL || process.env.RENDER_EXTERNAL_URL, everyMs = 4 * 60_000, fetchFn = globalThis.fetch } = {}) {
  if (!url) {
    console.log('[keepalive] no RENDER_EXTERNAL_URL / SELF_URL - self-ping is off (fine for local runs)')
    return null
  }
  const target = `${String(url).replace(/\/+$/, '')}/health`
  let failing = false
  const ping = async () => {
    try {
      const res = await fetchFn(target, { signal: AbortSignal.timeout(15_000) })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      if (failing) console.log('[keepalive] self-ping works again')
      failing = false
    } catch (e) {
      if (!failing) console.log(`[keepalive] self-ping failed: ${e?.message || e}`) // logged once, not every time
      failing = true
    }
  }
  const timer = setInterval(ping, everyMs)
  timer.unref?.()
  console.log(`[keepalive] pinging ${target} every ${Math.round(everyMs / 60000)} min`)
  return { stop: () => clearInterval(timer), ping }
}
