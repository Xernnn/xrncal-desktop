import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { DateTime } from 'luxon'
import { SWIPE_AT_REST, SWIPE_IDLE_MS, settleMs, swipeMove, swipeRest } from '../lib/swipe-gesture'

const SETTLE_EASING = 'cubic-bezier(0.22, 1, 0.36, 1)'

export type PagerAxis = 'x' | 'y'

interface Beside {
  key: string
  anchor: DateTime
  /** Where it lies: before the page shown, or after it. */
  side: -1 | 1
  axis: PagerAxis
}

interface SwipePagerProps {
  /** The date the page is drawn for. A new page slides in from its side. */
  anchor: DateTime
  /** Tells pages apart: dates of one page share it. */
  keyOf: (anchor: DateTime) => string
  /** The anchor a page before or after this one. */
  neighbourOf: (anchor: DateTime, direction: -1 | 1) => DateTime
  /** A swipe turned the page. */
  onStep: (direction: -1 | 1) => void
  /** `active` is the page shown; the other is only on its way in or out. */
  renderPage: (anchor: DateTime, active: boolean) => React.ReactNode
  /** Set to 'y' just before a step that should slide up or down (a wheel over Month). */
  axisRef?: React.RefObject<PagerAxis>
}

const stillMotion = (): boolean => window.matchMedia('(prefers-reduced-motion: reduce)').matches

const shift = (axis: PagerAxis, px: number): string => (axis === 'x' ? `translate3d(${px}px,0,0)` : `translate3d(0,${px}px,0)`)

/**
 * Week, Day and Month as pages side by side. A sideways two-finger swipe pulls
 * the page along under the fingers, with the next one beside it; let go, it
 * settles with the speed it had. Every other way of turning the page (arrows,
 * keys, Today, a date picked) slides the same way.
 *
 * At rest only the page shown exists. The neighbour is drawn when a swipe
 * starts and keeps its place in the DOM when it becomes the page shown, so
 * turning costs one page's drawing, not two, and nothing jumps. The movement
 * itself is one transform on the track, outside React.
 */
export const SwipePager: React.FC<SwipePagerProps> = ({ anchor, keyOf, neighbourOf, onStep, renderPage, axisRef }) => {
  const rootRef = useRef<HTMLDivElement>(null)
  const trackRef = useRef<HTMLDivElement>(null)
  const settling = useRef<Animation | null>(null)
  /** The track's offset while it follows the fingers. */
  const offset = useRef(0)
  /** The speed the fingers left with, for the slide that follows. */
  const releaseSpeed = useRef(0)

  const key = keyOf(anchor)
  const [shown, setShown] = useState({ key, anchor })
  const [beside, setBeside] = useState<Beside | null>(null)
  // The page just left lies beside the new one from this very render on, so
  // the first frame already has both.
  if (shown.key !== key) {
    // eslint-disable-next-line react-hooks/refs
    const axis = axisRef?.current ?? 'x'
    setShown({ key, anchor })
    setBeside({ key: shown.key, anchor: shown.anchor, side: anchor > shown.anchor ? -1 : 1, axis })
  }

  /** Where the track is now, mid-slide included; it is held there. */
  const hold = useCallback((axis: PagerAxis): number => {
    const track = trackRef.current
    if (!track) return 0
    if (settling.current) {
      const at = new DOMMatrix(getComputedStyle(track).transform)
      offset.current = axis === 'x' ? at.m41 : at.m42
      settling.current.onfinish = null
      settling.current.cancel()
      settling.current = null
      track.style.transform = shift(axis, offset.current)
    }
    return offset.current
  }, [])

  const settle = useCallback((from: number, axis: PagerAxis) => {
    const track = trackRef.current
    if (!track) return
    const done = (): void => {
      settling.current = null
      offset.current = 0
      track.style.transform = ''
      setBeside(null)
    }
    const speed = releaseSpeed.current
    releaseSpeed.current = 0
    if (stillMotion() || Math.abs(from) < 1) return done()
    const slide = track.animate([{ transform: shift(axis, from) }, { transform: shift(axis, 0) }], {
      duration: settleMs(from, speed),
      easing: SETTLE_EASING
    })
    track.style.transform = ''
    slide.onfinish = done
    settling.current = slide
  }, [])

  // The page turned: the new one starts where it lay beside the old one.
  const turnedTo = useRef(key)
  useLayoutEffect(() => {
    if (turnedTo.current === key) return
    turnedTo.current = key
    const root = rootRef.current
    if (axisRef) axisRef.current = 'x'
    if (!root || !beside) return
    const size = beside.axis === 'x' ? root.clientWidth : root.clientHeight
    // Turned again mid-slide, it goes on from where it is, at most a page away.
    const from = hold(beside.axis) - beside.side * size
    settle(Math.max(-size, Math.min(size, from)), beside.axis)
  }, [key, beside, axisRef, hold, settle])

  const latest = useRef({ anchor, keyOf, neighbourOf, onStep })
  useLayoutEffect(() => {
    latest.current = { anchor, keyOf, neighbourOf, onStep }
  })

  useEffect(() => {
    const root = rootRef.current
    if (!root) return
    let swipe = SWIPE_AT_REST
    /** Where the track was when this swipe took hold of it. */
    let base = 0
    let rest: number | undefined

    const letGo = (step: -1 | 0 | 1, speed: number): void => {
      releaseSpeed.current = speed
      if (step === 0) settle(hold('x'), 'x')
      else latest.current.onStep(step)
    }

    const follow = (to: number): void => {
      const track = trackRef.current
      if (!track) return
      const width = root.clientWidth
      const at = Math.max(-width, Math.min(width, base + to))
      offset.current = at
      track.style.transform = shift('x', at)
      const side = at < 0 ? 1 : -1
      const { anchor: here, keyOf: name, neighbourOf: next } = latest.current
      const other = next(here, side)
      const otherKey = name(other)
      setBeside((b) => (b?.key === otherKey && b.side === side && b.axis === 'x' ? b : { key: otherKey, anchor: other, side, axis: 'x' }))
    }

    const onWheel = (e: WheelEvent): void => {
      // A pinch is Ctrl+wheel; zoomed in, a swipe moves about the page.
      if (e.ctrlKey || (window.visualViewport?.scale ?? 1) > 1.01) return
      if (document.body.classList.contains('is-dnd-active')) return
      const dx = e.shiftKey && e.deltaX === 0 ? e.deltaY : e.deltaX
      const dy = e.shiftKey && e.deltaX === 0 ? 0 : e.deltaY
      const was = swipe.phase
      const result = swipeMove(swipe, dx, dy, e.timeStamp, root.clientWidth)
      swipe = result.state
      const ours = swipe.phase === 'swiping' || swipe.phase === 'let-go'
      if (ours) {
        e.preventDefault()
        // Not also a step for the page's own wheel handler.
        e.stopPropagation()
      }
      if (swipe.phase === 'swiping' && was !== 'swiping') base = hold('x') + swipe.x - dx
      if (result.offset !== undefined) follow(result.offset)
      window.clearTimeout(rest)
      if (result.letGo) letGo(result.letGo.step, result.letGo.speed)
      else if (swipe.phase === 'swiping') {
        rest = window.setTimeout(() => {
          const settled = swipeRest(swipe, root.clientWidth)
          swipe = settled.state
          if (settled.letGo) letGo(settled.letGo.step, settled.letGo.speed)
        }, SWIPE_IDLE_MS)
      }
    }

    root.addEventListener('wheel', onWheel, { passive: false })
    return () => {
      window.clearTimeout(rest)
      root.removeEventListener('wheel', onWheel)
    }
  }, [hold, settle])

  useEffect(() => () => settling.current?.cancel(), [])

  const page = (id: string, at: DateTime, side: -1 | 0 | 1, axis: PagerAxis): React.ReactNode => (
    <div
      key={id}
      className="absolute inset-0 flex flex-col"
      style={side === 0 ? undefined : { transform: axis === 'x' ? `translateX(${side * 100}%)` : `translateY(${side * 100}%)` }}
      inert={side !== 0}
      data-page={side === 0 ? 'shown' : 'beside'}
    >
      {renderPage(at, side === 0)}
    </div>
  )
  // By date, never "shown first": React would move a page to reorder them, and
  // a page moved in the DOM loses its scroll position.
  const other = beside && beside.key !== key ? page(beside.key, beside.anchor, beside.side, beside.axis) : null

  return (
    <div ref={rootRef} className="relative min-h-0 min-w-0 flex-1 overflow-hidden">
      <div ref={trackRef} className="absolute inset-0">
        {beside?.side === -1 && other}
        {page(key, anchor, 0, 'x')}
        {beside?.side === 1 && other}
      </div>
    </div>
  )
}

export default SwipePager
