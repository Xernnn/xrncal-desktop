import type { DateTime } from 'luxon'
import type { EventReminder } from './reminders'
import { foldForMatch } from './text-fold'
import { withoutLeadingEmoji } from './title-emoji'

/**
 * Event templates: an event saved as a starting point ("Gym", 18:00 for 90
 * minutes on Health, 30 minutes' notice, at the gym) and started again from
 * the Create menu or by typing its name in a new event's title.
 *
 * Kept on this computer only, as the `eventTemplates` setting (JSON: a setting
 * holds plain values). A template holds what the editor fills in, never dates:
 * the day comes from where the new event is started.
 */
export interface EventTemplate {
  /** The title it was saved with; also what it is found by. */
  title: string
  allDay: boolean
  /** A timed event's length in minutes. */
  minutes: number
  /** An all-day event's length in days. */
  days: number
  /** A timed event's start on the clock ("18:00"), used when the new event
   *  was not started on a slot of its own. */
  startTime?: string
  calendarId?: string
  /** The event's own colour; none follows its calendar's. */
  color?: string
  location?: string
  /** The reminders it rings with; none saved means the defaults for a new event. */
  reminders?: EventReminder[]
}

/** The Create menu lists this many; typing finds any of them. */
export const MAX_EVENT_TEMPLATES = 30

const CLOCK = /^([01]\d|2[0-3]):[0-5]\d$/

function asReminders(value: unknown): EventReminder[] | undefined {
  if (!Array.isArray(value)) return undefined
  return value
    .filter((r): r is EventReminder => Boolean(r) && typeof (r as EventReminder).minutesBefore === 'number')
    .map((r) => (r.method === 'email' ? { minutesBefore: r.minutesBefore, method: 'email' as const } : { minutesBefore: r.minutesBefore }))
}

function asTemplate(item: unknown): EventTemplate | null {
  if (!item || typeof item !== 'object') return null
  const v = item as Record<string, unknown>
  if (typeof v.title !== 'string' || !v.title.trim()) return null
  const allDay = v.allDay === true
  const minutes = typeof v.minutes === 'number' && v.minutes > 0 ? Math.round(v.minutes) : 60
  const days = typeof v.days === 'number' && v.days >= 1 ? Math.round(v.days) : 1
  const template: EventTemplate = { title: v.title.trim(), allDay, minutes, days }
  if (typeof v.startTime === 'string' && CLOCK.test(v.startTime)) template.startTime = v.startTime
  if (typeof v.calendarId === 'string' && v.calendarId) template.calendarId = v.calendarId
  if (typeof v.color === 'string' && v.color) template.color = v.color
  if (typeof v.location === 'string' && v.location.trim()) template.location = v.location.trim()
  const reminders = asReminders(v.reminders)
  if (reminders) template.reminders = reminders
  return template
}

/** The templates in a stored setting; anything that is not one is left out. */
export function parseEventTemplates(raw: string | null | undefined): EventTemplate[] {
  if (!raw) return []
  try {
    const value: unknown = JSON.parse(raw)
    return Array.isArray(value) ? value.map(asTemplate).filter((t): t is EventTemplate => t !== null) : []
  } catch {
    return []
  }
}

export function serializeEventTemplates(templates: EventTemplate[]): string {
  return templates.length === 0 ? '' : JSON.stringify(templates)
}

const key = (title: string): string => foldForMatch(withoutLeadingEmoji(title))

/**
 * The templates with `template` saved first. One of the same title (whatever
 * its accents, capitals or emoji) is replaced; past the limit the oldest go.
 */
export function saveEventTemplate(templates: EventTemplate[], template: EventTemplate): EventTemplate[] {
  const rest = templates.filter((t) => key(t.title) !== key(template.title))
  return [template, ...rest].slice(0, MAX_EVENT_TEMPLATES)
}

export function removeEventTemplate(templates: EventTemplate[], index: number): EventTemplate[] {
  return templates.filter((_, i) => i !== index)
}

/**
 * The templates a typed title finds: each word typed starts a word of the
 * template's title ("gy" finds "🏋️ Gym", "hop nhom" finds "Họp nhóm"), those
 * whose title starts with what was typed first. Not one whose title is
 * already the title, exactly - picked, or opened from the Create menu - which
 * would only offer itself again.
 */
export function matchEventTemplates(templates: EventTemplate[], typed: string, limit = 3): EventTemplate[] {
  const query = key(typed)
  if (!query) return []
  const words = query.split(' ')
  const scored = templates
    .filter((template) => template.title !== typed.trim())
    .map((template, index) => {
      const title = key(template.title)
      const titleWords = title.split(' ')
      const found = words.every((w) => titleWords.some((tw) => tw.startsWith(w)))
      return found ? { template, index, starts: title.startsWith(query) ? 0 : 1 } : null
    })
    .filter((m): m is { template: EventTemplate; index: number; starts: number } => m !== null)
    .sort((a, b) => a.starts - b.starts || a.index - b.index)
  return scored.slice(0, limit).map((m) => m.template)
}

/** What a template is made from: the editor's form as it will be saved. */
export interface TemplateSource {
  title: string
  allDay: boolean
  start: DateTime
  end: DateTime
  calendarId: string
  color: string
  location: string
  reminders: EventReminder[]
}

/** `time` on the clock: its date and time as written, whatever its zone. */
const onTheClock = (time: DateTime): DateTime => time.setZone('utc', { keepLocalTime: true })

export function templateFromEvent(source: TemplateSource): EventTemplate {
  const template: EventTemplate = {
    title: source.title.trim(),
    allDay: source.allDay,
    minutes: source.allDay
      ? 60
      : Math.max(1, Math.round(onTheClock(source.end).diff(onTheClock(source.start), 'minutes').minutes)),
    days: source.allDay
      ? Math.max(1, Math.round(source.end.startOf('day').diff(source.start.startOf('day'), 'days').days) + 1)
      : 1,
    reminders: source.reminders
  }
  if (!source.allDay) template.startTime = source.start.toFormat('HH:mm')
  if (source.calendarId) template.calendarId = source.calendarId
  if (source.color) template.color = source.color
  if (source.location.trim()) template.location = source.location.trim()
  return template
}

/**
 * When an event started from `template` is: on `day`, at the template's time
 * unless `keepClock` (it was started on a slot, whose time stands), and as
 * long as the template. All-day: the start's date, and `days` dates on.
 *
 * The length is counted on the clock, as on the phone, not as time that
 * passes: "Sleep" at 22:00 for 480 minutes ends at 06:00 on the night the
 * clocks go forward too, not at 07:00.
 */
export function templateTimes(
  template: EventTemplate,
  day: DateTime,
  keepClock: boolean
): { start: DateTime; end: DateTime; allDay: boolean } {
  if (template.allDay) {
    const start = day.startOf('day')
    return { start, end: start.plus({ days: template.days - 1 }), allDay: true }
  }
  let start = day
  if (!keepClock && template.startTime) {
    const [hour, minute] = template.startTime.split(':').map(Number)
    start = day.set({ hour, minute, second: 0, millisecond: 0 })
  }
  const end = onTheClock(start).plus({ minutes: template.minutes }).setZone(start.zone, { keepLocalTime: true })
  return { start, end, allDay: false }
}
