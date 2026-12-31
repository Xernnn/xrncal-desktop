import { app } from 'electron'
import { readdir, readFile, readlink, realpath, rm, stat } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { linuxUnpackFolder } from './launch-at-login'
import { log } from './log'
import { describeError } from './sync/http'

/** The folder an AppImage unpacks itself into: named after its MD5, so one for each build. */
const COPY = /^appimage_extracted_[0-9a-f]{32}$/

/** Once the start is over: nobody waits for this. */
const AFTER_START_MS = 60_000

/** Whether a process runs from `folder`, works in it or has one of its files mapped. */
async function inUse(folder: string, proc: string): Promise<boolean> {
  const within = (path: string): boolean => path === folder || path.startsWith(`${folder}/`)
  for (const pid of (await readdir(proc)).filter((name) => /^\d+$/.test(name))) {
    // Another user's process, or one that has ended meanwhile: not readable, and not ours.
    const link = (name: string): Promise<string> => readlink(join(proc, pid, name)).catch(() => '')
    if (within(await link('exe')) || within(await link('cwd'))) return true
    if ((await readFile(join(proc, pid, 'maps'), 'utf8').catch(() => '')).includes(`${folder}/`)) return true
  }
  return false
}

/**
 * Remove the unpacked copies of earlier builds beside the one `executable`
 * runs from: last launched before it, and used by no process. Returns them.
 *
 * `npm run app:install` removes those nothing uses, but the build it replaces
 * is usually running then, and its 300 MB stayed until the install after that.
 */
export async function removeOldCopies(executable: string, folder: string, proc = '/proc'): Promise<string[]> {
  const own = dirname(executable)
  const parent = dirname(own)
  if (!COPY.test(basename(own)) || (await realpath(folder).catch(() => null)) !== parent) return []
  const launched = (await stat(own)).mtimeMs
  const removed: string[] = []
  for (const entry of await readdir(parent, { withFileTypes: true })) {
    const copy = join(parent, entry.name)
    if (copy === own || !entry.isDirectory() || !COPY.test(entry.name)) continue
    // A newer build's, installed while this one ran, may be about to start.
    if ((await stat(copy)).mtimeMs >= launched || (await inUse(copy, proc))) continue
    await rm(copy, { recursive: true, force: true })
    removed.push(copy)
  }
  return removed
}

/** For the installed app on Linux, a while after it starts. */
export function removeOldCopiesLater(): void {
  if (process.platform !== 'linux' || !app.isPackaged) return
  setTimeout(() => {
    removeOldCopies(process.execPath, linuxUnpackFolder())
      .then((removed) => removed.length > 0 && log('info', `Removed the unpacked copies of ${removed.length} earlier build(s)`))
      .catch((err) => log('warn', `Old unpacked copies not removed: ${describeError(err)}`))
  }, AFTER_START_MS)
}
