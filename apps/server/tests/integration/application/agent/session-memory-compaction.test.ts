import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { hashCanonical, newId } from '@agent2live/contracts'
import {
  createAgentHarness,
  estimateHistoryTokens,
  type AgentDefinition,
  type AgentMessage,
  type AgentRunRecord,
  type ProviderChatInput
} from '@agent2live/agent-runtime'
import { openDatabase } from '../../../../src/platform/db/client'
import { migrate } from '../../../../src/platform/db/migrate'
import { createAgentStore } from '../../../../src/application/agent/store'
import { agentSessionCompactionDefinition } from '../../../../src/application/agent/agent-definitions'

const migrations = fileURLToPath(new URL('../../../../migrations', import.meta.url))

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  const pending = cleanups.splice(0)
  const failures: unknown[] = []
  for (const cleanup of pending) {
    try {
      await cleanup()
    } catch (error) {
      failures.push(error)
    }
  }
  if (failures.length > 0) throw failures[0]
})

const layerDefinition: AgentDefinition = {
  id: 'test.layer.session',
  version: '1.0.0',
  kind: 'single',
  systemPolicy: 'Layer Session test assistant.',
  allowedTools: [],
  outputSchema: z.object({ ok: z.boolean(), note: z.string() }).strict(),
  proposalSchema: 'test-layer-session/1',
  ambiguityPolicy: 'fail_with_questions',
  projection: {
    id: 'test.layer.session.context',
    version: '1.0.0',
    project({ snapshot }) {
      const context =
        snapshot !== null && typeof snapshot === 'object' && !Array.isArray(snapshot)
          ? (snapshot as Record<string, unknown>)
          : {}
      const intent = typeof context.intent === 'string' ? context.intent : ''
      const images = Array.isArray(context.images)
        ? context.images.filter((assetId): assetId is string => typeof assetId === 'string')
        : []
      return [
        {
          id: 'layer-context',
          kind: 'sampled' as const,
          text: intent,
          ...(images.length === 0
            ? {}
            : {
                media: images.map((assetId) => ({
                  assetId,
                  mimeType: 'image/png' as const
                }))
              })
        }
      ]
    }
  },
  limits: {
    maxWallTimeMs: 120_000,
    contextBudgetTokens: 16_000
  }
}

interface RuntimeOptions {
  contextBudgetTokens?: number
  seedNoteLength?: number
  summaryFails?: boolean
}

function createRuntime(options: RuntimeOptions = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'session-memory-compaction-'))
  const db = openDatabase(join(dir, 'session.sqlite'))
  migrate(db, migrations)
  let tick = 1_000
  const clock = {
    now() {
      tick += 10
      return tick
    }
  }
  const store = createAgentStore({ db, clock })
  const definition: AgentDefinition = {
    ...layerDefinition,
    limits: {
      ...layerDefinition.limits,
      contextBudgetTokens: options.contextBudgetTokens ?? 16_000
    }
  }
  const summaryMode = { fails: options.summaryFails ?? false }
  const summaryCalls: ProviderChatInput[] = []
  const mainCalls: ProviderChatInput[] = []
  const mediaCalls: string[] = []
  const harness = createAgentHarness({
    definitions: [definition, agentSessionCompactionDefinition],
    toolGateway: { list: () => [] },
    providerGateways: {
      async chat(input) {
        if (input.definitionId === agentSessionCompactionDefinition.id) {
          summaryCalls.push(input)
          if (summaryMode.fails) {
            return { text: '{}', toolCalls: [], usage: null, providerRequestId: null }
          }
          return {
            text: JSON.stringify({
              schemaVersion: 'agent-session-summary/1',
              summary: '用户连续调整了多个图层，并保留了每轮图片的 assetId 索引。',
              openQuestions: [],
              nextStep: '按当前请求继续处理。'
            }),
            toolCalls: [],
            usage: { inputTokens: 20, outputTokens: 10, costUsd: null },
            providerRequestId: null
          }
        }
        mainCalls.push(input)
        const currentText = input.messages.at(-1)?.text ?? ''
        const note = currentText.includes('seed_') ? 'x'.repeat(options.seedNoteLength ?? 7_500) : 'done'
        return {
          text: JSON.stringify({ ok: true, note }),
          toolCalls: [],
          usage: { inputTokens: 10, outputTokens: 5, costUsd: null },
          providerRequestId: null
        }
      }
    },
    runStore: store,
    eventSink: store,
    eventBus: store,
    clock,
    ids: { next: (kind) => newId(kind) },
    ownerId: 'session-memory-integration',
    media: {
      async resolve(assetId) {
        mediaCalls.push(assetId)
        return {
          assetId,
          mimeType: 'image/png',
          data: Buffer.from(assetId),
          hash: hashCanonical(assetId)
        }
      }
    }
  })
  cleanups.push(async () => {
    try {
      await harness.close()
    } finally {
      try {
        db.close()
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    }
  })
  return { db, store, harness, definition, summaryMode, summaryCalls, mainCalls, mediaCalls }
}

function imageIds(run: number): string[] {
  return Array.from({ length: 4 }, (_, index) => `ast_seed_${run}_${index + 1}`)
}

function currentImages(messages: readonly AgentMessage[]): string[] {
  return messages.flatMap((message) => message.images?.map((image) => image.assetId) ?? [])
}

describe('Session memory compaction integration', () => {
  it('keeps five layer runs auditable while bounding ordinary and explicit follow-ups', async () => {
    // 有界装配摘录让会话增长变慢：按默认预算需要更长的逐 run 回复才能触发一次摘要。
    const runtime = createRuntime({ seedNoteLength: 10_000 })
    const { db, store, harness, definition, summaryMode, summaryCalls, mainCalls, mediaCalls } = runtime
    const scope = { kind: 'live2dDocument', id: 'doc_session_memory' }
    const ensured = await harness.ensureSession({
      surface: 'live2d.layers',
      scope
    })
    const sessionId = ensured.session.id
    const provider = { connectionId: 'conn_layer', modelId: 'model_layer' }
    const seedRuns = []

    for (let index = 1; index <= 5; index += 1) {
      const assets = imageIds(index)
      const beforeMediaCalls = mediaCalls.length
      const run = await harness.createRun({
        definitionId: definition.id,
        definitionVersion: definition.version,
        scope,
        sessionId,
        provider,
        idempotencyKey: newId('job'),
        context: {
          intent: `seed_${index}`,
          targetLayerIds: [`layer_${index}`],
          images: assets
        }
      })
      const settled = await harness.awaitTerminal(run.id)
      expect(settled.status).toBe('completed')
      seedRuns.push(settled)
      if (index >= 2) {
        expect(mediaCalls.slice(beforeMediaCalls)).toEqual(assets)
        expect(currentImages(mainCalls.find((call) => call.runId === run.id)!.messages)).toEqual(assets)
      }
    }

    const ordinaryMediaStart = mediaCalls.length
    const ordinary = await harness.createRun({
      definitionId: definition.id,
      definitionVersion: definition.version,
      scope,
      sessionId,
      provider,
      idempotencyKey: newId('job'),
      context: {
        intent: 'reshape_face',
        targetLayerIds: ['face_main'],
        images: []
      }
    })
    expect((await harness.awaitTerminal(ordinary.id)).status).toBe('completed')
    expect(mediaCalls.slice(ordinaryMediaStart)).toEqual([])
    expect(summaryCalls).toHaveLength(1)
    const ordinaryCall = mainCalls.find((call) => call.runId === ordinary.id)!
    expect(JSON.stringify(ordinaryCall.messages)).toContain('imageRef=ast_seed_5_1')
    expect(currentImages(ordinaryCall.messages)).toEqual([])
    expect(estimateHistoryTokens(ordinaryCall.messages)).toBeLessThan(definition.limits.contextBudgetTokens!)

    const memory = await store.getSessionMemory(sessionId)
    expect(memory).toMatchObject({
      sessionId,
      summary: '用户连续调整了多个图层，并保留了每轮图片的 assetId 索引。'
    })
    // 摘要覆盖触发时刻之前的已完成 run；其后 run 仍保留在最近窗口里可审计。
    expect(seedRuns.map((run) => run.id)).toContain(memory?.throughRunId)
    expect(memory?.sourceHash).toMatch(/^[0-9a-f]{64}$/)
    expect(await store.getSessionMemoryFailureCount(sessionId)).toBe(0)

    const summaryRows = db
      .prepare(
        `select id, session_id, parent_run_id
           from agent_runs
          where definition_id = ?
          order by created_at`
      )
      .all(agentSessionCompactionDefinition.id) as Array<{
      id: string
      session_id: string
      parent_run_id: string | null
    }>
    expect(summaryRows).toHaveLength(1)
    expect(summaryRows[0]?.session_id).not.toBe(sessionId)
    expect(summaryRows[0]?.parent_run_id).toBeNull()

    const explicitMediaStart = mediaCalls.length
    const explicit = await harness.createRun({
      definitionId: definition.id,
      definitionVersion: definition.version,
      scope,
      sessionId,
      provider,
      idempotencyKey: newId('job'),
      context: {
        intent: '参考 ast_seed_1_2 再调一次',
        targetLayerIds: ['face_main'],
        images: []
      }
    })
    expect((await harness.awaitTerminal(explicit.id)).status).toBe('completed')
    expect(mediaCalls.slice(explicitMediaStart)).toEqual(['ast_seed_1_2'])
    const explicitCall = mainCalls.find((call) => call.runId === explicit.id)!
    expect(currentImages(explicitCall.messages)).toEqual(['ast_seed_1_2'])
    expect(estimateHistoryTokens(explicitCall.messages)).toBeLessThan(definition.limits.contextBudgetTokens!)

    const sessionRuns = await store.listSessionRuns(sessionId)
    expect(sessionRuns.map((run) => run.id)).toEqual(
      expect.arrayContaining([...seedRuns.map((run) => run.id), ordinary.id, explicit.id])
    )
    expect(sessionRuns.some((run) => run.definitionId === agentSessionCompactionDefinition.id)).toBe(false)
    const sessionEvents = await store.listSessionEvents(sessionId)
    for (const run of seedRuns) {
      expect(sessionEvents.some((event) => event.runId === run.id && event.kind === 'user.message')).toBe(
        true
      )
    }
    expect(await store.listSessionImages(sessionId)).toHaveLength(20)
    expect(summaryMode.fails).toBe(false)
  })

  it('keeps the latest tail after summary failures and stops after three attempts', async () => {
    const runtime = createRuntime({
      contextBudgetTokens: 5_000,
      seedNoteLength: 16_000,
      summaryFails: true
    })
    const { db, store, harness, definition, summaryMode, summaryCalls, mainCalls } = runtime
    const scope = { kind: 'live2dDocument', id: 'doc_session_failure' }
    const ensured = await harness.ensureSession({
      surface: 'live2d.layers',
      scope
    })
    const sessionId = ensured.session.id
    const provider = { connectionId: 'conn_layer', modelId: 'model_layer' }
    const seed = await harness.createRun({
      definitionId: definition.id,
      definitionVersion: definition.version,
      scope,
      sessionId,
      provider,
      idempotencyKey: newId('job'),
      context: {
        intent: 'seed_long',
        targetLayerIds: ['layer_seed'],
        images: []
      }
    })
    expect((await harness.awaitTerminal(seed.id)).status).toBe('completed')

    const attempts: AgentRunRecord[] = []
    for (let index = 0; index < 4; index += 1) {
      const attempt = await harness.createRun({
        definitionId: definition.id,
        definitionVersion: definition.version,
        scope,
        sessionId,
        provider,
        idempotencyKey: newId('job'),
        context: {
          intent: `failure_attempt_${index + 1}`,
          targetLayerIds: ['face_main'],
          images: []
        }
      })
      expect((await harness.awaitTerminal(attempt.id)).status).toBe('completed')
      attempts.push(attempt)
    }

    expect(summaryMode.fails).toBe(true)
    expect(summaryCalls.length).toBeGreaterThan(0)
    expect(await store.getSessionMemoryFailureCount(sessionId)).toBe(3)
    expect(await store.getSessionMemory(sessionId)).toBeNull()
    const summaryRows = db
      .prepare(
        `select count(*) as count
           from agent_runs
          where definition_id = ?`
      )
      .get(agentSessionCompactionDefinition.id) as { count: number }
    expect(summaryRows.count).toBe(3)
    const fourthCall = mainCalls.find((call) => call.runId === attempts.at(-1)!.id)!
    expect(JSON.stringify(fourthCall.messages)).toContain('seed_long')
    expect(estimateHistoryTokens(fourthCall.messages)).toBeLessThan(definition.limits.contextBudgetTokens!)
  })
})
