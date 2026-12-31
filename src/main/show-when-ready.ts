import type { BrowserWindow } from 'electron'

/** How long after its page is in a window waits for its first frame. */
const FRAME_MS = 1000

/**
 * Shows a new window once its first frame is drawn, so it opens without a flash.
 *
 * Drawn without the graphics card, a window opened again after the first one was
 * closed reports no frame until it is shown, and so stayed invisible: a second
 * after its page is in, it is shown all the same.
 */
export function showWhenReady(window: BrowserWindow): void {
  let shown = false
  const show = (): void => {
    if (shown || window.isDestroyed()) return
    shown = true
    window.show()
  }
  window.once('ready-to-show', show)
  window.webContents.once('did-finish-load', () => setTimeout(show, FRAME_MS))
}
