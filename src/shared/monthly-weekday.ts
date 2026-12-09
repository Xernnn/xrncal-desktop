import { DateTime } from 'luxon'

/**
 * Monthly repeats on a weekday, as Google Calendar's repeat list offers them:
 * "Monthly on the fourth Friday" (BYDAY=4FR) from any start in the month's
 * first four weeks, and "Monthly on the last Friday" (BYDAY=-1FR) from a start
 * in its last seven days. A start on the 25th of a 31-day month is both the
 * fourth Friday and the last, so both are offered; one on the 29th is a fifth,
 * which not every month has, so only "last" is.
 */
export type MonthlyWeekdayPreset = 'monthly-nth' | 'monthly-last'

const WEEKDAY_CODES = ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'] as const

export function isMonthlyWeekdayPreset(preset: string): preset is MonthlyWeekdayPreset {
  return preset === 'monthly-nth' || preset === 'monthly-last'
}

/** Which of the start's weekday in its month it is (1-5), and whether it is the last. */
export function weekdayInMonth(date: DateTime): { nth: number; last: boolean; code: string } {
  return {
    nth: Math.ceil(date.day / 7),
    last: date.day + 7 > (date.daysInMonth ?? 31),
    code: WEEKDAY_CODES[date.weekday - 1]
  }
}

/** The weekday repeats a start can have, in the order the list shows them. */
export function monthlyWeekdayChoices(date: DateTime): MonthlyWeekdayPreset[] {
  if (!date.isValid) return []
  const { nth, last } = weekdayInMonth(date)
  const choices: MonthlyWeekdayPreset[] = []
  if (nth <= 4) choices.push('monthly-nth')
  if (last) choices.push('monthly-last')
  return choices
}

/**
 * The repeat a picked one means for this start. A start moved after picking
 * keeps the kind where it can: "the fourth" moved to a fifth Friday becomes
 * "the last", and "the last" moved out of the last week becomes the nth.
 * Any other repeat is itself.
 */
export function repeatPresetFor(preset: string, date: DateTime): string {
  if (!isMonthlyWeekdayPreset(preset) || !date.isValid) return preset
  const choices = monthlyWeekdayChoices(date)
  return choices.includes(preset) ? preset : choices[0]
}

/** The BYDAY a weekday repeat writes for this start: "4FR", "-1FR". */
export function monthlyByDay(preset: MonthlyWeekdayPreset, date: DateTime): string {
  const { nth, code } = weekdayInMonth(date)
  return repeatPresetFor(preset, date) === 'monthly-last' ? `-1${code}` : `${nth}${code}`
}

/**
 * The weekday repeat a monthly rule's BYDAY is, or null when the list has none
 * for it: a weekday other than the start's, a position the start is not in
 * (a rule written by hand), several days, or a fifth.
 */
export function presetForByDay(byDay: string, date: DateTime): MonthlyWeekdayPreset | null {
  if (!date.isValid) return null
  const match = /^(-1|[1-4])(MO|TU|WE|TH|FR|SA|SU)$/.exec(byDay.toUpperCase())
  if (!match) return null
  const { nth, last, code } = weekdayInMonth(date)
  if (match[2] !== code) return null
  if (match[1] === '-1') return last ? 'monthly-last' : null
  return Number(match[1]) === nth ? 'monthly-nth' : null
}
