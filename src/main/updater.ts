import { app, Notification } from 'electron'
import { getDatabase } from './db/database'
import { SettingsRepo } from './db/repos/settings-repo'
import { mt } from './i18n-main'
import { log } from './log'
import { describeError } from './sync/http'

/** How often a running app looks for a new release. */
const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000

let started = false

function checksEnabled(): boolean {
  try {
    return new SettingsRepo(getDatabase()).getSetting('checkForUpdates')
  } catch {
    return false
  }
}

/**
 * Keep an installed build up to date from the project's GitHub releases.
 *
 * Only a packaged build can update itself, and on Linux only an AppImage - a
 * build run from source, or unpacked some other way, has nothing to replace.
 * A new release downloads in the background and installs when the app quits;
 * nothing restarts under the user. Asking GitHub is the one request the app
 * makes that is not to a calendar provider, so it follows the
 * `checkForUpdates` setting, read again before every check - off until it is
 * turned on.
 */
export async function startAutoUpdates(): Promise<void> {
  if (started || !app.isPackaged) return
  if (process.platform === 'linux' && !process.env.APPIMAGE) return
  started = true
  // Loaded here, not with the app: it was a tenth of the wait for the window.
  // By `default`: import() of a CommonJS module can't see names it defines as getters.
  const { autoUpdater } = (await import('electron-updater')).default

  autoUpdater.autoDownload = true
  autoUpdater.autoInstallOnAppQuit = true
  // Offline, rate-limited or no release yet: try again at the next interval.
  // Logged, because a download that fails its checksum lands here too - once
  // for as long as it fails the same way, not every six hours.
  let lastFailure: string | undefined
  autoUpdater.on('error', (err) => {
    const failure = describeError(err)
    if (failure !== lastFailure) log('warn', `Update check failed: ${failure}`)
    lastFailure = failure
  })
  autoUpdater.on('update-not-available', () => (lastFailure = undefined))
  autoUpdater.on('update-available', () => (lastFailure = undefined))
  autoUpdater.on('update-downloaded', (info) => log('info', `Update ${info.version} downloaded; installs on quit`))
  autoUpdater.on('update-downloaded', (info) => {
    if (!Notification.isSupported()) return
    new Notification({
      title: mt('update.readyTitle', { version: info.version }),
      body: mt('update.readyBody')
    }).show()
  })

  const check = (): void => {
    if (checksEnabled()) void autoUpdater.checkForUpdates().catch(() => {})
  }
  check()
  setInterval(check, CHECK_INTERVAL_MS)
}
