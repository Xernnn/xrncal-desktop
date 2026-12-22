/**
 * An event's alarm: it rings until it is stopped, in the clock app on the phone
 * (or on the watch), where a reminder is only a notification. It is picked here
 * or on the phone and travels with the event, in a property of xrncal's own
 * (`X-XRNCAL-ALARM;X-RINGS=PHONE:-PT1H`) rather than a VALARM, which every
 * calendar program would show as one more reminder.
 *
 * `EventAlarm | null | undefined` throughout: null is none, undefined is not
 * known (an event read before 1.7.0) - and what is not known is left as the
 * server has it.
 */
export type AlarmPlace = 'phone' | 'watch' | 'both'

export interface EventAlarm {
  minutesBefore: number
  place: AlarmPlace
}

export const ALARM_PROPERTY = 'X-XRNCAL-ALARM'
export const ALARM_PLACES: readonly AlarmPlace[] = ['phone', 'watch', 'both']
/** The lengths the phone offers. */
export const ALARM_CHOICES: readonly number[] = [0, 15, 30, 45, 60, 75, 90, 120, 150, 180, 240]
export const DEFAULT_ALARM: EventAlarm = { minutesBefore: 60, place: 'phone' }
/** Four weeks, the furthest ahead a reminder may be. */
const MAX_ALARM_MINUTES = 40_320

/** How "none" is stored, apart from NULL, which is "not known". */
const NONE = 'none'

/** The alarm in `value` if it is one, else null: what arrives over IPC or from the database. */
export function asEventAlarm(value: unknown): EventAlarm | null {
  if (!value || typeof value !== 'object') return null
  const { minutesBefore, place } = value as Record<string, unknown>
  if (typeof minutesBefore !== 'number' || !Number.isInteger(minutesBefore)) return null
  if (minutesBefore < 0 || minutesBefore > MAX_ALARM_MINUTES) return null
  return { minutesBefore, place: ALARM_PLACES.find((p) => p === place) ?? 'phone' }
}

export function parseAlarmColumn(raw: string | null | undefined): EventAlarm | null | undefined {
  if (!raw) return undefined
  if (raw === NONE) return null
  try {
    return asEventAlarm(JSON.parse(raw))
  } catch {
    return null
  }
}

export function serializeAlarm(alarm: EventAlarm | null | undefined): string | null {
  if (alarm === undefined) return null
  const valid = asEventAlarm(alarm)
  return valid ? JSON.stringify(valid) : NONE
}

export function alarmsEqual(a: EventAlarm | null | undefined, b: EventAlarm | null | undefined): boolean {
  return serializeAlarm(a) === serializeAlarm(b)
}
