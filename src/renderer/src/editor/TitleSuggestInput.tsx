import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { Calendar } from '@shared/event-model'
import { useTranslation } from 'react-i18next'
import { BookmarkCheck } from 'lucide-react'
import type { TitleSuggestion } from '@shared/title-suggestions'
import type { EventTemplate } from '@shared/event-templates'
import { hasTitleText } from '@shared/title-emoji'
import { useDisplayPreferences } from '../context/DisplayPreferencesContext'

interface TitleSuggestInputProps {
  value: string
  onChange: (value: string) => void
  /** Accepting a suggestion - the caller applies the title and the calendar. */
  onPick: (suggestion: TitleSuggestion) => void
  /** Start of the slot being filled, ISO 8601 UTC. Drives the time-of-day ranking. */
  targetStartUtc: string
  targetAllDay: boolean
  calendars: Calendar[]
  placeholder?: string
  autoFocus?: boolean
  /** Suppressed while editing an existing event - its title is already decided. */
  enabled: boolean
  /** Enter with no suggestion highlighted: save the event. Type a title, press
   *  Enter, done - the whole point of starting in this field. */
  onSubmit?: () => void
  /** Saved templates the typed title finds; listed above the suggestions. */
  templates?: EventTemplate[]
  /** A template was picked: the caller fills the form from it. */
  onPickTemplate?: (template: EventTemplate) => void
}

/** A row of the list: a saved template, or a title used before. */
type Row = { kind: 'template'; template: EventTemplate } | { kind: 'title'; suggestion: TitleSuggestion }

const NO_TEMPLATES: EventTemplate[] = []

const DEBOUNCE_MS = 140
const MAX_SUGGESTIONS = 5

/**
 * The event title field, with autocomplete over what you have scheduled before.
 *
 * Ranking lives in `@shared/title-suggestions`; this only renders it and hands
 * the accepted row back. The list is contextual rather than alphabetical - it is
 * built from the slot currently in the form, so the same field offers different
 * answers at 09:00 Monday and 19:00 Saturday.
 *
 * It stays shut until something has actually been typed. Opening on focus put a
 * list over the form every single time the editor appeared, which is noise when
 * most events are not repeats of an old one.
 *
 * Each row is one line: the title, and the calendar it would move the event to.
 * The frequency and duration behind the ranking are deliberately not shown -
 * they explain the order but nobody is choosing between rows on them.
 *
 * Enter is shared with the form's submit. The active index starts at -1 so a
 * plain Enter still saves the event; it only accepts a suggestion once one has
 * been deliberately highlighted with the arrow keys.
 */
export const TitleSuggestInput: React.FC<TitleSuggestInputProps> = ({
  value,
  onChange,
  onPick,
  targetStartUtc,
  targetAllDay,
  calendars,
  placeholder,
  autoFocus,
  enabled,
  onSubmit,
  templates = NO_TEMPLATES,
  onPickTemplate
}) => {
  const { t } = useTranslation()
  const { suggestionShowCalendarName } = useDisplayPreferences()
  const [suggestions, setSuggestions] = useState<TitleSuggestion[]>([])
  const [isOpen, setIsOpen] = useState(false)
  const [activeIndex, setActiveIndex] = useState(-1)
  const inputRef = useRef<HTMLInputElement>(null)

  const calendarById = useMemo(
    () => new Map(calendars.map((c) => [c.id, c])),
    [calendars]
  )

  // An emoji picked in front of the title is not a query (see hasTitleText).
  const hasQuery = hasTitleText(value)
  // Suggestions are asked for only with something typed and a time to rank
  // them against; otherwise none are shown, whatever was found last.
  const searching = enabled && Boolean(targetStartUtc) && hasQuery

  useEffect(() => {
    if (!searching || !targetStartUtc) return
    let cancelled = false
    const timer = setTimeout(async () => {
      try {
        const res = await window.xrncal?.events?.suggestTitles?.({
          query: value,
          targetStartUtc,
          targetAllDay,
          limit: MAX_SUGGESTIONS
        })
        if (cancelled) return
        // A suggestion identical to what is already typed is kept rather than
        // filtered out: accepting it is how the calendar gets applied.
        setSuggestions(res ?? [])
        setActiveIndex(-1)
      } catch {
        // No suggestions this time; typing is unaffected.
      }
    }, DEBOUNCE_MS)

    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [value, targetStartUtc, targetAllDay, searching])

  // Templates first: picking one fills in more than a title does.
  const rows = useMemo<Row[]>(
    () => [
      ...(enabled && hasQuery ? templates.map((template): Row => ({ kind: 'template', template })) : []),
      ...(searching ? suggestions.map((suggestion): Row => ({ kind: 'title', suggestion })) : [])
    ],
    [enabled, hasQuery, templates, searching, suggestions]
  )

  const accept = useCallback(
    (row: Row) => {
      if (row.kind === 'template') onPickTemplate?.(row.template)
      else onPick(row.suggestion)
      // Closing here is enough to keep the list down afterwards: the fetch
      // effect never reopens it, and focus never left the input, so no `focus`
      // event is coming either. It reopens on the next keystroke.
      setIsOpen(false)
      setActiveIndex(-1)
      inputRef.current?.focus()
    },
    [onPick, onPickTemplate]
  )

  const visible = isOpen && rows.length > 0

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>): void => {
    if (!visible) {
      if (e.key === 'Enter') {
        e.preventDefault()
        onSubmit?.()
      }
      return
    }

    if (e.key === 'Enter' && activeIndex < 0) {
      // The list is up but nothing in it is highlighted: the user is done
      // typing their own title, not browsing suggestions.
      e.preventDefault()
      onSubmit?.()
      return
    }

    if (e.key === 'ArrowDown') {
      e.preventDefault()
      setActiveIndex((i) => (i + 1) % rows.length)
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      setActiveIndex((i) => (i <= 0 ? rows.length - 1 : i - 1))
    } else if ((e.key === 'Enter' || e.key === 'Tab') && activeIndex >= 0 && rows[activeIndex]) {
      e.preventDefault()
      accept(rows[activeIndex])
    } else if (e.key === 'Escape') {
      // The dialog also listens for Escape; dismissing the list must not close
      // the whole editor out from under a half-written event.
      e.preventDefault()
      e.stopPropagation()
      setIsOpen(false)
      setActiveIndex(-1)
    }
  }

  return (
    <div className="relative">
      <input
        ref={inputRef}
        type="text"
        value={value}
        onChange={(e) => {
          onChange(e.target.value)
          // Cleared: the next letter starts a new list, not the last one.
          if (!hasTitleText(e.target.value)) setSuggestions([])
          setIsOpen(true)
        }}
        onFocus={() => setIsOpen(hasQuery)}
        onBlur={() => setIsOpen(false)}
        onKeyDown={handleKeyDown}
        placeholder={placeholder}
        autoFocus={autoFocus}
        role="combobox"
        aria-expanded={visible}
        aria-autocomplete="list"
        aria-controls="gc-title-suggestions"
        aria-activedescendant={activeIndex >= 0 ? `gc-title-suggestion-${activeIndex}` : undefined}
        className="w-full bg-transparent text-[20px] font-semibold text-primary placeholder:text-muted/60 border-none outline-none focus:outline-none focus:ring-0 focus-visible:outline-none tracking-tight"
      />

      {visible && (
        <div
          id="gc-title-suggestions"
          role="listbox"
          // Keep focus in the input: blur would close the list before the click
          // on a row ever landed.
          onMouseDown={(e) => e.preventDefault()}
          className="absolute left-0 right-0 top-full z-50 mt-1.5 border border-hairline bg-dialog p-1 text-primary animate-popover select-none"
          style={{
            borderRadius: 'var(--radius-dialog)',
            boxShadow: '0 12px 32px rgba(0, 0, 0, 0.18), 0 0 0 1px var(--color-border)'
          }}
        >
          {rows.map((row, i) => {
            const s = row.kind === 'template' ? row.template : row.suggestion
            const cal = s.calendarId ? calendarById.get(s.calendarId) : undefined
            return (
              <button
                key={`${row.kind}:${s.title}:${s.calendarId ?? ''}`}
                type="button"
                id={`gc-title-suggestion-${i}`}
                role="option"
                aria-selected={i === activeIndex}
                data-template={row.kind === 'template' || undefined}
                title={row.kind === 'template' ? t('templates.title') : undefined}
                onClick={() => accept(row)}
                onMouseEnter={() => setActiveIndex(i)}
                className={`flex w-full items-center gap-2 px-2 py-1.5 text-left transition-colors ${
                  i === activeIndex ? 'bg-hover' : ''
                }`}
                style={{ borderRadius: 'var(--radius-control)' }}
              >
                {row.kind === 'template' ? (
                  <BookmarkCheck
                    className="h-3 w-3 shrink-0"
                    style={{ color: row.template.color || cal?.color || 'var(--color-muted)' }}
                    aria-label={t('templates.title')}
                  />
                ) : (
                  <span
                    className="h-2 w-2 shrink-0 rounded-full"
                    style={{ backgroundColor: cal?.color || 'var(--color-muted)' }}
                  />
                )}
                <span className="min-w-0 flex-1 truncate text-xs text-primary">{s.title}</span>
                {suggestionShowCalendarName && cal && (
                  <span className="max-w-[40%] shrink-0 truncate text-[10px] text-muted">
                    {cal.name}
                  </span>
                )}
              </button>
            )
          })}
        </div>
      )}
    </div>
  )
}
