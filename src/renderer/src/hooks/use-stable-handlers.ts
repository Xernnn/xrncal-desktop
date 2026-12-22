import { useLayoutEffect, useRef, useState } from 'react'

type Handlers = Record<string, (...args: never[]) => unknown>

/**
 * The same functions for the life of the component, each calling the latest one
 * given. The calendar views are memoised; a handler that is new on every render
 * would draw all of them again for each key typed in the editor over them.
 */
export function useStableHandlers<T extends Handlers>(handlers: T): T {
  const latest = useRef(handlers)
  useLayoutEffect(() => {
    latest.current = handlers
  })
  const [stable] = useState(
    // The ref is read when a handler is called, never here.
    // eslint-disable-next-line react-hooks/refs
    () =>
      Object.fromEntries(
        Object.keys(handlers).map((name) => [name, (...args: never[]) => latest.current[name](...args)])
      ) as T
  )
  return stable
}
