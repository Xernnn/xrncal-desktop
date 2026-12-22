import { expect, test } from '@playwright/test'
import { launchApp } from './app'

// The list is changed in the main process, by the editor here or by the phone
// through a sync: the window has to hear of it.
test('a template saved in the editor, or brought by a sync, is under the arrow beside Create until it is deleted', async () => {
  const running = await launchApp()
  try {
    const { app, page } = running
    await page.getByRole('button', { name: 'Create' }).click()
    await page.getByPlaceholder('Event title…').fill('Lunch with Sam')
    await page.getByRole('button', { name: 'Save as template' }).click()
    const arrow = page.locator('header').getByRole('button', { name: 'Templates', exact: true })
    await expect(arrow).toHaveCount(1)
    await page.getByRole('button', { name: 'Cancel', exact: true }).click()
    await page.getByRole('button', { name: 'Discard', exact: true }).click()
    await arrow.click()
    const menu = page.getByRole('menu', { name: 'Templates' })
    await expect(menu.getByText('Lunch with Sam')).toBeVisible()
    await page.evaluate(() => window.xrncal.templates.save({ title: 'Swim', allDay: false, minutes: 45, days: 1 }))
    await expect(menu.getByText('Swim')).toBeVisible()

    await page.getByRole('button', { name: 'Remove Lunch with Sam' }).click()
    await expect(menu.getByText('Lunch with Sam')).toHaveCount(0)
    // What a sync sends when the phone has deleted the last one.
    await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0].webContents.send('xrncal:settings:changed', 'eventTemplates', '')
    )
    await expect(arrow).toHaveCount(0)
    expect(running.errors).toEqual([])
  } finally {
    await running.close()
  }
})
