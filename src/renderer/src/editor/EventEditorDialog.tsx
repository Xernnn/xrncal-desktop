import React, { useState, useEffect, useEffectEvent, useMemo, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { DateTime, IANAZone } from 'luxon'
import { Trash2, X, Share2, Link as LinkIcon, Users, Check, Sparkles, BookmarkPlus } from 'lucide-react'
import type {
  Calendar,
  CalendarAccount,
  CalendarEvent,
  ExpandedOccurrence,
  Attendee,
  CreateEventInput,
  UpdateEventInput,
  LunarRecurrenceSpec,
  RsvpResponse
} from '@shared/event-model'
import { calendarMoveBlock, invitationSelf } from '@shared/event-model'
import type { TitleSuggestion } from '@shared/title-suggestions'
import { endDateForTimes, formatClockTime, formatClockTimeStr } from '@shared/time-format'
import { convertSolarToLunar, nextLunarOccurrences } from '@shared/lunar-vietnam'
import { DEFAULT_EVENT_COLOR } from '@shared/mini-calendar-grid'
import { EVENT_COLORS } from '@shared/event-colors'
import {
  effectiveReminders,
  newEventReminders,
  remindersEqual,
  LUNAR_ANNIVERSARY_REMINDER,
  type EventReminder,
  type ReminderDefaults
} from '@shared/reminders'
import {
  DatePicker,
  TimePicker,
  CustomSelect,
  TextInput,
  NumberInput,
  ToggleSwitch,
  FormRow,
  TextArea,
  toast,
  showFriendlyError
} from '../components/ui'
import { TitleSuggestInput } from './TitleSuggestInput'
import { LocationSuggestInput } from './LocationSuggestInput'
import { EmojiPicker } from './EmojiPicker'
import AlarmField from './AlarmField'
import { ReminderListField } from './ReminderListField'
import { useDisplayPreferences } from '../context/DisplayPreferencesContext'
import { zoneForEditing, zonePickerOptions } from '../lib/time-zones'
import { zoneAt, type ZonePeriod } from '@shared/zone-history'
import { defaultCalendarFor } from '../lib/new-event'
import { newEventEnd } from '@shared/event-length'
import { editorCommandForKey, isTextField } from '@shared/keyboard-commands'
import { leadingEmoji, titleFromSuggestion, withLeadingEmoji, withoutLeadingEmoji } from '@shared/title-emoji'
import { useToday } from '../hooks/use-now'
import { useDialogFocus } from '../hooks/use-dialog-focus'
import { parseEntry, applyEntry, ENTRY_WEEKDAYS, type EntrySlot, type ParsedEntry } from '@shared/natural-entry'
import {
  isMonthlyWeekdayPreset,
  monthlyByDay,
  monthlyWeekdayChoices,
  presetForByDay,
  repeatPresetFor,
  weekdayInMonth
} from '@shared/monthly-weekday'
import type { EventAlarm } from '@shared/event-alarm'
import { matchEventTemplates, templateFromEvent, templateTimes, type EventTemplate } from '@shared/event-templates'

export interface EventEditorInitialData {
  occurrence?: ExpandedOccurrence
  event?: CalendarEvent
  initialStart?: DateTime
  initialEnd?: DateTime
  initialCalendarId?: string
  /** Slot was picked from the all-day row — default the new event to all-day. */
  initialAllDay?: boolean
  /** Viewport X of the slot or event it was opened from — the panel opens on the opposite side (the right without one). */
  initialClientX?: number
  /** A new event started from a template (the Create menu): its title,
   *  calendar, colour, place, reminders and length, on initialStart's day. */
  template?: EventTemplate
}

/** Live snapshot of a not-yet-saved new event, so the calendar behind the dialog can
 *  paint a preview at the exact slot/color the form currently holds. No title:
 *  the preview draws none, and carrying it re-rendered the whole calendar behind
 *  the editor on every keystroke typed into it. */
export interface EventEditorDraftPreview {
  start: DateTime
  end: DateTime
  allDay: boolean
  color: string
}

/**
 * The preview to draw next: the one already drawn while what it shows is the
 * same, so a form change that moves nothing on the grid (a title, notes, a
 * guest) leaves the calendar behind the editor alone - React skips a state
 * update to the same object.
 */
export function keepDraftPreview(
  drawn: EventEditorDraftPreview | null,
  next: EventEditorDraftPreview | null
): EventEditorDraftPreview | null {
  if (!drawn || !next) return next ?? null
  const same =
    drawn.allDay === next.allDay &&
    drawn.color === next.color &&
    drawn.start.toMillis() === next.start.toMillis() &&
    drawn.end.toMillis() === next.end.toMillis()
  return same ? drawn : next
}

/** Mounted only while open, and anew for each opening (App keys it), so the
 *  form always starts from what it was opened on. */
interface EventEditorDialogProps {
  calendars: Calendar[]
  /** Which provider each calendar's account is: where an event may move depends on it. */
  accounts?: CalendarAccount[]
  data: EventEditorInitialData | null
  onSave: (payload: {
    isNew: boolean
    eventId?: string
    occurrenceStartUtc?: string
    isRecurringOccurrence?: boolean
    input: CreateEventInput | UpdateEventInput
  }) => void
  onDelete: (eventId: string, occurrenceStartUtc?: string, isRecurring?: boolean) => void
  onDataChanged?: () => void
  onClose: () => void
  /** Fired whenever the draft's slot/color changes while creating a NEW event (null
   *  once it's no longer relevant - editing, closed, or the fields don't parse yet). */
  onDraftChange?: (draft: EventEditorDraftPreview | null) => void
  /** An emoji was picked for the title: counted towards the picker's
   *  "frequently used" row, whether or not the event is then saved. */
  onEmojiPicked?: (emoji: string) => void
  /** The saved templates, offered as a new event's title is typed. */
  templates?: EventTemplate[]
  /** "Save as template": the form as it stands, kept as a template. */
  onSaveTemplate?: (template: EventTemplate) => void
}

const LUNAR_MONTHS = [
  '', 'Giêng', 'Hai', 'Ba', 'Tư', 'Năm', 'Sáu',
  'Bảy', 'Tám', 'Chín', 'Mười', 'Mười một', 'Chạp'
]

const WEEKDAY_CODES = ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'] as const
const RRULE_KNOWN_KEYS = new Set(['FREQ', 'INTERVAL', 'BYDAY', 'COUNT', 'UNTIL'])

function parseRruleParts(rrule: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const part of rrule.split(';')) {
    const [key, val] = part.split('=')
    if (key && val !== undefined) out[key] = val
  }
  return out
}

/**
 * The day an UNTIL ends a series on, as the editor shows it (yyyy-MM-dd), or
 * '' for one RFC 5545 does not allow. A UTC time falls on its date in the zone
 * the event is shown in; a bare date - what an all-day series from Google or
 * Apple ends with - and a clock time with no zone are on their own date.
 * Only the UTC form was read: a bare date showed no end date, and a save
 * then dropped it, so the series ran forever.
 */
function untilDate(until: string, shownIn: string): string {
  const match = /^(\d{8})(?:T(\d{6})(Z)?)?$/i.exec(until)
  if (!match) return ''
  const [, date, time, utc] = match
  const day =
    time && utc
      ? DateTime.fromFormat(`${date}${time}`, 'yyyyMMddHHmmss', { zone: 'utc' }).setZone(shownIn)
      : DateTime.fromFormat(date, 'yyyyMMdd', { zone: 'utc' })
  return day.isValid ? day.toFormat('yyyy-MM-dd') : ''
}

/**
 * True when the rule says nothing the friendly controls cannot show, so a save
 * that builds it again from them gives the same rule. Days (BYDAY) are the
 * weekly controls', or a monthly weekday the list offers for this `start`
 * ("the second Tuesday", "the last Friday"); any other monthly BYDAY - two
 * days, a fifth, a weekday the start is not on - has no control, and read as
 * plain monthly it was saved as the start's date each month. An UNTIL that
 * cannot be read would be dropped.
 */
function isSimpleRrule(rrule: string, parts: Record<string, string>, start: DateTime): boolean {
  if (!rrule.split(';').every((part) => RRULE_KNOWN_KEYS.has(part.split('=')[0]))) return false
  if (parts.BYDAY !== undefined) {
    const days = parts.BYDAY.split(',')
    const weekly = parts.FREQ === 'WEEKLY' && days.every((d) => (WEEKDAY_CODES as readonly string[]).includes(d))
    const monthly = parts.FREQ === 'MONTHLY' && presetForByDay(parts.BYDAY, start) !== null
    if (!weekly && !monthly) return false
  }
  return parts.UNTIL === undefined || untilDate(parts.UNTIL, 'utc') !== ''
}

function toggleWeekday(days: string[], code: string): string[] {
  return days.includes(code) ? days.filter((d) => d !== code) : [...days, code]
}

/** The zone an event's times are typed in: its own, or this machine's for one luxon does not know. */
function editZone(tzid: string | undefined): string {
  return tzid && IANAZone.isValidZone(tzid) ? tzid : 'local'
}

/** What the form holds when it opens. */
export interface EditorForm {
  calendarId: string
  title: string
  notes: string
  location: string
  meetingUrl: string
  color: string
  allDay: boolean
  tzid: string
  startDateStr: string
  startTimeStr: string
  endDateStr: string
  endTimeStr: string
  recurrencePreset: string
  customRrule: string
  recurrenceInterval: number
  recurrenceByDay: string[]
  recurrenceEnd: 'never' | 'onDate' | 'afterCount'
  recurrenceUntil: string
  /** The UNTIL of the rule opened, as written ('' for none): what a save
   *  writes while the end date shown (recurrenceUntil) is left alone. */
  storedUntil: string
  recurrenceCount: number
  lunarLeap: boolean
  attendees: Attendee[]
  /** False until the guest list is known; see `attendeesLoaded` below. */
  attendeesLoaded: boolean
  /** null: none picked in the editor yet (see editorReminders). */
  reminders: EventReminder[] | null
}

const NO_RECURRENCE = {
  recurrencePreset: 'none',
  customRrule: '',
  recurrenceInterval: 1,
  recurrenceByDay: [] as string[],
  recurrenceEnd: 'never' as const,
  recurrenceUntil: '',
  storedUntil: '',
  recurrenceCount: 10,
  lunarLeap: false
}

const dateAndTime = (start: DateTime, end: DateTime) => ({
  startDateStr: start.toFormat('yyyy-MM-dd'),
  startTimeStr: start.toFormat('HH:mm'),
  endDateStr: end.toFormat('yyyy-MM-dd'),
  endTimeStr: end.toFormat('HH:mm')
})

/**
 * The form for what the editor was opened on: an occurrence from the grid, a
 * whole event (search, a copy just made), or a new event in a slot. A new
 * event handed a start but no end (Create, N, a day clicked in Month view) is
 * `defaultEventMinutes` long, the length chosen in Settings.
 *
 * Worked out once per opening - App remounts the editor each time it opens. It
 * used to be an effect that also re-ran whenever the calendar list or Where
 * you were changed, and the list is replaced on every reload: a sync landing
 * mid-edit wiped what had been typed. Fields the branch below does not set
 * also kept what the last event opened had put there, so an occurrence of one
 * series could be saved with another series' repeat rule.
 */
export function initialForm(
  data: EventEditorInitialData | null,
  calendars: Calendar[],
  zoneHistory: ZonePeriod[],
  defaultEventMinutes?: number
): EditorForm {
  const userTz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'

  if (data?.occurrence) {
    const occ = data.occurrence
    // The grid hands over occurrences coloured with their calendar's colour
    // when they have none of their own; keeping that would save it onto the
    // event, which then no longer followed its calendar.
    const calendarColor = calendars.find((c) => c.id === occ.calendarId)?.color
    // An event that names no zone of its own opens in the one the user was
    // in on its date (Settings -> Where you were), else this computer's.
    const occZone = zoneForEditing(occ.tzid, occ.isRecurring, zoneAt(zoneHistory, occ.startUtc) ?? userTz)
    // Timed: the clock in the event's own zone. All-day: the stored UTC
    // date - read in this machine's zone it was the day before west of UTC,
    // and saving it moved the event back a day.
    const shownIn = occ.allDay || occ.isLunar ? 'utc' : occZone
    const startLocal = DateTime.fromISO(occ.startUtc, { zone: 'utc' }).setZone(shownIn)
    const endLocal = DateTime.fromISO(occ.endUtc, { zone: 'utc' }).setZone(shownIn)
    return {
      calendarId: occ.calendarId,
      title: occ.title,
      notes: occ.notes || '',
      location: occ.location || '',
      meetingUrl: occ.meetingUrl || '',
      color: occ.color && occ.color.toLowerCase() !== calendarColor?.toLowerCase() ? occ.color : '',
      allDay: occ.isLunar ? true : occ.allDay,
      tzid: occ.allDay || occ.isLunar ? occ.tzid || userTz : occZone,
      ...dateAndTime(startLocal, endLocal),
      ...NO_RECURRENCE,
      // A series occurrence opens as "custom" with no rule typed, so a save
      // leaves the series' own rule alone.
      recurrencePreset: occ.isLunar ? 'lunar-yearly' : occ.isRecurring ? 'custom' : 'none',
      lunarLeap: occ.isLunar ? convertSolarToLunar(startLocal.day, startLocal.month, startLocal.year).leap : false,
      // An occurrence carries no guest list; it is read after opening.
      attendees: [],
      attendeesLoaded: false,
      reminders: null
    }
  }

  if (data?.event) {
    const evt = data.event
    const evtZone = zoneForEditing(evt.tzid, Boolean(evt.rrule), zoneAt(zoneHistory, evt.dtStartUtc) ?? userTz)
    const shownIn = evt.allDay || evt.lunarRule ? 'utc' : evtZone
    const startLocal = DateTime.fromISO(evt.dtStartUtc, { zone: 'utc' }).setZone(shownIn)
    const endLocal = DateTime.fromISO(evt.dtEndUtc, { zone: 'utc' }).setZone(shownIn)
    const base = {
      calendarId: evt.calendarId,
      title: evt.title,
      notes: evt.notes || '',
      location: evt.location || '',
      meetingUrl: evt.meetingUrl || '',
      color: evt.color || '',
      allDay: evt.lunarRule ? true : evt.allDay,
      tzid: evt.allDay || evt.lunarRule ? evt.tzid || userTz : evtZone,
      ...dateAndTime(startLocal, endLocal),
      // An event handed over without its guest list has it read, like an
      // occurrence's, before a save may send guests.
      attendees: evt.attendees || [],
      attendeesLoaded: evt.attendees !== undefined,
      reminders: evt.reminders ?? null
    }

    if (evt.lunarRule) return { ...base, ...NO_RECURRENCE, recurrencePreset: 'lunar-yearly', lunarLeap: evt.lunarRule.leap }
    if (!evt.rrule) return { ...base, ...NO_RECURRENCE }

    const parts = parseRruleParts(evt.rrule)
    const simple = isSimpleRrule(evt.rrule, parts, startLocal)
    const presetByFreq: Record<string, string> = { DAILY: 'daily', WEEKLY: 'weekly', MONTHLY: 'monthly', YEARLY: 'yearly' }
    // "The fourth Friday" and "the last Friday" are monthly repeats of their own.
    const monthlyWeekday = parts.FREQ === 'MONTHLY' && parts.BYDAY ? presetForByDay(parts.BYDAY, startLocal) : null
    let end: Pick<EditorForm, 'recurrenceEnd' | 'recurrenceUntil' | 'storedUntil' | 'recurrenceCount'> = {
      recurrenceEnd: 'never',
      recurrenceUntil: '',
      storedUntil: '',
      recurrenceCount: 10
    }
    if (parts.UNTIL) {
      end = { recurrenceEnd: 'onDate', recurrenceUntil: untilDate(parts.UNTIL, shownIn), storedUntil: parts.UNTIL, recurrenceCount: 10 }
    } else if (parts.COUNT) {
      end = {
        recurrenceEnd: 'afterCount',
        recurrenceUntil: '',
        storedUntil: '',
        recurrenceCount: Math.max(1, parseInt(parts.COUNT, 10) || 10)
      }
    }
    return {
      ...base,
      ...NO_RECURRENCE,
      recurrencePreset: (simple && (monthlyWeekday ?? presetByFreq[parts.FREQ])) || 'custom',
      customRrule: evt.rrule,
      recurrenceInterval: parts.INTERVAL ? Math.max(1, parseInt(parts.INTERVAL, 10) || 1) : 1,
      recurrenceByDay: parts.BYDAY && !monthlyWeekday ? parts.BYDAY.split(',') : [],
      ...end
    }
  }

  const start = data?.initialStart || DateTime.local().set({ hour: 9, minute: 0, second: 0 })
  const end = data?.initialEnd || newEventEnd(start, defaultEventMinutes)
  const blank: EditorForm = {
    calendarId: data?.initialCalendarId || defaultCalendarFor(calendars)?.id || '',
    title: '',
    notes: '',
    location: '',
    meetingUrl: '',
    color: '',
    allDay: Boolean(data?.initialAllDay),
    tzid: userTz,
    ...dateAndTime(start, end),
    ...NO_RECURRENCE,
    attendees: [],
    attendeesLoaded: true,
    reminders: null
  }
  return data?.template ? withTemplate(blank, data.template, calendars, Boolean(data.initialEnd)) : blank
}

/**
 * `form` with what `template` fills in: its title, colour, place and
 * reminders, its calendar while that can still take events, and its length
 * from the form's start - at the template's time unless `keepClock` (the
 * event was started on a slot, whose time stands). A template that saved no
 * reminders leaves the new event's defaults.
 */
export function withTemplate(
  form: EditorForm,
  template: EventTemplate,
  calendars: Calendar[],
  keepClock: boolean
): EditorForm {
  // The form's times are on its event's clock, as a save reads them.
  const day = DateTime.fromISO(`${form.startDateStr}T${form.allDay ? '09:00' : form.startTimeStr}`, { zone: editZone(form.tzid) })
  const times = templateTimes(template, day, keepClock && !form.allDay)
  const calendar = calendars.find((c) => c.id === template.calendarId && !c.isReadOnly)
  return {
    ...form,
    title: template.title,
    calendarId: calendar?.id ?? form.calendarId,
    color: template.color ?? '',
    location: template.location ?? form.location,
    allDay: times.allDay,
    ...dateAndTime(times.start, times.end),
    reminders: template.reminders ?? form.reminders
  }
}

/**
 * A text field as a save sends it. To an update, a field left out means "as
 * it was", which is right for one that was empty all along. One the user had
 * just emptied was left out too, so notes, a location or a meeting link could
 * be changed but never removed: the old text was back after the save. A field
 * that had text when the editor opened and has none now is sent as '', which
 * clears it.
 */
export function textFieldUpdate(value: string, opened: string): string | undefined {
  return value.trim() || (opened.trim() ? '' : undefined)
}

/**
 * The reminders the editor shows - and a save sends, but for an edit that left
 * them alone: those picked here (`picked`, removed ones included), else a new
 * event's defaults for its kind (newEventReminders), else what the event has
 * (effectiveReminders: its own list, the Google calendar default it follows,
 * or none). As in One Calendar, the defaults only fill in a new event: it is
 * saved with them as its own list, and an event that has none shows none.
 */
export function editorReminders(
  picked: EventReminder[] | null,
  opened: { isNew: boolean; allDay: boolean; calendar?: Pick<Calendar, 'defaultReminders'> },
  defaults: ReminderDefaults
): EventReminder[] {
  if (picked) return picked
  const calendarDefault = opened.calendar?.defaultReminders
  return opened.isNew
    ? newEventReminders(opened.allDay, calendarDefault, defaults)
    : effectiveReminders(undefined, opened.allDay, calendarDefault)
}

/**
 * The repeat rule a save sends: `rule` is what the form's repeat controls
 * build, undefined when they build none. To an update undefined means "as it
 * was" - what an occurrence opened from the grid relies on to leave its
 * series' rule alone - so "Does not repeat" picked on an event that repeated
 * when the editor opened kept it repeating. That case sends '', which removes
 * the rule, as a lunar anniversary (which has no rule) always has.
 */
export function repeatUpdate(rule: string | undefined, preset: string, openedPreset: string): string | undefined {
  if (preset === 'lunar-yearly') return ''
  if (preset === 'none' && openedPreset !== 'none') return ''
  return rule
}

const RECURRENCE_FREQ: Record<string, string> = {
  daily: 'DAILY',
  weekly: 'WEEKLY',
  monthly: 'MONTHLY',
  'monthly-nth': 'MONTHLY',
  'monthly-last': 'MONTHLY',
  yearly: 'YEARLY'
}

/** The repeat controls, and the start they repeat from, as a save reads them. */
type RepeatControls = Pick<
  EditorForm,
  | 'recurrencePreset'
  | 'customRrule'
  | 'recurrenceInterval'
  | 'recurrenceByDay'
  | 'recurrenceEnd'
  | 'recurrenceUntil'
  | 'recurrenceCount'
  | 'allDay'
  | 'tzid'
  | 'startDateStr'
  | 'startTimeStr'
>

/**
 * The rule the repeat controls build, or undefined when they build none (see
 * repeatUpdate). `opened` is the form as the editor opened, `untilZone` the
 * zone a picked end date ends in: the series' own, or UTC for an all-day one.
 *
 * While the end date and the start are as they opened, the rule's own UNTIL
 * is saved as it was written. It was rebuilt as the end of the day shown, so
 * a bare date (an all-day series from Google or Apple) became a UTC time, and
 * Google's UNTIL at the last start moved to the end of that day. Once the
 * start has moved, that UNTIL may no longer fall on the day shown - Google's,
 * at 09:00, is before a 10:00 start that day - so the day shown is written,
 * as before.
 */
export function repeatRule(
  controls: RepeatControls,
  opened: RepeatControls & Pick<EditorForm, 'storedUntil'>,
  untilZone: string
): string | undefined {
  if (controls.recurrencePreset === 'custom') return controls.customRrule.trim() || undefined
  const freq = RECURRENCE_FREQ[controls.recurrencePreset]
  if (!freq) return undefined

  const keepsUntil =
    opened.storedUntil !== '' &&
    controls.recurrenceUntil === opened.recurrenceUntil &&
    controls.allDay === opened.allDay &&
    controls.tzid === opened.tzid &&
    controls.startDateStr === opened.startDateStr &&
    (controls.allDay || controls.startTimeStr === opened.startTimeStr)

  const parts = [`FREQ=${freq}`]
  if (controls.recurrenceInterval > 1) parts.push(`INTERVAL=${controls.recurrenceInterval}`)
  if (controls.recurrencePreset === 'weekly' && controls.recurrenceByDay.length > 0) {
    parts.push(`BYDAY=${controls.recurrenceByDay.join(',')}`)
  }
  // The weekday and its place in the month are the start's as it is now.
  if (isMonthlyWeekdayPreset(controls.recurrencePreset)) {
    const start = DateTime.fromISO(controls.startDateStr)
    if (start.isValid) parts.push(`BYDAY=${monthlyByDay(controls.recurrencePreset, start)}`)
  }
  if (controls.recurrenceEnd === 'onDate' && controls.recurrenceUntil) {
    if (keepsUntil) {
      parts.push(`UNTIL=${opened.storedUntil}`)
    } else {
      // The series' last day ends in its own zone; an all-day one's dates are UTC.
      const untilUtc = DateTime.fromISO(controls.recurrenceUntil, { zone: untilZone }).endOf('day').toUTC()
      if (untilUtc.isValid) parts.push(`UNTIL=${untilUtc.toFormat("yyyyMMdd'T'HHmmss'Z'")}`)
    }
  } else if (controls.recurrenceEnd === 'afterCount' && controls.recurrenceCount > 0) {
    parts.push(`COUNT=${controls.recurrenceCount}`)
  }
  return parts.join(';')
}

/** The part of the form a typed title can set, and what to put back when the words are deleted. */
interface ScheduleFields extends EntrySlot {
  recurrencePreset: string
  recurrenceByDay: string[]
  recurrenceInterval: number
  lunarLeap: boolean
  reminders: EventReminder[] | null
}

/** A colour dot to pick; the chosen one carries a tick, as buttons cannot show an outline. */
const ColorSwatch: React.FC<{ hex: string; selected: boolean; label: string; onClick: () => void }> = ({
  hex,
  selected,
  label,
  onClick
}) => (
  <button
    type="button"
    onClick={onClick}
    className="gc-focus-ring flex h-5 w-5 shrink-0 cursor-pointer items-center justify-center rounded-full transition-transform hover:scale-110"
    style={{ backgroundColor: hex }}
    title={label}
    aria-label={label}
    aria-pressed={selected}
  >
    {selected && <Check className="h-3 w-3 stroke-[3.5] text-white" />}
  </button>
)

export const EventEditorDialog: React.FC<EventEditorDialogProps> = ({
  calendars,
  accounts,
  data,
  onSave,
  onDelete,
  onDataChanged,
  onClose,
  onDraftChange,
  onEmojiPicked,
  templates,
  onSaveTemplate
}) => {
  const { t, i18n } = useTranslation()
  const {
    defaultReminderMinutes,
    defaultAllDayReminderMinutes,
    timeFormat,
    preferredTimeZones,
    zoneHistory,
    firstDayOfWeek,
    defaultEventMinutes,
    favoriteEmojis
  } = useDisplayPreferences()
  const isEditing = Boolean(data?.occurrence || data?.event)
  // Lunar anniversaries have no per-instance RRULE semantics — edits always apply
  // to the whole series, so they skip the recurring-scope prompt.
  const isRecurringOccurrence = Boolean(
    data?.occurrence?.isRecurring && !data?.occurrence?.isLunar
  )

  // Form states (location / notes / meetingUrl / attendees / tzid / color are kept
  // so edits to synced events preserve those fields, but they are not shown in the UI)
  const [initial] = useState(() => initialForm(data, calendars, zoneHistory, defaultEventMinutes))
  const [calendarIdState, setCalendarId] = useState<string>(initial.calendarId)
  // A new event opened before the calendars arrived gets the default one as
  // soon as they do.
  const calendarId = calendarIdState || (isEditing ? '' : defaultCalendarFor(calendars)?.id || '')
  const [title, setTitle] = useState<string>(initial.title)
  // The title field's wrapper: where the emoji button sends the keyboard back.
  const titleFieldRef = useRef<HTMLDivElement>(null)
  const [notes, setNotes] = useState<string>(initial.notes)
  const [location, setLocation] = useState<string>(initial.location)
  const [meetingUrl, setMeetingUrl] = useState<string>(initial.meetingUrl)
  const [color, setColor] = useState<string>(initial.color)
  const [allDay, setAllDay] = useState<boolean>(initial.allDay)
  const [tzid, setTzid] = useState<string>(initial.tzid)

  const [startDateStr, setStartDateStr] = useState<string>(initial.startDateStr)
  const [startTimeStr, setStartTimeStr] = useState<string>(initial.startTimeStr)
  const [endDateStr, setEndDateStr] = useState<string>(initial.endDateStr)
  const [endTimeStr, setEndTimeStr] = useState<string>(initial.endTimeStr)

  const [recurrencePreset, setRecurrencePreset] = useState<string>(initial.recurrencePreset)
  const [customRrule, setCustomRrule] = useState<string>(initial.customRrule)
  const [recurrenceInterval, setRecurrenceInterval] = useState<number>(initial.recurrenceInterval)
  const [recurrenceByDay, setRecurrenceByDay] = useState<string[]>(initial.recurrenceByDay)
  const [recurrenceEnd, setRecurrenceEnd] = useState<'never' | 'onDate' | 'afterCount'>(initial.recurrenceEnd)
  const [recurrenceUntil, setRecurrenceUntil] = useState<string>(initial.recurrenceUntil)
  const [recurrenceCount, setRecurrenceCount] = useState<number>(initial.recurrenceCount)
  const [lunarLeap, setLunarLeap] = useState<boolean>(initial.lunarLeap)
  const [lunarBusy, setLunarBusy] = useState<boolean>(false)
  const [materializeTargetId, setMaterializeTargetId] = useState<string>('')

  const [attendees, setAttendees] = useState<Attendee[]>(initial.attendees)
  const [attendeeInput, setAttendeeInput] = useState<string>('')
  // An occurrence carries no guest list, so one opened from the grid has to
  // load its event first. Until it has, the editor must not send attendees at
  // all: it used to send the empty list it started with, and saving any event
  // opened from the grid deleted its guests.
  const [attendeesLoaded, setAttendeesLoaded] = useState<boolean>(initial.attendeesLoaded)
  const attendeesTouchedRef = useRef(false)
  // The event as stored - whether a provider has it, and its guests - which
  // decides where it may move (see calendarOptions). An occurrence's is read
  // with its guest list.
  const [stored, setStored] = useState<Pick<CalendarEvent, 'etag' | 'providerEventId' | 'attendees'> | null>(
    data?.event ?? null
  )

  // null: none picked here yet (see editorReminders).
  const [reminders, setReminders] = useState<EventReminder[] | null>(initial.reminders)
  const [remindersTouched, setRemindersTouched] = useState<boolean>(false)
  const remindersTouchedRef = useRef(false)
  // The alarm the phone rings (event-alarm.ts): a date's own, else its series'.
  const [alarm, setAlarm] = useState<EventAlarm | null>(data?.event?.alarm ?? null)
  const [alarmTouched, setAlarmTouched] = useState(false)
  const alarmTouchedRef = useRef(false)
  const [rsvpBusy, setRsvpBusy] = useState(false)

  const [isDirty, setIsDirty] = useState<boolean>(false)
  const [showDiscardConfirm, setShowDiscardConfirm] = useState<boolean>(false)
  const [shareSuccess, setShareSuccess] = useState<boolean>(false)

  // A new event's title is read for when it is ("Họp 3h chiều thứ 6"): the
  // fields follow it as it is typed, and the words are left out of the title
  // saved. `base` is the form before the title changed it, put back when the
  // words are deleted; `frozen` once a date, time or repeat was then changed
  // by hand, which typing no longer overrides. × turns it off for this event.
  const [titleEntry, setTitleEntry] = useState<{ base: ScheduleFields; frozen: boolean } | null>(null)
  const [titleEntryOff, setTitleEntryOff] = useState(false)
  const today = useToday()
  const entryContext = useMemo(() => ({ today, firstDayOfWeek }), [today, firstDayOfWeek])
  const readsTitle = !isEditing && !titleEntryOff
  const parsedTitle = useMemo(
    () => (readsTitle ? parseEntry(title, entryContext) : null),
    [readsTitle, title, entryContext]
  )

  // The rest of an event opened from the grid (or handed over without its
  // guest list): its guests and reminders.
  useEffect(() => {
    const eventId = data?.occurrence?.eventId ?? (data?.event?.attendees === undefined ? data?.event?.id : undefined)
    if (!eventId || !window.xrncal?.events?.getById) return
    let cancelled = false
    window.xrncal.events
      .getById(eventId)
      .then((res) => {
        if (cancelled || !res) return
        // Guests typed in before the list arrived are added to it, not
        // swapped for it.
        const loaded = res.event.attendees || []
        setAttendees((typed) =>
          attendeesTouchedRef.current
            ? [...loaded, ...typed.filter((a) => !loaded.some((l) => l.email.toLowerCase() === a.email.toLowerCase()))]
            : loaded
        )
        if (!remindersTouchedRef.current) setReminders(res.event.reminders ?? null)
        if (!alarmTouchedRef.current) {
          const date = data?.occurrence?.originalStartUtc
          const own = date ? res.exceptions.find((ex) => ex.originalStartUtc === date)?.alarm : undefined
          setAlarm((own !== undefined ? own : res.event.alarm) ?? null)
        }
        setAttendeesLoaded(true)
        setStored(res.event)
      })
      .catch(() => {
        // Attendees stay unloaded, so a save leaves them as they are.
      })
    return () => {
      cancelled = true
    }
  }, [data])

  /**
   * The slot the title suggestions are being asked about, in the same shape the
   * database stores: an all-day start is a floating date pinned to midnight UTC,
   * a timed one is a real instant. Getting this wrong would rank against the
   * wrong hour of the day west of GMT.
   */
  const suggestionTargetStartUtc = useMemo(() => {
    if (!startDateStr) return ''
    if (allDay || recurrencePreset === 'lunar-yearly') return `${startDateStr}T00:00:00.000Z`
    const dt = DateTime.fromISO(`${startDateStr}T${startTimeStr}:00`, { zone: editZone(tzid) })
    return dt.isValid ? dt.toUTC().toISO()! : ''
  }, [startDateStr, startTimeStr, allDay, recurrencePreset, tzid])

  // Where the event may go (calendarMoveBlock): once a provider has it, only
  // to its own account's calendars - and nowhere for an invitation, or for a
  // meeting only Google could move. Every writable calendar used to be offered,
  // and a move to another account's failed on every sync from then on.
  const moveFrom = useMemo(() => {
    const cal = isEditing ? (calendars || []).find((c) => c.id === initial.calendarId) : undefined
    return cal
      ? { calendarId: cal.id, accountId: cal.accountId, provider: accounts?.find((a) => a.id === cal.accountId)?.type }
      : undefined
  }, [isEditing, calendars, initial.calendarId, accounts])
  const calendarLocked = Boolean(stored && moveFrom && calendarMoveBlock(stored, moveFrom, moveFrom))

  const calendarOptions = useMemo(
    () =>
      (calendars || []).map((cal) => {
        const otherAccount =
          Boolean(stored && moveFrom && cal.id !== moveFrom.calendarId) &&
          calendarMoveBlock(stored!, moveFrom!, cal) === 'otherAccount'
        return {
          value: cal.id,
          label: cal.name,
          color: cal.color,
          badge: cal.isReadOnly ? t('editor.readOnlyBadge') : otherAccount ? t('editor.otherAccountBadge') : undefined,
          disabled: cal.isReadOnly || otherAccount
        }
      }),
    [calendars, t, stored, moveFrom]
  )

  // "Monthly on the fourth Friday" and "... the last Friday", for the start's
  // weekday, follow plain Monthly as in Google Calendar.
  const repeatStart = useMemo(() => DateTime.fromISO(startDateStr).setLocale(i18n.language), [startDateStr, i18n.language])
  const recurrenceOptions = useMemo(() => {
    const weekdayName = repeatStart.isValid ? repeatStart.toFormat('cccc') : ''
    const nth = repeatStart.isValid ? weekdayInMonth(repeatStart).nth : 1
    return [
      { value: 'none', label: t('editor.repeatNone') },
      { value: 'daily', label: t('editor.repeatDaily') },
      { value: 'weekly', label: t('editor.repeatWeekly') },
      { value: 'monthly', label: t('editor.repeatMonthly') },
      ...monthlyWeekdayChoices(repeatStart).map((choice) => ({
        value: choice,
        label:
          choice === 'monthly-last'
            ? t('editor.repeatMonthlyLast', { day: weekdayName })
            : t('editor.repeatMonthlyNth', { day: weekdayName, nth: t(`editor.repeatOrdinal.${nth}`) })
      })),
      { value: 'yearly', label: t('editor.repeatYearly') },
      { value: 'lunar-yearly', label: t('editor.repeatLunar') },
      { value: 'custom', label: t('editor.repeatCustom') }
    ]
  }, [t, repeatStart])

  // While creating a brand-new event, mirror the form's current slot + color onto
  // the calendar behind the dialog - editing an existing occurrence already has its
  // own card visible on the grid, so it needs no separate highlight.
  useEffect(() => {
    if (!onDraftChange) return
    if (isEditing) {
      onDraftChange(null)
      return
    }

    const lunarYearly = recurrencePreset === 'lunar-yearly'
    let start: DateTime
    let end: DateTime
    if (allDay || lunarYearly) {
      start = DateTime.fromISO(startDateStr, { zone: 'local' }).startOf('day')
      end = DateTime.fromISO((!lunarYearly && endDateStr) || startDateStr, { zone: 'local' }).endOf('day')
    } else {
      // Typed in the event's zone; the grid behind draws this machine's.
      start = DateTime.fromISO(`${startDateStr}T${startTimeStr}:00`, { zone: editZone(tzid) }).setZone('local')
      end = DateTime.fromISO(`${endDateStr}T${endTimeStr}:00`, { zone: editZone(tzid) }).setZone('local')
    }

    if (!start.isValid || !end.isValid || end <= start) {
      onDraftChange(null)
      return
    }

    const cal = (calendars || []).find((c) => c.id === calendarId)
    onDraftChange({
      start,
      end,
      allDay: allDay || lunarYearly,
      color: color || cal?.color || DEFAULT_EVENT_COLOR
    })
  }, [
    onDraftChange,
    isEditing,
    allDay,
    recurrencePreset,
    startDateStr,
    startTimeStr,
    endDateStr,
    endTimeStr,
    color,
    calendarId,
    calendars,
    tzid
  ])

  // Closing takes the preview down with the editor.
  useEffect(() => () => onDraftChange?.(null), [onDraftChange])

  const handleFieldChange = <T,>(setter: React.Dispatch<React.SetStateAction<T>>, val: NoInfer<T>) => {
    setter(val)
    setIsDirty(true)
  }

  const scheduleNow = (): ScheduleFields => ({
    allDay,
    startDate: startDateStr,
    startTime: startTimeStr,
    endDate: endDateStr,
    endTime: endTimeStr,
    recurrencePreset,
    recurrenceByDay,
    recurrenceInterval,
    lunarLeap,
    reminders
  })

  const putSchedule = (next: ScheduleFields): void => {
    setAllDay(next.allDay)
    setStartDateStr(next.startDate)
    setStartTimeStr(next.startTime)
    setEndDateStr(next.endDate)
    setEndTimeStr(next.endTime)
    setRecurrencePreset(next.recurrencePreset)
    setRecurrenceByDay(next.recurrenceByDay)
    setRecurrenceInterval(next.recurrenceInterval)
    setLunarLeap(next.lunarLeap)
    // Reminders picked by hand are the user's, whatever the title says.
    if (!remindersTouchedRef.current) setReminders(next.reminders)
  }

  /** `base` with what the title says put into it. */
  const scheduleFor = (base: ScheduleFields, entry: ParsedEntry): ScheduleFields => {
    const next = { ...base, ...applyEntry(base, entry, defaultEventMinutes) }
    const repeat = entry.repeat
    if (!repeat) return next
    if (repeat.kind === 'lunar-yearly') {
      // As when "lunar yearly" is picked from the list: a day's notice, unless
      // there is an all-day default.
      const reminders = defaultAllDayReminderMinutes === null ? [{ minutesBefore: LUNAR_ANNIVERSARY_REMINDER }] : base.reminders
      return { ...next, recurrencePreset: 'lunar-yearly', lunarLeap: repeat.spec.leap, reminders }
    }
    const weekday = DateTime.fromISO(next.startDate).weekday
    return {
      ...next,
      recurrencePreset: repeat.kind,
      recurrenceInterval: 1,
      recurrenceByDay: repeat.kind === 'weekly' ? [repeat.byDay ?? ENTRY_WEEKDAYS[weekday - 1]] : base.recurrenceByDay
    }
  }

  const changeTitle = (next: string): void => {
    handleFieldChange(setTitle, next)
    if (!readsTitle || titleEntry?.frozen) return
    const entry = parseEntry(next, entryContext)
    if (entry) {
      const base = titleEntry?.base ?? scheduleNow()
      if (!titleEntry) setTitleEntry({ base, frozen: false })
      putSchedule(scheduleFor(base, entry))
    } else if (titleEntry) {
      putSchedule(titleEntry.base)
      setTitleEntry(null)
    }
  }

  /** A date, time or repeat changed by hand: from here on the title does not override it. */
  const scheduleEdited = (): void => {
    if (titleEntry && !titleEntry.frozen) setTitleEntry({ ...titleEntry, frozen: true })
  }

  const editSchedule = <T,>(setter: React.Dispatch<React.SetStateAction<T>>, val: NoInfer<T>): void => {
    handleFieldChange(setter, val)
    scheduleEdited()
  }

  /** The title is saved as typed, and the form goes back to what it was before the title changed it. */
  const keepTitleAsTyped = (): void => {
    if (titleEntry && !titleEntry.frozen) putSchedule(titleEntry.base)
    setTitleEntry(null)
    setTitleEntryOff(true)
  }

  /**
   * Accepting a suggestion also moves the event onto the calendar that title
   * normally lives on - the whole point of ranking by past events rather than
   * just completing the text. A read-only calendar never reaches the list, so
   * the switch cannot land somewhere nothing can be created.
   */
  const handlePickSuggestion = (suggestion: TitleSuggestion) => {
    // An emoji picked before typing stays in front of a suggestion without one.
    changeTitle(titleFromSuggestion(title, suggestion.title))
    if ((calendars || []).some((c) => c.id === suggestion.calendarId && !c.isReadOnly)) {
      setCalendarId(suggestion.calendarId)
    }
  }

  /**
   * The emoji button: an emoji goes in front of the title (in place of one
   * already there) and "remove" takes it off. Both go through changeTitle, so
   * a title that says when ("Lunch tomorrow at 12:30") is read as before.
   */
  const handlePickEmoji = (emoji: string): void => {
    changeTitle(withLeadingEmoji(title, emoji))
    onEmojiPicked?.(emoji)
  }

  const handleRemoveEmoji = (): void => changeTitle(withoutLeadingEmoji(title))

  // Templates whose title starts the words typed (a new event only).
  const templateMatches = useMemo(
    () => (isEditing || !templates?.length ? [] : matchEventTemplates(templates, title)),
    [isEditing, templates, title]
  )

  /** A template picked under the title: the form takes what it fills in, on
   *  the day already chosen. What the title said about when is let go. */
  const applyTemplate = (template: EventTemplate): void => {
    const next = withTemplate(scheduleForm(), template, calendars || [], Boolean(data?.initialEnd))
    setTitle(next.title)
    setTitleEntry(null)
    setCalendarId(next.calendarId)
    setColor(next.color)
    setLocation(next.location)
    setAllDay(next.allDay)
    setStartDateStr(next.startDateStr)
    setStartTimeStr(next.startTimeStr)
    setEndDateStr(next.endDateStr)
    setEndTimeStr(next.endTimeStr)
    if (template.reminders) changeReminders(template.reminders)
    setIsDirty(true)
  }

  /** The parts of the form a template replaces, as they stand. */
  const scheduleForm = (): EditorForm => ({
    ...initial,
    title,
    calendarId,
    color,
    location,
    allDay,
    startDateStr,
    startTimeStr,
    endDateStr,
    endTimeStr,
    reminders
  })

  const [templateSaved, setTemplateSaved] = useState(false)
  /** "Save as template": what the form holds now, the title without the date words read from it. */
  const handleSaveTemplate = (): void => {
    const name = (parsedTitle?.title ?? title).trim()
    if (!name) {
      toast.warning(t('editor.needTitle'))
      return
    }
    const zone = allDay ? 'local' : editZone(tzid)
    const start = DateTime.fromISO(`${startDateStr}T${allDay ? '00:00' : startTimeStr}`, { zone })
    const end = DateTime.fromISO(`${endDateStr || startDateStr}T${allDay ? '00:00' : endTimeStr}`, { zone })
    if (!start.isValid || !end.isValid) return
    onSaveTemplate?.(
      templateFromEvent({ title: name, allDay: allDay || isLunarYearly, start, end, calendarId, color, location, reminders: shownReminders })
    )
    setTemplateSaved(true)
    setTimeout(() => setTemplateSaved(false), 2500)
  }

  const handleStartDateChange = (newStart: string) => {
    setStartDateStr(newStart)
    setIsDirty(true)
    scheduleEdited()
    if (!endDateStr || endDateStr < newStart) setEndDateStr(newStart)
  }

  /**
   * Picking an end earlier in the day than the start is not a mistake - it means
   * the event runs past midnight - so the date moves to match straight away
   * rather than the form waiting to reject it on save.
   */
  const handleEndTimeChange = (newEnd: string) => {
    setEndTimeStr(newEnd)
    setIsDirty(true)
    scheduleEdited()
    setEndDateStr(
      endDateForTimes({
        startDate: startDateStr,
        startClock: startTimeStr,
        endClock: newEnd,
        currentEndDate: endDateStr || startDateStr
      })
    )
  }

  const handleStartTimeChange = (newStart: string) => {
    setStartTimeStr(newStart)
    setIsDirty(true)
    scheduleEdited()
    if (startDateStr === endDateStr || !endDateStr) {
      const [sh, sm] = newStart.split(':').map(Number)
      const [eh, em] = endTimeStr.split(':').map(Number)
      if (!isNaN(sh) && !isNaN(sm) && !isNaN(eh) && !isNaN(em)) {
        if (eh * 60 + em <= sh * 60 + sm) {
          const nextHour = (sh + 1) % 24
          const rolledEnd = `${nextHour.toString().padStart(2, '0')}:${sm.toString().padStart(2, '0')}`
          setEndTimeStr(rolledEnd)
          // A start late enough that an hour later is tomorrow has to take the
          // date with it, or the form holds a range that ends before it begins.
          setEndDateStr(
            endDateForTimes({
              startDate: startDateStr,
              startClock: newStart,
              endClock: rolledEnd,
              currentEndDate: endDateStr || startDateStr
            })
          )
        }
      }
    }
  }

  const handleCloseAttempt = () => {
    if (isDirty) setShowDiscardConfirm(true)
    else onClose()
  }

  const inviteSelf = invitationSelf(attendees)

  // A reply is sent on its own, not with Save: it is the one thing a guest may
  // change, and it should not wait on (or be lost with) other edits.
  const handleRespond = async (response: RsvpResponse) => {
    const eventId = data?.occurrence?.eventId || data?.event?.id
    if (!eventId || !window.xrncal?.events?.respond || rsvpBusy) return
    setRsvpBusy(true)
    try {
      const updated = await window.xrncal.events.respond(eventId, response)
      setAttendees(updated.attendees || [])
      onDataChanged?.()
    } catch (err) {
      showFriendlyError(err, t('editor.rsvpFailed'))
    } finally {
      setRsvpBusy(false)
    }
  }

  const changeReminders = (next: EventReminder[]) => {
    setReminders(next)
    setRemindersTouched(true)
    remindersTouchedRef.current = true
    setIsDirty(true)
  }

  const changeAlarm = (next: EventAlarm | null) => {
    setAlarm(next)
    setAlarmTouched(true)
    alarmTouchedRef.current = true
    setIsDirty(true)
  }

  const handleAddAttendee = () => {
    const email = attendeeInput.trim()
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return
    if (attendees.some((a) => a.email.toLowerCase() === email.toLowerCase())) {
      setAttendeeInput('')
      return
    }
    attendeesTouchedRef.current = true
    handleFieldChange(setAttendees, [...attendees, { email, responseStatus: 'needsAction' as const }])
    setAttendeeInput('')
  }

  const handleRemoveAttendee = (email: string) => {
    attendeesTouchedRef.current = true
    handleFieldChange(
      setAttendees,
      attendees.filter((a) => a.email !== email)
    )
  }

  const ATTENDEE_STATUS_DOT: Record<string, string> = {
    accepted: 'bg-emerald-500',
    declined: 'bg-today',
    tentative: 'bg-amber-500',
    needsAction: 'bg-muted'
  }

  const isLunarYearly = recurrencePreset === 'lunar-yearly'
  // A weekday repeat follows the start: "the fourth Friday" moved to a fifth
  // Friday shows, and saves, as "the last Friday".
  const shownPreset = repeatPresetFor(recurrencePreset, repeatStart)

  const selectedCalendar = (calendars || []).find((c) => c.id === calendarId)

  // Only a CalDAV calendar reaches the phone, whose clock app does the ringing,
  // and an all-day event has no time to count back from.
  const canHaveAlarm =
    !allDay &&
    !isLunarYearly &&
    accounts?.find((a) => a.id === selectedCalendar?.accountId)?.type === 'caldav'

  // What the event rings with as the form stands, and the defaults for it.
  const reminderDefaults: ReminderDefaults = { timed: defaultReminderMinutes, allDay: defaultAllDayReminderMinutes }
  const reminderKind = { isNew: !isEditing, allDay: allDay || isLunarYearly, calendar: selectedCalendar }
  const shownReminders = editorReminders(reminders, reminderKind, reminderDefaults)
  const defaultReminderList = newEventReminders(reminderKind.allDay, selectedCalendar?.defaultReminders, reminderDefaults)

  const buildRrule = (): string | undefined =>
    repeatRule(
      {
        recurrencePreset,
        customRrule,
        recurrenceInterval,
        recurrenceByDay,
        recurrenceEnd,
        recurrenceUntil,
        recurrenceCount,
        allDay,
        tzid,
        startDateStr,
        startTimeStr
      },
      initial,
      allDay || isLunarYearly ? 'utc' : editZone(tzid)
    )

  const lunarSpec: LunarRecurrenceSpec | null = (() => {
    if (!isLunarYearly || !startDateStr) return null
    const d = DateTime.fromISO(startDateStr)
    if (!d.isValid) return null
    const l = convertSolarToLunar(d.day, d.month, d.year)
    return { day: l.day, month: l.month, leap: lunarLeap }
  })()

  const describeLunarSpec = (spec: LunarRecurrenceSpec): string =>
    t('editor.lunarDescribe', {
      day: spec.day,
      month: spec.month,
      name: LUNAR_MONTHS[spec.month] || String(spec.month),
      leap: spec.leap ? t('editor.lunarLeapSuffix') : ''
    })

  // The dates still to come, from today: this year's is left out once it has gone by.
  const lunarPreview: string[] = lunarSpec
    ? nextLunarOccurrences(lunarSpec, DateTime.local().toISODate()!, 4).map((iso) =>
        DateTime.fromISO(iso).toFormat('EEE, dd LLL yyyy')
      )
    : []

  /** What the form now says, for the line under a title it was read from. */
  const scheduleSummary = (() => {
    if (!parsedTitle) return ''
    const day = DateTime.fromISO(startDateStr).setLocale(i18n.language)
    const parts = [day.isValid ? day.toFormat(i18n.language === 'vi' ? 'cccc, d/M' : 'ccc d LLL') : '']
    if (isLunarYearly) parts.push(lunarSpec ? describeLunarSpec(lunarSpec) : t('editor.repeatLunar'))
    else if (allDay) parts.push(t('editor.allDay'))
    else parts.push(`${formatClockTimeStr(startTimeStr, timeFormat)}–${formatClockTimeStr(endTimeStr, timeFormat)}`)
    if (!isLunarYearly && recurrencePreset !== 'none' && recurrencePreset !== 'custom') {
      parts.push(recurrenceOptions.find((o) => o.value === shownPreset)?.label ?? '')
    }
    return parts.filter(Boolean).join(' · ')
  })()

  const submitEvent = () => {
    if (!title.trim()) {
      toast.warning(t('editor.needTitle'))
      return
    }
    if (!calendarId) {
      toast.warning(t('editor.needCalendar'))
      return
    }

    let startIso: string
    let endIso: string

    if (allDay || isLunarYearly) {
      startIso = `${startDateStr}T00:00:00.000Z`
      endIso = `${(!isLunarYearly && endDateStr) || startDateStr}T23:59:59.999Z`
    } else {
      const startLocal = DateTime.fromISO(`${startDateStr}T${startTimeStr}:00`, { zone: editZone(tzid) })
      const endLocal = DateTime.fromISO(`${endDateStr}T${endTimeStr}:00`, { zone: editZone(tzid) })
      if (endLocal <= startLocal) {
        toast.warning(t('editor.endAfterStart'))
        return
      }
      startIso = startLocal.toUTC().toISO()!
      endIso = endLocal.toUTC().toISO()!
    }

    if (isLunarYearly && !lunarSpec) {
      toast.warning(t('editor.needLunarDate'))
      return
    }

    const payloadInput: CreateEventInput = {
      calendarId,
      // Without the date and time words, which are in the fields by now.
      title: parsedTitle?.title ?? title.trim(),
      notes: textFieldUpdate(notes, initial.notes),
      location: textFieldUpdate(location, initial.location),
      meetingUrl: textFieldUpdate(meetingUrl, initial.meetingUrl),
      // '' clears an event's own colour; undefined would keep it.
      color,
      allDay: isLunarYearly ? true : allDay,
      tzid,
      dtStartUtc: startIso,
      dtEndUtc: endIso,
      rrule: repeatUpdate(buildRrule(), recurrencePreset, initial.recurrencePreset),
      lunarRule: isLunarYearly ? lunarSpec! : null,
      // An edit sends guests only when they were changed here, and only once
      // the list has loaded. Sending the list untouched would overwrite
      // whatever a sync brought in meanwhile - on an invitation, possibly the
      // reply given on another device.
      attendees: !isEditing || (attendeesTouchedRef.current && attendeesLoaded) ? attendees : undefined,
      // An edit that leaves reminders alone does not send them, so a sync
      // that changed them meanwhile is not undone. A new event is saved with
      // what it shows: the defaults, unless others were picked.
      reminders: isEditing && !remindersTouched ? undefined : shownReminders,
      alarm: canHaveAlarm && (alarmTouched || !isEditing) ? alarm : undefined
    }

    onSave({
      isNew: !isEditing,
      eventId: data?.occurrence?.eventId || data?.event?.id,
      occurrenceStartUtc: data?.occurrence?.originalStartUtc,
      isRecurringOccurrence,
      input: payloadInput
    })
  }

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault()
    submitEvent()
  }

  const deleteEvent = () => {
    const eventId = data?.occurrence?.eventId || data?.event?.id
    if (!isEditing || !eventId) return
    onDelete(eventId, data?.occurrence?.originalStartUtc, Boolean(data?.occurrence?.isRecurring))
  }

  const onKeyDown = useEffectEvent((e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      // A picker popover stops its own Escape from reaching this handler, so
      // arriving here means nothing smaller is open.
      if (showDiscardConfirm) setShowDiscardConfirm(false)
      else if (isDirty) setShowDiscardConfirm(true)
      else onClose()
      return
    }

    // Everything else is behind Ctrl/Cmd: the form is full of text fields,
    // and a bare letter belongs to whichever one has focus.
    const command = editorCommandForKey(
      { key: e.key, ctrl: e.ctrlKey || e.metaKey, inTextField: isTextField(e.target as HTMLElement | null) },
      showDiscardConfirm
    )
    if (!command) return
    e.preventDefault()
    if (command === 'save') submitEvent()
    else deleteEvent()
  })

  useEffect(() => {
    const listener = (e: KeyboardEvent): void => onKeyDown(e)
    window.addEventListener('keydown', listener)
    return () => window.removeEventListener('keydown', listener)
  }, [])

  const writableCalendars = (calendars || []).filter((c) => !c.isReadOnly)

  const handleMaterializeLunar = async () => {
    const eventId = data?.occurrence?.eventId || data?.event?.id
    const targetId = materializeTargetId || writableCalendars[0]?.id
    if (!eventId || !targetId || !window.xrncal?.events?.materializeLunar) return
    setLunarBusy(true)
    try {
      const throughYear = DateTime.local().year + 10
      const res = await window.xrncal.events.materializeLunar({
        masterEventId: eventId,
        targetCalendarId: targetId,
        throughYear
      })
      if (res.count > 0) {
        toast.success(t('toast.lunarAdded', { count: res.count }), {
          description: t('toast.lunarAddedDetail', { year: throughYear })
        })
        onDataChanged?.()
      } else {
        toast.info(t('toast.lunarUpToDate'))
      }
    } catch (err) {
      showFriendlyError(err, t('toast.lunarAddFailed'))
    } finally {
      setLunarBusy(false)
    }
  }

  const handleDetachLunar = async () => {
    const eventId = data?.occurrence?.eventId || data?.event?.id
    if (!eventId || !window.xrncal?.events?.detachLunar) return
    setLunarBusy(true)
    try {
      const res = await window.xrncal.events.detachLunar({ masterEventId: eventId })
      toast.success(res.count > 0 ? t('toast.lunarRemoved', { count: res.count }) : t('toast.lunarNoneToRemove'))
      if (res.count > 0) onDataChanged?.()
    } catch (err) {
      showFriendlyError(err, t('toast.lunarRemoveFailed'))
    } finally {
      setLunarBusy(false)
    }
  }

  const handleShare = async () => {
    const eventId = data?.occurrence?.eventId || data?.event?.id
    if (!eventId || !window.xrncal?.events?.shareIcs) return
    try {
      const res = await window.xrncal.events.shareIcs(eventId)
      if (res.success) {
        setShareSuccess(true)
        toast.success(t('toast.icsCreated'))
        setTimeout(() => setShareSuccess(false), 4000)
      } else {
        toast.error(t('toast.shareFailed'), { description: res.message })
      }
    } catch (err) {
      showFriendlyError(err, t('toast.shareError'))
    }
  }

  // The zones in use - the preferred ones from Settings, this machine's and the
  // event's own - head the list, so picking one needs no scrolling.
  const localZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  const zoneGroups = zonePickerOptions(preferredTimeZones, localZone, tzid)
  const timeZoneOptions = [
    ...zoneGroups.pinned.map(({ value, label, isLocal }) => ({
      value,
      label,
      description: isLocal ? t('editor.timeZoneThisComputer') : undefined,
      group: t('editor.timeZonePreferred')
    })),
    ...zoneGroups.rest.map((o) => ({ ...o, group: t('editor.timeZoneAll') }))
  ]
  // When the event's zone keeps another clock, say what its start is here.
  const startInZone = DateTime.fromISO(`${startDateStr}T${startTimeStr}:00`, { zone: editZone(tzid) })
  const startHere = startInZone.setZone('local')
  const startHereLabel =
    startInZone.isValid && startInZone.offset !== startHere.offset
      ? `${formatClockTime(startHere, timeFormat)}, ${startHere.setLocale(i18n.language).toFormat('EEE d LLL')}`
      : null
  const ownColorKnown = !color || EVENT_COLORS.some((c) => c.hex === color.toLowerCase())

  // Always a side panel, never a dialog over the middle. Opened from the grid - a
  // slot clicked to create, an event clicked to edit - it comes in from the side
  // away from that spot so the spot stays in sight; without one (Create, search)
  // from the right.
  const { ref: dialogRef, onKeyDown: onDialogKeyDown } = useDialogFocus<HTMLDivElement>()
  const panelSide: 'left' | 'right' =
    typeof data?.initialClientX === 'number' && data.initialClientX >= window.innerWidth / 2 ? 'left' : 'right'

  return (
    <div
      className="fixed inset-0 z-50 select-none bg-black/30"
      onClick={(e) => {
        if (e.target === e.currentTarget) handleCloseAttempt()
      }}
    >
      <div
        ref={dialogRef}
        className={`absolute top-0 flex h-full w-full max-w-[420px] flex-col overflow-hidden bg-dialog text-primary shadow-xl ${
          panelSide === 'right' ? 'right-0 border-l border-hairline gc-slide-right' : 'left-0 border-r border-hairline gc-slide-left'
        }`}
        role="dialog"
        aria-modal="true"
        aria-label={isEditing ? t('editor.editEvent') : t('editor.newEvent')}
        tabIndex={-1}
        onKeyDown={onDialogKeyDown}
      >
        <div className="flex shrink-0 items-center justify-between border-b border-hairline px-5 py-3">
          <div className="flex items-center gap-2.5">
            <div
              className="h-3 w-3 rounded-full shrink-0 transition-colors"
              style={{ backgroundColor: selectedCalendar?.color || '#4A90E2' }}
            />
            <h3 className="text-sm font-semibold text-primary">
              {isEditing ? t('editor.editEvent') : t('editor.newEvent')}
            </h3>
          </div>

          <button onClick={handleCloseAttempt} className="gc-icon-btn">
            <X className="h-4 w-4" />
          </button>
        </div>

        <form
          onSubmit={handleSubmit}
          className="px-6 py-3.5 overflow-y-auto overflow-x-hidden [scrollbar-width:none] [&::-webkit-scrollbar]:hidden flex-1 text-xs space-y-0"
        >
          <div className="pb-2 mb-1 border-b border-hairline/60">
            {/* The emoji button sits in front of the title, where the emoji goes. */}
            <div className="flex items-center gap-1">
              <EmojiPicker
                current={leadingEmoji(title)?.emoji ?? null}
                favorites={favoriteEmojis}
                onPick={handlePickEmoji}
                onRemove={handleRemoveEmoji}
                onClosed={() => titleFieldRef.current?.querySelector('input')?.focus()}
              />
              <div ref={titleFieldRef} className="min-w-0 flex-1">
                <TitleSuggestInput
                  value={title}
                  onChange={changeTitle}
                  onPick={handlePickSuggestion}
                  targetStartUtc={suggestionTargetStartUtc}
                  targetAllDay={allDay || isLunarYearly}
                  calendars={calendars || []}
                  placeholder={t('editor.titlePlaceholder')}
                  autoFocus
                  enabled={!isEditing}
                  onSubmit={submitEvent}
                  templates={templateMatches}
                  onPickTemplate={applyTemplate}
                />
              </div>
            </div>
            {parsedTitle && (
              <div role="status" className="mt-1 flex items-center gap-1.5 text-[11px] text-muted">
                <Sparkles className="h-3 w-3 shrink-0 text-accent" aria-hidden />
                <span className="min-w-0 flex-1 truncate">
                  {t('editor.titleEntry.savesAs', { title: parsedTitle.title })}
                  {scheduleSummary && ` · ${scheduleSummary}`}
                </span>
                <button
                  type="button"
                  onClick={keepTitleAsTyped}
                  className="gc-icon-btn shrink-0 p-0.5"
                  title={t('editor.titleEntry.keepTyped')}
                  aria-label={t('editor.titleEntry.keepTyped')}
                >
                  <X className="h-3 w-3" />
                </button>
              </div>
            )}
          </div>

          <div className="space-y-0">
            {inviteSelf && (
              <FormRow label={t('editor.rsvpLabel')} divider>
                <div className="flex items-center gap-1 px-2.5 py-1">
                  {(
                    [
                      ['accepted', 'editor.rsvpYes'],
                      ['tentative', 'editor.rsvpMaybe'],
                      ['declined', 'editor.rsvpNo']
                    ] as const
                  ).map(([response, label]) => (
                    <button
                      key={response}
                      type="button"
                      disabled={rsvpBusy}
                      onClick={() => handleRespond(response)}
                      className={`${
                        inviteSelf.responseStatus === response ? 'gc-btn-primary' : 'gc-btn'
                      } text-xs disabled:opacity-50`}
                    >
                      {t(label)}
                    </button>
                  ))}
                </div>
              </FormRow>
            )}

            <FormRow label={t('editor.calendar')} divider>
              <CustomSelect
                value={calendarId}
                onChange={(val) => handleFieldChange(setCalendarId, val)}
                options={calendarOptions}
                placeholder={t('editor.chooseCalendar')}
                disabled={calendarLocked}
              />
            </FormRow>

            <FormRow label={t('editor.color')} divider>
              <div className="flex flex-wrap items-center gap-1.5 px-2.5 py-1">
                <ColorSwatch
                  hex={selectedCalendar?.color || DEFAULT_EVENT_COLOR}
                  selected={!color}
                  label={t('editor.colorDefault')}
                  onClick={() => handleFieldChange(setColor, '')}
                />
                <span className="mx-0.5 h-4 w-px shrink-0 bg-hairline" aria-hidden />
                {EVENT_COLORS.map((c) => (
                  <ColorSwatch
                    key={c.hex}
                    hex={c.hex}
                    selected={color.toLowerCase() === c.hex}
                    label={t(`editor.colors.${c.name}`)}
                    onClick={() => handleFieldChange(setColor, c.hex)}
                  />
                ))}
                {/* A colour set elsewhere that is not one of these still shows as chosen. */}
                {!ownColorKnown && <ColorSwatch hex={color} selected label={color} onClick={() => undefined} />}
              </div>
            </FormRow>

            <FormRow label={t('editor.allDay')} divider>
              <div className="px-2.5 py-1 flex items-center">
                <ToggleSwitch
                  checked={allDay || isLunarYearly}
                  onChange={(checked) => editSchedule(setAllDay, checked)}
                  size="sm"
                  disabled={isLunarYearly}
                />
              </div>
            </FormRow>

            {/* Date and time each take the width their text needs (min-w-max,
                shrink-0) - squeezed side by side they cut the date to "16/10/20…".
                Should a narrow panel not hold both, the time wraps under the date. */}
            <FormRow label={isLunarYearly ? t('editor.anniversaryDate') : t('editor.start')} divider>
              <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 w-full">
                <div className="flex-1 min-w-max">
                  <DatePicker
                    value={startDateStr}
                    onChange={handleStartDateChange}
                    placeholder={t('editor.startDate')}
                    clearable={false}
                  />
                </div>
                {!allDay && !isLunarYearly && (
                  <div className="shrink-0">
                    <TimePicker value={startTimeStr} onChange={handleStartTimeChange} />
                  </div>
                )}
              </div>
            </FormRow>

            {!isLunarYearly && (
              <FormRow label={t('editor.end')} divider>
                <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 w-full">
                  <div className="flex-1 min-w-max">
                    <DatePicker
                      value={endDateStr}
                      onChange={(val) => editSchedule(setEndDateStr, val)}
                      minDate={startDateStr}
                      placeholder={t('editor.endDate')}
                      clearable={false}
                    />
                  </div>
                  {!allDay && (
                    <div className="shrink-0">
                      <TimePicker
                        value={endTimeStr}
                        onChange={handleEndTimeChange}
                        startTime={startDateStr === endDateStr ? startTimeStr : undefined}
                        align="right"
                      />
                    </div>
                  )}
                </div>
              </FormRow>
            )}

            {/* Repeat sits right under the dates it repeats, not at the foot of the form. */}
            <FormRow label={t('editor.repeat')} divider={recurrencePreset === 'none' || recurrencePreset === 'custom'}>
              <CustomSelect
                value={shownPreset}
                onChange={(val) => {
                  editSchedule(setRecurrencePreset, val)
                  // A new giỗ gets a day's notice unless there is an all-day
                  // default (or reminders were already picked).
                  if (
                    val === 'lunar-yearly' &&
                    !isEditing &&
                    !remindersTouched &&
                    defaultAllDayReminderMinutes === null
                  ) {
                    changeReminders([{ minutesBefore: LUNAR_ANNIVERSARY_REMINDER }])
                  }
                  if (val === 'weekly' && recurrenceByDay.length === 0 && startDateStr) {
                    const d = DateTime.fromISO(startDateStr)
                    if (d.isValid) setRecurrenceByDay([WEEKDAY_CODES[d.weekday - 1]])
                  }
                }}
                options={recurrenceOptions}
              />
            </FormRow>

            {(['daily', 'weekly', 'monthly', 'monthly-nth', 'monthly-last', 'yearly'] as string[]).includes(shownPreset) && (
              <FormRow label="" divider alignTop>
                <div className="w-full space-y-2.5 py-1.5">
                  <div className="flex items-center gap-2">
                    <span className="text-xs text-muted">{t('editor.repeatEvery')}</span>
                    <NumberInput
                      value={recurrenceInterval}
                      onChange={(v) => editSchedule(setRecurrenceInterval, Math.max(1, Math.round(v)))}
                      min={1}
                      max={999}
                    />
                    <span className="text-xs text-muted">
                      {t(
                        {
                          daily: 'editor.repeatUnitDaily',
                          weekly: 'editor.repeatUnitWeekly',
                          monthly: 'editor.repeatUnitMonthly',
                          'monthly-nth': 'editor.repeatUnitMonthly',
                          'monthly-last': 'editor.repeatUnitMonthly',
                          yearly: 'editor.repeatUnitYearly'
                        }[shownPreset] as string
                      )}
                    </span>
                  </div>

                  {recurrencePreset === 'weekly' && (
                    <div className="flex items-center gap-1">
                      {WEEKDAY_CODES.map((code) => (
                        <button
                          key={code}
                          type="button"
                          onClick={() => editSchedule(setRecurrenceByDay, toggleWeekday(recurrenceByDay, code))}
                          className={`h-6 w-6 shrink-0 cursor-pointer rounded-full text-[10px] font-semibold transition-colors ${
                            recurrenceByDay.includes(code)
                              ? 'bg-accent text-white'
                              : 'bg-hover text-muted hover:text-primary'
                          }`}
                        >
                          {t(`editor.weekdayShort.${code.toLowerCase()}`)}
                        </button>
                      ))}
                    </div>
                  )}

                  <div className="flex items-center gap-2">
                    <span className="w-[72px] shrink-0 text-xs text-muted">{t('editor.repeatEnds')}</span>
                    <CustomSelect
                      value={recurrenceEnd}
                      onChange={(val) => handleFieldChange(setRecurrenceEnd, val as typeof recurrenceEnd)}
                      options={[
                        { value: 'never', label: t('editor.repeatEndsNever') },
                        { value: 'onDate', label: t('editor.repeatEndsOnDate') },
                        { value: 'afterCount', label: t('editor.repeatEndsAfter') }
                      ]}
                    />
                  </div>

                  {recurrenceEnd === 'onDate' && (
                    <DatePicker
                      value={recurrenceUntil}
                      onChange={(val) => handleFieldChange(setRecurrenceUntil, val)}
                      minDate={startDateStr}
                      placeholder={t('editor.endDate')}
                    />
                  )}

                  {recurrenceEnd === 'afterCount' && (
                    <div className="flex items-center gap-2">
                      <NumberInput
                        value={recurrenceCount}
                        onChange={(v) => handleFieldChange(setRecurrenceCount, Math.max(1, Math.round(v)))}
                        min={1}
                        max={999}
                      />
                      <span className="text-xs text-muted">{t('editor.repeatOccurrences')}</span>
                    </div>
                  )}
                </div>
              </FormRow>
            )}

            {recurrencePreset === 'custom' && (
              <FormRow label="" divider>
                <TextInput
                  value={customRrule}
                  onChange={(val) => handleFieldChange(setCustomRrule, val)}
                  placeholder={t('editor.customRrulePlaceholder')}
                  inputClassName="font-mono text-xs"
                  variant="boxed"
                />
              </FormRow>
            )}

            {isLunarYearly && (
              <FormRow label={t('editor.lunarDate')} divider alignTop>
                <div className="px-2.5 py-2 space-y-2 w-full">
                  <div className="text-xs text-primary">
                    {lunarSpec ? describeLunarSpec(lunarSpec) : t('editor.lunarPickDate')}
                  </div>
                  <label className="flex items-center gap-2 text-xs text-muted cursor-pointer">
                    <input
                      type="checkbox"
                      checked={lunarLeap}
                      onChange={(e) => editSchedule(setLunarLeap, e.target.checked)}
                    />
                    {t('editor.lunarLeapCheckbox')}
                  </label>
                  {lunarPreview.length > 0 && (
                    <div className="text-[11px] text-muted leading-relaxed">
                      {t('editor.lunarNext', { dates: lunarPreview.join(' · ') })}
                    </div>
                  )}
                </div>
              </FormRow>
            )}

            {isLunarYearly && isEditing && writableCalendars.length > 0 && (
              <FormRow label={t('editor.addToCalendar')} divider alignTop>
                <div className="px-2.5 py-2 space-y-2 w-full">
                  <CustomSelect
                    value={materializeTargetId || writableCalendars[0].id}
                    onChange={setMaterializeTargetId}
                    options={writableCalendars.map((c) => ({
                      value: c.id,
                      label: c.name,
                      color: c.color
                    }))}
                  />
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={handleMaterializeLunar}
                      disabled={lunarBusy}
                      className="gc-btn text-xs disabled:opacity-50"
                    >
                      {t('editor.generateThrough', { year: DateTime.local().year + 10 })}
                    </button>
                    <button
                      type="button"
                      onClick={handleDetachLunar}
                      disabled={lunarBusy}
                      className="px-2.5 py-1.5 text-xs text-today hover:opacity-80 transition-opacity cursor-pointer disabled:opacity-50"
                    >
                      {t('editor.removeSyncedCopies')}
                    </button>
                  </div>
                </div>
              </FormRow>
            )}

            {!allDay && !isLunarYearly && (
              <FormRow label={t('editor.timeZone')} divider alignTop={Boolean(startHereLabel)}>
                <div className="min-w-0">
                  <CustomSelect
                    value={tzid}
                    onChange={(val) => handleFieldChange(setTzid, val)}
                    options={timeZoneOptions}
                    searchable
                  />
                  {startHereLabel && (
                    <div className="px-2.5 pt-1 pb-0.5 text-[11px] text-muted">
                      {t('editor.timeZoneHere', { time: startHereLabel })}
                    </div>
                  )}
                </div>
              </FormRow>
            )}

            <FormRow label={t('reminders.label')} divider alignTop>
              <ReminderListField
                reminders={shownReminders}
                allDay={allDay || isLunarYearly}
                onChange={changeReminders}
                // Fills the defaults in, as they would be on a new event; the
                // event keeps them as its own list from then on.
                onUseDefault={
                  remindersEqual(shownReminders, defaultReminderList) ? undefined : () => changeReminders(defaultReminderList)
                }
              />
            </FormRow>

            {canHaveAlarm && (
              <FormRow label={t('alarm.label')} divider>
                <AlarmField alarm={alarm} onChange={changeAlarm} />
              </FormRow>
            )}

            <FormRow label={t('editor.location')} divider>
              <LocationSuggestInput
                value={location}
                onChange={(val) => handleFieldChange(setLocation, val)}
                placeholder={t('editor.locationPlaceholder')}
              />
            </FormRow>

            <FormRow label={t('editor.meetingUrl')} divider>
              <TextInput
                value={meetingUrl}
                onChange={(val) => handleFieldChange(setMeetingUrl, val)}
                placeholder={t('editor.meetingUrlPlaceholder')}
                type="url"
                prefixIcon={<LinkIcon className="h-3.5 w-3.5" />}
              />
            </FormRow>

            <FormRow label={t('editor.attendees')} divider alignTop>
              <div className="w-full space-y-1.5 py-1">
                {attendees.length > 0 && (
                  <div className="space-y-1">
                    {attendees.map((a) => (
                      <div
                        key={a.email}
                        className="flex items-center gap-2 rounded-[3px] bg-hover/60 px-2 py-1 text-xs"
                      >
                        <span
                          className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                            ATTENDEE_STATUS_DOT[a.responseStatus || 'needsAction']
                          }`}
                          title={a.responseStatus || 'needsAction'}
                        />
                        <span className="flex-1 min-w-0 truncate text-primary">
                          {a.displayName || a.email}
                          {a.isOrganizer && (
                            <span className="ml-1.5 text-[10px] text-muted">{t('editor.organizer')}</span>
                          )}
                          {a.isSelf && !a.isOrganizer && (
                            <span className="ml-1.5 text-[10px] text-muted">{t('editor.you')}</span>
                          )}
                          {a.role && (
                            <span className="ml-1.5 text-[10px] text-muted">
                              {t(
                                a.role === 'optional'
                                  ? 'editor.attendeeOptional'
                                  : a.role === 'room'
                                    ? 'editor.attendeeRoom'
                                    : 'editor.attendeeResource'
                              )}
                            </span>
                          )}
                        </span>
                        {/* A guest cannot change the guest list, only answer. */}
                        {!inviteSelf && (
                          <button
                            type="button"
                            onClick={() => handleRemoveAttendee(a.email)}
                            className="shrink-0 cursor-pointer text-muted hover:text-today transition-colors"
                          >
                            <X className="h-3 w-3" />
                          </button>
                        )}
                      </div>
                    ))}
                  </div>
                )}
                {!inviteSelf && (
                  <div className="flex items-center gap-1.5">
                    <TextInput
                      value={attendeeInput}
                      onChange={setAttendeeInput}
                      placeholder={t('editor.attendeesPlaceholder')}
                      type="email"
                      prefixIcon={<Users className="h-3.5 w-3.5" />}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault()
                          handleAddAttendee()
                        }
                      }}
                    />
                    <button
                      type="button"
                      onClick={handleAddAttendee}
                      className="gc-btn shrink-0 text-xs"
                    >
                      {t('common.add')}
                    </button>
                  </div>
                )}
              </div>
            </FormRow>

            <FormRow label={t('editor.notes')} divider alignTop>
              <TextArea
                value={notes}
                onChange={(val) => handleFieldChange(setNotes, val)}
                placeholder={t('editor.notesPlaceholder')}
                rows={3}
              />
            </FormRow>
          </div>
        </form>

        <div className="px-5 py-3 border-t border-hairline flex items-center justify-between shrink-0">
          <div className="flex items-center gap-1">
            {onSaveTemplate && (
              <button
                type="button"
                onClick={handleSaveTemplate}
                className="gc-icon-btn"
                title={t('templates.save')}
                aria-label={t('templates.save')}
              >
                {templateSaved ? <Check className="h-3.5 w-3.5 text-accent" /> : <BookmarkPlus className="h-3.5 w-3.5" />}
              </button>
            )}
            {isEditing && (
              <>
                <button
                  type="button"
                  onClick={handleShare}
                  className="flex items-center gap-1.5 px-2.5 py-1.5 text-muted hover:text-primary transition-colors text-xs cursor-pointer"
                  title={t('editor.shareTitle')}
                >
                  <Share2 className="h-3.5 w-3.5" />
                  <span>{shareSuccess ? t('editor.shareCreated') : t('editor.share')}</span>
                </button>

                <button
                  type="button"
                  onClick={deleteEvent}
                  title={t('shortcuts.hintDelete')}
                  className="flex items-center gap-1.5 px-2.5 py-1.5 text-today hover:opacity-80 transition-opacity text-xs cursor-pointer"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  <span>{t('common.delete')}</span>
                </button>
              </>
            )}
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={handleCloseAttempt}
              className="px-3 py-1.5 text-xs text-muted hover:text-primary transition-colors cursor-pointer"
            >
              {t('common.cancel')}
            </button>
            <button
              type="button"
              onClick={handleSubmit}
              title={t('shortcuts.hintSave')}
              className="gc-btn-primary px-4 py-1.5 text-xs"
              style={{ borderRadius: 'var(--radius-control)' }}
            >
              {isEditing ? t('editor.saveChanges') : t('editor.create')}
            </button>
          </div>
        </div>

        {showDiscardConfirm && (
          <div className="absolute inset-0 bg-black/70 flex items-center justify-center p-6 z-60">
            <div
              className="bg-dialog border border-hairline p-5 max-w-xs w-full"
              style={{ borderRadius: 'var(--radius-dialog)' }}
            >
              <h4 className="text-sm font-semibold text-primary mb-1.5">{t('editor.discardTitle')}</h4>
              <p className="text-xs text-muted mb-4">{t('editor.discardBody')}</p>
              <div className="flex justify-end gap-2">
                <button onClick={() => setShowDiscardConfirm(false)} className="gc-btn text-xs">
                  {t('editor.keepEditing')}
                </button>
                <button
                  onClick={() => {
                    setShowDiscardConfirm(false)
                    onClose()
                  }}
                  className="px-3 py-1.5 text-xs text-today hover:opacity-80 transition-opacity cursor-pointer font-medium"
                >
                  {t('editor.discard')}
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}

export default EventEditorDialog
