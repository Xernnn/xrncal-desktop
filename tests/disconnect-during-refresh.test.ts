import { afterEach, describe, expect, it, vi } from 'vitest'
import { safeStorage } from 'electron'
import { createSqliteDriver } from '../src/main/db/sqlite-driver'
import { runMigrations } from '../src/main/db/database'
import { GoogleOAuthManager } from '../src/main/oauth/google-oauth'
import { MicrosoftOAuthManager } from '../src/main/oauth/microsoft-oauth'
import { SecureStore } from '../src/main/secure-store'

afterEach(() => vi.restoreAllMocks())

describe.each([
  ['Google', GoogleOAuthManager],
  ['Microsoft', MicrosoftOAuthManager]
])('a %s account disconnected while its sign-in is renewed', (_name, Manager) => {
  it('is not kept after all', async () => {
    vi.spyOn(safeStorage, 'isEncryptionAvailable').mockReturnValue(true)
    vi.spyOn(safeStorage, 'encryptString').mockImplementation(((text: string) => Buffer.from(text)) as never)
    vi.spyOn(safeStorage, 'decryptString').mockImplementation(((data: Buffer) => data.toString()) as never)
    const db = createSqliteDriver(':memory:')
    runMigrations(db)
    const store = new SecureStore(db)
    const manager = new Manager(db)
    const answer = { access_token: 'new', expires_in: 3600, refresh_token: 'next' }

    store.storeToken('acc', { accessToken: 'old', refreshToken: 'secret', expiresAt: 0 })
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      manager.disconnectAccount('acc')
      return Response.json(answer)
    })
    await expect(manager.getValidAccessToken('acc', 'client')).rejects.toThrow('No credentials')
    expect(store.getToken('acc')).toBeNull()

    // One that stays is renewed and kept.
    store.storeToken('acc', { accessToken: 'old', refreshToken: 'secret', expiresAt: 0 })
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json(answer))
    expect(await manager.getValidAccessToken('acc', 'client')).toBe('new')
    expect(store.getToken('acc')).toMatchObject({ accessToken: 'new' })
    db.close()
  })
})
