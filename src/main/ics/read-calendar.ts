import ICAL from 'ical.js'

/**
 * An iCalendar file as ical.js's tree, safe to ask for its times.
 *
 * ical.js sets no limit on what a file may cost it, and a file is anyone's: an
 * invitation, a feed, a resource another client wrote. Under 500 bytes were
 * enough to hang the main process for good - a time zone changing every second
 * since 1601 (FREQ=SECONDLY), an event lasting 999,999,999 weeks - and a feed
 * hung it again at every launch, as it was never done being read.
 */
export function readCalendar(ics: string): ICAL.Component {
  refuseEndlessParameters(ics)
  const parsed = ICAL.parse(ics)
  const root = new ICAL.Component(Array.isArray(parsed[0]) ? asOneCalendar(parsed) : parsed)
  prepareZones(root)
  return root
}

/**
 * A file may hold several calendars one after another (RFC 5545 3.4), as
 * exports put together from more than one do. ical.js gives those as a list,
 * which is no component: reading it failed the whole file. What they hold,
 * under the first one's name.
 */
function asOneCalendar(calendars: [string, unknown[], unknown[]][]): unknown[] {
  return ['vcalendar', calendars[0][1], calendars.filter(([name]) => name === 'vcalendar').flatMap(([, , held]) => held)]
}

/**
 * The names and parameters of one line, before its value. ical.js looks for
 * the end of them all at each one, so its time goes with the square of their
 * length: 400,000 of them took it over 15 s. Real ones run to a few hundred
 * characters; the longest, Apple's map handles, to some thousands.
 */
const MAX_PARAMETERS_LENGTH = 64 * 1024

function refuseEndlessParameters(ics: string): void {
  if (ics.length <= MAX_PARAMETERS_LENGTH) return
  // A line goes on where the next starts with a space.
  for (const line of ics.split(/\r?\n(?![ \t])/)) {
    if (line.length <= MAX_PARAMETERS_LENGTH) continue
    let quoted = false
    for (let i = 0; i < line.length; i++) {
      if (line[i] === '"') quoted = !quoted
      else if (line[i] === ':' && !quoted) break
      if (i >= MAX_PARAMETERS_LENGTH) throw new Error('A line has too many parameters')
    }
  }
}

/** A thousand years: past any event, and nothing to count out. */
const MAX_DURATION_SECONDS = 1000 * 366 * 86_400

/** Whether ical.js can add this to a time: it counts months one by one to where it ends. */
export function isAddable(duration: ICAL.Duration): boolean {
  return Math.abs(duration.toSeconds()) <= MAX_DURATION_SECONDS
}

/**
 * Zones already worked out, by their VTIMEZONE's text. ical.js lists every
 * change of a zone from its first year on before it reads one time in it, and
 * a CalDAV pull reads each event as a file of its own: with Outlook's zones,
 * whose rules start in 1601, that was 17 ms for every event, and 2.8 ms with
 * those that start in 1970.
 */
const knownZones = new Map<string, ICAL.Timezone>()
const KNOWN_ZONES_KEPT = 100
const MAX_KNOWN_ZONE_LENGTH = 16 * 1024

/** The years of yearly changes one file's zones may take to list: a hundred
 *  of Outlook's zones, or about 2 s. */
const MAX_ZONE_YEARS = 100_000
/** How far ical.js lists them, near enough. */
const LISTED_TO_YEAR = 2040

/**
 * Give the file its zones, worked out before where one like it was. A zone
 * that would take too long to list is taken out: its times are then read by its
 * name, as they are when a file leaves the definition out (unreadZoneInstant).
 */
function prepareZones(root: ICAL.Component): void {
  // Where ical.js keeps the zones of a file it has read a time of. Its types
  // hide it, but it has no other door for a zone that is worked out already.
  const zones = (root as unknown as { _timezoneCache: Map<string, ICAL.Timezone> | null })._timezoneCache
  if (!zones) return
  let yearsLeft = MAX_ZONE_YEARS
  for (const vtimezone of root.getAllSubcomponents('vtimezone')) {
    const tzid = vtimezone.getFirstPropertyValue('tzid')
    if (typeof tzid === 'string' && zones.has(tzid)) continue
    const key = JSON.stringify(vtimezone.toJSON())
    let zone = knownZones.get(key)
    if (zone) knownZones.delete(key)
    else {
      yearsLeft -= yearsToList(vtimezone)
      if (typeof tzid !== 'string' || !(yearsLeft >= 0)) {
        root.removeSubcomponent(vtimezone)
        continue
      }
      // A copy: the component would hold on to the file it came in.
      zone = new ICAL.Timezone({ component: new ICAL.Component(structuredClone(vtimezone.toJSON())), tzid })
    }
    zones.set(zone.tzid, zone)
    if (key.length > MAX_KNOWN_ZONE_LENGTH) continue
    if (knownZones.size >= KNOWN_ZONES_KEPT) knownZones.delete(knownZones.keys().next().value!)
    knownZones.set(key, zone)
  }
}

/** The years a zone's rules run over; Infinity when one of them cannot be
 *  read, or is no rule a zone's clocks follow. */
function yearsToList(vtimezone: ICAL.Component): number {
  let years = 0
  try {
    for (const observance of vtimezone.getAllSubcomponents()) {
      const rule = observance.getFirstPropertyValue('rrule')
      if (!rule) continue
      if (!(rule instanceof ICAL.Recur) || !changesOnceAYear(rule)) return Infinity
      const start = observance.getFirstPropertyValue('dtstart')
      if (start instanceof ICAL.Time) years += Math.max(0, LISTED_TO_YEAR - start.year)
    }
  } catch {
    return Infinity
  }
  return years
}

/**
 * Whether a rule names one date of the year, as the rule of every real zone
 * does: a weekday of a month (the last Sunday; the Sunday from the 8th to the
 * 14th) or a day of it. Others can take ical.js for ever.
 */
function changesOnceAYear(rule: ICAL.Recur): boolean {
  if (rule.freq !== 'YEARLY') return false
  if (Object.keys(rule.parts).some((part) => !['BYMONTH', 'BYDAY', 'BYMONTHDAY'].includes(part))) return false
  const [months, weekdays, days] = ['BYMONTH', 'BYDAY', 'BYMONTHDAY'].map((part) => rule.getComponent(part))
  if (months.length > 1 || weekdays.length > 1) return false
  if (weekdays.length === 0) return days.length <= 1
  return days.length > 0 ? days.length <= 7 : /^[+-]?\d/.test(String(weekdays[0]))
}
