import type { ExpandedOccurrence } from '@shared/event-model'
import type { OpenedLink } from '@shared/ipc-contract'

/**
 * `xrncal:` links, which a search outside xrncal (xrnhub's) opens an event or a
 * day with:
 *
 *     xrncal://event/<uid>?at=<its start: 2026-12-16T09:00:00+11:00, or 2026-12-16 for an all-day one>
 *     xrncal://day/2026-12-16
 *
 * Any web page can open one too, so a link only ever shows something: nothing
 * here writes, and nothing is answered to whoever opened it. One that is none
 * of these brings the window up and changes nothing in it.
 */
export type AppLink = { kind: 'day'; day: string } | { kind: 'event'; uid: string; at: string | null; id?: string }

const SCHEME = /^xrncal:/i
const MAX_LINK = 4000
const MAX_UID = 255
const DAY = /^\d{4}-\d{2}-\d{2}$/
const MOMENT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/

/** The first `xrncal:` link of a command line, whatever is in it. */
export function appLinkIn(argv: string[]): string | undefined {
  return argv.find((arg) => SCHEME.test(arg))
}

/** A date that exists, in years a calendar can be paged to: 2026-02-30 is not one. */
function isDay(text: string): boolean {
  if (!DAY.test(text) || text < '1900' || text >= '2200') return false
  const at = Date.parse(`${text}T00:00:00Z`)
  return Number.isFinite(at) && new Date(at).toISOString().slice(0, 10) === text
}

function isMoment(text: string): boolean {
  return MOMENT.test(text) && isDay(text.slice(0, 10)) && Number.isFinite(Date.parse(text))
}

/** What a link asks for, or null when it is not one. */
export function readAppLink(link: string): AppLink | null {
  if (link.length > MAX_LINK) return null
  let url: URL
  let parts: string[]
  try {
    url = new URL(link)
    parts = url.pathname.split('/').slice(1).map(decodeURIComponent)
  } catch {
    return null // no address, or a stray percent sign
  }
  if (url.protocol !== 'xrncal:' || url.username || url.password || url.port || parts.length !== 1) return null
  const [name] = parts
  if (url.hostname === 'day') return isDay(name) ? { kind: 'day', day: name } : null
  if (url.hostname !== 'event' || !name || name.length > MAX_UID || CONTROL.test(name)) return null
  const at = url.searchParams.get('at')
  if (at !== null && !isDay(at) && !isMoment(at)) return null
  return { kind: 'event', uid: name, at }
}

/** The day on this computer's clock a link's `at` falls on. */
function dayOf(at: string): string {
  if (DAY.test(at)) return at
  const local = new Date(at)
  const two = (n: number): string => String(n).padStart(2, '0')
  return `${local.getFullYear()}-${two(local.getMonth() + 1)}-${two(local.getDate())}`
}

let pending: AppLink | null = null
let notifyRenderer: () => void = () => {}

export function setLinkNotifier(notify: () => void): void {
  notifyRenderer = notify
}

/**
 * Holds what a link asks for until the renderer collects it, as with .ics files
 * (opened-ics-files.ts): on a first launch it is here before the window has
 * loaded anything. The last one opened is the one wanted.
 */
export function queueLink(link: string | undefined): void {
  const asked = link ? readAppLink(link) : null
  if (asked) hold(asked)
}

/** The same for an event picked in the mini window: that row of it, on the date starting at `at`. */
export function queueEvent(event: { id: string; uid: string }, at: string): void {
  hold({ kind: 'event', uid: event.uid, at, id: event.id })
}

function hold(link: AppLink): void {
  pending = link
  notifyRenderer()
}

/**
 * The link waiting, as what to show. An event that is not here - never was, or
 * deleted since - shows the day it was on, or nothing without one.
 */
export function takeLink(
  find: (uid: string, at: string | null, id?: string) => ExpandedOccurrence | null
): OpenedLink | null {
  const link = pending
  pending = null
  if (!link) return null
  if (link.kind === 'day') return { day: link.day }
  const occurrence = find(link.uid, link.at, link.id)
  if (!occurrence) return link.at ? { day: dayOf(link.at) } : null
  // An all-day event is a floating date, kept as midnight UTC.
  return { day: occurrence.allDay ? occurrence.startUtc.slice(0, 10) : dayOf(occurrence.startUtc), occurrence }
}
