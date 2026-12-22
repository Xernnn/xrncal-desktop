import { describe, it, expect } from 'vitest'
import { SWIPE_AT_REST, SWIPE_IDLE_MS, settleMs, swipeMove, swipeRest, type SwipeState } from '../src/renderer/src/lib/swipe-gesture'

const WIDTH = 1000

/** Plays wheel events a frame apart, then lets them stop; what the page did. */
function play(packets: (number | [number, number])[], options: { from?: SwipeState; at?: number; gap?: number } = {}) {
  let state = options.from ?? SWIPE_AT_REST
  let now = options.at ?? 1000
  const steps: number[] = []
  const offsets: number[] = []
  for (const packet of packets) {
    const [dx, dy] = Array.isArray(packet) ? packet : [packet, 0]
    const result = swipeMove(state, dx, dy, now, WIDTH)
    state = result.state
    if (result.offset !== undefined) offsets.push(result.offset)
    if (result.letGo) steps.push(result.letGo.step)
    now += options.gap ?? 16
  }
  const lastMove = state
  const rest = swipeRest(state, WIDTH)
  if (rest.letGo) steps.push(rest.letGo.step)
  return { steps, offsets, state: rest.state, lastMove, now: now + SWIPE_IDLE_MS }
}

const inertia = (from: number): number[] => {
  const out: number[] = []
  for (let v = from; v >= 1; v *= 0.9) out.push(Math.round(v))
  return out
}

describe('a sideways swipe', () => {
  it('carries the page along, one pixel for each the fingers move', () => {
    const { offsets } = play([5, 5, 5, 5])
    expect(offsets).toEqual([-10, -15, -20])
  })

  it('turns the page on a quick flick, though it went a short way', () => {
    expect(play([8, 14, 20, 20, 12, 6]).steps).toEqual([1])
    expect(play([-8, -14, -20, -20, -12, -6]).steps).toEqual([-1])
  })

  it('puts the page back when it was only nudged', () => {
    expect(play([3, 3, 3, 3, 3, 3, 3, 3]).steps).toEqual([0])
  })

  it('turns the page pulled slowly past a fifth of the width, and not one pulled less', () => {
    expect(play(Array(60).fill(4)).steps).toEqual([1])
    expect(play(Array(40).fill(4)).steps).toEqual([0])
  })

  it('puts the page back when the fingers bring it back', () => {
    expect(play([...Array(20).fill(10), ...Array(16).fill(-10)]).steps).toEqual([0])
  })

  it('goes on with a swipe whose events were held up half way', () => {
    const half = play(Array(24).fill(5))
    expect(half.steps).toEqual([0])
    expect(play(Array(24).fill(5), { from: half.state, at: half.now + 30 }).steps).toEqual([1])
  })

  it('is one page however long the inertia goes on', () => {
    expect(play([10, 25, 40, ...inertia(40)]).steps).toEqual([1])
  })

  it('takes a second flick into the inertia of the first', () => {
    const first = play([10, 25, 40, ...inertia(40)])
    const second = play([10, 25, 40, ...inertia(40)], { from: first.lastMove, at: first.now - SWIPE_IDLE_MS })
    expect(second.steps).toEqual([1])
  })

  it('is one page for a wheel notch, at once', () => {
    expect(swipeMove(SWIPE_AT_REST, 240, 0, 1000, WIDTH).letGo?.step).toBe(1)
    expect(swipeMove(SWIPE_AT_REST, -120, 0, 1000, WIDTH).letGo?.step).toBe(-1)
  })

  it('leaves a scroll alone, however it drifts', () => {
    const { steps, offsets } = play([...Array(6).fill([1, 12]), ...Array(20).fill([9, 3])])
    expect(steps).toEqual([])
    expect(offsets).toEqual([])
  })

  it('starts afresh after a pause', () => {
    const scroll = play(Array(6).fill([0, 12]))
    expect(play([10, 25, 40, 12, 5], { from: scroll.lastMove, at: scroll.now + 400 }).steps).toEqual([1])
  })
})

describe('the slide after it', () => {
  it('goes at the speed the page was let go, within reason', () => {
    expect(settleMs(400, 2)).toBeLessThan(settleMs(400, 1))
    expect(settleMs(5000, 0)).toBe(320)
    expect(settleMs(5, 9)).toBe(140)
  })
})
