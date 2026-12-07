import { z } from 'zod'
import { layerOperationsSchema } from './live2d-layer-operations'

/** 一次图层助手运行只接受用户明确的意图、选区与目标层；row version 冻结用户看到的版本。 */
export const startLive2DLayerAgentRunInputSchema = z
  .object({
    intent: z.string().min(1).max(4000),
    /** 用户没有绘制像素选区时为空；有 mask 且 layer 为空时表示文档坐标选区。 */
    selectionMaskAssetId: z.string().min(1).max(64).nullable(),
    /** 旧版图层局部 mask 的所属图层；跨图层文档选区及整层运行均为空。 */
    selectionLayerId: z.string().min(1).max(64).nullable(),
    targetLayerIds: z.array(z.string().min(1).max(64)).min(1).max(256),
    expectedDocumentRowVersion: z.number().int().positive(),
    sessionId: z.string().min(1).max(64).optional(),
    causedByRunId: z.string().min(1).max(64).optional(),
    model: z
      .object({ connectionId: z.string().min(1).max(64), modelId: z.string().min(1).max(128) })
      .strict()
      .optional()
  })
  .strict()

export type StartLive2DLayerAgentRunInput = z.infer<typeof startLive2DLayerAgentRunInputSchema>

export const LIVE2D_LAYER_AGENT_PROPOSAL_SCHEMA = 'live2d-layer-agent-proposal/1'

const proposalAssetIdSchema = z.string().min(1).max(64)

/**
 * 图层次优提案只携带声明式操作与可核对证据；像素资产必须先由工具登记，
 * 预览资产同样以 id 引用，最终由宿主在收尾阶段验证注册状态与基底。
 */
export const live2dLayerAgentProposalSchema = z
  .object({
    intent: z.string().min(1).max(4000),
    /** 空数组表示模型明确无法形成可应用改动；宿主只展示摘要，不创建候选。 */
    operations: layerOperationsSchema.min(0),
    evidence: z
      .object({
        summary: z.string().min(1).max(2000),
        previewAssetIds: z.array(proposalAssetIdSchema).max(16),
        sandboxRunId: z.string().min(1).max(64).optional()
      })
      .strict()
  })
  .strict()

export type Live2DLayerAgentProposal = z.infer<typeof live2dLayerAgentProposalSchema>
