import { z } from 'zod'
import { live2dDecomposeRunProviderModeSchema } from '../live2d/live2d-layers'
import { SUITABILITY_CHECK_IDS } from '../live2d/live2d-preparation'

/**
 * 错误码注册表与 problem+json 响应契约。
 * 每个错误在 ERROR_REGISTRY 中声明 HTTP 状态、分类、可重试性与面向用户的建议动作，
 * 服务端只抛错误码，统一由 buildProblem 组装成对外响应。
 */
export const ERROR_CATEGORIES = [
  'validation',
  'auth',
  'permission',
  'not_found',
  'conflict',
  'rate_limit',
  'dependency',
  'resource',
  'cancelled',
  'security',
  'internal'
] as const

/** 建议用户执行的动作；前端据此决定是重试、改输入还是跳到设置。 */
export const USER_ACTIONS = [
  'none',
  'fix_input',
  'reload',
  'refresh_resource',
  'unlock_block',
  'open_settings',
  'reauth',
  'retry',
  'choose_other',
  'contact_support'
] as const

export type ErrorCategory = (typeof ERROR_CATEGORIES)[number]
export type UserAction = (typeof USER_ACTIONS)[number]
export type ErrorSeverity = 'info' | 'warning' | 'error' | 'fatal'

export interface FieldError {
  path: string
  code: string
  messageKey: string
}

/**
 * 单个错误码的完整定义。
 * detailsSchema 约束该错误可携带的附加字段，构建响应时会校验，防止泄露非预期数据。
 */
export interface ErrorDefinition {
  code: string
  httpStatus: number
  category: ErrorCategory
  retryable: boolean
  severity: ErrorSeverity
  messageKey: string
  userAction: UserAction
  title: string
  defaultDetail: string
  detailsSchema: z.ZodType<Record<string, unknown>>
}

const emptyDetails = z.object({}).strict()

function def(
  code: string,
  httpStatus: number,
  category: ErrorCategory,
  retryable: boolean,
  severity: ErrorSeverity,
  messageKey: string,
  userAction: UserAction,
  title: string,
  defaultDetail: string,
  detailsSchema: z.ZodType<Record<string, unknown>> = emptyDetails
): ErrorDefinition {
  return {
    code,
    httpStatus,
    category,
    retryable,
    severity,
    messageKey,
    userAction,
    title,
    defaultDetail,
    detailsSchema
  }
}

/**
 * 全部错误码的定义表。
 * 每个条目按 code、HTTP 状态、分类、严重级、提示文案与用户动作声明，detailsSchema 限定附加字段结构。
 */
export const ERROR_REGISTRY = {
  REQUEST_INVALID: def(
    'REQUEST_INVALID',
    400,
    'validation',
    false,
    'warning',
    'errors.requestInvalid',
    'fix_input',
    '请求无效',
    '请求格式或参数无效',
    z
      .object({
        reason: z.string().max(200).optional(),
        issues: z
          .array(z.object({ path: z.string().max(200), code: z.string().max(80) }))
          .max(50)
          .optional()
      })
      .strict()
  ),
  VALIDATION_FAILED: def(
    'VALIDATION_FAILED',
    400,
    'validation',
    false,
    'warning',
    'errors.validationFailed',
    'fix_input',
    '字段校验失败',
    '部分字段未通过校验'
  ),
  AUTH_LOCAL_TOKEN_INVALID: def(
    'AUTH_LOCAL_TOKEN_INVALID',
    401,
    'auth',
    false,
    'error',
    'errors.authLocalTokenInvalid',
    'reauth',
    '本地访问令牌无效',
    '请重新启动应用以获取本地访问令牌'
  ),
  RESOURCE_NOT_FOUND: def(
    'RESOURCE_NOT_FOUND',
    404,
    'not_found',
    false,
    'info',
    'errors.resourceNotFound',
    'refresh_resource',
    '资源不存在',
    '请求的资源不存在或已删除',
    z.object({ resource: z.string().optional() }).strict()
  ),
  RESOURCE_STALE: def(
    'RESOURCE_STALE',
    409,
    'conflict',
    false,
    'warning',
    'errors.resourceStale',
    'refresh_resource',
    '资源已更新',
    '当前数据已过期，请刷新后重试',
    z.object({ expected: z.string(), actual: z.string() }).strict()
  ),
  RESOURCE_LOCKED: def(
    'RESOURCE_LOCKED',
    423,
    'conflict',
    false,
    'warning',
    'errors.resourceLocked',
    'unlock_block',
    '资源已锁定',
    '该资源已锁定，当前操作不能修改它',
    z.object({ resource: z.string().optional() }).strict()
  ),
  PAYLOAD_TOO_LARGE: def(
    'PAYLOAD_TOO_LARGE',
    413,
    'resource',
    false,
    'warning',
    'errors.payloadTooLarge',
    'fix_input',
    '文件过大',
    '请求体或文件超过大小限制',
    z.object({ limitBytes: z.number().int().positive() }).strict()
  ),
  MEDIA_UNSUPPORTED: def(
    'MEDIA_UNSUPPORTED',
    415,
    'validation',
    false,
    'warning',
    'errors.mediaUnsupported',
    'choose_other',
    '不支持的文件类型',
    '请使用受支持的图片格式'
  ),
  ASSET_HASH_MISMATCH: def(
    'ASSET_HASH_MISMATCH',
    422,
    'validation',
    false,
    'error',
    'errors.assetHashMismatch',
    'fix_input',
    '文件校验失败',
    '上传内容与声明不一致，请重新上传'
  ),
  ASSET_PATH_ESCAPE: def(
    'ASSET_PATH_ESCAPE',
    403,
    'security',
    false,
    'error',
    'errors.assetPathEscape',
    'none',
    '文件路径被拒绝',
    '检测到越界文件路径'
  ),
  SEC_PATH_ESCAPE: def(
    'SEC_PATH_ESCAPE',
    403,
    'security',
    false,
    'error',
    'errors.secPathEscape',
    'none',
    '文件路径被拒绝',
    '检测到越界文件路径'
  ),
  JOB_NOT_FOUND: def(
    'JOB_NOT_FOUND',
    404,
    'not_found',
    false,
    'info',
    'errors.jobNotFound',
    'refresh_resource',
    '任务不存在',
    '任务不存在或已被清理'
  ),
  SYS_INTERNAL: def(
    'SYS_INTERNAL',
    500,
    'internal',
    false,
    'fatal',
    'errors.sysInternal',
    'contact_support',
    '内部错误',
    '发生了未预期的错误，请复制支持码联系支持'
  ),
  SYS_LOCAL_SERVICE_UNAVAILABLE: def(
    'SYS_LOCAL_SERVICE_UNAVAILABLE',
    503,
    'dependency',
    true,
    'error',
    'errors.sysLocalServiceUnavailable',
    'retry',
    '本地服务不可用',
    '本地服务正在启动或已退出，请稍后重试'
  ),
  SYS_STORAGE_FULL: def(
    'SYS_STORAGE_FULL',
    507,
    'resource',
    false,
    'fatal',
    'errors.sysStorageFull',
    'contact_support',
    '存储空间不足',
    '请清理磁盘空间后重试'
  ),
  LIVE2D_CORE_MISSING: def(
    'LIVE2D_CORE_MISSING',
    503,
    'dependency',
    false,
    'error',
    'errors.live2dCoreMissing',
    'open_settings',
    'Live2D 运行时未安装',
    '请安装用户自有的 Cubism Core 后重启应用'
  ),
  LIVE2D_BINDER_UNAVAILABLE: def(
    'LIVE2D_BINDER_UNAVAILABLE',
    503,
    'dependency',
    true,
    'error',
    'errors.live2dBinderUnavailable',
    'open_settings',
    '绑定服务不可用',
    '请安装或配置 PSD2Live 后重试',
    z.object({ reason: z.string().min(1).max(200).optional() }).strict()
  ),
  LIVE2D_BINDER_FAILED: def(
    'LIVE2D_BINDER_FAILED',
    502,
    'dependency',
    false,
    'error',
    'errors.live2dBinderFailed',
    'choose_other',
    '绑定构建失败',
    '绑定器执行失败，可改用外部模型导入',
    z
      .object({
        step: z.string().min(1).max(32),
        reason: z.string().min(1).max(200).optional()
      })
      .strict()
  ),
  LIVE2D_BINDER_TIMEOUT: def(
    'LIVE2D_BINDER_TIMEOUT',
    504,
    'dependency',
    false,
    'error',
    'errors.live2dBinderTimeout',
    'retry',
    '绑定构建超时',
    '等待绑定器完成超时，可手动重试',
    z
      .object({
        step: z.string().min(1).max(32).optional(),
        timeoutMs: z.number().int().positive().optional()
      })
      .strict()
  ),
  LIVE2D_BINDER_CANCELLED: def(
    'LIVE2D_BINDER_CANCELLED',
    499,
    'cancelled',
    false,
    'info',
    'errors.live2dBinderCancelled',
    'none',
    '绑定构建已取消',
    '绑定构建在完成前被取消',
    z.object({ step: z.string().min(1).max(32).optional() }).strict()
  ),
  MODEL_ENTRY_NOT_FOUND: def(
    'MODEL_ENTRY_NOT_FOUND',
    422,
    'validation',
    false,
    'warning',
    'errors.modelEntryNotFound',
    'fix_input',
    '模型入口无效',
    '模型包缺少可加载的入口文件',
    z.object({ entry: z.string().optional() }).strict()
  ),
  MODEL_REFERENCE_INVALID: def(
    'MODEL_REFERENCE_INVALID',
    422,
    'validation',
    false,
    'warning',
    'errors.modelReferenceInvalid',
    'fix_input',
    '模型引用无效',
    '模型文件包含缺失或越界的引用',
    z.object({ reference: z.string().optional() }).strict()
  ),
  MODEL_QC_FAILED: def(
    'MODEL_QC_FAILED',
    422,
    'validation',
    false,
    'error',
    'errors.modelQcFailed',
    'fix_input',
    '模型质检失败',
    '模型未通过阻塞质检项',
    z.object({ blockers: z.array(z.string()).optional() }).strict()
  ),
  MODEL_RUNTIME_INCOMPATIBLE: def(
    'MODEL_RUNTIME_INCOMPATIBLE',
    422,
    'dependency',
    false,
    'error',
    'errors.modelRuntimeIncompatible',
    'fix_input',
    '模型版本不兼容',
    '模型与当前 Cubism Core 版本不兼容',
    z.object({ mocVersion: z.number().int(), coreVersion: z.number().int().optional() }).strict()
  ),
  PET_MODEL_NOT_READY: def(
    'PET_MODEL_NOT_READY',
    409,
    'conflict',
    false,
    'warning',
    'errors.petModelNotReady',
    'open_settings',
    '桌宠模型尚未就绪',
    '请先完成模型加载验证后再启用桌宠',
    z.object({ reason: z.string().min(1).max(200).optional() }).strict()
  ),
  PET_LAUNCH_EXPIRED: def(
    'PET_LAUNCH_EXPIRED',
    410,
    'conflict',
    true,
    'info',
    'errors.petLaunchExpired',
    'retry',
    '桌宠启用请求已过期',
    '请重新发起桌宠启用',
    z.object({ launchId: z.string().min(1).max(64).optional() }).strict()
  ),
  PET_LAUNCH_CONFLICT: def(
    'PET_LAUNCH_CONFLICT',
    409,
    'conflict',
    false,
    'warning',
    'errors.petLaunchConflict',
    'refresh_resource',
    '桌宠启用状态已变化',
    '另一个桌宠已启用，请刷新后重试',
    z
      .object({
        launchId: z.string().min(1).max(64).optional(),
        reason: z.string().min(1).max(200).optional()
      })
      .strict()
  ),
  PET_MODEL_IMPORT_INVALID: def(
    'PET_MODEL_IMPORT_INVALID',
    422,
    'validation',
    false,
    'error',
    'errors.petModelImportInvalid',
    'fix_input',
    '桌宠模型包无效',
    '模型包结构或资源校验未通过',
    z.object({ reason: z.string().min(1).max(200).optional() }).strict()
  ),
  PET_CHAT_MODEL_REQUIRED: def(
    'PET_CHAT_MODEL_REQUIRED',
    422,
    'validation',
    false,
    'warning',
    'errors.petChatModelRequired',
    'open_settings',
    '桌宠聊天模型未配置',
    '请在桌宠设置中选择聊天模型',
    z.object({ petId: z.string().min(1).max(64).optional() }).strict()
  ),
  PET_NOT_ACTIVE: def(
    'PET_NOT_ACTIVE',
    409,
    'conflict',
    false,
    'warning',
    'errors.petNotActive',
    'open_settings',
    '桌宠未启用',
    '请先启用桌宠再开始对话',
    z.object({ petId: z.string().min(1).max(64).optional() }).strict()
  ),
  PET_MEMORY_SEARCH_UNAVAILABLE: def(
    'PET_MEMORY_SEARCH_UNAVAILABLE',
    503,
    'dependency',
    true,
    'warning',
    'errors.petMemorySearchUnavailable',
    'retry',
    '桌宠记忆检索不可用',
    '检索失败时对话继续使用空记忆',
    z.object({ reason: z.string().min(1).max(200).optional() }).strict()
  ),
  PROVIDER_AUTH_FAILED: def(
    'PROVIDER_AUTH_FAILED',
    401,
    'auth',
    false,
    'error',
    'errors.providerAuthFailed',
    'open_settings',
    '模型服务认证失败',
    '请检查服务凭据与访问权限'
  ),
  PROVIDER_RATE_LIMITED: def(
    'PROVIDER_RATE_LIMITED',
    429,
    'rate_limit',
    true,
    'warning',
    'errors.providerRateLimited',
    'retry',
    '模型服务限流',
    '请求过于频繁，请稍后重试'
  ),
  PROVIDER_TIMEOUT: def(
    'PROVIDER_TIMEOUT',
    504,
    'dependency',
    true,
    'warning',
    'errors.providerTimeout',
    'retry',
    '模型服务超时',
    '等待模型服务响应超时'
  ),
  PROVIDER_UNAVAILABLE: def(
    'PROVIDER_UNAVAILABLE',
    503,
    'dependency',
    true,
    'error',
    'errors.providerUnavailable',
    'retry',
    '模型服务不可用',
    '模型服务暂时不可用'
  ),
  PROVIDER_INVALID_REQUEST: def(
    'PROVIDER_INVALID_REQUEST',
    422,
    'validation',
    false,
    'warning',
    'errors.providerInvalidRequest',
    'fix_input',
    '模型请求无效',
    '请求参数不被模型服务接受'
  ),
  PROVIDER_CONTENT_REJECTED: def(
    'PROVIDER_CONTENT_REJECTED',
    422,
    'validation',
    false,
    'warning',
    'errors.providerContentRejected',
    'fix_input',
    '内容被模型服务拒绝',
    '请修改提示词或参考图后重试'
  ),
  PROVIDER_CONTENT_FILTERED: def(
    'PROVIDER_CONTENT_FILTERED',
    422,
    'validation',
    false,
    'warning',
    'errors.providerContentFiltered',
    'fix_input',
    '内容被服务拒绝',
    '请修改输入后重试'
  ),
  PROVIDER_INVALID_RESPONSE: def(
    'PROVIDER_INVALID_RESPONSE',
    502,
    'dependency',
    false,
    'error',
    'errors.providerInvalidResponse',
    'contact_support',
    '模型响应无效',
    '模型服务返回了无法解析的数据'
  ),
  PROVIDER_CANCELLED: def(
    'PROVIDER_CANCELLED',
    408,
    'cancelled',
    false,
    'info',
    'errors.providerCancelled',
    'none',
    '已取消',
    '请求已取消'
  ),
  PRECONDITION_REQUIRED: def(
    'PRECONDITION_REQUIRED',
    428,
    'validation',
    false,
    'warning',
    'errors.preconditionRequired',
    'refresh_resource',
    '请求缺少前置条件',
    '请刷新后重试',
    z.object({ header: z.literal('If-Match') }).strict()
  ),
  IDEMPOTENCY_KEY_REQUIRED: def(
    'IDEMPOTENCY_KEY_REQUIRED',
    428,
    'validation',
    false,
    'warning',
    'errors.idempotencyKeyRequired',
    'retry',
    '请求缺少幂等键',
    '请使用幂等键重试',
    z.object({}).strict()
  ),
  IDEMPOTENCY_KEY_REUSED: def(
    'IDEMPOTENCY_KEY_REUSED',
    409,
    'conflict',
    false,
    'warning',
    'errors.idempotencyKeyReused',
    'retry',
    '幂等键用于了不同请求',
    '请使用新的幂等键',
    z.object({ scope: z.string().max(120) }).strict()
  ),
  CHARACTER_BRIEF_IMMUTABLE: def(
    'CHARACTER_BRIEF_IMMUTABLE',
    409,
    'conflict',
    false,
    'error',
    'errors.characterBriefImmutable',
    'refresh_resource',
    '角色设定版本不可修改',
    '请基于当前版本创建新的设定版本',
    z.object({ versionId: z.string().max(64) }).strict()
  ),
  CHARACTER_BRIEF_NOT_FOUND: def(
    'CHARACTER_BRIEF_NOT_FOUND',
    404,
    'not_found',
    false,
    'warning',
    'errors.characterBriefNotFound',
    'reload',
    '角色设定版本不存在',
    '请刷新角色后重试',
    z.object({ versionId: z.string().max(64).optional() }).strict()
  ),
  CHARACTER_BRIEF_INPUT_CONFLICT: def(
    'CHARACTER_BRIEF_INPUT_CONFLICT',
    422,
    'validation',
    false,
    'warning',
    'errors.characterBriefInputConflict',
    'fix_input',
    '不能同时提交内联设定和设定版本',
    '请只保留一种设定来源',
    z.object({}).strict()
  ),
  CHARACTER_BRIEF_STALE: def(
    'CHARACTER_BRIEF_STALE',
    409,
    'conflict',
    false,
    'warning',
    'errors.characterBriefStale',
    'refresh_resource',
    '角色设定已变化',
    '请刷新角色后重新提交',
    z
      .object({
        expected: z.string().max(64).nullable(),
        actual: z.string().max(64).nullable()
      })
      .strict()
  ),
  PROMPT_REFERENCE_SET_INVALID: def(
    'PROMPT_REFERENCE_SET_INVALID',
    422,
    'validation',
    false,
    'warning',
    'errors.promptReferenceSetInvalid',
    'fix_input',
    '参考图集合无效',
    '请检查顺序、重复图片和数量',
    z.object({ reasons: z.array(z.string().max(120)).max(20) }).strict()
  ),
  PROMPT_INPUT_EMPTY: def(
    'PROMPT_INPUT_EMPTY',
    422,
    'validation',
    false,
    'warning',
    'errors.promptInputEmpty',
    'fix_input',
    '没有可用的初始输入',
    '请填写角色设定或上传至少一张参考图',
    z.object({}).strict()
  ),
  PROMPT_BASE_STALE: def(
    'PROMPT_BASE_STALE',
    409,
    'conflict',
    false,
    'warning',
    'errors.promptBaseStale',
    'refresh_resource',
    '提示词基线已变化',
    '请刷新草稿后重新生成建议',
    z
      .object({
        expectedHash: z.string().regex(/^[0-9a-f]{64}$/),
        actualHash: z.string().regex(/^[0-9a-f]{64}$/)
      })
      .strict()
  ),
  PROMPT_BLOCK_LOCKED: def(
    'PROMPT_BLOCK_LOCKED',
    423,
    'conflict',
    false,
    'warning',
    'errors.promptBlockLocked',
    'unlock_block',
    '锁定块不可修改',
    '请先解锁该块再采纳建议',
    z.object({ blockId: z.string().max(100) }).strict()
  ),
  PROMPT_DRAFT_REQUIRED: def(
    'PROMPT_DRAFT_REQUIRED',
    409,
    'conflict',
    false,
    'warning',
    'errors.promptDraftRequired',
    'reload',
    '需要先创建草稿',
    '请从当前提示词版本创建草稿',
    z.object({ artProjectId: z.string().max(64) }).strict()
  ),
  PROMPT_VERSION_IMMUTABLE: def(
    'PROMPT_VERSION_IMMUTABLE',
    409,
    'conflict',
    false,
    'error',
    'errors.promptVersionImmutable',
    'refresh_resource',
    '提示词版本不可修改',
    '已提交版本只能 Fork 或新建草稿',
    z.object({ versionId: z.string().max(64) }).strict()
  ),
  PROMPT_REFERENCE_LIMIT: def(
    'PROMPT_REFERENCE_LIMIT',
    422,
    'validation',
    false,
    'warning',
    'errors.promptReferenceLimit',
    'fix_input',
    '参考图数量超出模型能力',
    '请减少素材或切换模型',
    z
      .object({
        requested: z.number().int().nonnegative(),
        limit: z.number().int().nonnegative()
      })
      .strict()
  ),
  PROMPT_LENGTH_EXCEEDS_LIMIT: def(
    'PROMPT_LENGTH_EXCEEDS_LIMIT',
    422,
    'validation',
    false,
    'warning',
    'errors.promptLengthExceedsLimit',
    'fix_input',
    '提示词超出模型上限',
    '请缩短非锁定块或更换模型',
    z
      .object({
        length: z.number().int().nonnegative(),
        limit: z.number().int().nonnegative()
      })
      .strict()
  ),
  PROMPT_OPERATION_INVALID: def(
    'PROMPT_OPERATION_INVALID',
    422,
    'validation',
    false,
    'warning',
    'errors.promptOperationInvalid',
    'fix_input',
    'AI 操作不合法',
    '请重新生成建议',
    z.object({ reason: z.string().max(100) }).strict()
  ),
  PROMPT_OPERATION_STALE: def(
    'PROMPT_OPERATION_STALE',
    409,
    'conflict',
    false,
    'warning',
    'errors.promptOperationStale',
    'refresh_resource',
    'AI 操作的基线已变化',
    '请刷新草稿后重新生成建议',
    z.object({ blockId: z.string().max(100) }).strict()
  ),
  PROMPT_BRIEF_PROJECTION_STALE: def(
    'PROMPT_BRIEF_PROJECTION_STALE',
    409,
    'conflict',
    false,
    'warning',
    'errors.promptBriefProjectionStale',
    'refresh_resource',
    '角色设定投影已变化',
    '请基于当前角色设定重新生成草稿',
    z.object({}).strict()
  ),
  PROMPT_REVERSE_INVALID_OUTPUT: def(
    'PROMPT_REVERSE_INVALID_OUTPUT',
    502,
    'dependency',
    true,
    'warning',
    'errors.promptReverseInvalidOutput',
    'retry',
    '反推结果无法解析',
    '可以重试反推',
    z.object({ attempt: z.number().int().positive() }).strict()
  ),
  PROMPT_REVERSE_STALE: def(
    'PROMPT_REVERSE_STALE',
    409,
    'conflict',
    false,
    'warning',
    'errors.promptReverseStale',
    'refresh_resource',
    '反推基线已变化',
    '请基于当前草稿重新反推',
    z
      .object({
        baseDraftRowVersion: z.number().int().positive(),
        currentDraftRowVersion: z.number().int().positive().nullable()
      })
      .strict()
  ),
  PROMPT_SYNC_INVALID_OUTPUT: def(
    'PROMPT_SYNC_INVALID_OUTPUT',
    502,
    'dependency',
    true,
    'warning',
    'errors.promptSyncInvalidOutput',
    'retry',
    '提示词同步结果无法解析',
    '可以重试同步',
    z.object({ reason: z.string().max(100) }).strict()
  ),
  PROMPT_SYNC_STALE: def(
    'PROMPT_SYNC_STALE',
    409,
    'conflict',
    false,
    'warning',
    'errors.promptSyncStale',
    'refresh_resource',
    '提示词同步基线已变化',
    '请刷新草稿后重新同步',
    z
      .object({
        baseDraftRowVersion: z.number().int().positive(),
        currentDraftRowVersion: z.number().int().positive().nullable()
      })
      .strict()
  ),
  PROMPT_REVERSE_RESOLVED: def(
    'PROMPT_REVERSE_RESOLVED',
    409,
    'conflict',
    false,
    'info',
    'errors.promptReverseResolved',
    'reload',
    '反推结果已经处理',
    '请刷新结果列表',
    z.object({ status: z.enum(['applied', 'discarded']) }).strict()
  ),
  PROMPT_SUGGESTION_INVALID_OUTPUT: def(
    'PROMPT_SUGGESTION_INVALID_OUTPUT',
    502,
    'dependency',
    true,
    'warning',
    'errors.promptSuggestionInvalidOutput',
    'retry',
    '建议无法解析或不可应用',
    '可以重试生成建议',
    z
      .object({
        attempt: z.number().int().positive()
      })
      .strict()
  ),
  PROMPT_SUGGESTION_RESOLVED: def(
    'PROMPT_SUGGESTION_RESOLVED',
    409,
    'conflict',
    false,
    'info',
    'errors.promptSuggestionResolved',
    'reload',
    '建议已经处理',
    '请刷新建议列表',
    z
      .object({
        status: z.enum(['accepted', 'rejected', 'stale'])
      })
      .strict()
  ),
  PROMPT_DRAFT_EXISTS: def(
    'PROMPT_DRAFT_EXISTS',
    409,
    'conflict',
    false,
    'warning',
    'errors.promptDraftExists',
    'reload',
    '项目已有活动草稿',
    '请刷新后继续编辑现有草稿',
    z.object({ draftId: z.string().max(64) }).strict()
  ),
  PROMPT_INPUT_REQUIRED: def(
    'PROMPT_INPUT_REQUIRED',
    409,
    'conflict',
    false,
    'warning',
    'errors.promptInputRequired',
    'fix_input',
    '需要先上传素材与要求',
    '请先提交素材和要求',
    z.object({ artProjectId: z.string().max(64) }).strict()
  ),
  PROMPT_INPUT_MISMATCH: def(
    'PROMPT_INPUT_MISMATCH',
    409,
    'conflict',
    false,
    'warning',
    'errors.promptInputMismatch',
    'fix_input',
    '提示词引用了失效的输入',
    '请先移除失效引用',
    z
      .object({
        missingAssetIds: z.array(z.string().max(64)).max(20),
        missingRequirementIds: z.array(z.string().max(80)).max(50)
      })
      .strict()
  ),
  PROMPT_REQUIREMENT_UNCOVERED: def(
    'PROMPT_REQUIREMENT_UNCOVERED',
    422,
    'validation',
    false,
    'warning',
    'errors.promptRequirementUncovered',
    'fix_input',
    '有必须要求未被覆盖',
    '请补充块或确认忽略',
    z.object({ requirementIds: z.array(z.string().max(80)).max(50) }).strict()
  ),
  PROMPT_VERSION_REQUIRED: def(
    'PROMPT_VERSION_REQUIRED',
    409,
    'conflict',
    false,
    'warning',
    'errors.promptVersionRequired',
    'fix_input',
    '需要先提交提示词版本',
    '请先完成提示词并提交版本',
    z.object({ artProjectId: z.string().max(64) }).strict()
  ),
  ART_ACTIVE_VERSION_CHANGED: def(
    'ART_ACTIVE_VERSION_CHANGED',
    409,
    'conflict',
    false,
    'warning',
    'errors.artActiveVersionChanged',
    'refresh_resource',
    '当前立绘版本已变化',
    '请刷新后重新比较候选',
    z
      .object({
        expected: z.string().max(64).nullable(),
        actual: z.string().max(64).nullable()
      })
      .strict()
  ),
  ART_VERSION_IMMUTABLE: def(
    'ART_VERSION_IMMUTABLE',
    409,
    'conflict',
    false,
    'error',
    'errors.artVersionImmutable',
    'refresh_resource',
    '立绘版本不可修改',
    '请新建版本或切换 active',
    z.object({ versionId: z.string().max(64) }).strict()
  ),
  ART_IMAGE_INVALID: def(
    'ART_IMAGE_INVALID',
    422,
    'validation',
    false,
    'warning',
    'errors.artImageInvalid',
    'fix_input',
    '立绘图片无效',
    '请检查图片格式、尺寸与内容',
    z.object({ reasons: z.array(z.string().max(80)).max(20) }).strict()
  ),
  ART_CANDIDATE_NOT_ACCEPTABLE: def(
    'ART_CANDIDATE_NOT_ACCEPTABLE',
    409,
    'conflict',
    false,
    'warning',
    'errors.artCandidateNotAcceptable',
    'refresh_resource',
    '候选不可采纳',
    '请刷新后选择仍然就绪的候选',
    z
      .object({
        candidateId: z.string().max(64),
        status: z.enum(['ready', 'accepted', 'rejected', 'expired'])
      })
      .strict()
  ),
  FORK_BRANCH_CONFLICT: def(
    'FORK_BRANCH_CONFLICT',
    409,
    'conflict',
    false,
    'warning',
    'errors.forkBranchConflict',
    'fix_input',
    '分支名在父项目中已存在',
    '请更换分支名',
    z
      .object({
        parentArtProjectId: z.string().max(64),
        branchLabel: z.string().max(80)
      })
      .strict()
  ),
  FORK_SOURCE_UNCOMMITTED: def(
    'FORK_SOURCE_UNCOMMITTED',
    409,
    'conflict',
    false,
    'warning',
    'errors.forkSourceUncommitted',
    'reload',
    'Fork 源尚未提交',
    '请先提交版本',
    z.object({}).strict()
  ),
  JOB_CANCEL_NOT_ALLOWED: def(
    'JOB_CANCEL_NOT_ALLOWED',
    409,
    'conflict',
    false,
    'warning',
    'errors.jobCancelNotAllowed',
    'refresh_resource',
    '任务当前不可取消',
    '请刷新任务状态',
    z
      .object({
        status: z.enum(['succeeded', 'failed', 'cancelled', 'unknown_outcome'])
      })
      .strict()
  ),
  JOB_LEASE_LOST: def(
    'JOB_LEASE_LOST',
    409,
    'conflict',
    false,
    'warning',
    'errors.jobLeaseLost',
    'retry',
    '任务租约已失效',
    '请重试操作',
    z.object({ jobId: z.string().max(64) }).strict()
  ),
  PROVIDER_NOT_CONFIGURED: def(
    'PROVIDER_NOT_CONFIGURED',
    422,
    'validation',
    false,
    'warning',
    'errors.providerNotConfigured',
    'open_settings',
    '模型服务未配置',
    '请在设置中启用并填写模型服务',
    z.object({ connectionId: z.string().max(64).optional() }).strict()
  ),
  PROVIDER_CAPABILITY_UNSUPPORTED: def(
    'PROVIDER_CAPABILITY_UNSUPPORTED',
    422,
    'validation',
    false,
    'warning',
    'errors.providerCapabilityUnsupported',
    'choose_other',
    '模型缺少所需能力',
    '请更换支持参考图的生图模型',
    z.object({ capability: z.string().max(80) }).strict()
  ),
  PROVIDER_MODELS_UNSUPPORTED: def(
    'PROVIDER_MODELS_UNSUPPORTED',
    404,
    'dependency',
    false,
    'warning',
    'errors.providerModelsUnsupported',
    'choose_other',
    '该服务商不支持模型发现',
    '可改用自定义连接并手工填写模型'
  ),
  PROVIDER_MODEL_NOT_AVAILABLE: def(
    'PROVIDER_MODEL_NOT_AVAILABLE',
    422,
    'validation',
    false,
    'warning',
    'errors.providerModelNotAvailable',
    'choose_other',
    '所选模型不可用',
    '该连接目录中没有符合要求的模型，请刷新目录或选择其他模型',
    z
      .object({
        connectionId: z.string().max(64).optional(),
        kind: z.enum(['chat', 'image']).optional(),
        modelId: z.string().max(200).optional()
      })
      .strict()
  ),
  PROVIDER_BILLABLE_CONFIRMATION_REQUIRED: def(
    'PROVIDER_BILLABLE_CONFIRMATION_REQUIRED',
    422,
    'validation',
    false,
    'warning',
    'errors.providerBillableConfirmationRequired',
    'fix_input',
    '需要确认生图测试',
    '该测试会调用生图模型并可能产生费用，请确认后继续',
    z.object({ connectionId: z.string().max(64) }).strict()
  ),
  BACKUP_FAILED: def(
    'BACKUP_FAILED',
    500,
    'resource',
    true,
    'error',
    'errors.backupFailed',
    'retry',
    '备份失败',
    '请重试导出',
    z.object({}).strict()
  ),
  BACKUP_NOT_READY: def(
    'BACKUP_NOT_READY',
    409,
    'conflict',
    false,
    'info',
    'errors.backupNotReady',
    'refresh_resource',
    '备份尚未就绪',
    '请等待备份任务完成',
    z
      .object({
        status: z.enum(['queued', 'leased', 'running', 'retrying', 'waiting_user'])
      })
      .strict()
  ),
  BACKUP_TOO_LARGE: def(
    'BACKUP_TOO_LARGE',
    413,
    'resource',
    false,
    'warning',
    'errors.backupTooLarge',
    'choose_other',
    '备份体积超过上限',
    '请先清理未引用资产',
    z
      .object({
        bytes: z.number().int().nonnegative(),
        limit: z.number().int().positive()
      })
      .strict()
  ),
  ASSET_INVALID: def(
    'ASSET_INVALID',
    422,
    'validation',
    false,
    'warning',
    'errors.assetInvalid',
    'fix_input',
    '素材文件无效',
    '仅支持 PNG/JPEG/WebP 图片',
    z.object({ reasons: z.array(z.string().max(80)).max(20) }).strict()
  ),
  ASSET_TOO_LARGE: def(
    'ASSET_TOO_LARGE',
    413,
    'validation',
    false,
    'warning',
    'errors.assetTooLarge',
    'fix_input',
    '素材文件过大',
    '请上传更小的图片',
    z
      .object({
        bytes: z.number().int().nonnegative(),
        limit: z.number().int().positive()
      })
      .strict()
  ),
  ASSET_NOT_FOUND: def(
    'ASSET_NOT_FOUND',
    404,
    'not_found',
    false,
    'warning',
    'errors.assetNotFound',
    'reload',
    '素材不存在',
    '请刷新素材列表',
    z.object({}).strict()
  ),
  PROJECT_HAS_ACTIVE_JOBS: def(
    'PROJECT_HAS_ACTIVE_JOBS',
    409,
    'conflict',
    false,
    'warning',
    'errors.projectHasActiveJobs',
    'refresh_resource',
    '项目仍有任务运行',
    '请等待或取消任务后再删除',
    z.object({ jobIds: z.array(z.string().max(64)).max(20) }).strict()
  ),
  RESOURCE_DELETED: def(
    'RESOURCE_DELETED',
    410,
    'not_found',
    false,
    'warning',
    'errors.resourceDeleted',
    'reload',
    '资源已删除',
    '该资源已被删除',
    z.object({ resource: z.enum(['character', 'artProject']) }).strict()
  ),
  ROW_VERSION_CONFLICT: def(
    'ROW_VERSION_CONFLICT',
    409,
    'conflict',
    false,
    'warning',
    'errors.rowVersionConflict',
    'refresh_resource',
    '资源已被修改',
    '请刷新后重试',
    z
      .object({
        expected: z.number().int().nonnegative(),
        actual: z.number().int().nonnegative().optional()
      })
      .strict()
  ),
  AGENT_RUN_NOT_FOUND: def(
    'AGENT_RUN_NOT_FOUND',
    404,
    'not_found',
    false,
    'warning',
    'errors.agentRunNotFound',
    'refresh_resource',
    '智能体运行不存在',
    '指定的 Agent run 不存在'
  ),
  AGENT_RUN_NOT_ACTIVE: def(
    'AGENT_RUN_NOT_ACTIVE',
    409,
    'conflict',
    false,
    'warning',
    'errors.agentRunNotActive',
    'none',
    '运行已结束',
    '该 Agent run 已到终态，不能再接收输入'
  ),
  AGENT_SESSION_NOT_FOUND: def(
    'AGENT_SESSION_NOT_FOUND',
    404,
    'not_found',
    false,
    'warning',
    'errors.agentSessionNotFound',
    'none',
    '智能体会话不存在',
    '指定的 Agent 会话不存在或未落库',
    z.object({ sessionId: z.string().max(64).optional() }).strict()
  ),
  AGENT_SESSION_SCOPE_MISMATCH: def(
    'AGENT_SESSION_SCOPE_MISMATCH',
    409,
    'conflict',
    false,
    'warning',
    'errors.agentSessionScopeMismatch',
    'refresh_resource',
    'Session 资源不匹配',
    '运行资源与 Session 绑定的资源不一致',
    z
      .object({
        sessionId: z.string().max(64),
        expected: z.object({ kind: z.string().max(64), id: z.string().max(64) }).strict(),
        actual: z.object({ kind: z.string().max(64), id: z.string().max(64) }).strict()
      })
      .strict()
  ),
  SESSION_MEMORY_SOURCE_CHANGED: def(
    'SESSION_MEMORY_SOURCE_CHANGED',
    409,
    'conflict',
    false,
    'warning',
    'errors.sessionMemorySourceChanged',
    'retry',
    'Session 记忆来源已变化',
    'Session 历史在摘要完成前发生变化，请基于最新历史重试',
    z.object({ sessionId: z.string().max(64) }).strict()
  ),
  AGENT_LEASE_LOST: def(
    'AGENT_LEASE_LOST',
    409,
    'conflict',
    false,
    'error',
    'errors.agentLeaseLost',
    'retry',
    '运行租约已失效',
    '执行者已失去该 run 的租约，运行结果未知',
    z.object({ runId: z.string().max(64).optional() }).strict()
  ),
  AGENT_CAUSE_NOT_TERMINAL: def(
    'AGENT_CAUSE_NOT_TERMINAL',
    409,
    'conflict',
    false,
    'warning',
    'errors.agentCauseNotTerminal',
    'choose_other',
    '因果 run 尚未结束',
    '因果前置 run 必须已到终态才能建立该关联',
    z
      .object({
        causedByRunId: z.string().max(64).optional(),
        status: z.string().max(32).optional()
      })
      .strict()
  ),
  AGENT_RUN_CANCELLED: def(
    'AGENT_RUN_CANCELLED',
    409,
    'conflict',
    false,
    'warning',
    'errors.agentRunCancelled',
    'none',
    '运行已取消',
    '运行等待被中断取消，未产生结果'
  ),
  AGENT_COMPLETION_GUARD_FAILED: def(
    'AGENT_COMPLETION_GUARD_FAILED',
    500,
    'internal',
    false,
    'error',
    'errors.agentCompletionGuardFailed',
    'none',
    '完成守卫失败',
    '宿主完成守卫执行失败，运行未交付结果'
  ),
  AGENT_APPROVAL_NOT_FOUND: def(
    'AGENT_APPROVAL_NOT_FOUND',
    404,
    'not_found',
    false,
    'warning',
    'errors.agentApprovalNotFound',
    'refresh_resource',
    '审批请求不存在',
    '指定的审批请求不存在或已处理'
  ),
  AGENT_APPROVAL_EXPIRED: def(
    'AGENT_APPROVAL_EXPIRED',
    409,
    'conflict',
    true,
    'warning',
    'errors.agentApprovalExpired',
    'retry',
    '审批已过期',
    '审批请求超过等待时限'
  ),
  AGENT_APPROVAL_SCOPE_MISMATCH: def(
    'AGENT_APPROVAL_SCOPE_MISMATCH',
    409,
    'conflict',
    false,
    'error',
    'errors.agentApprovalScopeMismatch',
    'none',
    '审批绑定不匹配',
    'proof 绑定的工具调用、scope 或 hash 与当前请求不一致'
  ),
  AGENT_APPROVAL_PROOF_INVALID: def(
    'AGENT_APPROVAL_PROOF_INVALID',
    403,
    'permission',
    false,
    'error',
    'errors.agentApprovalProofInvalid',
    'none',
    '审批证明无效',
    'proof 未由本地 UI 铸造或绑定错误'
  ),
  AGENT_APPROVAL_PROOF_REUSED: def(
    'AGENT_APPROVAL_PROOF_REUSED',
    409,
    'conflict',
    false,
    'error',
    'errors.agentApprovalProofReused',
    'none',
    '审批证明已使用',
    '同一 proof 不能被消费两次'
  ),
  AGENT_INBOX_FULL: def(
    'AGENT_INBOX_FULL',
    409,
    'conflict',
    true,
    'warning',
    'errors.agentInboxFull',
    'retry',
    '输入队列已满',
    '运行中待领取得输入已达上限'
  ),
  AGENT_ASK_TIMED_OUT: def(
    'AGENT_ASK_TIMED_OUT',
    504,
    'dependency',
    false,
    'error',
    'errors.agentAskTimedOut',
    'none',
    '提问超时',
    '等待用户回答超时且无默认值'
  ),
  AGENT_RESUME_BASE_CHANGED: def(
    'AGENT_RESUME_BASE_CHANGED',
    409,
    'conflict',
    false,
    'error',
    'errors.agentResumeBaseChanged',
    'fix_input',
    '基底已变化',
    '恢复时输入基底 hash 与检查点记录不一致',
    z.object({ changed: z.array(z.string().max(80)).max(50) }).strict()
  ),
  AGENT_DEFINITION_NOT_FOUND: def(
    'AGENT_DEFINITION_NOT_FOUND',
    404,
    'not_found',
    false,
    'error',
    'errors.agentDefinitionNotFound',
    'refresh_resource',
    '智能体定义不存在',
    '未注册的 definitionId 或版本'
  ),
  AGENT_PROVIDER_REQUIRED: def(
    'AGENT_PROVIDER_REQUIRED',
    400,
    'validation',
    false,
    'warning',
    'errors.agentProviderRequired',
    'fix_input',
    '缺少模型配置',
    'model 模式必须提供 provider'
  ),
  AGENT_MODE_MISMATCH: def(
    'AGENT_MODE_MISMATCH',
    400,
    'validation',
    false,
    'warning',
    'errors.agentModeMismatch',
    'fix_input',
    '执行模式不匹配',
    'definition 的执行模式与请求的 provider 组合不符'
  ),
  AGENT_STATE_TRANSITION_INVALID: def(
    'AGENT_STATE_TRANSITION_INVALID',
    409,
    'conflict',
    false,
    'error',
    'errors.agentStateTransitionInvalid',
    'none',
    '状态跳转非法',
    '请求的 run 状态转换不在状态机允许范围内'
  ),
  AGENT_BUDGET_EXHAUSTED: def(
    'AGENT_BUDGET_EXHAUSTED',
    409,
    'conflict',
    false,
    'warning',
    'errors.agentBudgetExhausted',
    'none',
    '运行预算已耗尽',
    '步数、工具调用、时长或成本达到上限'
  ),
  AGENT_BUDGET_WALLTIME: def(
    'AGENT_BUDGET_WALLTIME',
    409,
    'conflict',
    false,
    'warning',
    'errors.agentBudgetWalltime',
    'none',
    '运行时长超限',
    '运行墙钟超过定义允许的上限'
  ),
  AGENT_BUDGET_STEPS: def(
    'AGENT_BUDGET_STEPS',
    409,
    'conflict',
    false,
    'warning',
    'errors.agentBudgetSteps',
    'none',
    '运行步数超限',
    '循环步数超过定义允许的上限'
  ),
  AGENT_BUDGET_TOOLS: def(
    'AGENT_BUDGET_TOOLS',
    409,
    'conflict',
    false,
    'warning',
    'errors.agentBudgetTools',
    'none',
    '工具调用超限',
    '工具调用次数超过定义允许的上限'
  ),
  AGENT_BUDGET_TOKENS: def(
    'AGENT_BUDGET_TOKENS',
    409,
    'conflict',
    false,
    'warning',
    'errors.agentBudgetTokens',
    'none',
    '运行 token 预算耗尽',
    '累计 token 用量达到定义或共享账本的 token 预算上限'
  ),
  AGENT_BUDGET_USD: def(
    'AGENT_BUDGET_USD',
    409,
    'conflict',
    false,
    'warning',
    'errors.agentBudgetUsd',
    'none',
    '运行成本超限',
    '累计美元成本达到定义的 maxBudgetUsd 上限'
  ),
  AGENT_BUDGET_ROLLOUT_BUDGET: def(
    'AGENT_BUDGET_ROLLOUT_BUDGET',
    409,
    'conflict',
    false,
    'warning',
    'errors.agentRolloutBudget',
    'none',
    '工作流预算已耗尽',
    '同一工作流的共享账本已被兄弟运行用完'
  ),
  AGENT_OUTPUT_TRUNCATED: def(
    'AGENT_OUTPUT_TRUNCATED',
    422,
    'validation',
    false,
    'warning',
    'errors.agentOutputTruncated',
    'retry',
    '输出被截断',
    '模型输出达到长度上限，未能形成完整结构'
  ),
  AGENT_SYSTEM_POLICY_CHANGED: def(
    'AGENT_SYSTEM_POLICY_CHANGED',
    409,
    'conflict',
    false,
    'warning',
    'errors.agentSystemPolicyChanged',
    'none',
    '提示词已变更',
    '定义的系统提示词在运行开始后改变且未声明兼容版本'
  ),
  SKILL_TOOL_SET_EMPTY: def(
    'SKILL_TOOL_SET_EMPTY',
    409,
    'conflict',
    false,
    'warning',
    'errors.skillToolSetEmpty',
    'none',
    'Skill 无可用工具',
    'Skill 声明的工具与定义白名单的交集为空'
  ),
  AGENT_PROVIDER_FAILED: def(
    'AGENT_PROVIDER_FAILED',
    502,
    'dependency',
    true,
    'error',
    'errors.agentProviderFailed',
    'retry',
    '模型调用失败',
    'Provider 调用在运行中失败'
  ),
  AGENT_EXTERNAL_UNAVAILABLE: def(
    'AGENT_EXTERNAL_UNAVAILABLE',
    502,
    'dependency',
    true,
    'error',
    'errors.agentExternalUnavailable',
    'retry',
    '外部智能体不可用',
    '外部 Agent 运行器未配置或不可达',
    z.object({ externalAgentId: z.string().max(128).optional() }).strict()
  ),
  AGENT_PIPELINE_FAILED: def(
    'AGENT_PIPELINE_FAILED',
    409,
    'conflict',
    false,
    'error',
    'errors.agentPipelineFailed',
    'none',
    '工作流失败',
    'pipeline 阶段执行失败',
    z
      .object({
        stageId: z.string().max(128).optional(),
        slotId: z.string().max(128).optional(),
        childRunId: z.string().max(64).optional(),
        errorCode: z.string().max(80).optional(),
        reason: z.string().max(200).optional()
      })
      .strict()
  ),
  AGENT_PIPELINE_STAGE_REQUIRED: def(
    'AGENT_PIPELINE_STAGE_REQUIRED',
    409,
    'conflict',
    false,
    'error',
    'errors.agentPipelineStageRequired',
    'none',
    '缺少阶段上下文',
    'pipeline 只能通过 ctx.stage 声明阶段并在阶段内创建子 run'
  ),
  AGENT_PIPELINE_STAGE_CONFLICT: def(
    'AGENT_PIPELINE_STAGE_CONFLICT',
    409,
    'conflict',
    false,
    'error',
    'errors.agentPipelineStageConflict',
    'none',
    '阶段定义冲突',
    'pipeline 内阶段 id 唯一且不允许嵌套',
    z
      .object({
        stageId: z.string().max(128).optional(),
        reason: z.string().max(200).optional()
      })
      .strict()
  ),
  AGENT_PIPELINE_SLOT_CONFLICT: def(
    'AGENT_PIPELINE_SLOT_CONFLICT',
    409,
    'conflict',
    false,
    'error',
    'errors.agentPipelineSlotConflict',
    'none',
    '子任务槽位冲突',
    '同一 pipeline 内的 slotId 只能对应一次请求',
    z.object({ slotId: z.string().max(128).optional() }).strict()
  ),
  AGENT_PIPELINE_CHILD_NOT_ALLOWED: def(
    'AGENT_PIPELINE_CHILD_NOT_ALLOWED',
    409,
    'conflict',
    false,
    'error',
    'errors.agentPipelineChildNotAllowed',
    'none',
    '子定义未被允许',
    'pipeline 只能创建 allowedChildren 中声明的 child 定义',
    z
      .object({
        parentDefinitionId: z.string().max(64).optional(),
        definitionId: z.string().max(64).optional(),
        definitionVersion: z.string().max(32).optional()
      })
      .strict()
  ),
  AGENT_PIPELINE_OUTPUT_INVALID: def(
    'AGENT_PIPELINE_OUTPUT_INVALID',
    422,
    'validation',
    false,
    'error',
    'errors.agentPipelineOutputInvalid',
    'retry',
    '工作流输出不符合约定',
    'pipeline 返回的结果未通过 definition 的输出 schema'
  ),
  AGENT_PIPELINE_REPLAY_MISMATCH: def(
    'AGENT_PIPELINE_REPLAY_MISMATCH',
    409,
    'conflict',
    false,
    'error',
    'errors.agentPipelineReplayMismatch',
    'none',
    '工作流恢复不一致',
    '恢复时的子任务请求或阶段结果与已有记录不一致',
    z
      .object({
        stageId: z.string().max(128).optional(),
        slotId: z.string().max(128).optional(),
        childRunId: z.string().max(64).optional(),
        reason: z.string().max(200).optional()
      })
      .strict()
  ),
  AGENT_PIPELINE_CONTEXT_MISMATCH: def(
    'AGENT_PIPELINE_CONTEXT_MISMATCH',
    409,
    'conflict',
    false,
    'error',
    'errors.agentPipelineContextMismatch',
    'none',
    '子任务冻结上下文冲突',
    '子任务上下文改写了父运行冻结的任务键',
    z.object({ key: z.string().max(64) }).strict()
  ),
  AGENT_OUTPUT_SCHEMA_INVALID: def(
    'AGENT_OUTPUT_SCHEMA_INVALID',
    422,
    'validation',
    false,
    'error',
    'errors.agentOutputSchemaInvalid',
    'retry',
    '输出不符合约定',
    '模型最终输出未通过 definition 的输出 schema'
  ),
  AGENT_TOOL_RESULT_LIMIT_EXCEEDED: def(
    'AGENT_TOOL_RESULT_LIMIT_EXCEEDED',
    422,
    'resource',
    false,
    'warning',
    'errors.agentToolResultLimitExceeded',
    'fix_input',
    '工具结果过大',
    '单批工具结果超过模型可见消息预算'
  ),
  AGENT_RESULT_ARTIFACT_REQUIRED: def(
    'AGENT_RESULT_ARTIFACT_REQUIRED',
    500,
    'internal',
    false,
    'error',
    'errors.agentResultArtifactRequired',
    'contact_support',
    '大结果存储未配置',
    '子结果超过载荷上限，但 Harness 没有可用的 ArtifactStore'
  ),
  AGENT_RESULT_ARTIFACT_WRITE_FAILED: def(
    'AGENT_RESULT_ARTIFACT_WRITE_FAILED',
    500,
    'internal',
    true,
    'error',
    'errors.agentResultArtifactWriteFailed',
    'retry',
    '大结果保存失败',
    '子结果已超限但无法完整写入 ArtifactStore'
  ),
  AGENT_RUN_INTERRUPTED: def(
    'AGENT_RUN_INTERRUPTED',
    409,
    'conflict',
    false,
    'warning',
    'errors.agentRunInterrupted',
    'retry',
    '运行被中断',
    '进程重启时运行处于不可安全恢复的阶段'
  ),
  SNAPSHOT_STORE_REQUIRED: def(
    'SNAPSHOT_STORE_REQUIRED',
    500,
    'internal',
    false,
    'error',
    'errors.snapshotStoreRequired',
    'contact_support',
    '快照存储未配置',
    '配置了快照解析但缺少 artifact 存储，拒绝把大对象写入 run 行'
  ),
  CONTEXT_BUDGET_EXCEEDED: def(
    'CONTEXT_BUDGET_EXCEEDED',
    422,
    'validation',
    false,
    'error',
    'errors.contextBudgetExceeded',
    'fix_input',
    '上下文超出预算',
    '投影与采样后仍超过上下文预算'
  ),
  AGENT_TOOL_NOT_ALLOWED: def(
    'AGENT_TOOL_NOT_ALLOWED',
    403,
    'permission',
    false,
    'warning',
    'errors.agentToolNotAllowed',
    'none',
    '工具未授权',
    '工具不在 definition 白名单内'
  ),
  TOOL_INPUT_INVALID: def(
    'TOOL_INPUT_INVALID',
    400,
    'validation',
    false,
    'warning',
    'errors.toolInputInvalid',
    'retry',
    '工具参数无效',
    '工具调用参数未通过输入 schema'
  ),
  TOOL_OUTPUT_INVALID: def(
    'TOOL_OUTPUT_INVALID',
    502,
    'dependency',
    false,
    'error',
    'errors.toolOutputInvalid',
    'retry',
    '工具输出无效',
    '工具输出未通过输出 schema 或超出大小限制'
  ),
  TOOL_NOT_FOUND: def(
    'TOOL_NOT_FOUND',
    404,
    'not_found',
    false,
    'warning',
    'errors.toolNotFound',
    'refresh_resource',
    '工具不存在',
    '未注册的工具 id'
  ),
  TOOL_TIMEOUT: def(
    'TOOL_TIMEOUT',
    504,
    'dependency',
    true,
    'error',
    'errors.toolTimeout',
    'retry',
    '工具执行超时',
    '工具超过 timeoutMs'
  ),
  TOOL_APPROVAL_DENIED: def(
    'TOOL_APPROVAL_DENIED',
    403,
    'permission',
    false,
    'warning',
    'errors.toolApprovalDenied',
    'none',
    '操作被拒绝',
    '用户拒绝或审批超时'
  ),
  TOOL_SCOPE_DENIED: def(
    'TOOL_SCOPE_DENIED',
    403,
    'permission',
    false,
    'warning',
    'errors.toolScopeDenied',
    'none',
    '工具超出作用域',
    '工具不可用于当前 run 的 scope'
  ),
  TOOL_BASE_REQUIRED: def(
    'TOOL_BASE_REQUIRED',
    409,
    'conflict',
    false,
    'warning',
    'errors.toolBaseRequired',
    'fix_input',
    '缺少基底 hash',
    '写工具要求 run 携带 base hash'
  ),
  TOOL_BASE_MISMATCH: def(
    'TOOL_BASE_MISMATCH',
    409,
    'conflict',
    false,
    'error',
    'errors.toolBaseMismatch',
    'refresh_resource',
    '基底已变化',
    '工具携带的 base hash 与 run 固定的状态 hash 不一致'
  ),
  TOOL_EXECUTION_BLOCKED: def(
    'TOOL_EXECUTION_BLOCKED',
    502,
    'dependency',
    false,
    'error',
    'errors.toolExecutionBlocked',
    'retry',
    '工具执行被阻断',
    '宿主 hook 失败导致 fail closed'
  ),
  TOOL_PREPARED_INVALID: def(
    'TOOL_PREPARED_INVALID',
    400,
    'validation',
    false,
    'error',
    'errors.toolPreparedInvalid',
    'none',
    '工具调用未准备',
    '执行入口只接受 prepare 产生的受控调用'
  ),
  TOOL_HANDLE_INVALID: def(
    'TOOL_HANDLE_INVALID',
    500,
    'internal',
    false,
    'fatal',
    'errors.toolHandleInvalid',
    'contact_support',
    '工具句柄无效',
    '注册的工具句柄不是 defineTool 产生'
  ),
  TOOL_DUPLICATE: def(
    'TOOL_DUPLICATE',
    500,
    'internal',
    false,
    'fatal',
    'errors.toolDuplicate',
    'contact_support',
    '工具重复注册',
    '同一 id@version 被注册两次'
  ),
  TOOL_SOURCE_UNAVAILABLE: def(
    'TOOL_SOURCE_UNAVAILABLE',
    503,
    'dependency',
    true,
    'error',
    'errors.toolSourceUnavailable',
    'retry',
    '工具来源不可用',
    '外部工具来源未连接或握手失败',
    z.object({ sourceId: z.string().max(32).optional() }).strict()
  ),
  PET_RESOURCE_NOT_FOUND: def(
    'PET_RESOURCE_NOT_FOUND',
    404,
    'not_found',
    false,
    'warning',
    'errors.petResourceNotFound',
    'refresh_resource',
    '桌宠资源不存在',
    '指定的桌宠资源不存在或已删除'
  ),
  PET_RESOURCE_DISABLED: def(
    'PET_RESOURCE_DISABLED',
    409,
    'conflict',
    false,
    'warning',
    'errors.petResourceDisabled',
    'open_settings',
    '桌宠资源未启用',
    '该资源未在桌宠阶段启用'
  ),
  PET_RESOURCE_HASH_CHANGED: def(
    'PET_RESOURCE_HASH_CHANGED',
    409,
    'conflict',
    false,
    'warning',
    'errors.petResourceHashChanged',
    'refresh_resource',
    '桌宠资源已变化',
    '资源内容与确认时不一致，需要重新授权'
  ),
  PET_RESOURCE_SCOPE_DENIED: def(
    'PET_RESOURCE_SCOPE_DENIED',
    403,
    'permission',
    false,
    'warning',
    'errors.petResourceScopeDenied',
    'none',
    '资源不能用于该阶段',
    '自定义资源只允许在桌宠阶段使用'
  ),
  MCP_IMPORT_INVALID: def(
    'MCP_IMPORT_INVALID',
    422,
    'validation',
    false,
    'warning',
    'errors.mcpImportInvalid',
    'fix_input',
    'MCP 配置无效',
    'MCP JSON 或传输配置未通过校验'
  ),
  MCP_TRANSPORT_UNSUPPORTED: def(
    'MCP_TRANSPORT_UNSUPPORTED',
    422,
    'validation',
    false,
    'warning',
    'errors.mcpTransportUnsupported',
    'fix_input',
    'MCP 传输不受支持',
    '当前构建不支持该 MCP 传输方式'
  ),
  MCP_CONNECTION_FAILED: def(
    'MCP_CONNECTION_FAILED',
    503,
    'dependency',
    true,
    'error',
    'errors.mcpConnectionFailed',
    'retry',
    'MCP 服务不可用',
    'MCP 服务未连接或握手失败'
  ),
  EXTERNAL_AGENT_NOT_DETECTED: def(
    'EXTERNAL_AGENT_NOT_DETECTED',
    404,
    'not_found',
    false,
    'warning',
    'errors.externalAgentNotDetected',
    'open_settings',
    '未检测到本地 Agent',
    '未发现对应的 Claude 或 Codex 本地进程'
  ),
  EXTERNAL_AGENT_NOT_CONNECTED: def(
    'EXTERNAL_AGENT_NOT_CONNECTED',
    409,
    'dependency',
    true,
    'warning',
    'errors.externalAgentNotConnected',
    'retry',
    '本地 Agent 未连接',
    '本地 Agent 控制通道当前不可用'
  ),
  TOOL_SCHEMA_CHANGED: def(
    'TOOL_SCHEMA_CHANGED',
    409,
    'conflict',
    false,
    'warning',
    'errors.toolSchemaChanged',
    'refresh_resource',
    '工具 schema 已变化',
    '外部工具 schema 与已批准版本不一致，需要重新审批',
    z
      .object({
        sourceId: z.string().max(32).optional(),
        toolName: z.string().max(128).optional(),
        expectedSchemaHash: z
          .string()
          .regex(/^[0-9a-f]{64}$/)
          .optional(),
        actualSchemaHash: z
          .string()
          .regex(/^[0-9a-f]{64}$/)
          .optional()
      })
      .strict()
  ),
  TOOL_DISABLED: def(
    'TOOL_DISABLED',
    409,
    'conflict',
    false,
    'warning',
    'errors.toolDisabled',
    'none',
    '工具不可调用',
    '工具尚未批准、已被禁用或缺少有效批准，不能调用'
  ),
  SANDBOX_UNAVAILABLE: def(
    'SANDBOX_UNAVAILABLE',
    503,
    'dependency',
    true,
    'error',
    'errors.sandboxUnavailable',
    'retry',
    '沙箱不可用',
    '操作系统沙箱或受限运行时不可用，脚本未执行'
  ),
  SANDBOX_TIMEOUT: def(
    'SANDBOX_TIMEOUT',
    504,
    'dependency',
    true,
    'error',
    'errors.sandboxTimeout',
    'retry',
    '脚本超时',
    '脚本超过墙钟限额，进程树已终止'
  ),
  SANDBOX_LIMIT_EXCEEDED: def(
    'SANDBOX_LIMIT_EXCEEDED',
    422,
    'validation',
    false,
    'warning',
    'errors.sandboxLimitExceeded',
    'retry',
    '脚本输出超限',
    '输出文件数、字节或日志超过限额'
  ),
  SANDBOX_MANIFEST_INVALID: def(
    'SANDBOX_MANIFEST_INVALID',
    502,
    'dependency',
    false,
    'error',
    'errors.sandboxManifestInvalid',
    'retry',
    '脚本输出清单无效',
    'evidence 清单缺失、schema 不符或文件 hash 不一致'
  ),
  SANDBOX_SCRIPT_FAILED: def(
    'SANDBOX_SCRIPT_FAILED',
    502,
    'dependency',
    false,
    'error',
    'errors.sandboxScriptFailed',
    'retry',
    '脚本执行失败',
    '脚本以非零状态退出或抛出异常'
  ),
  SANDBOX_PROFILE_INVALID: def(
    'SANDBOX_PROFILE_INVALID',
    500,
    'internal',
    false,
    'fatal',
    'errors.sandboxProfileInvalid',
    'contact_support',
    '沙箱策略生成失败',
    'SBPL 或权限参数构造失败'
  ),
  SANDBOX_INPUT_INVALID: def(
    'SANDBOX_INPUT_INVALID',
    422,
    'validation',
    false,
    'warning',
    'errors.sandboxInputInvalid',
    'fix_input',
    '沙箱输入无效',
    '输入资产缺失、名称非法或重复，脚本未执行'
  ),
  SKILL_NOT_FOUND: def(
    'SKILL_NOT_FOUND',
    404,
    'not_found',
    false,
    'warning',
    'errors.skillNotFound',
    'none',
    'Skill 不存在',
    '指定的 Skill 版本不存在'
  ),
  SKILL_INVALID: def(
    'SKILL_INVALID',
    422,
    'validation',
    false,
    'warning',
    'errors.skillInvalid',
    'fix_input',
    'Skill 无效',
    'Skill manifest、文件或路径未通过校验'
  ),
  SKILL_HASH_CHANGED: def(
    'SKILL_HASH_CHANGED',
    409,
    'conflict',
    false,
    'warning',
    'errors.skillHashChanged',
    'refresh_resource',
    'Skill 内容已变化',
    'Skill 内容 hash 与绑定时不一致，需要重新审批'
  ),
  SKILL_TOOL_NOT_ALLOWED: def(
    'SKILL_TOOL_NOT_ALLOWED',
    403,
    'permission',
    false,
    'warning',
    'errors.skillToolNotAllowed',
    'none',
    'Skill 工具未授权',
    'Skill 声明的工具超出智能体定义的白名单'
  ),
  SKILL_BUDGET_EXCEEDED: def(
    'SKILL_BUDGET_EXCEEDED',
    422,
    'validation',
    false,
    'warning',
    'errors.skillBudgetExceeded',
    'fix_input',
    'Skill 超出大小限额',
    'Skill 的单文件或总字节超过 manifest 限额'
  ),
  SKILL_PENDING_REAPPROVAL: def(
    'SKILL_PENDING_REAPPROVAL',
    409,
    'conflict',
    false,
    'warning',
    'errors.skillPendingReapproval',
    'refresh_resource',
    'Skill 待重新审批',
    'Skill 内容已变化且尚未重新审批，未加载到运行中'
  ),
  LIVE2D_SOURCE_UNAVAILABLE: def(
    'LIVE2D_SOURCE_UNAVAILABLE',
    409,
    'conflict',
    false,
    'warning',
    'errors.live2dSourceUnavailable',
    'refresh_resource',
    'Live2D 来源立绘不可用',
    '来源立绘版本不存在或不属于当前项目',
    z.object({ artProjectId: z.string().max(64) }).strict()
  ),
  LIVE2D_VERSION_MISMATCH: def(
    'LIVE2D_VERSION_MISMATCH',
    409,
    'conflict',
    false,
    'warning',
    'errors.live2dVersionMismatch',
    'refresh_resource',
    'Live2D 版本不匹配',
    '请求关联的 Live2D 版本与目标版本不一致',
    z
      .object({
        expectedProjectVersionId: z.string().max(64),
        actualProjectVersionId: z.string().max(64)
      })
      .strict()
  ),
  LIVE2D_VERSION_ALREADY_EXISTS: def(
    'LIVE2D_VERSION_ALREADY_EXISTS',
    409,
    'conflict',
    false,
    'warning',
    'errors.live2dVersionAlreadyExists',
    'refresh_resource',
    'Live2D 版本已存在',
    '该立绘版本已经创建过 Live2D 版本',
    z
      .object({
        sourceArtVersionId: z.string().max(64),
        existingVersionId: z.string().max(64)
      })
      .strict()
  ),
  LIVE2D_EDIT_RUN_STALE: def(
    'LIVE2D_EDIT_RUN_STALE',
    409,
    'conflict',
    false,
    'warning',
    'errors.live2dEditRunStale',
    'refresh_resource',
    'AI 编辑结果已过期',
    '文档内容已变化，请重新生成 AI 编辑结果',
    z
      .object({
        runId: z.string().max(64),
        baseContentHash: z.string().regex(/^[0-9a-f]{64}$/),
        currentContentHash: z.string().regex(/^[0-9a-f]{64}$/)
      })
      .strict()
  ),
  LIVE2D_EDIT_RUN_NOT_READY: def(
    'LIVE2D_EDIT_RUN_NOT_READY',
    409,
    'conflict',
    false,
    'warning',
    'errors.live2dEditRunNotReady',
    'refresh_resource',
    'AI 编辑结果未就绪',
    '当前状态的 AI 编辑结果不能被接受或拒绝',
    z
      .object({
        runId: z.string().max(64),
        status: z.enum(['preview_ready', 'accepted', 'rejected', 'stale', 'failed'])
      })
      .strict()
  ),
  LIVE2D_RIG_REBIND_REQUIRED: def(
    'LIVE2D_RIG_REBIND_REQUIRED',
    409,
    'conflict',
    false,
    'warning',
    'errors.live2dRigRebindRequired',
    'refresh_resource',
    '绑定需要重做',
    '图层内容已变化，重新绑定后才能构建模型',
    z
      .object({
        projectVersionId: z.string().max(64),
        layerContentHash: z.string().regex(/^[0-9a-f]{64}$/),
        rigLayerContentHash: z.string().regex(/^[0-9a-f]{64}$/)
      })
      .strict()
  ),
  LIVE2D_AUDIT_INCOMPLETE: def(
    'LIVE2D_AUDIT_INCOMPLETE',
    409,
    'conflict',
    false,
    'warning',
    'errors.live2dAuditIncomplete',
    'fix_input',
    '适用性检查未完成',
    '部分适用性检查仍在等待结果',
    z
      .object({
        auditId: z.string().max(64),
        pendingCheckIds: z.array(z.enum(SUITABILITY_CHECK_IDS)).max(SUITABILITY_CHECK_IDS.length)
      })
      .strict()
  ),
  LIVE2D_AUDIT_STALE: def(
    'LIVE2D_AUDIT_STALE',
    409,
    'conflict',
    false,
    'warning',
    'errors.live2dAuditStale',
    'refresh_resource',
    '适用性检查已过期',
    '来源输入已变化，请重新检查来源立绘',
    z
      .object({
        auditId: z.string().max(64),
        inputHash: z.string().regex(/^[0-9a-f]{64}$/),
        currentInputHash: z.string().regex(/^[0-9a-f]{64}$/)
      })
      .strict()
  ),
  LIVE2D_AUDIT_CONSENT_REQUIRED: def(
    'LIVE2D_AUDIT_CONSENT_REQUIRED',
    409,
    'conflict',
    false,
    'warning',
    'errors.live2dAuditConsentRequired',
    'fix_input',
    '需要视觉检测授权',
    '调用视觉检测前需要用户明确授权',
    z.object({ projectVersionId: z.string().max(64) }).strict()
  ),
  LIVE2D_AUDIT_PROVIDER_UNAVAILABLE: def(
    'LIVE2D_AUDIT_PROVIDER_UNAVAILABLE',
    503,
    'dependency',
    true,
    'error',
    'errors.live2dAuditProviderUnavailable',
    'open_settings',
    '视觉检测服务不可用',
    '视觉检测服务暂时不可用，请检查模型服务配置',
    z
      .object({
        connectionId: z.string().max(64),
        reason: z.string().max(200).optional()
      })
      .strict()
  ),
  LIVE2D_AUDIT_INVALID_OUTPUT: def(
    'LIVE2D_AUDIT_INVALID_OUTPUT',
    502,
    'dependency',
    false,
    'error',
    'errors.live2dAuditInvalidOutput',
    'retry',
    '视觉检测输出无效',
    '视觉检测返回的结果未通过校验',
    z.object({ agentRunId: z.string().max(64), reason: z.string().max(200) }).strict()
  ),
  LIVE2D_DECOMPOSE_QUOTA: def(
    'LIVE2D_DECOMPOSE_QUOTA',
    429,
    'rate_limit',
    false,
    'warning',
    'errors.live2dDecomposeQuota',
    'choose_other',
    '分层服务配额已用尽',
    '请切换分解提供方或改用上传 PSD',
    z.object({ provider: live2dDecomposeRunProviderModeSchema }).strict()
  ),
  LIVE2D_DECOMPOSE_UNAVAILABLE: def(
    'LIVE2D_DECOMPOSE_UNAVAILABLE',
    503,
    'dependency',
    true,
    'error',
    'errors.live2dDecomposeUnavailable',
    'retry',
    '分层服务不可用',
    '分解服务暂时不可用，请稍后重试或改用上传 PSD',
    z
      .object({
        provider: live2dDecomposeRunProviderModeSchema,
        reason: z.string().min(1).max(200).optional()
      })
      .strict()
  ),
  LIVE2D_DECOMPOSE_OUTPUT_INVALID: def(
    'LIVE2D_DECOMPOSE_OUTPUT_INVALID',
    502,
    'dependency',
    false,
    'error',
    'errors.live2dDecomposeOutputInvalid',
    'choose_other',
    '分层输出无效',
    '分解服务返回的 PSD 或图层结果未通过校验',
    z
      .object({
        provider: live2dDecomposeRunProviderModeSchema,
        reason: z.string().min(1).max(200)
      })
      .strict()
  ),
  LIVE2D_DECOMPOSE_CONSENT_REQUIRED: def(
    'LIVE2D_DECOMPOSE_CONSENT_REQUIRED',
    409,
    'conflict',
    false,
    'warning',
    'errors.live2dDecomposeConsentRequired',
    'fix_input',
    '需要上传授权',
    '调用 Hugging Face Space 前需要用户明确授权上传分层用立绘',
    z.object({ projectVersionId: z.string().max(64).optional() }).strict()
  ),
  LIVE2D_PSD_INVALID: def(
    'LIVE2D_PSD_INVALID',
    422,
    'validation',
    false,
    'warning',
    'errors.live2dPsdInvalid',
    'fix_input',
    'PSD 文件无效',
    'PSD 文件无法作为分层素材导入',
    z
      .object({
        reasons: z.array(z.string().min(1).max(120)).min(1).max(20)
      })
      .strict()
  ),
  LIVE2D_PSD_LIMIT_EXCEEDED: def(
    'LIVE2D_PSD_LIMIT_EXCEEDED',
    413,
    'resource',
    false,
    'warning',
    'errors.live2dPsdLimitExceeded',
    'fix_input',
    'PSD 超出导入限制',
    '请缩小 PSD 或减少图层后重试',
    z
      .object({
        limit: z.enum(['bytes', 'layers', 'width', 'height', 'decodedPixels']),
        value: z.number().int().nonnegative(),
        max: z.number().int().positive()
      })
      .strict()
  ),
  LIVE2D_PSD_PARSE_FAILED: def(
    'LIVE2D_PSD_PARSE_FAILED',
    422,
    'dependency',
    false,
    'error',
    'errors.live2dPsdParseFailed',
    'fix_input',
    'PSD 解析失败',
    'PSD 内容无法解析，请重新导出后重试',
    z.object({ reason: z.string().min(1).max(200) }).strict()
  )
} satisfies Record<string, ErrorDefinition>

export type ErrorCode = keyof typeof ERROR_REGISTRY

const fieldErrorSchema = z
  .object({
    path: z.string(),
    code: z.string(),
    messageKey: z.string()
  })
  .strict()

/** 对外错误响应，沿用 problem+json 并在 error 字段内携带分类与用户动作。 */
export const problemDetailsSchema = z
  .object({
    type: z.string(),
    title: z.string(),
    status: z.number().int().min(400).max(599),
    detail: z.string(),
    instance: z.string(),
    schemaVersion: z.literal('error/1'),
    requestId: z.string(),
    traceId: z.string(),
    retryable: z.boolean(),
    retryAfterMs: z.number().int().nonnegative().nullable(),
    error: z
      .object({
        code: z.string(),
        category: z.enum(ERROR_CATEGORIES),
        severity: z.enum(['info', 'warning', 'error', 'fatal']),
        messageKey: z.string(),
        userAction: z.enum(USER_ACTIONS),
        details: z.record(z.string(), z.unknown()),
        fieldErrors: z.array(fieldErrorSchema)
      })
      .strict(),
    supportId: z.string()
  })
  .strict()

export type ProblemDetails = z.infer<typeof problemDetailsSchema>

export interface BuildProblemInput {
  code: string
  requestId: string
  traceId: string
  supportId?: string
  instance: string
  detail?: string
  details?: Record<string, unknown>
  fieldErrors?: FieldError[]
  retryAfterMs?: number | null
}

/** 按 code 取定义；未知 code 一律回落到内部错误，避免暴露未登记错误的状态与文案。 */
export function getErrorDefinition(code: string): ErrorDefinition {
  if (Object.hasOwn(ERROR_REGISTRY, code)) {
    return ERROR_REGISTRY[code as ErrorCode]!
  }
  return ERROR_REGISTRY.SYS_INTERNAL!
}

/**
 * 由错误码与请求上下文构建 problem+json 响应。
 * 内部错误隐藏调用方传入的 details 和 detail，只暴露默认文案，防止内部信息外泄；
 * details 不符合该错误码 schema 时直接抛错，不产出格式错误的响应。
 */
export function buildProblem(input: BuildProblemInput): ProblemDetails {
  const def = getErrorDefinition(input.code)
  const isInternal = def.code === 'SYS_INTERNAL'
  const rawDetails = isInternal ? {} : (input.details ?? {})
  const parsedDetails = def.detailsSchema.safeParse(rawDetails)
  if (!parsedDetails.success) {
    throw new Error(`error details do not match ${def.code} schema`)
  }
  const detail = isInternal ? def.defaultDetail : (input.detail ?? def.defaultDetail)
  return {
    type: `https://app.local/errors/${def.code}`,
    title: def.title,
    status: def.httpStatus,
    detail,
    instance: input.instance,
    schemaVersion: 'error/1',
    requestId: input.requestId,
    traceId: input.traceId,
    retryable: def.retryable,
    retryAfterMs: input.retryAfterMs ?? null,
    error: {
      code: def.code,
      category: def.category,
      severity: def.severity,
      messageKey: def.messageKey,
      userAction: def.userAction,
      details: parsedDetails.data,
      fieldErrors: input.fieldErrors ?? []
    },
    supportId: input.supportId ?? input.requestId
  }
}
