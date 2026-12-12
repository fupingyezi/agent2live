import { afterEach, describe, expect, it } from 'vitest'
import { createTestApp, type TestApp } from '../../../../tests/helpers/app'

let app: TestApp | null = null

afterEach(async () => {
  await app?.close()
  app = null
})

async function start() {
  app = await createTestApp()
}

describe('agent management routes', () => {
  it('lists built-in and external agents without workbench definitions', async () => {
    await start()
    const response = await app!.app.inject({
      method: 'GET',
      url: '/api/v1/agents',
      headers: app!.auth
    })
    expect(response.statusCode).toBe(200)
    expect(response.json().items).toEqual([
      expect.objectContaining({
        id: 'pet-companion',
        source: 'builtin',
        name: '桌宠助手',
        readOnly: true
      }),
      expect.objectContaining({ app: 'claude', source: 'external' }),
      expect.objectContaining({ app: 'codex', source: 'external' })
    ])
    expect(response.body).not.toContain('live2d.rig.optimize')
  })

  it('detects a local process without credential fields', async () => {
    await start()
    const detected = await app!.app.inject({
      method: 'POST',
      url: '/api/v1/external-agents/xag_01J00000000000000000000000/detect',
      headers: app!.auth
    })
    expect(detected.statusCode).toBe(200)
    expect(detected.json()).toMatchObject({ app: 'claude', source: 'external' })

    const credential = await app!.app.inject({
      method: 'PATCH',
      url: '/api/v1/external-agents/xag_01J00000000000000000000000',
      headers: { ...app!.auth, 'if-match': '2' },
      payload: { apiKey: 'must-not-be-accepted' }
    })
    expect(credential.statusCode).toBe(400)
    expect(responseCode(credential.json())).toBe('REQUEST_INVALID')
  })
})

function responseCode(body: unknown): string | undefined {
  return (body as { error?: { code?: string } } | null)?.error?.code
}
