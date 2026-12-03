import { describe, it, expect } from 'vitest'
import { DateTime } from 'luxon'
import { parseJumpDate } from '../src/shared/jump-date'
import { parseEntry, readDay } from '../src/shared/natural-entry'

// Friday 4 December 2026, weeks from Monday.
const context = { today: DateTime.fromISO('2026-12-04T10:00'), firstDayOfWeek: 1 }
const jump = (text: string, ctx = context): string | null => parseJumpDate(text, ctx)

describe('parseJumpDate', () => {
  it('reads a day with its year, however the numbers are separated', () => {
    expect(jump('15/3/2024')).toBe('2024-03-15')
    expect(jump('15/3/24')).toBe('2024-03-15')
    expect(jump('15.3.2024')).toBe('2024-03-15')
    expect(jump('15-03-2024')).toBe('2024-03-15')
    expect(jump('2024-03-15')).toBe('2024-03-15')
    expect(jump('  15/3/2024 ')).toBe('2024-03-15')
  })

  it('reads the words the title field reads', () => {
    expect(jump('next friday')).toBe('2026-12-11')
    expect(jump('friday')).toBe('2026-12-04')
    expect(jump('thứ 6 tuần sau')).toBe('2026-12-11')
    expect(jump('tomorrow')).toBe('2026-12-05')
    expect(jump('hôm nay')).toBe('2026-12-04')
    expect(jump('in 3 days')).toBe('2026-12-07')
    expect(jump('March 15, 2024')).toBe('2024-03-15')
    expect(jump('15 tháng 3 2024')).toBe('2024-03-15')
  })

  it('takes "Mai" as tomorrow: the box holds only a date, so it is not a name', () => {
    expect(jump('Mai')).toBe('2026-12-05')
  })

  it('takes a day without a year as the next one, as a title does', () => {
    expect(jump('15/3')).toBe('2027-03-15')
    expect(jump('4/12')).toBe('2026-12-04')
  })

  it('reads a month alone as its first day', () => {
    expect(jump('3/2024')).toBe('2024-03-01')
    expect(jump('03.2024')).toBe('2024-03-01')
    expect(jump('2024-03')).toBe('2024-03-01')
    expect(jump('tháng 3 2024')).toBe('2024-03-01')
    expect(jump('tháng 3/2024')).toBe('2024-03-01')
    expect(jump('thg 3 năm 2024')).toBe('2024-03-01')
    expect(jump('march 2024')).toBe('2024-03-01')
    expect(jump('Sept 2023')).toBe('2023-09-01')
    // Without a year: this month is still this year's, an earlier one next year's.
    expect(jump('december')).toBe('2026-12-01')
    expect(jump('march')).toBe('2027-03-01')
    expect(jump('tháng 3')).toBe('2027-03-01')
  })

  it('reads a year alone as the same day that year', () => {
    expect(jump('2024')).toBe('2024-12-04')
    expect(jump('2025', { ...context, today: DateTime.fromISO('2024-02-29') })).toBe('2025-02-28')
  })

  it('reads Tết alone as the next one, and with a year as that year’s', () => {
    expect(jump('tết')).toBe('2027-02-06')
    expect(jump('Tet')).toBe('2027-02-06')
    expect(jump('tết nguyên đán')).toBe('2027-02-06')
    expect(jump('tết 2024')).toBe('2024-02-10')
    expect(jump('tết năm 2023')).toBe('2023-01-22')
    // Before this year's Tết, this year's is the next one.
    expect(jump('tết', { ...context, today: DateTime.fromISO('2026-01-10') })).toBe('2026-02-17')
  })

  it('reads lunar days, with their lunar year when one is given', () => {
    expect(jump('mùng 3 tết 2024')).toBe('2024-02-12')
    expect(jump('rằm tháng 8 2024')).toBe('2024-09-17')
    expect(jump('rằm tháng 8 năm 2024')).toBe('2024-09-17')
    // The twelfth month of the lunar year 2024 is in January 2025.
    expect(jump('rằm tháng chạp 2024')).toBe('2025-01-14')
    expect(jump('mùng 1 tết')).toBe('2027-02-06')
  })

  it('says nothing for what is not a day, or is a day with more besides', () => {
    for (const text of ['', '   ', 'lunch', '15', '31/2/2024', '13/2024', 'tháng 13', 'friday lunch', '15/3/2024 dentist']) {
      expect(jump(text), text).toBeNull()
    }
  })
})

describe('readDay', () => {
  it('reads a text that is only a day, which parseEntry turns down', () => {
    expect(parseEntry('next friday', context)).toBeNull()
    expect(readDay('next friday', context)).toEqual({ date: '2026-12-11', rest: '' })
  })

  it('gives back what it did not take, and the lunar day it read', () => {
    expect(readDay('friday lunch', context)).toEqual({ date: '2026-12-04', rest: 'lunch' })
    expect(readDay('rằm tháng 8', context)).toMatchObject({ lunar: { day: 15, month: 8, leap: false }, rest: '' })
    expect(readDay('lunch', context)).toEqual({ rest: 'lunch' })
  })

  it('reads the same day parseEntry does', () => {
    for (const text of ['Họp 3h chiều thứ 6', 'Lunch with Sam tomorrow at 12:30', 'Giỗ ông 12/8 âm lịch']) {
      expect(readDay(text, context).date).toBe(parseEntry(text, context)!.date)
    }
  })
})
