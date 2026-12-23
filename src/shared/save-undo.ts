import type { EventSnapshot, RecurringSaveResult } from './event-model'
import type { XrncalAPI } from './ipc-contract'

/**
 * Make a save of the event `id` and return how to take it back, or undefined
 * when it changed nothing (Ctrl+Z then goes to what was done before it).
 */
export async function savedWithUndo(
  events: Pick<XrncalAPI['events'], 'getById' | 'undoSave'>,
  id: string,
  save: () => Promise<RecurringSaveResult>
): Promise<(() => Promise<unknown>) | undefined> {
  const before = await events.getById(id)
  const { createdId } = await save()
  const after = await events.getById(id)
  if (!before || !after) return undefined
  if (!createdId && savedContent(before) === savedContent(after)) return undefined
  return () => events.undoSave({ before, after, createdId })
}

/** A snapshot without what every write changes. */
function savedContent({ event, exceptions }: EventSnapshot): string {
  const written = { id: '', etag: '', dirty: false, createdAt: '', updatedAt: '' }
  return JSON.stringify([{ ...event, ...written }, exceptions.map((ex) => ({ ...ex, ...written }))])
}
