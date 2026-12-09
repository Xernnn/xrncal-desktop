import { describe, it, expect } from 'vitest'
import React from 'react'
import { renderToString } from 'react-dom/server'
import { DateTime, Settings } from 'luxon'
import '../src/renderer/src/i18n'
import {
  MAX_EVENT_TEMPLATES,
  matchEventTemplates,
  parseEventTemplates,
  removeEventTemplate,
  saveEventTemplate,
  serializeEventTemplates,
  templateFromEvent,
  templateTimes,
  type EventTemplate
} from '../src/shared/event-templates'
import EventEditorDialog, { initialForm, withTemplate } from '../src/renderer/src/editor/EventEditorDialog'
import AppHeader from '../src/renderer/src/components/shell/AppHeader'
import type { Calendar } from '../src/shared/event-model'

const calendar = (id: string, extra: Partial<Calendar> = {}): Calendar => ({
  id,
  name: id,
  color: '#4A90E2',
  isVisible: true,
  isReadOnly: false,
  accountId: 'local',
  isDefault: false,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  ...extra
})
const calendars = [calendar('personal', { isDefault: true }), calendar('health'), calendar('holidays', { isReadOnly: true })]

const gym: EventTemplate = {
  title: '🏋️ Gym',
  allDay: false,
  minutes: 90,
  days: 1,
  startTime: '18:00',
  calendarId: 'health',
  color: '#0b8043',
  location: 'Sunrise Fitness',
  reminders: [{ minutesBefore: 30 }]
}
const meeting: EventTemplate = { title: 'Họp nhóm', allDay: false, minutes: 30, days: 1, startTime: '09:30' }
const trip: EventTemplate = { title: 'Trip', allDay: true, minutes: 60, days: 3 }

describe('event templates', () => {
  it('are stored as JSON and read back', () => {
    const stored = serializeEventTemplates([gym, trip])
    expect(parseEventTemplates(stored)).toEqual([gym, trip])
    expect(serializeEventTemplates([])).toBe('')
  })

  it('read a damaged setting as the templates they can', () => {
    expect(parseEventTemplates('')).toEqual([])
    expect(parseEventTemplates('not json')).toEqual([])
    expect(parseEventTemplates(JSON.stringify([{ title: '' }, { title: 'Run', minutes: -5, startTime: '25:00' }, 7]))).toEqual([
      { title: 'Run', allDay: false, minutes: 60, days: 1 }
    ])
  })

  it('save the newest first, in place of one of the same title', () => {
    let list = saveEventTemplate([], gym)
    list = saveEventTemplate(list, meeting)
    const longer = { ...gym, title: 'gym', minutes: 120 }
    list = saveEventTemplate(list, longer)
    expect(list.map((t) => t.title)).toEqual(['gym', 'Họp nhóm'])
    expect(removeEventTemplate(list, 0).map((t) => t.title)).toEqual(['Họp nhóm'])
    const many = Array.from({ length: MAX_EVENT_TEMPLATES + 3 }, (_, i) => ({ ...meeting, title: `T${i}` }))
    expect(many.reduce(saveEventTemplate, [] as EventTemplate[])).toHaveLength(MAX_EVENT_TEMPLATES)
  })

  it('are found by the start of the words of their title, whatever the accents or emoji', () => {
    const list = [meeting, gym, { ...trip, title: 'Gym bag' }]
    expect(matchEventTemplates(list, 'gy').map((t) => t.title)).toEqual(['🏋️ Gym', 'Gym bag'])
    expect(matchEventTemplates(list, 'hop nh').map((t) => t.title)).toEqual(['Họp nhóm'])
    expect(matchEventTemplates(list, 'nhom').map((t) => t.title)).toEqual(['Họp nhóm'])
    expect(matchEventTemplates(list, 'bag').map((t) => t.title)).toEqual(['Gym bag'])
    expect(matchEventTemplates(list, 'gym tomorrow')).toEqual([])
    expect(matchEventTemplates(list, '  ')).toEqual([])
    // Once picked the title is the template's: it is not offered again.
    expect(matchEventTemplates(list, '🏋️ Gym').map((t) => t.title)).toEqual(['Gym bag'])
  })

  it('are made from an event: its length, its time, and the rest', () => {
    const start = DateTime.fromISO('2026-12-09T18:00')
    expect(
      templateFromEvent({
        title: '🏋️ Gym',
        allDay: false,
        start,
        end: start.plus({ minutes: 90 }),
        calendarId: 'health',
        color: '#0b8043',
        location: ' Sunrise Fitness ',
        reminders: [{ minutesBefore: 30 }]
      })
    ).toEqual(gym)
    expect(
      templateFromEvent({
        title: 'Trip',
        allDay: true,
        start: DateTime.fromISO('2026-12-09'),
        end: DateTime.fromISO('2026-12-11'),
        calendarId: '',
        color: '',
        location: '',
        reminders: []
      })
    ).toEqual({ title: 'Trip', allDay: true, minutes: 60, days: 3, reminders: [] })
  })

  it('start at their own time, or at a slot\'s when started on one', () => {
    const day = DateTime.fromISO('2026-12-10T14:15')
    const own = templateTimes(gym, day, false)
    expect([own.start.toFormat('yyyy-MM-dd HH:mm'), own.end.toFormat('HH:mm')]).toEqual(['2026-12-10 18:00', '19:30'])
    const slot = templateTimes(gym, day, true)
    expect([slot.start.toFormat('HH:mm'), slot.end.toFormat('HH:mm')]).toEqual(['14:15', '15:45'])
    const allDay = templateTimes(trip, day, false)
    expect([allDay.allDay, allDay.start.toISODate(), allDay.end.toISODate()]).toEqual([true, '2026-12-10', '2026-12-12'])
  })
})

describe('a new event from a template', () => {
  const create = { initialStart: DateTime.fromISO('2026-12-10T09:00') }

  it('fills the editor from the Create menu: title, calendar, colour, place, reminders, time and length', () => {
    expect(initialForm({ ...create, template: gym }, calendars, [], 60)).toMatchObject({
      title: '🏋️ Gym',
      calendarId: 'health',
      color: '#0b8043',
      location: 'Sunrise Fitness',
      reminders: [{ minutesBefore: 30 }],
      allDay: false,
      startDateStr: '2026-12-10',
      startTimeStr: '18:00',
      endDateStr: '2026-12-10',
      endTimeStr: '19:30'
    })
  })

  it('keeps a slot\'s time, and the defaults for what the template left out', () => {
    const form = initialForm(
      { initialStart: DateTime.fromISO('2026-12-10T07:00'), initialEnd: DateTime.fromISO('2026-12-10T08:00'), template: meeting },
      calendars,
      [],
      60
    )
    expect(form).toMatchObject({ title: 'Họp nhóm', calendarId: 'personal', color: '', startTimeStr: '07:00', endTimeStr: '07:30', reminders: null })
  })

  it('falls back to the default calendar when the template\'s can no longer take events', () => {
    expect(initialForm({ ...create, template: { ...gym, calendarId: 'holidays' } }, calendars, []).calendarId).toBe('personal')
    expect(initialForm({ ...create, template: { ...gym, calendarId: 'removed' } }, calendars, []).calendarId).toBe('personal')
  })

  it('makes an all-day event of the template\'s days', () => {
    expect(initialForm({ ...create, template: trip }, calendars, [])).toMatchObject({
      allDay: true,
      startDateStr: '2026-12-10',
      endDateStr: '2026-12-12'
    })
  })
})

describe('templates across a daylight-saving change', () => {
  // Sydney's clocks go from 02:00 to 03:00 in the night of 3-4 October 2026.
  const sydney = 'Australia/Sydney'
  const sleep: EventTemplate = { title: 'Sleep', allDay: false, minutes: 480, days: 1, startTime: '22:00' }
  const inZone = <T>(zone: string, run: () => T): T => {
    const previous = Settings.defaultZone
    Settings.defaultZone = zone
    try {
      return run()
    } finally {
      Settings.defaultZone = previous
    }
  }

  it('add the length on the clock, as the phone does: 22:00 for 480 minutes ends at 06:00', () => {
    const times = templateTimes(sleep, DateTime.fromISO('2026-10-03T10:00', { zone: sydney }), false)
    expect([times.start.toFormat('yyyy-MM-dd HH:mm'), times.end.toFormat('yyyy-MM-dd HH:mm')]).toEqual([
      '2026-10-03 22:00',
      '2026-10-04 06:00'
    ])
    // Saved from that night, the template is 480 minutes, not the seven hours that passed.
    expect(
      templateFromEvent({
        title: 'Sleep',
        allDay: false,
        start: times.start,
        end: times.end,
        calendarId: '',
        color: '',
        location: '',
        reminders: []
      }).minutes
    ).toBe(480)
  })

  it('fill the editor with the same night on a laptop in Sydney', () => {
    const form = inZone(sydney, () =>
      initialForm({ initialStart: DateTime.fromISO('2026-10-03T09:00', { zone: sydney }), template: sleep }, calendars, [], 60)
    )
    expect(form).toMatchObject({ startDateStr: '2026-10-03', startTimeStr: '22:00', endDateStr: '2026-10-04', endTimeStr: '06:00' })
  })

  it('read the form in its own time zone, not the laptop\'s', () => {
    // 02:30 is skipped in Sydney that night: the event's zone makes it 03:30,
    // as the save will, where the laptop's (UTC) kept a time that never comes.
    const early: EventTemplate = { title: 'Early', allDay: false, minutes: 30, days: 1, startTime: '02:30' }
    const blank = inZone(sydney, () => initialForm({ initialStart: DateTime.fromISO('2026-10-04T09:00', { zone: sydney }) }, calendars, [], 60))
    const form = inZone('UTC', () => withTemplate({ ...blank, tzid: sydney }, early, calendars, false))
    expect(form).toMatchObject({ startDateStr: '2026-10-04', startTimeStr: '03:30', endTimeStr: '04:00' })
  })
})

describe('templates on screen', () => {
  const header = (templates: EventTemplate[]): string =>
    renderToString(
      React.createElement(AppHeader, {
        onOpenMenu: () => {},
        title: 'December 2026',
        currentView: 'week',
        onToggleSidebar: () => {},
        onPrev: () => {},
        onNext: () => {},
        onNewEvent: () => {},
        onChangeView: () => {},
        onSearch: () => {},
        onJumpToDate: () => {},
        templates,
        onNewFromTemplate: () => {}
      })
    )

  it('puts an arrow beside Create once a template is saved', () => {
    expect(header([gym])).toContain('aria-label="Templates"')
    expect(header([])).not.toContain('aria-label="Templates"')
  })

  it('has Save as template in the editor', () => {
    const html = renderToString(
      React.createElement(EventEditorDialog, {
        calendars,
        data: create(),
        onSave: () => {},
        onDelete: () => {},
        onClose: () => {},
        onSaveTemplate: () => {}
      })
    )
    expect(html).toContain('aria-label="Save as template"')
  })
})

function create() {
  return { initialStart: DateTime.fromISO('2026-12-10T09:00') }
}
