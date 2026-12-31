import { EventEmitter } from 'node:events'
import type { BrowserWindow } from 'electron'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { showWhenReady } from '../src/main/show-when-ready'

function newWindow() {
  const window = Object.assign(new EventEmitter(), { webContents: new EventEmitter(), show: vi.fn(), isDestroyed: vi.fn(() => false) })
  showWhenReady(window as unknown as BrowserWindow)
  return window
}

beforeEach(() => void vi.useFakeTimers())
afterEach(() => void vi.useRealTimers())

it('shows a window at its first frame, once', () => {
  const window = newWindow()
  window.webContents.emit('did-finish-load')
  expect(window.show).not.toHaveBeenCalled()
  window.emit('ready-to-show')
  expect(window.show).toHaveBeenCalledTimes(1)
  // Hidden since, or another workspace's by now: it isn't brought back.
  vi.advanceTimersByTime(5000)
  expect(window.show).toHaveBeenCalledTimes(1)
})

it('shows one that never reports a frame a second after its page is in', () => {
  const window = newWindow()
  window.webContents.emit('did-finish-load')
  vi.advanceTimersByTime(1000)
  expect(window.show).toHaveBeenCalledTimes(1)
})

it('leaves one closed meanwhile alone', () => {
  const window = newWindow()
  window.webContents.emit('did-finish-load')
  window.isDestroyed.mockReturnValue(true)
  vi.advanceTimersByTime(1000)
  expect(window.show).not.toHaveBeenCalled()
})
