import { describe, it, expect } from 'vitest'
import { DateTime } from 'luxon'
import {
  editorReminders,
  initialForm,
  repeatRule,
  repeatUpdate,
  textFieldUpdate
} from '../src/renderer/src/editor/EventEditorDialog'
import { keepDraftPreview } from '../src/renderer/src/editor/draft-preview'
import type { Calendar, CalendarEvent, ExpandedOccurrence } from '../src/shared/event-model'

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

const event = (extra: Partial<CalendarEvent> = {}): CalendarEvent => ({
  id: 'evt_1',
  calendarId: 'work',
  uid: 'uid-1',
  title: 'Standup',
  dtStartUtc: '2026-03-02T02:00:00.000Z',
  dtEndUtc: '2026-03-02T02:30:00.000Z',
  tzid: 'Asia/Ho_Chi_Minh',
  allDay: false,
  dirty: false,
  isDeleted: false,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  ...extra
})

const occurrence = (extra: Partial<ExpandedOccurrence> = {}): ExpandedOccurrence => ({
  id: 'evt_2_2026-03-03T02:00:00.000Z',
  eventId: 'evt_2',
  calendarId: 'work',
  title: 'Review',
  startUtc: '2026-03-03T02:00:00.000Z',
  endUtc: '2026-03-03T03:00:00.000Z',
  tzid: 'Asia/Ho_Chi_Minh',
  allDay: false,
  isRecurring: true,
  isException: false,
  originalStartUtc: '2026-03-03T02:00:00.000Z',
  ...extra
})

describe('initialForm (the editor form for what it was opened on)', () => {
  const calendars = [calendar('work'), calendar('home', { isDefault: true })]

  it('reads a weekly series into the friendly repeat controls', () => {
    const form = initialForm(
      { event: event({ rrule: 'FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE;COUNT=6' }) },
      calendars,
      []
    )
    expect(form).toMatchObject({
      title: 'Standup',
      calendarId: 'work',
      startDateStr: '2026-03-02',
      startTimeStr: '09:00',
      endTimeStr: '09:30',
      recurrencePreset: 'weekly',
      recurrenceInterval: 2,
      recurrenceByDay: ['MO', 'WE'],
      recurrenceEnd: 'afterCount',
      recurrenceCount: 6
    })
  })

  // The form used to be filled by an effect that set only the fields its
  // branch knew about, so opening a series' occurrence after a weekly event
  // kept that event's rule and repeat controls.
  it('gives an occurrence none of the repeat settings of anything opened before', () => {
    const form = initialForm({ occurrence: occurrence() }, calendars, [])
    expect(form).toMatchObject({
      recurrencePreset: 'custom',
      customRrule: '',
      recurrenceInterval: 1,
      recurrenceByDay: [],
      recurrenceEnd: 'never',
      attendeesLoaded: false,
      reminders: null
    })
  })

  it('drops the calendar colour the grid painted onto an occurrence', () => {
    const own = initialForm({ occurrence: occurrence({ color: '#ff0000' }) }, calendars, [])
    const painted = initialForm({ occurrence: occurrence({ color: '#4a90e2' }) }, calendars, [])
    expect(own.color).toBe('#ff0000')
    expect(painted.color).toBe('')
  })

  it('opens an all-day event on its stored date, whatever the zone', () => {
    const form = initialForm(
      { event: event({ allDay: true, dtStartUtc: '2026-03-02T00:00:00.000Z', dtEndUtc: '2026-03-02T23:59:59.999Z' }) },
      calendars,
      []
    )
    expect(form.startDateStr).toBe('2026-03-02')
    expect(form.endDateStr).toBe('2026-03-02')
  })

  it('opens a lunar anniversary as all-day and lunar-yearly', () => {
    const form = initialForm(
      { event: event({ lunarRule: { day: 12, month: 8, leap: false }, rrule: undefined }) },
      calendars,
      []
    )
    expect(form.allDay).toBe(true)
    expect(form.recurrencePreset).toBe('lunar-yearly')
    expect(form.customRrule).toBe('')
  })

  it('puts a new event in the slot it was opened on, in the default calendar', () => {
    const start = DateTime.fromISO('2026-03-04T14:00:00')
    const form = initialForm({ initialStart: start, initialEnd: start.plus({ minutes: 45 }) }, calendars, [])
    expect(form).toMatchObject({
      calendarId: 'home',
      title: '',
      startDateStr: '2026-03-04',
      startTimeStr: '14:00',
      endTimeStr: '14:45',
      recurrencePreset: 'none',
      attendeesLoaded: true
    })
  })

  // Create, N and a day clicked in Month view hand over a start and no end.
  // The end was an hour later, whatever length new events were set to have.
  it('makes a new event with no end of its own the default length', () => {
    const start = DateTime.fromISO('2026-03-04T09:00:00')
    const times = (minutes?: number) => {
      const form = initialForm({ initialStart: start }, calendars, [], minutes)
      return [form.startTimeStr, form.endDateStr, form.endTimeStr]
    }
    expect(times()).toEqual(['09:00', '2026-03-04', '10:00'])
    expect(times(30)).toEqual(['09:00', '2026-03-04', '09:30'])
    expect(times(90)).toEqual(['09:00', '2026-03-04', '10:30'])
    expect(times(120)).toEqual(['09:00', '2026-03-04', '11:00'])
  })

  it('keeps the range a new event was opened on, whatever the default length', () => {
    const start = DateTime.fromISO('2026-03-04T14:00:00')
    const form = initialForm({ initialStart: start, initialEnd: start.plus({ minutes: 45 }) }, calendars, [], 120)
    expect(form).toMatchObject({ startTimeStr: '14:00', endTimeStr: '14:45' })
  })

  it('ends a late new event on the next day, after its start', () => {
    const start = DateTime.fromISO('2026-03-04T23:30:00')
    const form = initialForm({ initialStart: start }, calendars, [], 90)
    expect(form).toMatchObject({
      startDateStr: '2026-03-04',
      startTimeStr: '23:30',
      endDateStr: '2026-03-05',
      endTimeStr: '01:00'
    })
  })

  it('keeps a guest list handed over, and marks one not handed over as unread', () => {
    const withGuests = initialForm(
      { event: event({ attendees: [{ email: 'a@example.com', responseStatus: 'accepted' }] }) },
      calendars,
      []
    )
    expect(withGuests.attendeesLoaded).toBe(true)
    expect(withGuests.attendees).toHaveLength(1)
    expect(initialForm({ event: event() }, calendars, []).attendeesLoaded).toBe(false)
  })
})

describe('what a save sends for notes, a location and a meeting link', () => {
  it('sends a field the user emptied as empty, so the event loses it', () => {
    // Left out, an update keeps what the event had: the notes came back.
    expect(textFieldUpdate('', 'Bring the contract')).toBe('')
    expect(textFieldUpdate('   ', 'https://meet.example/abc')).toBe('')
  })

  it('leaves out a field that was empty and still is', () => {
    expect(textFieldUpdate('', '')).toBeUndefined()
    expect(textFieldUpdate('  ', '')).toBeUndefined()
  })

  it('sends the text, trimmed, when there is some', () => {
    expect(textFieldUpdate(' Room 2 ', '')).toBe('Room 2')
    expect(textFieldUpdate('Room 3', 'Room 2')).toBe('Room 3')
  })
})

// The defaults were a lasting link: a new event left as it was saved with no
// list (NULL), and rang with whatever the settings said at the time - while
// on the server it had no alarm, so the phone never rang it. A new event now
// starts with the defaults as its own list, and is saved with it.
describe('the reminders the editor shows, and a save sends', () => {
  const defaults = { timed: 15, allDay: 720 }
  const home = calendar('home')

  it('fills a new event in with the default for its kind', () => {
    expect(editorReminders(null, { isNew: true, allDay: false, calendar: home }, defaults)).toEqual([{ minutesBefore: 15 }])
    expect(editorReminders(null, { isNew: true, allDay: true, calendar: home }, defaults)).toEqual([{ minutesBefore: 720 }])
    expect(editorReminders(null, { isNew: true, allDay: false, calendar: home }, { timed: null, allDay: null })).toEqual([])
    // Picked by hand, removed included.
    expect(editorReminders([], { isNew: true, allDay: false, calendar: home }, defaults)).toEqual([])
    expect(editorReminders([{ minutesBefore: 60 }], { isNew: true, allDay: false, calendar: home }, defaults)).toEqual([
      { minutesBefore: 60 }
    ])
  })

  it('shows an event that has no reminders as having none, not the defaults', () => {
    expect(editorReminders(null, { isNew: false, allDay: false, calendar: home }, defaults)).toEqual([])
    expect(editorReminders(null, { isNew: false, allDay: true, calendar: home }, defaults)).toEqual([])
    expect(editorReminders([{ minutesBefore: 5 }], { isNew: false, allDay: false, calendar: home }, defaults)).toEqual([
      { minutesBefore: 5 }
    ])
  })

  it('shows an event following its Google calendar\'s default with that default', () => {
    const google = calendar('g', { defaultReminders: [{ minutesBefore: 30 }] })
    expect(editorReminders(null, { isNew: false, allDay: false, calendar: google }, defaults)).toEqual([{ minutesBefore: 30 }])
    expect(editorReminders(null, { isNew: true, allDay: false, calendar: google }, defaults)).toEqual([{ minutesBefore: 30 }])
  })
})

describe('what a save sends for the repeat rule', () => {
  it('removes the rule when "Does not repeat" is picked on an event that repeated', () => {
    // A whole series opened from search shows its preset; one occurrence opened
    // from the grid shows "custom". Either way undefined would keep the rule.
    expect(repeatUpdate(undefined, 'none', 'weekly')).toBe('')
    expect(repeatUpdate(undefined, 'none', 'custom')).toBe('')
    expect(repeatUpdate(undefined, 'none', 'lunar-yearly')).toBe('')
  })

  it('leaves the rule alone when nothing about it was said', () => {
    // A new or one-off event, and an occurrence saved with its series' rule untouched.
    expect(repeatUpdate(undefined, 'none', 'none')).toBeUndefined()
    expect(repeatUpdate(undefined, 'custom', 'custom')).toBeUndefined()
  })

  it('sends the rule the form built, and none for a lunar anniversary', () => {
    expect(repeatUpdate('FREQ=WEEKLY;BYDAY=MO', 'weekly', 'none')).toBe('FREQ=WEEKLY;BYDAY=MO')
    expect(repeatUpdate(undefined, 'lunar-yearly', 'none')).toBe('')
  })
})

/**
 * A series opened whole (from search, or a copy just made) has its rule read
 * into the repeat controls, and a save builds the rule again from them.
 * Rules the controls could not hold were lost on the way: an UNTIL that is a
 * bare date (what an all-day series from Google or Apple carries) showed no
 * end date and was dropped, so the series ran forever; "the second Tuesday"
 * (MONTHLY;BYDAY=2TU) read as plain monthly and was saved as the start's
 * date each month; and every UNTIL was rewritten to the end of its day.
 */
describe('a repeat rule read into the editor and saved back', () => {
  const calendars = [calendar('work')]
  const allDay = (rrule: string) =>
    event({ allDay: true, tzid: undefined, dtStartUtc: '2026-03-02T00:00:00.000Z', dtEndUtc: '2026-03-02T23:59:59.999Z', rrule })
  const timed = (rrule: string) => event({ rrule })
  const open = (evt: CalendarEvent) => initialForm({ event: evt }, calendars, [])
  /** The rule a save sends with the form as it opened, untouched. */
  const saved = (evt: CalendarEvent) => {
    const form = open(evt)
    return repeatRule(form, form, evt.allDay ? 'utc' : evt.tzid!)
  }
  /** A rule as a set of parts, which RFC 5545 does not order. */
  const partsOf = (rule: string | undefined) => new Set((rule ?? '').split(';'))

  it('reads a bare-date UNTIL as the end date', () => {
    expect(open(allDay('FREQ=WEEKLY;UNTIL=20260330;BYDAY=MO'))).toMatchObject({
      recurrencePreset: 'weekly',
      recurrenceByDay: ['MO'],
      recurrenceEnd: 'onDate',
      recurrenceUntil: '2026-03-30'
    })
  })

  it('reads an UNTIL with a clock time and no zone as the end date', () => {
    const form = open(event({ tzid: undefined, rrule: 'FREQ=DAILY;UNTIL=20260310T090000' }))
    expect(form).toMatchObject({ recurrencePreset: 'daily', recurrenceEnd: 'onDate', recurrenceUntil: '2026-03-10' })
  })

  it('reads a UTC UNTIL on its date in the event\'s zone', () => {
    // 20:00Z on the 9th is 03:00 on the 10th in Ho Chi Minh.
    expect(open(timed('FREQ=DAILY;UNTIL=20260309T200000Z')).recurrenceUntil).toBe('2026-03-10')
  })

  it('opens a rule on a weekday of the month or year as custom', () => {
    for (const rule of [
      'FREQ=MONTHLY;BYDAY=2TU',
      'FREQ=MONTHLY;BYDAY=-1FR;COUNT=12',
      'FREQ=MONTHLY;BYDAY=TU;BYSETPOS=2',
      'FREQ=YEARLY;BYDAY=1MO',
      // "Every weekday", as some clients write it: the daily control has no days.
      'FREQ=DAILY;BYDAY=MO,TU,WE,TH,FR'
    ]) {
      expect(open(timed(rule)), rule).toMatchObject({ recurrencePreset: 'custom', customRrule: rule })
    }
  })

  it('still opens a weekly rule on named days in the weekly controls', () => {
    expect(open(timed('FREQ=WEEKLY;BYDAY=TU,TH')).recurrencePreset).toBe('weekly')
    expect(open(timed('FREQ=MONTHLY;INTERVAL=3')).recurrencePreset).toBe('monthly')
  })

  it('saves back what it read, UNTIL as it was written', () => {
    for (const evt of [
      allDay('FREQ=WEEKLY;UNTIL=20260330;BYDAY=MO'),
      allDay('FREQ=DAILY;UNTIL=20260310'),
      // Google ends a series at its last start: 09:00 in Ho Chi Minh on the 10th.
      timed('FREQ=DAILY;UNTIL=20260310T020000Z'),
      timed('FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE;COUNT=6'),
      timed('FREQ=MONTHLY;BYDAY=2TU'),
      timed('FREQ=YEARLY;BYDAY=1MO;UNTIL=20300101T000000Z')
    ]) {
      expect(partsOf(saved(evt)), evt.rrule).toEqual(partsOf(evt.rrule))
    }
  })

  it('keeps the UNTIL while its date is left alone, whatever else changed', () => {
    const form = open(allDay('FREQ=WEEKLY;UNTIL=20260330;BYDAY=MO'))
    const rule = repeatRule({ ...form, recurrenceInterval: 2, recurrenceByDay: ['MO', 'TH'] }, form, 'utc')
    expect(rule).toBe('FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,TH;UNTIL=20260330')
  })

  it('writes the end date shown once the start has moved', () => {
    // 20260310T020000Z is the last 09:00; a 10:00 start that day would fall after it.
    const form = open(timed('FREQ=DAILY;UNTIL=20260310T020000Z'))
    expect(repeatRule({ ...form, startTimeStr: '10:00' }, form, 'Asia/Ho_Chi_Minh')).toBe(
      'FREQ=DAILY;UNTIL=20260310T165959Z'
    )
    const allDayForm = open(allDay('FREQ=WEEKLY;UNTIL=20260330;BYDAY=MO'))
    expect(repeatRule({ ...allDayForm, allDay: false, startTimeStr: '09:00' }, allDayForm, 'utc')).toBe(
      'FREQ=WEEKLY;BYDAY=MO;UNTIL=20260330T235959Z'
    )
  })

  it('ends a series on the new date picked, at the end of that day in its zone', () => {
    const allDayForm = open(allDay('FREQ=WEEKLY;UNTIL=20260330;BYDAY=MO'))
    expect(repeatRule({ ...allDayForm, recurrenceUntil: '2026-04-06' }, allDayForm, 'utc')).toBe(
      'FREQ=WEEKLY;BYDAY=MO;UNTIL=20260406T235959Z'
    )
    const timedForm = open(timed('FREQ=DAILY;UNTIL=20260310T020000Z'))
    expect(repeatRule({ ...timedForm, recurrenceUntil: '2026-03-12' }, timedForm, 'Asia/Ho_Chi_Minh')).toBe(
      'FREQ=DAILY;UNTIL=20260312T165959Z'
    )
  })

  it('ends a new series on the date picked', () => {
    const form = initialForm({ initialStart: DateTime.fromISO('2026-03-04T09:00:00') }, calendars, [])
    const rule = repeatRule(
      { ...form, recurrencePreset: 'weekly', recurrenceByDay: ['WE'], recurrenceEnd: 'onDate', recurrenceUntil: '2026-04-01' },
      form,
      'utc'
    )
    expect(rule).toBe('FREQ=WEEKLY;BYDAY=WE;UNTIL=20260401T235959Z')
  })
})

/**
 * Each keystroke in a new event's title handed App a new preview object, so
 * App and the Week, Day or Month view behind the editor re-rendered with
 * every event block, per character. The preview draws no title; an update
 * that draws the same slot keeps the object already drawn, and React skips it.
 */
describe('keepDraftPreview', () => {
  const slot = (endHour = 10, color = '#4A90E2') => ({
    start: DateTime.fromISO('2026-03-02T09:00:00', { zone: 'Asia/Ho_Chi_Minh' }),
    end: DateTime.fromISO(`2026-03-02T${endHour}:00:00`, { zone: 'Asia/Ho_Chi_Minh' }),
    allDay: false,
    color
  })

  it('keeps the drawn preview while the slot it shows is the same', () => {
    const drawn = slot()
    expect(keepDraftPreview(drawn, slot())).toBe(drawn)
  })

  it('takes a preview that moves or recolours the slot', () => {
    const drawn = slot()
    const longer = slot(11)
    expect(keepDraftPreview(drawn, longer)).toBe(longer)
    const recoloured = slot(10, '#EB5757')
    expect(keepDraftPreview(drawn, recoloured)).toBe(recoloured)
    const allDay = { ...slot(), allDay: true }
    expect(keepDraftPreview(drawn, allDay)).toBe(allDay)
  })

  it('takes the preview down, and puts the first one up', () => {
    const next = slot()
    expect(keepDraftPreview(slot(), null)).toBeNull()
    expect(keepDraftPreview(null, next)).toBe(next)
  })
})
