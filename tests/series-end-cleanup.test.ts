import { describe, it, expect } from 'vitest'
import { withoutChangesPastEnd } from '../src/main/ics/merge-ics'

/**
 * withoutChangesPastEnd: what migration 035's clean-up writes back to the
 * server for a series ended with changed dates past its end. The whole round
 * trip, with the migration, is in integration/caldav-series-end-cleanup.test.ts.
 */

const resource = (...events: string[][]): string =>
  ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//test//EN', ...events.flat(), 'END:VCALENDAR', ''].join('\r\n')

const series = (rule: string, uid = 'gym@example.org'): string[] => [
  'BEGIN:VEVENT',
  `UID:${uid}`,
  'DTSTAMP:20261101T000000Z',
  'DTSTART:20261102T020000Z',
  'DTEND:20261102T030000Z',
  `RRULE:${rule}`,
  'SUMMARY:Gym',
  'END:VEVENT'
]

const changed = (day: string, uid = 'gym@example.org', extra: string[] = []): string[] => [
  'BEGIN:VEVENT',
  `UID:${uid}`,
  'DTSTAMP:20261101T000000Z',
  `RECURRENCE-ID:202611${day}T020000Z`,
  `DTSTART:202611${day}T040000Z`,
  `DTEND:202611${day}T050000Z`,
  'SUMMARY:Gym',
  ...extra,
  'END:VEVENT'
]

const dates = (ics: string): string[] => [...ics.matchAll(/RECURRENCE-ID:(\d{8})/g)].map((m) => m[1])

describe('withoutChangesPastEnd', () => {
  it('takes out the changed dates past the UNTIL, cancelled ones too, and keeps the one on it', () => {
    const ics = resource(
      series('FREQ=WEEKLY;UNTIL=20261116T020000Z'),
      changed('09'),
      changed('16'),
      changed('23'),
      changed('30', 'gym@example.org', ['STATUS:CANCELLED'])
    )
    const cleaned = withoutChangesPastEnd(ics)!
    expect(dates(cleaned)).toEqual(['20261109', '20261116'])
    expect(cleaned).toContain('RRULE:FREQ=WEEKLY;UNTIL=20261116T020000Z')
    // Once is enough: the result has nothing left to take out.
    expect(withoutChangesPastEnd(cleaned)).toBeNull()
  })

  it('reads a bare-date UNTIL of a timed series as running to the end of that day', () => {
    // As generateIcs does: a date of no zone is given the most it could mean.
    expect(withoutChangesPastEnd(resource(series('FREQ=DAILY;UNTIL=20261116'), changed('16'), changed('17')))).toBeNull()
    expect(dates(withoutChangesPastEnd(resource(series('FREQ=DAILY;UNTIL=20261116'), changed('16'), changed('19')))!)).toEqual(['20261116'])
  })

  it('leaves alone a series that runs on or ends with a COUNT, and a resource without a series', () => {
    expect(withoutChangesPastEnd(resource(series('FREQ=WEEKLY'), changed('23')))).toBeNull()
    expect(withoutChangesPastEnd(resource(series('FREQ=WEEKLY;COUNT=2'), changed('23')))).toBeNull()
    expect(withoutChangesPastEnd(resource(changed('23')))).toBeNull()
  })

  it("does not touch another UID's events in the same resource", () => {
    const cleaned = withoutChangesPastEnd(
      resource(series('FREQ=WEEKLY;UNTIL=20261109T020000Z'), changed('23'), changed('23', 'other@example.org'))
    )!
    expect(dates(cleaned)).toEqual(['20261123'])
    expect(cleaned).toContain('UID:other@example.org')
  })
})
