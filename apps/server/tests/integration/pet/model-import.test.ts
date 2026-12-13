import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createTestApp, type TestApp } from '../../helpers/app'
import { modelPackageBytes } from '../../helpers/live2d-model-fixture'
import { multipartPayload } from '../../helpers/seed-prompt'

function countRows(ctx: TestApp, table: string): number {
  const row = ctx.db.prepare(`select count(*) as count from ${table}`).get() as { count: number }
  return row.count
}

async function postModelPackage(
  ctx: TestApp,
  bytes: Uint8Array,
  idempotencyKey: string
): Promise<ReturnType<TestApp['app']['inject']>> {
  const form = new FormData()
  const copy = new Uint8Array(bytes.length)
  copy.set(bytes)
  form.append('file', new Blob([copy], { type: 'application/zip' }), 'model.zip')
  const packed = await multipartPayload(form)
  return ctx.app.inject({
    method: 'POST',
    url: '/api/v1/pet-model-imports',
    headers: {
      ...ctx.auth,
      'content-type': packed.contentType,
      'idempotency-key': idempotencyKey
    },
    payload: packed.payload
  })
}

function expectImportedArtifact(
  ctx: TestApp,
  result: { importId: string; artifactId: string; entry: string }
): void {
  expect(
    ctx.db
      .prepare(
        `select source_kind, source_id, model_build_id, entry
         from model_artifacts where id = ?`
      )
      .get(result.artifactId)
  ).toEqual({
    source_kind: 'pet_model_import',
    source_id: result.importId,
    model_build_id: null,
    entry: result.entry
  })
  expect(
    ctx.db
      .prepare(
        `select artifact_id, status, display_name
         from pet_model_imports where id = ?`
      )
      .get(result.importId)
  ).toEqual({
    artifact_id: result.artifactId,
    status: 'validated',
    display_name: 'Haru'
  })
  expect(countRows(ctx, 'pets')).toBe(0)
  expect(countRows(ctx, 'model_builds')).toBe(0)
}

describe('pet external model import', () => {
  it('imports a valid package as one validated pet artifact without creating a pet', async () => {
    const ctx = await createTestApp()
    try {
      const response = await postModelPackage(ctx, modelPackageBytes(), 'pet-import-valid')
      expect(response.statusCode).toBe(201)
      const result = response.json<{
        importId: string
        artifactId: string
        displayName: string
        entry: string
        capabilities: Record<string, unknown>
      }>()
      expect(result).toMatchObject({
        importId: expect.stringMatching(/^pmi_/),
        artifactId: expect.stringMatching(/^mdl_/),
        displayName: 'Haru',
        entry: 'Haru.model3.json',
        capabilities: { motions: ['Idle'], expressions: 1, physics: true, pose: false }
      })

      expectImportedArtifact(ctx, result)
      expect(readdirSync(join(ctx.dataDir, 'pet-model-imports'))).toEqual([])
    } finally {
      await ctx.close()
    }
  })

  it('replays the same idempotent upload without duplicating artifacts', async () => {
    const ctx = await createTestApp()
    try {
      const bytes = modelPackageBytes()
      const first = await postModelPackage(ctx, bytes, 'pet-import-replay')
      const second = await postModelPackage(ctx, bytes, 'pet-import-replay')
      expect(first.statusCode).toBe(201)
      expect(second.statusCode).toBe(200)
      expect(second.json()).toEqual(first.json())
      expect(countRows(ctx, 'model_artifacts')).toBe(1)
      expect(countRows(ctx, 'pet_model_imports')).toBe(1)
    } finally {
      await ctx.close()
    }
  })

  it('reuses the content-addressed bundle across distinct pet imports', async () => {
    const ctx = await createTestApp()
    try {
      const bytes = modelPackageBytes()
      expect((await postModelPackage(ctx, bytes, 'pet-import-bundle-a')).statusCode).toBe(201)
      expect((await postModelPackage(ctx, bytes, 'pet-import-bundle-b')).statusCode).toBe(201)
      expect(countRows(ctx, 'model_artifacts')).toBe(2)
      expect(countRows(ctx, 'model_bundles')).toBe(1)
    } finally {
      await ctx.close()
    }
  })

  it('rejects path traversal without creating an artifact or import row', async () => {
    const ctx = await createTestApp()
    try {
      const response = await postModelPackage(
        ctx,
        modelPackageBytes({
          extraEntries: [{ relativePath: '../escape.moc3', bytes: Buffer.from('MOC3') }]
        }),
        'pet-import-path-traversal'
      )
      expect(response.statusCode).toBe(422)
      expect(response.json()).toMatchObject({
        error: { code: 'MODEL_REFERENCE_INVALID' }
      })
      expect(countRows(ctx, 'model_artifacts')).toBe(0)
      expect(countRows(ctx, 'pet_model_imports')).toBe(0)
      expect(countRows(ctx, 'pets')).toBe(0)
    } finally {
      await ctx.close()
    }
  })
})
