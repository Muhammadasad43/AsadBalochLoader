// +ChatGPT — free AI with automatic fallback, plus image understanding and image generation.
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
//   IMAGE_BASE_URL         image generation endpoint, default Pollinations' free one
//
// NOTE ON IMAGES: whether a provider can actually "see" an attached photo depends on whether its
// model supports vision. This file sends the image the same way every OpenAI-compatible API expects
// (an image_url content part), and simply lets the normal fallback chain move to the next provider
// if one can't use it. It has not been tested against a live key, so treat it as best-effort.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'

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

// context: { groupName, askerName, history: [{who, text}] } — gives the model a sense of the
// conversation (who is talking, what the group is called, what was just said).
function systemPrompt({ groupName, askerName, history } = {}, hasImages) {
  return [
    'You are ChatGPT, answering inside a Facebook Messenger chat. Keep replies clear and reasonably short.',
    groupName ? `This chat is the group "${groupName}".` : '',
    askerName ? `You are replying to ${askerName} right now; other people may have spoken earlier in the log below.` : '',
    Array.isArray(history) && history.length
      ? `Recent messages in this chat, oldest first (for context only, do not repeat them back):\n${history.map((h) => `${h.who}: ${h.text}`).join('\n')}`
      : '',
    hasImages ? 'An image was attached to the latest message — look at it, and read aloud any text it contains if asked.' : '',
  ]
    .filter(Boolean)
    .join('\n\n')
}

export async function askChatGPT(thread, prompt, { fetchFn = globalThis.fetch, images = [], context = {} } = {}) {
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
  const userContent = images.length
    ? [{ type: 'text', text: prompt || 'Describe this image and read out any text it contains.' }, ...images.map((url) => ({ type: 'image_url', image_url: { url } }))]
    : prompt
  const messages = [{ role: 'system', content: systemPrompt(context, images.length > 0) }, ...hist, { role: 'user', content: userContent }]

  const failures = []
  for (const p of chain) {
    const r = await callProvider(p, messages, fetchFn, timeoutMs)
    if (r.answer) {
      if (failures.length) console.log(`[ai] ${p.name} answered after: ${failures.join('; ')}`)
      // only plain text goes into the kept history: an image can't be replayed back to most providers
      hist.push({ role: 'user', content: prompt || '(sent an image)' }, { role: 'assistant', content: r.answer })
      while (hist.length > MAX_TURNS * 2) hist.shift()
      histories.set(id, hist)
      return { answer: r.answer, provider: p.name }
    }
    console.log(`[ai] ${p.name} failed: ${r.error}`)
    failures.push(`${p.name}: ${r.error}`)
  }
  return { error: `All AI providers failed. ${failures.join(' | ')}` }
}

// ── image generation (no API key needed: Pollinations' free image endpoint) ──────────────
const IMG_BASE = (process.env.IMAGE_BASE_URL || 'https://image.pollinations.ai/prompt').replace(/\/+$/, '')

// Returns { filePath, cleanup() } (a temp JPEG) or { error }.
export async function generateImage(prompt, fetchFn = globalThis.fetch) {
  const p = String(prompt || '').trim()
  if (!p) return { error: 'Say what the image should show, e.g. ChatGPT generate image of a sunset over mountains.' }
  const url = `${IMG_BASE}/${encodeURIComponent(p)}?width=1024&height=1024&nologo=true&seed=${Date.now() % 100000}`
  let res
  try {
    res = await fetchFn(url, { signal: AbortSignal.timeout(Number(process.env.AI_TIMEOUT_MS) || 45_000) })
  } catch (e) {
    return { error: e?.name === 'TimeoutError' ? 'the image took too long to generate' : `could not reach the image service: ${e?.message || e}` }
  }
  if (!res.ok) return { error: `the image service returned HTTP ${res.status}` }
  let buf
  try {
    buf = Buffer.from(await res.arrayBuffer())
  } catch (e) {
    return { error: `could not read the image: ${e?.message || e}` }
  }
  if (buf.length < 500) return { error: 'the image service returned an empty result' }
  const file = path.join(os.tmpdir(), `nexus-img-${crypto.randomBytes(6).toString('hex')}.jpg`)
  fs.writeFileSync(file, buf)
  return { filePath: file, cleanup: () => { try { fs.unlinkSync(file) } catch {} } }
}
