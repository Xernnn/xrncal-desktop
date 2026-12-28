import { describe, it, expect, afterEach } from 'vitest'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { CalDavAdapter } from '../src/main/sync/caldav-adapter'

/**
 * Connecting an account asks its server where the calendars are, and keeps the
 * answer as the account's address. The password is only ever sent to the
 * account's own server (mayCarryCredentials) - but once the answer was another
 * host, that host was the account's own, and got the password on every sync.
 */

const multistatus = (href: string, prop: string) =>
  `<?xml version="1.0"?><D:multistatus xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav"><D:response><D:href>${href}</D:href><D:propstat><D:prop>${prop}</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response></D:multistatus>`

const CALENDAR = multistatus('/alex/work/', '<D:resourcetype><D:collection/><C:calendar/></D:resourcetype><D:displayname>Work</D:displayname>')

describe('a calendar home the server names on another host', () => {
  const servers: Server[] = []
  afterEach(() => void servers.splice(0).forEach((s) => s.close()))

  /** A server that answers without asking who is there, and notes any password it was sent. */
  async function server(host: string, answer: (path: string) => string) {
    const passwords: string[] = []
    const s = createServer((req, res) => {
      if (req.headers.authorization) passwords.push(req.headers.authorization)
      req.resume().on('end', () => res.writeHead(207, { 'Content-Type': 'application/xml' }).end(answer(req.url ?? '/')))
    })
    servers.push(s)
    await new Promise<void>((done) => s.listen(0, host, done))
    return { passwords, url: `http://${host}:${(s.address() as AddressInfo).port}` }
  }

  const connectAndSync = async (url: string) => {
    const login = { username: 'alex', password: 'made-up' }
    // What the connect handler stores, and the next sync uses.
    const found = await new CalDavAdapter({ ...login, url }).locateCalendarHome()
    await new CalDavAdapter({ ...login, url: found.url }).discoverCalendars()
    return found
  }

  it('is refused, and never gets the password', async () => {
    const other = await server('127.0.0.2', () => CALENDAR)
    const own = await server('127.0.0.1', (path) =>
      path === '/'
        ? multistatus('/', '<D:current-user-principal><D:href>/alex/</D:href></D:current-user-principal>')
        : multistatus(path, `<C:calendar-home-set><D:href>${other.url}/alex/</D:href></C:calendar-home-set>`)
    )

    const connected = await connectAndSync(`${own.url}/`).then(
      () => 'connected',
      (err: Error) => err.message
    )
    expect(other.passwords).toEqual([])
    expect(connected).toContain(`calendars are at ${other.url}`)
    expect(own.passwords.length).toBeGreaterThan(0)
  })

  it('is followed on the same host', async () => {
    const own = await server('127.0.0.1', (path) =>
      path === '/'
        ? multistatus('/', '<D:current-user-principal><D:href>/me/</D:href></D:current-user-principal>')
        : path === '/me/'
          ? multistatus('/me/', '<C:calendar-home-set><D:href>/alex/</D:href></C:calendar-home-set>')
          : CALENDAR
    )
    const found = await connectAndSync(`${own.url}/`)
    expect(found.url).toBe(`${own.url}/alex/`)
    expect(found.calendars.map((c) => c.displayName)).toEqual(['Work'])
  })
})
