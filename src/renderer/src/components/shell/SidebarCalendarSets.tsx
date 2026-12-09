import React, { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Check, Plus, RefreshCw, X } from 'lucide-react'
import { KEYED_CALENDAR_SETS, type CalendarSet } from '@shared/calendar-sets'

interface SidebarCalendarSetsProps {
  sets: CalendarSet[]
  /** The set the calendars shown now match, or -1. */
  activeIndex: number
  onApply: (index: number) => void
  /** Save the calendars shown now as `name` (replacing a set of that name). */
  onSave: (name: string) => void
  onRemove: (index: number) => void
}

/**
 * Calendar sets above the calendar list: a row per set, which shows its
 * calendars and hides the rest (Alt+1..9 do the same), the one shown now
 * ticked. + names the calendars shown now as a new set; on a row, ↻ saves
 * them into that set and × removes it.
 */
export const SidebarCalendarSets: React.FC<SidebarCalendarSetsProps> = ({
  sets,
  activeIndex,
  onApply,
  onSave,
  onRemove
}) => {
  const { t } = useTranslation()
  const [naming, setNaming] = useState(false)
  const [name, setName] = useState('')

  const finish = (save: boolean): void => {
    if (save && name.trim()) onSave(name)
    setNaming(false)
    setName('')
  }

  return (
    <section className="flex flex-col gap-0.5" aria-label={t('calendarSets.title')}>
      <div className="flex items-center justify-between px-1.5">
        <span className="text-[11px] font-medium text-muted">{t('calendarSets.title')}</span>
        <button
          type="button"
          className="gc-icon-btn h-6 w-6"
          onClick={() => setNaming(true)}
          title={t('calendarSets.save')}
          aria-label={t('calendarSets.save')}
        >
          <Plus className="h-3.5 w-3.5" />
        </button>
      </div>

      {sets.map((set, index) => {
        const active = index === activeIndex
        const key = index < KEYED_CALENDAR_SETS ? `Alt+${index + 1}` : undefined
        return (
          <div
            key={`${index}-${set.name}`}
            className={`group flex items-center gap-2 px-1.5 py-1 transition-colors hover:bg-hover ${active ? 'bg-hover' : ''}`}
            style={{ borderRadius: 'var(--radius-control)' }}
          >
            <button
              type="button"
              onClick={() => onApply(index)}
              aria-pressed={active}
              title={key ? `${set.name} (${key})` : set.name}
              className={`flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-left text-xs ${
                active ? 'font-medium text-primary' : 'text-primary'
              }`}
            >
              <span className="flex h-3.5 w-3.5 shrink-0 items-center justify-center text-accent">
                {active && <Check className="h-3.5 w-3.5" />}
              </span>
              <span className="min-w-0 flex-1 truncate">{set.name}</span>
            </button>
            <button
              type="button"
              onClick={() => onSave(set.name)}
              className="gc-focus-ring flex h-5 w-5 shrink-0 items-center justify-center text-muted opacity-0 transition-opacity hover:text-primary focus:opacity-100 group-hover:opacity-100"
              style={{ borderRadius: 'var(--radius-control)' }}
              title={t('calendarSets.update', { name: set.name })}
              aria-label={t('calendarSets.update', { name: set.name })}
            >
              <RefreshCw className="h-3 w-3" />
            </button>
            <button
              type="button"
              onClick={() => onRemove(index)}
              className="gc-focus-ring flex h-5 w-5 shrink-0 items-center justify-center text-muted opacity-0 transition-opacity hover:text-primary focus:opacity-100 group-hover:opacity-100"
              style={{ borderRadius: 'var(--radius-control)' }}
              title={t('calendarSets.remove', { name: set.name })}
              aria-label={t('calendarSets.remove', { name: set.name })}
            >
              <X className="h-3 w-3" />
            </button>
          </div>
        )
      })}

      {naming && (
        <input
          autoFocus
          value={name}
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault()
              finish(true)
            } else if (e.key === 'Escape') {
              // The box is the top layer: App's Escape must not also act.
              e.stopPropagation()
              finish(false)
            }
          }}
          onBlur={() => finish(true)}
          placeholder={t('calendarSets.name')}
          aria-label={t('calendarSets.name')}
          maxLength={40}
          className="mx-1.5 border border-hairline bg-surface px-2 py-1 text-xs text-primary outline-none focus:border-accent"
          style={{ borderRadius: 'var(--radius-control)' }}
        />
      )}
    </section>
  )
}

export default SidebarCalendarSets
