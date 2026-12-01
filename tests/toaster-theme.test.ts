import { describe, it, expect } from 'vitest'
import type React from 'react'
import { Toaster } from 'sonner'
import { NotionToaster } from '../src/renderer/src/components/ui/toast'

/**
 * Sonner draws a toast's description and close button in its own colours,
 * by the theme it is given, and was given none: light, whatever the app
 * showed. In dark mode a description was #3f3f3f on the app's dark surface,
 * and the close button a white disc. The toaster now takes the app's own
 * light or dark, and gets the new one whenever it changes.
 */
describe('the toaster', () => {
  const render = (dark: boolean) => NotionToaster({ dark }) as React.ReactElement<{ theme?: string }>

  it('draws dark toasts while the app is dark', () => {
    const toaster = render(true)
    expect(toaster.type).toBe(Toaster)
    expect(toaster.props.theme).toBe('dark')
  })

  it('draws light toasts while the app is light', () => {
    expect(render(false).props.theme).toBe('light')
  })
})
