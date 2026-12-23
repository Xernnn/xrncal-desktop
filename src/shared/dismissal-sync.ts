import { escapeField, unescapeField } from './template-sync'

/**
 * The reminders dismissed on this computer and on the phone, as the two share
 * them: one text, kept by the CalDAV server as a property of the calendar home
 * beside the event templates (template-sync.ts), in the same writing.
 * xrncal-android's DismissalSync.kt reads and writes the same text;
 * tests/dismissal-sync.test.ts and its DismissalSyncTest hold the same samples.
 *
 * The first line is the version. Every other line is one date of one event,
 * its fields each followed by `|`: the event's UID, when that date starts now
 * (dismissalStart), and when it was dismissed (ms).
 *
 * A dismissal settles every reminder of its date that was due by then, and
 * none due later: "1 day before" dismissed on the phone leaves "10 minutes
 * before" to ring here. An event moved has another start, so it rings again.
 *
 * As with the templates, every device merges what the server holds into its
 * own list and keeps the result, so a write lost to another device's is put
 * right by the next sync.
 */
export interface Dismissal {
  uid: string
  start: string
  /** When it was dismissed, in ms. */
  at: number
}

const VERSION = '1'
/** Forgotten once its start and its dismissal are both this long past: no reminder of it can still ring. */
const KEPT_MS = 3 * 24 * 60 * 60_000
/** No more than these, the latest dismissed. */
const MAX_KEPT = 300

const TIME_MS = /^\d{1,15}$/
const DAY = /^\d{4}(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])$/

/**
 * A date's start as the devices name it: a timed one's moment in ms, an
 * all-day one's day (`YYYYMMDD`), which is no single moment - the devices can
 * be in different zones.
 */
export function dismissalStart(startUtc: string, allDay: boolean): string {
  return allDay ? startUtc.slice(0, 10).replace(/-/g, '') : String(Date.parse(startUtc))
}

const isStart = (start: string): boolean => (start.length === 8 ? DAY.test(start) : TIME_MS.test(start))

function startMs(start: string): number {
  if (start.length !== 8) return Number(start)
  return Date.UTC(Number(start.slice(0, 4)), Number(start.slice(4, 6)) - 1, Number(start.slice(6)))
}

/** One name for a date of an event. A start holds no `|`, so no two share one. */
export const dismissalKey = (d: { uid: string; start: string }): string => `${d.start}|${d.uid}`

export function writeDismissals(list: readonly Dismissal[]): string {
  return [VERSION, ...list.map((d) => `${escapeField(d.uid)}|${d.start}|${d.at}|`)].join('\n')
}

/**
 * What a server's text holds; a line that cannot be read is left out. Null
 * when a later version wrote it: that is neither read nor written over.
 */
export function readDismissals(text: string | undefined): Dismissal[] | null {
  const [version, ...lines] = (text ?? '').trim().split(/\r\n|\n|\r/)
  if (!version) return []
  if (version.trim() !== VERSION) return null
  return lines.flatMap((line) => {
    const [uid, start, at] = line.split('|').map(unescapeField)
    return uid && isStart(start ?? '') && TIME_MS.test(at ?? '') ? [{ uid, start, at: Number(at) }] : []
  })
}

/** Each date once, dismissed when it last was, the latest first: the same order on every device. */
export function mergeDismissals(...lists: (readonly Dismissal[])[]): Dismissal[] {
  const byKey = new Map<string, Dismissal>()
  for (const d of lists.flat()) {
    const known = byKey.get(dismissalKey(d))
    if (!known || d.at > known.at) byKey.set(dismissalKey(d), d)
  }
  return [...byKey.values()].sort(
    (a, b) => b.at - a.at || (a.uid < b.uid ? -1 : a.uid > b.uid ? 1 : a.start < b.start ? -1 : a.start > b.start ? 1 : 0)
  )
}

const worthKeeping = (list: readonly Dismissal[], now: number): Dismissal[] =>
  list.filter((d) => Math.max(startMs(d.start), d.at) >= now - KEPT_MS)

/** `list` with the date of `uid` starting at `start` dismissed at `at`. */
export function addDismissal(list: readonly Dismissal[], uid: string, start: string, at: number, max = MAX_KEPT): Dismissal[] {
  return worthKeeping(mergeDismissals(list, [{ uid, start, at }]), at).slice(0, max)
}

/**
 * What to keep here once the server's list has come in, and what the server
 * should hold instead of it, or null.
 *
 * It is written only when it lacks something of this device's that is still
 * worth keeping, never merely to be rid of old ones: two devices whose clocks
 * differ do not agree on what is old, and would take out and put back the same
 * ones without end. For the same reason what is lacking is judged beside
 * everything the server holds, old ones too: one that a full list has no room
 * for is not lacking.
 */
export function exchangeDismissals(
  here: readonly Dismissal[],
  there: readonly Dismissal[],
  now: number,
  max = MAX_KEPT
): { kept: Dismissal[]; wanted: string | null } {
  const own = worthKeeping(here, now)
  const held = mergeDismissals(there, own).slice(0, max)
  const onServer = new Map(mergeDismissals(there).map((d) => [dismissalKey(d), d.at]))
  const lacking = held.some((d) => (onServer.get(dismissalKey(d)) ?? -1) < d.at)
  return {
    kept: worthKeeping(mergeDismissals(there, own), now).slice(0, max),
    wanted: lacking ? writeDismissals(worthKeeping(held, now)) : null
  }
}
