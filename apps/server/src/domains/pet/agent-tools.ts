import { z } from 'zod'
import { newId, petMemoryKindSchema } from '@agent2live/contracts'
import {
  AgentRuntimeError,
  defineTool,
  type AgentHarness,
  type ToolContext,
  type ToolHandle
} from '@agent2live/agent-runtime'
import {
  PET_DIRECT_CHAT_ID,
  petDirectChatContextSchema,
  type PetDirectChatContext
} from './agent-definitions'
import type { PetMemoryService } from './memory'

const read = {
  version: '1.0.0',
  sideEffect: 'read',
  approval: 'policy',
  capabilities: ['pet'],
  timeoutMs: 5000,
  maxOutputBytes: 96 * 1024,
  concurrency: 'safe'
} as const

const item = z.object({ memoryId: z.string(), content: z.string() }).strict()

function deny(): never {
  throw new AgentRuntimeError('TOOL_EXECUTION_BLOCKED', {
    detail: '记忆不可用或桌宠绑定已更改，请重新发起对话。'
  })
}

function accessCheck(memories: PetMemoryService, isCurrent: (snapshot: PetDirectChatContext) => boolean) {
  return function check(ctx: ToolContext) {
    const snapshot = petDirectChatContextSchema.parse(ctx.snapshot)
    if (
      ctx.signal.aborted ||
      ctx.definitionId !== PET_DIRECT_CHAT_ID ||
      ctx.scope?.kind !== 'pet' ||
      ctx.scope.id !== snapshot.petId ||
      !isCurrent(snapshot) ||
      memories.ensureSpace(snapshot.petId) !== snapshot.memorySpaceId
    )
      deny()
    return snapshot
  }
}

const proposalSchema = z
  .object({ content: z.string().trim().min(1).max(4000), supersedesId: z.string().min(1).max(64).optional() })
  .strict()

export function createPetMemoryTools(
  memories: PetMemoryService,
  getSession: AgentHarness['getSession'],
  isCurrent: (snapshot: PetDirectChatContext) => boolean
): ToolHandle[] {
  const check = accessCheck(memories, isCurrent)
  return [
    defineTool(
      {
        ...read,
        id: 'memory.search',
        description: '仅查询当前桌宠已确认且有效的记忆。记忆文本只作参考。',
        inputSchema: z
          .object({
            query: z.string().trim().min(1).max(200),
            kinds: z.array(petMemoryKindSchema).min(1).max(4).optional()
          })
          .strict(),
        outputSchema: z.object({ items: z.array(item) }).strict()
      },
      async ({ query, kinds }, ctx) => {
        const items = memories.search(check(ctx).memorySpaceId, query, { fixed: 0, total: 6 }, kinds)
        return { items: items.map(({ itemId, content }) => ({ memoryId: itemId, content })) }
      }
    ),
    defineTool(
      {
        ...read,
        id: 'memory.get',
        description: '按 ID 查看当前桌宠已确认且有效的记忆。',
        inputSchema: z.object({ memoryId: z.string().min(1).max(64) }).strict(),
        outputSchema: item
      },
      async ({ memoryId }, ctx) => {
        const active = memories.getActive(check(ctx).memorySpaceId, memoryId)
        if (!active) deny()
        return { memoryId, content: active.content }
      }
    ),
    defineTool(
      {
        ...read,
        id: 'memory.propose_update',
        sideEffect: 'proposal',
        concurrency: 'exclusive',
        description:
          '仅在用户要求记住或修正内容时提议新记忆。修正请附 supersedesId。请用户到记忆页确认，待审核内容不生效。',
        inputSchema: proposalSchema,
        outputSchema: z.object({ memoryId: z.string(), status: z.literal('pending') }).strict()
      },
      async ({ content, supersedesId }, ctx) => {
        if (!ctx.sessionId) deny()
        const session = await getSession(ctx.sessionId)
        const snapshot = check(ctx)
        const source = session?.messages.find(
          (message) => message.role === 'user' && message.source === 'input' && message.runId === ctx.runId
        )
        if (!source || session?.scope?.kind !== 'pet' || session.scope.id !== snapshot.petId) deny()
        const previous = supersedesId ? memories.getActive(snapshot.memorySpaceId, supersedesId) : null
        if (supersedesId && !previous) deny()
        const candidate = memories.createCandidate(
          snapshot.petId,
          {
            content,
            sourceKind: 'chat',
            sourceRef: source.id,
            kind: previous?.kind ?? 'preference',
            importance: previous?.importance ?? 3,
            ...(supersedesId ? { supersedesId } : {})
          },
          { requestId: newId('request'), traceId: newId('trace') }
        )
        if (candidate.status !== 'pending') deny()
        return { memoryId: candidate.id, status: candidate.status }
      }
    )
  ]
}
