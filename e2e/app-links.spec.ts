import { test, expect, type ElectronApplication, type Page } from '@playwright/test'
import { rmSync } from 'node:fs'
import { launchApp, newProfile } from './app'

// Searching everything from outside xrncal opens what it finds with an xrncal:
// link, which any web page could open too (src/main/app-links.ts).

const title = (page: Page) => page.locator('header h1 button')
const eventTitle = (page: Page) => page.getByPlaceholder('Event title…')

/** As the launcher hands a link to the xrncal already running. */
const open = (app: ElectronApplication, link: string): Promise<void> =>
  app.evaluate(({ app }, link) => void app.emit('second-instance', {}, ['xrncal', '--appimage-extract-and-run', link]), link)

test('an xrncal: link opens its event on its day, or the day, and never over an event being written', async () => {
  const profile = newProfile()
  let running = await launchApp({ profile })
  try {
    const { app, page } = running
    await page.evaluate(async () => {
      await window.xrncal.events.create({
        calendarId: 'calendar-local-default',
        uid: 'dent@example.com',
        title: 'Old dentist visit',
        dtStartUtc: '2024-03-15T03:00:00.000Z',
        dtEndUtc: '2024-03-15T04:00:00.000Z',
        tzid: 'Asia/Ho_Chi_Minh'
      })
    })
    await page.reload()
    await expect(page.locator('[data-hour-height]').first()).toBeVisible()
    await page.keyboard.press('m')

    await open(app, 'xrncal://day/2025-05-20')
    await expect(title(page)).toHaveText('May 2025')
    await open(app, 'xrncal://delete/dent%40example.com')
    await open(app, 'xrncal://day/2025-02-30')
    await expect(title(page)).toHaveText('May 2025')

    await open(app, 'xrncal://event/dent%40example.com?at=2024-03-15T10%3A00%3A00%2B07%3A00')
    await expect(title(page)).toHaveText('March 2024')
    await expect(eventTitle(page)).toHaveValue('Old dentist visit')

    // Another, while this one is being changed: it waits for it to close.
    await eventTitle(page).fill('Old dentist visit, moved')
    await open(app, 'xrncal://day/2025-05-20')
    await page.waitForTimeout(500)
    await expect(eventTitle(page)).toHaveValue('Old dentist visit, moved')
    await expect(title(page)).toHaveText('March 2024')
    await eventTitle(page).press('Control+Enter')
    await expect(eventTitle(page)).toBeHidden()
    await expect(title(page)).toHaveText('May 2025')
    expect(running.errors).toEqual([])

    // Started by a link: it is followed once the calendar is there.
    await running.close()
    running = await launchApp({ profile, welcome: true, args: ['xrncal://event/dent%40example.com?at=2024-03-15T10%3A00%3A00%2B07%3A00'] })
    await expect(eventTitle(running.page)).toHaveValue('Old dentist visit, moved')
    expect(running.errors).toEqual([])
  } finally {
    await running.close()
    rmSync(profile, { recursive: true, force: true })
  }
})
