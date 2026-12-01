/**
 * How tall the all-day strip at the top of Day and Week is.
 *
 * The strip shows every row of all-day events in full up to
 * ALL_DAY_ROWS_SHOWN, and only past that stops growing and scrolls. It is
 * sized by whole rows, so the cap can never cut a row in half, and a day with
 * three all-day events takes three rows, not the whole cap.
 */

/** Rows of all-day events on screen before the strip scrolls. */
export const ALL_DAY_ROWS_SHOWN = 10

export interface AllDayStripMetrics {
  /** Height of one row of events, in px. */
  rowHeight: number
  /** Space between two rows, in px. */
  rowGap: number
  /** Fixed space the strip adds around its rows (padding, an empty lane to click in), in px. */
  extra: number
}

export interface AllDayStrip {
  /** Rows drawn in full without scrolling. */
  shownRows: number
  /** Whether the rows past the cap are reached by scrolling the strip. */
  scrolls: boolean
  /** Height of every row with its gaps and extra space: what the strip holds. */
  contentHeight: number
  /** Height of the strip itself: its rows up to the cap, and no taller. */
  height: number
}

function heightOfRows(rows: number, m: AllDayStripMetrics): number {
  return (rows > 0 ? rows * m.rowHeight + (rows - 1) * m.rowGap : 0) + m.extra
}

export function allDayStrip(rows: number, metrics: AllDayStripMetrics): AllDayStrip {
  const count = Math.max(0, Math.floor(rows))
  const shownRows = Math.min(count, ALL_DAY_ROWS_SHOWN)
  return {
    shownRows,
    scrolls: count > ALL_DAY_ROWS_SHOWN,
    contentHeight: heightOfRows(count, metrics),
    height: heightOfRows(shownRows, metrics)
  }
}

/** The tallest the strip gets: ALL_DAY_ROWS_SHOWN rows. */
export function allDayStripMaxHeight(metrics: AllDayStripMetrics): number {
  return heightOfRows(ALL_DAY_ROWS_SHOWN, metrics)
}
