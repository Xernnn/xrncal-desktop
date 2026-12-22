import { test, expect, type Page } from '@playwright/test'
import { DatabaseSync } from 'node:sqlite'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { launchApp, newProfile } from './app'

// An event's alarm rings in the phone's clock app, which reads CalDAV
// calendars alone: the line is there for those, and only at a time of day.

const alarmOf = (page: Page) =>
  page.evaluate(async () => {
    const [found] = await window.xrncal.events.search('Lecture')
    return (await window.xrncal.events.getById(found.id))?.event.alarm
  })

test('an event in a CalDAV calendar can be given an alarm, and loses it', async () => {
  const profile = newProfile()
  try {
    await (await launchApp({ profile })).close()
    const db = new DatabaseSync(join(profile, 'xrncal.sqlite'))
    const at = '2026-01-01T00:00:00.000Z'
    db.prepare('INSERT INTO accounts (id, type, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run('dav', 'caldav', 'Home', at, at)
    db.prepare('INSERT INTO calendars (id, account_id, name, color, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run('study', 'dav', 'Study', '#7c9cbf', at, at)
    db.close()

    const running = await launchApp({ profile })
    try {
      const { page } = running
      await expect(page.locator('[data-hour-height]').first()).toBeVisible()
      await page.evaluate(async () => {
        const start = new Date()
        start.setHours(12, 0, 0, 0)
        const times = { dtStartUtc: start.toISOString(), dtEndUtc: new Date(start.getTime() + 3_600_000).toISOString() }
        await window.xrncal.events.create({ calendarId: 'study', title: 'Lecture', ...times })
        await window.xrncal.events.create({ calendarId: 'calendar-local-default', title: 'Piano', ...times })
      })
      await page.reload()
      await page.keyboard.press('d')
      const event = (title: string) => page.locator('[data-occurrence-id]', { hasText: title })
      const title = page.getByPlaceholder('Event title…')
      const field = page.locator('[data-alarm]')

      await event('Piano').click()
      await expect(title).toHaveValue('Piano')
      await expect(field).toHaveCount(0)
      await page.keyboard.press('Escape')
      await expect(title).toBeHidden()

      await event('Lecture').click()
      await expect(field).toHaveAttribute('data-alarm', 'none')
      await field.getByRole('button').first().click()
      await page.getByText('1 h 15 min before', { exact: true }).click()
      await field.getByRole('button').nth(1).click()
      await page.getByText('Phone and watch', { exact: true }).click()
      if (process.env.SHOTS) await page.screenshot({ path: join(process.env.SHOTS, 'alarm.png') })
      await page.keyboard.press('Control+Enter')
      await expect(title).toBeHidden()
      await expect.poll(() => alarmOf(page)).toEqual({ minutesBefore: 75, place: 'both' })

      await event('Lecture').click()
      await expect(field).toHaveAttribute('data-alarm', '75/both')
      await field.getByRole('button').first().click()
      await page.getByText('No alarm', { exact: true }).click()
      await page.keyboard.press('Control+Enter')
      await expect(title).toBeHidden()
      await expect.poll(() => alarmOf(page)).toBeNull()
      expect(running.errors).toEqual([])
    } finally {
      await running.close()
    }
  } finally {
    rmSync(profile, { recursive: true, force: true })
  }
})
