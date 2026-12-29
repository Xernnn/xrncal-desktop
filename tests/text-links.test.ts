import { describe, expect, it } from 'vitest'
import React from 'react'
import { renderToString } from 'react-dom/server'
import '../src/renderer/src/i18n'
import NotesLinks from '../src/renderer/src/editor/NotesLinks'
import { linksIn, shownLink } from '../src/shared/text-links'

/** The phone's TextLinksTest.kt holds the same samples. */
const SAMPLES: [string, string[]][] = [
  ['Agenda: https://example.com/a?b=1#c.', ['https://example.com/a?b=1#c']],
  ['(see https://example.com/wiki/Tea_(drink)), or HTTP://Example.com', ['https://example.com/wiki/Tea_(drink)', 'http://example.com']],
  ['www.example.com/menu, www.no and awww.example.com', ['https://www.example.com/menu']],
  ['Thực đơn: https://example.com/phở?q=bò!', ['https://example.com/phở?q=bò']],
  ['twice https://example.com https://example.com', ['https://example.com']],
  ['[https://bank.example](https://evil.example/x)', ['https://bank.example', 'https://evil.example/x']],
  ['<a href="https://evil.example/?a=1&amp;b=2">https://bank.example</a>', ['https://evil.example/?a=1&b=2', 'https://bank.example']],
  ['mailto:alex@example.com?attach=/etc/passwd or tel:+61-2-5550-1234', ['mailto:alex@example.com', 'tel:+61-2-5550-1234']],
  ['https://example.com:8443/x', ['https://example.com:8443/x']],
  // A lookalike letter shows as what it is.
  ['https://ex\u0430mple.com/login', ['https://xn--exmple-4nf.com/login']],
  // One site made to read as another, and what is never opened.
  ['https://bank.example@evil.example/', []],
  ['https://bank%2eexample/ https:///x https://', []],
  ['file:///etc/passwd javascript:alert(1) intent://x#Intent;end smb://nas/share content://a/1 data:text/html,x', []],
  ['ftp://example.com xhttps://example.com tel:*%2306%23 tel:12 mailto:alex mailto:a%0ab@example.com', []],
  ['https://example.com\\@evil.example', ['https://example.com']],
  ['https://example.com/a\u202egpj.exe', ['https://example.com/a']],
  ['Hotel: 555 1234, 3pm. No links here', []],
  ['', []]
]

describe('the links in the notes', () => {
  it.each(SAMPLES)('of %j', (text, links) => {
    expect(linksIn(text)).toEqual(links)
  })

  it('leaves out an address too long to be one', () => {
    expect(linksIn(`https://example.com/${'a'.repeat(4000)}`)).toEqual([])
  })

  it('come out as fast with a hundred thousand brackets after one', () => {
    // Counted again for each bracket, this took a minute; now a few milliseconds.
    expect(linksIn(`https://example.com/a${')'.repeat(100_000)}`)).toEqual(['https://example.com/a'])
    expect(linksIn(`https://example.com/${'('.repeat(2)}a${')'.repeat(100_000)}.`)).toEqual(['https://example.com/((a))'])
  })

  it('are shown with their whole host, however long the rest is', () => {
    const host = `https://${'login.'.repeat(12)}example.com`
    expect(shownLink(`${host}/${'a'.repeat(100)}`)).toBe(`${host}/${'a'.repeat(59)}…`)
    expect(shownLink('https://example.com/a')).toBe('https://example.com/a')
    expect(shownLink('mailto:alex@example.com')).toBe('mailto:alex@example.com')
  })

  it('are rows under the field, the first three and a count', () => {
    const html = (notes: string) => renderToString(React.createElement(NotesLinks, { notes }))
    expect(html('No links')).toBe('')
    const five = html([1, 2, 3, 4, 5].map((n) => `https://example.com/${n}`).join('\n'))
    expect([...five.matchAll(/title="([^"]*)"/g)].map((m) => m[1])).toEqual([1, 2, 3].map((n) => `https://example.com/${n}`))
    expect(five.replace(/<!-- -->/g, '')).toContain('>+2</button>')
  })
})
