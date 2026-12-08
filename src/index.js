// LowfixBaloch Nexus — entry point.
import { initStorage, onStorageChange } from './storage.js'
import { Bot } from './bot.js'
import { JobEngine } from './jobs.js'
import { createServer } from './server.js'
import { startKeepAlive } from './keepalive.js'

const PORT = Number(process.env.PORT) || 3000

await initStorage()

const bot = new Bot()
const engine = new JobEngine({ send: (thread, text) => bot.send(thread, text), listThreads: () => bot.listTargets() })
bot.engine = engine

// tell the owner (in their own Messenger inbox) when the database is lost or comes back
onStorageChange(({ mode, reason }) => {
  if (mode === 'memory') {
    bot.notifyOwner(`⚠️ The database is not reachable (${reason}). The bot keeps running from memory: convos, schedules, saved messages and settings still work, but changes are only kept until the next restart. I keep retrying the database.`)
  } else if (mode === 'database') {
    bot.notifyOwner('✅ The database is back. Everything saved while it was down has been written to it.')
  }
})

const server = createServer(bot)
server.listen(PORT, '0.0.0.0', () => console.log(`[server] LowfixBaloch Nexus listening on ${PORT}`))

await engine.load()
bot.start().catch((e) => console.log(`[bot] start error: ${e?.message || e}`))
bot.startWatchdog()
startKeepAlive()

for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => {
    console.log(`[server] ${sig}: shutting down`)
    engine.shutdown()
    bot.disconnect().finally(() => server.close(() => process.exit(0)))
    setTimeout(() => process.exit(0), 4000).unref()
  })
}
process.on('unhandledRejection', (e) => console.log(`[error] unhandled rejection: ${e?.message || e}`))
process.on('uncaughtException', (e) => console.log(`[error] uncaught exception: ${e?.message || e}`))
