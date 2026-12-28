import { createHash } from 'node:crypto'
import { fetchWithTimeout, readTextWithin } from './http'
import { generateIcs } from '../ics/write-ics'
import { mergeServerCopy, withoutChangesPastEnd } from '../ics/merge-ics'
import { MAX_ICS_SIZE_BYTES, readsTheSame } from '../ics/parse-ics'
import {
  parseCalDavMultistatus,
  extractXmlText,
  extractPropHref,
  homeProperty,
  mayCarryCredentials,
  multistatusResponses,
  normalizeCalendarColor,
  resolveDavHref,
  type CalDavCalendarDescriptor
} from './caldav-discover'
import type { Calendar, CalendarEvent, EventException } from '@shared/event-model'

/** A calendar resource from a REPORT; `ics` is absent when only etags were asked for. */
export interface CalDavItem {
  href: string
  ics?: string
  etag?: string
}

/** Resources per calendar-multiget request. */
const MULTIGET_BATCH = 100
/** A whole calendar of ~8,000 events is a few MB of XML; this is far past any real one. */
const MAX_REPORT_BYTES = 200 * 1024 * 1024
/** Time allowed for a REPORT's body once its headers are in. */
const REPORT_BODY_TIMEOUT_MS = 120_000
/** A calendar list or a principal lookup is a few KB; a server sending more is
 *  not answering the question, and is not let fill memory. */
const MAX_DISCOVERY_BYTES = 20 * 1024 * 1024

/** The start of a failed response's body, for the error message - not all of
 *  whatever a server chose to send. */
async function failureText(res: Response): Promise<string> {
  try {
    return (await readTextWithin(res, res.url, 64 * 1024)).slice(0, 500)
  } catch {
    return ''
  }
}

export interface CalDavCredentials {
  url: string
  username: string
  password: string
}

export class CalDavAdapter {
  private authHeader: string

  constructor(private creds: CalDavCredentials) {
    const token = Buffer.from(`${creds.username}:${creds.password}`).toString('base64')
    this.authHeader = `Basic ${token}`
  }

  /**
   * Helper: Dispatch CalDAV HTTP request with Basic Auth
   */
  private async request(
    url: string,
    method: string,
    body?: string,
    headers: Record<string, string> = {},
    timeoutMs?: number
  ): Promise<Response> {
    // Only to the account's own server (mayCarryCredentials); anywhere else the
    // request goes without the password and fails with a 401 instead.
    const auth: Record<string, string> = mayCarryCredentials(this.creds.url, url) ? { Authorization: this.authHeader } : {}
    return fetchWithTimeout(
      url,
      {
        method,
        headers: {
          ...auth,
          ...headers
        },
        body
      },
      timeoutMs
    )
  }

  /** The account's calendars, as `listHome` finds them. */
  async discoverCalendars(): Promise<CalDavCalendarDescriptor[]> {
    return (await this.listHome()).calendars
  }

  /**
   * The calendar collections in the calendar home, and what the home itself
   * keeps as properties - the event templates (template-sync.ts) and the
   * dismissed reminders (dismissal-sync.ts) - in one PROPFIND.
   */
  async listHome(): Promise<{ calendars: CalDavCalendarDescriptor[]; templates?: string; dismissals?: string }> {
    // No sync-token: nothing uses it, and Radicale rebuilds per-item history to
    // answer it - 2 to 25 s per poll on the home server's 8,000 events, against
    // 1.6 s for the ctag alone, which is all that decides whether to pull.
    const propfindXml = `<?xml version="1.0" encoding="utf-8" ?>
<D:propfind xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav" xmlns:CS="http://calendarserver.org/ns/" xmlns:I="http://apple.com/ns/ical/" xmlns:X="${XRNCAL_NS}">
  <D:prop>
    <D:resourcetype/>
    <D:displayname/>
    <C:calendar-description/>
    <I:calendar-color/>
    <CS:getctag/>
    <D:current-user-privilege-set/>
    <X:event-templates/>
    <X:dismissed-reminders/>
  </D:prop>
</D:propfind>`

    const res = await this.request(this.creds.url, 'PROPFIND', propfindXml, {
      Depth: '1',
      'Content-Type': 'application/xml; charset=utf-8'
    })

    if (!res.ok && res.status !== 207) {
      throw new Error(`CalDAV discovery failed with HTTP ${res.status}: ${await failureText(res)}`)
    }

    const xml = await readTextWithin(res, res.url || this.creds.url, MAX_DISCOVERY_BYTES)
    // What is not listed is removed here (CalDavSyncEngine.dropGoneCalendars),
    // so only a whole multistatus is a listing: a captive portal's page, a
    // proxy's, or an answer cut short would otherwise remove calendars.
    if (!isCompleteMultistatus(xml)) {
      throw new Error(`CalDAV discovery got HTTP ${res.status} without a whole multistatus answer`)
    }
    return {
      calendars: parseCalDavMultistatus(xml, this.creds.url),
      templates: homeProperty(xml, this.creds.url, 'event-templates'),
      dismissals: homeProperty(xml, this.creds.url, 'dismissed-reminders')
    }
  }

  /**
   * Find the user's calendars from whatever address they typed - a server root,
   * a principal or the calendar home itself - the way RFC 6764 clients "auto
   * detect": calendars at the address, else follow `current-user-principal`
   * (asking `/.well-known/caldav` when the address does not say) to its
   * `calendar-home-set`. Without this, a bare server URL connected "fine" and
   * then showed no calendars, because they live one or two levels down.
   *
   * Returns the URL to store as the account's base, so every later sync lists
   * calendars with the single PROPFIND in `discoverCalendars`.
   */
  async locateCalendarHome(): Promise<{ url: string; calendars: CalDavCalendarDescriptor[] }> {
    const start = this.creds.url
    const here = await this.calendarsAt(start)
    if (here.length > 0) return { url: start, calendars: here }

    const principal =
      (await this.propHref(start, 'current-user-principal')) ??
      (await this.propHref(resolveDavHref('/.well-known/caldav', start), 'current-user-principal'))
    if (!principal) return { url: start, calendars: [] }

    const home = await this.propHref(principal, 'calendar-home-set')
    if (!home) return { url: start, calendars: [] }
    // The home becomes the account's address, which is where the password goes
    // from then on. One the password may not go to now must not become it: a
    // host that answered without asking for the password got it at the next sync.
    if (!mayCarryCredentials(start, home)) {
      throw new Error(`This server says its calendars are at ${home.slice(0, 200)}`)
    }

    return { url: home, calendars: await this.calendarsAt(home) }
  }

  /** Calendars directly under `url`; none (rather than an error) when the server
   *  will not list it, so discovery can move on. A 401 still throws. */
  private async calendarsAt(url: string): Promise<CalDavCalendarDescriptor[]> {
    const res = await this.propfind(url, '1', `<D:resourcetype/>
    <D:displayname/>
    <I:calendar-color/>
    <CS:getctag/>
    <D:current-user-privilege-set/>`)
    if (!res) return []
    return parseCalDavMultistatus(await readTextWithin(res, res.url || url, MAX_DISCOVERY_BYTES), res.url || url)
  }

  /** The absolute href a single property on `url` points at, if the server has it. */
  private async propHref(url: string, prop: 'current-user-principal' | 'calendar-home-set'): Promise<string | undefined> {
    const res = await this.propfind(url, '0', prop === 'calendar-home-set' ? '<C:calendar-home-set/>' : '<D:current-user-principal/>')
    if (!res) return undefined
    const href = extractPropHref(await readTextWithin(res, res.url || url, MAX_DISCOVERY_BYTES), prop)
    return href ? resolveDavHref(href, res.url || url) : undefined
  }

  /** PROPFIND, or null for the statuses that just mean "not here". */
  private async propfind(url: string, depth: '0' | '1', props: string): Promise<Response | null> {
    const res = await this.request(
      url,
      'PROPFIND',
      `<?xml version="1.0" encoding="utf-8" ?>
<D:propfind xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav" xmlns:CS="http://calendarserver.org/ns/" xmlns:I="http://apple.com/ns/ical/">
  <D:prop>
    ${props}
  </D:prop>
</D:propfind>`,
      { Depth: depth, 'Content-Type': 'application/xml; charset=utf-8' }
    )
    if (res.status === 401) {
      throw new Error(`CalDAV discovery failed with HTTP 401: ${await failureText(res)}`)
    }
    if (res.status === 207 || res.ok) return res
    if ([403, 404, 405, 501].includes(res.status)) return null
    throw new Error(`CalDAV discovery failed with HTTP ${res.status}: ${await failureText(res)}`)
  }

  /**
   * Pull all ICS events from a calendar collection via CalDAV REPORT.
   * `withoutData` counts the resources listed with no calendar data: the pull
   * cannot tell what they hold, so it must not read them as gone.
   */
  async pullCalendarEvents(
    calendarUrl: string
  ): Promise<{ rawIcsList: (CalDavItem & { ics: string })[]; withoutData: number }> {
    const items = await this.eventQuery(calendarUrl, true)
    const rawIcsList = items.filter((i): i is CalDavItem & { ics: string } => Boolean(i.ics))
    return { rawIcsList, withoutData: items.length - rawIcsList.length }
  }

  /**
   * Every event resource in the calendar with its etag, and no data: a few
   * hundred KB for a calendar whose data runs to megabytes. Comparing the etags
   * with the stored ones says which resources need downloading at all.
   */
  async listEventEtags(calendarUrl: string): Promise<{ href: string; etag?: string }[]> {
    return (await this.eventQuery(calendarUrl, false)).map(({ href, etag }) => ({ href, etag }))
  }

  /**
   * Download the named resources (absolute hrefs, as listed) with a
   * calendar-multiget, MULTIGET_BATCH at a time. A resource deleted since it was
   * listed is simply missing from the result. Returns null when the server will
   * not do a multiget, so the caller can fall back to the full query.
   */
  async fetchEvents(calendarUrl: string, hrefs: string[]): Promise<CalDavItem[] | null> {
    const items: CalDavItem[] = []
    const origin = new URL(calendarUrl).origin

    for (let i = 0; i < hrefs.length; i += MULTIGET_BATCH) {
      const refs = hrefs.slice(i, i + MULTIGET_BATCH).map((href) => {
        // Servers expect the path they listed; another host's resource keeps its full URL.
        const url = new URL(href)
        return `  <D:href>${escapeXml(url.origin === origin ? url.pathname : href)}</D:href>`
      })
      const body = `<?xml version="1.0" encoding="utf-8" ?>
<C:calendar-multiget xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">
  <D:prop>
    <D:getetag/>
    <C:calendar-data/>
  </D:prop>
${refs.join('\n')}
</C:calendar-multiget>`

      const res = await this.request(calendarUrl, 'REPORT', body, {
        Depth: '1',
        'Content-Type': 'application/xml; charset=utf-8'
      })
      if ([400, 403, 405, 415, 501].includes(res.status)) return null
      if (!res.ok && res.status !== 207) {
        throw new Error(`CalDAV multiget failed with HTTP ${res.status}: ${await failureText(res)}`)
      }
      const xml = await readTextWithin(res, calendarUrl, MAX_REPORT_BYTES, REPORT_BODY_TIMEOUT_MS)
      // As in eventQuery: no multistatus, no word on any resource asked for.
      if (!isMultistatus(xml)) {
        throw new Error(`CalDAV multiget got HTTP ${res.status} without a multistatus answer`)
      }
      items.push(...parseCalendarItems(xml, res.url || calendarUrl).filter((item) => item.ics))
    }

    return items
  }

  private async eventQuery(calendarUrl: string, withData: boolean): Promise<CalDavItem[]> {
    const reportXml = `<?xml version="1.0" encoding="utf-8" ?>
<C:calendar-query xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">
  <D:prop>
    <D:getetag/>${withData ? '\n    <C:calendar-data/>' : ''}
  </D:prop>
  <C:filter>
    <C:comp-filter name="VCALENDAR">
      <C:comp-filter name="VEVENT"/>
    </C:comp-filter>
  </C:filter>
</C:calendar-query>`

    const res = await this.request(calendarUrl, 'REPORT', reportXml, {
      Depth: '1',
      'Content-Type': 'application/xml; charset=utf-8'
    })

    if (!res.ok && res.status !== 207) {
      throw new Error(`CalDAV event query failed with HTTP ${res.status}: ${await failureText(res)}`)
    }

    // The request's deadline ends with the headers, and a server on a flaky link
    // can stall mid-body; that would hold SyncWorker.isSyncing for good.
    const xml = await readTextWithin(res, calendarUrl, MAX_REPORT_BYTES, REPORT_BODY_TIMEOUT_MS)
    // A 2xx that is not a multistatus - a captive portal's page, a proxy's, a
    // server answering empty on a fault - listed no events, and the pull took
    // that as every event deleted on the server and removed them all here.
    // One cut short lists only the events before the cut, with the same
    // effect on the rest: what is not listed is removed, so only a whole
    // listing is one, as for the calendar list (discoverCalendars).
    if (!isCompleteMultistatus(xml)) {
      throw new Error(`CalDAV event query got HTTP ${res.status} without a multistatus answer`)
    }
    return parseCalendarItems(xml, res.url || calendarUrl)
  }

  /**
   * Push an event to CalDAV collection via PUT. With the server's copy of it,
   * what other clients stored there and xrncal does not model is carried over
   * (mergeServerCopy); `body` is what was sent, the server's copy from now on.
   */
  async pushEvent(
    calendar: Calendar,
    event: CalendarEvent,
    exceptions: EventException[] = [],
    serverCopy?: { ics: string; keepAttendees: boolean }
  ): Promise<{ success: boolean; etag?: string; href?: string; conflict?: boolean; body?: string }> {
    // A CalDAV series lives in one resource, so per-occurrence overrides and
    // cancellations have to travel with the master as RECURRENCE-ID components;
    // omitting them silently strips the occurrence edit from the push.
    const generated = generateIcs(calendar, [event], exceptions)
    let icsContent = generated.replace('\r\nMETHOD:PUBLISH\r\n', '\r\n')
    if (serverCopy) {
      try {
        icsContent = mergeServerCopy(generated, serverCopy.ics, {
          tzid: event.tzid,
          reminders: event.reminders,
          alarmKnown: event.alarm !== undefined,
          keepAttendees: serverCopy.keepAttendees
        })
      } catch {
        // A copy that will not parse is no reason to hold the edit back.
      }
    }
    const eventUrl = event.providerEventId || eventUrlFor(calendar.id, event.uid || event.id)

    const headers: Record<string, string> = {
      'Content-Type': 'text/calendar; charset=utf-8'
    }
    if (event.etag) {
      headers['If-Match'] = event.etag
    }

    const res = await this.request(eventUrl, 'PUT', icsContent, headers)

    if (!res.ok && res.status !== 201 && res.status !== 204) {
      if (res.status === 412) {
        const landed = await this.alreadyHolds(eventUrl, icsContent)
        if (landed) return { success: true, etag: landed.etag, href: eventUrl, body: landed.ics }
        return { success: false, conflict: true }
      }
      throw new Error(`CalDAV PUT failed: HTTP ${res.status}`)
    }

    const newEtag = res.headers.get('ETag') || undefined
    return { success: true, etag: newEtag, href: eventUrl, body: icsContent }
  }

  /** PUT a resource as it is written - no generating, no merging; `etag`
   *  makes it conditional. */
  async putIcs(href: string, ics: string, etag?: string): Promise<{ success: boolean; etag?: string; conflict?: boolean }> {
    const res = await this.request(href, 'PUT', ics, {
      'Content-Type': 'text/calendar; charset=utf-8',
      ...(etag ? { 'If-Match': etag } : {})
    })
    if (res.status === 412) {
      const landed = await this.alreadyHolds(href, ics)
      return landed ? { success: true, etag: landed.etag } : { success: false, conflict: true }
    }
    if (!res.ok) throw new Error(`CalDAV PUT failed: HTTP ${res.status}`)
    return { success: true, etag: res.headers.get('ETag') || undefined }
  }

  /**
   * The server's copy at `href` with its ETag, when it reads the same as `ics`
   * (readsTheSame); null when it does not, or is not there.
   *
   * A PUT can reach the server while its answer never comes back: the laptop
   * sleeps or the app quits mid-sync, or the server answers after the 30 s
   * deadline. The row keeps the ETag it had, so the next sync's If-Match gets
   * 412, and the edit showed as a conflict between two identical versions.
   * The server's copy is not compared as text: the PUT carried a DTSTAMP and
   * LAST-MODIFIED of its own, and a server may write a resource back in its own
   * order (Radicale does).
   */
  async alreadyHolds(href: string, ics: string): Promise<{ ics: string; etag?: string } | null> {
    const theirs = await this.getIcs(href)
    return theirs && readsTheSame(theirs.ics, ics) ? theirs : null
  }

  /**
   * Take a series' changed dates past its end out of the resource at `href`
   * (withoutChangesPastEnd), in the version read just before, and only that
   * one (If-Match). 'cleaned' when it was written; 'nothing' when there was
   * nothing to take out, or no resource; 'changed' when it changed between
   * the read and the write, to try again; 'refused' when the server will not
   * give or take it, it cannot be read, or the server names no ETag to write
   * against. A network failure or a server error throws, to be tried again.
   */
  async dropChangesPastEnd(href: string): Promise<'cleaned' | 'nothing' | 'changed' | 'refused'> {
    const res = await this.request(href, 'GET', undefined, { Accept: 'text/calendar' })
    if (res.status === 404 || res.status === 410) return 'nothing'
    if (!res.ok) {
      if (worthRetrying(res.status)) throw new Error(`CalDAV GET failed: HTTP ${res.status}`)
      return 'refused'
    }
    const etag = res.headers.get('ETag')
    const text = await readTextWithin(res, res.url || href, MAX_ICS_SIZE_BYTES)
    let cleaned: string | null
    try {
      cleaned = withoutChangesPastEnd(text)
    } catch {
      // It will not read any better at the next sync.
      return 'refused'
    }
    if (cleaned === null) return 'nothing'
    if (!etag) return 'refused'
    const put = await this.request(href, 'PUT', cleaned, { 'Content-Type': 'text/calendar; charset=utf-8', 'If-Match': etag })
    if (put.status === 412) return 'changed'
    if (!put.ok) {
      if (worthRetrying(put.status)) throw new Error(`CalDAV PUT failed: HTTP ${put.status}`)
      return 'refused'
    }
    return 'cleaned'
  }

  /** A resource as the server has it now, with its ETag; null when the server will not give it. */
  async getIcs(href: string): Promise<{ ics: string; etag?: string } | null> {
    const res = await this.request(href, 'GET', undefined, { Accept: 'text/calendar' })
    if (!res.ok) return null
    return { ics: await readTextWithin(res, res.url || href, MAX_ICS_SIZE_BYTES), etag: res.headers.get('ETag') || undefined }
  }

  /**
   * Delete an event from CalDAV collection via DELETE. `href` is where the
   * server keeps it; without one the UID-named address xrncal itself uses.
   * With `etag`, only that version is deleted: 'conflict' when the server has
   * another - edited on another device since it was read here.
   */
  async deleteEvent(calendarUrl: string, eventUid: string, href?: string, etag?: string): Promise<boolean | 'conflict'> {
    const res = await this.request(
      href || eventUrlFor(calendarUrl, eventUid),
      'DELETE',
      undefined,
      etag ? { 'If-Match': etag } : {}
    )
    if (res.status === 412) return 'conflict'
    return res.ok || res.status === 404
  }

  /**
   * Set a calendar's colour on the server: Apple's calendar-color, which the
   * other CalDAV clients read, written as Apple writes it (`#RRGGBBFF`).
   * 'refused' when the server will not keep it - the request refused (403, 405,
   * 501) or the property (a 4xx propstat) - so the colour can stay on this
   * computer instead. Anything else that goes wrong throws, to be tried again.
   */
  async setCalendarColor(calendarUrl: string, color: string): Promise<'saved' | 'refused'> {
    const hex = normalizeCalendarColor(color)
    if (!hex) return 'refused'
    const res = await this.request(
      calendarUrl,
      'PROPPATCH',
      `<?xml version="1.0" encoding="utf-8" ?>
<D:propertyupdate xmlns:D="DAV:" xmlns:I="http://apple.com/ns/ical/">
  <D:set>
    <D:prop>
      <I:calendar-color>${hex.toUpperCase()}FF</I:calendar-color>
    </D:prop>
  </D:set>
</D:propertyupdate>`,
      { 'Content-Type': 'application/xml; charset=utf-8' }
    )
    if ([403, 405, 501].includes(res.status)) return 'refused'
    if (res.status === 207) {
      const xml = await readTextWithin(res, res.url || calendarUrl, MAX_DISCOVERY_BYTES)
      const status = propstatStatus(xml, 'calendar-color')
      if (status === undefined || (status >= 400 && status < 500)) return 'refused'
      if (status >= 200 && status < 300) return 'saved'
      throw new Error(`CalDAV PROPPATCH of calendar-color failed with ${status}`)
    }
    if (res.ok) return 'saved'
    throw new Error(`CalDAV PROPPATCH failed with HTTP ${res.status}: ${await failureText(res)}`)
  }

  /** The dismissed reminders alone: nothing is listed, so it costs the server next to nothing. */
  async readDismissals(timeoutMs: number): Promise<string | undefined> {
    const res = await this.request(
      this.creds.url,
      'PROPFIND',
      `<?xml version="1.0" encoding="utf-8" ?>
<D:propfind xmlns:D="DAV:" xmlns:X="${XRNCAL_NS}">
  <D:prop>
    <X:dismissed-reminders/>
  </D:prop>
</D:propfind>`,
      { Depth: '0', 'Content-Type': 'application/xml; charset=utf-8' },
      timeoutMs
    )
    const xml = res.status === 207 ? await readTextWithin(res, res.url || this.creds.url, MAX_DISCOVERY_BYTES) : ''
    if (!isCompleteMultistatus(xml)) throw new Error(`CalDAV PROPFIND got HTTP ${res.status} without a whole multistatus answer`)
    return homeProperty(xml, this.creds.url, 'dismissed-reminders')
  }

  saveTemplates(text: string): Promise<'saved' | 'refused'> {
    return this.saveHomeProperty('event-templates', text)
  }

  saveDismissals(text: string): Promise<'saved' | 'refused'> {
    return this.saveHomeProperty('dismissed-reminders', text)
  }

  /**
   * Keep a shared text as a property of the calendar home. 'refused' when the
   * server will not, as for a colour.
   */
  private async saveHomeProperty(name: 'event-templates' | 'dismissed-reminders', text: string): Promise<'saved' | 'refused'> {
    const res = await this.request(
      this.creds.url,
      'PROPPATCH',
      `<?xml version="1.0" encoding="utf-8" ?>
<D:propertyupdate xmlns:D="DAV:" xmlns:X="${XRNCAL_NS}">
  <D:set>
    <D:prop>
      <X:${name}>${escapeXml(text)}</X:${name}>
    </D:prop>
  </D:set>
</D:propertyupdate>`,
      { 'Content-Type': 'application/xml; charset=utf-8' }
    )
    if (res.status === 207) {
      const status = propstatStatus(await readTextWithin(res, res.url || this.creds.url, MAX_DISCOVERY_BYTES), name)
      if (status !== undefined && status < 300) return 'saved'
      if (status === undefined || status < 500) return 'refused'
      throw new Error(`CalDAV PROPPATCH of ${name} failed with ${status}`)
    }
    if (res.ok) return 'saved'
    if (res.status >= 400 && res.status < 500 && res.status !== 401 && res.status !== 429) return 'refused'
    if (res.status === 501 || res.status === 507) return 'refused'
    throw new Error(`CalDAV PROPPATCH failed with HTTP ${res.status}: ${await failureText(res)}`)
  }

  /** The calendar's ctag as the server has it now (a Depth-0 PROPFIND), if it keeps one. */
  async readCtag(calendarUrl: string): Promise<string | undefined> {
    const res = await this.propfind(calendarUrl, '0', '<D:resourcetype/>\n    <CS:getctag/>')
    if (!res) return undefined
    const xml = await readTextWithin(res, res.url || calendarUrl, MAX_DISCOVERY_BYTES)
    return parseCalDavMultistatus(xml, res.url || calendarUrl)[0]?.ctag
  }
}

/** The namespace of xrncal's own properties. xrncal-android asks for the same one. */
const XRNCAL_NS = 'https://github.com/Xernnn/xrncal'

/**
 * Where xrncal puts an event it creates. Other clients name their resources as
 * they like - not necessarily after the UID - so an event that came from the
 * server is addressed by the href the server listed it under instead.
 *
 * The name is the UID where a server will take that as a name. An event made
 * by another program keeps its UID when it is moved to another calendar, and
 * that can be anything: "urn:uuid:..." has colons, which Radicale refuses in a
 * path (400 on every sync, so the event never moved), and a "/" would name a
 * resource in another collection. Such a UID gets a name made from its hash:
 * the same one every time, so a retry writes the same resource again.
 */
function eventUrlFor(calendarUrl: string, uid: string): string {
  return `${calendarUrl.replace(/\/+$/, '')}/${resourceNameFor(uid)}.ics`
}

/** Refused in a path by Radicale, or meaning something else to a server once the path is decoded. */
const UNSAFE_IN_RESOURCE_NAME = /[:'"*?,/\\<>|#%]/
const RESOURCE_NAME_MAX_BYTES = 180

/** A control character (C0, DEL or C1) anywhere in the text. */
function hasControlCharacter(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) return true
  }
  return false
}

function resourceNameFor(uid: string): string {
  const usable =
    uid.length > 0 &&
    !UNSAFE_IN_RESOURCE_NAME.test(uid) &&
    !hasControlCharacter(uid) &&
    !uid.startsWith('.') &&
    !/[ .]$/.test(uid) &&
    Buffer.byteLength(uid, 'utf8') <= RESOURCE_NAME_MAX_BYTES
  return usable ? encodeURIComponent(uid) : createHash('sha256').update(uid, 'utf8').digest('hex').slice(0, 40)
}

/** A status that may be gone by the next sync: the server busy or failing, or the sign-in refused. */
function worthRetrying(status: number): boolean {
  return status === 401 || status === 408 || status === 429 || status >= 500
}

/** The `response` elements of a REPORT multistatus, with absolute hrefs so they can be stored and PUT or DELETEd as-is. */
/** Whether a REPORT body is a WebDAV multistatus at all (an empty one included). */
function isMultistatus(xml: string): boolean {
  return /<(?:[a-zA-Z0-9_-]+:)?multistatus[\s/>]/.test(xml)
}

/** A multistatus that ends as one: closed at the end of the body, or empty (`<multistatus/>`). */
function isCompleteMultistatus(xml: string): boolean {
  return isMultistatus(xml) && /(?:<\/(?:[a-zA-Z0-9_-]+:)?multistatus\s*>|<(?:[a-zA-Z0-9_-]+:)?multistatus[^>]*\/>)\s*$/.test(xml)
}

function parseCalendarItems(xml: string, baseUrl: string): CalDavItem[] {
  const items: CalDavItem[] = []
  for (const resp of multistatusResponses(xml)) {
    const href = extractXmlText(resp, 'href')
    if (!href) continue
    items.push({
      href: resolveDavHref(href, baseUrl),
      ics: extractXmlText(resp, 'calendar-data') || undefined,
      etag: extractXmlText(resp, 'getetag') || undefined
    })
  }
  return items
}

/**
 * The status a multistatus gives `prop` in its propstat, e.g. 200 or 403.
 * Each propstat is found from where the last one ended, as in
 * multistatusResponses: a lazy pattern over the whole text would go back to
 * the end for every opening tag that has no closing one.
 */
function propstatStatus(xml: string, prop: string): number | undefined {
  const open = /<(?:[a-zA-Z0-9_-]+:)?propstat[\s>]/gi
  const close = /<\/(?:[a-zA-Z0-9_-]+:)?propstat>/gi
  const named = new RegExp(`<(?:[a-zA-Z0-9_-]+:)?${prop}[\\s/>]`, 'i')
  for (let from = 0; ; ) {
    open.lastIndex = from
    const start = open.exec(xml)
    if (!start) return undefined
    close.lastIndex = open.lastIndex
    if (!close.exec(xml)) return undefined
    const block = xml.slice(start.index, close.lastIndex)
    from = close.lastIndex
    if (!named.test(block)) continue
    const status = /<(?:[a-zA-Z0-9_-]+:)?status>\s*HTTP\/[\d.]+\s+(\d{3})/i.exec(block)
    if (status) return Number(status[1])
  }
}

function escapeXml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}
