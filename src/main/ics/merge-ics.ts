import ICAL from 'ical.js'
import type { AttendeeResponseStatus } from '@shared/event-model'
import { ALARM_PROPERTY } from '@shared/event-alarm'
import { normalizeReminders, type EventReminder } from '@shared/reminders'
import { seriesEndMs } from '@shared/series-update'
import { alarmAsReminder, hasNoRules, unreadZoneInstant } from './parse-ics'
import { isAddable, readCalendar } from './read-calendar'

/**
 * Carrying what the server's copy of an event holds, and xrncal does not model,
 * into an edit made here.
 *
 * A CalDAV push replaces the whole resource, and generateIcs() writes only the
 * fields this app models. Everything else another client had put there -
 * categories, attachments, the private and free/busy flags, an alarm at a fixed
 * time or after the end, an email alarm, its own X- properties - was erased by
 * any edit here, and the series was re-anchored in UTC, so a weekly 09:00 in a
 * zone with summer time moved by an hour twice a year. The generated copy stays
 * the authority for what xrncal owns; the server's copy supplies the rest.
 * (generateIcs() now writes the event's own zone as well; reanchor() is for a
 * copy written in UTC - an event whose zone is UTC or unknown.)
 */

export interface ServerCopyOptions {
  /** The event's zone. When the server's copy was anchored in it, the times go back in that zone. */
  tzid?: string
  /** The reminders the generated copy was written from. */
  reminders?: readonly EventReminder[]
  /** The alarm is known here, so the generated copy decides it - none included. Else the server's stays. */
  alarmKnown?: boolean
  /** The guest list was never read here and so was not sent: the server's stays. */
  keepAttendees?: boolean
}

/** Decided by the generated copy; the server's are dropped. */
const OWNED = new Set([
  'uid',
  'dtstamp',
  'dtstart',
  'dtend',
  'duration',
  'summary',
  'description',
  'location',
  'url',
  'color',
  'rrule',
  'exdate',
  'recurrence-id',
  'attendee',
  'organizer',
  'sequence',
  'last-modified'
])

/** Kept only while what they elaborate is unchanged: the notes' HTML twin, a place's map pin. */
const TIED: Record<string, string> = {
  'x-alt-desc': 'description',
  'x-apple-structured-location': 'location',
  geo: 'location'
}

/** Guest parameters the generated line decides, or that only a server may set. */
const OWNED_PARAMS = new Set(['cn', 'cutype', 'role', 'partstat', 'schedule-status'])

const TIMING = ['dtstart', 'dtend', 'recurrence-id', 'exdate']

export function mergeServerCopy(generated: string, serverCopy: string, options: ServerCopyOptions = {}): string {
  const out = readCalendar(generated)
  const src = readCalendar(serverCopy)
  // A resource in a calendar collection must not carry METHOD (RFC 4791 4.1).
  out.removeAllProperties('method')

  // A block with no rules in it is no definition: ical.js reads it as UTC, and
  // put in place of the generated one it had every reader take the event's
  // times as UTC. The generated block stays then, and nothing is anchored to it.
  const zones = new Map<string, ICAL.Component>()
  for (const vtz of src.getAllSubcomponents('vtimezone')) {
    const id = vtz.getFirstPropertyValue('tzid')
    if (typeof id === 'string' && !hasNoRules(vtz)) zones.set(id, vtz)
  }

  const events = out.getAllSubcomponents('vevent')
  const uid = events[0]?.getFirstPropertyValue('uid')
  const srcEvents = src.getAllSubcomponents('vevent').filter((e) => e.getFirstPropertyValue('uid') === uid)
  const anchorId = srcEvents.find((e) => !e.hasProperty('recurrence-id'))?.getFirstProperty('dtstart')?.getParameter('tzid')
  const anchor =
    typeof anchorId === 'string' && anchorId === options.tzid && zones.has(anchorId)
      ? ICAL.Timezone.fromData({ component: zones.get(anchorId), tzid: anchorId })
      : undefined

  for (const ev of events) {
    const counterpart = srcEvents.find((s) => sameOccurrence(s, ev))
    if (counterpart) carryOver(ev, counterpart, options)
    if (anchor) reanchor(ev, anchor)
  }

  // Every zone a time now names needs its VTIMEZONE, ahead of the events. One
  // the server's copy defines keeps that definition - other clients wrote the
  // series against it - and replaces the generated one; the rest stay generated.
  const named = new Set<string>()
  for (const ev of events) collectZoneIds(ev, named)
  for (const vtz of out.getAllSubcomponents('vtimezone')) {
    const id = vtz.getFirstPropertyValue('tzid')
    if (typeof id !== 'string' || zones.has(id) || !named.has(id)) out.removeSubcomponent(vtz)
  }
  const needed = [...named].filter((id) => zones.has(id))
  if (needed.length > 0) {
    for (const ev of events) out.removeSubcomponent(ev)
    for (const id of needed) out.addSubcomponent(cloneComponent(zones.get(id)!))
    for (const ev of events) out.addSubcomponent(ev)
  }

  return out.toString()
}

/** One date's part in answerOccurrences. */
export interface OccurrenceAnswer {
  /** Its RECURRENCE-ID as stored: a UTC instant, or UTC midnight for a date. */
  recurrenceId: string
  /** Taken off the calendar here. */
  removed: boolean
  /** The account's own address in the guest list, and its answer. */
  selfEmail?: string
  response?: AttendeeResponseStatus
}

const PARTSTAT: Record<AttendeeResponseStatus, string> = {
  accepted: 'ACCEPTED',
  declined: 'DECLINED',
  tentative: 'TENTATIVE',
  needsAction: 'NEEDS-ACTION'
}

/**
 * The server's copy of a resource holding only dates of someone else's series
 * (an invitation to them), with this account's answers written in and the
 * dates it removed taken out. `ics` is null when no date is left, `changed`
 * false when there was nothing to write. Nothing else is touched: the
 * resource is the organizer's, and a guest only answers - generateIcs() would
 * have written a plain event, with no RECURRENCE-ID, over it.
 */
export function answerOccurrences(
  serverCopy: string,
  answers: readonly OccurrenceAnswer[]
): { ics: string | null; changed: boolean } {
  const root = readCalendar(serverCopy)
  let changed = false
  for (const answer of answers) {
    const ev = root
      .getAllSubcomponents('vevent')
      .find((v) => sameRecurrence(v.getFirstPropertyValue('recurrence-id'), answer.recurrenceId))
    if (!ev) continue
    if (answer.removed) {
      root.removeSubcomponent(ev)
      changed = true
      continue
    }
    const self = answer.selfEmail?.trim().toLowerCase()
    const partstat = answer.response ? PARTSTAT[answer.response] : undefined
    if (!self || !partstat) continue
    for (const prop of ev.getAllProperties('attendee')) {
      if (addressOf(prop) !== self) continue
      if (String(prop.getParameter('partstat') ?? '').toUpperCase() === partstat) continue
      prop.setParameter('partstat', partstat)
      changed = true
    }
  }
  return { ics: root.getAllSubcomponents('vevent').length > 0 ? root.toString() : null, changed }
}

/**
 * A resource without its series' changed dates past the series' end, or null
 * when it has none: no series, one that runs on or ends with a COUNT, or no
 * changed date after its UNTIL. Nothing else in it is touched.
 *
 * Until 1.2.4 a series ended here ("delete this and following", or an end
 * date picked in the editor) was pushed with every changed date it had kept,
 * those after the end included. Such a date is no date of the series; the
 * phone showed each as an event of its own. The end is read as generateIcs()
 * reads it when it leaves them out (seriesEndMs), so what is taken out here
 * is what a push from here no longer sends.
 */
export function withoutChangesPastEnd(ics: string): string | null {
  const root = readCalendar(ics)
  const events = root.getAllSubcomponents('vevent')
  const series = events.find((e) => !e.hasProperty('recurrence-id'))
  const rule = series?.getFirstPropertyValue('rrule')
  if (!series || !rule) return null
  const start = series.getFirstPropertyValue('dtstart')
  const endMs = seriesEndMs(String(rule), start instanceof ICAL.Time && start.isDate)
  if (endMs === null) return null
  const uid = series.getFirstPropertyValue('uid')
  const past = events.filter(
    (e) => e !== series && e.getFirstPropertyValue('uid') === uid && occurrenceMs(e.getFirstPropertyValue('recurrence-id')) > endMs
  )
  if (past.length === 0) return null
  for (const e of past) root.removeSubcomponent(e)
  return root.toString()
}

/** The moment a RECURRENCE-ID stands for, as the pull stores it: a date at UTC midnight. NaN for anything else. */
function occurrenceMs(value: unknown): number {
  if (!(value instanceof ICAL.Time)) return NaN
  return value.isDate ? Date.UTC(value.year, value.month - 1, value.day) : Number(instantOf(value))
}

function sameRecurrence(value: unknown, iso: string): boolean {
  if (!(value instanceof ICAL.Time)) return false
  return value.isDate ? value.toString() === iso.slice(0, 10) : instantOf(value) === String(Date.parse(iso))
}

function carryOver(ev: ICAL.Component, src: ICAL.Component, options: ServerCopyOptions): void {
  const decided = new Set(ev.getAllProperties().map((p) => p.name))
  for (const prop of src.getAllProperties()) {
    if (OWNED.has(prop.name) || decided.has(prop.name)) continue
    if (options.alarmKnown && prop.name === ALARM_PROPERTY.toLowerCase()) continue
    const tiedTo = TIED[prop.name]
    if (tiedTo && textOf(ev, tiedTo) !== textOf(src, tiedTo)) continue
    ev.addProperty(cloneProperty(prop))
  }

  carryGuests(ev, src, Boolean(options.keepAttendees))

  // Scheduling servers tell guests about a change only when SEQUENCE goes up.
  const sequence = (Number(src.getFirstPropertyValue('sequence')) || 0) + (timingOf(ev) === timingOf(src) ? 0 : 1)
  if (sequence > 0) ev.updatePropertyWithValue('sequence', sequence)
  ev.updatePropertyWithValue('last-modified', ICAL.Time.fromJSDate(new Date(), true))

  mergeAlarms(ev, src, options.reminders)
}

function carryGuests(ev: ICAL.Component, src: ICAL.Component, keep: boolean): void {
  const generated = [...ev.getAllProperties('organizer'), ...ev.getAllProperties('attendee')]
  if (generated.length === 0) {
    if (keep) {
      for (const p of [...src.getAllProperties('organizer'), ...src.getAllProperties('attendee')]) {
        ev.addProperty(cloneProperty(p))
      }
    }
    return
  }
  // The generated line has the address, name, role and answer; the server's may
  // also carry RSVP, delegation, a guest count and the like.
  for (const p of generated) {
    const twin = src.getAllProperties(p.name).find((s) => addressOf(s) === addressOf(p))
    if (!twin) continue
    const params = (twin.toJSON() as unknown[])[1] as Record<string, unknown>
    for (const [name, value] of Object.entries(params)) {
      if (OWNED_PARAMS.has(name) || p.getParameter(name) !== undefined) continue
      p.setParameter(name, value as string)
    }
  }
}

/**
 * Each reminder keeps the server's alarm for it when there is one - its sound,
 * its email address - and alarms this app cannot express ride along untouched.
 * A reminder removed here takes its alarm with it.
 */
function mergeAlarms(ev: ICAL.Component, src: ICAL.Component, reminders: readonly EventReminder[] | undefined): void {
  const generated = ev.getAllSubcomponents('valarm')
  const serverAlarms = src.getAllSubcomponents('valarm')
  const result = serverAlarms.filter((a) => !alarmAsReminder(a)).map(cloneComponent)
  const used = new Set<ICAL.Component>()

  for (const r of normalizeReminders(reminders ?? [])) {
    const theirs = serverAlarms.find((a) => !used.has(a) && sameReminder(alarmAsReminder(a), r))
    const ours = theirs ? undefined : generated.find((a) => !used.has(a) && sameReminder(alarmAsReminder(a), r))
    const pick = theirs ?? ours
    if (!pick) continue
    used.add(pick)
    result.push(cloneComponent(pick))
  }

  ev.removeAllSubcomponents('valarm')
  for (const alarm of result) ev.addSubcomponent(alarm)
}

function sameReminder(a: EventReminder | null, b: EventReminder): boolean {
  return Boolean(a) && a!.minutesBefore === b.minutesBefore && (a!.method ?? null) === (b.method ?? null)
}

/** Put the generated UTC times in the zone the server's copy was anchored in. */
function reanchor(ev: ICAL.Component, zone: ICAL.Timezone): void {
  for (const name of TIMING) {
    for (const prop of ev.getAllProperties(name)) {
      const values = prop.getValues() as unknown[]
      const utc = values.every(
        (v) => v instanceof ICAL.Time && !v.isDate && v.zone === ICAL.Timezone.utcTimezone
      )
      if (!utc || values.length === 0) continue
      const zoned = (values as ICAL.Time[]).map((v) => v.convertToZone(zone))
      if (prop.isMultiValue) prop.setValues(zoned)
      else prop.setValue(zoned[0])
      prop.setParameter('tzid', zone.tzid)
    }
  }
}

function sameOccurrence(a: ICAL.Component, b: ICAL.Component): boolean {
  const ra = a.getFirstPropertyValue('recurrence-id')
  const rb = b.getFirstPropertyValue('recurrence-id')
  if (!ra || !rb) return !ra && !rb
  return instantOf(ra) === instantOf(rb)
}

/** When a start, end or exception date falls, comparable across zones. */
function instantOf(value: unknown): string {
  if (!(value instanceof ICAL.Time)) return String(value)
  if (value.isDate) return value.toString()
  // A zone the file left out or gave no rules is read by its name, as the pull reads it.
  const zoned = unreadZoneInstant(value)
  if (zoned?.isValid) return String(zoned.toMillis())
  return String(value.toUnixTime() * 1000)
}

/** Start, end, rule and exceptions: what a guest has to be told about when it changes. */
function timingOf(c: ICAL.Component): string {
  const start = c.getFirstPropertyValue('dtstart')
  let end: unknown = c.getFirstPropertyValue('dtend')
  const duration = c.getFirstPropertyValue('duration')
  if (!end && start instanceof ICAL.Time && duration instanceof ICAL.Duration && isAddable(duration)) {
    const e = start.clone()
    e.addDuration(duration)
    end = e
  }
  const exdates = c
    .getAllProperties('exdate')
    .flatMap((p) => p.getValues())
    .map(instantOf)
    .sort()
  return [instantOf(start), instantOf(end), String(c.getFirstPropertyValue('rrule') ?? ''), ...exdates].join('|')
}

function collectZoneIds(c: ICAL.Component, into: Set<string>): void {
  for (const p of c.getAllProperties()) {
    const tzid = p.getParameter('tzid')
    if (typeof tzid === 'string') into.add(tzid)
  }
  for (const sub of c.getAllSubcomponents()) collectZoneIds(sub, into)
}

function textOf(c: ICAL.Component, name: string): string {
  return String(c.getFirstPropertyValue(name) ?? '')
}

function addressOf(p: ICAL.Property): string {
  return String(p.getFirstValue() ?? '')
    .trim()
    .replace(/^mailto:/i, '')
    .toLowerCase()
}

function cloneProperty(p: ICAL.Property): ICAL.Property {
  return new ICAL.Property(structuredClone(p.toJSON()))
}

function cloneComponent(c: ICAL.Component): ICAL.Component {
  return new ICAL.Component(structuredClone(c.toJSON()))
}
