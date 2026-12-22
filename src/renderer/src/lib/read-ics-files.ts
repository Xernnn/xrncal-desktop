import type { OpenedIcsFile } from '@shared/ipc-contract'

/** Read picked or dropped files that look like calendars. */
export async function readIcsFiles(list: FileList | File[]): Promise<OpenedIcsFile[]> {
  const files = Array.from(list).filter((f) => /\.(ics|ical|ifb|icalendar)$/i.test(f.name) || f.type === 'text/calendar')
  return Promise.all(files.map(async (f) => ({ name: f.name, content: await f.text() })))
}
