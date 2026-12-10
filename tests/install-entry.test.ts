import { describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

/** The launcher scripts/install-linux-app.sh writes, written by those lines of it for a made-up home. */
function entry(home: string, more: Record<string, string> = {}): string {
  const script = readFileSync(new URL('../scripts/install-linux-app.sh', import.meta.url), 'utf8')
  const lines = /\nOZONE_ENV=""[\s\S]*?<<EOF\n[\s\S]*?\nEOF\n/.exec(script)?.[0] ?? ''
  const env = {
    PATH: process.env.PATH ?? '', HOME: home, UNPACK_DIR: `${home}/.cache/xrncal`, TARGET_APPIMAGE: `${home}/Applications/xrncal.AppImage`,
    ICON_DIR: `${home}/.local/share/icons`, APP_ID: 'xrncal', APP_NAME: 'xrncal', ...more
  }
  return execFileSync('bash', ['--norc', '-euc', lines.replace('cat > "$DESKTOP_DIR/${APP_ID}.desktop"', 'cat')], { env, encoding: 'utf8' })
}
const line = (text: string, key: string): string | undefined => text.split('\n').find((l) => l.startsWith(`${key}=`))?.slice(key.length + 1)

describe.skipIf(process.platform === 'win32')('the launcher app:install writes', () => {
  it('takes calendar files and xrncal: links', () => {
    expect(line(entry('/home/alex'), 'MimeType')).toBe('text/calendar;x-scheme-handler/xrncal;')
  })

  // xdg-open splits Exec at its spaces and keeps any quotes as part of the
  // program's name, so a link given to it opened nothing.
  it('has quotes only in a home folder that needs them', () => {
    expect(line(entry('/home/alex'), 'Exec')).toBe(
      'env NO_CLEANUP=1 TMPDIR=/home/alex/.cache/xrncal /home/alex/Applications/xrncal.AppImage --appimage-extract-and-run %U'
    )
    expect(line(entry('/home/alex b', { XRNCAL_X11: '1' }), 'Exec')).toBe(
      'env NO_CLEANUP=1 XRNCAL_X11=1 "TMPDIR=/home/alex b/.cache/xrncal" "/home/alex b/Applications/xrncal.AppImage" --appimage-extract-and-run --ozone-platform=x11 %U'
    )
  })
})
