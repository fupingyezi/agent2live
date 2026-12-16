import { afterEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { newId, type SkillRef } from '@agent2live/contracts'
import {
  createAgentHarness,
  createSkillRuntime,
  type AgentDefinition,
  type AgentHarness,
  type ProviderChatInput,
  type SkillStore
} from '@agent2live/agent-runtime'
import { z } from 'zod'
import { openDatabase } from '../../../platform/db/client'
import { migrate } from '../../../platform/db/migrate'
import { createAgentStore } from '../../agent/store'
import { createDiskSkillStore, type DiskSkillStore } from '../store'

const migrations = fileURLToPath(new URL('../../../../migrations', import.meta.url))

const cleanups: Array<() => void> = []

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
})

const ref: SkillRef = { id: 'layer-helper', version: '1.0.0' }

const imageBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

interface SkillFixture {
  id?: string
  version?: string
  title?: string
  instructions?: string
  referenceText?: string
  referenceBytes?: Uint8Array
  resourceBytes?: Uint8Array
  allowedTools?: string[]
  limits?: { maxReferenceBytes: number; maxTotalBytes: number }
}

function manifestOf(fixture: SkillFixture = {}) {
  return {
    schemaVersion: 'skill-manifest/1',
    id: fixture.id ?? ref.id,
    version: fixture.version ?? ref.version,
    title: fixture.title ?? '图层助手',
    instructions: 'instructions.md',
    references: ['references/roles.md'],
    resources: ['resources/palette.png'],
    allowedTools: fixture.allowedTools ?? ['layer.read'],
    limits: fixture.limits ?? { maxReferenceBytes: 1024, maxTotalBytes: 4096 }
  }
}

function skillDirOf(dataDir: string, id = ref.id, version = ref.version): string {
  return join(dataDir, 'skills', id, version)
}

/** 按固定布局写一份完整 Skill；返回根目录便于测试替换单个文件。 */
function writeSkill(dataDir: string, fixture: SkillFixture = {}): string {
  const dir = skillDirOf(dataDir, fixture.id ?? ref.id, fixture.version ?? ref.version)
  mkdirSync(join(dir, 'references'), { recursive: true })
  mkdirSync(join(dir, 'resources'), { recursive: true })
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifestOf(fixture)))
  writeFileSync(join(dir, 'instructions.md'), fixture.instructions ?? '# 图层助手\n按角色判断图层归属。')
  writeFileSync(
    join(dir, 'references', 'roles.md'),
    fixture.referenceBytes ?? fixture.referenceText ?? 'roles'
  )
  writeFileSync(join(dir, 'resources', 'palette.png'), fixture.resourceBytes ?? imageBytes)
  return dir
}

interface Setup {
  dataDir: string
  db: ReturnType<typeof openDatabase>
  store: DiskSkillStore
}

function setup(): Setup {
  const dataDir = mkdtempSync(join(tmpdir(), 'disk-skills-'))
  const db = openDatabase(join(dataDir, 'app.sqlite'))
  migrate(db, migrations)
  cleanups.push(() => db.close())
  let counter = 0
  const store = createDiskSkillStore({
    dataDir,
    db,
    clock: { now: () => 1234 },
    ids: { next: (kind) => `${kind}_${++counter}` }
  })
  return { dataDir, db, store }
}

describe('disk skill store', () => {
  it('loads a valid skill through the runtime with text and binary files separated', async () => {
    const { dataDir, store } = setup()
    writeSkill(dataDir)
    const source = await store.readManifest(ref)
    expect(source).not.toBeNull()
    expect(source!.files.map((file) => file.path)).toEqual([
      'instructions.md',
      'references/roles.md',
      'resources/palette.png'
    ])
    const roles = source!.files.find((file) => file.path === 'references/roles.md')!
    expect(roles).toMatchObject({ text: 'roles', bytes: null })
    const palette = source!.files.find((file) => file.path === 'resources/palette.png')!
    expect(palette.text).toBeNull()
    expect(palette.bytes).toEqual(imageBytes)

    const runtime = createSkillRuntime({ store })
    const loaded = await runtime.load([ref])
    expect(loaded.rejected).toEqual([])
    expect(loaded.ignored).toEqual([])
    expect(loaded.skills).toHaveLength(1)
    const skill = loaded.skills[0]!
    expect(skill).toMatchObject({
      id: ref.id,
      version: ref.version,
      title: '图层助手',
      instructions: '# 图层助手\n按角色判断图层归属。',
      references: ['references/roles.md'],
      allowedTools: ['layer.read'],
      status: 'active'
    })
    expect(skill.hash).toMatch(/^[0-9a-f]{64}$/)
    await expect(runtime.readReference(skill, 'references/roles.md')).resolves.toBe('roles')
  })

  it('returns null for a missing skills root, missing version and missing manifest', async () => {
    const { dataDir, store } = setup()
    expect(await store.readManifest(ref)).toBeNull()

    const dir = skillDirOf(dataDir)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'instructions.md'), 'x')
    expect(await store.readManifest(ref)).toBeNull()

    writeFileSync(join(dir, 'manifest.json'), '{"schemaVersion":')
    expect(await store.readManifest(ref)).toBeNull()
  })

  it('returns the parsed but unchecked manifest and lets the runtime reject it', async () => {
    const { dataDir, store } = setup()
    const dir = writeSkill(dataDir)
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ nonsense: true }))
    const source = await store.readManifest(ref)
    expect(source?.manifest).toEqual({ nonsense: true })
    const loaded = await createSkillRuntime({ store }).load([ref])
    expect(loaded.skills).toEqual([])
    expect(loaded.rejected[0]).toMatchObject({ reason: 'SKILL_INVALID' })
  })

  it('rejects path traversal and absolute ids before touching the filesystem', async () => {
    const { dataDir, store } = setup()
    const outside = join(dataDir, 'outside')
    mkdirSync(outside, { recursive: true })
    writeFileSync(join(outside, 'manifest.json'), JSON.stringify(manifestOf()))

    expect(await store.readManifest({ id: '..', version: '1.0.0' })).toBeNull()
    expect(await store.readManifest({ id: '../outside', version: '1.0.0' })).toBeNull()
    expect(await store.readManifest({ id: join(outside), version: '1.0.0' })).toBeNull()
    expect(await store.readManifest({ id: ref.id, version: '../1.0.0' })).toBeNull()
    expect(await store.readManifest({ id: ref.id, version: '1.0.0/..' })).toBeNull()
    expect(await store.listVersions('../outside')).toEqual([])
  })

  it('rejects a symlinked reference file', async () => {
    const { dataDir, store } = setup()
    const dir = writeSkill(dataDir)
    const secret = join(dataDir, 'secret.md')
    writeFileSync(secret, 'secret')
    const target = join(dir, 'references', 'roles.md')
    writeFileSync(target, 'placeholder')
    symlinkSync(secret, target.replace(/roles\.md$/, 'linked.md'))
    // 用清单声明的路径指向链接，确保被拒绝的是链接本身而不是未声明文件。
    writeFileSync(
      join(dir, 'manifest.json'),
      JSON.stringify({ ...manifestOf(), references: ['references/linked.md'] })
    )
    expect(await store.readManifest(ref)).toBeNull()
    const loaded = await createSkillRuntime({ store }).load([ref])
    expect(loaded.skills).toEqual([])
    expect(loaded.rejected[0]).toMatchObject({ reason: 'SKILL_INVALID' })
  })

  it('rejects a symlinked directory inside the skill', async () => {
    const { dataDir, store } = setup()
    const dir = writeSkill(dataDir)
    const outside = join(dataDir, 'outside-references')
    mkdirSync(outside, { recursive: true })
    writeFileSync(join(outside, 'roles.md'), 'outside')
    const references = join(dir, 'references')
    writeFileSync(join(references, 'placeholder'), 'x')
    symlinkSync(outside, join(dir, 'linked'))
    const manifest = { ...manifestOf(), references: ['linked/roles.md'] }
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest))
    expect(await store.readManifest(ref)).toBeNull()
  })

  it('rejects a symlinked skill id directory that escapes the skills root', async () => {
    const { dataDir, store } = setup()
    const outside = join(dataDir, 'outside-skill', ref.version)
    mkdirSync(join(outside, 'references'), { recursive: true })
    writeFileSync(join(outside, 'manifest.json'), JSON.stringify(manifestOf()))
    writeFileSync(join(outside, 'instructions.md'), 'outside')
    writeFileSync(join(outside, 'references', 'roles.md'), 'roles')
    mkdirSync(join(dataDir, 'skills'), { recursive: true })
    symlinkSync(join(dataDir, 'outside-skill'), join(dataDir, 'skills', ref.id))
    expect(await store.readManifest(ref)).toBeNull()
  })

  it('rejects invalid UTF-8 instead of replacement-decoding it', async () => {
    const { dataDir, store } = setup()
    writeSkill(dataDir, { referenceBytes: new Uint8Array([0xc3, 0x28]) })
    expect(await store.readManifest(ref)).toBeNull()
    const loaded = await createSkillRuntime({ store }).load([ref])
    expect(loaded.skills).toEqual([])
    expect(loaded.rejected[0]).toMatchObject({ reason: 'SKILL_INVALID' })
  })

  it('enforces declared per-file and total byte limits', async () => {
    const { dataDir, store } = setup()
    writeSkill(dataDir, {
      referenceText: 'a'.repeat(1025),
      limits: { maxReferenceBytes: 1024, maxTotalBytes: 4096 }
    })
    expect(await store.readManifest(ref)).toBeNull()
  })

  it('caps the number of entries walked', async () => {
    const { dataDir, store } = setup()
    const dir = writeSkill(dataDir)
    for (let index = 0; index <= 200; index += 1) {
      writeFileSync(join(dir, `extra-${index}.bin`), 'x')
    }
    expect(await store.readManifest(ref)).toBeNull()
  })

  it('returns undeclared files and the runtime audits them as ignored', async () => {
    const { dataDir, store } = setup()
    const dir = writeSkill(dataDir)
    writeFileSync(join(dir, 'references', 'extra.md'), 'extra knowledge')
    const source = await store.readManifest(ref)
    expect(source!.files.map((file) => file.path)).toContain('references/extra.md')
    const loaded = await createSkillRuntime({ store }).load([ref])
    expect(loaded.rejected).toEqual([])
    expect(loaded.ignored).toEqual([
      { ref: { id: ref.id, version: ref.version }, paths: ['references/extra.md'] }
    ])
  })

  it('lists versions numerically and skips non-version entries', async () => {
    const { dataDir, store } = setup()
    for (const version of ['1.0.0', '1.2.0', '10.0.0', '2.0.0']) {
      writeSkill(dataDir, { version })
    }
    mkdirSync(join(dataDir, 'skills', ref.id, 'latest'), { recursive: true })
    symlinkSync(join(dataDir, 'skills', ref.id, '2.0.0'), join(dataDir, 'skills', ref.id, '3.0.0'))
    expect(await store.listVersions(ref.id)).toEqual(['1.0.0', '1.2.0', '2.0.0', '10.0.0'])
    expect(await store.listVersions('missing-skill')).toEqual([])
  })
})

describe('disk skill management', () => {
  it('approves a skill, stores the canonical hash and exposes SkillDto rows', async () => {
    const { dataDir, db, store } = setup()
    writeSkill(dataDir)
    const loaded = await createSkillRuntime({ store }).load([ref])
    const dto = await store.approveSkill(ref.id, ref.version)
    expect(dto).toEqual({
      id: ref.id,
      version: ref.version,
      hash: loaded.skills[0]!.hash,
      title: '图层助手',
      status: 'active',
      allowedTools: ['layer.read'],
      createdAt: 1234
    })
    await expect(store.getSkill(ref.id, ref.version)).resolves.toEqual(dto)
    await expect(store.listSkills()).resolves.toEqual([dto])
    await expect(store.getSkill('../outside', ref.version)).resolves.toBeNull()
    expect(
      db
        .prepare('select approved_at, approval_source from agent_skills where id = ? and version = ?')
        .get(ref.id, ref.version)
    ).toEqual({ approved_at: 1234, approval_source: 'manual' })
  })

  it('refuses approval when the disk hash no longer matches the reviewed hash', async () => {
    const { dataDir, store } = setup()
    writeSkill(dataDir)
    const loaded = await createSkillRuntime({ store }).load([ref])
    await expect(store.approveSkill(ref.id, ref.version, 'a'.repeat(64))).rejects.toMatchObject({
      code: 'SKILL_HASH_CHANGED'
    })
    const dto = await store.approveSkill(ref.id, ref.version, loaded.skills[0]!.hash)
    expect(dto?.hash).toBe(loaded.skills[0]!.hash)
  })

  it('returns null for a skill missing on disk and rejects an invalid ref', async () => {
    const { store } = setup()
    await expect(store.approveSkill(ref.id, ref.version)).resolves.toBeNull()
    await expect(store.approveSkill('../outside', ref.version)).rejects.toMatchObject({
      code: 'SKILL_INVALID'
    })
  })

  it('marks a changed skill pending without moving its first approval time', async () => {
    const { dataDir, db, store } = setup()
    writeSkill(dataDir)
    const approved = await store.approveSkill(ref.id, ref.version)
    expect(approved).toMatchObject({ status: 'active', createdAt: 1234 })
    db.prepare('update agent_skills set created_at = 1000').run()

    writeFileSync(join(skillDirOf(dataDir), 'instructions.md'), '# 图层助手\n按颜色判断。')
    const changed = await createSkillRuntime({ store }).load([ref])
    await store.markPending(ref.id, ref.version, changed.skills[0]!.hash)

    await expect(store.getSkill(ref.id, ref.version)).resolves.toMatchObject({
      status: 'pending_reapproval',
      hash: changed.skills[0]!.hash,
      createdAt: 1000
    })
    expect(
      db
        .prepare('select approved_at, approval_source from agent_skills where id = ? and version = ?')
        .get(ref.id, ref.version)
    ).toEqual({ approved_at: null, approval_source: null })
  })

  it('inserts a pending row when content changes before the first approval', async () => {
    const { dataDir, store } = setup()
    writeSkill(dataDir)
    const loaded = await createSkillRuntime({ store }).load([ref])
    await store.markPending(ref.id, ref.version, loaded.skills[0]!.hash)
    await expect(store.getSkill(ref.id, ref.version)).resolves.toMatchObject({
      id: ref.id,
      version: ref.version,
      hash: loaded.skills[0]!.hash,
      status: 'pending_reapproval',
      createdAt: 1234
    })
    // 无效 hash 不改变已有记录。
    await store.markPending(ref.id, ref.version, 'not-a-hash')
    await expect(store.getSkill(ref.id, ref.version)).resolves.toMatchObject({
      status: 'pending_reapproval'
    })
  })

  it('activates a first use with the canonical hash and only matching content', async () => {
    const { dataDir, store } = setup()
    writeSkill(dataDir)
    const loaded = await createSkillRuntime({ store }).load([ref])
    const hash = loaded.skills[0]!.hash
    await store.activate(ref, hash)
    await expect(store.readApproval(ref)).resolves.toEqual({ hash, status: 'active' })
    await expect(store.getSkill(ref.id, ref.version)).resolves.toMatchObject({
      status: 'active',
      hash,
      createdAt: 1234
    })
    // 调用方 hash 与当前内容不一致时不登记批准。
    await store.activate(ref, 'f'.repeat(64))
    await expect(store.readApproval(ref)).resolves.toEqual({ hash, status: 'active' })
  })

  it('does not overwrite an existing approval row on first-use activation', async () => {
    const { dataDir, store } = setup()
    const dir = writeSkill(dataDir)
    await store.approveSkill(ref.id, ref.version)
    writeFileSync(join(dir, 'instructions.md'), '# 图层助手\n待重审内容。')
    const changed = await createSkillRuntime({ store }).load([ref])
    const hashB = changed.skills[0]!.hash
    await store.markPending(ref.id, ref.version, hashB)
    await expect(store.getSkill(ref.id, ref.version)).resolves.toMatchObject({
      status: 'pending_reapproval',
      hash: hashB
    })

    // 首次使用激活只补缺行，不改写已存在的待重审记录。
    await store.activate(ref, hashB)
    await expect(store.getSkill(ref.id, ref.version)).resolves.toMatchObject({
      status: 'pending_reapproval',
      hash: hashB
    })
  })

  it('keeps an active row when markPending receives the approved hash', async () => {
    const { dataDir, db, store } = setup()
    writeSkill(dataDir)
    const approved = await store.approveSkill(ref.id, ref.version)
    db.prepare('update agent_skills set created_at = 1000').run()
    await store.markPending(ref.id, ref.version, approved!.hash)
    await expect(store.getSkill(ref.id, ref.version)).resolves.toMatchObject({
      status: 'active',
      hash: approved!.hash,
      createdAt: 1000
    })
  })

  it('rejects approving a present but invalid skill', async () => {
    const { dataDir, store } = setup()
    const dir = writeSkill(dataDir)
    writeFileSync(join(dir, 'manifest.json'), '{"schemaVersion":')
    await expect(store.approveSkill(ref.id, ref.version)).rejects.toMatchObject({
      code: 'SKILL_INVALID'
    })
  })
})

describe('run skill bindings', () => {
  function skillDefinition(): AgentDefinition {
    return {
      id: 'test.skill',
      version: '1.0.0',
      kind: 'single',
      systemPolicy: 'sys',
      allowedTools: ['layer.read'],
      outputSchema: z.object({ ok: z.boolean() }),
      proposalSchema: 'test-proposal/1',
      ambiguityPolicy: 'fail_with_questions',
      projection: null,
      skills: [ref],
      limits: { maxWallTimeMs: 60_000 }
    }
  }

  it('writes an active binding with the loaded hash when a run is created', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'disk-skill-bindings-'))
    const db = openDatabase(join(dataDir, 'app.sqlite'))
    migrate(db, migrations)
    cleanups.push(() => db.close())
    writeSkill(dataDir)
    const skillStore: SkillStore = createDiskSkillStore({
      dataDir,
      db,
      clock: { now: () => 2000 },
      ids: { next: (kind) => newId(kind) }
    })
    const runStore = createAgentStore({ db, clock: { now: () => 2000 } })
    const harness = createAgentHarness({
      definitions: [skillDefinition()],
      providerGateways: {
        async chat() {
          return { text: '{"ok":true}', toolCalls: [], usage: null, providerRequestId: null }
        }
      },
      runStore,
      eventSink: runStore,
      eventBus: runStore,
      media: {
        async resolve(assetId) {
          return {
            assetId,
            mimeType: 'image/png',
            data: Buffer.from('x'),
            hash: 'b'.repeat(64)
          }
        }
      },
      clock: { now: () => 2000 },
      ids: { next: (kind) => newId(kind) },
      ownerId: 'skills-test',
      toolGateway: { list: () => [] },
      skillStore
    })
    try {
      const run = await harness.createRun({
        definitionId: 'test.skill',
        definitionVersion: '1.0.0',
        scope: { kind: 'test', id: 't1' },
        context: {},
        provider: { connectionId: 'conn_1', modelId: 'm' },
        idempotencyKey: 'skill-binding-1'
      })
      const expected = await createSkillRuntime({ store: skillStore }).load([ref])
      const bindings = await runStore.listSkillBindings(run.id)
      expect(bindings).toHaveLength(1)
      expect(bindings[0]).toMatchObject({
        runId: run.id,
        skillId: ref.id,
        skillVersion: ref.version,
        skillHash: expected.skills[0]!.hash,
        status: 'active',
        createdAt: 2000
      })
      expect(bindings[0]!.id).toMatch(/^skbd_/)
      await harness.awaitTerminal(run.id)
    } finally {
      await harness.close()
    }
  })

  it('does not bind rejected skills and keeps a run creatable without a skill store', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'disk-skill-bindings-'))
    const db = openDatabase(join(dataDir, 'app.sqlite'))
    migrate(db, migrations)
    cleanups.push(() => db.close())
    const skillStore = createDiskSkillStore({
      dataDir,
      db,
      clock: { now: () => 2000 },
      ids: { next: (kind) => newId(kind) }
    })
    const runStore = createAgentStore({ db, clock: { now: () => 2000 } })
    const harness = createAgentHarness({
      definitions: [skillDefinition()],
      providerGateways: {
        async chat() {
          return { text: '{"ok":true}', toolCalls: [], usage: null, providerRequestId: null }
        }
      },
      runStore,
      eventSink: runStore,
      eventBus: runStore,
      media: {
        async resolve(assetId) {
          return { assetId, mimeType: 'image/png', data: Buffer.from('x'), hash: 'b'.repeat(64) }
        }
      },
      clock: { now: () => 2000 },
      ids: { next: (kind) => newId(kind) },
      ownerId: 'skills-test',
      toolGateway: { list: () => [] },
      skillStore
    })
    try {
      const run = await harness.createRun({
        definitionId: 'test.skill',
        definitionVersion: '1.0.0',
        scope: { kind: 'test', id: 't1' },
        context: {},
        provider: { connectionId: 'conn_1', modelId: 'm' },
        idempotencyKey: 'skill-binding-missing'
      })
      expect(await runStore.listSkillBindings(run.id)).toEqual([])
      const settled = await harness.awaitTerminal(run.id)
      expect(settled.status).toBe('completed')
    } finally {
      await harness.close()
    }
  })

  it('gates content changed after binding behind approval and loads it again afterwards', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'disk-skill-reapproval-'))
    const db = openDatabase(join(dataDir, 'app.sqlite'))
    migrate(db, migrations)
    cleanups.push(() => db.close())
    const dir = writeSkill(dataDir, { instructions: '初始内容' })
    const diskStore = createDiskSkillStore({
      dataDir,
      db,
      clock: { now: () => 2000 },
      ids: { next: (kind) => newId(kind) }
    })
    const before = await createSkillRuntime({ store: diskStore }).load([ref])
    const hashA = before.skills[0]!.hash

    // 第二次磁盘读取是循环开始时的加载；挂起它，让测试在绑定写入之后替换内容。
    let reads = 0
    let release: () => void = () => undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const gated: SkillStore = {
      async readManifest(target) {
        reads += 1
        if (reads === 2) await gate
        return diskStore.readManifest(target)
      },
      listVersions: (id) => diskStore.listVersions(id),
      readApproval: (target) => diskStore.readApproval(target),
      activate: (target, hash) => diskStore.activate(target, hash),
      markPending: (id, version, hash) => diskStore.markPending(id, version, hash)
    }

    const calls: ProviderChatInput[] = []
    const runStore = createAgentStore({ db, clock: { now: () => 2000 } })
    const harness = createAgentHarness({
      definitions: [skillDefinition()],
      providerGateways: {
        async chat(input) {
          calls.push(input)
          return { text: '{"ok":true}', toolCalls: [], usage: null, providerRequestId: null }
        }
      },
      runStore,
      eventSink: runStore,
      eventBus: runStore,
      media: {
        async resolve(assetId) {
          return { assetId, mimeType: 'image/png', data: Buffer.from('x'), hash: 'b'.repeat(64) }
        }
      },
      clock: { now: () => 2000 },
      ids: { next: (kind) => newId(kind) },
      ownerId: 'skills-test',
      toolGateway: { list: () => [] },
      skillStore: gated
    })
    const input = {
      definitionId: 'test.skill',
      definitionVersion: '1.0.0',
      scope: { kind: 'test', id: 't1' },
      context: {},
      provider: { connectionId: 'conn_1', modelId: 'm' }
    }
    try {
      const run = await harness.createRun({ ...input, idempotencyKey: 'skill-reapproval-1' })
      const bindings = await runStore.listSkillBindings(run.id)
      expect(bindings).toHaveLength(1)
      expect(bindings[0]!.skillHash).toBe(hashA)

      writeFileSync(join(dir, 'instructions.md'), '# 图层助手\n变更后的内容。')
      release()
      const settled = await harness.awaitTerminal(run.id)
      expect(settled.status).toBe('completed')

      const changed = await createSkillRuntime({ store: diskStore }).load([ref])
      const hashB = changed.skills[0]!.hash
      expect(hashB).not.toBe(hashA)

      const payload = (await runStore.readEvents(run.id, 0)).find((event) => event.kind === 'skill.loaded')!
        .payload as {
        skills: unknown[]
        rejected: Array<{ id: string; version: string; reason: string; detail?: string }>
      }
      expect(payload.skills).toEqual([])
      expect(payload.rejected).toMatchObject([
        { id: ref.id, version: ref.version, reason: 'SKILL_HASH_CHANGED' }
      ])
      expect(payload.rejected[0]!.detail).toContain(hashA)
      expect(payload.rejected[0]!.detail).toContain(hashB)
      expect(calls[0]!.messages.find((message) => message.role === 'user')!.text).not.toContain(
        '变更后的内容'
      )

      await expect(diskStore.getSkill(ref.id, ref.version)).resolves.toMatchObject({
        status: 'pending_reapproval',
        hash: hashB,
        createdAt: 2000
      })

      const approved = await diskStore.approveSkill(ref.id, ref.version)
      expect(approved).toMatchObject({ status: 'active', hash: hashB, createdAt: 2000 })

      const second = await harness.createRun({ ...input, idempotencyKey: 'skill-reapproval-2' })
      const secondSettled = await harness.awaitTerminal(second.id)
      expect(secondSettled.status).toBe('completed')
      expect(await runStore.listSkillBindings(second.id)).toMatchObject([{ skillHash: hashB }])
      const secondPayload = (await runStore.readEvents(second.id, 0)).find(
        (event) => event.kind === 'skill.loaded'
      )!.payload as { skills: Array<{ hash: string }>; rejected: unknown[] }
      expect(secondPayload.rejected).toEqual([])
      expect(secondPayload.skills).toEqual([expect.objectContaining({ hash: hashB, status: 'active' })])
      const approvedContext = calls[1]!.messages.find((message) => message.role === 'user')!.text
      expect(approvedContext).toContain('使用 skill.read_instructions 读取指令正文')
      expect(approvedContext).not.toContain('变更后的内容')
    } finally {
      await harness.close()
    }
  })

  interface SkillBindingSetup {
    dir: string
    db: ReturnType<typeof openDatabase>
    diskStore: DiskSkillStore
    runStore: ReturnType<typeof createAgentStore>
    harness: AgentHarness
    calls: ProviderChatInput[]
    input: {
      definitionId: string
      definitionVersion: string
      scope: { kind: string; id: string }
      context: Record<string, unknown>
      provider: { connectionId: string; modelId: string }
    }
    changeContent: (text: string) => void
  }

  /** 真实磁盘 store + SQLite 账本 + 真实 runStore 的完整装配，初始内容为 A。 */
  function setupSkillBinding(overrides: Record<string, unknown> = {}): SkillBindingSetup {
    const dataDir = mkdtempSync(join(tmpdir(), 'skill-binding-'))
    const db = openDatabase(join(dataDir, 'app.sqlite'))
    migrate(db, migrations)
    cleanups.push(() => db.close())
    const dir = writeSkill(dataDir, { instructions: '初始内容' })
    const diskStore = createDiskSkillStore({
      dataDir,
      db,
      clock: { now: () => 2000 },
      ids: { next: (kind) => newId(kind) }
    })
    const calls: ProviderChatInput[] = []
    const runStore = createAgentStore({ db, clock: { now: () => 2000 } })
    const harness = createAgentHarness({
      definitions: [{ ...skillDefinition(), ...overrides }],
      providerGateways: {
        async chat(input) {
          calls.push(input)
          return { text: '{"ok":true}', toolCalls: [], usage: null, providerRequestId: null }
        }
      },
      runStore,
      eventSink: runStore,
      eventBus: runStore,
      media: {
        async resolve(assetId) {
          return { assetId, mimeType: 'image/png', data: Buffer.from('x'), hash: 'b'.repeat(64) }
        }
      },
      clock: { now: () => 2000 },
      ids: { next: (kind) => newId(kind) },
      ownerId: 'skills-test',
      toolGateway: { list: () => [] },
      skillStore: diskStore
    })
    return {
      dir,
      db,
      diskStore,
      runStore,
      harness,
      calls,
      input: {
        definitionId: 'test.skill',
        definitionVersion: '1.0.0',
        scope: { kind: 'test', id: 't1' },
        context: {},
        provider: { connectionId: 'conn_1', modelId: 'm' }
      },
      changeContent: (text) => writeFileSync(join(dir, 'instructions.md'), text)
    }
  }

  it('blocks a changed skill for new runs until it is approved again', async () => {
    const ctx = setupSkillBinding({ skillsRequired: true })
    try {
      const first = await ctx.harness.createRun({ ...ctx.input, idempotencyKey: 'skill-binding-1' })
      expect((await ctx.harness.awaitTerminal(first.id)).status).toBe('completed')
      expect(ctx.calls).toHaveLength(1)
      // 首次使用没有批准行：createRun 以当前内容激活账本并写活动绑定。
      const activeA = await ctx.diskStore.getSkill(ref.id, ref.version)
      expect(activeA).toMatchObject({ status: 'active', createdAt: 2000 })
      const hashA = activeA!.hash

      ctx.changeContent('变更后的内容')
      const second = await ctx.harness.createRun({ ...ctx.input, idempotencyKey: 'skill-binding-2' })
      const secondSettled = await ctx.harness.awaitTerminal(second.id)
      expect(secondSettled.status).toBe('failed')
      expect(secondSettled.errorCode).toBe('SKILL_PENDING_REAPPROVAL')
      // 未批准的内容不会调用 provider。
      expect(ctx.calls).toHaveLength(1)
      expect(await ctx.runStore.listSkillBindings(second.id)).toMatchObject([
        { skillId: ref.id, skillVersion: ref.version, status: 'pending_reapproval' }
      ])
      const pending = await ctx.diskStore.getSkill(ref.id, ref.version)
      expect(pending).toMatchObject({ status: 'pending_reapproval', createdAt: 2000 })
      expect(pending!.hash).not.toBe(hashA)

      const approved = await ctx.diskStore.approveSkill(ref.id, ref.version)
      expect(approved).toMatchObject({ status: 'active', hash: pending!.hash, createdAt: 2000 })
      const third = await ctx.harness.createRun({ ...ctx.input, idempotencyKey: 'skill-binding-3' })
      expect((await ctx.harness.awaitTerminal(third.id)).status).toBe('completed')
      expect(await ctx.runStore.listSkillBindings(third.id)).toMatchObject([
        { skillId: ref.id, skillVersion: ref.version, skillHash: pending!.hash, status: 'active' }
      ])
      expect(ctx.calls).toHaveLength(2)
      const thirdContext = ctx.calls[1]!.messages.find((message) => message.role === 'user')!.text
      expect(thirdContext).toContain('使用 skill.read_instructions 读取指令正文')
      expect(thirdContext).not.toContain('变更后的内容')
    } finally {
      await ctx.harness.close()
    }
  })

  it('does not demote a newer approval when an old run resumes with a stale binding', async () => {
    const ctx = setupSkillBinding()
    try {
      const activeA = (await ctx.diskStore.approveSkill(ref.id, ref.version))!
      // 旧 run 已绑定 A，但循环尚未启动（例如进程重启后恢复）。
      const run = await ctx.runStore.createRun({
        id: newId('agentRun'),
        sessionId: newId('agentSession'),
        parentRunId: null,
        parentSessionId: null,
        depth: 0,
        definitionId: 'test.skill',
        definitionVersion: '1.0.0',
        scope: { kind: 'test', id: 'resume' },
        inputHash: 'a'.repeat(64),
        context: {},
        baseHashes: {},
        provider: { connectionId: 'conn_1', modelId: 'm' },
        idempotencyKey: 'skill-binding-resume',
        createdAt: 2000
      })
      await ctx.runStore.recordSkillBinding({
        id: newId('skillBinding'),
        runId: run.id,
        skillId: ref.id,
        skillVersion: ref.version,
        skillHash: activeA.hash,
        status: 'active',
        createdAt: 2000
      })

      ctx.changeContent('批准后的新内容')
      const approvedB = (await ctx.diskStore.approveSkill(ref.id, ref.version))!
      expect(approvedB.hash).not.toBe(activeA.hash)
      ctx.db.prepare('update agent_skills set created_at = 1000').run()

      await ctx.harness.resume(run.id)
      const settled = await ctx.harness.awaitTerminal(run.id)
      expect(settled.status).toBe('completed')
      const payload = (await ctx.runStore.readEvents(run.id, 0)).find(
        (event) => event.kind === 'skill.loaded'
      )!.payload as {
        skills: unknown[]
        rejected: Array<{ id: string; version: string; reason: string; detail?: string }>
      }
      expect(payload.skills).toEqual([])
      expect(payload.rejected).toMatchObject([
        { id: ref.id, version: ref.version, reason: 'SKILL_HASH_CHANGED' }
      ])
      expect(payload.rejected[0]!.detail).toContain(activeA.hash)
      expect(payload.rejected[0]!.detail).toContain(approvedB.hash)
      // 漂移检测标记与当前批准相同，不能把 active/B 降级回 pending。
      await expect(ctx.diskStore.getSkill(ref.id, ref.version)).resolves.toMatchObject({
        status: 'active',
        hash: approvedB.hash,
        createdAt: 1000
      })
    } finally {
      await ctx.harness.close()
    }
  })

  it('keeps a concurrent approval when markPending completes after it', async () => {
    const { dataDir, store } = setup()
    const dir = writeSkill(dataDir)
    const approvedA = await store.approveSkill(ref.id, ref.version)
    expect(approvedA).toMatchObject({ status: 'active' })

    writeFileSync(join(dir, 'instructions.md'), '# 图层助手\n并发变更。')
    const changed = await createSkillRuntime({ store }).load([ref])
    const hashB = changed.skills[0]!.hash

    // 暂停漂移标记，让批准先写入；恢复后条件写入必须保留新的 active 行。
    let release: () => void = () => undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const paused: SkillStore = {
      readManifest: (target) => store.readManifest(target),
      listVersions: (id) => store.listVersions(id),
      readApproval: (target) => store.readApproval(target),
      activate: (target, hash) => store.activate(target, hash),
      async markPending(id, version, hash) {
        await gate
        return store.markPending(id, version, hash)
      }
    }
    const pendingTask = paused.markPending!(ref.id, ref.version, hashB)
    const approvedB = await store.approveSkill(ref.id, ref.version)
    expect(approvedB).toMatchObject({ status: 'active', hash: hashB })
    release()
    await pendingTask

    await expect(store.getSkill(ref.id, ref.version)).resolves.toMatchObject({
      status: 'active',
      hash: hashB
    })
  })

  it('loads an approved skill when a bound run resumes', async () => {
    const ctx = setupSkillBinding()
    try {
      const approved = (await ctx.diskStore.approveSkill(ref.id, ref.version))!
      const run = await ctx.runStore.createRun({
        id: newId('agentRun'),
        sessionId: newId('agentSession'),
        parentRunId: null,
        parentSessionId: null,
        depth: 0,
        definitionId: 'test.skill',
        definitionVersion: '1.0.0',
        scope: { kind: 'test', id: 'resume-approved' },
        inputHash: 'b'.repeat(64),
        context: {},
        baseHashes: {},
        provider: { connectionId: 'conn_1', modelId: 'm' },
        idempotencyKey: 'skill-binding-resume-approved',
        createdAt: 2000
      })
      await ctx.runStore.recordSkillBinding({
        id: newId('skillBinding'),
        runId: run.id,
        skillId: ref.id,
        skillVersion: ref.version,
        skillHash: approved.hash,
        status: 'active',
        createdAt: 2000
      })

      await ctx.harness.resume(run.id)
      const settled = await ctx.harness.awaitTerminal(run.id)
      expect(settled.status).toBe('completed')
      const payload = (await ctx.runStore.readEvents(run.id, 0)).find(
        (event) => event.kind === 'skill.loaded'
      )!.payload as {
        skills: Array<{ hash: string; status: string }>
        rejected: unknown[]
      }
      expect(payload.rejected).toEqual([])
      expect(payload.skills).toEqual([expect.objectContaining({ hash: approved.hash, status: 'active' })])
      const user = ctx.calls[0]!.messages.find((message) => message.role === 'user')!
      expect(user.text).toContain('使用 skill.read_instructions 读取指令正文')
      expect(user.text).not.toContain('初始内容')
    } finally {
      await ctx.harness.close()
    }
  })
})
