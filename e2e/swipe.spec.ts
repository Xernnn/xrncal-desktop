import { test, expect, type Page } from '@playwright/test'
import { launchApp } from './app'

// A trackpad's two-finger swipe arrives as wheel events with a sideways delta,
// often many small ones; a pinch arrives as Ctrl+wheel.

/** The first day shown: Week's first day, or Day's day. */
const shown = (page: Page) => page.locator('[data-day]').first().getAttribute('data-day')
const hours = (page: Page) => page.locator('[data-hour-height]').first()
/** The hours' scroller: the part of the grid on screen. */
const scroller = (page: Page) => hours(page).locator('xpath=ancestor::*[contains(@class,"overflow-y")][1]')

/** A swipe as a trackpad sends it: small packets a frame apart. */
async function swipe(page: Page, dx: number, packets = 12): Promise<void> {
  for (let i = 0; i < packets; i++) {
    await page.mouse.wheel(dx / packets, 0)
    await page.waitForTimeout(16)
  }
  // Past the gap that ends a gesture, so the next one counts on its own.
  await page.waitForTimeout(400)
}

async function overHours(page: Page): Promise<void> {
  const box = await scroller(page).boundingBox()
  if (!box) throw new Error('no hour grid')
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
}

test('a sideways swipe over the hours steps Week and Day once; scrolling and a pinch step nothing', async () => {
  const running = await launchApp()
  try {
    const { page } = running
    await expect(hours(page)).toBeVisible()
    await page.keyboard.press('w')
    const thisWeek = await shown(page)

    await overHours(page)
    // Far enough to turn the page at any pace: how fast these go out is the machine's.
    await swipe(page, 600)
    await expect.poll(() => shown(page)).not.toBe(thisWeek)
    const nextWeek = await shown(page)
    // One flick was one week: one swipe back is where it started.
    await swipe(page, -600)
    await expect.poll(() => shown(page)).toBe(thisWeek)

    // Up and down over the hours scrolls them and stays in the week.
    const before = await scroller(page).evaluate((el) => el.scrollTop)
    await page.mouse.wheel(0, 300)
    await page.waitForTimeout(400)
    await expect.poll(() => scroller(page).evaluate((el) => el.scrollTop)).not.toBe(before)
    await expect.poll(() => shown(page)).toBe(thisWeek)

    // A pinch is Ctrl+wheel: no step either way.
    await page.keyboard.down('Control')
    await page.mouse.wheel(240, 0)
    await page.mouse.wheel(0, -240)
    await page.keyboard.up('Control')
    await page.waitForTimeout(400)
    await expect.poll(() => shown(page)).toBe(thisWeek)
    expect(nextWeek).not.toBe(thisWeek)

    await page.keyboard.press('d')
    await expect(hours(page)).toBeVisible()
    const today = await shown(page)
    await overHours(page)
    await swipe(page, 240, 1)
    await expect.poll(() => shown(page)).not.toBe(today)
    await swipe(page, -240, 1)
    await expect.poll(() => shown(page)).toBe(today)
    expect(running.errors).toEqual([])
  } finally {
    await running.close()
  }
})

test('the page follows the fingers with the next one beside it, and goes back when only nudged', async () => {
  const running = await launchApp()
  try {
    const { page } = running
    await expect(hours(page)).toBeVisible()
    const pages = page.locator('[data-page]')
    const left = () => page.locator('[data-page="shown"]').evaluate((el) => {
        const pager = el.parentElement!.parentElement!
        return Math.round(el.getBoundingClientRect().left - pager.getBoundingClientRect().left)
      })
    for (const view of ['w', 'm', 'd']) {
      await page.keyboard.press(view)
      await expect(pages).toHaveCount(1)
      const day = await shown(page)
      const box = await page.locator('[data-page="shown"]').boundingBox()
      if (!box) throw new Error('no page')
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
      expect(await left()).toBe(0)

      // Slow, and not far: it comes along, then goes home. Held off its
      // rest by moving on, the way fingers do.
      let furthest = 0
      for (let i = 0; i < 20; i++) {
        await page.mouse.wheel(5, 0)
        await page.waitForTimeout(16)
        furthest = Math.max(furthest, -(await left()))
      }
      expect(furthest).toBeGreaterThan(10)
      await expect(pages).toHaveCount(1)
      expect(await left()).toBe(0)
      expect(await shown(page)).toBe(day)

      // The arrow keys slide too, and leave one page behind them.
      await page.keyboard.press('PageDown')
      await expect(pages).toHaveCount(2)
      await expect(pages).toHaveCount(1)
      expect(await shown(page)).not.toBe(day)
      await page.keyboard.press('PageUp')
      await expect(pages).toHaveCount(1)
      await expect.poll(() => shown(page)).toBe(day)
    }
    expect(running.errors).toEqual([])
  } finally {
    await running.close()
  }
})

test('the hours stay where they were scrolled to from week to week', async () => {
  const running = await launchApp()
  try {
    const { page } = running
    await expect(hours(page)).toBeVisible()
    await page.keyboard.press('w')
    await page.waitForLoadState('networkidle')
    await overHours(page)
    await page.mouse.wheel(0, 180)
    await page.waitForTimeout(400)
    const at = await scroller(page).evaluate((el) => el.scrollTop)
    await page.keyboard.press('PageDown')
    await expect(page.locator('[data-page]')).toHaveCount(1)
    expect(await scroller(page).evaluate((el) => el.scrollTop)).toBe(at)
  } finally {
    await running.close()
  }
})

test('a mouse wheel over the day names steps Week, and one spin is one step in Week, Day and Month', async () => {
  const running = await launchApp()
  try {
    const { page } = running
    await expect(hours(page)).toBeVisible()
    for (const view of ['w', 'd', 'm']) {
      await page.keyboard.press(view)
      await expect(page.locator('[data-page]')).toHaveCount(1)
      const start = await shown(page)
      const box = await page.locator('[data-page="shown"]').boundingBox()
      if (!box) throw new Error('no page')
      // The day names in Week and Month, the date in Day.
      await page.mouse.move(box.x + box.width / 2, box.y + 14)
      await page.mouse.wheel(0, 120)
      await expect.poll(() => shown(page), { message: `${view}: a notch steps on` }).not.toBe(start)
      const next = await shown(page)
      await page.waitForTimeout(500)
      await page.mouse.wheel(0, -120)
      await expect.poll(() => shown(page), { message: `${view}: a notch back` }).toBe(start)
      await page.waitForTimeout(500)

      // A spin goes on while the new page slides in under the pointer.
      // Sent at a mouse's own pace, not waiting for the page to be done drawing.
      const sent: Promise<void>[] = []
      for (let i = 0; i < 40; i++) {
        sent.push(page.mouse.wheel(0, 30))
        await new Promise((resolve) => setTimeout(resolve, 16))
      }
      await Promise.all(sent)
      await page.waitForTimeout(500)
      expect(await shown(page), `${view}: one spin`).toBe(next)
    }
    expect(running.errors).toEqual([])
  } finally {
    await running.close()
  }
})
