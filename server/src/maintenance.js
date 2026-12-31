// Backup and restore without the web server. The host scripts run this in a
// one-off container while Beacon is stopped, so both paths share one implementation.
//   node server/src/maintenance.js backup [--full]
//   node server/src/maintenance.js restore <file name in backups/>
import { fileURLToPath } from 'node:url'
import { createApp } from './index.js'

export async function maintenance([command, argument], overrides = {}) {
  if (!['backup', 'restore'].includes(command) || (command === 'restore' && !argument)) {
    throw new Error('Usage: maintenance.js backup [--full] | restore <file name>')
  }
  const app = await createApp({ ...overrides, paused: true })
  if (command === 'backup') {
    const { backup } = await app.system.createBackup({ includeContent: argument === '--full', label: 'command line' })
    await app.shutdown()
    return `Backup created: ${backup.name}`
  }
  // Unfinished jobs belong to the state that is about to be replaced.
  for (const job of app.jobs.list()) if (['queued', 'running'].includes(job.status)) await app.jobs.cancel(job.id)
  const result = await app.system.restoreBackup(argument)
  return `Restored ${result.name}. The previous state was saved as ${result.safetyBackup}.`
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    console.log(await maintenance(process.argv.slice(2)))
    process.exit(0)
  } catch (error) {
    console.error(error.message)
    process.exit(1)
  }
}
