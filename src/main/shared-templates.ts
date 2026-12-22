import { BrowserWindow } from 'electron'
import type { EventTemplate } from '@shared/event-templates'
import { IPC_CHANNELS } from '@shared/ipc-contract'
import {
  dropTemplate,
  keepTemplate,
  mergeKept,
  parseKept,
  readShared,
  serializeKept,
  writeShared,
  type KeptTemplate
} from '@shared/template-sync'
import { SettingsRepo } from './db/repos/settings-repo'
import type { ISqliteDatabase } from './db/sqlite-driver'

/**
 * The event templates, in the `eventTemplates` setting. Changed only here: the
 * editor and a sync can both change the list, and a window that stored its own
 * copy whole would delete what the phone had just sent.
 */
export class SharedTemplates {
  private settings: SettingsRepo

  constructor(db: ISqliteDatabase) {
    this.settings = new SettingsRepo(db)
  }

  private list(): KeptTemplate[] {
    return parseKept(this.settings.getSetting('eventTemplates'))
  }

  private store(list: KeptTemplate[]): void {
    const value = serializeKept(list)
    if (value === this.settings.getSetting('eventTemplates')) return
    this.settings.setSetting('eventTemplates', value)
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send(IPC_CHANNELS.SETTINGS.CHANGED, 'eventTemplates', value)
    }
  }

  save(template: EventTemplate, now = Date.now()): void {
    this.store(keepTemplate(this.list(), template, now))
  }

  remove(title: string, now = Date.now()): void {
    this.store(dropTemplate(this.list(), title, now))
  }

  /** Take in what the server holds (`text`); what it should hold instead, or null when it already does. */
  merge(text: string | undefined, origin: string): string | null {
    const there = readShared(text, origin)
    if (!there) return null
    const merged = mergeKept(this.list(), there, origin)
    this.store(merged)
    const wanted = writeShared(merged, origin)
    return wanted === writeShared(there, origin) ? null : wanted
  }
}
