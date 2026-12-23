import { linksIn } from './text-links'

/**
 * Where the browser shows a place on a map. Undefined for an empty one, and
 * for an online meeting's address put where the place goes: that is nowhere on
 * a map, and may hold a password a search would hand over.
 */
export function mapUrl(location: string): string | undefined {
  const place = location.trim().replace(/\s+/g, ' ')
  if (!place || linksIn(place).length > 0) return undefined
  return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(place)}`
}
