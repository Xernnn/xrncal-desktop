import React, { useCallback, useRef } from 'react'
import { wheelNavigation, type ScrollerMetrics } from '../lib/wheel-navigation'

interface WheelNavigationOptions {
  onPrev?: () => void
  onNext?: () => void
  /** Vertical navigation is limited to this band when the handler is on the whole view. */
  verticalAreaRef?: React.RefObject<HTMLElement | null>
  /** Another vertical navigation band, such as Day's all-day lane. */
  secondVerticalAreaRef?: React.RefObject<HTMLElement | null>
  /**
   * A scroll container inside the region this is attached to, when there is
   * one. The wheel only defers to it while the pointer is actually inside it -
   * wheeling over the day names next to it navigates at once.
   */
  scrollerRef?: React.RefObject<HTMLElement | null>
}

/**
 * Wheel and two-finger scroll, up and down, to navigate: Month and Year from
 * their root, Day from its header. A sideways swipe is taken by `SwipePager`
 * before it gets here. A pinch arrives as Ctrl+wheel in Chromium and is left to
 * the page's native zoom.
 *
 * Returns a handler for `onWheel`; the step maths lives in
 * `lib/wheel-navigation.ts` and is unit-tested without a DOM.
 */
export function useWheelNavigation({
  onPrev,
  onNext,
  verticalAreaRef,
  secondVerticalAreaRef,
  scrollerRef
}: WheelNavigationOptions): (e: React.WheelEvent) => void {
  const lastWheelAt = useRef(0)

  return useCallback(
    (e: React.WheelEvent) => {
      // Chromium reports a touchpad pinch as Ctrl+wheel. Let its native page
      // zoom handle that gesture instead of treating it as date navigation.
      if (e.ctrlKey) return

      const target = e.target as Node | null

      // React bubbles events through the component tree, so a wheel inside a
      // portalled overlay this view rendered (the day peek popover, the drop
      // action menu) arrives here too. Those scroll themselves; DOM
      // containment is what tells them apart from the canvas.
      if (target && !e.currentTarget.contains(target)) return

      // Day keeps ordinary vertical scrolling in its hour grid.
      const horizontal = Math.abs(e.deltaX) > Math.abs(e.deltaY)
      const verticalArea = verticalAreaRef?.current ?? null
      const secondVerticalArea = secondVerticalAreaRef?.current ?? null
      const inVerticalArea = Boolean(
        target && (verticalArea?.contains(target) || secondVerticalArea?.contains(target))
      )
      if (!horizontal && (verticalArea || secondVerticalArea) && target && !inVerticalArea) return

      const el = scrollerRef?.current ?? null
      const inside = el !== null && target !== null && el.contains(target)
      const scroller: ScrollerMetrics | null =
        inside && el
          ? { scrollTop: el.scrollTop, scrollHeight: el.scrollHeight, clientHeight: el.clientHeight }
          : null

      const outcome = wheelNavigation({
        deltaX: e.deltaX,
        deltaY: e.deltaY,
        now: Date.now(),
        lastWheelAt: lastWheelAt.current,
        scroller
      })
      lastWheelAt.current = outcome.lastWheelAt

      if (outcome.step === 1) onNext?.()
      else if (outcome.step === -1) onPrev?.()
    },
    [onPrev, onNext, verticalAreaRef, secondVerticalAreaRef, scrollerRef]
  )
}
