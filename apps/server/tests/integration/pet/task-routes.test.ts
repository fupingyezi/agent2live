import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { HookSignal } from '@agent2live/contracts'
import { createTestApp, type TestApp } from '../../helpers/app'

const INSTALLATION = 'ins_routes_test'

function hookSignal(overrides: Partial<HookSignal> = {}): HookSignal {
  return {
    version: 2,
    source: 'claude',
    installationId: INSTALLATION,
    deliveryId: 'delivery-routes-0001',
    sessionKey: 'session-1',
    turnKey: 'turn-1',
    kind: 'submit',
    observedAt: 1_700_000_000_000,
    projectLabel: 'agent2live',
    activity: null,
    ...overrides
  }
}

function descriptorToken(ctx: TestApp): string {
  const raw = readFileSync(join(ctx.dataDir, 'runtime', 'hook-reporter.json'), 'utf8')
  const parsed = JSON.parse(raw) as { sources: Record<string, { credential: string }> }
  return parsed.sources['claude']!.credential
}

function patchSource(
  ctx: TestApp,
  body: Record<string, unknown>,
  ifMatch = '1'
): Promise<Awaited<ReturnType<TestApp['app']['inject']>>> {
  return ctx.app.inject({
    method: 'PATCH',
    url: '/api/v1/external-task-sources/claude',
    headers: { ...ctx.auth, 'if-match': ifMatch },
    payload: body
  })
}

function installedBody(installationId = INSTALLATION): Record<string, unknown> {
  return { enabled: true, installationId, configState: 'installed', reasonCode: null }
}

async function setupReporter(ctx: TestApp): Promise<{
  token: string
  headers: Record<string, string>
}> {
  ctx.services.externalTasks.setBaseUrl('http://127.0.0.1:41234')
  expect((await patchSource(ctx, installedBody())).statusCode).toBe(200)
  const token = descriptorToken(ctx)
  const body = hookSignal({ observedAt: ctx.clock.now() })
  return {
    token,
    headers: {
      authorization: `Bearer ${token}`,
      'idempotency-key': body.deliveryId,
      'content-type': 'application/json'
    }
  }
}

describe('external task source routes', () => {
  it('lists sources and syncs state with CAS', async () => {
    const ctx = await createTestApp()
    try {
      ctx.services.externalTasks.setBaseUrl('http://127.0.0.1:41234')
      const listed = await ctx.app.inject({
        method: 'GET',
        url: '/api/v1/external-task-sources',
        headers: ctx.auth
      })
      expect(listed.statusCode).toBe(200)
      expect(listed.json<{ items: Array<{ source: string }> }>().items.map((item) => item.source)).toEqual([
        'claude',
        'codex'
      ])
      const patched = await patchSource(ctx, installedBody())
      expect(patched.statusCode).toBe(200)
      expect(patched.headers.etag).toBe('"2"')
      expect(patched.json()).toMatchObject({
        source: 'claude',
        status: 'installed',
        available: false,
        reasonCode: 'AWAITING_SIGNAL',
        rowVersion: 2
      })
    } finally {
      await ctx.close()
    }
  })

  it('rejects stale, missing or invalid source patches', async () => {
    const ctx = await createTestApp()
    try {
      ctx.services.externalTasks.setBaseUrl('http://127.0.0.1:41234')
      expect((await patchSource(ctx, installedBody())).statusCode).toBe(200)
      expect((await patchSource(ctx, installedBody(), '1')).statusCode).toBe(409)
      const missing = await ctx.app.inject({
        method: 'PATCH',
        url: '/api/v1/external-task-sources/claude',
        headers: ctx.auth,
        payload: installedBody()
      })
      expect(missing.statusCode).toBe(428)
      expect((await patchSource(ctx, { ...installedBody(), installationId: null }, '2')).statusCode).toBe(400)
      const unknown = await ctx.app.inject({
        method: 'PATCH',
        url: '/api/v1/external-task-sources/other',
        headers: { ...ctx.auth, 'if-match': '1' },
        payload: installedBody()
      })
      expect(unknown.statusCode).toBe(400)
    } finally {
      await ctx.close()
    }
  })
})

describe('external task reporter acceptance', () => {
  it('accepts a bound signal and deduplicates the same delivery', async () => {
    const ctx = await createTestApp()
    try {
      const { headers } = await setupReporter(ctx)
      const body = hookSignal({ observedAt: ctx.clock.now() })
      const accepted = await ctx.app.inject({
        method: 'POST',
        url: '/api/v1/external-task-events',
        headers,
        payload: body
      })
      expect(accepted.statusCode, accepted.body).toBe(202)
      expect(accepted.json()).toMatchObject({ accepted: true, deduplicated: false })
      const replay = await ctx.app.inject({
        method: 'POST',
        url: '/api/v1/external-task-events',
        headers,
        payload: body
      })
      expect(replay.statusCode).toBe(200)
      expect(replay.json()).toMatchObject({ accepted: false, deduplicated: true })
    } finally {
      await ctx.close()
    }
  })

  it('rejects missing keys, mismatched delivery ids and invalid bodies', async () => {
    const ctx = await createTestApp()
    try {
      const { token, headers } = await setupReporter(ctx)
      const body = hookSignal({ observedAt: ctx.clock.now() })
      const missingKey = await ctx.app.inject({
        method: 'POST',
        url: '/api/v1/external-task-events',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        payload: body
      })
      expect(missingKey.statusCode).toBe(428)
      const mismatched = await ctx.app.inject({
        method: 'POST',
        url: '/api/v1/external-task-events',
        headers: { ...headers, 'idempotency-key': 'delivery-other-0001' },
        payload: body
      })
      expect(mismatched.statusCode).toBe(400)
      const wrongVersion = await ctx.app.inject({
        method: 'POST',
        url: '/api/v1/external-task-events',
        headers: { ...headers, 'idempotency-key': 'delivery-other-0003' },
        payload: { ...body, version: 1, prompt: 'secret', deliveryId: 'delivery-other-0003' }
      })
      expect(wrongVersion.statusCode).toBe(400)
    } finally {
      await ctx.close()
    }
  })
})

describe('external task reporter credential scope', () => {
  it('rejects wrong sources, paths and methods', async () => {
    const ctx = await createTestApp()
    try {
      const { token, headers } = await setupReporter(ctx)
      const wrongSource = await ctx.app.inject({
        method: 'POST',
        url: '/api/v1/external-task-events',
        headers: { ...headers, 'idempotency-key': 'delivery-other-0002' },
        payload: hookSignal({
          source: 'codex',
          installationId: 'ins_other',
          deliveryId: 'delivery-other-0002',
          observedAt: ctx.clock.now()
        })
      })
      expect(wrongSource.statusCode).toBe(401)
      const wrongPath = await ctx.app.inject({
        method: 'GET',
        url: '/api/v1/external-task-sources',
        headers: { authorization: `Bearer ${token}` }
      })
      expect(wrongPath.statusCode).toBe(401)
      const wrongMethod = await ctx.app.inject({
        method: 'GET',
        url: '/api/v1/external-task-events',
        headers: { authorization: `Bearer ${token}` }
      })
      expect(wrongMethod.statusCode).toBe(401)
    } finally {
      await ctx.close()
    }
  })

  it('rotates credentials when a new installation replaces the old one', async () => {
    const ctx = await createTestApp()
    try {
      const { token, headers } = await setupReporter(ctx)
      const rotated = await patchSource(ctx, installedBody('ins_routes_next'), '2')
      expect(rotated.statusCode).toBe(200)
      const nextToken = descriptorToken(ctx)
      expect(nextToken).not.toBe(token)
      const oldCredential = await ctx.app.inject({
        method: 'POST',
        url: '/api/v1/external-task-events',
        headers: { ...headers, 'idempotency-key': 'delivery-other-0004' },
        payload: hookSignal({
          deliveryId: 'delivery-other-0004',
          observedAt: ctx.clock.now()
        })
      })
      expect(oldCredential.statusCode).toBe(401)
      const afterRotate = await ctx.app.inject({
        method: 'POST',
        url: '/api/v1/external-task-events',
        headers: {
          authorization: `Bearer ${nextToken}`,
          'idempotency-key': 'delivery-routes-0002',
          'content-type': 'application/json'
        },
        payload: hookSignal({
          installationId: 'ins_routes_next',
          deliveryId: 'delivery-routes-0002',
          observedAt: ctx.clock.now()
        })
      })
      expect(afterRotate.statusCode, afterRotate.body).toBe(202)
    } finally {
      await ctx.close()
    }
  })
})
