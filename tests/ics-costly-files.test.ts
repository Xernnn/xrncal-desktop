import ICAL from 'ical.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { parseIcsContent } from '../src/main/ics/parse-ics'
import { mergeServerCopy } from '../src/main/ics/merge-ics'

/**
 * A file is anyone's: an invitation, a feed. ical.js does whatever one asks,
 * and some asked for ever. The work is counted here rather than timed; where
 * the old code never came back, the count stops it.
 */

const calendar = (...parts: string[]) =>
  ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//t//t', ...parts, 'END:VCALENDAR', ''].join('\r\n')
const event = (uid: string, ...lines: string[]) =>
  ['BEGIN:VEVENT', `UID:${uid}`, `SUMMARY:${uid}`, ...lines, 'END:VEVENT'].join('\r\n')
const zone = (tzid: string, rule: string) =>
  [
    'BEGIN:VTIMEZONE',
    `TZID:${tzid}`,
    'BEGIN:STANDARD',
    'DTSTART:16010101T030000',
    `RRULE:${rule}`,
    'TZOFFSETFROM:+0200',
    'TZOFFSETTO:+0100',
    'END:STANDARD',
    'BEGIN:DAYLIGHT',
    'DTSTART:16010101T020000',
    'RRULE:FREQ=YEARLY;BYDAY=-1SU;BYMONTH=3',
    'TZOFFSETFROM:+0100',
    'TZOFFSETTO:+0200',
    'END:DAYLIGHT',
    'END:VTIMEZONE'
  ].join('\r\n')
const LAST_SUNDAY = 'FREQ=YEARLY;BYDAY=-1SU;BYMONTH=10'
const inZone = (tzid: string, day = '20260105') => [`DTSTART;TZID=${tzid}:${day}T090000`, `DTEND;TZID=${tzid}:${day}T100000`]

/** The rules ical.js set out to list the dates of, and the dates it listed. */
let walks = 0
let steps = 0

beforeEach(() => {
  walks = steps = 0
  const iterator = ICAL.Recur.prototype.iterator
  vi.spyOn(ICAL.Recur.prototype, 'iterator').mockImplementation(function (this: ICAL.Recur, start: ICAL.Time) {
    walks++
    const real = iterator.call(this, start)
    const next = real.next.bind(real)
    real.next = () => {
      if (++steps > 1_000_000) throw new Error('For ever')
      return next()
    }
    return real
  })
})
afterEach(() => vi.restoreAllMocks())

describe('a time zone in a file', () => {
  it.each([
    'FREQ=SECONDLY',
    'FREQ=DAILY',
    'FREQ=YEARLY;BYDAY=MO,TU,WE,TH,FR,SA,SU',
    'FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU;BYHOUR=0;BYSETPOS=40',
    'FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU;BYMINUTE=0,1,2,3,4,5,6,7,8,9'
  ])('that changes by %s is read by its name', (rule) => {
    const { events, skipped } = parseIcsContent(calendar(zone('America/New_York', rule), event('a', ...inZone('America/New_York'))), 'cal')
    expect(skipped).toBe(0)
    expect(events[0].dtStartUtc).toBe('2026-01-05T14:00:00.000Z')
    expect(steps).toBe(0)
  })

  it('that changes once a year is read by its own rules, as before', () => {
    for (const rule of [LAST_SUNDAY, 'FREQ=YEARLY;WKST=MO;INTERVAL=1;BYMONTH=10;BYDAY=-1SU', 'FREQ=YEARLY;BYMONTH=10;BYMONTHDAY=25,26,27,28,29,30,31;BYDAY=SU']) {
      const { events } = parseIcsContent(
        calendar(zone('Elsewhere', rule), event('winter', ...inZone('Elsewhere')), event('summer', ...inZone('Elsewhere', '20260705'))),
        'cal'
      )
      expect(events.map((e) => e.dtStartUtc)).toEqual(['2026-01-05T08:00:00.000Z', '2026-07-05T07:00:00.000Z'])
    }
  })

  it('is worked out once for all the files that carry it', () => {
    // A name of its own: other tests' zones are remembered too.
    const files = Array.from({ length: 50 }, (_, i) => calendar(zone('Once', LAST_SUNDAY), event(`e${i}`, ...inZone('Once'))))
    for (const file of files) expect(parseIcsContent(file, 'cal').events[0].dtStartUtc).toBe('2026-01-05T08:00:00.000Z')
    expect(walks).toBe(2)
  })

  it('is one of a hundred or so a file may bring; the rest are read by name', () => {
    const names = Array.from({ length: 400 }, (_, i) => `Zone ${i}`)
    const file = calendar(...names.map((name) => zone(name, LAST_SUNDAY)), ...names.map((name) => event(name, ...inZone(name))))
    const { events, skipped } = parseIcsContent(file, 'cal')
    expect([events.length, skipped]).toEqual([400, 0])
    expect(steps).toBeLessThan(120_000)
  })

  it('is not listed again for every later year in the file', () => {
    const years = Array.from({ length: 200 }, (_, i) => 2101 + i * 10)
    const { events } = parseIcsContent(
      calendar(zone('Europe/Berlin', LAST_SUNDAY), ...years.map((y) => event(`y${y}`, ...inZone('Europe/Berlin', `${y}0105`)))),
      'cal'
    )
    expect(events.map((e) => e.dtStartUtc)).toEqual(years.map((y) => `${y}-01-05T08:00:00.000Z`))
    expect(steps).toBeLessThan(2_000)
  })

  it('with a rule that cannot be read costs its own events nothing but the rule', () => {
    const { events, skipped } = parseIcsContent(
      calendar(zone('Asia/Tokyo', LAST_SUNDAY).replaceAll('16010101T', 'garbage'), event('a', ...inZone('Asia/Tokyo')), event('b', 'DTSTART:20260105T090000Z')),
      'cal'
    )
    expect(skipped).toBe(0)
    expect(events.map((e) => e.dtStartUtc)).toEqual(['2026-01-05T00:00:00.000Z', '2026-01-05T09:00:00.000Z'])
  })

  it('is refused the same way in the copy an edit is merged into', () => {
    const mine = calendar(event('a', 'DTSTART:20260105T140000Z', 'DTEND:20260105T150000Z'))
    const theirs = calendar(zone('America/New_York', 'FREQ=SECONDLY'), event('a', ...inZone('America/New_York'), 'CATEGORIES:Kept'))
    expect(mergeServerCopy(mine, theirs, { tzid: 'America/New_York' })).toContain('CATEGORIES:Kept')
    expect(steps).toBe(0)
  })
})

describe('an event in a file', () => {
  it('that lasts for ever is left out, and the others stay', () => {
    const { events, skipped } = parseIcsContent(
      calendar(
        event('for ever', 'DTSTART:20260105T090000Z', 'DURATION:P9999999W'),
        event('an hour', 'DTSTART:20260105T090000Z', 'DURATION:PT1H')
      ),
      'cal'
    )
    expect(events.map((e) => [e.title, e.dtEndUtc])).toEqual([['an hour', '2026-01-05T10:00:00.000Z']])
    expect(skipped).toBe(1)
  })

  it('is read without looking through all the others', () => {
    const looks = vi.spyOn(ICAL.Component.prototype, 'getAllSubcomponents')
    const file = calendar(...Array.from({ length: 300 }, (_, i) => event(`e${i}`, 'DTSTART:20260105T090000Z')))
    expect(parseIcsContent(file, 'cal').events).toHaveLength(300)
    expect(looks.mock.calls.filter(([name]) => name === 'vevent')).toHaveLength(1)
  })

  it('with a hundred thousand parameters on a line is refused', () => {
    const line = `SUMMARY${';X=1'.repeat(100_000)}:a`
    expect(() => parseIcsContent(calendar(event('a', 'DTSTART:20260105T090000Z', line)), 'cal')).toThrow(/too many parameters/)
    // Long text is another matter, folded or not, and with colons in quotes.
    const text = 'word '.repeat(100_000)
    const folded = `DESCRIPTION;ALTREP="cid:a:b":${text.replace(/(.{70})/g, '$1\r\n ')}`
    expect(parseIcsContent(calendar(event('a', 'DTSTART:20260105T090000Z', folded)), 'cal').events[0].notes).toBe(text)
  })
})
