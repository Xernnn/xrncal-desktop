import { describe, expect, it } from 'vitest'
import {
  addDismissal,
  dismissalKey,
  dismissalStart,
  exchangeDismissals,
  mergeDismissals,
  readDismissals,
  writeDismissals,
  type Dismissal
} from '../src/shared/dismissal-sync'

const DAY = 24 * 60 * 60_000
/** 2026-01-01T00:06:40Z. */
const NOW = 1767226000000

/** The same text is in xrncal-android's DismissalSyncTest: what one writes the other reads. */
const SAMPLE = [
  '1',
  'gym-1@example.org|1767227400000|1767225900000|',
  'h\\u1ecdp \\u007c A\\u0026B|20260102|1767225900000|',
  '\\ud83c\\udfcb-1|1767312000000|1767139200000|'
].join('\n')
const LIST: Dismissal[] = [
  { uid: 'gym-1@example.org', start: '1767227400000', at: 1767225900000 },
  { uid: 'họp | A&B', start: '20260102', at: 1767225900000 },
  { uid: '\ud83c\udfcb-1', start: '1767312000000', at: 1767139200000 }
]

describe('dismissals shared with the phone', () => {
  it('are written as the phone reads them, and read back', () => {
    expect(writeDismissals(LIST)).toBe(SAMPLE)
    expect(readDismissals(SAMPLE)).toEqual(LIST)
    // In that order whatever order they come in.
    expect(mergeDismissals([...LIST].reverse())).toEqual(LIST)
  })

  it('name a timed date by its moment, an all-day one by its day', () => {
    expect(dismissalStart('2026-01-01T00:30:00.000Z', false)).toBe('1767227400000')
    expect(dismissalStart('2026-01-02T00:00:00.000Z', true)).toBe('20260102')
  })

  it('read what they can of a damaged text, and nothing of a later version', () => {
    expect(readDismissals(undefined)).toEqual([])
    expect(readDismissals(`${SAMPLE}\nbad|x|5|\n|1767227400000|5|\nbad|20261301|5|\nbad|5|\nbad|1767227400000|soon|`)).toEqual(LIST)
    expect(readDismissals(SAMPLE.replace(/\n/g, '\r\n'))).toEqual(LIST)
    expect(readDismissals('2\nwhatever')).toBeNull()
  })

  it('keep the later of two for one date', () => {
    const [gym] = LIST
    const later = { ...gym, at: gym.at + 1 }
    expect(exchangeDismissals([gym], [later], NOW)).toEqual({ kept: [later], wanted: null })
    expect(exchangeDismissals([later], [gym], NOW)).toEqual({ kept: [later], wanted: writeDismissals([later]) })
  })

  it('go once the start and the dismissal are both three days past, and nothing is written to be rid of them', () => {
    const at = (start: number, dismissed: number): Dismissal => ({ uid: 'a', start: String(start), at: dismissed })
    const old = at(NOW - 3 * DAY - 1, NOW - 3 * DAY - 1)
    const lately = at(NOW - 3 * DAY - 1, NOW - DAY)
    const ahead = at(NOW + DAY, NOW - 5 * DAY)
    expect(exchangeDismissals([old], [], NOW)).toEqual({ kept: [], wanted: null })
    expect(exchangeDismissals([], [old, ahead], NOW)).toEqual({ kept: [ahead], wanted: null })
    expect(exchangeDismissals([lately], [old, ahead], NOW).wanted).toBe(writeDismissals([lately, ahead]))
  })

  it('are no more than the 300 latest, and one there is no room for is not sent again and again', () => {
    let list: Dismissal[] = []
    for (let i = 0; i < 305; i++) list = addDismissal(list, `e${i}`, String(NOW), NOW + i)
    expect(list).toHaveLength(300)
    expect(list[0].uid).toBe('e304')
    expect(list[299].uid).toBe('e5')
    const early = { uid: 'early', start: String(NOW), at: NOW }
    expect(exchangeDismissals([early], list, NOW)).toEqual({ kept: list, wanted: null })
  })

  it('end the same everywhere, nothing lost, and quiet within two rounds whatever the clocks say', () => {
    let seed = 11
    const random = (n: number): number => (seed = (seed * 48271) % 2147483647) % n
    for (let history = 0; history < 2000; history++) {
      // Now and then room for a few only, so that being full is tried too.
      const max = history % 4 === 0 ? 4 : 300
      const skew = [0, (random(5) - 2) * DAY]
      const devices: Dismissal[][] = [[], []]
      const made: Dismissal[] = []
      let server: string | undefined
      let now = NOW
      const sync = (d: number): boolean => {
        const { kept, wanted } = exchangeDismissals(devices[d], readDismissals(server)!, now + skew[d], max)
        devices[d] = kept
        // Now and then another write lands on top.
        if (wanted !== null && random(6) > 0) server = wanted
        return wanted !== null
      }
      for (let step = 0; step < 25; step++) {
        now += random(DAY)
        const d = random(2)
        const start = random(3) === 0 ? dismissalStart(new Date(now + random(4) * DAY).toISOString(), true) : String(NOW + random(8) * DAY)
        const one = { uid: `event ${random(6)}`, start, at: now + skew[d] }
        devices[d] = addDismissal(devices[d], one.uid, one.start, one.at, max)
        made.push(one)
        if (random(2) === 0) sync(random(2))
        if (random(15) === 0) server = undefined
      }
      const settle = (d: number): boolean => {
        const { kept, wanted } = exchangeDismissals(devices[d], readDismissals(server)!, now + skew[d], max)
        devices[d] = kept
        if (wanted !== null) server = wanted
        return wanted !== null
      }
      for (let round = 0; round < 2; round++) for (const d of [0, 1]) settle(d)
      expect([settle(0), settle(1), settle(0), settle(1)]).toEqual([false, false, false, false])
      if (max === 4) continue

      const latest = now + Math.max(...skew)
      const all = exchangeDismissals(made, [], latest).kept
      for (const device of [...devices, readDismissals(server)!]) {
        const at = new Map(device.map((k) => [dismissalKey(k), k.at]))
        for (const d of all) expect(at.get(dismissalKey(d))).toBe(d.at)
      }
    }
  })
})
