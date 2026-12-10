// +ChatGPT — free AI with automatic fallback.
// Order tried: Pollinations -> Cerebras -> Groq -> (optional) any OpenAI-compatible API.
// A provider is skipped when its key is missing. If one fails (error, rate limit, timeout,
// empty answer) the next one is tried automatically.
//
// Env (set in Render):
//   POLLINATIONS_API_KEY   (model: POLLINATIONS_MODEL, default "openai")
//   CEREBRAS_API_KEY       (model: CEREBRAS_MODEL,     default "llama3.1-8b")
//   GROQ_API_KEY           (model: GROQ_MODEL,         default "llama-3.3-70b-versatile")
//   OPENAI_API_KEY         optional last fallback (OPENAI_MODEL, OPENAI_BASE_URL)
//   AI_TIMEOUT_MS          per-provider timeout, default 25000

const histories = new Map() // threadID -> [{ role, content }]
const MAX_TURNS = 8

export function resetChat(thread) {
  histories.delete(String(thread))
}

function providers(env = process.env) {
  const list = [
    {
      name: 'Pollinations',
      key: env.POLLINATIONS_API_KEY,
      base: env.POLLINATIONS_BASE_URL || 'https://gen.pollinations.ai/v1',
      model: env.POLLINATIONS_MODEL || 'openai',
    },
    {
      name: 'Cerebras',
      key: env.CEREBRAS_API_KEY,
      base: env.CEREBRAS_BASE_URL || 'https://api.cerebras.ai/v1',
      model: env.CEREBRAS_MODEL || 'llama3.1-8b',
    },
    {
      name: 'Groq',
      key: env.GROQ_API_KEY,
      base: env.GROQ_BASE_URL || 'https://api.groq.com/openai/v1',
      model: env.GROQ_MODEL || 'llama-3.3-70b-versatile',
    },
    {
      name: 'OpenAI',
      key: env.OPENAI_API_KEY,
      base: env.OPENAI_BASE_URL || 'https://api.openai.com/v1',
      model: env.OPENAI_MODEL || 'gpt-4o-mini',
    },
  ]
  return list.filter((p) => p.key && p.key.trim()).map((p) => ({ ...p, key: p.key.trim(), base: p.base.replace(/\/+$/, '') }))
}

// One provider. Returns { answer } or { error } (a short reason, never contains the key).
async function callProvider(p, messages, fetchFn, timeoutMs) {
  let res
  try {
    res = await fetchFn(`${p.base}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${p.key}` },
      body: JSON.stringify({ model: p.model, messages }),
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (e) {
    return { error: e?.name === 'TimeoutError' ? 'timed out' : e?.message || String(e) }
  }

  let data = null
  try {
    data = await res.json()
  } catch {
    /* not JSON */
  }
  if (!res.ok) {
    if (res.status === 401 || res.status === 403) return { error: `key rejected (${res.status})` }
    if (res.status === 429) return { error: 'rate limited (429)' }
    const why = typeof data?.error === 'string' ? data.error : data?.error?.message || data?.message
    return { error: `HTTP ${res.status}${why ? `: ${String(why).slice(0, 120)}` : ''}` }
  }
  const answer = data?.choices?.[0]?.message?.content?.trim()
  if (!answer) return { error: 'empty answer' }
  return { answer }
}

export async function askChatGPT(thread, prompt, fetchFn = globalThis.fetch) {
  const chain = providers()
  if (!chain.length) {
    return {
      error:
        'ChatGPT is not set up yet. Add POLLINATIONS_API_KEY (and optionally CEREBRAS_API_KEY and GROQ_API_KEY) in the Render environment settings.',
    }
  }

  const timeoutMs = Number(process.env.AI_TIMEOUT_MS) || 25_000
  const id = String(thread)
  const hist = histories.get(id) || []
  const messages = [
    { role: 'system', content: 'You are ChatGPT inside a Facebook Messenger chat. Answer clearly and keep replies reasonably short.' },
    ...hist,
    { role: 'user', content: prompt },
  ]

  const failures = []
  for (const p of chain) {
    const r = await callProvider(p, messages, fetchFn, timeoutMs)
    if (r.answer) {
      if (failures.length) console.log(`[ai] ${p.name} answered after: ${failures.join('; ')}`)
      hist.push({ role: 'user', content: prompt }, { role: 'assistant', content: r.answer })
      while (hist.length > MAX_TURNS * 2) hist.shift()
      histories.set(id, hist)
      return { answer: r.answer, provider: p.name }
    }
    console.log(`[ai] ${p.name} failed: ${r.error}`)
    failures.push(`${p.name}: ${r.error}`)
  }
  return { error: `All AI providers failed. ${failures.join(' | ')}` }
}
