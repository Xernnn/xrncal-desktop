import { contextBridge, ipcRenderer } from 'electron'
import { IPC_CHANNELS, type ActiveReminder, type AppLocale, type XrncalAPI } from '@shared/ipc-contract'
import type { Calendar, CreateEventInput, UpdateEventInput, EventException } from '@shared/event-model'
import type { AppSettings } from '@shared/settings-contract'

const xrncalApi: XrncalAPI = {
  app: {
    getVersion: () => ipcRenderer.invoke(IPC_CHANNELS.APP.GET_VERSION),
    getLocale: () => ipcRenderer.invoke(IPC_CHANNELS.APP.GET_LOCALE),
    setLocale: (locale: AppLocale) => ipcRenderer.invoke(IPC_CHANNELS.APP.SET_LOCALE, locale),
    getPlatform: () => ipcRenderer.invoke(IPC_CHANNELS.APP.GET_PLATFORM),
    pickBackgroundImage: () => ipcRenderer.invoke(IPC_CHANNELS.APP.PICK_BACKGROUND_IMAGE),
    backupDatabase: () => ipcRenderer.invoke(IPC_CHANNELS.APP.BACKUP_DATABASE),
    restoreDatabase: () => ipcRenderer.invoke(IPC_CHANNELS.APP.RESTORE_DATABASE),
    showLogFile: () => ipcRenderer.invoke(IPC_CHANNELS.APP.SHOW_LOG_FILE),
    quit: () => ipcRenderer.invoke(IPC_CHANNELS.APP.QUIT)
  },
  settings: {
    getAll: () => ipcRenderer.invoke(IPC_CHANNELS.SETTINGS.GET_ALL),
    get: (key) => ipcRenderer.invoke(IPC_CHANNELS.SETTINGS.GET, key),
    set: (key, value) => ipcRenderer.invoke(IPC_CHANNELS.SETTINGS.SET, key, value),
    onChanged: (callback) => {
      const listener = (_event: unknown, key: 'eventTemplates', value: AppSettings['eventTemplates']): void => callback(key, value)
      ipcRenderer.on(IPC_CHANNELS.SETTINGS.CHANGED, listener)
      return () => ipcRenderer.removeListener(IPC_CHANNELS.SETTINGS.CHANGED, listener)
    }
  },
  templates: {
    save: (template) => ipcRenderer.invoke(IPC_CHANNELS.TEMPLATES.SAVE, template),
    remove: (title) => ipcRenderer.invoke(IPC_CHANNELS.TEMPLATES.REMOVE, title)
  },
  auth: {
    connectGoogle: () => ipcRenderer.invoke(IPC_CHANNELS.AUTH.CONNECT_GOOGLE),
    disconnectGoogle: (accountId) => ipcRenderer.invoke(IPC_CHANNELS.AUTH.DISCONNECT_GOOGLE, accountId),
    connectMicrosoft: () => ipcRenderer.invoke(IPC_CHANNELS.AUTH.CONNECT_MICROSOFT),
    disconnectMicrosoft: (accountId) => ipcRenderer.invoke(IPC_CHANNELS.AUTH.DISCONNECT_MICROSOFT, accountId),
    connectCalDav: (input) => ipcRenderer.invoke(IPC_CHANNELS.AUTH.CONNECT_CALDAV, input),
    disconnectCalDav: (accountId) => ipcRenderer.invoke(IPC_CHANNELS.AUTH.DISCONNECT_CALDAV, accountId),
    listAccounts: () => ipcRenderer.invoke(IPC_CHANNELS.AUTH.LIST_ACCOUNTS),
    detachAccount: (accountId: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.AUTH.DETACH_ACCOUNT, accountId),
    providerStatus: () => ipcRenderer.invoke(IPC_CHANNELS.AUTH.PROVIDER_STATUS),
    oauthClient: (provider) => ipcRenderer.invoke(IPC_CHANNELS.AUTH.GET_OAUTH_CLIENT, provider),
    saveOAuthClient: (provider, client) => ipcRenderer.invoke(IPC_CHANNELS.AUTH.SAVE_OAUTH_CLIENT, provider, client),
    clearOAuthClient: (provider) => ipcRenderer.invoke(IPC_CHANNELS.AUTH.CLEAR_OAUTH_CLIENT, provider)
  },
  sync: {
    triggerNow: () => ipcRenderer.invoke(IPC_CHANNELS.SYNC.TRIGGER_NOW),
    getStatus: () => ipcRenderer.invoke(IPC_CHANNELS.SYNC.GET_STATUS),
    onChanged: (callback: () => void) => {
      // The renderer never sees the raw IpcRendererEvent - passing the sender
      // across the bridge would hand it a live handle into main.
      const listener = (): void => callback()
      ipcRenderer.on(IPC_CHANNELS.SYNC.CHANGED, listener)
      return () => ipcRenderer.removeListener(IPC_CHANNELS.SYNC.CHANGED, listener)
    }
  },
  reminders: {
    listActive: () => ipcRenderer.invoke(IPC_CHANNELS.REMINDERS.LIST_ACTIVE),
    dismiss: (key: string) => ipcRenderer.invoke(IPC_CHANNELS.REMINDERS.DISMISS, key),
    snooze: (key: string, minutes: number) =>
      ipcRenderer.invoke(IPC_CHANNELS.REMINDERS.SNOOZE, key, minutes),
    onChanged: (callback: (active: ActiveReminder[]) => void) => {
      const listener = (_event: unknown, active: ActiveReminder[]): void => callback(active)
      ipcRenderer.on(IPC_CHANNELS.REMINDERS.CHANGED, listener)
      return () => ipcRenderer.removeListener(IPC_CHANNELS.REMINDERS.CHANGED, listener)
    }
  },
  calendars: {
    list: () => ipcRenderer.invoke(IPC_CHANNELS.CALENDAR.LIST),
    create: (data: { name: string; color: string }) =>
      ipcRenderer.invoke(IPC_CHANNELS.CALENDAR.CREATE, data),
    update: (id: string, data: Partial<Pick<Calendar, 'name' | 'color' | 'isVisible'>>) =>
      ipcRenderer.invoke(IPC_CHANNELS.CALENDAR.UPDATE, id, data),
    delete: (id: string, options?: { moveEventsTo?: string }) =>
      ipcRenderer.invoke(IPC_CHANNELS.CALENDAR.DELETE, id, options),
    eventCount: (id: string) => ipcRenderer.invoke(IPC_CHANNELS.CALENDAR.EVENT_COUNT, id)
  },
  events: {
    queryRange: (calendarIds: string[], startUtc: string, endUtc: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.EVENT.QUERY_RANGE, calendarIds, startUtc, endUtc),
    getById: (id: string) => ipcRenderer.invoke(IPC_CHANNELS.EVENT.GET_BY_ID, id),
    create: (input: CreateEventInput) => ipcRenderer.invoke(IPC_CHANNELS.EVENT.CREATE, input),
    update: (id: string, input: UpdateEventInput) =>
      ipcRenderer.invoke(IPC_CHANNELS.EVENT.UPDATE, id, input),
    delete: (id: string) => ipcRenderer.invoke(IPC_CHANNELS.EVENT.DELETE, id),
    move: (input) => ipcRenderer.invoke(IPC_CHANNELS.EVENT.MOVE, input),
    copy: (input) => ipcRenderer.invoke(IPC_CHANNELS.EVENT.COPY, input),
    updateScope: (input) => ipcRenderer.invoke(IPC_CHANNELS.EVENT.UPDATE_SCOPE, input),
    deleteScope: (input) => ipcRenderer.invoke(IPC_CHANNELS.EVENT.DELETE_SCOPE, input),
    upsertException: (exception: Omit<EventException, 'id' | 'createdAt' | 'updatedAt'>) =>
      ipcRenderer.invoke(IPC_CHANNELS.EVENT.UPSERT_EXCEPTION, exception),
    materializeLunar: (input) => ipcRenderer.invoke(IPC_CHANNELS.EVENT.MATERIALIZE_LUNAR, input),
    detachLunar: (input) => ipcRenderer.invoke(IPC_CHANNELS.EVENT.DETACH_LUNAR, input),
    search: (query: string, limit?: number) =>
      ipcRenderer.invoke(IPC_CHANNELS.EVENT.SEARCH, query, limit),
    suggestTitles: (options) => ipcRenderer.invoke(IPC_CHANNELS.EVENT.SUGGEST_TITLES, options),
    suggestLocations: (options) => ipcRenderer.invoke(IPC_CHANNELS.EVENT.SUGGEST_LOCATIONS, options),
    shareIcs: (eventId: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.EVENT.SHARE_ICS, eventId),
    listConflicts: () => ipcRenderer.invoke(IPC_CHANNELS.EVENT.LIST_CONFLICTS),
    resolveConflict: (eventId: string, resolution: 'keepMine' | 'keepTheirs') =>
      ipcRenderer.invoke(IPC_CHANNELS.EVENT.RESOLVE_CONFLICT, eventId, resolution),
    respond: (eventId, response) => ipcRenderer.invoke(IPC_CHANNELS.EVENT.RESPOND, eventId, response),
    undoSave: (saved) => ipcRenderer.invoke(IPC_CHANNELS.EVENT.UNDO_SAVE, saved),
    restore: (snapshot, occurrenceStartUtc) =>
      ipcRenderer.invoke(IPC_CHANNELS.EVENT.RESTORE, snapshot, occurrenceStartUtc)
  },
  print: {
    savePdf: (suggestedName: string) => ipcRenderer.invoke(IPC_CHANNELS.PRINT.SAVE_PDF, suggestedName),
    print: () => ipcRenderer.invoke(IPC_CHANNELS.PRINT.PRINT),
    showSaved: () => ipcRenderer.invoke(IPC_CHANNELS.PRINT.SHOW_SAVED)
  },
  ics: {
    importIcs: (targetCalendarId: string, icsContent: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.ICS.IMPORT, targetCalendarId, icsContent),
    exportIcs: (calendarId: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.ICS.EXPORT, calendarId),
    takeOpenedFiles: () => ipcRenderer.invoke(IPC_CHANNELS.ICS.TAKE_OPENED),
    onFileOpened: (callback: () => void) => {
      const listener = (): void => callback()
      ipcRenderer.on(IPC_CHANNELS.ICS.FILE_OPENED, listener)
      return () => ipcRenderer.removeListener(IPC_CHANNELS.ICS.FILE_OPENED, listener)
    }
  },
  links: {
    take: () => ipcRenderer.invoke(IPC_CHANNELS.LINK.TAKE),
    onOpened: (callback: () => void) => {
      const listener = (): void => callback()
      ipcRenderer.on(IPC_CHANNELS.LINK.OPENED, listener)
      return () => ipcRenderer.removeListener(IPC_CHANNELS.LINK.OPENED, listener)
    }
  },
  mini: {
    openMain: () => ipcRenderer.invoke(IPC_CHANNELS.MINI.OPEN_MAIN),
    openEvent: (eventId: string, startUtc: string) => ipcRenderer.invoke(IPC_CHANNELS.MINI.OPEN_EVENT, eventId, startUtc),
    toggle: () => ipcRenderer.invoke(IPC_CHANNELS.MINI.TOGGLE),
    getUpcoming: (limit?: number) => ipcRenderer.invoke(IPC_CHANNELS.MINI.GET_UPCOMING, limit),
    setAlwaysOnTop: (flag: boolean) => ipcRenderer.invoke(IPC_CHANNELS.MINI.SET_ALWAYS_ON_TOP, flag)
  },
  holidays: {
    subscribe: (type: 'vietnam' | 'international') =>
      ipcRenderer.invoke(IPC_CHANNELS.HOLIDAYS.SUBSCRIBE, type),
    unsubscribe: (type: 'vietnam' | 'international') =>
      ipcRenderer.invoke(IPC_CHANNELS.HOLIDAYS.UNSUBSCRIBE, type)
  },
  subscriptions: {
    add: (url: string, name?: string) => ipcRenderer.invoke(IPC_CHANNELS.SUBSCRIPTIONS.ADD, url, name),
    refresh: (calendarId: string) => ipcRenderer.invoke(IPC_CHANNELS.SUBSCRIPTIONS.REFRESH, calendarId)
  }
}

// Expose safe API to renderer via context bridge
if (process.contextIsolated) {
  try {
    contextBridge.exposeInMainWorld('xrncal', xrncalApi)
  } catch {
    // Without the bridge the renderer has no window.xrncal and falls back to defaults.
  }
} else {
  // @ts-expect-error - fallback for non-context-isolated test renderers
  window.xrncal = xrncalApi
}
