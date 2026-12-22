import { describe, it, expect } from 'vitest'
import {
  wheelNavigation,
  WHEEL_DELTA_THRESHOLD,
  WHEEL_GESTURE_GAP_MS,
  type ScrollerMetrics
} from '../src/renderer/src/lib/wheel-navigation'

/**
 * The two things this has to get right are "one flick is one step" and "an
 * inner scroller gets the gesture until it runs out" - the second is what lets
 * Day and Week's all-day strip reveal its hidden lanes before the wheel moves
 * on to the next day or week.
 */

/** A scroller with room left in both directions. */
const midway: ScrollerMetrics = { scrollTop: 400, scrollHeight: 1440, clientHeight: 600 }
const atTop: ScrollerMetrics = { scrollTop: 0, scrollHeight: 1440, clientHeight: 600 }
const atBottom: ScrollerMetrics = { scrollTop: 840, scrollHeight: 1440, clientHeight: 600 }
/** Month view: the page fits, so there is nothing to scroll. */
const noSlack: ScrollerMetrics = { scrollTop: 0, scrollHeight: 600, clientHeight: 600 }

describe('wheelNavigation', () => {
  it('steps forward on a downward flick', () => {
    expect(wheelNavigation({ deltaY: 120, now: 1000, lastWheelAt: 0 }).step).toBe(1)
  })

  it('steps back on an upward flick', () => {
    expect(wheelNavigation({ deltaY: -120, now: 1000, lastWheelAt: 0 }).step).toBe(-1)
  })

  it('steps forward or back on horizontal touchpad movement', () => {
    expect(wheelNavigation({ deltaX: 120, deltaY: 0, now: 1000, lastWheelAt: 0 }).step).toBe(1)
    expect(wheelNavigation({ deltaX: -120, deltaY: 0, now: 1000, lastWheelAt: 0 }).step).toBe(-1)
  })

  it('can navigate horizontally while leaving vertical movement to the time scroller', () => {
    expect(wheelNavigation({ deltaX: 0, deltaY: 120, horizontalOnly: true, now: 1000, lastWheelAt: 0 }).step).toBe(0)
    expect(wheelNavigation({ deltaX: 120, deltaY: 0, horizontalOnly: true, now: 1000, lastWheelAt: 0 }).step).toBe(1)
  })

  it('accumulates small horizontal packets and tolerates vertical noise in Week', () => {
    let state = { lastWheelAt: 0, pendingDeltaX: 0, pendingDeltaY: 0, gestureLocked: false }
    const steps: number[] = []
    for (const [now, deltaX, deltaY] of [[1000, 3, 1], [1016, 3, 1], [1032, 3, 1]] as const) {
      const outcome = wheelNavigation({
        deltaX,
        deltaY,
        horizontalOnly: true,
        now,
        ...state
      })
      state = outcome
      steps.push(outcome.step)
    }
    expect(steps).toEqual([0, 0, 1])
  })

  it('does not navigate on vertical Week scroll, even when packets are fragmented', () => {
    let state = { lastWheelAt: 0, pendingDeltaX: 0, pendingDeltaY: 0, gestureLocked: false }
    const steps: number[] = []
    for (const [now, deltaX, deltaY] of [[1000, 1, 4], [1016, 1, 4], [1032, 1, 4], [1048, 1, 4]] as const) {
      const outcome = wheelNavigation({
        deltaX,
        deltaY,
        horizontalOnly: true,
        now,
        ...state
      })
      state = outcome
      steps.push(outcome.step)
    }
    expect(steps.every((step) => step === 0)).toBe(true)
  })

  it('takes only one Week step during a fragmented horizontal flick', () => {
    let state = { lastWheelAt: 0, pendingDeltaX: 0, pendingDeltaY: 0, gestureLocked: false }
    const steps: number[] = []
    for (let now = 1000; now < 1300; now += 16) {
      const outcome = wheelNavigation({ deltaX: 3, deltaY: 0, horizontalOnly: true, now, ...state })
      state = outcome
      steps.push(outcome.step)
    }
    expect(steps.filter((step) => step !== 0)).toEqual([1])
  })

  it('uses the stronger axis for a diagonal touchpad movement', () => {
    expect(wheelNavigation({ deltaX: 100, deltaY: -50, now: 1000, lastWheelAt: 0 }).step).toBe(1)
    expect(wheelNavigation({ deltaX: 50, deltaY: -100, now: 1000, lastWheelAt: 0 }).step).toBe(-1)
  })

  it('ignores the small deltas a trackpad emits while settling', () => {
    const out = wheelNavigation({
      deltaY: WHEEL_DELTA_THRESHOLD - 1,
      now: 1000,
      lastWheelAt: 300
    })
    expect(out.step).toBe(0)
    // And it does not touch the gesture clock, so it can neither arm the next
    // step nor keep one suppressed.
    expect(out.lastWheelAt).toBe(300)
  })

  it('takes one step per flick, however long its inertia runs', () => {
    let last = 0
    const steps: number[] = []
    // One flick: an event every 16ms for half a second.
    for (let t = 1000; t < 1500; t += 16) {
      const out = wheelNavigation({ deltaY: 40, now: t, lastWheelAt: last })
      last = out.lastWheelAt
      steps.push(out.step)
    }
    expect(steps.filter((s) => s !== 0)).toEqual([1])
  })

  it('steps again once the gesture has ended', () => {
    const first = wheelNavigation({ deltaY: 120, now: 1000, lastWheelAt: 0 })
    const next = wheelNavigation({
      deltaY: 120,
      now: 1000 + WHEEL_GESTURE_GAP_MS,
      lastWheelAt: first.lastWheelAt
    })
    expect(next.step).toBe(1)
  })

  it('lets a scroller with room left keep the gesture', () => {
    expect(wheelNavigation({ deltaY: 120, now: 1000, lastWheelAt: 0, scroller: midway }).step).toBe(0)
    expect(wheelNavigation({ deltaY: -120, now: 1000, lastWheelAt: 0, scroller: midway }).step).toBe(0)
  })

  it('lets a horizontal swipe navigate even when the pointer is in a vertical scroller', () => {
    expect(wheelNavigation({ deltaX: 120, deltaY: 0, now: 1000, lastWheelAt: 0, scroller: midway }).step).toBe(1)
  })

  it('steps once the scroller is against the edge the wheel is pushing', () => {
    expect(wheelNavigation({ deltaY: 120, now: 1000, lastWheelAt: 0, scroller: atBottom }).step).toBe(1)
    expect(wheelNavigation({ deltaY: -120, now: 1000, lastWheelAt: 0, scroller: atTop }).step).toBe(-1)
  })

  it('still scrolls away from the edge it is resting on', () => {
    expect(wheelNavigation({ deltaY: -120, now: 1000, lastWheelAt: 0, scroller: atBottom }).step).toBe(0)
    expect(wheelNavigation({ deltaY: 120, now: 1000, lastWheelAt: 0, scroller: atTop }).step).toBe(0)
  })

  it('does not scroll to the end and step on the same flick', () => {
    // Reaching the last all-day lane mid-flick must not also move the week:
    // the events the scroller consumed are part of the gesture too.
    let last = 0
    let scroller = midway
    const steps: number[] = []
    for (let t = 1000; t < 1400; t += 16) {
      const out = wheelNavigation({ deltaY: 60, now: t, lastWheelAt: last, scroller })
      last = out.lastWheelAt
      steps.push(out.step)
      if (t > 1100) scroller = atBottom
    }
    expect(steps.every((s) => s === 0)).toBe(true)
  })

  it('treats a container with nothing to scroll as no scroller at all', () => {
    expect(wheelNavigation({ deltaY: 120, now: 1000, lastWheelAt: 0, scroller: noSlack }).step).toBe(1)
  })
})
