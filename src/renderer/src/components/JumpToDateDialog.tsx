import React, { useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { DateTime } from 'luxon'
import { CalendarSearch } from 'lucide-react'
import { parseJumpDate } from '@shared/jump-date'
import { useDialogFocus } from '../hooks/use-dialog-focus'
import LunarLabel from './LunarLabel'

interface JumpToDateDialogProps {
  /** The day "today", "next friday" and a year left out are counted from. */
  today: DateTime
  firstDayOfWeek: number
  showLunar: boolean
  /** A day was picked (yyyy-MM-dd); the dialog has closed itself by then. */
  onJump: (isoDate: string) => void
  onClose: () => void
  /** What the box starts with (tests). */
  initialText?: string
}

/**
 * Go to a date: Ctrl+G, or a click on the period's name in the header. A box
 * that takes what the title field takes ("15/3/2024", "next friday", "mùng 3
 * tết") plus a month, a year or Tết alone (`parseJumpDate`), with the day it
 * reads shown under it. Enter goes there, in the view that is open.
 */
export const JumpToDateDialog: React.FC<JumpToDateDialogProps> = ({
  today,
  firstDayOfWeek,
  showLunar,
  onJump,
  onClose,
  initialText = ''
}) => {
  const { t, i18n } = useTranslation()
  const { ref: dialogRef, onKeyDown: onDialogKeyDown } = useDialogFocus<HTMLDivElement>()
  const [text, setText] = useState(initialText)
  const date = useMemo(
    () => parseJumpDate(text, { today, firstDayOfWeek }),
    [text, today, firstDayOfWeek]
  )
  const day = date ? DateTime.fromISO(date) : null
  const invalid = text.trim() !== '' && !day

  const go = (): void => {
    if (!date) return
    onClose()
    onJump(date)
  }

  return (
    <div
      className="gc-overlay items-start pt-20 select-none"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div
        ref={dialogRef}
        className="gc-dialog w-full max-w-sm"
        role="dialog"
        aria-modal="true"
        aria-label={t('jump.title')}
        tabIndex={-1}
        onKeyDown={(e) => {
          // Wherever focus is in it: the calendar's own Escape leaves this dialog alone.
          if (e.key === 'Escape') {
            e.preventDefault()
            onClose()
          } else onDialogKeyDown(e)
        }}
        data-jump-dialog
      >
        <div className="flex items-center gap-3 px-4 py-3">
          <CalendarSearch className="h-5 w-5 shrink-0 text-muted" />
          <input
            type="text"
            autoFocus
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                go()
              }
            }}
            placeholder={t('jump.title')}
            aria-label={t('jump.title')}
            aria-invalid={invalid}
            spellCheck={false}
            className={`w-full border-none bg-transparent text-sm placeholder:text-muted focus:outline-hidden ${
              invalid ? 'text-today' : 'text-primary'
            }`}
          />
        </div>
        {day && (
          <button
            type="button"
            className="flex w-full items-baseline gap-2 border-t border-hairline px-4 py-2.5 text-left hover:bg-hover"
            onClick={go}
            data-jump-target={date}
          >
            <span className="text-sm text-primary">
              {day.setLocale(i18n.language).toFormat('cccc, d MMMM yyyy')}
            </span>
            {showLunar && (
              <LunarLabel day={day.day} month={day.month} year={day.year} full className="text-xs" />
            )}
          </button>
        )}
      </div>
    </div>
  )
}

export default JumpToDateDialog
