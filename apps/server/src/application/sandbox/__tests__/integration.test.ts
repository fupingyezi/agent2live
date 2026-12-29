import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type Database from 'better-sqlite3'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { newId, sha256Hex } from '@agent2live/contracts'
import {
  createAgentHarness,
  type AgentDefinition,
  type AgentProviderGateway
} from '@agent2live/agent-runtime'
import { type SandboxRunResult } from '../backend'
import { createSandboxTools, SANDBOX_EXECUTE_TOOL_ID } from '../tool'
import { createAgentStore } from '../../agent/store'
import { openDatabase } from '../../../platform/db/client'
import { migrate } from '../../../platform/db/migrate'
import { systemClock } from '../../../platform/services/clock'
import { createMacSandboxManager } from '../manager'

const migrations = fileURLToPath(new URL('../../../../migrations', import.meta.url))

/** 单入口执行场景只注册工具集合里的执行工具，保持原有审批与权限范围。 */
function sandboxExecuteHandle(backend: ReturnType<typeof createMacSandboxManager>) {
  return createSandboxTools(backend).filter((tool) => tool.id === SANDBOX_EXECUTE_TOOL_ID)
}
const cleanups: Array<() => void> = []
const darwin = it.skipIf(process.platform !== 'darwin')

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
})

interface SandboxAuditRow {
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

interface SandboxSetup {
  dir: string
  realDir: string
  db: Database.Database
  manager: ReturnType<typeof createMacSandboxManager>
  runId: string
  ingested: Array<{ bytes: number; mimeType: string; sourceRef: string; modelRef: string }>
}

// 审计行引用父 run；先落一行最小的 agent_runs，外键成立时 sandbox 行才会真正写入。
function seedAgentRun(db: Database.Database, runId: string): void {
  db.prepare('insert into agent_sessions (id, created_at) values (?, ?)').run(`ases_${runId}`, 1)
  db.prepare(
    `insert into agent_runs
       (id, session_id, parent_run_id, definition_id, definition_version, scope_kind, scope_id, status,
        input_hash, context_json, provider_connection_id, provider_model_id, idempotency_key,
        output_json, error_code, created_at, finished_at)
     values (?, ?, null, 'sandbox.integration', '1.0.0', 'sandboxTest', ?, 'running', 'seed', '{}', null, null, ?, null, null, 1, null)`
  ).run(runId, `ases_${runId}`, runId, `idem_${runId}`)
}

function setup(
  options: {
    runId?: string
    seedParent?: boolean
    runtime?: { nodePath: string; electronAsNode: boolean }
    runnerDeadlineMs?: number
  } = {}
): SandboxSetup {
  const dir = mkdtempSync(join(tmpdir(), 'sandbox-integration-'))
  const realDir = realpathSync(dir)
  const db = openDatabase(join(dir, 'db.sqlite'))
  migrate(db, migrations)
  const runId = options.runId ?? 'arun_it'
  if (options.seedParent !== false) seedAgentRun(db, runId)
  const ingested: SandboxSetup['ingested'] = []
  let sequence = 0
  const manager = createMacSandboxManager({
    dataDir: dir,
    db,
    clock: { now: () => Date.now() },
    ids: { next: () => `asin_it_${++sequence}` },
    ...(options.runtime === undefined ? {} : { runtime: options.runtime }),
    ...(options.runnerDeadlineMs === undefined ? {} : { runnerDeadlineMs: options.runnerDeadlineMs }),
    assets: {
      openContent: (assetId: string) => ({
        asset: { id: assetId, mediaType: 'image/png' } as never,
        bytes: Buffer.from('pngbytes')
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
        return { asset: { id: 'ast_ok' }, created: false } as never
      }
    }
  })
  cleanups.push(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return { dir, realDir, db, manager, runId, ingested }
}

function auditRows(db: Database.Database, runId: string): SandboxAuditRow[] {
  return db
    .prepare('select * from agent_sandbox_runs where run_id = ? order by created_at asc, id asc')
    .all(runId) as SandboxAuditRow[]
}

function auditRow(db: Database.Database, runId: string): SandboxAuditRow {
  const rows = auditRows(db, runId)
  expect(rows).toHaveLength(1)
  return rows[0]!
}

function expectSuccess(result: SandboxRunResult): asserts result is Extract<SandboxRunResult, { ok: true }> {
  if (!result.ok) throw new Error(`expected sandbox success, got ${result.code}: ${result.detail ?? ''}`)
}

function expectFailure(result: SandboxRunResult): asserts result is Extract<SandboxRunResult, { ok: false }> {
  if (result.ok) throw new Error('expected the sandbox run to fail')
}

function abortSignal(): AbortSignal {
  return new AbortController().signal
}

function processesContaining(marker: string): string[] {
  const listing = execFileSync('ps', ['-ww', '-axo', 'pid=,command='], { encoding: 'utf8' })
  return listing
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && line.includes(marker))
}

async function waitForNoProcesses(marker: string): Promise<string[]> {
  let lingering = processesContaining(marker)
  for (let attempt = 0; attempt < 40 && lingering.length > 0; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 50))
    lingering = processesContaining(marker)
  }
  return lingering
}

const successScript = `
export async function main(ctx) {
  const { writeFileSync } = await import('node:fs')
  writeFileSync(ctx.output('out.png'), new Uint8Array([1, 2, 3]))
  return { outputs: [{ name: 'out.png', mediaType: 'image/png' }], notes: ['ok'] }
}`

const networkScript = `
export async function main() {
  const net = await import('node:net')
  const socket = net.connect(80, '1.1.1.1')
  await new Promise((resolve) => socket.on('error', resolve))
  throw new Error('unreachable')
}`

const childProcessScript = `
export async function main() {
  const cp = await import('node:child_process')
  cp.execSync('id')
  return { outputs: [] }
}`

const hangingScript = `export async function main() { await new Promise(() => setInterval(() => {}, 1000)) }`

describe('macOS sandbox integration', () => {
  darwin('reports availability after a passing probe', { timeout: 60_000 }, async () => {
    const { manager } = setup()
    const availability = await manager.availability()
    expect(availability.available).toBe(true)
    expect(availability.backend).toBe('macos-sandbox-exec')
    expect(availability.runtimeVersion).toMatch(/^\d+\.\d+\.\d+/)
    expect(availability.profileVersion).toBe(`node${availability.runtimeVersion!.split('.')[0]}-typescript/1`)
  })

  darwin('runs scripts with the bundled Electron Helper runtime', { timeout: 120_000 }, async () => {
    const repoRoot = fileURLToPath(new URL('../../../../../../', import.meta.url))
    const requireFromDesktop = createRequire(join(repoRoot, 'apps/desktop/package.json'))
    const electronBinary = requireFromDesktop('electron') as unknown
    expect(typeof electronBinary).toBe('string')
    const binary = electronBinary as string
    expect(existsSync(binary)).toBe(true)
    const helper = join(
      dirname(binary),
      '..',
      'Frameworks',
      'Electron Helper.app',
      'Contents',
      'MacOS',
      'Electron Helper'
    )
    expect(existsSync(helper)).toBe(true)
    const { db, manager, runId } = setup({ runtime: { nodePath: helper, electronAsNode: true } })
    const availability = await manager.availability()
    expect(availability).toMatchObject({ available: true, backend: 'macos-sandbox-exec' })
    expect(availability.profileVersion).toMatch(/^electron-node\d+-typescript\/1$/)
    expect(availability.runtimeVersion).toMatch(/^\d+\.\d+\.\d+/)
    const result = await manager.run({
      runId,
      timeoutMs: 30_000,
      inputs: [],
      signal: abortSignal(),
      script: {
        language: 'javascript',
        source: `
export async function main(ctx) {
  const { writeFileSync } = await import('node:fs')
  writeFileSync(ctx.output('electron.png'), new Uint8Array([4, 2]))
  return { outputs: [{ name: 'electron.png', mediaType: 'image/png' }] }
}`
      }
    })
    expectSuccess(result)
    expect(result.manifest.outputs[0]).toMatchObject({
      name: 'electron.png',
      sha256: sha256Hex(new Uint8Array([4, 2])),
      bytes: 2,
      assetId: 'ast_ok'
    })
    const row = auditRow(db, runId)
    expect(row).toMatchObject({
      backend: 'macos-sandbox-exec',
      profile_version: availability.profileVersion,
      status: 'succeeded',
      exit_code: 0
    })
    const manifest = JSON.parse(row.manifest_json!) as { runtimeVersion?: string }
    expect(manifest.runtimeVersion).toBe(availability.runtimeVersion)
  })

  darwin(
    'stops a hung script with the runner self-deadline and leaves no orphan',
    { timeout: 60_000 },
    async () => {
      const { db, manager, runId, realDir } = setup({ runnerDeadlineMs: 300 })
      const started = Date.now()
      const result = await manager.run({
        runId,
        timeoutMs: 5000,
        inputs: [],
        signal: abortSignal(),
        script: { language: 'javascript', source: hangingScript }
      })
      expectFailure(result)
      expect(result.code).toBe('SANDBOX_TIMEOUT')
      expect(Date.now() - started).toBeLessThan(4000)
      expect(auditRow(db, runId)).toMatchObject({
        status: 'timeout',
        manifest_json: null
      })
      expect(await waitForNoProcesses(realDir)).toEqual([])
    }
  )

  darwin('runs a script and returns a verified manifest', { timeout: 60_000 }, async () => {
    const { db, manager, runId, ingested } = setup()
    const availability = await manager.availability()
    const result = await manager.run({
      runId,
      timeoutMs: 20_000,
      inputs: [],
      signal: abortSignal(),
      script: { language: 'typescript', source: successScript }
    })
    expectSuccess(result)
    expect(result.manifest.outputs[0]).toMatchObject({
      name: 'out.png',
      mediaType: 'image/png',
      sha256: sha256Hex(new Uint8Array([1, 2, 3])),
      bytes: 3,
      assetId: 'ast_ok'
    })
    expect(result.manifest.notes).toEqual(['ok'])
    expect(ingested).toEqual([
      { bytes: 3, mimeType: 'image/png', sourceRef: 'sandbox:asin_it_1', modelRef: 'sandbox-runner' }
    ])
    const row = auditRow(db, runId)
    expect(row).toMatchObject({
      id: 'asin_it_1',
      run_id: runId,
      backend: 'macos-sandbox-exec',
      profile_version: availability.profileVersion,
      runner_version: 'runner/1',
      status: 'succeeded',
      exit_code: 0,
      signal: null,
      input_hashes_json: '[]',
      script_hash: sha256Hex(successScript)
    })
    const manifest = JSON.parse(row.manifest_json!) as {
      outputs: unknown[]
      profileVersion?: string
      runtimeVersion?: string
      metrics?: { heapUsedBytes?: number }
    }
    expect(manifest.profileVersion).toBe(availability.profileVersion)
    expect(manifest.runtimeVersion).toBe(availability.runtimeVersion)
    expect(manifest.outputs[0]).toMatchObject({
      name: 'out.png',
      sha256: sha256Hex(new Uint8Array([1, 2, 3])),
      bytes: 3,
      assetId: 'ast_ok'
    })
    expect(manifest.metrics?.heapUsedBytes).toBeGreaterThan(0)
  })

  darwin('denies network access', { timeout: 60_000 }, async () => {
    const { db, manager, runId } = setup()
    const result = await manager.run({
      runId,
      timeoutMs: 10_000,
      inputs: [],
      signal: abortSignal(),
      script: { language: 'javascript', source: networkScript }
    })
    expectFailure(result)
    expect(result.code).toBe('SANDBOX_SCRIPT_FAILED')
    expect(auditRow(db, runId)).toMatchObject({
      status: 'failed',
      exit_code: 1,
      manifest_json: null
    })
  })

  darwin('denies writes outside the output directory', { timeout: 60_000 }, async () => {
    const { db, manager, runId, realDir } = setup()
    const marker = join(realDir, 'escape-marker')
    const result = await manager.run({
      runId,
      timeoutMs: 10_000,
      inputs: [],
      signal: abortSignal(),
      script: {
        language: 'javascript',
        source: `
export async function main() {
  const fs = await import('node:fs')
  fs.writeFileSync(${JSON.stringify(marker)}, 'x')
  return { outputs: [] }
}`
      }
    })
    expectFailure(result)
    expect(result.code).toBe('SANDBOX_SCRIPT_FAILED')
    expect(existsSync(marker)).toBe(false)
    expect(auditRow(db, runId)).toMatchObject({
      status: 'failed',
      exit_code: 1,
      manifest_json: null
    })
  })

  darwin('denies child processes', { timeout: 60_000 }, async () => {
    const { db, manager, runId } = setup()
    const result = await manager.run({
      runId,
      timeoutMs: 10_000,
      inputs: [],
      signal: abortSignal(),
      script: { language: 'javascript', source: childProcessScript }
    })
    expectFailure(result)
    expect(result.code).toBe('SANDBOX_SCRIPT_FAILED')
    expect(auditRow(db, runId)).toMatchObject({
      status: 'failed',
      exit_code: 1,
      manifest_json: null
    })
  })

  darwin('kills the process group on timeout', { timeout: 60_000 }, async () => {
    const { db, manager, runId, realDir } = setup()
    const started = Date.now()
    const result = await manager.run({
      runId,
      timeoutMs: 1500,
      inputs: [],
      signal: abortSignal(),
      script: { language: 'javascript', source: hangingScript }
    })
    expectFailure(result)
    expect(result.code).toBe('SANDBOX_TIMEOUT')
    const elapsed = Date.now() - started
    expect(elapsed).toBeGreaterThanOrEqual(1000)
    expect(elapsed).toBeLessThan(10_000)
    expect(auditRow(db, runId)).toMatchObject({
      status: 'timeout',
      exit_code: null,
      signal: 'SIGKILL',
      manifest_json: null
    })
    // 超时路径必须连子进程组一起杀掉；命令行的 run 根是本次运行独有的定位标记。
    expect(await waitForNoProcesses(realDir)).toEqual([])
  })

  darwin(
    'ignores script-declared hashes and uses runner-computed evidence',
    { timeout: 60_000 },
    async () => {
      const { db, manager, runId } = setup()
      const result = await manager.run({
        runId,
        timeoutMs: 20_000,
        inputs: [],
        signal: abortSignal(),
        script: {
          language: 'javascript',
          source: `
export async function main(ctx) {
  const fs = await import('node:fs')
  fs.writeFileSync(ctx.output('forged.png'), 'abc')
  return {
    outputs: [
      { name: 'forged.png', mediaType: 'image/png', sha256: '${'f'.repeat(64)}', bytes: 999 }
    ]
  }
}`
        }
      })
      expectSuccess(result)
      expect(result.manifest.outputs[0]).toMatchObject({
        name: 'forged.png',
        sha256: sha256Hex('abc'),
        bytes: 3
      })
      const row = auditRow(db, runId)
      expect(row).toMatchObject({ status: 'succeeded', exit_code: 0 })
      const manifest = JSON.parse(row.manifest_json!) as { outputs: unknown[] }
      expect(manifest.outputs[0]).toMatchObject({ sha256: sha256Hex('abc'), bytes: 3 })
    }
  )
})

describe('sandbox tool through the agent harness', () => {
  darwin(
    'executes sandbox.execute_script after preview and explicit approval',
    { timeout: 120_000 },
    async () => {
      const { db, manager } = setup({ seedParent: false })
      const availability = await manager.availability()
      const store = createAgentStore({ db, clock: systemClock })
      const scriptSource = `
export async function main(ctx) {
  const { writeFileSync } = await import('node:fs')
  writeFileSync(ctx.output('sandbox-out.png'), new Uint8Array([9, 8, 7]))
  return { outputs: [{ name: 'sandbox-out.png', mediaType: 'image/png' }], notes: ['harness'] }
}`
      const definition: AgentDefinition = {
        id: 'test.sandboxHarness',
        version: '1.0.0',
        kind: 'single',
        systemPrompt: 'run one sandbox script and propose the result',
        allowedTools: ['sandbox.execute_script'],
        outputSchema: z.object({ summary: z.string() }).strict(),
        proposalSchema: 'sandbox-harness/1',
        ambiguityHandling: 'fail_with_questions',
        projection: null,
        limits: {}
      }
      let steps = 0
      const gateway: AgentProviderGateway = {
        async chat() {
          steps += 1
          if (steps === 1) {
            return {
              text: '',
              toolCalls: [
                {
                  id: 'call_sandbox',
                  name: 'sandbox.execute_script',
                  argumentsJson: JSON.stringify({
                    script: { language: 'javascript', source: scriptSource },
                    inputs: []
                  })
                }
              ],
              usage: null,
              providerRequestId: null
            }
          }
          return { text: '{"summary":"done"}', toolCalls: [], usage: null, providerRequestId: null }
        }
      }
      const approvalPreviews = new Map<string, string>()
      const harness = createAgentHarness({
        approvalPreviews,
        definitions: [definition],
        toolGateway: { list: () => sandboxExecuteHandle(manager) },
        providerGateways: gateway,
        runStore: store,
        eventSink: store,
        eventBus: store,
        clock: systemClock,
        ids: { next: (kind) => newId(kind) },
        ownerId: 'sandbox-test',
        media: {
          async resolve() {
            throw new Error('media is not used by this definition')
          }
        }
      })
      try {
        const run = await harness.createRun({
          definitionId: definition.id,
          definitionVersion: definition.version,
          scope: { kind: 'sandboxTest', id: 'case-1' },
          context: { goal: 'run sandbox script' },
          provider: { connectionId: 'conn_mock', modelId: 'mock-model' },
          idempotencyKey: 'k-sandbox-harness'
        })
        const settled = await approveAndWait(harness, approvalPreviews, scriptSource, run.id)
        expect(settled.status).toBe('completed')
        expect(settled.output).toMatchObject({ kind: 'proposal', payload: { summary: 'done' } })
        expect(steps).toBe(2)

        verifyApproval(db, run.id)
        const row = auditRow(db, run.id)
        expect(row).toMatchObject({
          backend: 'macos-sandbox-exec',
          profile_version: availability.profileVersion,
          runner_version: 'runner/1',
          status: 'succeeded',
          exit_code: 0,
          script_hash: sha256Hex(scriptSource)
        })
        const manifest = JSON.parse(row.manifest_json!) as {
          schemaVersion: string
          outputs: unknown[]
        }
        expect(manifest.schemaVersion).toBe('sandbox-manifest/1')
        expect(manifest.outputs[0]).toMatchObject({
          name: 'sandbox-out.png',
          mediaType: 'image/png',
          sha256: sha256Hex(new Uint8Array([9, 8, 7])),
          bytes: 3,
          assetId: 'ast_ok'
        })

        const events = await store.readEvents(run.id, 0)
        expect(events.find((event) => event.kind === 'tool.result')?.payload).toMatchObject({
          result: {
            ok: true,
            output: {
              schemaVersion: 'sandbox-manifest/1',
              outputs: [{ name: 'sandbox-out.png', bytes: 3, assetId: 'ast_ok' }]
            }
          }
        })
      } finally {
        await harness.close()
      }
    }
  )
})

async function approveAndWait(
  harness: ReturnType<typeof createAgentHarness>,
  approvalPreviews: Map<string, string>,
  scriptSource: string,
  runId: string
) {
  for (let i = 0; i < 200 && !approvalPreviews.size; i++)
    await new Promise((resolve) => setTimeout(resolve, 25))
  const [id, text] = [...approvalPreviews][0]!
  expect(text).toContain(scriptSource)
  await harness.decideApproval(id, 'approved')
  const settled = await harness.awaitTerminal(runId)
  expect(approvalPreviews.size).toBe(0)
  return settled
}

function verifyApproval(db: Database.Database, runId: string) {
  const invocation = db
    .prepare(
      `select status, policy_rule from agent_tool_invocations
             where run_id = ? and tool_id = 'sandbox.execute_script'`
    )
    .all(runId)
  expect(invocation).toEqual([{ status: 'succeeded', policy_rule: 'APPROVAL_ALWAYS' }])
  expect(db.prepare('select count(*) as count from agent_approvals where run_id = ?').get(runId)).toEqual({
    count: 1
  })
}
