import { useLayoutEffect, type RefObject } from 'react'

/** Where the hours of Week and Day are scrolled to; null until either has been. */
export type HoursScroll = RefObject<number | null>

/**
 * Puts a page's hours where the last page's were, before it is painted, and
 * remembers where they are left. Every week and day used to open at the start
 * hour: a page swiped in beside another at a different hour would jump.
 */
export function useHoursScroll(
  scroller: RefObject<HTMLElement | null>,
  shared: HoursScroll | undefined,
  startTop: number
): void {
  useLayoutEffect(() => {
    const el = scroller.current
    if (!el) return
    el.scrollTo({ top: shared?.current ?? startTop, behavior: 'instant' })
    if (!shared) return
    const remember = (): void => {
      // Not a page on its way in or out: only the one shown is scrolled by hand.
      if (!el.closest('[inert]')) shared.current = el.scrollTop
    }
    el.addEventListener('scroll', remember, { passive: true })
    return () => el.removeEventListener('scroll', remember)
    // The start hour and the hour's height place it when they are changed too.
  }, [scroller, shared, startTop])
}
