import { afterEach, describe, expect, it } from 'vitest'
import { newId } from '@agent2live/contracts'
import { createTestDatabase, type TestDatabase } from '../../../../tests/helpers/app'
import { FakeClock } from '../../../platform/services/clock'
import { StaticSecretResolver } from '../../../platform/services/secret-resolver'
import { createCustomToolService } from '../custom-tools'

let fixture: TestDatabase | null = null

afterEach(() => {
  fixture?.db.close()
  fixture = null
})

function manifest(
  version = '1.0.0',
  description = '读取项目摘要',
  id = 'project-summary',
  url = 'https://example.com/tools/project-summary'
) {
  return {
    schemaVersion: 'custom-tool/1',
    id,
    version,
    name: '项目摘要',
    description,
    inputSchema: {
      type: 'object',
      properties: { projectId: { type: 'string' } },
      required: ['projectId'],
      additionalProperties: false
    },
    execution: {
      kind: 'http',
      method: 'POST',
      url,
      headers: { Authorization: 'secret:sec_custom_tool' },
      timeoutMs: 30_000
    },
    sideEffect: 'read',
    approval: 'policy'
  } as const
}

function setup() {
  fixture = createTestDatabase()
  const service = createCustomToolService({
    db: fixture.db,
    clock: new FakeClock(1_700_000_000_000),
    ids: { next: (kind) => newId(kind) },
    secrets: new StaticSecretResolver(new Map([['sec_custom_tool', 'token']]))
  })
  return { ...fixture, service }
}

describe('custom tool service', () => {
  it('previews and commits a declarative HTTP tool disabled by default', async () => {
    const { service } = setup()
    const preview = service.preview(manifest())
    expect(preview.contentHash).toMatch(/^[0-9a-f]{64}$/)
    expect(preview.manifest.execution.headers.Authorization).toBe('[secret]')

    const committed = await service.commit(manifest())
    expect(committed).toEqual([
      expect.objectContaining({
        id: 'project-summary',
        version: '1.0.0',
        enabled: false,
        readOnly: false
      })
    ])
    expect(service.currentHandles()).toEqual([
      expect.objectContaining({ id: 'custom.project-summary', version: '1.0.0' })
    ])
  })

  it('reuses an identical version and rejects conflicting content', async () => {
    const { service } = setup()
    await service.commit(manifest())
    await service.commit(manifest())
    expect(fixture!.db.prepare('select count(*) as count from custom_tool_versions').get()).toEqual({
      count: 1
    })
    await expect(service.commit(manifest('1.0.0', 'changed'))).rejects.toMatchObject({
      code: 'REQUEST_INVALID',
      details: { reason: 'custom_tool_version_conflict' }
    })
  })

  it('rolls back the whole batch when one tool is invalid', async () => {
    const { service, db } = setup()
    await service.commit(manifest())

    await expect(
      service.commit([
        manifest('2.0.0'),
        manifest('3.0.0', '外部工具', 'external-tool', 'file:///tmp/tool.json')
      ])
    ).rejects.toMatchObject({ code: 'REQUEST_INVALID' })

    expect(service.list()).toEqual([
      expect.objectContaining({
        id: 'project-summary',
        version: '1.0.0'
      })
    ])
    expect(db.prepare('select count(*) as count from custom_tools').get()).toEqual({ count: 1 })
    expect(db.prepare('select count(*) as count from custom_tool_versions').get()).toEqual({
      count: 1
    })
  })

  it('publishes a new version without inheriting enablement', async () => {
    const { service, db } = setup()
    await service.commit(manifest())
    db.prepare(
      `update pet_extension_settings set enabled = 1
       where extension_kind = 'tool' and extension_id = 'project-summary' and version = '1.0.0'`
    ).run()

    const committed = await service.commit(manifest('1.0.1', 'new'))
    expect(committed[0]).toMatchObject({ version: '1.0.1', enabled: false })
    expect(service.currentHandles()).toEqual([
      expect.objectContaining({ id: 'custom.project-summary', version: '1.0.1' })
    ])
    expect(
      db
        .prepare(
          `select version, enabled from pet_extension_settings
           where extension_kind = 'tool' and extension_id = 'project-summary' order by version`
        )
        .all()
    ).toEqual([
      { version: '1.0.0', enabled: 1 },
      { version: '1.0.1', enabled: 0 }
    ])
  })

  it('deletes by tombstone and removes the current handle', async () => {
    const { service, db } = setup()
    await service.commit(manifest())
    await service.delete('project-summary')
    expect(service.list()).toEqual([])
    expect(service.currentHandles()).toEqual([])
    expect(db.prepare("select status from custom_tools where id = 'project-summary'").get()).toEqual({
      status: 'deleted'
    })
    expect(db.prepare('select count(*) as count from custom_tool_versions').get()).toEqual({
      count: 1
    })
  })
})
