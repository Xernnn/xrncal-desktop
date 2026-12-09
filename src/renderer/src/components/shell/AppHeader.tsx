import React, { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { BookmarkCheck, ChevronDown, ChevronLeft, ChevronRight, Menu, Plus, Search, Settings, X } from 'lucide-react'
import type { EventTemplate } from '@shared/event-templates'
import type { CalendarViewType } from '@shared/visible-range'
import type { WeekSpan } from '@shared/week-span'
import ViewSwitcher from './ViewSwitcher'

/** The period's name, as a button that looks like the heading it is. */
const TITLE_BUTTON = 'max-w-full cursor-pointer truncate rounded-[4px] px-1 text-inherit hover:bg-hover'

interface AppHeaderProps {
  onOpenMenu: () => void
  title: string
  currentView: CalendarViewType
  /** The days Week view draws (the view menu's Week rows). */
  weekSpan?: WeekSpan
  showSidebarToggle?: boolean
  onToggleSidebar: () => void
  onPrev: () => void
  onNext: () => void
  onNewEvent: () => void
  onChangeView: (view: CalendarViewType, span?: WeekSpan) => void
  onSearch: () => void
  /** The period's name was clicked: go to a date. */
  onJumpToDate: () => void
  conflictCount?: number
  /** Saved event templates: the arrow beside Create lists them. */
  templates?: EventTemplate[]
  /** Calendar colours, for a template that has none of its own. */
  calendarColors?: Record<string, string>
  onNewFromTemplate?: (index: number) => void
  onRemoveTemplate?: (index: number) => void
}

/**
 * The arrows on the left with the period's name; Create, search, the view and
 * Settings on the right. T goes to today, as does Week view's week number; a
 * click on the period's name (or Ctrl+G) opens "go to a date".
 */
export const AppHeader: React.FC<AppHeaderProps> = ({
  onOpenMenu,
  title,
  currentView,
  weekSpan,
  showSidebarToggle = true,
  onToggleSidebar,
  onPrev,
  onNext,
  onNewEvent,
  onChangeView,
  onSearch,
  onJumpToDate,
  conflictCount,
  templates = [],
  calendarColors = {},
  onNewFromTemplate,
  onRemoveTemplate
}) => {
  const { t } = useTranslation()

  const isYearView = currentView === 'year'

  return (
    <header className="relative z-20 flex h-12 shrink-0 items-center justify-between gap-2 border-b border-hairline bg-surface px-3 select-none">
      <div className="flex min-w-0 items-center gap-2">
        {showSidebarToggle && (
          <button
            type="button"
            className="gc-icon-btn"
            onClick={onToggleSidebar}
            title={`${t('actions.toggleSidebar')} (Ctrl+B)`}
            aria-label={t('actions.toggleSidebar')}
          >
            <Menu className="h-5 w-5" />
          </button>
        )}
        <div className="flex shrink-0 items-center">
          <button type="button" className="gc-icon-btn" onClick={onPrev} title={t('nav.prev')} aria-label={t('nav.prev')}>
            <ChevronLeft className="h-5 w-5" />
          </button>
          <button type="button" className="gc-icon-btn" onClick={onNext} title={t('nav.next')} aria-label={t('nav.next')}>
            <ChevronRight className="h-5 w-5" />
          </button>
        </div>
        {title && !isYearView && (
          <h1 className="-ml-1 truncate py-0.5 text-[28px] font-normal leading-snug tracking-tight text-primary">
            <button type="button" className={TITLE_BUTTON} onClick={onJumpToDate} title={`${t('jump.title')} (Ctrl+G)`}>
              {title}
            </button>
          </h1>
        )}
      </div>

      {title && isYearView && (
        <h1 className="pointer-events-none absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 text-[28px] font-normal leading-snug tracking-tight text-primary">
          <button
            type="button"
            className={`pointer-events-auto ${TITLE_BUTTON}`}
            onClick={onJumpToDate}
            title={`${t('jump.title')} (Ctrl+G)`}
          >
            {title}
          </button>
        </h1>
      )}

      <div className="flex shrink-0 items-center gap-1">
        <CreateButton
          onNewEvent={onNewEvent}
          templates={templates}
          calendarColors={calendarColors}
          onNewFromTemplate={onNewFromTemplate}
          onRemoveTemplate={onRemoveTemplate}
        />
        <button
          type="button"
          className="gc-icon-btn"
          onClick={onSearch}
          title={`${t('actions.search')} (Ctrl+K)`}
          aria-label={t('actions.search')}
        >
          <Search className="h-4 w-4" />
        </button>

        <ViewSwitcher currentView={currentView} weekSpan={weekSpan} onChange={onChangeView} />
        <button
          type="button"
          onClick={onOpenMenu}
          className="gc-icon-btn relative"
          title={`${t('settings.title')} (,)`}
          aria-label={t('settings.title')}
        >
          <Settings className="h-4 w-4" />
          {conflictCount ? (
            <span className="absolute top-1 right-1 h-1.5 w-1.5 rounded-full bg-today" />
          ) : null}
        </button>
      </div>
    </header>
  )
}

/**
 * Create, and once a template is saved an arrow beside it listing them: a
 * click starts a new event from one, × removes it.
 */
const CreateButton: React.FC<{
  onNewEvent: () => void
  templates: EventTemplate[]
  calendarColors: Record<string, string>
  onNewFromTemplate?: (index: number) => void
  onRemoveTemplate?: (index: number) => void
}> = ({ onNewEvent, templates, calendarColors, onNewFromTemplate, onRemoveTemplate }) => {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)
  const hasTemplates = templates.length > 0 && Boolean(onNewFromTemplate)

  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent): void => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false)
    }
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        setOpen(false)
      }
    }
    document.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey, true)
    return () => {
      document.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKey, true)
    }
  }, [open])

  return (
    <div ref={rootRef} className="relative mr-1 flex items-stretch">
      <button
        type="button"
        className={`gc-btn-primary ${hasTemplates ? 'rounded-r-none' : ''}`}
        onClick={onNewEvent}
        title={`${t('actions.newEvent')} (N)`}
      >
        <Plus className="h-4 w-4" />
        <span>{t('actions.newEvent')}</span>
      </button>
      {hasTemplates && (
        <button
          type="button"
          className="gc-btn-primary rounded-l-none border-l border-white/25 px-1.5"
          onClick={() => setOpen((v) => !v)}
          title={t('templates.title')}
          aria-label={t('templates.title')}
          aria-haspopup="menu"
          aria-expanded={open}
        >
          <ChevronDown className={`h-3.5 w-3.5 transition-transform duration-150 ${open ? 'rotate-180' : ''}`} />
        </button>
      )}
      {open && hasTemplates && (
        <div className="gc-menu top-full right-0 mt-1 max-h-[60vh] w-64 overflow-y-auto" role="menu" aria-label={t('templates.title')}>
          {templates.map((template, index) => (
            <div key={`${index}-${template.title}`} className="group flex items-center">
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setOpen(false)
                  onNewFromTemplate?.(index)
                }}
                className="gc-menu-item min-w-0 flex-1"
              >
                <BookmarkCheck
                  className="h-3.5 w-3.5 shrink-0"
                  style={{ color: template.color || (template.calendarId && calendarColors[template.calendarId]) || undefined }}
                />
                <span className="min-w-0 flex-1 truncate">{template.title}</span>
                {!template.allDay && template.startTime && (
                  <span className="shrink-0 text-[11px] text-muted tabular-nums">{template.startTime}</span>
                )}
              </button>
              {onRemoveTemplate && (
                <button
                  type="button"
                  onClick={() => onRemoveTemplate(index)}
                  className="gc-icon-btn mr-1 h-6 w-6 shrink-0 opacity-0 group-hover:opacity-100 focus:opacity-100"
                  title={t('templates.remove', { name: template.title })}
                  aria-label={t('templates.remove', { name: template.title })}
                >
                  <X className="h-3 w-3" />
                </button>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

export default AppHeader
