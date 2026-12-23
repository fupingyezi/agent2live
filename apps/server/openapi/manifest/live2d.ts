import { z } from 'zod'
import {
  createLive2DProjectInputSchema,
  createLive2DProjectVersionInputSchema,
  decisionLive2DAuditInputSchema,
  generateReadyArtInputSchema,
  live2dBoardGenerateInputSchema,
  live2dBoardPromptInputSchema,
  live2dBoardPromptReplaceInputSchema,
  markLive2DPreparationReadyInputSchema,
  markHandoffReadyInputSchema,
  openLive2DProjectVersionInputSchema,
  patchLive2DDocumentInputSchema,
  planPreparationInputSchema,
  recordModelStageValidationInputSchema,
  saveFacialPartsInputSchema,
  setLive2DStageInputSchema,
  startModelBuildInputSchema,
  startLive2DAuditInputSchema,
  startLive2DLayerAgentRunInputSchema,
  startLive2DLayerStateRunInputSchema,
  startLive2DRigAgentRunInputSchema,
  startLive2DSeeThroughRunInputSchema
} from '@agent2live/contracts'
import { id, json, params, type OperationSpec } from './types'

export const live2dOperations: OperationSpec[] = [
  {
    group: 'live2d',
    method: 'POST',
    path: '/api/v1/art-projects/:id/live2d-projects',
    operationId: 'live2d.projects.create',
    tag: 'Live2D',
    summary: '从活动立绘创建 Live2D 项目',
    params: params({ id: id('artp') }),
    request: { kind: 'json', schema: createLive2DProjectInputSchema },
    headers: ['idempotency-key'],
    responseHeaders: ['etag', 'location'],
    responses: { 201: json('Live2DProjectDto') }
  },
  {
    group: 'live2d',
    method: 'GET',
    path: '/api/v1/art-projects/:id/live2d-projects',
    operationId: 'live2d.projects.list',
    tag: 'Live2D',
    summary: '列出艺术项目下的 Live2D 项目',
    params: params({ id: id('artp') }),
    responses: { 200: json('Live2DProjectListResponse') }
  },
  {
    group: 'live2d',
    method: 'GET',
    path: '/api/v1/live2d-projects/:id',
    operationId: 'live2d.projects.get',
    tag: 'Live2D',
    summary: '获取 Live2D 项目',
    params: params({ id: id('l2d') }),
    responseHeaders: ['etag'],
    responses: { 200: json('Live2DProjectDto') }
  },
  {
    group: 'live2d',
    method: 'GET',
    path: '/api/v1/live2d-projects/:id/versions',
    operationId: 'live2d.versions.list',
    tag: 'Live2D',
    summary: '列出 Live2D 项目版本',
    params: params({ id: id('l2d') }),
    responses: { 200: json('Live2DProjectVersionListResponse') }
  },
  {
    group: 'live2d',
    method: 'POST',
    path: '/api/v1/live2d-projects/:id/versions',
    operationId: 'live2d.versions.create',
    tag: 'Live2D',
    summary: '从来源立绘创建 Live2D 项目版本',
    description:
      '响应体是新版本 DTO，ETag 与新版本 rowVersion 一致；这次写入推进后的 Live2D 项目 rowVersion 由 x-live2d-project-row-version 返回，后续 active-version 条件写继续使用该值。',
    params: params({ id: id('l2d') }),
    request: { kind: 'json', schema: createLive2DProjectVersionInputSchema },
    headers: ['if-match', 'idempotency-key'],
    responseHeaders: ['etag', 'location', 'x-live2d-project-row-version'],
    responses: { 201: json('Live2DProjectVersionDto') }
  },
  {
    group: 'live2d',
    method: 'PATCH',
    path: '/api/v1/live2d-projects/:id/active-version',
    operationId: 'live2d.versions.open',
    tag: 'Live2D',
    summary: '切换到历史 Live2D 项目版本',
    params: params({ id: id('l2d') }),
    request: { kind: 'json', schema: openLive2DProjectVersionInputSchema },
    headers: ['if-match'],
    responseHeaders: ['etag'],
    responses: { 200: json('Live2DProjectDto') }
  },
  {
    group: 'live2d',
    method: 'GET',
    path: '/api/v1/live2d-project-versions/:id',
    operationId: 'live2d.projectVersions.get',
    tag: 'Live2D',
    summary: '获取 Live2D 项目版本',
    params: params({ id: id('l2dpv') }),
    responseHeaders: ['etag'],
    responses: { 200: json('Live2DProjectVersionDto') }
  },
  {
    group: 'live2d',
    method: 'GET',
    path: '/api/v1/live2d-project-versions/:id/documents',
    operationId: 'live2d.projectVersions.documents.list',
    tag: 'Live2D',
    summary: '列出 Live2D 项目版本的编辑文档',
    params: params({ id: id('l2dpv') }),
    responses: { 200: json('Live2DDocumentListResponse') }
  },
  {
    group: 'live2d',
    method: 'PATCH',
    path: '/api/v1/live2d-project-versions/:id/stage',
    operationId: 'live2d.projectVersions.stage',
    tag: 'Live2D',
    summary: '更新 Live2D 项目版本阶段',
    params: params({ id: id('l2dpv') }),
    request: { kind: 'json', schema: setLive2DStageInputSchema },
    headers: ['if-match'],
    responseHeaders: ['etag'],
    responses: { 200: json('Live2DProjectVersionDto') }
  },
  {
    group: 'live2d',
    method: 'GET',
    path: '/api/v1/live2d-documents/:id',
    operationId: 'live2d.documents.get',
    tag: 'Live2D',
    summary: '获取 Live2D 编辑文档',
    params: params({ id: id('l2ddoc') }),
    responseHeaders: ['etag'],
    responses: { 200: json('Live2DDocumentDto') }
  },
  {
    group: 'live2d',
    method: 'PATCH',
    path: '/api/v1/live2d-documents/:id',
    operationId: 'live2d.documents.patch',
    tag: 'Live2D',
    summary: '替换 Live2D 编辑文档状态',
    description:
      '图层文档可附带声明式 operations；服务端按当前状态重放并要求结果与 state 一致。内容 hash 未变化时不写操作历史，也不推进 rowVersion；响应 ETag 是新 rowVersion。',
    params: params({ id: id('l2ddoc') }),
    request: { kind: 'json', schema: patchLive2DDocumentInputSchema },
    headers: ['if-match'],
    responseHeaders: ['etag'],
    responses: { 200: json('Live2DDocumentDto') }
  },
  {
    group: 'live2d',
    method: 'POST',
    path: '/api/v1/live2d-documents/:id/undo',
    operationId: 'live2d.documents.undo',
    tag: 'Live2D',
    summary: '撤销最近一次文档编辑',
    params: params({ id: id('l2ddoc') }),
    headers: ['if-match'],
    responseHeaders: ['etag'],
    responses: { 200: json('Live2DDocumentDto') }
  },
  {
    group: 'live2d',
    method: 'POST',
    path: '/api/v1/live2d-documents/:id/redo',
    operationId: 'live2d.documents.redo',
    tag: 'Live2D',
    summary: '重做最近一次撤销的文档编辑',
    params: params({ id: id('l2ddoc') }),
    headers: ['if-match'],
    responseHeaders: ['etag'],
    responses: { 200: json('Live2DDocumentDto') }
  },
  {
    group: 'live2d',
    method: 'GET',
    path: '/api/v1/live2d-documents/:id/operations',
    operationId: 'live2d.documents.operations.list',
    tag: 'Live2D',
    summary: '列出 Live2D 编辑文档的操作历史',
    params: params({ id: id('l2ddoc') }),
    responses: { 200: json('Live2DEditOperationListResponse') }
  },
  {
    group: 'live2d',
    method: 'POST',
    path: '/api/v1/live2d-documents/:id/edit-runs/:runId/accept',
    operationId: 'live2d.editRuns.accept',
    tag: 'Live2D',
    summary: '应用 Live2D AI 编辑候选',
    description:
      '候选的 base hash 或行版本已变化时返回 LIVE2D_EDIT_RUN_STALE；接受与文档操作写入在同一事务内完成。',
    params: params({ id: id('l2ddoc'), runId: id('l2drun') }),
    headers: ['if-match'],
    responseHeaders: ['etag'],
    responses: { 200: json('Live2DDocumentDto') }
  },
  {
    group: 'live2d',
    method: 'POST',
    path: '/api/v1/live2d-documents/:id/edit-runs/:runId/reject',
    operationId: 'live2d.editRuns.reject',
    tag: 'Live2D',
    summary: '拒绝 Live2D AI 编辑候选',
    description: '只修改候选运行状态，不改写文档内容或操作历史。',
    params: params({ id: id('l2ddoc'), runId: id('l2drun') }),
    responses: { 200: json('Live2DEditRunDto') }
  },
  {
    group: 'live2d',
    method: 'POST',
    path: '/api/v1/live2d-documents/:id/preparation/prompt-proposals',
    operationId: 'live2d.preparation.boardPrompt.create',
    tag: 'Live2D',
    summary: '创建角色板提示词提案',
    params: params({ id: id('l2ddoc') }),
    request: { kind: 'json', schema: live2dBoardPromptInputSchema },
    headers: ['idempotency-key'],
    responses: { 202: json('Live2DBoardPromptStartResult') }
  },
  {
    group: 'live2d',
    method: 'PUT',
    path: '/api/v1/live2d-documents/:id/preparation/board-prompt',
    operationId: 'live2d.preparation.boardPrompt.replace',
    tag: 'Live2D',
    summary: '手工替换角色板完整提示词',
    params: params({ id: id('l2ddoc') }),
    request: { kind: 'json', schema: live2dBoardPromptReplaceInputSchema },
    headers: ['if-match'],
    responseHeaders: ['etag'],
    responses: { 200: json('Live2DDocumentDto') }
  },
  {
    group: 'live2d',
    method: 'POST',
    path: '/api/v1/live2d-documents/:id/preparation/board-generations',
    operationId: 'live2d.preparation.board.generate',
    tag: 'Live2D',
    summary: '按冻结提示词生成角色板候选',
    params: params({ id: id('l2ddoc') }),
    request: { kind: 'json', schema: live2dBoardGenerateInputSchema },
    headers: ['idempotency-key'],
    responses: { 202: json('Live2DBoardGenerationStartResult') }
  },
  {
    group: 'live2d',
    method: 'POST',
    path: '/api/v1/live2d-documents/:id/preparation/source-uploads',
    operationId: 'live2d.preparation.source.upload',
    tag: 'Live2D',
    summary: '上传本地来源立绘',
    params: params({ id: id('l2ddoc') }),
    request: { kind: 'multipart', metadata: z.object({}), files: 'single' },
    headers: ['if-match'],
    responseHeaders: ['etag'],
    responses: { 200: json('Live2DBoardSourceUploadResult') }
  },
  {
    group: 'live2d',
    method: 'POST',
    path: '/api/v1/live2d-project-versions/:id/preparation/audits',
    operationId: 'live2d.preparation.audits.create',
    tag: 'Live2D',
    summary: '启动准备文档适用性检查',
    description:
      '只创建共享 Agent 运行与本地审计行并立即返回 202；报告由宿主在请求之外收尾写入。视觉检查需要显式授权与支持视觉的聊天模型。',
    params: params({ id: id('l2dpv') }),
    request: { kind: 'json', schema: startLive2DAuditInputSchema },
    headers: ['idempotency-key'],
    responseHeaders: ['location'],
    responses: { 202: json('Live2DAuditStartResult') }
  },
  {
    group: 'live2d',
    method: 'GET',
    path: '/api/v1/live2d-project-versions/:id/preparation/audits',
    operationId: 'live2d.preparation.audits.list',
    tag: 'Live2D',
    summary: '列出准备文档的适用性检查',
    description: '按创建时间倒序返回，决策按决策类型归组。',
    params: params({ id: id('l2dpv') }),
    responses: { 200: json('Live2DAuditListResponse') }
  },
  {
    group: 'live2d',
    method: 'GET',
    path: '/api/v1/live2d-project-versions/:id/preparation/audits/:auditId',
    operationId: 'live2d.preparation.audits.get',
    tag: 'Live2D',
    summary: '获取准备文档的适用性检查',
    params: params({ id: id('l2dpv'), auditId: id('l2daud') }),
    responses: { 200: json('Live2DAuditDto') }
  },
  {
    group: 'live2d',
    method: 'POST',
    path: '/api/v1/live2d-project-versions/:id/preparation/audits/:auditId/decisions',
    operationId: 'live2d.preparation.audits.decide',
    tag: 'Live2D',
    summary: '记录适用性检查风险决策',
    description: '决策不可修改；重复提交同一决策与检查按幂等处理。',
    params: params({ id: id('l2dpv'), auditId: id('l2daud') }),
    request: { kind: 'json', schema: decisionLive2DAuditInputSchema },
    responses: { 200: json('Live2DAuditDto') }
  },
  {
    group: 'live2d',
    method: 'POST',
    path: '/api/v1/live2d-project-versions/:id/preparation/ready',
    operationId: 'live2d.preparation.ready',
    tag: 'Live2D',
    summary: '完成准备并进入图层阶段',
    description:
      '所有阻塞、待补充与警告检查都必须已有对应决策；写入一次文档编辑并把版本阶段推进到 layers。If-Match 是准备文档的当前 rowVersion。',
    params: params({ id: id('l2dpv') }),
    request: { kind: 'json', schema: markLive2DPreparationReadyInputSchema },
    headers: ['if-match'],
    responseHeaders: ['etag'],
    responses: { 200: json('Live2DDocumentDto') }
  },
  {
    group: 'live2d',
    method: 'POST',
    path: '/api/v1/live2d-documents/:id/preparation-plan-runs',
    operationId: 'live2d.preparation.plan',
    tag: 'Live2D',
    summary: '写入准备规格并按需启动模型细化',
    description:
      '确定性规格总是同步写入文档；只有显式选择聊天模型时才创建规划运行。两种情况都立即返回 202；确定性模式与幂等重放的 agentRunId 为 null 或既有运行标识。规划运行不产生可审批候选。',
    params: params({ id: id('l2ddoc') }),
    request: { kind: 'json', schema: planPreparationInputSchema },
    headers: ['idempotency-key'],
    responses: { 202: json('Live2DPreparationPlanStartResult') }
  },
  {
    group: 'live2d',
    method: 'POST',
    path: '/api/v1/live2d-documents/:id/ready-art-runs',
    operationId: 'live2d.preparation.readyArt.generate',
    tag: 'Live2D',
    summary: '启动分层用立绘候选生成',
    description:
      '每个候选由独立的 ready_art 运行承载并立即返回 202；候选在运行收尾后写入编辑运行，图片生成不在请求内等待。',
    params: params({ id: id('l2ddoc') }),
    request: { kind: 'json', schema: generateReadyArtInputSchema },
    headers: ['idempotency-key'],
    responses: { 202: json('Live2DReadyArtRunsStartResult') }
  },
  {
    group: 'live2d',
    method: 'POST',
    path: '/api/v1/live2d-documents/:id/ready-art-uploads',
    operationId: 'live2d.preparation.readyArt.upload',
    tag: 'Live2D',
    summary: '上传分层用立绘并启动确定性审计',
    description:
      '上传只写一次手工文档编辑并启动脚本审计，不创建 AI 候选。If-Match 是准备文档的当前 rowVersion。',
    params: params({ id: id('l2ddoc') }),
    request: { kind: 'multipart', metadata: z.object({}), files: 'single' },
    headers: ['if-match', 'idempotency-key'],
    responses: { 202: json('Live2DReadyArtUploadResult') }
  },
  {
    group: 'live2d',
    method: 'GET',
    path: '/api/v1/live2d-documents/:id/edit-runs',
    operationId: 'live2d.documents.editRuns.list',
    tag: 'Live2D',
    summary: '列出 Live2D 编辑文档的 AI 候选',
    params: params({ id: id('l2ddoc') }),
    responses: { 200: json('Live2DEditRunListResponse') }
  },
  {
    group: 'live2d',
    method: 'POST',
    path: '/api/v1/live2d-project-versions/:id/layers/psd',
    operationId: 'live2d.layers.psd.import',
    tag: 'Live2D',
    summary: '导入 PSD 并启动图层文档候选构建',
    description:
      '上传只登记内容寻址的 PSD 资产并创建共享 Agent 运行，立即返回 202；候选在运行收尾后写入编辑运行，接受前不改写图层文档。',
    params: params({ id: id('l2dpv') }),
    request: { kind: 'multipart', metadata: z.object({}), files: 'single' },
    responses: { 202: json('Live2DLayerImportStartResult') }
  },
  {
    group: 'live2d',
    method: 'POST',
    path: '/api/v1/live2d-project-versions/:id/layers/see-through-runs',
    operationId: 'live2d.layers.seeThrough.start',
    tag: 'Live2D',
    summary: '启动 See-through 分层运行',
    description:
      '只创建共享 Agent 运行并立即返回 202；远程分解在审批后的工具执行中完成，候选在收尾阶段写入编辑运行，接受前不改写图层文档。',
    params: params({ id: id('l2dpv') }),
    request: { kind: 'json', schema: startLive2DSeeThroughRunInputSchema },
    headers: ['idempotency-key'],
    responses: { 202: json('Live2DSeeThroughRunStartResult') }
  },
  {
    group: 'live2d',
    method: 'GET',
    path: '/api/v1/live2d-project-versions/:id/layers/candidates',
    operationId: 'live2d.layers.candidates.list',
    tag: 'Live2D',
    summary: '列出图层文档候选',
    description: '只返回导入 PSD 与 See-through 分解产生的候选，按创建时间倒序；图层助手候选由独立端点提供。',
    params: params({ id: id('l2dpv') }),
    responses: { 200: json('Live2DEditRunListResponse') }
  },
  {
    group: 'live2d',
    method: 'GET',
    path: '/api/v1/live2d-project-versions/:id/layers/see-through-modes',
    operationId: 'live2d.layers.seeThrough.modes',
    tag: 'Live2D',
    summary: '列出已配置的 See-through 分解模式',
    description: '只返回部署环境实际配置的远程模式；地址与凭据不下发。',
    params: params({ id: id('l2dpv') }),
    responses: { 200: json('Live2DSeeThroughModesResponse') }
  },
  {
    group: 'live2d',
    method: 'GET',
    path: '/api/v1/live2d-project-versions/:id/layers/runs',
    operationId: 'live2d.layers.runs.list',
    tag: 'Live2D',
    summary: '列出图层文档最近的 Agent 运行',
    description:
      '返回该版本图层文档范围内导入 PSD 与 See-through 运行的最近摘要，用于刷新后恢复进行中或失败的运行。',
    params: params({ id: id('l2dpv') }),
    responses: { 200: json('Live2DLayerRunListResponse') }
  },
  {
    group: 'live2d',
    method: 'POST',
    path: '/api/v1/live2d-documents/:id/layer-agent-runs',
    operationId: 'live2d.layers.agent.start',
    tag: 'Live2D',
    summary: '启动图层助手运行',
    description:
      '校验图层文档 rowVersion、选区、用户切分线与目标层后只创建共享 Agent 编排运行并立即返回 202；候选在收尾阶段校验操作与预览后写入编辑运行，接受前不改写图层文档。',
    params: params({ id: id('l2ddoc') }),
    request: { kind: 'json', schema: startLive2DLayerAgentRunInputSchema },
    headers: ['idempotency-key'],
    responses: { 202: json('Live2DLayerAgentRunStartResult') }
  },
  {
    group: 'live2d',
    method: 'POST',
    path: '/api/v1/live2d-documents/:id/layer-state-runs',
    operationId: 'live2d.layers.state.start',
    tag: 'Live2D',
    summary: '启动图层状态与补层运行',
    description:
      '根据用户意图或自动补层触发一次单 Agent 运行，在运行内产出多个状态/补层结果；候选在收尾阶段拆成独立编辑运行，接受前不改写图层文档。',
    params: params({ id: id('l2ddoc') }),
    request: { kind: 'json', schema: startLive2DLayerStateRunInputSchema },
    headers: ['idempotency-key'],
    responses: { 202: json('Live2DLayerAgentRunStartResult') }
  },
  {
    group: 'live2d',
    method: 'GET',
    path: '/api/v1/live2d-documents/:id/layer-agent-runs',
    operationId: 'live2d.layers.agent.candidates.list',
    tag: 'Live2D',
    summary: '列出图层助手与状态补层候选',
    description:
      '返回图层优化与图层状态补层运行产生的候选，按创建时间倒序；补层候选使用 candidateOperations 表达增量操作，导入与分解候选由版本端点提供。',
    params: params({ id: id('l2ddoc') }),
    responses: { 200: json('Live2DEditRunListResponse') }
  },
  {
    group: 'live2d',
    method: 'GET',
    path: '/api/v1/live2d-documents/:id/facial-expression-results',
    operationId: 'live2d.facial.results.list',
    tag: 'Live2D',
    summary: '列出脸部表情逐项结果',
    description:
      '返回脸部表情运行按动作记录的状态、阶段、原因、候选关联与依赖指纹；可按 agent 运行 id 过滤。',
    params: params({ id: id('l2ddoc') }),
    query: z.object({ runId: z.string().min(1).max(64).optional() }),
    responses: { 200: json('Live2DFacialExpressionResultListResponse') }
  },
  {
    group: 'live2d',
    method: 'GET',
    path: '/api/v1/live2d-documents/:id/facial-parts',
    operationId: 'live2d.facial.parts.get',
    tag: 'Live2D',
    summary: '读取脸部部件归组',
    description: '返回当前图层文档的部件归组、保护层、未决层与阻塞项；已保存的确认只在基础层结构未变时生效。',
    params: params({ id: id('l2ddoc') }),
    responses: { 200: json('Live2DFacialPartsViewResponse') }
  },
  {
    group: 'live2d',
    method: 'PUT',
    path: '/api/v1/live2d-documents/:id/facial-parts',
    operationId: 'live2d.facial.parts.save',
    tag: 'Live2D',
    summary: '保存脸部部件归组确认',
    description: '保存用户确认或修正的部件归组；未知或重复图层会被拒绝，基础层结构变化后旧确认自动失效。',
    params: params({ id: id('l2ddoc') }),
    request: { kind: 'json', schema: saveFacialPartsInputSchema },
    responses: { 200: json('Live2DFacialPartsViewResponse') }
  },
  {
    group: 'live2d',
    method: 'POST',
    path: '/api/v1/live2d-documents/:id/bind',
    operationId: 'live2d.rig.bind',
    tag: 'Live2D',
    summary: '生成并保存当前图层的 PSD2Live 绑定工程',
    params: params({ id: id('l2ddoc') }),
    headers: ['if-match'],
    responseHeaders: ['etag'],
    responses: { 200: json('Live2DDocumentDto') }
  },
  {
    group: 'live2d',
    method: 'GET',
    path: '/api/v1/live2d/rig-capabilities',
    operationId: 'live2d.rig.capabilities',
    tag: 'Live2D',
    summary: '检查内置绑定服务能力',
    responses: { 200: json('Live2DRigCapabilities') }
  },
  {
    group: 'live2d',
    method: 'POST',
    path: '/api/v1/live2d-documents/:id/rig-agent-runs',
    operationId: 'live2d.rig.agent.start',
    tag: 'Live2D',
    summary: '启动绑定助手运行',
    description:
      '校验绑定文档 rowVersion 与目标部件后只创建共享 Agent 编排运行并立即返回 202；候选在收尾阶段校验类型化操作、图层引用与隔离预览后写入编辑运行，接受前不改写绑定文档。',
    params: params({ id: id('l2ddoc') }),
    request: { kind: 'json', schema: startLive2DRigAgentRunInputSchema },
    headers: ['idempotency-key'],
    responses: { 202: json('Live2DRigAgentRunStartResult') }
  },
  {
    group: 'live2d',
    method: 'GET',
    path: '/api/v1/live2d-documents/:id/rig-agent-runs',
    operationId: 'live2d.rig.agent.candidates.list',
    tag: 'Live2D',
    summary: '列出绑定助手候选',
    description: '只返回绑定助手优化运行产生的候选，按创建时间倒序。',
    params: params({ id: id('l2ddoc') }),
    responses: { 200: json('Live2DEditRunListResponse') }
  },
  {
    group: 'live2d',
    method: 'POST',
    path: '/api/v1/live2d-project-versions/:id/builds',
    operationId: 'live2d.builds.create',
    tag: 'Live2D',
    summary: '创建模型构建任务',
    description:
      '只创建持久任务并冻结 PSD、图层与绑定快照后返回 202；Binder 在任务内运行，成功只进入 validation_pending。同一幂等键重放返回同一构建与任务。',
    params: params({ id: id('l2dpv') }),
    request: { kind: 'json', schema: startModelBuildInputSchema },
    headers: ['idempotency-key'],
    responseHeaders: ['location'],
    responses: { 202: json('ModelBuildStartResult') }
  },
  {
    group: 'live2d',
    method: 'POST',
    path: '/api/v1/live2d-project-versions/:id/model-imports',
    operationId: 'live2d.modelImports.create',
    tag: 'Live2D',
    summary: '导入外部 Live2D 模型包',
    description:
      '归档在请求内按固定上限解压到按构建隔离的目录并做静态文件族校验，不执行归档内容；成功后创建一行 external_import 构建与唯一产物，状态停在 validation_pending。同一幂等键与同一归档重放返回 200 与既有构建，不同归档复用同一键返回冲突。',
    params: params({ id: id('l2dpv') }),
    request: { kind: 'multipart', metadata: z.object({}), files: 'single' },
    headers: ['idempotency-key'],
    responseHeaders: ['location'],
    responses: {
      200: json('ModelImportStartResult'),
      201: json('ModelImportStartResult')
    }
  },
  {
    group: 'live2d',
    method: 'GET',
    path: '/api/v1/live2d-project-versions/:id/builds',
    operationId: 'live2d.builds.list',
    tag: 'Live2D',
    summary: '列出 Live2D 项目版本的模型构建',
    description: '按创建时间倒序返回该版本的冻结构建快照。',
    params: params({ id: id('l2dpv') }),
    responses: { 200: json('ModelBuildListResponse') }
  },
  {
    group: 'live2d',
    method: 'GET',
    path: '/api/v1/model-builds/:id',
    operationId: 'live2d.builds.get',
    tag: 'Live2D',
    summary: '获取模型构建',
    description: '返回冻结输入、状态与已保存的验收证据；ETag 为构建行版本。',
    params: params({ id: id('bld') }),
    responseHeaders: ['etag'],
    responses: { 200: json('ModelBuildDto') }
  },
  {
    group: 'live2d',
    method: 'GET',
    path: '/api/v1/model-builds/:id/preview',
    operationId: 'live2d.builds.preview',
    tag: 'Live2D',
    summary: '获取模型预览入口',
    description:
      '把已归档模型包安全解压到数据目录并按构建隔离，返回 agent2live-model:// 入口 URL；不存在的入口与越界条目直接拒绝。',
    params: params({ id: id('bld') }),
    responses: { 200: json('ModelPreviewResponse') }
  },
  {
    group: 'live2d',
    method: 'POST',
    path: '/api/v1/model-builds/:id/stage-validation',
    operationId: 'live2d.builds.stageValidation',
    tag: 'Live2D',
    summary: '记录绑定页验收证据',
    description:
      '保存模型加载、idle 与体验探针证据并推进构建行版本，状态保持 validation_pending；If-Match 是构建当前行版本。',
    params: params({ id: id('bld') }),
    request: { kind: 'json', schema: recordModelStageValidationInputSchema },
    headers: ['if-match'],
    responseHeaders: ['etag'],
    responses: { 200: json('ModelBuildDto') }
  },
  {
    group: 'live2d',
    method: 'POST',
    path: '/api/v1/live2d-project-versions/:id/handoff-ready',
    operationId: 'live2d.builds.handoffReady',
    tag: 'Live2D',
    summary: '确认构建可交付',
    description:
      '要求构建属于该版本、仍在 validation_pending、必需探针已通过且文档输入未变化；成功后构建与版本进入 handoff_ready，不写入 handed_off。If-Match 是构建当前行版本。',
    params: params({ id: id('l2dpv') }),
    request: { kind: 'json', schema: markHandoffReadyInputSchema },
    headers: ['if-match'],
    responseHeaders: ['etag'],
    responses: { 200: json('Live2DProjectVersionDto') }
  }
]
