import { test, expect } from '@playwright/test'
import { launchApp } from './app'

test('the box of an event being dragged out stays with the mouse, scrolled or not', async () => {
  const running = await launchApp()
  try {
    const { page } = running
    await page.evaluate(() => window.xrncal.settings.set('dragSnapMinutes', 30))
    await page.reload()
    const box = page.locator('[data-hour-height] > .border-accent')
    for (const view of ['d', 'w']) {
      await page.keyboard.press(view)
      const day = page.locator('[data-page="shown"] [data-hour-height]').first()
      await expect(day).toBeVisible()
      const scroller = day.locator('xpath=ancestor::*[contains(@class,"overflow-y")][1]')
      const hour = Number(await day.getAttribute('data-hour-height'))
      const place = async () => {
        const [d, s] = [await day.boundingBox(), await scroller.boundingBox()]
        if (!d || !s) throw new Error('no hour grid')
        return { d, s }
      }
      const edges = async () => {
        const b = await box.boundingBox()
        if (!b) throw new Error('no box')
        return { top: b.y, foot: b.y + b.height }
      }

      const { d, s } = await place()
      // Two thirds down a half-hour row that is on screen: nearer the next row than its own.
      const row = Math.ceil((s.y + 40 - d.y) / (hour / 2))
      const top = d.y + (row * hour) / 2
      const x = d.x + d.width / 2
      await page.mouse.move(x, top + hour / 3)
      await page.mouse.down()
      await expect(box).toHaveCount(0)
      for (const down of [1, 1.4, 2.2, 1.7]) {
        const y = top + hour * down
        await page.mouse.move(x, y, { steps: 3 })
        await expect.poll(async () => Math.abs((await edges()).foot - y)).toBeLessThanOrEqual(hour / 4 + 1)
        expect(Math.abs((await edges()).top - top)).toBeLessThanOrEqual(1)
      }

      // The hours move under a mouse that is held still.
      const y = top + hour * 1.7
      const from = await scroller.evaluate((el) => el.scrollTop)
      await page.mouse.wheel(0, hour)
      await expect.poll(() => scroller.evaluate((el) => el.scrollTop)).toBeGreaterThan(from)
      await expect.poll(async () => Math.abs((await edges()).foot - y)).toBeLessThanOrEqual(hour / 4 + 1)
      await page.mouse.up()
      await expect(box).toHaveCount(0)
      await page.keyboard.press('Escape')
    }
    expect(running.errors).toEqual([])
  } finally {
    await running.close()
  }
})
