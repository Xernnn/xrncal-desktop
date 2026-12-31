import { readdirSync, readFileSync } from 'node:fs'
import { builtinModules } from 'node:module'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const root = join(__dirname, '..')

/** The packages the sources under `folder` import when they run (types are gone by then). */
function packagesIn(folder: string): Set<string> {
  const found = new Set<string>()
  for (const file of readdirSync(join(root, folder), { recursive: true, encoding: 'utf8' })) {
    if (!/\.tsx?$/.test(file)) continue
    const text = readFileSync(join(root, folder, file), 'utf8')
    for (const m of text.matchAll(/^\s*(?:import|export)\s+(type\s)?(?:[^'"]*?\sfrom\s+)?['"]([^'"]+)['"]|\b(?:import|require)\(['"]([^'"]+)['"]\)/gm)) {
      const name = m[2] ?? m[3]
      if (m[1] || !/^(@[a-z0-9-]+\/)?[a-z0-9]/.test(name) || /^(node:|@(main|shared|preload)\/)/.test(name)) continue
      found.add(name.split('/', name.startsWith('@') ? 2 : 1).join('/'))
    }
  }
  return found
}

// electron-builder packs `dependencies` as they are, sources and all. The main
// process and the preload load them from there; the window's are already in its
// bundle, and listing them too packed 41 MB nothing ever read.
describe('what the packed app carries', () => {
  const { dependencies } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { dependencies: Record<string, string> }
  // better-sqlite3 is what a runtime without node:sqlite would fall back to; Electron has it.
  const provided = new Set(['electron', 'better-sqlite3', ...builtinModules])
  const loaded = new Set([...packagesIn('src/main'), ...packagesIn('src/preload'), ...packagesIn('src/shared')].filter((name) => !provided.has(name)))

  it('is every package the main process loads', () => {
    expect([...loaded].filter((name) => !(name in dependencies))).toEqual([])
  })

  it('is no package only the window uses', () => {
    expect(Object.keys(dependencies).filter((name) => !loaded.has(name))).toEqual([])
  })
})
