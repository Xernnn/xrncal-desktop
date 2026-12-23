import { describe, expect, it } from 'vitest'
import { mapUrl } from '../src/shared/map-url'
import { isSafeExternalUrl } from '../src/main/safe-external-url'

describe('a place on the map', () => {
  const at = (query: string): string => `https://www.google.com/maps/search/?api=1&query=${query}`

  it('is a search for it in the browser, encoded', () => {
    expect(mapUrl('12 Made-up Street, District 3')).toBe(at('12%20Made-up%20Street%2C%20District%203'))
    expect(mapUrl('Phở Made-up & Co')).toBe(at('Ph%E1%BB%9F%20Made-up%20%26%20Co'))
    expect(mapUrl('  Level 2\nMade-up   Hall ')).toBe(at('Level%202%20Made-up%20Hall'))
    expect(isSafeExternalUrl(mapUrl('a&api=2#x')!)).toBe(true)
    expect(mapUrl('a&api=2#x')).toBe(at('a%26api%3D2%23x'))
  })

  it('is nowhere for no place, or an online meeting', () => {
    expect(mapUrl('  ')).toBeUndefined()
    expect(mapUrl('https://meet.example.com/1?pwd=pw')).toBeUndefined()
    expect(mapUrl('Online: https://meet.example.com/1?pwd=pw')).toBeUndefined()
  })
})
