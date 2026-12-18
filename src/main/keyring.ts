import { execFile } from 'node:child_process'
import { safeStorage } from 'electron'

/**
 * Opening the system keyring without stopping the app.
 *
 * On Linux the keyring can still be locked when xrncal starts with the
 * session (a login by fingerprint, or without a password). The first read of a
 * saved password then has the desktop ask for the keyring's, and safeStorage's
 * ordinary calls wait for that answer on the main thread: the window stands
 * still for as long as the prompt is open. Hyprland took such a window for a
 * hung app and offered to end it, a few seconds after login, and with it went
 * every reminder until somebody noticed.
 *
 * So whatever is about to read a secret waits here first. The question is
 * asked through safeStorage's asynchronous half, which shows the same prompt,
 * opens the same key and stops nothing. Once the keyring is open the ordinary
 * calls answer at once.
 */

/** What the desktop can be asked. A test hands in its own. */
export interface KeyringDesk {
  /** Whether secrets come from a keyring that can be locked: the Secret Service. */
  canBeLocked(): boolean
  /** Have the desktop open the keyring. Resolves once the prompt is answered, whatever the answer. */
  ask(): Promise<unknown>
  /** Whether the keyring is locked now; undefined when that cannot be told. */
  locked(): Promise<boolean | undefined>
}

/** gdbus prints a property as `(<true>,)`. */
export function parseLocked(stdout: string): boolean | undefined {
  const value = /<\s*(true|false)\s*>/.exec(stdout)?.[1]
  return value === undefined ? undefined : value === 'true'
}

const desktop: KeyringDesk = {
  canBeLocked: () =>
    process.platform === 'linux' && safeStorage?.getSelectedStorageBackend?.() === 'gnome_libsecret',
  ask: async () => safeStorage.isAsyncEncryptionAvailable(),
  locked: () =>
    new Promise((resolve) => {
      execFile(
        'gdbus',
        [
          'call',
          '--session',
          '--dest',
          'org.freedesktop.secrets',
          '--object-path',
          '/org/freedesktop/secrets/aliases/default',
          '--method',
          'org.freedesktop.DBus.Properties.Get',
          'org.freedesktop.Secret.Collection',
          'Locked'
        ],
        { timeout: 2000 },
        (err, stdout) => resolve(err ? undefined : parseLocked(String(stdout)))
      )
    })
}

/** How often a keyring whose prompt was refused is looked at, for something else opening it. */
export const LOOK_AGAIN_MS = 15 * 1000
/** How long after asking a second time the answer is looked up. */
export const RECHECK_MS = 2 * 1000

export class Keyring {
  /** `unasked` until something needs a secret; `refused` while the prompt was turned down. */
  private state: 'unasked' | 'waiting' | 'open' | 'refused' = 'unasked'
  private answered: Promise<void> | null = null
  private timer: ReturnType<typeof setTimeout> | null = null
  private readonly listeners = new Set<() => void>()

  constructor(private desk: KeyringDesk = desktop) {}

  /** Whether reading a secret now would neither wait for a prompt nor raise one. */
  readable(): boolean {
    return this.state !== 'waiting' && this.state !== 'refused'
  }

  /** Called when a keyring that was refused at first has been opened after all. */
  onOpened(listener: () => void): void {
    this.listeners.add(listener)
  }

  /**
   * Wait until the keyring has been opened or refused. The first call asks;
   * the rest share its answer, so one prompt shows, not one per account.
   */
  ready(): Promise<void> {
    this.answered ??= this.askOnce()
    return this.answered
  }

  /**
   * The same for something the person just asked for (Sync now, signing in).
   * After a refusal they get the prompt again. safeStorage's asynchronous half
   * asks only once in an app's life, so this time the ordinary call does: the
   * window waits, for somebody who is there and looking at the prompt.
   */
  async readyForPerson(): Promise<void> {
    await this.ready()
    if (this.state !== 'refused') return
    this.state = 'open'
    this.lookAgainIn(RECHECK_MS)
  }

  private async askOnce(): Promise<void> {
    if (!this.desk.canBeLocked()) {
      this.state = 'open'
      return
    }
    this.state = 'waiting'
    // Its answer is not used: after a refusal it is `true` as well, for a
    // built-in key that opens none of the saved passwords. The lock is asked.
    await this.desk.ask().catch(() => undefined)
    await this.settle()
  }

  /** Follow the lock. Where it cannot be told, reading goes ahead as it always did. */
  private async settle(): Promise<void> {
    const wasRefused = this.state === 'refused'
    if ((await this.desk.locked().catch(() => undefined)) === true) {
      this.state = 'refused'
      this.lookAgainIn(LOOK_AGAIN_MS)
      return
    }
    this.state = 'open'
    if (wasRefused) for (const listener of this.listeners) listener()
  }

  private lookAgainIn(ms: number): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.timer = null
      void this.settle()
    }, ms)
    this.timer.unref?.()
  }
}

export const keyring = new Keyring()
