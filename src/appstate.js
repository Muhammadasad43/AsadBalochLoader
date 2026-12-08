// Turns whatever the user pasted into the appState array that fca-unofficial expects.

// The Facebook user id of a cookie list (its c_user cookie), or null. It identifies the account.
export function accountIdOf(appState) {
  const c = Array.isArray(appState) ? appState.find((x) => (x?.key ?? x?.name) === 'c_user' && x.value) : null
  return c ? String(c.value) : null
}

export function normalizeAppState(input) {
  let data = input
  if (typeof data === 'string') {
    try {
      data = JSON.parse(data.trim())
    } catch {
      return { error: 'That is not valid JSON. Paste the whole content of appstate.json.' }
    }
  }
  if (data && !Array.isArray(data) && Array.isArray(data.cookies)) data = data.cookies
  if (!Array.isArray(data) || data.length < 3) {
    return { error: 'appstate.json should be a list of cookies (it starts with [ and ends with ]).' }
  }

  const out = []
  for (const c of data) {
    const k = c && (c.key ?? c.name)
    if (typeof k !== 'string' || c.value === undefined || c.value === null) {
      return { error: 'Every cookie needs a "key" (or "name") and a "value".' }
    }
    out.push({
      ...c,
      key: k,
      value: String(c.value),
      domain: c.domain || '.facebook.com',
      path: c.path || '/',
      hostOnly: c.hostOnly ?? false,
    })
  }
  const has = (name) => out.some((c) => c.key === name && c.value)
  if (!has('c_user') || !has('xs')) {
    return { error: 'The c_user and xs cookies are missing, so this is not a logged-in Facebook session.' }
  }
  return { appState: out }
}
