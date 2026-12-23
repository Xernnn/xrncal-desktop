import { parseTemplate, templateKey, MAX_EVENT_TEMPLATES, type EventTemplate } from './event-templates'

/**
 * The event templates as this computer and the phone share them: one text, kept
 * by the CalDAV server as a property of the calendar home. xrncal-android's
 * TemplateSync.kt reads and writes the same text; tests/template-sync.test.ts
 * and its TemplateSyncTest hold the same samples.
 *
 * The first line is the version. Every other line is one template, its fields
 * each followed by `|`: key, when it was saved (ms), title, all-day (1 or 0),
 * minutes, days, start time, calendar (its path on the server), colour, place,
 * reminders ("30,10e", an `e` for an email one; "-" when it saved none). A
 * deleted template leaves its key and the time it went, so the other device
 * deletes it too instead of bringing it back. All of it is plain ASCII: any
 * other character, and those XML or this format give a meaning, is \uXXXX.
 *
 * Every device merges what the server holds into its own list and keeps the
 * result, so nothing depends on the server's copy surviving: a write lost to
 * another device's, or a server that forgot it, is put right by the next sync.
 */
export interface KeptTemplate {
  key: string
  /** When it was saved or deleted here or there, in ms. */
  at: number
  /** Null: deleted. */
  template: EventTemplate | null
}

const VERSION = '1'
/** Deleted templates remembered, the latest ones: enough for any device to hear of them. */
const MAX_DELETED = 100

const CLOCK = /^([01]\d|2[0-3]):[0-5]\d$/
const COLOR = /^#[0-9a-f]{6}$/
const COUNT = /^\d{1,7}$/
const TIME_MS = /^\d{1,15}$/
const REMINDER = /^(-?\d{1,7})(e?)$/

export const escapeField = (text: string): string =>
  text.replace(/[^\x20-\x7e]|[\\|<>&]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)

export const unescapeField = (text: string): string =>
  text.replace(/\\u([0-9a-f]{4})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)))

/** The scheme and host of the account's server, as its calendars' ids begin. */
export function serverOrigin(accountUrl: string): string {
  return new URL(accountUrl).origin
}

/** One template as its line. A calendar that is not on this server stays out: it means nothing elsewhere. */
function lineOf(kept: KeptTemplate, origin: string): string {
  const t = kept.template
  if (!t) return `${escapeField(kept.key)}|${kept.at}|`
  const color = (t.color ?? '').toLowerCase()
  const fields = [
    kept.key,
    String(kept.at),
    t.title,
    t.allDay ? '1' : '0',
    String(t.minutes),
    String(t.days),
    t.startTime ?? '',
    t.calendarId?.startsWith(`${origin}/`) ? t.calendarId.slice(origin.length) : '',
    COLOR.test(color) ? color : '',
    t.location ?? '',
    t.reminders ? t.reminders.map((r) => `${r.minutesBefore}${r.method === 'email' ? 'e' : ''}`).join(',') : '-'
  ]
  return fields.map((f) => `${escapeField(f)}|`).join('')
}

function fromLine(line: string, origin: string): KeptTemplate | null {
  const f = line.split('|').map(unescapeField)
  if (!f[0] || !TIME_MS.test(f[1] ?? '')) return null
  const kept = { key: f[0], at: Number(f[1]) }
  // The last `|` leaves an empty piece after it.
  if (f.length === 3) return { ...kept, template: null }
  if (f.length < 12) return null
  const [title, allDay, minutes, days, startTime, calendar, color, location, reminders] = f.slice(2)
  if (!title.trim() || !COUNT.test(minutes) || !COUNT.test(days) || Number(days) < 1) return null
  const template: EventTemplate = { title: title.trim(), allDay: allDay === '1', minutes: Number(minutes), days: Number(days) }
  if (CLOCK.test(startTime)) template.startTime = startTime
  if (calendar.startsWith('/')) template.calendarId = origin + calendar
  if (COLOR.test(color)) template.color = color
  if (location.trim()) template.location = location.trim()
  if (reminders !== '-') {
    const list = reminders.split(',').filter(Boolean).map((r) => REMINDER.exec(r))
    if (list.some((r) => !r)) return null
    template.reminders = list.map((r) =>
      r![2] ? { minutesBefore: Number(r![1]), method: 'email' as const } : { minutesBefore: Number(r![1]) }
    )
  }
  return { ...kept, template }
}

/** Newest first, no more than are kept: the same list in the same order on every device. */
function tidy(list: KeptTemplate[]): KeptTemplate[] {
  const sorted = [...list].sort((a, b) => b.at - a.at || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
  let live = 0
  let deleted = 0
  return sorted.filter((k) => (k.template ? ++live <= MAX_EVENT_TEMPLATES : ++deleted <= MAX_DELETED))
}

export function writeShared(list: KeptTemplate[], origin: string): string {
  return [VERSION, ...tidy(list).map((k) => lineOf(k, origin))].join('\n')
}

/**
 * What a server's text holds; a line that can't be read is left out. Null when
 * a later version wrote it: that is neither read nor written over.
 */
export function readShared(text: string | undefined, origin: string): KeptTemplate[] | null {
  if (!text?.trim()) return []
  const [version, ...lines] = text.trim().split('\n')
  if (version.trim() !== VERSION) return null
  return lines.map((l) => fromLine(l.trim(), origin)).filter((k): k is KeptTemplate => k !== null)
}

/** Each template as whoever saved or deleted it last left it. Two at one time: the same one everywhere. */
export function mergeKept(here: KeptTemplate[], there: KeptTemplate[], origin: string): KeptTemplate[] {
  const byKey = new Map(here.map((k) => [k.key, k]))
  for (const k of there) {
    const mine = byKey.get(k.key)
    if (!mine || k.at > mine.at || (k.at === mine.at && lineOf(k, origin) > lineOf(mine, origin))) byKey.set(k.key, k)
  }
  return tidy([...byKey.values()])
}

/** `template` saved now, in place of one with its title. Later than that one whatever this clock says. */
export function keepTemplate(list: KeptTemplate[], template: EventTemplate, now: number): KeptTemplate[] {
  const key = templateKey(template.title)
  const before = list.find((k) => k.key === key)
  return tidy([{ key, at: Math.max(now, (before?.at ?? 0) + 1), template }, ...list.filter((k) => k.key !== key)])
}

/** The template titled `title` deleted now. */
export function dropTemplate(list: KeptTemplate[], title: string, now: number): KeptTemplate[] {
  return tidy(list.map((k) => (k.template?.title === title ? { key: k.key, at: Math.max(now, k.at + 1), template: null } : k)))
}

/**
 * The list as the `eventTemplates` setting holds it. Those saved before they
 * were shared have no time: they count as the oldest, in the order they were in.
 */
export function parseKept(raw: string | null | undefined): KeptTemplate[] {
  let items: unknown
  try {
    items = JSON.parse(raw || '[]')
  } catch {
    return []
  }
  if (!Array.isArray(items)) return []
  const kept = items.map((item: unknown, index): KeptTemplate | null => {
    const v = (item ?? {}) as Record<string, unknown>
    const at = typeof v.at === 'number' && v.at >= 0 ? v.at : items.length - index
    if (v.gone === true) return typeof v.key === 'string' && v.key ? { key: v.key, at, template: null } : null
    const template = parseTemplate(item)
    return template && { key: typeof v.key === 'string' && v.key ? v.key : templateKey(template.title), at, template }
  })
  return kept.filter((k): k is KeptTemplate => k !== null)
}

export function serializeKept(list: KeptTemplate[]): string {
  if (list.length === 0) return ''
  return JSON.stringify(list.map((k) => (k.template ? { ...k.template, key: k.key, at: k.at } : { key: k.key, at: k.at, gone: true })))
}
