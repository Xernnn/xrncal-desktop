import React, { useMemo, useState } from 'react'
import { ExternalLink } from 'lucide-react'
import { linksIn, shownLink } from '@shared/text-links'

/** Shown at once; an invitation can carry a dozen, and the rest wait behind a count. */
const FIRST = 3

/** The addresses in the notes, each a row that opens it: a text field cannot hold links of its own. */
export const NotesLinks: React.FC<{ notes: string }> = ({ notes }) => {
  const links = useMemo(() => linksIn(notes), [notes])
  const [all, setAll] = useState(false)
  if (links.length === 0) return null
  const shown = all ? links : links.slice(0, FIRST)
  return (
    <div className="pb-1">
      {shown.map((link) => (
        // Opened by the main window's handler, which hands only http(s), mailto and tel links to the OS.
        <button
          key={link}
          type="button"
          title={link}
          onClick={() => window.open(link, '_blank')}
          className="flex w-full cursor-pointer items-start gap-1.5 px-2.5 py-1 text-left text-xs text-accent hover:underline"
        >
          <ExternalLink className="mt-0.5 h-3 w-3 shrink-0" aria-hidden />
          <span className="min-w-0 break-all">{shownLink(link)}</span>
        </button>
      ))}
      {shown.length < links.length && (
        <button
          type="button"
          onClick={() => setAll(true)}
          className="cursor-pointer px-2.5 py-1 text-xs text-muted hover:text-primary"
        >
          +{links.length - shown.length}
        </button>
      )}
    </div>
  )
}

export default NotesLinks
