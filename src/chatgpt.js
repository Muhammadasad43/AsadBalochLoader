// +ChatGPT — talks to any OpenAI-compatible chat API.
// Env: OPENAI_API_KEY (required), OPENAI_MODEL (default gpt-4o-mini), OPENAI_BASE_URL (default https://api.openai.com/v1)

const histories = new Map() // threadID -> [{ role, content }]
const MAX_TURNS = 8

export function resetChat(thread) {
  histories.delete(String(thread))
}

export async function askChatGPT(thread, prompt, fetchFn = globalThis.fetch) {
  const key = process.env.OPENAI_API_KEY
  if (!key) return { error: 'ChatGPT is not set up yet. Add OPENAI_API_KEY in the Render environment settings.' }

  const base = (process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, '')
  const model = process.env.OPENAI_MODEL || 'gpt-4o-mini'
  const id = String(thread)
  const hist = histories.get(id) || []
  const messages = [
    { role: 'system', content: 'You are ChatGPT inside a Facebook Messenger chat. Answer clearly and keep replies reasonably short.' },
    ...hist,
    { role: 'user', content: prompt },
  ]

  let res
  try {
    res = await fetchFn(`${base}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify({ model, messages }),
      signal: AbortSignal.timeout(60_000),
    })
  } catch (e) {
    return { error: `ChatGPT could not be reached (${e?.name === 'TimeoutError' ? 'timed out' : e?.message || e}).` }
  }

  let data = null
  try {
    data = await res.json()
  } catch {
    /* not JSON */
  }
  if (!res.ok) {
    const why = data?.error?.message || `HTTP ${res.status}`
    if (res.status === 401) return { error: 'ChatGPT rejected the API key (401). Check OPENAI_API_KEY.' }
    if (res.status === 429) return { error: 'ChatGPT is rate limited or out of credit (429). Try again later.' }
    return { error: `ChatGPT error: ${why}` }
  }
  const answer = data?.choices?.[0]?.message?.content?.trim()
  if (!answer) return { error: 'ChatGPT sent an empty answer. Try again.' }

  hist.push({ role: 'user', content: prompt }, { role: 'assistant', content: answer })
  while (hist.length > MAX_TURNS * 2) hist.shift()
  histories.set(id, hist)
  return { answer }
}
