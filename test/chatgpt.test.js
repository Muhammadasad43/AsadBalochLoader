import test from 'node:test'
import assert from 'node:assert/strict'
import { askChatGPT, resetChat } from '../src/chatgpt.js'

const ok = (text) => ({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content: text } }] }) })
const bad = (status) => ({ ok: false, status, json: async () => ({ error: { message: 'nope' } }) })

function setEnv(vars) {
  for (const k of ['POLLINATIONS_API_KEY', 'CEREBRAS_API_KEY', 'GROQ_API_KEY', 'OPENAI_API_KEY']) delete process.env[k]
  Object.assign(process.env, vars)
}

test('no keys -> setup message', async () => {
  setEnv({})
  const r = await askChatGPT('t1', 'hi', async () => ok('x'))
  assert.match(r.error, /POLLINATIONS_API_KEY/)
})

test('Pollinations answers first', async () => {
  setEnv({ POLLINATIONS_API_KEY: 'a', CEREBRAS_API_KEY: 'b', GROQ_API_KEY: 'c' })
  const urls = []
  const r = await askChatGPT('t2', 'hi', async (u) => (urls.push(u), ok('hello')))
  assert.equal(r.answer, 'hello')
  assert.equal(r.provider, 'Pollinations')
  assert.deepEqual(urls, ['https://gen.pollinations.ai/v1/chat/completions'])
})

test('falls back Pollinations -> Cerebras -> Groq', async () => {
  setEnv({ POLLINATIONS_API_KEY: 'a', CEREBRAS_API_KEY: 'b', GROQ_API_KEY: 'c' })
  const urls = []
  const r = await askChatGPT('t3', 'hi', async (u) => {
    urls.push(u)
    return u.includes('groq') ? ok('from groq') : bad(429)
  })
  assert.equal(r.answer, 'from groq')
  assert.equal(r.provider, 'Groq')
  assert.equal(urls.length, 3)
})

test('network error and empty answer also fall through', async () => {
  setEnv({ POLLINATIONS_API_KEY: 'a', CEREBRAS_API_KEY: 'b', GROQ_API_KEY: 'c' })
  let n = 0
  const r = await askChatGPT('t4', 'hi', async () => {
    n++
    if (n === 1) throw new Error('boom')
    if (n === 2) return ok('   ')
    return ok('third')
  })
  assert.equal(r.answer, 'third')
})

test('all fail -> one error, no keys leaked', async () => {
  setEnv({ POLLINATIONS_API_KEY: 'secret-a', GROQ_API_KEY: 'secret-c' })
  const r = await askChatGPT('t5', 'hi', async () => bad(401))
  assert.match(r.error, /All AI providers failed/)
  assert.ok(!r.error.includes('secret'))
})

test('keeps history per thread and reset clears it', async () => {
  setEnv({ GROQ_API_KEY: 'c' })
  let sent
  const f = async (u, o) => ((sent = JSON.parse(o.body).messages), ok('ans'))
  await askChatGPT('t6', 'one', f)
  await askChatGPT('t6', 'two', f)
  assert.equal(sent.length, 4) // system + user + assistant + user
  resetChat('t6')
  await askChatGPT('t6', 'three', f)
  assert.equal(sent.length, 2)
})
