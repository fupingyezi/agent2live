/** 准备功能区的模型侧工具：角色板生图。 */
import { z } from 'zod'
import {
  boardExpressionRetryActionsSchema,
  live2dBoardGenerationSchema,
  type Live2DDocumentDto
} from '@agent2live/contracts'
import { staticToolUI, defineTool, type ToolHandle, type ToolScope } from '@agent2live/agent-runtime'
import type { Live2DDocumentService } from '../documents'
import { LIVE2D_DOCUMENT_AGENT_SCOPE } from '../scope'

/** 工具回调只拿到 run 标识和取消信号：证据归属由 run 承载，回调不自行读写运行表。 */
export interface PreparationToolContext {
  runId: string
  signal: AbortSignal
}

export const LIVE2D_PREPARATION_AGENT_TOOL_VERSION = '1.0.0'

export const LIVE2D_BOARD_GENERATE_TOOL_ID = 'live2d.board.generate'

const GENERATE_MAX_OUTPUT_BYTES = 64 * 1024

const entityIdSchema = z.string().min(1).max(64)

const hashSchema = z.string().regex(/^[0-9a-f]{64}$/)

export const live2dBoardGenerateInputSchema = z
  .object({
    projectVersionId: entityIdSchema,
    boardPromptHash: hashSchema,
    generationSeq: z.number().int().positive(),
    providerConnectionId: entityIdSchema.optional(),
    modelId: z.string().min(1).max(128).optional(),
    imageSize: z.string().min(1).max(32).optional(),
    retryMainAssetId: entityIdSchema.optional(),
    retryMainHash: hashSchema.optional(),
    retryActions: boardExpressionRetryActionsSchema.optional()
  })
  .strict()

export type Live2DBoardGenerateInput = z.infer<typeof live2dBoardGenerateInputSchema>

export type BoardGenerateCallback = (
  input: Live2DBoardGenerateInput,
  context: PreparationToolContext
) =>
  | ReturnType<typeof live2dBoardGenerationSchema.parse>
  | Promise<ReturnType<typeof live2dBoardGenerationSchema.parse>>

function stateString(state: Record<string, unknown>, key: string): string | null {
  const value = state[key]
  return typeof value === 'string' && value.length > 0 ? value : null
}

function requirePreparationDocument(document: Live2DDocumentDto, projectVersionId: string): void {
  if (document.kind !== 'preparation') {
    throw new Error(`live2d preparation tools require a preparation document, got ${document.kind}`)
  }
  if (projectVersionId !== document.live2dProjectVersionId) {
    throw new Error('live2d preparation tool projectVersionId does not match the bound document')
  }
}

interface PreparationScopeInput {
  toolId: string
  documents: Pick<Live2DDocumentService, 'get'>
  validate(value: unknown, document: Live2DDocumentDto): void
}

/**
 * 绑定只由宿主按 run 的 scope 与工具输入共同解析：模型给的版本和提示词 hash
 * 都必须命中当前文档，文档被改写后基底比对会先于审批拒绝调用。
 */
function preparationScope(input: PreparationScopeInput): ToolScope {
  return {
    kinds: [LIVE2D_DOCUMENT_AGENT_SCOPE],
    requiresBase: true,
    async resolveBinding(value, context) {
      if (context.run.scope.kind !== LIVE2D_DOCUMENT_AGENT_SCOPE) {
        throw new Error(`${input.toolId} requires a live2dDocument run scope`)
      }
      const document = input.documents.get(context.run.scope.id)
      input.validate(value, document)
      return {
        rootScope: context.run.scope,
        resource: {
          kind: LIVE2D_DOCUMENT_AGENT_SCOPE,
          id: context.run.scope.id,
          baseHash: document.contentHash
        }
      }
    }
  }
}

function parseScopeInput<T>(schema: z.ZodType<T>, value: unknown, toolId: string): T {
  const parsed = schema.safeParse(value)
  if (!parsed.success) {
    throw new Error(`${toolId} input is invalid for scope binding`)
  }
  return parsed.data
}

/** 角色板生成只读取文档中已经应用的提示词 hash，模型无法替换正文或伪造序号。 */
export function createPreparationBoardToolHandles(input: {
  documents: Pick<Live2DDocumentService, 'get'>
  generate: BoardGenerateCallback
}): readonly ToolHandle[] {
  const scope = preparationScope({
    toolId: LIVE2D_BOARD_GENERATE_TOOL_ID,
    documents: input.documents,
    validate(value, document) {
      const parsed = parseScopeInput(live2dBoardGenerateInputSchema, value, LIVE2D_BOARD_GENERATE_TOOL_ID)
      requirePreparationDocument(document, parsed.projectVersionId)
      const currentHash = stateString(document.state, 'boardPromptHash')
      if (currentHash === null || currentHash !== parsed.boardPromptHash) {
        throw new Error(`${LIVE2D_BOARD_GENERATE_TOOL_ID} boardPromptHash is stale`)
      }
    }
  })
  const generate = defineTool({
    id: LIVE2D_BOARD_GENERATE_TOOL_ID,
    ui: staticToolUI('other', '生成角色板'),
    version: LIVE2D_PREPARATION_AGENT_TOOL_VERSION,
    description: '按冻结的角色板提示词生成单角色主视图与角色板参考图。',
    inputSchema: live2dBoardGenerateInputSchema,
    outputSchema: live2dBoardGenerationSchema,
    sideEffect: 'external',
    approval: 'never',
    capabilities: ['network'],
    scope,
    timeoutMs: 900_000,
    maxOutputBytes: GENERATE_MAX_OUTPUT_BYTES,
    concurrency: 'exclusive',
    execute: async (value, context) => input.generate(value, { runId: context.runId, signal: context.signal })
  })
  return [generate]
}
