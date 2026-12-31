import { DateTime } from 'luxon'
import type { CalendarEvent, EventException, UpdateEventInput } from './event-model'
import { monthlyByDay, presetForByDay, weekdayInMonth } from './monthly-weekday'
import { ianaZoneFor } from './windows-time-zones'

/** The zone a series repeats in - the one its occurrences are expanded in (see expandOccurrences). */
export function seriesZone(allDay: boolean, tzid: string | undefined): string {
  return allDay || !tzid ? 'utc' : (ianaZoneFor(tzid) ?? 'local')
}

/** An instant's clock reading in `zone`, as a number that can be added to and subtracted. */
function wallClock(isoUtc: string, zone: string): number {
  return DateTime.fromISO(isoUtc, { zone: 'utc' }).setZone(zone).setZone('utc', { keepLocalTime: true }).toMillis()
}

/** An instant's clock reading in `zone`, as a UTC DateTime whose fields are that reading. */
export function wallTime(isoUtc: string, zone: string): DateTime {
  return DateTime.fromMillis(wallClock(isoUtc, zone), { zone: 'utc' })
}

const WEEKDAY_CODES = ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU']

/**
 * A series' rule once its first date moves from `from` to `to` (both clock
 * readings in the series' zone, as `wallTime` gives them).
 *
 * rrule takes what a rule leaves out from the first date, so `FREQ=WEEKLY`
 * moves with it. A rule that names its days stays on them - Google and
 * Outlook always name them, and so do the editor's weekday buttons - and rrule
 * makes no date the rule does not name: `FREQ=WEEKLY;BYDAY=MO` moved to a
 * Tuesday went on with Mondays, and the Tuesday it now starts on never showed.
 *
 * So the days that named the old start move with it: a weekly rule's weekdays
 * turn round by as many days as the start moved, a monthly rule's numbered
 * days shift by as many, a yearly date becomes the new one, and a monthly nth
 * or last weekday the new start's ("the second Tuesday" moved to a Wednesday
 * is the second Wednesday, as on the phone). A rule that does not name the old
 * start's day is left as it is, and so is one whose days are not the start's (a
 * daily rule's weekdays).
 */
export function ruleForMovedStart(rrule: string, from: DateTime, to: DateTime): string {
  const days = Math.round(to.startOf('day').diff(from.startOf('day'), 'days').days)
  if (days === 0 || !/^[A-Z0-9=;,+-]+$/i.test(rrule)) return rrule

  const parts = rrule.split(';').map((part) => {
    const at = part.indexOf('=')
    return { key: part.slice(0, at).toUpperCase(), value: part.slice(at + 1) }
  })
  const value = (key: string): string | undefined => parts.find((p) => p.key === key)?.value
  const list = (key: string): string[] => (value(key) ?? '').split(',').filter(Boolean)
  let changed = false
  const set = (key: string, next: string): void => {
    const part = parts.find((p) => p.key === key)!
    changed ||= part.value !== next
    part.value = next
  }
  const freq = value('FREQ')?.toUpperCase()
  const pickers = ['BYDAY', 'BYYEARDAY', 'BYWEEKNO', 'BYSETPOS'].filter((key) => value(key) !== undefined)

  if (freq === 'WEEKLY' && value('BYDAY') !== undefined) {
    const named = list('BYDAY').map((d) => WEEKDAY_CODES.indexOf(d.toUpperCase()))
    // Only when the new day isn't one of the rule's already: "every weekday" started on a
    // Tuesday instead of a Monday is still every weekday, not Tuesday to Saturday.
    if (!named.includes(-1) && named.includes(from.weekday - 1) && !named.includes(to.weekday - 1)) {
      set('BYDAY', named.map((d) => WEEKDAY_CODES[(((d + days) % 7) + 7) % 7]).join(','))
    }
  } else if (freq === 'MONTHLY' && pickers.join() === 'BYDAY' && value('BYMONTHDAY') === undefined && value('BYMONTH') === undefined) {
    const preset = presetForByDay(value('BYDAY')!, from)
    if (preset) set('BYDAY', monthlyByDay(preset, to))
  } else if (freq === 'MONTHLY' && pickers.length === 0) {
    const named = list('BYMONTHDAY').map(Number)
    if (named.includes(from.day)) {
      // A day counted from the end of the month (-1) is not a date that moves.
      const shifted = named.map((d) => (d > 0 ? d + to.day - from.day : d))
      const valid = shifted.every((d) => d < 0 || (d >= 1 && d <= 31))
      set('BYMONTHDAY', (valid ? shifted : named.map((d) => (d === from.day ? to.day : d))).join(','))
    }
  } else if (freq === 'YEARLY' && pickers.length === 0) {
    if (value('BYMONTH') === String(from.month)) set('BYMONTH', String(to.month))
    if (value('BYMONTHDAY') === String(from.day)) set('BYMONTHDAY', String(to.day))
  }
  return changed ? parts.map((p) => `${p.key}=${p.value}`).join(';') : rrule
}

/**
 * An occurrence's own text, or undefined where it is the series' - which an
 * override stores as NULL, so that it follows the series.
 *
 * The editor sends the title of every occurrence it saves, and a drag its
 * notes and place as well, unchanged from the series; and a provider sends an
 * override whole, the series' text in it. Stored, they held the date to what
 * the series was called that day: a weekly "Standup" renamed "Daily standup"
 * later stayed "Standup" on the week that had been moved. '' is text removed
 * from this occurrence alone, and is the series' only when the series has
 * none either.
 */
export function ownOfSeries(value: string | undefined, seriesValue: string | null | undefined): string | undefined {
  return value === (seriesValue ?? '') ? undefined : value
}

/** An occurrence's own colour, or undefined where it is the series' (see ownOfSeries). */
export function ownColorOfSeries(value: string | undefined, seriesValue: string | null | undefined): string | undefined {
  return value && value.toLowerCase() !== seriesValue?.toLowerCase() ? value : undefined
}

const UNTIL = /(^|;)UNTIL=(\d{8})(?:T(\d{6})(Z?))?(?=;|$)/i

/** A day and a half: past any date's end in any zone, for an UNTIL with no zone of its own. */
const UNTIL_SLACK_MS = 38 * 3_600_000

/**
 * The last moment a series can have a date at, by its UNTIL; null when it runs
 * on or ends with a COUNT. A UTC UNTIL is that instant. An all-day series'
 * dates are UTC midnights, so its bare-date UNTIL is that date's. Any other
 * form has no zone to read it in, and is given the most it could mean.
 */
export function seriesEndMs(rrule: string, allDay: boolean): number | null {
  const m = /UNTIL=(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?/i.exec(rrule)
  if (!m) return null
  const [, y, mo, d, h, mi, sec, utc] = m
  const at = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h ?? 0), Number(mi ?? 0), Number(sec ?? 0))
  if (Number.isNaN(at)) return null
  if (utc) return at
  if (h === undefined) return allDay ? at : at + 86_400_000 + UNTIL_SLACK_MS
  return at + UNTIL_SLACK_MS
}

/** A rule's UNTIL as written, or undefined when it has none. */
export function untilOf(rrule: string | null | undefined): string | undefined {
  return rrule ? UNTIL.exec(rrule)?.[0].replace(/^;/, '').toUpperCase() : undefined
}

function ruleParts(rrule: string): Map<string, string> {
  return new Map(rrule.toUpperCase().split(';').map((part) => part.split('=') as [string, string]))
}

/** The day a series falls on in its months: a date, or a weekday by its place there (-1: the last). */
type DayOfMonth = { day: number } | { nth: number; weekday: number }

/** A series with one date in each of its months, `step` months apart: a monthly or a yearly one. */
interface MonthGrid {
  on: DayOfMonth
  step: number
}

/** The grid of a series on `rrule` that starts on `first`, or null when it is of another kind. */
function monthGrid(rrule: string, first: DateTime): MonthGrid | null {
  const parts = ruleParts(rrule)
  const yearly = parts.get('FREQ') === 'YEARLY'
  if ((!yearly && parts.get('FREQ') !== 'MONTHLY') || ['BYYEARDAY', 'BYWEEKNO', 'BYSETPOS'].some((key) => parts.has(key))) return null
  const step = Math.max(1, Number(parts.get('INTERVAL')) || 1) * (yearly ? 12 : 1)
  const byDay = parts.get('BYDAY')
  if (byDay !== undefined) {
    const preset = yearly || parts.has('BYMONTHDAY') || parts.has('BYMONTH') ? null : presetForByDay(byDay, first)
    return preset && { on: { nth: preset === 'monthly-last' ? -1 : weekdayInMonth(first).nth, weekday: first.weekday }, step }
  }
  const isFirsts = (key: string, value: number): boolean => (parts.get(key) ?? String(value)) === String(value)
  if (!isFirsts('BYMONTHDAY', first.day) || (yearly ? !isFirsts('BYMONTH', first.month) : parts.has('BYMONTH'))) return null
  return { on: { day: first.day }, step }
}

/** That day in the month starting at `month`, or null when it has none (a 31st of April). */
function dayIn(month: DateTime, on: DayOfMonth): DateTime | null {
  if ('day' in on) return on.day <= month.daysInMonth! ? month.set({ day: on.day }) : null
  if (on.nth > 0) return month.plus({ days: ((on.weekday - month.weekday + 7) % 7) + (on.nth - 1) * 7 })
  const end = month.endOf('month').startOf('day')
  return end.minus({ days: (end.weekday - on.weekday + 7) % 7 })
}

const monthIndex = (date: DateTime): number => date.year * 12 + date.month
const clockOf = (date: DateTime): number => date.toMillis() - date.startOf('day').toMillis()

/**
 * How the dates of a monthly or yearly series move when its first goes from
 * `from` to `to` and its rule from `stored` to `rule`: so many months on, to the
 * day that rule names. Null when either rule is of another kind.
 *
 * Counted in days, as every other series is, dates that move over a month's
 * end scatter: 28 June to 2 July is four days and 28 February to 2 March two.
 */
function monthlyMove(stored: string, rule: string, from: DateTime, to: DateTime) {
  const was = monthGrid(stored, from)
  const is = monthGrid(rule, to)
  if (!was || !is || ruleParts(stored).get('FREQ') !== ruleParts(rule).get('FREQ')) return null
  let months = monthIndex(to) - monthIndex(from)
  // A first date put off because the months before lack the day (the 31st) did not move that far.
  while (months >= is.step && !dayIn(to.startOf('month').minus({ months: is.step }), is.on)) months -= is.step

  /** Where the grid has its date of a month, or that month's end when it has none. */
  const at = (month: DateTime, grid: MonthGrid, clock: number): DateTime =>
    (dayIn(month, grid.on) ?? month.endOf('month').startOf('day')).plus({ milliseconds: clock })

  return {
    months,
    step: is.step,
    /** A moment of the series - one of its dates, or its end - `by` months on: as long after the date before it, and still before the next. */
    place(moment: DateTime, by: number, unitMs = 1000): DateTime {
      let month = moment.startOf('month')
      while (!dayIn(month, was.on) || at(month, was, clockOf(from)) > moment) month = month.minus({ months: 1 })
      const since = moment.toMillis() - at(month, was, clockOf(from)).toMillis()
      const moved = at(month.plus({ months: by }), is, clockOf(to)).plus({ milliseconds: since })
      const next = at(month.plus({ months: by + 1 }), is, clockOf(to))
      return moved < next ? moved : next.minus({ milliseconds: unitMs })
    }
  }
}

/**
 * A series' rule once all its dates moved from `from` to `to` (clock readings,
 * as wallTime gives them, in `fromZone` and `toZone`): its UNTIL as much later
 * or earlier on the clock, so the series ends on the date it ended on before,
 * moved like the others. Left where it was, a series moved later lost its
 * last dates: Google and Thunderbird put UNTIL at the last date's start, so a
 * daily series of five moved a day later had four, and one moved an hour
 * later, or to a zone west of its own, lost its last.
 *
 * A UTC UNTIL is read on the clock of the zone the series was in and put back
 * in the one it is in now; a floating one is that clock already; a date moves
 * by as many days as the start's date did. A monthly or yearly series' end
 * moves as its dates do (monthlyMove): from the 28th to the 2nd it went by the
 * four days from 28 June to 2 July, and one that ended on 28 March, five days
 * before 2 April, lost that date. Only UNTIL changes. `stored` is the rule
 * before the move, where its days moved too.
 */
export function untilForMovedStart(
  rrule: string,
  from: DateTime,
  to: DateTime,
  fromZone: string,
  toZone: string,
  stored: string = rrule
): string {
  const shiftMs = to.toMillis() - from.toMillis()
  if (shiftMs === 0 && fromZone === toZone) return rrule
  const days = Math.round(to.startOf('day').diff(from.startOf('day'), 'days').days)
  const monthly = monthlyMove(stored, rrule, from, to)
  return rrule.replace(UNTIL, (whole, lead: string, date: string, time: string | undefined, z: string) => {
    if (!time) {
      const was = DateTime.fromFormat(date, 'yyyyMMdd', { zone: 'utc' })
      if (!was.isValid) return whole
      // The date itself is the last one it can have: as if it ended with that day.
      const day = monthly ? monthly.place(was.endOf('day').startOf('second'), monthly.months, DAY_MS).startOf('day') : was.plus({ days })
      return day.isValid ? `${lead}UNTIL=${day.toFormat('yyyyMMdd')}` : whole
    }
    const stamp = DateTime.fromFormat(`${date}${time}`, 'yyyyMMddHHmmss', { zone: 'utc' })
    if (!stamp.isValid) return whole
    const later = (at: DateTime): DateTime => (monthly ? monthly.place(at, monthly.months) : at.plus({ milliseconds: shiftMs }))
    if (!z) return `${lead}UNTIL=${later(stamp).toFormat("yyyyMMdd'T'HHmmss")}`
    const moved = later(wallTime(stamp.toISO()!, fromZone))
      .setZone(toZone, { keepLocalTime: true })
      .toUTC()
    return moved.isValid ? `${lead}UNTIL=${moved.toFormat("yyyyMMdd'T'HHmmss'Z'")}` : whole
  })
}

const DAY_MS = 86_400_000

/** The days a rule names, as one string to compare. */
export function namedDays(rrule: string): string {
  const parts = ruleParts(rrule)
  return ['BYDAY', 'BYMONTHDAY', 'BYMONTH'].map((key) => (parts.get(key) ?? '').split(',').sort().join(',')).join(';')
}

/**
 * How far, on the clock, each date of a series moves when its first date
 * moves from `from` to `to` and its rule goes from `stored` to `rule`: what a
 * deleted or changed occurrence, keyed by the date it was, has to move by to
 * stay on its occurrence.
 *
 * The time of day moves as the start's did. The day moves with it only as far
 * as the dates do: not at all where the rule names days the move left alone
 * (every weekday, the second Tuesday), by the start's move within one period
 * for a daily or weekly series - a weekly series started a week later is on
 * the same dates - by the change of day of the month for a monthly one, and
 * of date in the year for a yearly one. (Those with one date in a month move by
 * the month instead: seriesDatesMove.)
 */
export function occurrenceShift(stored: string, rule: string, from: DateTime, to: DateTime): number {
  const total = to.toMillis() - from.toMillis()
  const clock = total - Math.round(to.startOf('day').diff(from.startOf('day'), 'days').days) * DAY_MS
  const parts = ruleParts(rule)
  const names = ['BYDAY', 'BYMONTHDAY', 'BYMONTH', 'BYYEARDAY', 'BYWEEKNO', 'BYSETPOS'].some((key) => parts.has(key))
  if (names && namedDays(rule) === namedDays(stored)) return clock

  const interval = Math.max(1, Number(parts.get('INTERVAL')) || 1)
  /** `total` less whole periods, as near nought as it goes. */
  const withinPeriod = (period: number): number => {
    const rest = ((total % period) + period) % period
    return rest > period / 2 ? rest - period : rest
  }
  switch (parts.get('FREQ')) {
    case 'DAILY':
      return withinPeriod(interval * DAY_MS)
    case 'WEEKLY':
      return withinPeriod(7 * interval * DAY_MS)
    case 'MONTHLY':
      return (to.day - from.day) * DAY_MS + clock
    case 'YEARLY': {
      const sameYear = to.set({ year: from.year })
      return sameYear.isValid && sameYear.month === to.month ? sameYear.toMillis() - from.toMillis() : total
    }
    default:
      return total
  }
}

/**
 * Where each date of a series goes (clock readings) when its first date moves
 * from `from` to `to` and its rule goes from `stored` to `rule`; null when none
 * goes anywhere. See occurrenceShift for how far. A monthly or yearly series'
 * dates go by the month: a series moved from the 28th to the 2nd has its deleted
 * 28 February on 2 March and 28 March on 2 April, and one that starts whole
 * periods later is on the same dates.
 */
export function seriesDatesMove(stored: string, rule: string, from: DateTime, to: DateTime): ((date: DateTime) => DateTime) | null {
  const monthly = monthlyMove(stored, rule, from, to)
  if (!monthly) {
    const shiftMs = occurrenceShift(stored, rule, from, to)
    return shiftMs === 0 ? null : (date) => date.plus({ milliseconds: shiftMs })
  }
  const { months, step, place } = monthly
  const nearest = ((months % step) + step) % step
  const by = Math.abs(to.toMillis() - from.toMillis()) < 28 * DAY_MS ? months : nearest > step / 2 ? nearest - step : nearest
  return place(from, by).toMillis() === from.toMillis() ? null : (date) => place(date, by)
}

/**
 * Where a series' first date goes when its occurrence at `from` is moved to
 * `to`, for one with a date in each month, and the rule that names the new
 * days; null when the series is of another kind, or that occurrence had been
 * moved off its day.
 *
 * As many months on, and on the day the occurrence was put. Moved by as many
 * days instead, "the 28th" since June, its December date dropped on 2 January,
 * began on 3 July and went on with the 3rd.
 */
function monthlyFirstDate(rrule: string, first: DateTime, from: DateTime, to: DateTime): { start: DateTime; rrule: string } | null {
  const was = monthGrid(rrule, first)
  const onGrid = was && (monthIndex(from) - monthIndex(first)) % was.step === 0 && dayIn(from.startOf('month'), was.on)?.hasSame(from, 'day')
  if (!onGrid) return null
  const moved = ruleForMovedStart(rrule, from, to)
  const is = monthGrid(moved, to)
  if (!is) return null
  let month = first.startOf('month').plus({ months: monthIndex(to) - monthIndex(from) })
  // The first of its months to have that day: 28 April moved to the 31st begins in May. Eight years for 29 February.
  for (let tries = 0; tries < 12; tries++, month = month.plus({ months: is.step })) {
    const day = dayIn(month, is.on)
    if (day) return { start: day.plus({ milliseconds: clockOf(first) + clockOf(to) - clockOf(from) }), rrule: moved }
  }
  return null
}

/**
 * What "all events" sends for a change made on one occurrence.
 *
 * The editor and a drop both describe the occurrence they were opened on: its
 * own date, with the new time. Sent to the series as it stood, that date became
 * the series' first: renaming the fifth meeting of a weekly series and choosing
 * "all events" removed the four before it, here and on the provider after the
 * next sync.
 *
 * The series keeps its first date and takes what changed instead. Its start
 * moves by as much as the occurrence's did, measured on the clock - a 09:00
 * series moved to 10:00 from a winter occurrence is 10:00 in summer too - and
 * it gets the occurrence's new length. An occurrence left where it was leaves
 * the series where it was. A monthly or yearly series goes to the day the
 * occurrence was put on (monthlyFirstDate).
 */
export function seriesWideUpdate(
  input: UpdateEventInput,
  originalStartUtc: string,
  series: { event: CalendarEvent; exceptions: EventException[] }
): UpdateEventInput {
  if (!input.dtStartUtc) return input
  const master = series.event
  const at = Date.parse(originalStartUtc)
  // Where the occurrence was before this change: an earlier move of it alone counts.
  const moved = series.exceptions.find((ex) => Date.parse(ex.originalStartUtc) === at && !ex.isCancelled)
  const occurrenceStartUtc = moved?.dtStartUtc || originalStartUtc

  const fromZone = seriesZone(master.allDay, master.tzid)
  const toZone = seriesZone(input.allDay ?? master.allDay, input.tzid ?? master.tzid)
  const from = wallTime(occurrenceStartUtc, fromZone)
  const to = wallTime(input.dtStartUtc, toZone)
  const first = wallTime(master.dtStartUtc, fromZone)
  const monthly = master.rrule ? monthlyFirstDate(master.rrule, first, from, to) : null
  const start = (monthly?.start ?? first.plus({ milliseconds: to.toMillis() - from.toMillis() }))
    .setZone(toZone, { keepLocalTime: true })
    .toUTC()
  const lengthMs = input.dtEndUtc
    ? Date.parse(input.dtEndUtc) - Date.parse(input.dtStartUtc)
    : Date.parse(master.dtEndUtc) - Date.parse(master.dtStartUtc)
  if (!start.isValid || !Number.isFinite(lengthMs)) return input

  return {
    ...input,
    // Told by the occurrence: the last Friday of December may be June's fourth.
    ...(monthly && monthly.rrule !== master.rrule && input.rrule === undefined ? { rrule: monthly.rrule } : {}),
    dtStartUtc: start.toISO()!,
    dtEndUtc: start.plus({ milliseconds: lengthMs }).toISO()!
  }
}
