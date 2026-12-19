import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sha256Hex } from '@agent2live/contracts'
import { createFileArtifactStore } from '../artifacts'

const cleanups: Array<() => void> = []

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
})

function setup() {
  const dataDir = mkdtempSync(join(tmpdir(), 'agent-artifacts-'))
  const root = join(dataDir, 'agent-artifacts')
  cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }))
  const store = createFileArtifactStore({ dataDir, clock: { now: () => 4242 } })
  return { store, root }
}

describe('createFileArtifactStore', () => {
  it('round-trips bytes and metadata by content hash', async () => {
    const { store, root } = setup()
    const bytes = Buffer.from('{"document":"v1"}', 'utf8')

    const stored = await store.put({
      runId: 'arun_1',
      kind: 'snapshot',
      mediaType: 'application/json',
      bytes,
      meta: { source: 'fixture' }
    })

    expect(stored).toEqual({ artifactId: sha256Hex(bytes), hash: sha256Hex(bytes) })
    expect(await store.get(stored.artifactId, 'arun_1')).toEqual({
      mediaType: 'application/json',
      bytes
    })
    const metadata = JSON.parse(readFileSync(join(root, `${stored.artifactId}.json`), 'utf8')) as unknown
    expect(metadata).toEqual({
      mediaType: 'application/json',
      runId: 'arun_1',
      kind: 'snapshot',
      meta: { source: 'fixture' },
      createdAt: 4242
    })
  })

  it('reuses bytes and keeps the first metadata for identical content', async () => {
    const { store, root } = setup()
    const bytes = Buffer.from('same-bytes', 'utf8')

    const first = await store.put({
      runId: 'arun_first',
      kind: 'snapshot',
      mediaType: 'application/json',
      bytes
    })
    const second = await store.put({
      runId: 'arun_second',
      kind: 'evidence',
      mediaType: 'text/plain',
      bytes
    })

    expect(second).toEqual(first)
    expect(
      readdirSync(root)
        .filter((name) => name !== '.access')
        .sort()
    ).toEqual([first.artifactId, `${first.artifactId}.json`].sort())
    expect(await store.get(first.artifactId, 'arun_first')).toMatchObject({
      mediaType: 'application/json'
    })
    expect(await store.get(first.artifactId, 'arun_second')).toMatchObject({
      mediaType: 'application/json'
    })
    expect(await store.get(first.artifactId, 'arun_other')).toBeNull()
  })

  it('grants reads to every run explicitly attached to a write', async () => {
    const { store } = setup()
    const bytes = Buffer.from('shared-child-result', 'utf8')

    const stored = await store.put({
      runId: 'arun_child',
      allowedRunIds: ['arun_parent'],
      kind: 'child_result',
      mediaType: 'application/json',
      bytes
    })

    expect(await store.get(stored.artifactId, 'arun_child')).not.toBeNull()
    expect(await store.get(stored.artifactId, 'arun_parent')).not.toBeNull()
    expect(await store.get(stored.artifactId, 'arun_unrelated')).toBeNull()
  })

  it('returns null when bytes or metadata are missing', async () => {
    const { store, root } = setup()
    const bytes = Buffer.from('payload', 'utf8')
    const record = {
      runId: 'arun_1',
      kind: 'staging' as const,
      mediaType: 'application/json',
      bytes
    }
    const stored = await store.put(record)

    expect(await store.get(stored.artifactId, 'arun_1')).not.toBeNull()
    expect(await store.get('f'.repeat(64), 'arun_1')).toBeNull()
    expect(await store.get('not-a-hash', 'arun_1')).toBeNull()
    expect(await store.get('../escape', 'arun_1')).toBeNull()

    rmSync(join(root, stored.artifactId))
    expect(await store.get(stored.artifactId, 'arun_1')).toBeNull()

    await store.put(record)
    rmSync(join(root, `${stored.artifactId}.json`))
    expect(await store.get(stored.artifactId, 'arun_1')).toBeNull()
  })

  it('rejects reusing a corrupted content file of the wrong size', async () => {
    const { store, root } = setup()
    const bytes = Buffer.from('payload', 'utf8')
    const artifactId = sha256Hex(bytes)
    writeFileSync(join(root, artifactId), 'short')

    await expect(
      store.put({
        runId: 'arun_1',
        kind: 'snapshot',
        mediaType: 'application/json',
        bytes
      })
    ).rejects.toThrow('ARTIFACT_CORRUPT')
  })

  it('returns null when stored bytes no longer match the content hash', async () => {
    const { store, root } = setup()
    const bytes = Buffer.from('original', 'utf8')
    const stored = await store.put({
      runId: 'arun_1',
      kind: 'snapshot',
      mediaType: 'application/json',
      bytes
    })
    writeFileSync(join(root, stored.artifactId), 'tampered')

    expect(await store.get(stored.artifactId, 'arun_1')).toBeNull()
  })

  it('returns null when the metadata file is malformed', async () => {
    const { store, root } = setup()
    const bytes = Buffer.from('payload', 'utf8')
    const stored = await store.put({
      runId: 'arun_1',
      kind: 'snapshot',
      mediaType: 'application/json',
      bytes
    })
    writeFileSync(join(root, `${stored.artifactId}.json`), '{"mediaType":42}')

    expect(await store.get(stored.artifactId, 'arun_1')).toBeNull()
  })
})
