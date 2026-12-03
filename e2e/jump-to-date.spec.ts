import { test, expect, type Page } from '@playwright/test'
import { launchApp } from './app'

// Going to a date far back without paging there month by month: Ctrl+G, or a
// click on the period's name, opens a box that reads "15/3/2024", "tết 2024".

/** The period's name in the header (Month and Week view; Year view centres it). */
const title = (page: Page) => page.locator('header h1 button')

test('Ctrl+G and a click on the period name go to a typed date', async () => {
  const running = await launchApp()
  try {
    const { page } = running
    await page.evaluate(async () => {
      await window.xrncal.events.create({
        calendarId: 'calendar-local-default',
        title: 'Old dentist visit',
        dtStartUtc: new Date(2024, 2, 15, 10, 0).toISOString(),
        dtEndUtc: new Date(2024, 2, 15, 11, 0).toISOString(),
        tzid: 'Asia/Ho_Chi_Minh'
      })
    })
    await page.reload()
    await expect(page.locator('[data-hour-height]').first()).toBeVisible()
    await page.keyboard.press('m')

    // Ctrl+G, a day with its year, Enter: the month it is in, with its event.
    await page.keyboard.press('Control+g')
    const box = page.getByRole('dialog', { name: 'Go to date' }).getByRole('textbox')
    await expect(box).toBeFocused()
    await box.fill('15/3/2024')
    await expect(page.locator('[data-jump-target="2024-03-15"]')).toContainText('Friday, 15 March 2024')
    await box.press('Enter')
    await expect(page.getByRole('dialog', { name: 'Go to date' })).toBeHidden()
    await expect(title(page)).toHaveText('March 2024')
    await expect(page.locator('[data-occurrence-id]', { hasText: 'Old dentist visit' })).toBeVisible()

    // A click on the name opens it too; Tết with a year is that year's.
    await title(page).click()
    await page.getByRole('dialog', { name: 'Go to date' }).getByRole('textbox').fill('tết 2024')
    await page.locator('[data-jump-target="2024-02-10"]').click()
    await expect(title(page)).toHaveText('February 2024')

    // What it cannot read goes nowhere, and Escape leaves the view as it was.
    await page.keyboard.press('Control+g')
    const again = page.getByRole('dialog', { name: 'Go to date' }).getByRole('textbox')
    await again.fill('lunch')
    await expect(again).toHaveAttribute('aria-invalid', 'true')
    await again.press('Enter')
    await expect(page.getByRole('dialog', { name: 'Go to date' })).toBeVisible()
    await again.press('Escape')
    await expect(page.getByRole('dialog', { name: 'Go to date' })).toBeHidden()
    await expect(title(page)).toHaveText('February 2024')

    // The keys are the calendar's again once it has closed: T is today.
    await page.keyboard.press('t')
    await expect(title(page)).not.toHaveText('February 2024')

    expect(running.errors).toEqual([])
  } finally {
    await running.close()
  }
})
