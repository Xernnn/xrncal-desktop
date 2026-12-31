import { describe, it, expect } from 'vitest'
import React from 'react'
import { renderToString } from 'react-dom/server'
import { DateTime } from 'luxon'
import '../src/renderer/src/i18n'
import { asWeekSpan, stepWeekSpan, weekSpanDays, type WeekSpan } from '../src/shared/week-span'
import { getVisibleRange, stepAnchor, weekTitle } from '../src/shared/visible-range'
import WeekView from '../src/renderer/src/views/WeekView'
import { DisplayPreferencesProvider, displayPreferencesOf } from '../src/renderer/src/context/DisplayPreferencesContext'
import ViewSwitcher from '../src/renderer/src/components/shell/ViewSwitcher'
import { DEFAULT_APP_SETTINGS } from '../src/shared/settings-contract'
import type { ExpandedOccurrence } from '../src/shared/event-model'

// Wednesday 9 December 2026.
const WED = DateTime.fromISO('2026-12-09T15:30')
const days = (span: WeekSpan, firstDayOfWeek = 1, anchor = WED): string[] =>
  weekSpanDays(anchor, firstDayOfWeek, span).map((d) => d.toISODate()!)

describe('the days Week view draws', () => {
  it('draws the whole week from its first day', () => {
    expect(days('week')).toEqual([
      '2026-12-07', '2026-12-08', '2026-12-09', '2026-12-10', '2026-12-11', '2026-12-12', '2026-12-13'
    ])
    expect(days('week', 0)[0]).toBe('2026-12-06')
  })

  it('draws Monday to Friday of the week, whatever day the week starts on', () => {
    const monFri = ['2026-12-07', '2026-12-08', '2026-12-09', '2026-12-10', '2026-12-11']
    expect(days('workweek', 1)).toEqual(monFri)
    expect(days('workweek', 0)).toEqual(monFri)
    expect(days('workweek', 6)).toEqual(monFri)
    // A Sunday starts a Sunday-first week, so its Monday is the next day.
    expect(days('workweek', 0, DateTime.fromISO('2026-12-13'))[0]).toBe('2026-12-14')
    // In a Monday-first week the Sunday is the last day: that week's Monday.
    expect(days('workweek', 1, DateTime.fromISO('2026-12-13'))[0]).toBe('2026-12-07')
  })

  it('draws three or four days from the date shown, at midnight', () => {
    expect(days('days3')).toEqual(['2026-12-09', '2026-12-10', '2026-12-11'])
    expect(days('days4')).toEqual(['2026-12-09', '2026-12-10', '2026-12-11', '2026-12-12'])
    expect(weekSpanDays(WED, 1, 'days3')[0].hour).toBe(0)
  })

  it('pages a week, or as many days as it draws', () => {
    expect(stepWeekSpan(WED, 'week', 1).toISODate()).toBe('2026-12-16')
    expect(stepWeekSpan(WED, 'workweek', -1).toISODate()).toBe('2026-12-02')
    expect(stepWeekSpan(WED, 'days3', 1).toISODate()).toBe('2026-12-12')
    expect(stepAnchor(WED, 'week', -1, 'days4').toISODate()).toBe('2026-12-05')
    // Day view still pages a day.
    expect(stepAnchor(WED, 'day', 1, 'days4').toISODate()).toBe('2026-12-10')
  })

  it('reads a stored value it never offered as the whole week', () => {
    expect(asWeekSpan('days4')).toBe('days4')
    expect(asWeekSpan('days9')).toBe('week')
    expect(asWeekSpan(undefined)).toBe('week')
  })
})

describe('the range Week view reads', () => {
  const span = (range: { startUtc: string; endUtc: string }): string[] => [
    DateTime.fromISO(range.startUtc).toLocal().toISODate()!,
    DateTime.fromISO(range.endUtc).toLocal().toISODate()!
  ]

  it('reads only the days drawn', () => {
    expect(span(getVisibleRange(WED, 'week', 'en', 1, 'workweek'))).toEqual(['2026-12-07', '2026-12-11'])
    expect(span(getVisibleRange(WED, 'week', 'en', 1, 'days3'))).toEqual(['2026-12-09', '2026-12-11'])
    expect(span(getVisibleRange(WED, 'week', 'en', 1))).toEqual(['2026-12-07', '2026-12-13'])
  })

  it('numbers a week but not three days from any date', () => {
    expect(getVisibleRange(WED, 'week', 'en', 1, 'workweek').label).toBe('Week 50 (Dec 7 – Dec 11, 2026)')
    expect(getVisibleRange(WED, 'week', 'en', 1, 'days4').label).toBe('Dec 9 – Dec 12, 2026')
  })

  it('names the months of the days drawn, not of the whole week', () => {
    // Monday 28 December: three days stay in December, the week goes into January.
    const mon = DateTime.fromISO('2026-12-28')
    expect(weekTitle(mon, 'en', mon.plus({ days: 2 }))).toBe('December 2026')
    expect(weekTitle(mon, 'en')).toBe('Dec 2026 – Jan 2027')
  })
})

const occurrence = (id: string, start: string, end: string): ExpandedOccurrence => ({
  id,
  eventId: id,
  calendarId: 'c1',
  title: id,
  startUtc: DateTime.fromISO(start).toUTC().toISO()!,
  endUtc: DateTime.fromISO(end).toUTC().toISO()!,
  originalStartUtc: DateTime.fromISO(start).toUTC().toISO()!,
  tzid: 'Asia/Ho_Chi_Minh',
  allDay: false,
  isRecurring: false,
  isException: false,
  color: '#3366cc'
})

describe('Week view with fewer days', () => {
  const render = (weekSpan: WeekSpan): string =>
    renderToString(
      React.createElement(WeekView, {
        anchorDate: WED,
        weekSpan,
        showLunar: false,
        occurrences: [
          occurrence('Standup', '2026-12-09T09:00', '2026-12-09T09:15'),
          occurrence('Brunch', '2026-12-13T10:00', '2026-12-13T11:00')
        ]
      })
    )
  const dayColumns = (html: string): string[] =>
    [...html.matchAll(/data-day="(\d{4}-\d{2}-\d{2})" data-hour-height/g)].map((m) => m[1])

  it('draws a column per day shown, and only their events', () => {
    const work = render('workweek')
    expect(dayColumns(work)).toEqual(['2026-12-07', '2026-12-08', '2026-12-09', '2026-12-10', '2026-12-11'])
    expect(work).toContain('grid-cols-[76px_repeat(5,minmax(0,1fr))]')
    expect(work).toContain('Standup')
    expect(work).not.toContain('Brunch')

    const three = render('days3')
    expect(dayColumns(three)).toEqual(['2026-12-09', '2026-12-10', '2026-12-11'])
    expect(three).toContain('grid-cols-[76px_repeat(3,minmax(0,1fr))]')
  })

  it('still draws seven columns for the whole week', () => {
    const week = render('week')
    expect(dayColumns(week)).toHaveLength(7)
    expect(week).toContain('Brunch')
  })
})

// Week 1 of 2027 is Monday 4 to Sunday 10 January. A week that starts on a
// Sunday or a Saturday was numbered by that day, the last of the week before.
describe('the week number over New Year', () => {
  const NEW_YEAR = DateTime.fromISO('2027-01-06')
  const drawn = (weekSpan: WeekSpan, firstDayOfWeek: number, anchorDate: DateTime = NEW_YEAR): string | undefined => {
    const value = { ...displayPreferencesOf(DEFAULT_APP_SETTINGS), firstDayOfWeek }
    const view = React.createElement(WeekView, { anchorDate, weekSpan, showLunar: false, showWeekNumbers: true, occurrences: [] })
    return /title="ISO Week (\d+)/.exec(renderToString(React.createElement(DisplayPreferencesProvider, { value }, view)))?.[1]
  }

  it('is the same whatever day the week starts on', () => {
    for (const firstDay of [1, 0, 6]) {
      expect(drawn('week', firstDay), `from ${firstDay}`).toBe('1')
      expect(drawn('workweek', firstDay), `work week from ${firstDay}`).toBe('1')
      const start = weekSpanDays(NEW_YEAR, firstDay, 'week')[0]
      expect(drawn('week', firstDay, start), `opened on ${firstDay}`).toBe('1')
      expect(getVisibleRange(start, 'week', 'en', firstDay).label).toMatch(/^Week 1 /)
    }
    // The week of the 31st is still the old year's 53rd.
    expect(drawn('week', 0, DateTime.fromISO('2026-12-31'))).toBe('53')
  })

  it('is that of the first day when a few days are drawn', () => {
    expect(drawn('days3', 1, DateTime.fromISO('2027-01-03'))).toBe('53')
  })
})

describe('the view menu', () => {
  it('names the days Week view draws on its button', () => {
    const button = (weekSpan: WeekSpan, view: 'week' | 'month' = 'week'): string =>
      renderToString(React.createElement(ViewSwitcher, { currentView: view, weekSpan, onChange: () => {} }))
    expect(button('workweek')).toContain('Work week')
    expect(button('days3')).toContain('3 days')
    expect(button('week')).toContain('Week')
    expect(button('days4', 'month')).toContain('Month')
  })
})
