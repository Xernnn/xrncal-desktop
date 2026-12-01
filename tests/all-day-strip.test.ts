import { describe, it, expect } from 'vitest'
import React from 'react'
import { renderToString } from 'react-dom/server'
import { DateTime } from 'luxon'
import { ALL_DAY_ROWS_SHOWN, allDayStrip, allDayStripMaxHeight } from '../src/renderer/src/lib/all-day-strip'
import DayView from '../src/renderer/src/views/DayView'
import WeekView from '../src/renderer/src/views/WeekView'
import type { ExpandedOccurrence } from '../src/shared/event-model'

/**
 * Day and Week used to stop the all-day strip at about three rows (Day at a
 * fixed 100px, Week at three lanes) and scroll the rest behind a hidden
 * scrollbar, so a day with five holidays showed three and a sliver. The strip
 * now shows every row in full up to ten, sized in whole rows, and only past
 * ten scrolls.
 */

const metrics = { rowHeight: 28, rowGap: 4, extra: 12 }

describe('allDayStrip', () => {
  it('shows twelve rows as ten in full and scrolls to the other two', () => {
    const strip = allDayStrip(12, metrics)
    expect(strip.shownRows).toBe(10)
    expect(strip.scrolls).toBe(true)
    expect(strip.height).toBe(10 * 28 + 9 * 4 + 12)
    expect(strip.contentHeight).toBe(12 * 28 + 11 * 4 + 12)
  })

  it('takes three rows for three events, not the whole cap', () => {
    const strip = allDayStrip(3, metrics)
    expect(strip.shownRows).toBe(3)
    expect(strip.scrolls).toBe(false)
    expect(strip.height).toBe(3 * 28 + 2 * 4 + 12)
    expect(strip.height).toBe(strip.contentHeight)
  })

  it('fits exactly ten without scrolling', () => {
    const strip = allDayStrip(10, metrics)
    expect(strip.shownRows).toBe(10)
    expect(strip.scrolls).toBe(false)
    expect(strip.height).toBe(allDayStripMaxHeight(metrics))
  })

  it('is just its extra space with no events', () => {
    expect(allDayStrip(0, metrics)).toEqual({ shownRows: 0, scrolls: false, contentHeight: 12, height: 12 })
  })

  it('caps at ten rows', () => {
    expect(ALL_DAY_ROWS_SHOWN).toBe(10)
  })
})

// --- The views ---------------------------------------------------------------

const DAY = '2026-09-16'

/** `count` all-day events on the same day, so each needs a row of its own. */
function holidays(count: number): ExpandedOccurrence[] {
  return Array.from({ length: count }, (_, i) => {
    const id = `hol${String(i + 1).padStart(2, '0')}`
    return {
      id,
      eventId: id,
      calendarId: 'cal',
      title: `Holiday ${i + 1}`,
      startUtc: `${DAY}T00:00:00.000Z`,
      endUtc: `${DAY}T23:59:59.999Z`,
      tzid: 'UTC',
      allDay: true,
      isRecurring: false,
      isException: false,
      originalStartUtc: `${DAY}T00:00:00.000Z`
    }
  })
}

interface StripBox {
  /** The strip's cap, from its inline max-height (null if it has none). */
  maxHeight: number | null
  /** The height of what it holds, from the first element inside it. */
  contentHeight: number | null
}

/** Reads the all-day strip's cap and its content's height from rendered markup. */
function stripBox(html: string): StripBox {
  const open = html.match(/<div[^>]*class="[^"]*gc-allday-scroll[^"]*"[^>]*>/)
  if (!open) throw new Error('no all-day strip in the markup')
  const styleOf = (tag: string): string => tag.match(/style="([^"]*)"/)?.[1] ?? ''
  const px = (style: string, prop: string): number | null => {
    const m = style.match(new RegExp(`(?:^|;)${prop}:([\\d.]+)px`))
    return m ? Number(m[1]) : null
  }
  const after = html.slice((open.index ?? 0) + open[0].length)
  const inner = after.match(/^<div[^>]*>/)
  return {
    maxHeight: px(styleOf(open[0]), 'max-height'),
    contentHeight: inner ? px(styleOf(inner[0]), 'height') : null
  }
}

const renderWeek = (occurrences: ExpandedOccurrence[]): string =>
  renderToString(
    React.createElement(WeekView, { anchorDate: DateTime.fromISO(DAY), occurrences, showLunar: false })
  )

const renderDay = (occurrences: ExpandedOccurrence[]): string =>
  renderToString(
    React.createElement(DayView, { anchorDate: DateTime.fromISO(DAY), occurrences, showLunar: false })
  )

for (const [name, render] of [
  ['Week', renderWeek],
  ['Day', renderDay]
] as const) {
  describe(`${name} view's all-day strip`, () => {
    it('holds ten rows in full before it scrolls', () => {
      const html = render(holidays(10))
      const ten = stripBox(html)
      expect(ten.contentHeight).not.toBeNull()
      expect(ten.maxHeight, 'ten rows must fit under the cap').toBe(ten.contentHeight)
      // The cap counts the strip's own border (border-box), so a border on it
      // would leave the tenth row a pixel short and scroll it.
      const strip = html.match(/<div[^>]*class="([^"]*gc-allday-scroll[^"]*)"/)![1]
      expect(strip).not.toMatch(/(^|\s)border-(t|b|y)(\s|$)/)
    })

    it('draws all twelve of a busy day and scrolls past the tenth', () => {
      const html = render(holidays(12))
      for (let i = 1; i <= 12; i++) expect(html).toContain(`title="Holiday ${i}"`)
      const twelve = stripBox(html)
      const ten = stripBox(render(holidays(10)))
      const eleven = stripBox(render(holidays(11)))
      expect(twelve.maxHeight).toBe(ten.contentHeight)
      expect(twelve.contentHeight!).toBeGreaterThan(twelve.maxHeight!)
      // Sized in whole rows: one more event is one more row's height.
      expect(twelve.contentHeight! - eleven.contentHeight!).toBe(eleven.contentHeight! - ten.contentHeight!)
    })

    it('takes only three rows for three events', () => {
      const three = stripBox(render(holidays(3)))
      const two = stripBox(render(holidays(2)))
      const row = three.contentHeight! - two.contentHeight!
      expect(row).toBeGreaterThan(0)
      expect(three.contentHeight!).toBeLessThan(three.maxHeight!)
      // Seven rows short of the cap.
      expect(three.maxHeight! - three.contentHeight!).toBe(7 * row)
    })
  })
}
