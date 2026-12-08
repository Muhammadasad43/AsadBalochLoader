// LowfixBaloch Nexus — entry point.
import { initStorage, onStorageChange } from './storage.js'
import { AccountManager } from './accounts.js'
import { JobEngine } from './jobs.js'
import { createServer } from './server.js'
import { startKeepAlive } from './keepalive.js'
import { importCpFiles } from './cpfiles.js'
import { runOnce } from './oneshot.js'

const PORT = Number(process.env.PORT) || 3000

await initStorage()

// One engine for all accounts; every job remembers which account it belongs to.
const manager = new AccountManager()
const engine = new JobEngine({
  send: (thread, text, account) => manager.send(account, thread, text),
  listThreads: (account) => manager.listTargets(account),
})
manager.engine = engine

// tell every connected account (in its own Messenger inbox) when the database is lost or comes back
onStorageChange(({ mode, reason }) => {
  if (mode === 'memory') {
    manager.notifyAll(`⚠️ The database is not reachable (${reason}). The bot keeps running from memory: convos, schedules, saved messages and settings still work, but changes are only kept until the next restart. I keep retrying the database.`)
  } else if (mode === 'database') {
    manager.notifyAll('✅ The database is back. Everything saved while it was down has been written to it.')
  }
})

const server = createServer(manager)
server.listen(PORT, '0.0.0.0', () => console.log(`[server] LowfixBaloch Nexus listening on ${PORT}`))

// saved messages from the cp/ folder (cp/Math1.txt -> Math1)
await importCpFiles(manager.cps).catch((e) => console.log(`[cpfiles] import failed: ${e?.message || e}`))

await engine.load()
manager.start().catch((e) => console.log(`[accounts] start error: ${e?.message || e}`))
manager.startWatchdog()
runOnce(manager).catch((e) => console.log(`[oneshot] error: ${e?.message || e}`))
startKeepAlive()

for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => {
    console.log(`[server] ${sig}: shutting down`)
    engine.shutdown()
    manager.disconnectAll().finally(() => server.close(() => process.exit(0)))
    setTimeout(() => process.exit(0), 4000).unref()
  })
}
process.on('unhandledRejection', (e) => console.log(`[error] unhandled rejection: ${e?.message || e}`))
process.on('uncaughtException', (e) => console.log(`[error] uncaught exception: ${e?.message || e}`))
