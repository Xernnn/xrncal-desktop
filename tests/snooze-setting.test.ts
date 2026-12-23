import { describe, it, expect } from 'vitest'
import React from 'react'
import { renderToString } from 'react-dom/server'
import { DateTime } from 'luxon'
import '../src/renderer/src/i18n'
import SettingsPanel from '../src/renderer/src/components/SettingsPanel'
import ReminderStack, { SnoozeChoices } from '../src/renderer/src/components/ReminderStack'
import { SettingsProvider, type SettingsContextValue } from '../src/renderer/src/context/SettingsContext'
import { DEFAULT_APP_SETTINGS, type AppSettings } from '../src/shared/settings-contract'
import { SNOOZE_OPTIONS, snoozeMinutesOf, snoozeStartMs } from '../src/shared/snooze'
import type { ExpandedOccurrence } from '../src/shared/event-model'

/**
 * The snooze length is a setting, with the phone's lengths and default: a
 * reminder card's Snooze puts it off by that length in one click, and the
 * arrow beside it offers the others.
 */

const withSettings = (settings: AppSettings, element: React.ReactElement): string => {
  const value: SettingsContextValue = { settings, ready: true, setSetting: async () => true, setLanguage: async () => {} }
  return renderToString(React.createElement(SettingsProvider, { value }, element))
}

const panel = (settings: AppSettings): string =>
  withSettings(
    settings,
    React.createElement(SettingsPanel, {
      isOpen: true,
      section: 'general',
      onSectionChange: () => {},
      onClose: () => {},
      onManageAccounts: () => {},
      onOpenShortcuts: () => {},
      onImportIcs: () => {},
      onPrint: () => {},
      onRestoreBackup: () => {},
      appVersion: '0.0.0',
      platform: 'linux'
    })
  )

const start = DateTime.now().plus({ minutes: 10 })
const occurrence: ExpandedOccurrence = {
  id: 'evt1_1',
  eventId: 'evt1',
  calendarId: 'cal1',
  title: 'Standup',
  startUtc: start.toUTC().toISO()!,
  endUtc: start.plus({ hours: 1 }).toUTC().toISO()!,
  tzid: 'UTC',
  allDay: false,
  isRecurring: false,
  isException: false,
  originalStartUtc: start.toUTC().toISO()!
}

const card = (settings: AppSettings): string =>
  withSettings(
    settings,
    React.createElement(ReminderStack, {
      calendars: [],
      onOpen: () => {},
      initialActive: [{ key: occurrence.id, occurrence }]
    })
  )

/** The labels of the pressed buttons. */
const pressed = (html: string): string[] =>
  [...html.matchAll(/<button[^>]*aria-pressed="true"[^>]*>([^<]*)<\/button>/g)].map((m) => m[1])

describe('the snooze length', () => {
  it('offers the phone’s lengths, 10 minutes until changed', () => {
    expect(SNOOZE_OPTIONS).toEqual([5, 10, 15, 30, 60])
    expect(DEFAULT_APP_SETTINGS.snoozeMinutes).toBe(10)
  })

  it('falls back to 10 minutes for a stored value that was never offered', () => {
    expect(snoozeMinutesOf(30)).toBe(30)
    for (const stored of [0, 7, '15', null, undefined, -5]) expect(snoozeMinutesOf(stored)).toBe(10)
  })

  it('is chosen in Settings → General, with the one in use pressed', () => {
    const html = panel(DEFAULT_APP_SETTINGS)
    for (const label of ['5 min', '10 min', '15 min', '30 min', '1 hour']) expect(html).toContain(`>${label}</button>`)
    expect(pressed(html)).toContain('10 min')
    expect(pressed(panel({ ...DEFAULT_APP_SETTINGS, snoozeMinutes: 60 }))).toContain('1 hour')
    expect(pressed(panel({ ...DEFAULT_APP_SETTINGS, snoozeMinutes: 60 }))).not.toContain('10 min')
  })
})

describe('a reminder card', () => {
  it('snoozes by the length in Settings in one click', () => {
    const html = card(DEFAULT_APP_SETTINGS)
    expect(html).toMatch(/<button[^>]*data-snooze="10"[^>]*>Snooze 10 min<\/button>/)
    expect(card({ ...DEFAULT_APP_SETTINGS, snoozeMinutes: 30 })).toMatch(/data-snooze="30"[^>]*>Snooze 30 min</)
    expect(card({ ...DEFAULT_APP_SETTINGS, snoozeMinutes: 60 })).toMatch(/data-snooze="60"[^>]*>Snooze 1 hour</)
  })

  it('keeps the other lengths behind the arrow beside it', () => {
    expect(card(DEFAULT_APP_SETTINGS)).toContain('aria-label="Snooze for…"')
  })

  it('offers "Until it starts" after the lengths, while the event has yet to start', () => {
    const choices = (untilStart: boolean): string[] =>
      [
        ...renderToString(
          React.createElement(SnoozeChoices, { minutes: 10, untilStart, onPick: () => {}, onCancel: () => {} })
        ).matchAll(/<button[^>]*>([^<]*)</g)
      ].map((m) => m[1])
    const lengths = ['5 min', '10 min', '15 min', '30 min', '1 hour']
    expect(choices(true)).toEqual([...lengths, 'Until it starts', 'Cancel'])
    expect(choices(false)).toEqual([...lengths, 'Cancel'])

    const event = { startUtc: '2026-04-01T09:00:00.000Z', endUtc: '2026-04-01T10:00:00.000Z', allDay: false }
    const at = Date.parse(event.startUtc)
    expect(snoozeStartMs(event, at - 1)).toBe(at)
    expect(snoozeStartMs(event, at)).toBeNull()
    expect(snoozeStartMs({ ...event, allDay: true }, at - 1)).toBeNull()
    expect(snoozeStartMs({ ...event, endUtc: event.startUtc }, at - 1)).toBeNull()
  })
})
