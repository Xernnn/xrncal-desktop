/**
 * A sideways two-finger swipe, from the wheel events a trackpad sends, as a
 * page that follows the fingers. Pure: `SwipePager` owns the DOM and the
 * clock, this decides how far the page has gone and when it is let go.
 *
 * A wheel event says nothing about fingers. They have left when the movement
 * dies away (the system goes on sending a flick's inertia, ever smaller) or
 * when nothing more arrives, and the page settles then: on the next one after
 * a flick, or once it has been pulled far enough, else back where it was.
 */

/** Movement below this is a trackpad settling, not a swipe. */
const START_PX = 8
/** Up or down past this first, it is a scroll, whatever sideways drift follows. */
const SCROLL_PX = 24
/** One event this big is a mouse wheel's notch (Shift+wheel): a step at once. */
const NOTCH_PX = 100
/** As fast as this (px/ms), letting go turns the page however short the way. */
const FLICK_SPEED = 0.4
/** Pulled this much of the width, letting go turns the page however slowly. */
const FAR_ENOUGH = 0.2
/** Nothing for this long: the fingers rest or have left. */
export const SWIPE_IDLE_MS = 90
/** Nothing for this long: the next event is a new gesture. */
const GESTURE_GAP_MS = 220

export interface SwipeState {
  /** 'paused': gone back for want of movement, but picked up again if more comes. */
  phase: 'idle' | 'swiping' | 'paused' | 'scrolling' | 'let-go'
  /** How far the fingers have gone; right to left is positive, towards the next page. */
  x: number
  y: number
  /** px/ms, smoothed, and the fastest it has been. */
  speed: number
  peak: number
  lastAt: number
  /** While let go: the smallest event of the inertia so far. */
  ebb: number
}

export const SWIPE_AT_REST: SwipeState = { phase: 'idle', x: 0, y: 0, speed: 0, peak: 0, lastAt: -Infinity, ebb: Infinity }

export interface SwipeResult {
  state: SwipeState
  /** The page's own offset while it follows the fingers. */
  offset?: number
  /** The page was let go: which way it turns (0: back), at what speed. */
  letGo?: { step: -1 | 0 | 1; speed: number }
}

const direction = (n: number): 1 | -1 => (n > 0 ? 1 : -1)

export function swipeMove(before: SwipeState, dx: number, dy: number, now: number, width: number): SwipeResult {
  let state = before
  const size = Math.abs(dx)
  if (now - state.lastAt >= GESTURE_GAP_MS) state = SWIPE_AT_REST
  // Inertia only shrinks: a push well above where it had sunk to is a new swipe.
  else if (state.phase === 'let-go' && size >= 14 && size > state.ebb * 3) state = SWIPE_AT_REST

  if (state.phase === 'let-go') {
    return { state: { ...state, lastAt: now, ebb: Math.min(state.ebb, Math.max(size, 4)) } }
  }
  if (state.phase === 'scrolling') return { state: { ...state, lastAt: now } }

  if (state.phase === 'idle' && size >= NOTCH_PX && size > Math.abs(dy)) {
    return { state: { ...SWIPE_AT_REST, phase: 'let-go', lastAt: now }, letGo: { step: direction(dx), speed: 0 } }
  }

  const x = state.x + dx
  const y = state.y + dy
  const elapsed = Math.min(50, Math.max(8, now - state.lastAt))
  const speed = state.phase === 'idle' && state.x === 0 ? dx / 16 : state.speed * 0.5 + (dx / elapsed) * 0.5
  const next: SwipeState = { ...state, phase: state.phase === 'paused' ? 'swiping' : state.phase, x, y, speed, peak: Math.max(state.peak, Math.abs(speed)), lastAt: now }

  if (state.phase === 'idle') {
    if (Math.abs(x) >= START_PX && Math.abs(x) > Math.abs(y)) next.phase = 'swiping'
    else {
      if (Math.abs(y) >= SCROLL_PX) next.phase = 'scrolling'
      return { state: next }
    }
  }

  // Dying away after a flick, still going the way the page went: let go.
  const onward = direction(speed) === direction(x)
  const flicked = onward && next.peak >= FLICK_SPEED && Math.abs(speed) < next.peak * 0.6 && Math.abs(x) >= 3 * START_PX
  if (flicked || Math.abs(x) >= width / 2) {
    return {
      state: { ...next, phase: 'let-go', ebb: Math.max(size, 4) },
      offset: -x,
      letGo: { step: direction(x), speed: next.peak }
    }
  }
  return { state: next, offset: -x }
}

/** Nothing has come for SWIPE_IDLE_MS: settle a page still following the fingers. */
export function swipeRest(state: SwipeState, width: number): SwipeResult {
  if (state.phase !== 'swiping') return { state }
  const onward = direction(state.speed) === direction(state.x)
  const flicked = onward && Math.abs(state.speed) >= FLICK_SPEED
  const pulled = Math.abs(state.x) >= width * FAR_ENOUGH && (onward || Math.abs(state.speed) < FLICK_SPEED)
  if (flicked || pulled) {
    return { state: { ...state, phase: 'let-go', ebb: 4 }, letGo: { step: direction(state.x), speed: Math.abs(state.speed) } }
  }
  // Events held up by a busy moment look like fingers at rest: what comes next
  // still counts towards the same swipe.
  return { state: { ...state, phase: 'paused', speed: 0, peak: 0 }, letGo: { step: 0, speed: Math.abs(state.speed) } }
}

/** How long the page takes over the rest of its way: at the speed it was let go, within reason. */
export function settleMs(distance: number, speed: number): number {
  const at = Math.max(speed, 0.9)
  // The easing starts about three times faster than its average.
  return Math.round(Math.min(320, Math.max(140, (Math.abs(distance) / at) * 0.9)))
}
