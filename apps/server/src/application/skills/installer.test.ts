import { afterEach, describe, expect, it } from 'vitest'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zipSync, strToU8 } from 'fflate'
import { createTestDatabase, type TestDatabase } from '../../../tests/helpers/app'
import { FakeClock } from '../../platform/services/clock'
import { createSkillInstaller } from './installer'

const cleanups: Array<() => void> = []
let fixture: TestDatabase | null = null

afterEach(() => {
  fixture?.db.close()
  fixture = null
  for (const cleanup of cleanups.splice(0)) cleanup()
})

function manifest(description = '桌宠技能') {
  return {
    schemaVersion: 'skill-manifest/1',
    id: 'layer-helper',
    version: '1.0.0',
    title: '图层助手',
    description,
    instructions: 'instructions.md',
    references: ['references/guide.md'],
    resources: [],
    allowedTools: ['custom.project-summary'],
    invocation: { model: true, user: false },
    limits: { maxReferenceBytes: 4096, maxTotalBytes: 8192 }
  }
}

function sourceDirectory(value = manifest()) {
  const root = mkdtempSync(join(tmpdir(), 'skill-source-'))
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'references'))
  writeFileSync(join(root, 'manifest.json'), JSON.stringify(value))
  writeFileSync(join(root, 'instructions.md'), '# Instructions\n')
  writeFileSync(join(root, 'references', 'guide.md'), '# Guide\n')
  return root
}

function setup() {
  fixture = createTestDatabase()
  const installer = createSkillInstaller({
    db: fixture.db,
    dataDir: fixture.dataDir,
    clock: new FakeClock(1_700_000_000_000)
  })
  return { ...fixture, installer }
}

describe('skill installer', () => {
  it('previews and installs a custom skill disabled by default', async () => {
    const { installer, db, dataDir } = setup()
    const source = sourceDirectory()
    const preview = await installer.previewDirectory(source)
    expect(preview).toMatchObject({
      id: 'layer-helper',
      version: '1.0.0',
      source: 'custom',
      includedInPet: true
    })
    expect(preview.files.map((file) => file.path)).toEqual([
      'instructions.md',
      'references/guide.md'
    ])

    const installed = await installer.install(preview)
    expect(installed).toMatchObject({
      id: 'layer-helper',
      version: '1.0.0',
      source: 'custom',
      includedInPet: true,
      modelInvocable: true,
      userInvocable: false,
      enabled: false
    })
    expect(
      readFileSync(join(dataDir, 'skills', 'layer-helper', '1.0.0', 'references', 'guide.md'), 'utf8')
    ).toBe('# Guide\n')
    expect(
      db
        .prepare(
          "select enabled from pet_extension_settings where extension_kind = 'skill' and extension_id = 'layer-helper'"
        )
        .get()
    ).toEqual({ enabled: 0 })
  })

  it('reuses identical versions and rejects conflicting content', async () => {
    const { installer } = setup()
    const first = await installer.previewDirectory(sourceDirectory())
    await installer.install(first)
    await installer.install(await installer.previewDirectory(sourceDirectory()))
    await expect(
      installer.install(await installer.previewDirectory(sourceDirectory(manifest('changed'))))
    ).rejects.toMatchObject({ code: 'SKILL_HASH_CHANGED' })
  })

  it('tombstones a version without deleting historical rows or files', async () => {
    const { installer, db, dataDir } = setup()
    const installed = await installer.install(await installer.previewDirectory(sourceDirectory()))
    await installer.delete(installed.id, installed.version)
    expect(
      db
        .prepare("select lifecycle from agent_skills where id = 'layer-helper' and version = '1.0.0'")
        .get()
    ).toEqual({ lifecycle: 'deleted' })
    expect(
      readFileSync(join(dataDir, 'skills', 'layer-helper', '1.0.0', 'instructions.md'), 'utf8')
    ).toContain('Instructions')
  })

  it('rejects a symlinked skill file', async () => {
    const { installer } = setup()
    const source = sourceDirectory()
    rmSync(join(source, 'references', 'guide.md'))
    symlinkSync('/etc/hosts', join(source, 'references', 'guide.md'))
    await expect(installer.previewDirectory(source)).rejects.toMatchObject({ code: 'SKILL_INVALID' })
  })

  it('previews a zip package through the bounded archive reader', async () => {
    const { installer } = setup()
    const archive = zipSync({
      'manifest.json': strToU8(JSON.stringify(manifest())),
      'instructions.md': strToU8('# Instructions\n'),
      'references/guide.md': strToU8('# Guide\n')
    })
    const preview = await installer.previewZip(archive)
    expect(preview.id).toBe('layer-helper')
    expect(preview.contentHash).toMatch(/^[0-9a-f]{64}$/)
  })
})
