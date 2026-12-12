import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, expect, it } from 'vitest'
import { openDatabase } from '../../db/client'
import { migrate } from '../../db/migrate'
import { AuditService, type AuditInput } from '../audit'

const migrations = fileURLToPath(new URL('../../../../migrations', import.meta.url))

const cleanups: Array<() => void> = []

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
})

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'audit-service-'))
  const db = openDatabase(join(dir, 'audit.sqlite'))
  migrate(db, migrations)
  cleanups.push(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return { db, audit: new AuditService(db, { now: () => 1000 }) }
}

function input(metadata: NonNullable<AuditInput['metadata']>): AuditInput {
  return {
    actor: { kind: 'local-user' },
    action: 'asset.created',
    targetType: 'asset',
    targetId: 'ast_1',
    outcome: 'success',
    requestId: 'req_1',
    traceId: 'trc_1',
    metadata
  }
}

function storedMetadata(db: ReturnType<typeof openDatabase>): unknown {
  const row = db.prepare('select metadata_json from audit_events order by seq desc limit 1').get() as
    | { metadata_json: string }
    | undefined
  return row === undefined ? undefined : JSON.parse(row.metadata_json)
}

it('replaces secret-like keys with a placeholder before insert', () => {
  const { db, audit } = setup()
  audit.append(
    input({
      secret: 's',
      token: 't',
      password: 'p',
      apiKey: 'k',
      authorization: 'Bearer a',
      proof: 'pr',
      cookie: 'c',
      keep: 'ok'
    })
  )
  expect(storedMetadata(db)).toEqual({
    secret: '[redacted]',
    token: '[redacted]',
    password: '[redacted]',
    apiKey: '[redacted]',
    authorization: '[redacted]',
    proof: '[redacted]',
    cookie: '[redacted]',
    keep: 'ok'
  })
})

it('redacts nested metadata structures', () => {
  const { db, audit } = setup()
  audit.append(
    input({
      keep: 'ok',
      nested: { authorization: 'Bearer x', items: [{ proof: 'p', count: 2 }] }
    } as unknown as NonNullable<AuditInput['metadata']>)
  )
  expect(storedMetadata(db)).toEqual({
    keep: 'ok',
    nested: { authorization: '[redacted]', items: [{ proof: '[redacted]', count: 2 }] }
  })
})

it('does not mutate caller metadata', () => {
  const { audit } = setup()
  const metadata = { token: 't', keep: 'ok' }
  audit.append(input(metadata))
  expect(metadata).toEqual({ token: 't', keep: 'ok' })
})

it('still rejects prompt, message and absolute path metadata', () => {
  const { db, audit } = setup()
  const cases = [{ promptText: 'hidden' }, { message: 'hidden' }, { note: '/Users/alice/private/model.png' }]
  for (const metadata of cases) {
    expect(() => audit.append(input(metadata))).toThrow(/AUDIT_METADATA_FORBIDDEN/)
  }
  const count = db.prepare('select count(*) as n from audit_events').get() as { n: number }
  expect(count.n).toBe(0)
})

it('allows structural proposal schema and prompt hash values without prompt bodies', () => {
  const { db, audit } = setup()
  audit.append(
    input({
      proposalSchema: 'live2d-board-prompt/1',
      promptHash: 'a'.repeat(64)
    })
  )
  expect(storedMetadata(db)).toEqual({
    proposalSchema: 'live2d-board-prompt/1',
    promptHash: 'a'.repeat(64)
  })
})

it('applies the size limit to the redacted serialization', () => {
  const { db, audit } = setup()
  audit.append(input({ token: 'x'.repeat(30_000) }))
  expect(storedMetadata(db)).toEqual({ token: '[redacted]' })
  expect(() => audit.append(input({ keep: 'x'.repeat(30_000) }))).toThrow(/AUDIT_METADATA_TOO_LARGE/)
})
