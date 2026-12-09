import { describe, it, expect } from 'vitest'
import React from 'react'
import { renderToString } from 'react-dom/server'
import { DateTime } from 'luxon'
import '../src/renderer/src/i18n'
import {
  monthlyByDay,
  monthlyWeekdayChoices,
  presetForByDay,
  repeatPresetFor
} from '../src/shared/monthly-weekday'
import EventEditorDialog, { initialForm, repeatRule } from '../src/renderer/src/editor/EventEditorDialog'
import type { Calendar, CalendarEvent } from '../src/shared/event-model'

const day = (iso: string): DateTime => DateTime.fromISO(iso)

describe('monthly repeats on a weekday', () => {
  it('offers the fourth and the last Friday when the fourth is the last', () => {
    // 25 December 2026: the fourth Friday, and seven days from the 31st.
    expect(monthlyWeekdayChoices(day('2026-12-25'))).toEqual(['monthly-nth', 'monthly-last'])
    // 27 February 2026: the fourth Friday of a 28-day month is its last.
    expect(monthlyWeekdayChoices(day('2026-02-27'))).toEqual(['monthly-nth', 'monthly-last'])
  })

  it('offers only the nth before the last week, and only the last for a fifth', () => {
    expect(monthlyWeekdayChoices(day('2026-12-11'))).toEqual(['monthly-nth'])
    // 20 February 2026 is the third Friday; the 27th is still to come.
    expect(monthlyWeekdayChoices(day('2026-02-20'))).toEqual(['monthly-nth'])
    // 29 December 2026 is the fifth Tuesday, which most months lack.
    expect(monthlyWeekdayChoices(day('2026-12-29'))).toEqual(['monthly-last'])
  })

  it('writes the weekday and its place for the start', () => {
    expect(monthlyByDay('monthly-nth', day('2026-12-25'))).toBe('4FR')
    expect(monthlyByDay('monthly-last', day('2026-12-25'))).toBe('-1FR')
    expect(monthlyByDay('monthly-nth', day('2026-12-08'))).toBe('2TU')
  })

  it('keeps the kind where it can when the start moves', () => {
    // "The fourth" moved to a fifth Tuesday is "the last".
    expect(repeatPresetFor('monthly-nth', day('2026-12-29'))).toBe('monthly-last')
    expect(monthlyByDay('monthly-nth', day('2026-12-29'))).toBe('-1TU')
    // "The last" moved to the second week is the second.
    expect(repeatPresetFor('monthly-last', day('2026-12-11'))).toBe('monthly-nth')
    expect(repeatPresetFor('weekly', day('2026-12-11'))).toBe('weekly')
  })

  it('reads a rule the list offers for the start, and no other', () => {
    expect(presetForByDay('-1FR', day('2026-12-25'))).toBe('monthly-last')
    expect(presetForByDay('4FR', day('2026-12-25'))).toBe('monthly-nth')
    expect(presetForByDay('-1FR', day('2026-12-11'))).toBeNull()
    expect(presetForByDay('2TU', day('2026-12-25'))).toBeNull()
    expect(presetForByDay('5FR', day('2026-01-30'))).toBeNull()
    expect(presetForByDay('MO,FR', day('2026-12-25'))).toBeNull()
  })
})

const calendar: Calendar = {
  id: 'work',
  name: 'Work',
  color: '#4A90E2',
  isVisible: true,
  isReadOnly: false,
  accountId: 'local',
  isDefault: true,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z'
}

// Friday 25 December 2026, 09:00 in Ho Chi Minh.
const series = (rrule: string): CalendarEvent => ({
  id: 'evt_review',
  calendarId: 'work',
  uid: 'uid-review',
  title: 'Month review',
  dtStartUtc: '2026-12-25T02:00:00.000Z',
  dtEndUtc: '2026-12-25T03:00:00.000Z',
  tzid: 'Asia/Ho_Chi_Minh',
  allDay: false,
  rrule,
  dirty: false,
  isDeleted: false,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z'
})

describe('the editor and a weekday repeat', () => {
  const open = (rrule: string) => initialForm({ event: series(rrule) }, [calendar], [])

  it('opens "the last Friday" and "the fourth Friday" in the repeat list, not as custom', () => {
    expect(open('FREQ=MONTHLY;BYDAY=-1FR')).toMatchObject({ recurrencePreset: 'monthly-last', recurrenceByDay: [] })
    expect(open('FREQ=MONTHLY;BYDAY=4FR;COUNT=12')).toMatchObject({
      recurrencePreset: 'monthly-nth',
      recurrenceEnd: 'afterCount',
      recurrenceCount: 12
    })
    // A weekday the start is not on has no row in the list.
    expect(open('FREQ=MONTHLY;BYDAY=2TU').recurrencePreset).toBe('custom')
  })

  it('saves back the rule it read', () => {
    for (const rule of ['FREQ=MONTHLY;BYDAY=-1FR', 'FREQ=MONTHLY;INTERVAL=2;BYDAY=4FR;COUNT=12']) {
      const form = open(rule)
      expect(repeatRule(form, form, 'Asia/Ho_Chi_Minh')).toBe(rule)
    }
  })

  it('makes "the last Friday" for a new event, and keeps it last when its end changes', () => {
    const form = initialForm({ initialStart: DateTime.fromISO('2026-12-25T09:00') }, [calendar], [])
    const last = { ...form, recurrencePreset: 'monthly-last' }
    expect(repeatRule(last, form, 'utc')).toBe('FREQ=MONTHLY;BYDAY=-1FR')
    expect(repeatRule({ ...last, recurrenceEnd: 'afterCount', recurrenceCount: 6 }, form, 'utc')).toBe(
      'FREQ=MONTHLY;BYDAY=-1FR;COUNT=6'
    )
    expect(repeatRule({ ...form, recurrencePreset: 'monthly-nth' }, form, 'utc')).toBe('FREQ=MONTHLY;BYDAY=4FR')
  })

  it('shows the repeat by name: the last Friday', () => {
    const html = renderToString(
      React.createElement(EventEditorDialog, {
        calendars: [calendar],
        data: { event: series('FREQ=MONTHLY;BYDAY=-1FR') },
        onSave: () => {},
        onDelete: () => {},
        onClose: () => {}
      })
    )
    expect(html).toContain('Monthly on the last Friday')
  })
})
