import React, { useEffect, useState } from 'react'

interface ResizeTimeTooltipProps {
  label: string
  /** Where the pointer is as it appears; from then on it follows by itself. */
  x: number
  y: number
}

/**
 * The time beside the pointer while an edge or a new event is dragged. It
 * listens for the pointer itself, so that a move within one step of the grid
 * moves this box and does not draw the whole page again.
 */
export const ResizeTimeTooltip: React.FC<ResizeTimeTooltipProps> = ({ label, x, y }) => {
  const [at, setAt] = useState({ x, y })
  useEffect(() => {
    const follow = (e: PointerEvent): void => setAt({ x: e.clientX, y: e.clientY })
    window.addEventListener('pointermove', follow)
    return () => window.removeEventListener('pointermove', follow)
  }, [])

  return (
    <div
      className="pointer-events-none fixed z-[80] rounded-[4px] border border-hairline bg-surface px-2 py-1 font-mono text-[11px] font-medium text-primary shadow-md"
      style={{ left: at.x + 12, top: Math.max(8, at.y - 32) }}
    >
      {label}
    </div>
  )
}

export default ResizeTimeTooltip
