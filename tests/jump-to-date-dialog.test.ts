import { describe, it, expect } from 'vitest'
import React from 'react'
import { renderToString } from 'react-dom/server'
import { DateTime } from 'luxon'
import '../src/renderer/src/i18n'
import JumpToDateDialog from '../src/renderer/src/components/JumpToDateDialog'
import AppHeader from '../src/renderer/src/components/shell/AppHeader'
import KeyboardShortcutsModal from '../src/renderer/src/components/KeyboardShortcutsModal'

const today = DateTime.fromISO('2026-12-04T10:00')

const dialog = (initialText: string, showLunar = false): string =>
  renderToString(
    React.createElement(JumpToDateDialog, {
      today,
      firstDayOfWeek: 1,
      showLunar,
      onJump: () => {},
      onClose: () => {},
      initialText
    })
  )

const header = (view: 'month' | 'year' | 'day', title: string): string =>
  renderToString(
    React.createElement(AppHeader, {
      onOpenMenu: () => {},
      title,
      currentView: view,
      onToggleSidebar: () => {},
      onPrev: () => {},
      onNext: () => {},
      onNewEvent: () => {},
      onChangeView: () => {},
      onSearch: () => {},
      onJumpToDate: () => {}
    })
  )

describe('the "go to a date" dialog', () => {
  it('is a named dialog with one box and nothing else while empty', () => {
    const html = dialog('')
    expect(html).toContain('role="dialog"')
    expect(html).toContain('aria-label="Go to date"')
    expect(html).not.toContain('data-jump-target')
    expect(html).toContain('aria-invalid="false"')
  })

  it('shows the day it reads, which Enter or a click goes to', () => {
    const html = dialog('15/3/2024')
    expect(html).toContain('data-jump-target="2024-03-15"')
    expect(html).toContain('Friday, 15 March 2024')
    expect(dialog('next friday')).toContain('data-jump-target="2026-12-11"')
    expect(dialog('tết 2024')).toContain('data-jump-target="2024-02-10"')
  })

  it('shows the lunar day beside it when lunar dates are on', () => {
    expect(dialog('tết 2024', true)).toMatch(/data-jump-target="2024-02-10"[\s\S]*Tết<\/span>/)
    expect(dialog('tết 2024', false)).not.toContain('Lunar New Year')
  })

  it('marks what it cannot read, and offers no day for it', () => {
    const html = dialog('lunch')
    expect(html).toContain('aria-invalid="true"')
    expect(html).not.toContain('data-jump-target')
  })
})

describe('the header', () => {
  it('makes the period name a button that opens "go to a date"', () => {
    expect(header('month', 'March 2024')).toMatch(/<button[^>]*title="Go to date \(Ctrl\+G\)"[^>]*>March 2024<\/button>/)
    expect(header('year', '2024')).toMatch(/<button[^>]*title="Go to date \(Ctrl\+G\)"[^>]*>2024<\/button>/)
    // Day view heads its column with the date and leaves the bar empty.
    expect(header('day', '')).not.toContain('Go to date')
  })
})

describe('the keyboard shortcuts list', () => {
  it('lists Ctrl+G', () => {
    const html = renderToString(React.createElement(KeyboardShortcutsModal, { isOpen: true, onClose: () => {} }))
    expect(html).toContain('Ctrl + G')
    expect(html).toContain('Go to date')
  })
})
