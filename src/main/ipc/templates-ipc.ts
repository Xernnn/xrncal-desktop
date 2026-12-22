import { ipcMain } from 'electron'
import { parseTemplate } from '@shared/event-templates'
import { IPC_CHANNELS } from '@shared/ipc-contract'
import { getDatabase } from '../db/database'
import { SharedTemplates } from '../shared-templates'
import { getSyncWorker } from './auth-sync-ipc'

/** Save or delete an event template, and let the phone know. */
export function registerTemplatesIpcHandlers(): void {
  const templates = new SharedTemplates(getDatabase())

  ipcMain.removeHandler(IPC_CHANNELS.TEMPLATES.SAVE)
  ipcMain.removeHandler(IPC_CHANNELS.TEMPLATES.REMOVE)

  ipcMain.handle(IPC_CHANNELS.TEMPLATES.SAVE, (_event, input: unknown) => {
    const template = parseTemplate(input)
    if (!template) throw new Error('A template needs a title')
    templates.save(template)
    getSyncWorker()?.syncChange().catch(() => {})
  })

  ipcMain.handle(IPC_CHANNELS.TEMPLATES.REMOVE, (_event, title: unknown) => {
    if (typeof title !== 'string') throw new Error('Which template?')
    templates.remove(title)
    getSyncWorker()?.syncChange().catch(() => {})
  })
}
