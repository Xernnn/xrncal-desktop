import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { SyncResult } from '../src/shared/event-model'

const errorSpy = vi.fn()
const successSpy = vi.fn()
vi.mock('sonner', () => ({
  toast: {
    error: (...args: unknown[]) => errorSpy(...args),
    success: (...args: unknown[]) => successSpy(...args)
  },
  Toaster: () => null
}))
vi.mock('../src/renderer/src/i18n', () => ({
  default: { t: (key: string) => key }
}))

const { showSyncResult } = await import('../src/renderer/src/components/ui/toast')

const result = (extra: Partial<SyncResult>): SyncResult => ({
  success: true,
  pulledCount: 0,
  pushedCount: 0,
  errorCount: 0,
  ...extra
})

/**
 * What Sync now shows once its round is over, wherever it was pressed. The R
 * key showed every result as "Sync complete", a failure's message included;
 * an account's own Sync now showed nothing at all.
 */
describe('showSyncResult', () => {
  beforeEach(() => {
    errorSpy.mockClear()
    successSpy.mockClear()
  })

  it('shows a failed round as an error, with what failed', () => {
    showSyncResult(result({ success: false, errorCount: 1, message: 'Home: HTTP 503 Service Unavailable' }), true)

    expect(successSpy).not.toHaveBeenCalled()
    const [title, options] = errorSpy.mock.calls[0] as [string, { description?: string }]
    expect(title).toBe('toast.syncFailed')
    expect(options.description).toBe('Home: HTTP 503 Service Unavailable')
  })

  it('confirms a round that worked only where asked to', () => {
    showSyncResult(result({ message: 'Sync complete: pulled 2, pushed 0' }), true)
    expect(successSpy).toHaveBeenCalledTimes(1)
    expect(successSpy.mock.calls[0][0]).toBe('toast.syncDone')

    successSpy.mockClear()
    showSyncResult(result({ message: 'Sync complete: pulled 2, pushed 0' }))
    expect(successSpy).not.toHaveBeenCalled()
    expect(errorSpy).not.toHaveBeenCalled()
  })

  it('says something even when a failure carries no message', () => {
    showSyncResult(result({ success: false, errorCount: 1 }))

    const [title, options] = errorSpy.mock.calls[0] as [string, { description?: string }]
    expect(title).toBe('toast.syncFailed')
    expect(options.description).toBe('friendly.tryAgain')
  })
})
