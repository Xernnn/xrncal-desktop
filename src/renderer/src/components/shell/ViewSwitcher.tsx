import React, { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Briefcase, Calendar, CalendarDays, CalendarRange, Columns2, Columns3, Columns4, LayoutList, ChevronDown } from 'lucide-react'
import type { CalendarViewType } from '@shared/visible-range'
import type { WeekSpan } from '@shared/week-span'

const VIEW_ICONS: Record<CalendarViewType, React.ReactNode> = {
  day: <Calendar className="h-4 w-4" />,
  week: <Columns3 className="h-4 w-4" />,
  month: <CalendarDays className="h-4 w-4" />,
  year: <CalendarRange className="h-4 w-4" />,
  list: <LayoutList className="h-4 w-4" />
}

const SPAN_ICONS: Record<WeekSpan, React.ReactNode> = {
  week: VIEW_ICONS.week,
  workweek: <Briefcase className="h-4 w-4" />,
  days4: <Columns4 className="h-4 w-4" />,
  days3: <Columns2 className="h-4 w-4" />
}

/** One row of the menu: a view, and for Week which days it draws. */
interface ViewChoice {
  view: CalendarViewType
  span?: WeekSpan
}

const CHOICES: ViewChoice[] = [
  { view: 'day' },
  { view: 'week', span: 'week' },
  { view: 'week', span: 'workweek' },
  { view: 'week', span: 'days4' },
  { view: 'week', span: 'days3' },
  { view: 'month' },
  { view: 'year' },
  { view: 'list' }
]

interface ViewSwitcherProps {
  currentView: CalendarViewType
  /** The days Week view draws, shown on the button while Week is open. */
  weekSpan?: WeekSpan
  /** A Week row hands over its span as well. */
  onChange: (view: CalendarViewType, span?: WeekSpan) => void
}

const choiceLabel = (t: (key: string) => string, choice: ViewChoice): string =>
  choice.span && choice.span !== 'week' ? t(`views.span.${choice.span}`) : t(`views.${choice.view}`)

const choiceIcon = (choice: ViewChoice): React.ReactNode =>
  choice.span ? SPAN_ICONS[choice.span] : VIEW_ICONS[choice.view]

export const ViewSwitcher: React.FC<ViewSwitcherProps> = ({ currentView, weekSpan = 'week', onChange }) => {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const onDocClick = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false)
      }
    }
    document.addEventListener('mousedown', onDocClick)
    return () => document.removeEventListener('mousedown', onDocClick)
  }, [])

  const current: ViewChoice = currentView === 'week' ? { view: 'week', span: weekSpan } : { view: currentView }
  const isCurrent = (choice: ViewChoice): boolean => choice.view === current.view && choice.span === current.span

  return (
    <div ref={rootRef} className="relative">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="gc-btn min-w-28"
        aria-haspopup="listbox"
        aria-expanded={open}
      >
        {choiceIcon(current)}
        <span>{choiceLabel(t, current)}</span>
        <ChevronDown className={`h-3.5 w-3.5 text-muted transition-transform duration-150 ${open ? 'rotate-180' : ''}`} />
      </button>
      {open && (
        <div className="gc-menu right-0 mt-1" role="listbox">
          {CHOICES.map((choice) => (
            <button
              key={`${choice.view}-${choice.span ?? ''}`}
              type="button"
              role="option"
              aria-selected={isCurrent(choice)}
              onClick={() => {
                onChange(choice.view, choice.span)
                setOpen(false)
              }}
              className={`gc-menu-item ${isCurrent(choice) ? 'bg-hover font-medium' : ''}`}
            >
              {choiceIcon(choice)}
              <span>{choiceLabel(t, choice)}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

export default ViewSwitcher
