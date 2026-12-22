import { DateTime } from 'luxon'

/**
 * Whether a memoised view would draw the same again. As React's own check, but
 * for dates by what they say: the page a swipe drew ahead was given a DateTime
 * of its own, equal to the one it gets when it becomes the page shown.
 */
export function samePageProps<T extends object>(before: T, after: T): boolean {
  const keys = Object.keys(after) as (keyof T)[]
  if (keys.length !== Object.keys(before).length) return false
  return keys.every((key) => {
    const a = before[key]
    const b = after[key]
    return Object.is(a, b) || (DateTime.isDateTime(a) && DateTime.isDateTime(b) && a.equals(b))
  })
}
