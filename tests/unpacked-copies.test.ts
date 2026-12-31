import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { removeOldCopies } from '../src/main/unpacked-copies'

/** An installed AppImage runs from a copy unpacked per build, about 300 MB each. */
describe.skipIf(process.platform === 'win32')('unpacked copies of earlier builds', () => {
  let home: string
  let folder: string
  let proc: string
  const name = (digit: string): string => `appimage_extracted_${digit.repeat(32)}`

  /** A copy last launched `daysAgo`. */
  const copy = (dir: string, daysAgo: number): string => {
    const path = join(folder, dir)
    mkdirSync(join(path, 'locales'), { recursive: true })
    writeFileSync(join(path, 'xrncal'), 'program')
    const at = Date.now() / 1000 - daysAgo * 86_400
    utimesSync(path, at, at)
    return path
  }
  /** A process with that program, working folder and mapped file. */
  const process = (pid: number, exe: string, cwd: string, mapped = ''): void => {
    mkdirSync(join(proc, String(pid)))
    symlinkSync(exe, join(proc, String(pid), 'exe'))
    symlinkSync(cwd, join(proc, String(pid), 'cwd'))
    writeFileSync(join(proc, String(pid), 'maps'), `7f00-7f01 r-xp 00000000 00:1b 1 ${mapped}\n`)
  }

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'xrncal-copies-'))
    folder = join(home, 'xrncal')
    proc = join(home, 'proc')
    mkdirSync(folder)
    mkdirSync(proc)
  })
  afterEach(() => rmSync(home, { recursive: true, force: true }))

  it('go once the build after them runs, but for those in use, newer ones and whatever else is there', async () => {
    const own = copy(name('a'), 1)
    const old = copy(name('b'), 5)
    const running = copy(name('c'), 5)
    const mapped = copy(name('d'), 5)
    const worksIn = copy(name('e'), 5)
    const newer = copy(name('f'), 0)
    const other = copy('scoped_dirAbc123', 5)
    process(100, join(own, 'xrncal'), '/home/alex')
    process(101, join(running, 'xrncal'), '/')
    process(102, '/usr/bin/cat', '/', join(mapped, 'libffmpeg.so'))
    process(103, '/usr/bin/bash', worksIn)

    expect(await removeOldCopies(join(own, 'xrncal'), folder, proc)).toEqual([old])
    expect(existsSync(old)).toBe(false)
    for (const kept of [own, running, mapped, worksIn, newer, other]) expect(existsSync(kept)).toBe(true)
  })

  it('stay when this one does not run from there', async () => {
    const old = copy(name('b'), 5)
    // From a mount, a build from source, and a copy somewhere else than in xrncal's own folder.
    for (const executable of ['/tmp/.mount_xrncalAbC/xrncal', '/home/alex/xrncal/node_modules/electron/dist/electron', `/tmp/${name('a')}/xrncal`]) {
      expect(await removeOldCopies(executable, folder, proc)).toEqual([])
    }
    expect(existsSync(old)).toBe(true)
  })
})
