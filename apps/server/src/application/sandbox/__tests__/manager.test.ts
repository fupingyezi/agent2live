import { createHash } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type Database from 'better-sqlite3'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { openDatabase } from '../../../platform/db/client'
import { migrate } from '../../../platform/db/migrate'
import { MAX_LOG_BYTES, MAX_OUTPUT_BYTES, MAX_OUTPUT_FILES, createMacSandboxManager } from '../manager'

const migrations = fileURLToPath(new URL('../../../../migrations', import.meta.url))
const cleanups: Array<() => void> = []

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
})

function sha256(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex')
}

function seedAgentRun(db: Database.Database, id: string): void {
  db.prepare('insert or ignore into agent_sessions (id, created_at) values (?, ?)').run(`ases_seed_${id}`, 1)
  db.prepare(
    `insert into agent_runs
       (id, session_id, parent_run_id, definition_id, definition_version, scope_kind, scope_id, status,
        input_hash, context_json, provider_connection_id, provider_model_id, idempotency_key,
        output_json, error_code, created_at, finished_at)
     values (?, ?, null, 'test.definition', '1.0.0', 'test', ?, 'running', 'input', '{"input":{"sourceArtAssetId":"ast_in"}}', null, null, ?, null, null, 1, null)`
  ).run(id, `ases_seed_${id}`, id, `idem_${id}`)
}

function setup(overrides: Record<string, unknown> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'sandbox-manager-'))
  return setupAt(dir, overrides)
}

function setupAt(dir: string, overrides: Record<string, unknown> = {}) {
  const db = openDatabase(join(dir, 'db.sqlite'))
  migrate(db, migrations)
  seedAgentRun(db, 'arun_1')
  cleanups.push(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const ingested: Array<{ bytes: number; mimeType: string; sourceRef: string; modelRef: string }> = []
  let sandboxRunSequence = 0
  const manager = createMacSandboxManager({
    dataDir: dir,
    db,
    clock: { now: () => 1000 },
    ids: { next: () => `asin_${String(++sandboxRunSequence).padStart(2, '0')}` },
    platform: 'darwin',
    probe: async () => ({
      available: true,
      backend: 'macos-sandbox-exec',
      profileVersion: 'node22-typescript/1',
      runtimeVersion: '22.23.2'
    }),
    assets: {
      openContent: (id: string) => ({
        asset: { mediaType: 'image/png' } as never,
        bytes: Buffer.from(id)
      }),
      ingestGenerated: async (input: {
        bytes: Buffer
        mimeType: string
        sourceRef: string
        modelRef: string
      }) => {
        ingested.push({
          bytes: input.bytes.length,
          mimeType: input.mimeType,
          sourceRef: input.sourceRef,
          modelRef: input.modelRef
        })
        return { asset: { id: `ast_${ingested.length}` } } as never
      }
    },
    ...overrides
  })
  return { dir, db, manager, ingested }
}

interface FakeOutput {
  name: string
  mediaType: string
  bytes: string
  tamperedHash?: boolean
  claimedBytes?: number
  symlinkTo?: string
}

interface FakeTreeEntry {
  name: string
  kind?: 'file' | 'dir'
  mode?: number
  content?: string
  sparseBytes?: number
  symlinkTo?: string
  children?: FakeTreeEntry[]
}

function writeTreeEntry(parent: string, entry: FakeTreeEntry): void {
  const target = join(parent, entry.name)
  if (entry.kind === 'dir') {
    mkdirSync(target, { recursive: true })
    for (const child of entry.children ?? []) writeTreeEntry(target, child)
    if (entry.mode !== undefined) chmodSync(target, entry.mode)
    return
  }
  if (entry.symlinkTo !== undefined) {
    symlinkSync(entry.symlinkTo, target)
    return
  }
  if (entry.sparseBytes !== undefined) {
    writeFileSync(target, '')
    truncateSync(target, entry.sparseBytes)
    return
  }
  writeFileSync(target, entry.content ?? '')
}

interface SpawnCall {
  command: string
  args: string[]
  options: {
    cwd?: string
    env?: NodeJS.ProcessEnv
    detached?: boolean
    stdio?: unknown
  }
  profile: string
  entrySource: string
  stagedInputs: Array<{ name: string; sha256: string }>
}

function fakeSpawn(options: {
  exitCode?: number
  signal?: string
  outputs?: FakeOutput[]
  stdout?: string
  stderr?: string
  writeFiles?: boolean
  noEvidence?: boolean
  outputTree?: FakeTreeEntry[]
  evidenceTree?: FakeTreeEntry[]
  calls?: SpawnCall[]
}) {
  return ((
    command: string,
    args: string[],
    spawnOptions: { env: NodeJS.ProcessEnv; cwd?: string; detached?: boolean; stdio?: unknown }
  ) => {
    const runRoot = spawnOptions.env.A2L_RUN_ROOT!
    const inputDir = join(runRoot, 'input')
    options.calls?.push({
      command,
      args,
      options: spawnOptions,
      profile: readFileSync(args[1]!, 'utf8'),
      entrySource: readFileSync(spawnOptions.env.A2L_ENTRY!, 'utf8'),
      stagedInputs: readdirSync(inputDir)
        .sort()
        .map((name) => ({ name, sha256: sha256(readFileSync(join(inputDir, name))) }))
    })
    mkdirSync(join(runRoot, 'output'), { recursive: true })
    mkdirSync(join(runRoot, 'evidence'), { recursive: true })
    for (const entry of options.outputTree ?? []) writeTreeEntry(join(runRoot, 'output'), entry)
    for (const entry of options.evidenceTree ?? []) writeTreeEntry(join(runRoot, 'evidence'), entry)
    const outputs = (options.outputs ?? []).map((output) => {
      const bytes = Buffer.from(output.bytes)
      try {
        if (options.writeFiles !== false) {
          if (output.symlinkTo) {
            symlinkSync(output.symlinkTo, join(runRoot, 'output', output.name))
          } else {
            writeFileSync(join(runRoot, 'output', output.name), bytes)
          }
        }
      } catch {
        // 非法名称（如 ".."）由被测实现拒绝，夹具不需要为此失败。
      }
      const hash = createHash('sha256').update(bytes).digest('hex')
      return {
        name: output.name,
        mediaType: output.mediaType,
        sha256: output.tamperedHash ? 'f'.repeat(64) : hash,
        bytes: output.claimedBytes ?? bytes.length
      }
    })
    if (options.noEvidence !== true) {
      writeFileSync(join(runRoot, 'evidence', 'result.json'), JSON.stringify({ outputs, notes: [] }))
    }
    const listeners: Record<string, Array<(...args: unknown[]) => void>> = {}
    const child = {
      pid: 4242,
      stdout: {
        on: (event: string, handler: (chunk: Buffer) => void) => {
          if (event === 'data' && options.stdout) handler(Buffer.from(options.stdout))
        }
      },
      stderr: {
        on: (event: string, handler: (chunk: Buffer) => void) => {
          if (event === 'data' && options.stderr) handler(Buffer.from(options.stderr))
        }
      },
      on: (event: string, handler: (...args: unknown[]) => void) => {
        ;(listeners[event] ??= []).push(handler)
        if (event === 'close') {
          queueMicrotask(() => handler(options.exitCode ?? 0, options.signal ?? null))
        }
        return child
      },
      kill: () => true
    }
    return child as never
  }) as never
}

function hangingSpawn(state: {
  emitClose: ((code: number | null, signal: string | null) => void) | null
  spawned: Promise<void>
}) {
  let resolveSpawned: (() => void) | null = null
  state.spawned = new Promise((resolveSpawnedPromise) => {
    resolveSpawned = resolveSpawnedPromise
  })
  return (() => {
    const listeners: Record<string, Array<(...args: unknown[]) => void>> = {}
    const child = {
      pid: 424_242,
      stdout: { on: () => undefined },
      stderr: { on: () => undefined },
      on: (event: string, handler: (...args: unknown[]) => void) => {
        ;(listeners[event] ??= []).push(handler)
        return child
      },
      kill: () => true
    }
    state.emitClose = (code, signal) => {
      for (const handler of listeners.close ?? []) handler(code, signal)
    }
    resolveSpawned?.()
    return child as never
  }) as never
}

function rowFor(db: Database.Database, id = 'asin_01') {
  return db.prepare('select * from agent_sandbox_runs where id = ?').get(id) as
    | {
        id: string
        run_id: string
        backend: string
        profile_version: string
        runner_version: string
        script_hash: string
        input_hashes_json: string
        status: string
        exit_code: number | null
        signal: string | null
        duration_ms: number
        stdout_digest: string | null
        stderr_digest: string | null
        manifest_json: string | null
        created_at: number
      }
    | undefined
}

describe('MacSandboxManager availability', () => {
  it('is unavailable on non-darwin platforms', async () => {
    const { manager } = setup({ platform: 'linux' })
    const availability = await manager.availability()
    expect(availability.available).toBe(false)
    expect(availability.reason).toContain('darwin')
  })

  it('propagates probe failures as unavailable', async () => {
    const { manager } = setup({
      probe: async () => ({
        available: false,
        backend: 'unavailable',
        profileVersion: 'node22-typescript/1',
        reason: 'denied'
      })
    })
    expect((await manager.availability()).available).toBe(false)
  })

  it('turns a throwing probe into an unavailable result', async () => {
    const { manager } = setup({
      probe: async () => {
        throw new Error('boom')
      }
    })
    const availability = await manager.availability()
    expect(availability.available).toBe(false)
    expect(typeof availability.reason).toBe('string')
  })
})

describe('MacSandboxManager run staging', () => {
  it('creates the run root, stages inputs, and cleans up on success', async () => {
    const { dir, manager } = setup({
      spawnImpl: fakeSpawn({ exitCode: 0, outputs: [{ name: 'a.png', mediaType: 'image/png', bytes: 'xx' }] })
    })
    const result = await manager.run({
      runId: 'arun_1',
      timeoutMs: 1000,
      script: { language: 'javascript', source: 'export async function main() {}' },
      inputs: [{ assetId: 'ast_in', name: 'ref.png' }],
      signal: new AbortController().signal
    })
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.manifest.outputs[0]!.name).toBe('a.png')
    const sandboxRoot = join(dir, 'sandbox', 'arun_1')
    expect(existsSync(sandboxRoot) ? readdirSync(sandboxRoot) : []).toEqual([])
  })

  it('adds ingested asset ids to the manifest and records the run row', async () => {
    const { db, manager, ingested } = setup({
      spawnImpl: fakeSpawn({
        outputs: [{ name: 'a.png', mediaType: 'image/webp', bytes: 'xx' }]
      })
    })
    const source = 'export async function main() {}'
    const result = await manager.run({
      runId: 'arun_1',
      timeoutMs: 1000,
      script: { language: 'javascript', source },
      inputs: [{ assetId: 'ast_in', name: 'ref.png' }],
      signal: new AbortController().signal
    })
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.manifest.outputs[0]).toMatchObject({
        name: 'a.png',
        mediaType: 'image/webp',
        assetId: 'ast_1'
      })
    }
    expect(ingested).toEqual([
      { bytes: 2, mimeType: 'image/webp', sourceRef: 'sandbox:asin_01', modelRef: 'sandbox-runner' }
    ])
    expect(rowFor(db)).toMatchObject({
      id: 'asin_01',
      run_id: 'arun_1',
      backend: 'macos-sandbox-exec',
      profile_version: 'node22-typescript/1',
      runner_version: 'runner/1',
      status: 'succeeded',
      exit_code: 0,
      signal: null,
      created_at: 1000
    })
    const row = rowFor(db)!
    expect(row.script_hash).toBe(sha256(source))
    expect(JSON.parse(row.input_hashes_json)).toEqual([{ name: 'ref.png', sha256: sha256('ast_in') }])
    expect(JSON.parse(row.manifest_json!)).toMatchObject({
      profileVersion: 'node22-typescript/1',
      runnerVersion: 'runner/1',
      runtimeVersion: '22.23.2'
    })
    expect(JSON.parse(row.manifest_json!).outputs[0]).toMatchObject({
      name: 'a.png',
      assetId: 'ast_1',
      sha256: sha256('xx'),
      bytes: 2
    })
  })

  it('records the tool call id in the stored manifest', async () => {
    const { db, manager } = setup({
      spawnImpl: fakeSpawn({ outputs: [{ name: 'a.png', mediaType: 'image/png', bytes: 'xx' }] })
    })
    const result = await manager.run({
      runId: 'arun_1',
      toolCallId: 'call_sandbox_1',
      timeoutMs: 1000,
      script: { language: 'javascript', source: 'void 0' },
      inputs: [],
      signal: new AbortController().signal
    })
    expect(result.ok).toBe(true)
    expect(JSON.parse(rowFor(db)!.manifest_json!).toolCallId).toBe('call_sandbox_1')
  })

  it('spawns sandbox-exec with a realpathed root, minimal env, and the runner entry', async () => {
    const calls: SpawnCall[] = []
    const { dir, manager } = setup({
      nodePath: '/opt/node/bin/node',
      spawnImpl: fakeSpawn({
        calls,
        outputs: [{ name: 'a.png', mediaType: 'image/png', bytes: 'xx' }]
      })
    })
    const signal = new AbortController().signal
    const result = await manager.run({
      runId: 'arun_1',
      timeoutMs: 1000,
      script: { language: 'typescript', source: 'export async function main() {}' },
      inputs: [{ assetId: 'ast_in', name: 'ref.png' }],
      signal
    })
    expect(result.ok).toBe(true)
    const realRoot = join(realpathSync(dir), 'sandbox', 'arun_1', 'asin_01')
    expect(calls).toHaveLength(1)
    const call = calls[0]!
    expect(call.command).toBe('/usr/bin/sandbox-exec')
    expect(call.args[0]).toBe('-f')
    expect(call.args[1]).toBe(join(realRoot, 'profile.sbpl'))
    expect(call.args[2]).toBe('/opt/node/bin/node')
    expect(call.args).toContain(`--allow-fs-read=${realRoot}`)
    expect(call.args).toContain(`--allow-fs-write=${realRoot}/output`)
    expect(call.args).toContain('--max-old-space-size=512')
    expect(call.args.at(-1)).toBe(join(realRoot, 'runtime', 'runner.mjs'))
    expect(call.options.detached).toBe(true)
    expect(call.options.cwd).toBe(realRoot)
    expect(call.options.stdio).toEqual(['ignore', 'pipe', 'pipe'])
    expect(call.options.env).toEqual({
      PATH: '/usr/bin:/bin',
      HOME: realRoot,
      TMPDIR: join(realRoot, 'output'),
      A2L_RUN_ROOT: realRoot,
      A2L_ENTRY: join(realRoot, 'script', 'main.ts'),
      A2L_DEADLINE_MS: '1000'
    })
    expect(call.profile).toContain(`(subpath "${realRoot}/input")`)
    expect(call.entrySource).toBe('export async function main() {}')
    expect(call.stagedInputs).toEqual([{ name: 'ref.png', sha256: sha256('ast_in') }])
  })

  it('passes a runner self-deadline that tests can override', async () => {
    const calls: SpawnCall[] = []
    const { manager } = setup({
      runnerDeadlineMs: 300,
      spawnImpl: fakeSpawn({
        calls,
        outputs: [{ name: 'a.png', mediaType: 'image/png', bytes: 'xx' }]
      })
    })
    const result = await manager.run({
      runId: 'arun_1',
      timeoutMs: 60_000,
      script: { language: 'javascript', source: 'void 0' },
      inputs: [],
      signal: new AbortController().signal
    })
    expect(result.ok).toBe(true)
    expect(calls[0]!.options.env!.A2L_DEADLINE_MS).toBe('300')
  })

  it('honors AGENT2LIVE_SANDBOX_NODE and realpaths the node binary', async () => {
    const calls: SpawnCall[] = []
    const { dir, manager } = setup({ spawnImpl: fakeSpawn({ calls }) })
    const nodeFile = join(dir, 'node-runtime')
    writeFileSync(nodeFile, '')
    const previous = process.env.AGENT2LIVE_SANDBOX_NODE
    process.env.AGENT2LIVE_SANDBOX_NODE = nodeFile
    try {
      const result = await manager.run({
        runId: 'arun_1',
        timeoutMs: 1000,
        script: { language: 'javascript', source: 'void 0' },
        inputs: [],
        signal: new AbortController().signal
      })
      expect(result.ok).toBe(true)
      expect(calls[0]!.args[2]).toBe(realpathSync(nodeFile))
    } finally {
      if (previous === undefined) delete process.env.AGENT2LIVE_SANDBOX_NODE
      else process.env.AGENT2LIVE_SANDBOX_NODE = previous
    }
  })

  it('keeps the run root when AGENT2LIVE_SANDBOX_KEEP_RUNS is set', async () => {
    const { dir, manager } = setup({
      spawnImpl: fakeSpawn({ outputs: [{ name: 'a.png', mediaType: 'image/png', bytes: 'xx' }] })
    })
    const previous = process.env.AGENT2LIVE_SANDBOX_KEEP_RUNS
    process.env.AGENT2LIVE_SANDBOX_KEEP_RUNS = '1'
    try {
      const result = await manager.run({
        runId: 'arun_1',
        timeoutMs: 1000,
        script: { language: 'javascript', source: 'void 0' },
        inputs: [],
        signal: new AbortController().signal
      })
      expect(result.ok).toBe(true)
      expect(
        existsSync(join(realpathSync(dir), 'sandbox', 'arun_1', 'asin_01', 'evidence', 'result.json'))
      ).toBe(true)
    } finally {
      if (previous === undefined) delete process.env.AGENT2LIVE_SANDBOX_KEEP_RUNS
      else process.env.AGENT2LIVE_SANDBOX_KEEP_RUNS = previous
    }
  })

  it('does not fail when the parent agent run row is absent', async () => {
    const { db, manager } = setup({
      spawnImpl: fakeSpawn({ outputs: [{ name: 'a.png', mediaType: 'image/png', bytes: 'xx' }] })
    })
    db.prepare('delete from agent_runs where id = ?').run('arun_1')
    db.prepare('delete from agent_sessions where id = ?').run('ases_seed_arun_1')
    const result = await manager.run({
      runId: 'arun_1',
      timeoutMs: 1000,
      script: { language: 'javascript', source: 'void 0' },
      inputs: [],
      signal: new AbortController().signal
    })
    expect(result.ok).toBe(true)
    expect(rowFor(db)).toBeUndefined()
  })

  it('rejects input names that resolve outside the input directory', async () => {
    const calls: SpawnCall[] = []
    const { manager, db } = setup({ spawnImpl: fakeSpawn({ calls }) })
    for (const name of ['.', '..', '../escape.png']) {
      const result = await manager.run({
        runId: 'arun_1',
        timeoutMs: 1000,
        script: { language: 'javascript', source: 'void 0' },
        inputs: [{ assetId: 'ast_in', name }],
        signal: new AbortController().signal
      })
      expect(result).toMatchObject({ ok: false, code: 'SANDBOX_INPUT_INVALID' })
    }
    expect(calls).toHaveLength(0)
    expect(
      db.prepare('select id from agent_sandbox_runs where run_id = ? and status = ?').all('arun_1', 'failed')
    ).toHaveLength(3)
  })
})

describe('MacSandboxManager run staging', function unreadableInputs() {
  it('fails closed when a staged input asset cannot be read', async () => {
    const calls: SpawnCall[] = []
    const { manager } = setup({
      spawnImpl: fakeSpawn({ calls }),
      assets: {
        openContent: () => {
          throw new Error('ASSET_NOT_FOUND')
        },
        ingestGenerated: async () => ({ asset: { id: 'ast_1' } }) as never
      }
    })
    const result = await manager.run({
      runId: 'arun_1',
      timeoutMs: 1000,
      script: { language: 'javascript', source: 'void 0' },
      inputs: [{ assetId: 'ast_missing', name: 'ref.png' }],
      signal: new AbortController().signal
    })
    expect(result).toMatchObject({ ok: false, code: 'SANDBOX_INPUT_INVALID' })
    expect(calls).toHaveLength(0)
  })
})

describe('MacSandboxManager manifest verification', () => {
  it('rejects manifests whose hash does not match the file and cleans up', async () => {
    const { dir, db, manager } = setup({
      spawnImpl: fakeSpawn({
        exitCode: 0,
        outputs: [{ name: 'a.png', mediaType: 'image/png', bytes: 'xx', tamperedHash: true }]
      })
    })
    const result = await manager.run({
      runId: 'arun_1',
      timeoutMs: 1000,
      script: { language: 'javascript', source: 'void 0' },
      inputs: [],
      signal: new AbortController().signal
    })
    expect(result).toMatchObject({ ok: false, code: 'SANDBOX_MANIFEST_INVALID' })
    expect(rowFor(db)).toMatchObject({ status: 'manifest_invalid', manifest_json: null })
    const sandboxRoot = join(dir, 'sandbox', 'arun_1')
    expect(existsSync(sandboxRoot) ? readdirSync(sandboxRoot) : []).toEqual([])
  })

  it('rejects more outputs than the limit', async () => {
    const { db, manager } = setup({
      spawnImpl: fakeSpawn({
        exitCode: 0,
        outputs: Array.from({ length: MAX_OUTPUT_FILES + 1 }, (_, index) => ({
          name: `o${index}.png`,
          mediaType: 'image/png',
          bytes: 'x'
        }))
      })
    })
    const result = await manager.run({
      runId: 'arun_1',
      timeoutMs: 1000,
      script: { language: 'javascript', source: 'void 0' },
      inputs: [],
      signal: new AbortController().signal
    })
    expect(result).toMatchObject({ ok: false, code: 'SANDBOX_LIMIT_EXCEEDED' })
    expect(rowFor(db)).toMatchObject({ status: 'limit_exceeded' })
  })

  it('rejects traversal names and dot segments', async () => {
    for (const name of ['../escape.png', '.', '..']) {
      const { manager } = setup({
        spawnImpl: fakeSpawn({
          outputs: [{ name, mediaType: 'image/png', bytes: 'x' }],
          writeFiles: false
        })
      })
      const result = await manager.run({
        runId: 'arun_1',
        timeoutMs: 1000,
        script: { language: 'javascript', source: 'void 0' },
        inputs: [],
        signal: new AbortController().signal
      })
      expect(result).toMatchObject({ ok: false, code: 'SANDBOX_MANIFEST_INVALID' })
    }
  })

  it('rejects duplicate output names in the evidence manifest', async () => {
    const { manager } = setup({
      spawnImpl: fakeSpawn({
        outputs: [
          { name: 'a.png', mediaType: 'image/png', bytes: 'x' },
          { name: 'a.png', mediaType: 'image/png', bytes: 'x' }
        ]
      })
    })
    const result = await manager.run({
      runId: 'arun_1',
      timeoutMs: 1000,
      script: { language: 'javascript', source: 'void 0' },
      inputs: [],
      signal: new AbortController().signal
    })
    expect(result).toMatchObject({ ok: false, code: 'SANDBOX_MANIFEST_INVALID' })
  })

  it('rejects a claimed output that does not exist', async () => {
    const { manager } = setup({
      spawnImpl: fakeSpawn({
        outputs: [{ name: 'missing.png', mediaType: 'image/png', bytes: 'x' }],
        writeFiles: false
      })
    })
    const result = await manager.run({
      runId: 'arun_1',
      timeoutMs: 1000,
      script: { language: 'javascript', source: 'void 0' },
      inputs: [],
      signal: new AbortController().signal
    })
    expect(result).toMatchObject({ ok: false, code: 'SANDBOX_MANIFEST_INVALID' })
  })

  it('rejects a symlinked output that is not a flat file', async () => {
    const { manager } = setup({
      spawnImpl: fakeSpawn({
        outputs: [{ name: 'link.png', mediaType: 'image/png', bytes: 'x', symlinkTo: '/etc/hosts' }]
      })
    })
    const result = await manager.run({
      runId: 'arun_1',
      timeoutMs: 1000,
      script: { language: 'javascript', source: 'void 0' },
      inputs: [],
      signal: new AbortController().signal
    })
    expect(result).toMatchObject({ ok: false, code: 'SANDBOX_MANIFEST_INVALID' })
  })

  it('rejects a declared byte size that differs from the file', async () => {
    const { manager } = setup({
      spawnImpl: fakeSpawn({
        outputs: [{ name: 'a.png', mediaType: 'image/png', bytes: 'xx', claimedBytes: 3 }]
      })
    })
    const result = await manager.run({
      runId: 'arun_1',
      timeoutMs: 1000,
      script: { language: 'javascript', source: 'void 0' },
      inputs: [],
      signal: new AbortController().signal
    })
    expect(result).toMatchObject({ ok: false, code: 'SANDBOX_MANIFEST_INVALID' })
  })

  it('rejects declared bytes above the total budget', async () => {
    const { manager } = setup({
      spawnImpl: fakeSpawn({
        outputs: [
          {
            name: 'bomb.png',
            mediaType: 'image/png',
            bytes: 'x',
            claimedBytes: MAX_OUTPUT_BYTES + 1
          }
        ],
        writeFiles: false
      })
    })
    const result = await manager.run({
      runId: 'arun_1',
      timeoutMs: 1000,
      script: { language: 'javascript', source: 'void 0' },
      inputs: [],
      signal: new AbortController().signal
    })
    expect(result).toMatchObject({ ok: false, code: 'SANDBOX_LIMIT_EXCEEDED' })
  })

  it('rejects a missing or malformed result.json', async () => {
    const missing = setup({
      spawnImpl: fakeSpawn({ noEvidence: true })
    })
    const missingResult = await missing.manager.run({
      runId: 'arun_1',
      timeoutMs: 1000,
      script: { language: 'javascript', source: 'void 0' },
      inputs: [],
      signal: new AbortController().signal
    })
    expect(missingResult).toMatchObject({ ok: false, code: 'SANDBOX_MANIFEST_INVALID' })

    const malformed = setup({
      spawnImpl: ((_command: string, _args: string[], spawnOptions: { env: NodeJS.ProcessEnv }) => {
        const runRoot = spawnOptions.env.A2L_RUN_ROOT!
        mkdirSync(join(runRoot, 'output'), { recursive: true })
        mkdirSync(join(runRoot, 'evidence'), { recursive: true })
        writeFileSync(join(runRoot, 'evidence', 'result.json'), '{not json')
        const child = {
          pid: 4242,
          stdout: { on: () => undefined },
          stderr: { on: () => undefined },
          on: (event: string, handler: (...args: unknown[]) => void) => {
            if (event === 'close') queueMicrotask(() => handler(0, null))
            return child
          },
          kill: () => true
        }
        return child as never
      }) as never
    })
    const malformedResult = await malformed.manager.run({
      runId: 'arun_1',
      timeoutMs: 1000,
      script: { language: 'javascript', source: 'void 0' },
      inputs: [],
      signal: new AbortController().signal
    })
    expect(malformedResult).toMatchObject({ ok: false, code: 'SANDBOX_MANIFEST_INVALID' })
  })

  it('maps asset ingestion failures to an invalid manifest', async () => {
    const { manager } = setup({
      spawnImpl: fakeSpawn({ outputs: [{ name: 'a.png', mediaType: 'image/png', bytes: 'x' }] }),
      assets: {
        openContent: (id: string) => ({ asset: { mediaType: 'image/png' } as never, bytes: Buffer.from(id) }),
        ingestGenerated: async () => {
          throw new Error('ASSET_INVALID')
        }
      }
    })
    const result = await manager.run({
      runId: 'arun_1',
      timeoutMs: 1000,
      script: { language: 'javascript', source: 'void 0' },
      inputs: [],
      signal: new AbortController().signal
    })
    expect(result).toMatchObject({ ok: false, code: 'SANDBOX_MANIFEST_INVALID' })
  })
})

describe('MacSandboxManager evidence artifacts', () => {
  it('stores the manifest as evidence and records evidenceArtifactId', async () => {
    const records: Array<Parameters<import('@agent2live/agent-runtime').ArtifactStore['put']>[0]> = []
    const { db, manager } = setup({
      spawnImpl: fakeSpawn({ outputs: [{ name: 'a.png', mediaType: 'image/png', bytes: 'xx' }] }),
      artifacts: {
        put: async (record: (typeof records)[number]) => {
          records.push(record)
          return { artifactId: 'evidence_sha', hash: 'evidence_sha' }
        },
        get: async () => null
      }
    })
    const result = await manager.run({
      runId: 'arun_1',
      timeoutMs: 1000,
      script: { language: 'javascript', source: 'void 0' },
      inputs: [],
      signal: new AbortController().signal
    })
    expect(result.ok).toBe(true)
    expect(records).toHaveLength(1)
    const record = records[0]!
    expect(record).toMatchObject({
      runId: 'arun_1',
      kind: 'evidence',
      mediaType: 'application/json',
      meta: {
        sandboxRunId: 'asin_01',
        profileVersion: 'node22-typescript/1',
        runnerVersion: 'runner/1',
        runtimeVersion: '22.23.2'
      }
    })
    const artifactManifest = JSON.parse(Buffer.from(record.bytes).toString('utf8'))
    expect(artifactManifest.outputs[0]).toMatchObject({ name: 'a.png', assetId: 'ast_1' })
    expect(artifactManifest.evidenceArtifactId).toBeUndefined()
    const stored = JSON.parse(rowFor(db)!.manifest_json!)
    expect(stored.evidenceArtifactId).toBe('evidence_sha')
    expect(stored.outputs[0]).toMatchObject({ name: 'a.png', assetId: 'ast_1' })
  })

  it('keeps a successful run when the evidence store fails', async () => {
    const { manager } = setup({
      spawnImpl: fakeSpawn({ outputs: [{ name: 'a.png', mediaType: 'image/png', bytes: 'xx' }] }),
      artifacts: {
        put: async () => {
          throw new Error('disk full')
        },
        get: async () => null
      }
    })
    const result = await manager.run({
      runId: 'arun_1',
      timeoutMs: 1000,
      script: { language: 'javascript', source: 'void 0' },
      inputs: [],
      signal: new AbortController().signal
    })
    expect(result.ok).toBe(true)
  })
})

describe('MacSandboxManager output tree accounting', () => {
  it('rejects an undeclared output file above the single-file cap', async () => {
    const { db, manager } = setup({
      spawnImpl: fakeSpawn({
        outputTree: [{ name: 'bomb.bin', sparseBytes: 40 * 1024 * 1024 }]
      })
    })
    const result = await manager.run({
      runId: 'arun_1',
      timeoutMs: 1000,
      script: { language: 'javascript', source: 'void 0' },
      inputs: [],
      signal: new AbortController().signal
    })
    expect(result).toMatchObject({ ok: false, code: 'SANDBOX_LIMIT_EXCEEDED' })
    expect(rowFor(db)).toMatchObject({ status: 'limit_exceeded' })
  })

  it('rejects an undeclared many-file output tree', async () => {
    const { manager } = setup({
      spawnImpl: fakeSpawn({
        outputTree: Array.from({ length: MAX_OUTPUT_FILES + 1 }, (_, index) => ({
          name: `undeclared-${index}.bin`,
          content: 'x'
        }))
      })
    })
    const result = await manager.run({
      runId: 'arun_1',
      timeoutMs: 1000,
      script: { language: 'javascript', source: 'void 0' },
      inputs: [],
      signal: new AbortController().signal
    })
    expect(result).toMatchObject({ ok: false, code: 'SANDBOX_LIMIT_EXCEEDED' })
  })

  it('counts the evidence tree and rejects oversized result.json before parsing', async () => {
    const { manager } = setup({
      spawnImpl: fakeSpawn({
        noEvidence: true,
        evidenceTree: [{ name: 'result.json', sparseBytes: 2 * 1024 * 1024 }]
      })
    })
    const result = await manager.run({
      runId: 'arun_1',
      timeoutMs: 1000,
      script: { language: 'javascript', source: 'void 0' },
      inputs: [],
      signal: new AbortController().signal
    })
    expect(result).toMatchObject({ ok: false, code: 'SANDBOX_LIMIT_EXCEEDED' })
  })

  it('returns a result and removes the run root when a script chmods a directory to 000', async () => {
    const { dir, manager } = setup({
      spawnImpl: fakeSpawn({
        outputTree: [
          {
            name: 'locked',
            kind: 'dir',
            mode: 0o000,
            children: [{ name: 'hidden.bin', content: 'x' }]
          }
        ]
      })
    })
    const result = await manager.run({
      runId: 'arun_1',
      timeoutMs: 1000,
      script: { language: 'javascript', source: 'void 0' },
      inputs: [],
      signal: new AbortController().signal
    })
    expect(result).toMatchObject({ ok: false, code: 'SANDBOX_LIMIT_EXCEEDED' })
    expect(existsSync(join(dir, 'sandbox'))).toBe(false)
  })

  it('removes output symlinks without changing their targets', async () => {
    const spawn = ((_command: string, _args: string[], spawnOptions: { env: NodeJS.ProcessEnv }) => {
      const runRoot = spawnOptions.env.A2L_RUN_ROOT!
      const outside = join(runRoot, '..', '..', '..', 'outside-target.txt')
      writeFileSync(outside, 'x')
      chmodSync(outside, 0o644)
      symlinkSync(outside, join(runRoot, 'output', 'escape.txt'))
      mkdirSync(join(runRoot, 'evidence'), { recursive: true })
      writeFileSync(join(runRoot, 'evidence', 'result.json'), JSON.stringify({ outputs: [], notes: [] }))
      const child = {
        pid: 5150,
        stdout: { on: () => undefined },
        stderr: { on: () => undefined },
        on: (event: string, handler: (...args: unknown[]) => void) => {
          if (event === 'close') queueMicrotask(() => handler(0, null))
          return child
        },
        kill: () => true
      }
      return child as never
    }) as never
    const { dir, manager } = setup({ spawnImpl: spawn })
    const result = await manager.run({
      runId: 'arun_1',
      timeoutMs: 1000,
      script: { language: 'javascript', source: 'void 0' },
      inputs: [],
      signal: new AbortController().signal
    })
    expect(result.ok).toBe(true)
    expect(statSync(join(dir, 'outside-target.txt')).mode & 0o777).toBe(0o644)
  })

  it('kills the child when the output tree crosses limits during the run', async () => {
    vi.useFakeTimers()
    const state: {
      emitClose: ((code: number | null, signal: string | null) => void) | null
      spawned: Promise<void>
    } = { emitClose: null, spawned: Promise.resolve() }
    let resolveSpawned: (() => void) | null = null
    state.spawned = new Promise((resolveSpawnedPromise) => {
      resolveSpawned = resolveSpawnedPromise
    })
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => {
      state.emitClose?.(null, 'SIGKILL')
      return true
    })
    try {
      const spawn = ((_command: string, _args: string[], spawnOptions: { env: NodeJS.ProcessEnv }) => {
        const runRoot = spawnOptions.env.A2L_RUN_ROOT!
        mkdirSync(join(runRoot, 'output'), { recursive: true })
        mkdirSync(join(runRoot, 'evidence'), { recursive: true })
        for (let index = 0; index <= MAX_OUTPUT_FILES; index += 1) {
          writeFileSync(join(runRoot, 'output', `f${index}.bin`), 'x')
        }
        const listeners: Record<string, Array<(...args: unknown[]) => void>> = {}
        const child = {
          pid: 7373,
          stdout: { on: () => undefined },
          stderr: { on: () => undefined },
          on: (event: string, handler: (...args: unknown[]) => void) => {
            ;(listeners[event] ??= []).push(handler)
            return child
          },
          kill: () => true
        }
        state.emitClose = (code, signal) => {
          for (const handler of listeners.close ?? []) handler(code, signal)
        }
        resolveSpawned?.()
        return child as never
      }) as never
      const { manager } = setup({ spawnImpl: spawn })
      const pending = manager.run({
        runId: 'arun_1',
        timeoutMs: 60_000,
        script: { language: 'javascript', source: 'void 0' },
        inputs: [],
        signal: new AbortController().signal
      })
      await state.spawned
      expect(kill).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(500)
      expect(kill).toHaveBeenCalledWith(-7373, 'SIGKILL')
      const result = await pending
      expect(result).toMatchObject({ ok: false, code: 'SANDBOX_LIMIT_EXCEEDED' })
    } finally {
      kill.mockRestore()
      vi.useRealTimers()
    }
  })
})

describe('MacSandboxManager limits and cancellation', () => {
  it('clamps the script wall clock to 150s and kills the process group', async () => {
    vi.useFakeTimers()
    const state: {
      emitClose: ((code: number | null, signal: string | null) => void) | null
      spawned: Promise<void>
    } = { emitClose: null, spawned: Promise.resolve() }
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => {
      state.emitClose?.(null, 'SIGKILL')
      return true
    })
    try {
      const { manager } = setup({ spawnImpl: hangingSpawn(state) })
      const pending = manager.run({
        runId: 'arun_1',
        timeoutMs: 150_000,
        script: { language: 'javascript', source: 'void 0' },
        inputs: [],
        signal: new AbortController().signal
      })
      await state.spawned
      expect(kill).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(149_999)
      expect(kill).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      expect(kill).toHaveBeenCalledWith(-424_242, 'SIGKILL')
      const result = await pending
      expect(result).toMatchObject({ ok: false, code: 'SANDBOX_TIMEOUT', durationMs: 150_000 })
    } finally {
      kill.mockRestore()
      vi.useRealTimers()
    }
  })

  it('kills the process group and reports an aborted run', async () => {
    vi.useFakeTimers()
    const state: {
      emitClose: ((code: number | null, signal: string | null) => void) | null
      spawned: Promise<void>
    } = { emitClose: null, spawned: Promise.resolve() }
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => {
      state.emitClose?.(null, 'SIGKILL')
      return true
    })
    try {
      const { manager } = setup({ spawnImpl: hangingSpawn(state) })
      const controller = new AbortController()
      const pending = manager.run({
        runId: 'arun_1',
        timeoutMs: 150_000,
        script: { language: 'javascript', source: 'void 0' },
        inputs: [],
        signal: controller.signal
      })
      await state.spawned
      controller.abort()
      await vi.advanceTimersByTimeAsync(0)
      expect(kill).toHaveBeenCalledWith(-424_242, 'SIGKILL')
      const result = await pending
      expect(result).toMatchObject({ ok: false, code: 'SANDBOX_SCRIPT_FAILED', detail: 'aborted' })
    } finally {
      kill.mockRestore()
      vi.useRealTimers()
    }
  })

  it('caps stdout and stderr at 64KiB and persists their digests', async () => {
    const { db, manager } = setup({
      spawnImpl: fakeSpawn({
        stdout: 'a'.repeat(100 * 1024),
        stderr: 'b'.repeat(100 * 1024),
        outputs: [{ name: 'a.png', mediaType: 'image/png', bytes: 'xx' }]
      })
    })
    const result = await manager.run({
      runId: 'arun_1',
      timeoutMs: 1000,
      script: { language: 'javascript', source: 'void 0' },
      inputs: [],
      signal: new AbortController().signal
    })
    expect(result.ok).toBe(true)
    expect(rowFor(db)).toMatchObject({
      stdout_digest: sha256('a'.repeat(MAX_LOG_BYTES)),
      stderr_digest: sha256('b'.repeat(MAX_LOG_BYTES))
    })
  })

  it('records an unavailable run without spawning', async () => {
    const calls: SpawnCall[] = []
    const { db, manager } = setup({
      platform: 'linux',
      spawnImpl: fakeSpawn({ calls })
    })
    const result = await manager.run({
      runId: 'arun_1',
      timeoutMs: 1000,
      script: { language: 'javascript', source: 'void 0' },
      inputs: [],
      signal: new AbortController().signal
    })
    expect(result).toMatchObject({ ok: false, code: 'SANDBOX_UNAVAILABLE' })
    expect(calls).toHaveLength(0)
    expect(rowFor(db)).toMatchObject({ status: 'unavailable' })
  })
})

describe('MacSandboxManager fail closed paths', () => {
  it('rejects run ids that would escape the sandbox root', async () => {
    const calls: SpawnCall[] = []
    const { manager } = setup({ spawnImpl: fakeSpawn({ calls }) })
    const result = await manager.run({
      runId: '../arun_1',
      timeoutMs: 1000,
      script: { language: 'javascript', source: 'void 0' },
      inputs: [],
      signal: new AbortController().signal
    })
    expect(result).toMatchObject({ ok: false, code: 'SANDBOX_PROFILE_INVALID' })
    expect(calls).toHaveLength(0)
  })

  it('rejects a data dir whose real path contains a comma', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sandbox,manager-'))
    const calls: SpawnCall[] = []
    const { manager } = setupAt(dir, { spawnImpl: fakeSpawn({ calls }) })
    const result = await manager.run({
      runId: 'arun_1',
      timeoutMs: 1000,
      script: { language: 'javascript', source: 'void 0' },
      inputs: [],
      signal: new AbortController().signal
    })
    expect(result).toMatchObject({ ok: false, code: 'SANDBOX_PROFILE_INVALID' })
    expect(calls).toHaveLength(0)
  })

  it('rejects a node path containing a comma', async () => {
    const calls: SpawnCall[] = []
    const { manager } = setup({
      nodePath: '/opt/node,bin/node',
      spawnImpl: fakeSpawn({ calls })
    })
    const result = await manager.run({
      runId: 'arun_1',
      timeoutMs: 1000,
      script: { language: 'javascript', source: 'void 0' },
      inputs: [],
      signal: new AbortController().signal
    })
    expect(result).toMatchObject({ ok: false, code: 'SANDBOX_PROFILE_INVALID' })
    expect(calls).toHaveLength(0)
  })
})

describe('MacSandboxManager failure diagnostics', () => {
  it('reports non-zero exits as script failures', async () => {
    const { db, manager } = setup({
      spawnImpl: fakeSpawn({ exitCode: 2, stderr: 'boom' })
    })
    const result = await manager.run({
      runId: 'arun_1',
      timeoutMs: 1000,
      script: { language: 'javascript', source: 'void 0' },
      inputs: [],
      signal: new AbortController().signal
    })
    expect(result).toMatchObject({
      ok: false,
      code: 'SANDBOX_SCRIPT_FAILED',
      detail: 'exit:2',
      stderrPreview: 'boom',
      exitCode: 2
    })
    expect(rowFor(db)).toMatchObject({ status: 'failed', exit_code: 2 })
  })
})

it('rejects an asset outside the frozen run before staging', async () => {
  const { manager } = setup({ spawnImpl: fakeSpawn({ exitCode: 0 }) })
  const result = await manager.run({
    runId: 'arun_1',
    timeoutMs: 1000,
    script: { language: 'javascript', source: 'void 0' },
    inputs: [{ assetId: 'ast_other', name: 'other.png' }],
    signal: new AbortController().signal
  })
  expect(result).toMatchObject({ ok: false, code: 'SANDBOX_INPUT_INVALID' })
})
