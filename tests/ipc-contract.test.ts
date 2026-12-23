import { describe, it, expect } from 'vitest'
import { IPC_CHANNELS, type AppLocale, type XrncalAPI } from '../src/shared/ipc-contract'
import { DEFAULT_APP_SETTINGS, type AppSettings } from '../src/shared/settings-contract'

describe('IPC Channels and Contracts', () => {
  it('should define structured and valid IPC channels', () => {
    expect(IPC_CHANNELS.APP.GET_VERSION).toBe('xrncal:app:get-version')
    expect(IPC_CHANNELS.APP.GET_LOCALE).toBe('xrncal:app:get-locale')
    expect(IPC_CHANNELS.APP.SET_LOCALE).toBe('xrncal:app:set-locale')
    expect(IPC_CHANNELS.APP.GET_PLATFORM).toBe('xrncal:app:get-platform')
  })

  it('should enforce channels prefix naming convention', () => {
    Object.values(IPC_CHANNELS.APP).forEach((channel) => {
      expect(channel.startsWith('xrncal:app:')).toBe(true)
    })
  })

  it('should support valid AppLocale values', () => {
    const validLocales: AppLocale[] = ['vi', 'en']
    expect(validLocales).toContain('vi')
    expect(validLocales).toContain('en')
  })

  it('should fulfill XrncalAPI contract mock implementation', async () => {
    let mockLocale: AppLocale = 'vi'
    const mockXrncal: XrncalAPI = {
      app: {
        getVersion: async () => '0.1.0',
        getLocale: async () => mockLocale,
        setLocale: async (loc: AppLocale) => {
          if (loc === 'vi' || loc === 'en') {
            mockLocale = loc
            return true
          }
          return false
        },
        getPlatform: async () => 'win32',
        pickBackgroundImage: async () => null,
        backupDatabase: async () => ({ success: true }),
        restoreDatabase: async () => ({ success: false, message: 'cancelled' }),
        showLogFile: async () => true,
        quit: async () => {}
      },
      settings: {
        getAll: async () => ({
          locale: 'en',
          showLunar: true,
          showWeekNumbers: true,
          showMiniCalendar: false,
          firstDayOfWeek: 1,
          timeFormat: '24h',
          theme: 'light',
          autoHideHeader: true,
          weekSpan: 'week',
          dayStartHour: 7,
          hourBlockSize: 'medium',
          secondaryTimezone: '',
          preferredTimeZones: '',
          zoneHistory: '',
          dragSnapMinutes: 15,
          timePickerStepMinutes: 15,
          defaultEventMinutes: 60,
          suggestionShowCalendarName: true,
          defaultReminderMinutes: 10,
          defaultAllDayReminderMinutes: null,
          snoozeMinutes: 10,
          checkForUpdates: true,
          autoBackup: true,
          closeToTray: true,
          launchAtLogin: false,
          eventTemplates: '',
          calendarSets: '',
          favoriteEmojis: '',
          welcomeDone: true,
          lastSeenZone: 'Australia/Sydney'
        }),
        get: async <K extends keyof AppSettings>(key: K) => DEFAULT_APP_SETTINGS[key],
        set: async () => true,
        onChanged: () => () => {}
      },
      templates: {
        save: async () => {},
        remove: async () => {}
      },
      auth: {
        connectGoogle: async () => ({ success: true }),
        disconnectGoogle: async () => true,
        connectMicrosoft: async () => ({ success: true }),
        disconnectMicrosoft: async () => true,
        connectCalDav: async () => ({ success: true }),
        disconnectCalDav: async () => true,
        listAccounts: async () => [],
        detachAccount: async () => ({ success: true, calendarCount: 0, eventCount: 0 }),
        providerStatus: async () => ({ google: true, microsoft: true }),
        oauthClient: async () => ({ source: 'none', hasSecret: false, canSave: true }),
        saveOAuthClient: async () => undefined,
        clearOAuthClient: async () => undefined
      },
      sync: {
        triggerNow: async () => ({ success: true, pulledCount: 0, pushedCount: 0, errorCount: 0 }),
        getStatus: async () => ({ isSyncing: false, pendingPushesCount: 0, connectedAccounts: [] }),
        onChanged: () => () => {}
      },
      reminders: {
        listActive: async () => [],
        dismiss: async () => {},
        snooze: async () => {},
        onChanged: () => () => {}
      },
      calendars: {
        list: async () => [],
        create: async (d) => ({
          id: 'c1',
          accountId: 'a1',
          name: d.name,
          color: d.color,
          isVisible: true,
          isReadOnly: false,
          isDefault: true,
          createdAt: '',
          updatedAt: ''
        }),
        update: async (id, d) => ({
          id,
          accountId: 'a1',
          name: d.name || '',
          color: d.color || '',
          isVisible: d.isVisible ?? true,
          isReadOnly: false,
          isDefault: true,
          createdAt: '',
          updatedAt: ''
        }),
        delete: async () => true,
        eventCount: async () => 0
      },
      events: {
        queryRange: async () => [],
        getById: async () => null,
        create: async (input) => ({
          id: 'e1',
          calendarId: input.calendarId,
          uid: 'u1',
          title: input.title,
          dtStartUtc: input.dtStartUtc,
          dtEndUtc: input.dtEndUtc,
          tzid: input.tzid || 'UTC',
          allDay: input.allDay || false,
          dirty: false,
          isDeleted: false,
          createdAt: '',
          updatedAt: ''
        }),
        update: async (id, input) => ({
          id,
          calendarId: 'c1',
          uid: 'u1',
          title: input.title || '',
          dtStartUtc: input.dtStartUtc || '',
          dtEndUtc: input.dtEndUtc || '',
          tzid: input.tzid || 'UTC',
          allDay: input.allDay || false,
          dirty: false,
          isDeleted: false,
          createdAt: '',
          updatedAt: ''
        }),
        delete: async () => true,
        move: async (input) => ({
          id: input.eventId,
          calendarId: input.targetCalendarId || 'c1',
          uid: 'u1',
          title: '',
          dtStartUtc: input.dtStartUtc,
          dtEndUtc: input.dtEndUtc,
          tzid: 'UTC',
          allDay: false,
          dirty: false,
          isDeleted: false,
          createdAt: '',
          updatedAt: ''
        }),
        copy: async (input) => ({
          id: 'e2',
          calendarId: input.targetCalendarId || 'c1',
          uid: 'u2',
          title: '',
          dtStartUtc: input.dtStartUtc,
          dtEndUtc: input.dtEndUtc,
          tzid: 'UTC',
          allDay: false,
          dirty: false,
          isDeleted: false,
          createdAt: '',
          updatedAt: ''
        }),
        updateScope: async () => ({}),
        deleteScope: async () => true,
        upsertException: async (ex) => ({
          id: 'ex1',
          masterEventId: ex.masterEventId,
          originalStartUtc: ex.originalStartUtc,
          isCancelled: ex.isCancelled,
          createdAt: '',
          updatedAt: ''
        }),
        materializeLunar: async () => ({ count: 0 }),
        detachLunar: async () => ({ count: 0 }),
        search: async () => [],
        suggestTitles: async () => [],
        suggestLocations: async () => [],
        shareIcs: async () => ({ success: true }),
        listConflicts: async () => [],
        respond: async () => ({}) as never,
        undoSave: async () => ({}) as never,
        restore: async () => ({}) as never,
        resolveConflict: async () => true
      },
      print: {
        savePdf: async () => ({ saved: true, fileName: 'xrncal 2026-11.pdf' }),
        print: async () => ({ printed: true }),
        showSaved: async () => true
      },
      ics: {
        importIcs: async () => ({ success: true, importedCount: 0, errorCount: 0 }),
        exportIcs: async () => ({ success: true, filePath: '/tmp/calendar.ics' }),
        takeOpenedFiles: async () => [],
        onFileOpened: () => () => {}
      },
      links: {
        take: async () => null,
        onOpened: () => () => {}
      },
      mini: {
        openMain: async () => {},
        openEvent: async () => {},
        toggle: async () => {},
        getUpcoming: async () => ({ occurrences: [] }),
        setAlwaysOnTop: async () => true
      },
      subscriptions: {
        add: async () => ({}) as never,
        refresh: async () => 0
      },
      holidays: {
        subscribe: async (_type) => ({ calendarId: 'cal_h1', count: 10 }),
        unsubscribe: async (_type) => true
      }
    }

    expect(await mockXrncal.app.getVersion()).toBe('0.1.0')
    expect(await mockXrncal.app.getLocale()).toBe('vi')
    expect(await mockXrncal.app.setLocale('en')).toBe(true)
    expect(await mockXrncal.app.getLocale()).toBe('en')
    expect(await mockXrncal.app.getPlatform()).toBe('win32')
    expect(await mockXrncal.calendars.list()).toEqual([])
    expect(await mockXrncal.events.queryRange([], '', '')).toEqual([])
  })
})

