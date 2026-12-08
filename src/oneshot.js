// ONE-TIME test: every connected account sends TakeGroupID, then TakeInboxID, into one group. Runs once ever.
import { kvGet, kvSet } from './storage.js'

const GROUP = '10088906177845795'
const TAG = 'oneshot:tgid2'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

export async function runOnce(manager) {
  const deadline = Date.now() + 5 * 60_000
  await sleep(20_000)
  while (Date.now() < deadline) {
    const bots = [...manager.bots.values()]
    let waiting = 0
    for (const bot of bots) {
      if (await kvGet(`${TAG}:${bot.id}`)) continue
      if (bot.state !== 'online') { waiting++; continue }
      await kvSet(`${TAG}:${bot.id}`, '1')
      try {
        await bot.send(GROUP, `${bot.prefix}TakeGroupID`)
        await sleep(20_000)
        await bot.send(GROUP, `${bot.prefix}TakeInboxID`)
        console.log(`[oneshot] account ${bot.id}: sent both commands`)
      } catch (e) {
        console.log(`[oneshot] account ${bot.id}: failed: ${e?.message || e}`)
      }
      await sleep(20_000)
    }
    if (bots.length && !waiting) break
    await sleep(5000)
  }
}
