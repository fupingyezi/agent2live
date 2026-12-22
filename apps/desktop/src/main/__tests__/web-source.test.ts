import { expect, it, vi } from 'vitest'
import { newId } from '@agent2live/contracts'
import { resolveWebSource } from '../web-source'

it('only resolves sources recorded for this run and never accepts a URL from renderer IPC', async () => {
  const info = { baseUrl: 'http://127.0.0.1:4321', token: 'local', pid: 1 }
  const runId = newId('agentRun')
  const source = {
    sourceId: 'source-1',
    title: '造型',
    url: 'https://example.org/hair',
    summary: '',
    retrievedAt: 1
  }
  const request = vi.fn(async () => Response.json({ sources: [source] }))
  await expect(resolveWebSource(info, '../settings', source.sourceId, request)).rejects.toThrow()
  expect(request).not.toHaveBeenCalled()
  await expect(resolveWebSource(info, runId, 'https://example.org/hair', request)).rejects.toThrow()
  await expect(resolveWebSource(info, runId, source.sourceId, request)).resolves.toBe(source.url)
  expect(request).toHaveBeenCalledWith(
    info.baseUrl + '/api/v1/agent-runs/' + runId + '/web-sources',
    expect.objectContaining({ redirect: 'error' })
  )
  source.url = 'file:///Users/private'
  await expect(resolveWebSource(info, runId, source.sourceId, request)).rejects.toThrow()
})
