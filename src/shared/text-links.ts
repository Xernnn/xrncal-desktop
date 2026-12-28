/**
 * The addresses in an event's notes, to open from the editor. The phone app
 * finds the same ones (TextLinks.kt, held to the same samples), so change
 * both together.
 *
 * Notes come from whoever sent the invitation. Only http, https, mailto and
 * tel addresses count, and what is shown is what opens: a host in its ASCII
 * form, so a lookalike letter shows, and no name before an @, which makes one
 * site read as another. An address with anything unseen in it ends there.
 */

/** An address longer than this is no link anyone typed. */
const MAX_LENGTH = 4000

const CANDIDATE = /(?<![\p{L}\p{N}@./])(?:https?:\/\/|www\.|mailto:|tel:)[^\s\p{Z}\p{C}<>"“”«»\\^`{|}[\]]+/giu

const HOST = /^[a-z0-9_-]+(\.[a-z0-9_-]+)*\.?(:\d{1,5})?$/

/** Every address in `text`, each once, in the order they come. */
export function linksIn(text: string): string[] {
  const found = new Set<string>()
  for (const [match] of text.matchAll(CANDIDATE)) {
    const link = linkOf(trimEnd(match.replace(/&amp;/gi, '&')))
    if (link) found.add(link)
  }
  return [...found]
}

/** Without the punctuation of the sentence it stands in. */
function trimEnd(match: string): string {
  let end = match.length
  // Counted once: again for each bracket taken off, 40,000 of them in the
  // notes of an invitation froze the editor for 11 s.
  let unopened = count(match, ')') - count(match, '(')
  while (end > 0) {
    const last = match[end - 1]
    if (".,;:!?'’‘*".includes(last)) end--
    else if (last === ')' && unopened > 0) {
      end--
      unopened--
    } else break
  }
  return match.slice(0, end)
}

function count(text: string, char: string): number {
  let n = 0
  for (let i = 0; i < text.length; i++) if (text[i] === char) n++
  return n
}

function linkOf(text: string): string | undefined {
  if (text.length > MAX_LENGTH) return undefined
  if (/^mailto:/i.test(text)) {
    // The address alone: a subject, a text or a file to attach is not the sender's to choose.
    const address = text.slice(7).split('?')[0]
    return /^[a-z0-9._+-]+@[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(address) ? `mailto:${address}` : undefined
  }
  if (/^tel:/i.test(text)) {
    const number = text.slice(4)
    return /^\+?[0-9().-]+$/.test(number) && number.replace(/\D/g, '').length >= 3 ? `tel:${number}` : undefined
  }
  const web = /^(https?):\/\/([^/?#]*)(.*)$/i.exec(/^www\./i.test(text) ? `https://${text}` : text)
  if (!web || /[@%]/.test(web[2])) return undefined
  let host: string
  try {
    host = new URL(`http://${web[2]}`).hostname + (/:\d+$/.exec(web[2])?.[0] ?? '')
  } catch {
    return undefined
  }
  if (!HOST.test(host) || (/^www\./i.test(text) && host.split('.').length < 3)) return undefined
  return `${web[1].toLowerCase()}://${host}${web[3]}`
}

/** A link as a row shows it: all of its host, which says where it goes, and as much of the rest as fits. */
export function shownLink(link: string, room = 60): string {
  const head = /^https?:\/\/[^/?#]*/.exec(link)?.[0] ?? link
  const rest = link.slice(head.length)
  return rest.length > room ? `${head}${rest.slice(0, room)}…` : link
}
