import { describe, it, expect } from 'vitest'
import { DateTime } from 'luxon'
import { keepIfSame } from '../src/renderer/src/hooks/use-calendar-data'
import { samePageProps } from '../src/renderer/src/lib/same-page-props'

describe('a page drawn once', () => {
  it('keeps what it shows when a read finds the same', () => {
    const shown = [{ id: 'a', title: 'Planning' }]
    expect(keepIfSame(shown, [{ id: 'a', title: 'Planning' }])).toBe(shown)
    const changed = [{ id: 'a', title: 'Review' }]
    expect(keepIfSame(shown, changed)).toBe(changed)
  })

  it('is not drawn again for an equal date, and is for another one or anything else new', () => {
    const occurrences: unknown[] = []
    const props = { anchorDate: DateTime.fromISO('2026-11-16'), occurrences }
    expect(samePageProps(props, { anchorDate: DateTime.fromISO('2026-11-16'), occurrences })).toBe(true)
    expect(samePageProps(props, { anchorDate: DateTime.fromISO('2026-11-17'), occurrences })).toBe(false)
    expect(samePageProps(props, { ...props, occurrences: [] })).toBe(false)
  })
})
