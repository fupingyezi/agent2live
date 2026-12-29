import { afterEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type Database from 'better-sqlite3'
import type { AgentHarness } from '@agent2live/agent-runtime'
import type { SandboxBackend } from '../../sandbox/backend'
import { buildApp } from '../../../app/app'
import { openDatabase } from '../../../platform/db/client'
import { migrate } from '../../../platform/db/migrate'
import type { Services } from '../../../app/container'
import { createDiskSkillStore } from '../store'
import { createSkillInstaller } from '../installer'
import { strToU8, zipSync } from 'fflate'

const migrations = fileURLToPath(new URL('../../../../migrations', import.meta.url))

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

const ref = { id: 'layer-helper', version: '1.0.0' }

function writeSkill(dataDir: string): void {
  const dir = join(dataDir, 'skills', ref.id, ref.version)
  mkdirSync(join(dir, 'references'), { recursive: true })
  writeFileSync(
    join(dir, 'manifest.json'),
    JSON.stringify({
      schemaVersion: 'skill-manifest/1',
      id: ref.id,
      version: ref.version,
      title: '图层助手',
      instructions: 'instructions.md',
      references: ['references/roles.md'],
      resources: [],
      allowedTools: ['layer.read'],
      limits: { maxReferenceBytes: 1024, maxTotalBytes: 4096 }
    })
  )
  writeFileSync(join(dir, 'instructions.md'), '# 图层助手\n按角色判断图层归属。')
  writeFileSync(join(dir, 'references', 'roles.md'), 'roles')
}

interface TestApp {
  base: string
  db: Database.Database
  dataDir: string
}

async function startApp(): Promise<TestApp> {
  const dataDir = mkdtempSync(join(tmpdir(), 'skill-routes-'))
  const db = openDatabase(join(dataDir, 'app.sqlite'))
  migrate(db, migrations)
  let counter = 0
  const store = createDiskSkillStore({
    dataDir,
    db,
    clock: { now: () => 1234 },
    ids: { next: (kind) => `${kind}_${++counter}` }
  })
  const installer = createSkillInstaller({
    dataDir,
    db,
    clock: { now: () => 1234 }
  })
  // 本组用例只触达 Skill 路由；其余依赖仅在注册期被读取属性，不会在请求期使用。
  const services = {
    agent: { harness: {} as AgentHarness, sandbox: {} as SandboxBackend },
    skills: store,
    skillInstaller: installer
  } as unknown as Services
  const app = buildApp({ token: 't', db, services })
  cleanups.push(async () => {
    await app.close()
    db.close()
  })
  await app.listen({ host: '127.0.0.1', port: 0 })
  const address = app.server.address()
  if (!address || typeof address === 'string') throw new Error('no port')
  return { base: `http://127.0.0.1:${address.port}`, db, dataDir }
}

function approve(base: string, id: string, version: string): Promise<Response> {
  return fetch(`${base}/api/v1/skills/${id}/${version}/approve`, {
    method: 'POST',
    headers: { authorization: 'Bearer t' }
  })
}

describe('skill approve route', () => {
  it('pins the current disk content and returns the SkillDto', async () => {
    const { base, dataDir, db } = await startApp()
    writeSkill(dataDir)
    const response = await approve(base, ref.id, ref.version)
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toContain('application/json')
    const dto = (await response.json()) as Record<string, unknown>
    expect(dto).toMatchObject({
      id: ref.id,
      version: ref.version,
      title: '图层助手',
      status: 'active',
      allowedTools: ['layer.read']
    })
    expect(dto.hash).toMatch(/^[0-9a-f]{64}$/)
    expect(typeof dto.createdAt).toBe('string')
    // 只投影 SkillDto 字段：清单内部结构与绑定 hash 不随响应外泄。
    expect(Object.keys(dto).sort()).toEqual([
      'allowedTools',
      'createdAt',
      'hash',
      'id',
      'status',
      'title',
      'version'
    ])
    const row = db
      .prepare('select status, hash from agent_skills where id = ? and version = ?')
      .get(ref.id, ref.version) as { status: string; hash: string }
    expect(row).toEqual({ status: 'active', hash: dto.hash })
  })

  it('accepts a matching expectedHash and rejects a stale one', async () => {
    const { base, dataDir } = await startApp()
    writeSkill(dataDir)
    const first = await approve(base, ref.id, ref.version)
    expect(first.status).toBe(200)
    const { hash } = (await first.json()) as { hash: string }

    const matching = await fetch(`${base}/api/v1/skills/${ref.id}/${ref.version}/approve`, {
      method: 'POST',
      headers: { authorization: 'Bearer t', 'content-type': 'application/json' },
      body: JSON.stringify({ expectedHash: hash })
    })
    expect(matching.status).toBe(200)

    const stale = await fetch(`${base}/api/v1/skills/${ref.id}/${ref.version}/approve`, {
      method: 'POST',
      headers: { authorization: 'Bearer t', 'content-type': 'application/json' },
      body: JSON.stringify({ expectedHash: 'f'.repeat(64) })
    })
    expect(stale.status).toBe(409)
    expect(((await stale.json()) as { error: { code: string } }).error.code).toBe('SKILL_HASH_CHANGED')

    const malformed = await fetch(`${base}/api/v1/skills/${ref.id}/${ref.version}/approve`, {
      method: 'POST',
      headers: { authorization: 'Bearer t', 'content-type': 'application/json' },
      body: JSON.stringify({ expectedHash: 'not-a-hash' })
    })
    expect(malformed.status).toBe(400)
    expect(((await malformed.json()) as { error: { code: string } }).error.code).toBe('REQUEST_INVALID')
  })

  it('reports an unknown skill as not found', async () => {
    const { base } = await startApp()
    const response = await approve(base, 'missing-skill', ref.version)
    expect(response.status).toBe(404)
    expect(response.headers.get('content-type')).toContain('application/problem+json')
    const problem = (await response.json()) as { error: { code: string } }
    expect(problem.error.code).toBe('SKILL_NOT_FOUND')
  })

  it('reports a present but invalid skill as unprocessable', async () => {
    const { base, dataDir } = await startApp()
    const dir = join(dataDir, 'skills', ref.id, ref.version)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'manifest.json'), '{"schemaVersion":')
    const response = await approve(base, ref.id, ref.version)
    expect(response.status).toBe(422)
    const problem = (await response.json()) as { error: { code: string } }
    expect(problem.error.code).toBe('SKILL_INVALID')
  })

  it('rejects invalid id and version parameters before touching the disk', async () => {
    const { base, dataDir } = await startApp()
    writeSkill(dataDir)
    const badId = await approve(base, 'Layer-Helper', ref.version)
    expect(badId.status).toBe(400)
    expect(((await badId.json()) as { error: { code: string } }).error.code).toBe('REQUEST_INVALID')
    const badVersion = await approve(base, ref.id, 'latest')
    expect(badVersion.status).toBe(400)
    expect(((await badVersion.json()) as { error: { code: string } }).error.code).toBe('REQUEST_INVALID')
  })

  it('requires the local bearer token', async () => {
    const { base } = await startApp()
    const response = await fetch(`${base}/api/v1/skills/${ref.id}/${ref.version}/approve`, {
      method: 'POST'
    })
    expect(response.status).toBe(401)
  })
})

describe('skill package routes', () => {
  it('previews and installs a zip package disabled by default', async () => {
    const { base } = await startApp()
    const manifest = {
      schemaVersion: 'skill-manifest/1',
      id: ref.id,
      version: ref.version,
      title: '图层助手',
      instructions: 'instructions.md',
      references: ['references/roles.md'],
      resources: [],
      allowedTools: ['layer.read'],
      limits: { maxReferenceBytes: 1024, maxTotalBytes: 4096 }
    }
    const archive = zipSync({
      'manifest.json': strToU8(JSON.stringify(manifest)),
      'instructions.md': strToU8('# 图层助手'),
      'references/roles.md': strToU8('roles')
    })

    const previewForm = new FormData()
    previewForm.set('archive', new Blob([archive]), 'skill.zip')
    const preview = await fetch(`${base}/api/v1/extensions/skill-imports/preview`, {
      method: 'POST',
      headers: { authorization: 'Bearer t' },
      body: previewForm
    })
    expect(preview.status).toBe(200)
    expect(((await preview.json()) as { id: string }).id).toBe(ref.id)

    const installForm = new FormData()
    installForm.set('archive', new Blob([archive]), 'skill.zip')
    const installed = await fetch(`${base}/api/v1/extensions/skill-imports`, {
      method: 'POST',
      headers: { authorization: 'Bearer t' },
      body: installForm
    })
    expect(installed.status).toBe(200)
    expect(((await installed.json()) as { enabled: boolean }).enabled).toBe(false)
  })
})
