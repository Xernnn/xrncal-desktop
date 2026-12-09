import { describe, it, expect } from 'vitest'
import React from 'react'
import { renderToString } from 'react-dom/server'
import '../src/renderer/src/i18n'
import {
  activeCalendarSet,
  calendarSetChanges,
  parseCalendarSets,
  removeCalendarSet,
  saveCalendarSet,
  serializeCalendarSets,
  type CalendarSet
} from '../src/shared/calendar-sets'
import { commandForKey, type KeyContext, type KeyInput } from '../src/shared/keyboard-commands'
import SidebarCalendarSets from '../src/renderer/src/components/shell/SidebarCalendarSets'

const cal = (id: string, isVisible: boolean) => ({ id, isVisible })
// Work and Team shown; Family, Birthdays and Holidays hidden.
const calendars = [cal('work', true), cal('team', true), cal('family', false), cal('birthdays', false), cal('holidays', false)]

describe('calendar sets', () => {
  it('saves the calendars shown now under a name, and reads it back', () => {
    const sets = saveCalendarSet([], ' Work ', calendars)
    expect(sets).toEqual([{ name: 'Work', calendarIds: ['work', 'team'] }])
    expect(parseCalendarSets(serializeCalendarSets(sets))).toEqual(sets)
    expect(serializeCalendarSets([])).toBe('')
  })

  it('replaces a set of the same name where it stands, so its Alt key stays', () => {
    let sets = saveCalendarSet([], 'Work', calendars)
    sets = saveCalendarSet(sets, 'Family', [cal('work', false), cal('family', true)])
    sets = saveCalendarSet(sets, 'work', [cal('work', true), cal('holidays', true), cal('family', false)])
    expect(sets.map((s) => s.name)).toEqual(['work', 'Family'])
    expect(sets[0].calendarIds).toEqual(['work', 'holidays'])
    expect(saveCalendarSet(sets, '  ', calendars)).toBe(sets)
    expect(removeCalendarSet(sets, 0).map((s) => s.name)).toEqual(['Family'])
  })

  it('shows a set\'s calendars and hides the rest, changing only what differs', () => {
    const family: CalendarSet = { name: 'Family', calendarIds: ['family', 'birthdays'] }
    expect(calendarSetChanges(family, calendars)).toEqual([
      { id: 'work', isVisible: false },
      { id: 'team', isVisible: false },
      { id: 'family', isVisible: true },
      { id: 'birthdays', isVisible: true }
    ])
    expect(calendarSetChanges({ name: 'Work', calendarIds: ['work', 'team'] }, calendars)).toEqual([])
  })

  it('leaves the calendars alone for a set whose calendars are all gone', () => {
    expect(calendarSetChanges({ name: 'Old', calendarIds: ['removed'] }, calendars)).toEqual([])
  })

  it('saved with every calendar shown, shows calendars added later too', () => {
    const all = saveCalendarSet([], 'All', calendars.map((c) => cal(c.id, true)))[0]
    expect(all.all).toBe(true)
    const later = [...calendars, cal('new-term', false)]
    expect(calendarSetChanges(all, later).map((c) => c.id)).toEqual(['family', 'birthdays', 'holidays', 'new-term'])
    expect(activeCalendarSet([all], later.map((c) => cal(c.id, true)))).toBe(0)
  })

  it('knows which set the calendars shown now are', () => {
    const sets = [
      { name: 'Family', calendarIds: ['family'] },
      // Names a calendar since removed: not counted against it.
      { name: 'Work', calendarIds: ['work', 'team', 'removed'] }
    ]
    expect(activeCalendarSet(sets, calendars)).toBe(1)
    expect(activeCalendarSet(sets, [cal('work', true), cal('team', false)])).toBe(-1)
  })

  it('reads a damaged setting as the sets it can, not as an error', () => {
    expect(parseCalendarSets('')).toEqual([])
    expect(parseCalendarSets('{nope')).toEqual([])
    expect(parseCalendarSets('{"name":"Work"}')).toEqual([])
    expect(
      parseCalendarSets(JSON.stringify([{ name: 'Work', calendarIds: ['work', 3] }, { name: '', calendarIds: [] }, 'x']))
    ).toEqual([{ name: 'Work', calendarIds: ['work'] }])
  })
})

const key = (k: string, mods: Partial<KeyInput> = {}): KeyInput => ({
  key: k,
  ctrl: false,
  shift: false,
  alt: false,
  inTextField: false,
  onControl: false,
  ...mods
})
const calm: KeyContext = {
  overlayOpen: false,
  searchOpen: false,
  overlayOwnsEscape: false,
  hasSelection: false,
  view: 'week',
  dragSnapMinutes: 15
}

describe('Alt + a digit', () => {
  it('shows the nth set, while the digit alone still picks a view', () => {
    expect(commandForKey(key('1', { alt: true }), calm)).toEqual({ type: 'calendarSet', index: 0 })
    expect(commandForKey(key('9', { alt: true }), calm)).toEqual({ type: 'calendarSet', index: 8 })
    expect(commandForKey(key('1'), calm)).toEqual({ type: 'view', view: 'day' })
    expect(commandForKey(key('0', { alt: true }), calm)).toBeNull()
  })

  it('does nothing in a text field or behind a dialog', () => {
    expect(commandForKey(key('2', { alt: true, inTextField: true }), calm)).toBeNull()
    expect(commandForKey(key('2', { alt: true }), { ...calm, overlayOpen: true })).toBeNull()
  })
})

describe('the sets in the sidebar', () => {
  const render = (activeIndex: number): string =>
    renderToString(
      React.createElement(SidebarCalendarSets, {
        sets: [
          { name: 'Work', calendarIds: ['work'] },
          { name: 'Family', calendarIds: ['family'] }
        ],
        activeIndex,
        onApply: () => {},
        onSave: () => {},
        onRemove: () => {}
      })
    )

  it('lists each set with its Alt key, the one shown pressed', () => {
    const html = render(1)
    expect(html).toContain('aria-label="Sets"')
    expect(html).toContain('title="Work (Alt+1)"')
    expect(html).toMatch(/aria-pressed="true" title="Family \(Alt\+2\)"/)
    expect(html).toMatch(/aria-pressed="false" title="Work \(Alt\+1\)"/)
    expect(html).toContain('aria-label="Save shown calendars as a set"')
  })
})
