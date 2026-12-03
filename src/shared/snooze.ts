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
