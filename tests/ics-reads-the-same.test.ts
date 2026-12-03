import { describe, it, expect } from 'vitest'
import { readsTheSame } from '../src/main/ics/parse-ics'

/**
 * readsTheSame decides whether a PUT whose answer was lost landed: the
 * server's copy against what is being sent again. The PUT carried its own
 * DTSTAMP and LAST-MODIFIED, and a server may write a resource back in its own
 * order, so neither may make a difference; anything the app reads must.
 */

const resource = (master: string[], ...overrides: string[][]): string =>
  ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//test//EN', ...master, ...overrides.flat(), 'END:VCALENDAR', ''].join('\r\n')

const series = (extra: string[] = []): string[] => [
  'BEGIN:VEVENT',
  'UID:class@example.org',
  'DTSTAMP:20261201T000000Z',
  'DTSTART:20261207T020000Z',
  'DTEND:20261207T030000Z',
  'RRULE:FREQ=WEEKLY;COUNT=6',
  'EXDATE:20261221T020000Z',
  'SUMMARY:Class',
  'LOCATION:Room 4',
  ...extra,
  'BEGIN:VALARM',
  'ACTION:DISPLAY',
  'DESCRIPTION:Class',
  'TRIGGER:-PT15M',
  'END:VALARM',
  'END:VEVENT'
]

const moved = (title = 'Class (moved)', stamp = '20261201T000000Z'): string[] => [
  'BEGIN:VEVENT',
  'UID:class@example.org',
  `DTSTAMP:${stamp}`,
  'RECURRENCE-ID:20261214T020000Z',
  'DTSTART:20261215T020000Z',
  'DTEND:20261215T030000Z',
  `SUMMARY:${title}`,
  'END:VEVENT'
]

describe('readsTheSame', () => {
  const sent = resource(series(['LAST-MODIFIED:20261201T000000Z', 'SEQUENCE:1']), moved())

  it('ignores the stamps a writer sets each time, and the order of the lines', () => {
    // As Radicale writes a resource back: its own order, with later stamps.
    const rewritten = resource(
      [
        'BEGIN:VEVENT',
        'UID:class@example.org',
        'DTSTART:20261207T020000Z',
        'DTEND:20261207T030000Z',
        'DTSTAMP:20261202T080000Z',
        'EXDATE:20261221T020000Z',
        'LAST-MODIFIED:20261202T080000Z',
        'LOCATION:Room 4',
        'RRULE:FREQ=WEEKLY;COUNT=6',
        'SEQUENCE:2',
        'SUMMARY:Class',
        'BEGIN:VALARM',
        'ACTION:DISPLAY',
        'DESCRIPTION:Class',
        'TRIGGER:-PT15M',
        'END:VALARM',
        'END:VEVENT'
      ],
      moved('Class (moved)', '20261202T080000Z')
    )
    expect(rewritten).not.toBe(sent)
    expect(readsTheSame(rewritten, sent)).toBe(true)
  })

  it('tells a changed title, reminder, rule or moved date apart', () => {
    expect(readsTheSame(sent.replace('SUMMARY:Class\r\n', 'SUMMARY:Class 2\r\n'), sent)).toBe(false)
    expect(readsTheSame(sent.replace('TRIGGER:-PT15M', 'TRIGGER:-PT30M'), sent)).toBe(false)
    expect(readsTheSame(sent.replace('COUNT=6', 'COUNT=5'), sent)).toBe(false)
    expect(readsTheSame(sent.replace('EXDATE:20261221T020000Z\r\n', ''), sent)).toBe(false)
    expect(readsTheSame(resource(series(['LAST-MODIFIED:20261201T000000Z', 'SEQUENCE:1']), moved('Class (later)')), sent)).toBe(false)
    expect(readsTheSame(resource(series(['LAST-MODIFIED:20261201T000000Z', 'SEQUENCE:1'])), sent)).toBe(false)
  })

  it('is never the same when a copy cannot be read', () => {
    expect(readsTheSame('not a calendar', sent)).toBe(false)
    expect(readsTheSame(sent.replace('EXDATE:20261221T020000Z', 'EXDATE:notadate'), sent)).toBe(false)
  })
})
