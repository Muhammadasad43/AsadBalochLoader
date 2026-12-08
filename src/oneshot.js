// ONE-TIME test: every connected account sends "<its prefix>TakeGroupID" into one group, a single time ever.
// A saved marker per account (oneshot:tgid1:<id>) stops it from running again after a restart or redeploy.
import { kvGet, kvSet } from './storage.js'

const GROUP = '10088906177845795'
const TAG = 'oneshot:tgid1'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

export async function runOnce(manager) {
  const deadline = Date.now() + 5 * 60_000
  await sleep(20_000) // let the accounts log in first
  while (Date.now() < deadline) {
    const bots = [...manager.bots.values()]
    let waiting = 0
    for (const bot of bots) {
      if (await kvGet(`${TAG}:${bot.id}`)) continue
      if (bot.state !== 'online') { waiting++; continue }
      await kvSet(`${TAG}:${bot.id}`, '1') // marked first, so it can never repeat
      try {
        await bot.send(GROUP, `${bot.prefix}TakeGroupID`)
        console.log(`[oneshot] account ${bot.id}: sent TakeGroupID to the group`)
      } catch (e) {
        console.log(`[oneshot] account ${bot.id}: failed: ${e?.message || e}`)
      }
      await sleep(8000) // one account after another
    }
    if (bots.length && !waiting) break
    await sleep(5000)
  }
}
