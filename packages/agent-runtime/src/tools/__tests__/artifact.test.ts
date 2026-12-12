import { describe, expect, it } from 'vitest'
import type { ArtifactStore } from '../../contracts'
import { createArtifactReadTool } from '../artifact'
import { AGENT_TOOL_OUTPUT_LIMIT, toolInternalsOf } from '../definition'

const ARTIFACT_ID = 'a'.repeat(64)

function storeOf(entries: Map<string, { mediaType: string; bytes: Uint8Array }>): ArtifactStore {
  return {
    async put() {
      throw new Error('put is not used by read tests')
    },
    async get(artifactId) {
      return entries.get(artifactId) ?? null
    }
  }
}

function internalsOf(artifacts: ArtifactStore) {
  const internals = toolInternalsOf(createArtifactReadTool(artifacts))
  if (!internals) throw new Error('artifact.read was not registered')
  return internals
}

const context = {
  runId: 'arun_1',
  callId: 'call_1',
  signal: new AbortController().signal,
  clock: { now: () => 1000 },
  budget: { remainingContextTokens: 1000 }
}

describe('artifact.read', () => {
  it('declares a read-only, never-approved tool with a bounded payload', () => {
    const internals = internalsOf(storeOf(new Map()))

    expect(internals.spec).toMatchObject({
      id: 'artifact.read',
      version: '1.0.0',
      sideEffect: 'read',
      approval: 'never',
      proof: 'none',
      timeoutMs: 5000,
      maxOutputBytes: AGENT_TOOL_OUTPUT_LIMIT,
      concurrency: 'safe'
    })
    expect(internals.spec.scope).toBeUndefined()
    expect(internals.spec.inputSchema.safeParse({ artifactId: ARTIFACT_ID }).success).toBe(true)
    expect(internals.spec.inputSchema.safeParse({ artifactId: '' }).success).toBe(false)
    expect(internals.spec.inputSchema.safeParse({ artifactId: 'a'.repeat(63) }).success).toBe(false)
    expect(internals.spec.inputSchema.safeParse({ artifactId: 'a'.repeat(65) }).success).toBe(false)
    expect(internals.spec.inputSchema.safeParse({ artifactId: 'A'.repeat(64) }).success).toBe(false)
    expect(internals.spec.inputSchema.safeParse({ artifactId: 'g'.repeat(64) }).success).toBe(false)
    expect(internals.spec.inputSchema.safeParse({}).success).toBe(false)
  })

  it('returns UTF-8 text with the stored media type', async () => {
    const bytes = new TextEncoder().encode('你好, artifact')
    const internals = internalsOf(storeOf(new Map([[ARTIFACT_ID, { mediaType: 'text/plain', bytes }]])))

    const output = await internals.execute({ artifactId: ARTIFACT_ID }, context)

    expect(output).toEqual({ mediaType: 'text/plain', text: '你好, artifact' })
  })

  it('only reads artifacts granted to the current run', async () => {
    const bytes = new TextEncoder().encode('private evidence')
    const artifacts: ArtifactStore = {
      async put() {
        throw new Error('put is not used by read tests')
      },
      async get(artifactId, runId) {
        return artifactId === ARTIFACT_ID && runId === 'arun_owner'
          ? { mediaType: 'text/plain', bytes }
          : null
      }
    }
    const internals = internalsOf(artifacts)

    await expect(
      internals.execute({ artifactId: ARTIFACT_ID }, { ...context, runId: 'arun_owner' })
    ).resolves.toEqual({ mediaType: 'text/plain', text: 'private evidence' })
    await expect(
      internals.execute({ artifactId: ARTIFACT_ID }, { ...context, runId: 'arun_other' })
    ).rejects.toMatchObject({ code: 'TOOL_NOT_FOUND' })
  })

  it('accepts structured JSON media types', async () => {
    const bytes = new TextEncoder().encode('{"ok":true}')
    const internals = internalsOf(storeOf(new Map([[ARTIFACT_ID, { mediaType: 'application/json', bytes }]])))

    await expect(internals.execute({ artifactId: ARTIFACT_ID }, context)).resolves.toEqual({
      mediaType: 'application/json',
      text: '{"ok":true}'
    })
  })

  it('rejects invalid utf-8 bytes', async () => {
    const internals = internalsOf(
      storeOf(new Map([[ARTIFACT_ID, { mediaType: 'text/plain', bytes: Uint8Array.from([0xff, 0xfe]) }]]))
    )

    await expect(internals.execute({ artifactId: ARTIFACT_ID }, context)).rejects.toMatchObject({
      code: 'TOOL_OUTPUT_INVALID',
      details: { reason: 'artifact_not_utf8' }
    })
  })

  it('rejects binary media types', async () => {
    const internals = internalsOf(
      storeOf(new Map([[ARTIFACT_ID, { mediaType: 'image/png', bytes: Uint8Array.from([1, 2, 3]) }]]))
    )

    await expect(internals.execute({ artifactId: ARTIFACT_ID }, context)).rejects.toMatchObject({
      code: 'TOOL_OUTPUT_INVALID',
      details: { reason: 'artifact_not_text' }
    })
  })

  it('rejects artifacts above the byte limit', async () => {
    const internals = internalsOf(
      storeOf(
        new Map([
          [ARTIFACT_ID, { mediaType: 'text/plain', bytes: new Uint8Array(AGENT_TOOL_OUTPUT_LIMIT + 1) }]
        ])
      )
    )

    await expect(internals.execute({ artifactId: ARTIFACT_ID }, context)).rejects.toMatchObject({
      code: 'TOOL_OUTPUT_INVALID',
      details: { reason: 'artifact_too_large' }
    })
  })

  it('accepts text near the byte limit while the JSON envelope still fits', async () => {
    const text = 'x'.repeat(190_000)
    const bytes = new TextEncoder().encode(text)
    const internals = internalsOf(storeOf(new Map([[ARTIFACT_ID, { mediaType: 'text/plain', bytes }]])))

    const output = await internals.execute({ artifactId: ARTIFACT_ID }, context)

    expect((output as { text: string }).text).toHaveLength(text.length)
  })

  it('rejects output whose JSON envelope exceeds the byte limit through escaping', async () => {
    // 换行在 JSON 中会转义成两个字符；原始字节远低于上限，但模型看到的信封超限。
    const bytes = new TextEncoder().encode('\n'.repeat(150_000))
    const internals = internalsOf(storeOf(new Map([[ARTIFACT_ID, { mediaType: 'text/plain', bytes }]])))

    await expect(internals.execute({ artifactId: ARTIFACT_ID }, context)).rejects.toMatchObject({
      code: 'TOOL_OUTPUT_INVALID',
      details: { reason: 'artifact_envelope_too_large' }
    })
  })

  it('reports a missing artifact as TOOL_NOT_FOUND', async () => {
    const internals = internalsOf(storeOf(new Map()))

    await expect(internals.execute({ artifactId: ARTIFACT_ID }, context)).rejects.toMatchObject({
      code: 'TOOL_NOT_FOUND'
    })
  })
})
