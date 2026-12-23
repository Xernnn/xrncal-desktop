import type { ExpandedOccurrence } from './event-model'
import { DEFAULT_APP_SETTINGS, type AppSettings } from './settings-contract'

/**
 * How long Snooze puts a reminder off. The lengths and the default are the
 * phone app's (Options → Snooze: 5, 10, 15, 30 minutes or an hour, 10 until
 * changed), so the two ring again after the same wait.
 */
export type SnoozeMinutes = AppSettings['snoozeMinutes']

/** The lengths offered, in Settings and on a reminder card. */
export const SNOOZE_OPTIONS: readonly SnoozeMinutes[] = [5, 10, 15, 30, 60]

/** The stored length, or the default when what is stored is not one offered. */
export function snoozeMinutesOf(setting: unknown): SnoozeMinutes {
  return SNOOZE_OPTIONS.find((option) => option === setting) ?? DEFAULT_APP_SETTINGS.snoozeMinutes
}

/** What Snooze can be asked for: a length in minutes, or until the event starts. */
export type SnoozeLength = number | 'start'

/**
 * When a reminder snoozed until its event starts is back, or null where that
 * makes no sense: an all-day event starts at midnight, one under way has
 * started, and one with no length would be over the moment it was back.
 */
export function snoozeStartMs(occ: Pick<ExpandedOccurrence, 'startUtc' | 'endUtc' | 'allDay'>, nowMs: number): number | null {
  const start = Date.parse(occ.startUtc)
  return !occ.allDay && start > nowMs && Date.parse(occ.endUtc) > start ? start : null
}
