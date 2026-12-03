/**
 * The day typed into the "go to a date" box (Ctrl+G, or a click on the
 * period's name): "15/3/2024", "next friday", "thứ 6 tuần sau", "mùng 3 tết",
 * "tết", "tháng 3 2024", "march 2024", "2024".
 *
 * A day is read the way the event title reads one (`readDay` in
 * natural-entry.ts), so what works there works here, and a day without a year
 * means the same: the next one from today. On top of that the box takes what
 * a title never holds but a jump through years of history needs: a month or a
 * year alone, an ISO date, dots or dashes between the numbers, Tết on its own,
 * and a lunar day with its lunar year ("rằm tháng 8 2024").
 */
import { DateTime } from 'luxon'
import type { LunarRecurrenceSpec } from './event-model'
import { convertLunarToSolar, resolveLunarOccurrence } from './lunar-vietnam'
import { readDay, type EntryContext } from './natural-entry'

const EN_MONTHS = [
  'january', 'february', 'march', 'april', 'may', 'june',
  'july', 'august', 'september', 'october', 'november', 'december'
]

const iso = (d: DateTime): string | null => (d.isValid ? d.toISODate() : null)

/** yyyy-MM-dd of a Gregorian date, or null for one that does not exist (31/2). */
function solar(year: number, month: number, day: number): string | null {
  return iso(DateTime.fromObject({ year, month, day }))
}

/** A month typed without a year: this year's while it has not ended, else next year's. */
function monthFrom(today: DateTime, month: number, year?: number): string | null {
  if (month < 1 || month > 12) return null
  return solar(year ?? (month >= today.month ? today.year : today.year + 1), month, 1)
}

/** English month by name or by its first three letters ("mar", "sept"). */
function enMonth(word: string): number | undefined {
  const at = EN_MONTHS.findIndex((m) => m === word || (word.length >= 3 && m.startsWith(word)))
  return at === -1 ? undefined : at + 1
}

/** A lunar day in a lunar year ("rằm tháng chạp 2024" is in January 2025). */
function lunarInYear(spec: LunarRecurrenceSpec, lunarYear: number): string | null {
  // As a yearly lunar event does: a leap month the year lacks is the ordinary
  // month, a 30th the month lacks is its 29th.
  const tries = [spec, { ...spec, leap: false }, { ...spec, day: 29 }, { ...spec, day: 29, leap: false }]
  for (const t of tries) {
    if (t.day > 30) continue
    const d = convertLunarToSolar(t.day, t.month, lunarYear, t.leap)
    if (d) return solar(d.year, d.month, d.day)
  }
  return null
}

const YEAR = '(?:n[aă]m\\s*)?(\\d{4})'

/**
 * The day (yyyy-MM-dd) a typed text names, or null when it names none or says
 * something besides. A month alone is its first day; a year alone keeps the
 * day and month of `context.today`.
 */
export function parseJumpDate(raw: string, context: EntryContext): string | null {
  const today = context.today.startOf('day')
  // Lower-cased: in a box that holds only a date, "Mai" is tomorrow, not a name.
  const text = raw.normalize('NFC').trim().replace(/\s+/g, ' ').toLowerCase()
  if (!text) return null
  let m: RegExpMatchArray | null

  // 2024-03-15, 2024-03
  if ((m = text.match(/^(\d{4})-(\d{1,2})(?:-(\d{1,2}))?$/))) {
    return m[3] ? solar(Number(m[1]), Number(m[2]), Number(m[3])) : monthFrom(today, Number(m[2]), Number(m[1]))
  }
  // 2024: the same day that year (the 28th for the 29th of February).
  if ((m = text.match(/^\d{4}$/))) {
    const year = Number(m[0])
    const month = DateTime.fromObject({ year, month: today.month })
    return iso(month.set({ day: Math.min(today.day, month.daysInMonth ?? 28) }))
  }
  // 3/2024, 03.2024, 3-2024
  if ((m = text.match(/^(\d{1,2})[/.-](\d{4})$/))) return monthFrom(today, Number(m[1]), Number(m[2]))
  // tháng 3, tháng 3 2024, tháng 3/2024, thg 3 năm 2024
  if ((m = text.match(new RegExp(`^(?:th[aá]ng|thg) ?(\\d{1,2})(?:(?: ?[/-] ?| )${YEAR})?$`, 'u')))) {
    return monthFrom(today, Number(m[1]), m[2] ? Number(m[2]) : undefined)
  }
  // march, march 2024, mar. 2024
  if ((m = text.match(/^([a-z]+)\.?(?:,? (\d{4}))?$/))) {
    const month = enMonth(m[1])
    if (month) return monthFrom(today, month, m[2] ? Number(m[2]) : undefined)
  }
  // Tết, Tết 2024, tết nguyên đán
  if ((m = text.match(new RegExp(`^t[eế]t(?: nguy[eê]n (?:đ|d)[aá]n)?(?: ${YEAR})?$`, 'u')))) {
    const spec = { day: 1, month: 1, leap: false }
    if (m[1]) return lunarInYear(spec, Number(m[1]))
    const thisYear = resolveLunarOccurrence(spec, today.year)
    return thisYear && thisYear >= today.toISODate()! ? thisYear : resolveLunarOccurrence(spec, today.year + 1)
  }

  // Dots and dashes between a day's numbers read as slashes: 15.3.2024, 15-3.
  const slashed = /^\d{1,2}[.-]\d{1,2}(?:[.-](?:\d{2}|\d{4}))?$/.test(text) ? text.replace(/[.-]/g, '/') : text
  const day = readDay(slashed, context)
  if (!day.date) return null
  if (!day.rest) return day.date
  // mùng 3 tết 2024, rằm tháng 8 năm 2024: the lunar day in that lunar year.
  const lunarYear = day.lunar && day.rest.match(new RegExp(`^${YEAR}$`, 'u'))
  return lunarYear ? lunarInYear(day.lunar!, Number(lunarYear[1])) : null
}
