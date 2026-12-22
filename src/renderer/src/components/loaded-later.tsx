import React, { useEffect, useState } from 'react'

export interface LoadedLater<P extends object> {
  (props: P): React.ReactNode
  /** Fetch it now, so that opening it waits for nothing. */
  preload: () => Promise<void>
}

/**
 * A dialog left out of the first load: fetched when the page is idle
 * (`preload`), or when it is first opened. `isOpen` says when that is, from its
 * props; once opened it stays mounted and minds that itself, so it can still
 * animate closed.
 *
 * Not React.lazy: a Suspense boundary that has shown its fallback holds the
 * real thing back for up to 300 ms, even when it is already loaded, which made
 * the first opening of every dialog slow.
 */
export function loadedLater<P extends object>(
  load: () => Promise<{ default: React.ComponentType<P> }>,
  isOpen: (props: P) => boolean = () => true
): LoadedLater<P> {
  let Dialog: React.ComponentType<P> | null = null
  const fetchIt = async (): Promise<void> => {
    Dialog ??= (await load()).default
  }

  const Later = (props: P): React.ReactNode => {
    const open = isOpen(props)
    const [opened, setOpened] = useState(open)
    const [, setLoaded] = useState(Dialog !== null)
    if (open && !opened) setOpened(true)
    const wanted = open || opened

    useEffect(() => {
      if (!wanted || Dialog) return
      let gone = false
      void fetchIt().then(() => {
        if (!gone) setLoaded(true)
      })
      return () => {
        gone = true
      }
    }, [wanted])

    return wanted && Dialog ? <Dialog {...props} /> : null
  }
  Later.preload = fetchIt
  return Later
}
