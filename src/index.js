// LowfixBaloch Nexus — entry point.
import { initStorage } from './storage.js'
import { Bot } from './bot.js'
import { JobEngine } from './jobs.js'
import { createServer } from './server.js'
import { startKeepAlive } from './keepalive.js'

const PORT = Number(process.env.PORT) || 3000

await initStorage()

const bot = new Bot()
const engine = new JobEngine({ send: (thread, text) => bot.send(thread, text) })
bot.engine = engine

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
