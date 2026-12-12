import { afterEach, describe, expect, it } from 'vitest'
import { createTestApp, type TestApp } from '../../../../tests/helpers/app'

let app: TestApp | null = null

afterEach(async () => {
  await app?.close()
  app = null
})

describe('system management routes', () => {
  it('lists and updates permission policies with row versions', async () => {
    app = await createTestApp()
    const listed = await app.app.inject({
      method: 'GET',
      url: '/api/v1/system/permission-policies',
      headers: app.auth
    })
    expect(listed.statusCode).toBe(200)
    const network = listed.json().items.find((item: { capability: string }) => item.capability === 'network')

    const updated = await app.app.inject({
      method: 'PATCH',
      url: '/api/v1/system/permission-policies',
      headers: { ...app.auth, 'if-match': String(network.rowVersion) },
      payload: { capability: 'network', decision: 'allow', options: {} }
    })
    expect(updated.statusCode).toBe(200)
    expect(updated.json()).toMatchObject({ capability: 'network', decision: 'allow', rowVersion: 2 })
  })

  it('returns about data without secrets', async () => {
    app = await createTestApp()
    const response = await app.app.inject({
      method: 'GET',
      url: '/api/v1/system/about',
      headers: app.auth
    })
    expect(response.statusCode).toBe(200)
    expect(response.json()).toMatchObject({
      appName: 'agent2live',
      appVersion: '0.1.0',
      dataDirectory: app.dataDir
    })
    expect(response.body).not.toContain('test-token')
  })
})
