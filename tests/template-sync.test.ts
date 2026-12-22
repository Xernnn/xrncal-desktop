import { describe, expect, it } from 'vitest'
import { MAX_EVENT_TEMPLATES, parseEventTemplates, type EventTemplate } from '../src/shared/event-templates'
import {
  dropTemplate,
  keepTemplate,
  mergeKept,
  parseKept,
  readShared,
  serializeKept,
  writeShared,
  type KeptTemplate
} from '../src/shared/template-sync'

const ORIGIN = 'https://dav.example'
const gym: EventTemplate = {
  title: '🏋️ Gym | A&B',
  allDay: false,
  minutes: 90,
  days: 1,
  startTime: '18:00',
  calendarId: `${ORIGIN}/alex/work/`,
  color: '#0b8043',
  location: 'Phòng 3\\2',
  reminders: [{ minutesBefore: 30 }, { minutesBefore: 10, method: 'email' }]
}
const trip: EventTemplate = { title: 'Trip', allDay: true, minutes: 60, days: 3 }
const titles = (list: KeptTemplate[]): string[] => list.filter((k) => k.template).map((k) => k.template!.title)

/** The same text is in xrncal-android's TemplateSyncTest: what one writes the other reads. */
const SAMPLE = [
  '1',
  'gym a b|1767225600000|\\ud83c\\udfcb\\ufe0f Gym \\u007c A\\u0026B|0|90|1|18:00|/alex/work/|#0b8043|Ph\\u00f2ng 3\\u005c2|30,10e|',
  'run|1767225599000|',
  'trip|2|Trip|1|60|3|||||-|'
].join('\n')

describe('templates shared with the phone', () => {
  it('are written as the phone reads them, and read back', () => {
    const list: KeptTemplate[] = [
      { key: 'trip', at: 2, template: trip },
      { key: 'gym a b', at: 1767225600000, template: gym },
      { key: 'run', at: 1767225599000, template: null }
    ]
    expect(writeShared(list, ORIGIN)).toBe(SAMPLE)
    expect(readShared(SAMPLE, ORIGIN)).toEqual([list[1], list[2], list[0]])
    expect(parseKept(serializeKept(list))).toEqual(list)
  })

  it('have the key the phone gives them', () => {
    const keys = ['🏋️ Gym', 'Họp  NHÓM', 'Đá bóng (sân 3)', '🎉', 'Straße', 'İstanbul'].map((title) => keepTemplate([], { ...trip, title }, 1)[0].key)
    expect(keys).toEqual(['gym', 'hop nhom', 'da bong san 3', '🎉', 'straße', 'istanbul'])
  })

  it('leave out a calendar that is not on the server, and keep it here', () => {
    const here = keepTemplate([], { ...trip, calendarId: 'calendar-local-default' }, 5)
    const text = writeShared(here, ORIGIN)
    expect(text).not.toContain('calendar-local')
    expect(mergeKept(here, readShared(text, ORIGIN)!, ORIGIN)).toEqual(here)
  })

  it('read what they can of a damaged text, and nothing of a later version', () => {
    expect(readShared(undefined, ORIGIN)).toEqual([])
    expect(titles(readShared(`${SAMPLE}\nbad|x|Bad|\n|1|\nshort|3|Short|0|60|1|`, ORIGIN)!)).toHaveLength(2)
    expect(readShared('2\nwhatever', ORIGIN)).toBeNull()
  })

  it('come from before they were shared in the order they were in', () => {
    const kept = parseKept(JSON.stringify([gym, trip]))
    expect(titles(readShared(writeShared(kept, ORIGIN), ORIGIN)!)).toEqual([gym.title, 'Trip'])
    // Older than any saved since.
    expect(titles(mergeKept(kept, keepTemplate([], { ...trip, title: 'New' }, 1000), ORIGIN))[0]).toBe('New')
  })

  it('stay deleted, and come back when saved again', () => {
    const both = keepTemplate(keepTemplate([], gym, 100), trip, 101)
    const deleted = dropTemplate(both, 'Trip', 50) // a clock that is behind
    expect(titles(mergeKept(both, deleted, ORIGIN))).toEqual([gym.title])
    expect(titles(mergeKept(deleted, both, ORIGIN))).toEqual([gym.title])
    expect(parseEventTemplates(serializeKept(deleted)).map((t) => t.title)).toEqual([gym.title])
    expect(titles(mergeKept(deleted, keepTemplate(deleted, trip, 60), ORIGIN))).toEqual(['Trip', gym.title])
  })

  it('keep one per title, and no more than are listed', () => {
    let list = keepTemplate(keepTemplate([], gym, 1), { ...gym, title: 'gym a b', minutes: 120 }, 2)
    expect(titles(list)).toEqual(['gym a b'])
    for (let i = 0; i < MAX_EVENT_TEMPLATES + 5; i++) list = keepTemplate(list, { ...trip, title: `T${i}` }, 10 + i)
    expect(titles(list)).toHaveLength(MAX_EVENT_TEMPLATES)
  })

  it('end the same everywhere whatever each device does, with nothing left to send', () => {
    let seed = 7
    const random = (n: number): number => (seed = (seed * 48271) % 2147483647) % n
    for (let round = 0; round < 300; round++) {
      const devices: KeptTemplate[][] = [[], [], []]
      let server: string | undefined
      const sync = (d: number): boolean => {
        const there = readShared(server, ORIGIN)!
        devices[d] = parseKept(serializeKept(mergeKept(devices[d], there, ORIGIN)))
        const wanted = writeShared(devices[d], ORIGIN)
        if (wanted === writeShared(there, ORIGIN)) return false
        // Now and then another device's write lands on top, or the server forgets.
        if (random(5) > 0) server = wanted
        return true
      }
      for (let step = 0; step < 25; step++) {
        const d = random(3)
        const title = `Event ${random(6)}`
        const now = random(12) // clocks that disagree, and the same moment twice
        if (random(3) === 0) devices[d] = dropTemplate(devices[d], title, now)
        else devices[d] = keepTemplate(devices[d], { ...trip, title, minutes: random(3) * 30 }, now)
        if (random(2) === 0) sync(random(3))
        if (random(20) === 0) server = undefined
      }
      for (let i = 0; i < 60; i++) sync(i % 3)
      expect([sync(0), sync(1), sync(2)]).toEqual([false, false, false])
      expect(devices[1]).toEqual(devices[0])
      expect(devices[2]).toEqual(devices[0])
    }
  })
})
