import { useEffect } from 'react'
import type { OpenedLink } from '@shared/ipc-contract'

/**
 * Follows `xrncal:` links opened outside the app, the one it was started with
 * included: collected now and whenever main says one is waiting. One that comes
 * while something is open over the calendar (`busy`) waits in main until it has
 * closed: any web page can open a link, and a half-written event must not go
 * for it.
 */
export function useAppLinks(busy: boolean, show: (link: OpenedLink) => void): void {
  useEffect(() => {
    const api = window.xrncal?.links
    if (!api || busy) return
    const follow = (): void => {
      api
        .take()
        .then((link) => {
          if (link) show(link)
        })
        .catch(() => {})
    }
    follow()
    return api.onOpened(follow)
  }, [busy, show])
}
