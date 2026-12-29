import type { SchemaMeta } from './types'

const capabilitiesExample = {
  schemaVersion: 'provider-capabilities/1',
  chat: { maxImages: 8, maxPromptChars: 200000, supportsVision: true },
  image: {
    maxReferenceImages: 10,
    maxPromptChars: 100000,
    supportsNegativePrompt: true,
    supportsWeightSyntax: false,
    supportsSeed: true,
    maxCount: 4,
    sizes: ['1K', '2K', '4K']
  }
}

const providerModelExample = {
  id: 'seedream-4.0',
  name: 'Seedream 4.0',
  kind: 'image',
  adapter: 'seedream',
  capabilities: capabilitiesExample
}

const providerConnectionExample = {
  id: 'conn_01M8Y3K2E0X2VTBYC65HKDH11Y',
  label: 'Seedream 生产',
  kind: 'image',
  adapter: 'seedream',
  baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
  presetId: 'custom',
  defaultModelId: 'seedream-4.0',
  enabled: true,
  models: [providerModelExample],
  modelsRefreshedAt: '2026-12-03T08:00:00.000Z',
  hasSecret: true,
  createdAt: '2026-12-01T09:00:00.000Z',
  updatedAt: '2026-12-03T08:00:00.000Z',
  rowVersion: 4
}

const jobEventExample = {
  id: 'jev_01M8Y3K2E0NX7ZXZ77HR5E07J4',
  seq: 3,
  type: 'progress',
  payload: { progress: 0.5 },
  createdAt: '2026-12-03T08:42:00.000Z'
}

const approvalExample = {
  id: 'aapr_01M8Y3K2E0MWRW8D6HYM9RYEF9',
  runId: 'arun_01M8Y3K2E0JRZVGG3VK1XN77RF',
  toolId: 'filesystem.write',
  status: 'pending',
  createdAt: '2026-12-03T09:40:00.000Z',
  resolvedAt: null
}

const agentRunExample = {
  id: 'arun_01M8Y3K2E0JRZVGG3VK1XN77RF',
  definitionId: 'live2d.preparation.board_prompt',
  definitionVersion: '1.0.0',
  scope: { kind: 'project', id: 'artp_01M8Y3K2DZZ6P18C5MEX4ANNW3' },
  status: 'completed',
  inputHash: '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
  output: { kind: 'proposal', proposalSchema: 'live2d-board-prompt/1' },
  errorCode: null,
  createdAt: '2026-12-03T09:05:00.000Z',
  finishedAt: '2026-12-03T09:06:00.000Z',
  parentRunId: null,
  depth: 0,
  sessionId: 'ases_01M8Y3K2E03MJB0B8WXY25D759',
  causedByRunId: null
}

const childRunExample = {
  ...agentRunExample,
  id: 'arun_01M8Y3WCTNNCJTQ288Q4WP5993',
  status: 'running',
  finishedAt: null,
  parentRunId: agentRunExample.id,
  depth: 1,
  causedByRunId: agentRunExample.id
}

/** 后台任务、资产、供应商与智能体运行模型的中文元数据。 */
export const runtimeSchemaMeta: Record<string, SchemaMeta> = {
  FileGrantCatalog: {
    title: '目录授权',
    description: '显示可授权范围与已授权目录名称。',
    example: { targets: [], grants: [] }
  },
  AssistantToolStatuses: {
    title: '助手工具状态',
    description: '列出每个助手的工具开关、版本与不可用原因。',
    example: []
  },
  PendingToolReviews: { title: '待审批工具请求', description: '等待用户决定的请求与预览。', example: [] },
  WebSettings: {
    title: '联网服务',
    description: '当前搜索工具与候选服务的授权状态。',
    example: { selected: null, available: false, candidates: [] }
  },
  WebSourceListResponse: {
    title: '网页来源列表',
    description: '当前运行引用的网页和查证时间。',
    example: { sources: [] }
  },
  UserTaskDto: {
    title: '个人待办',
    description: '待办步骤、进度、版本与提醒。nextAt 为下次提醒的 Unix 毫秒时间戳。',
    example: {
      id: 'utask_01M8Y3K2E0X2VTBYC65HKDH11Y',
      scope: { kind: 'pet', id: 'pet_01M8Y3K2E0X2VTBYC65HKDH11Y' },
      title: '检查图层',
      steps: [],
      version: 1,
      status: 'open',
      progress: '0/1',
      reminder: null
    }
  },
  UserTaskListResponse: {
    title: '个人待办列表',
    description: '当前范围内尚未取消的待办。',
    example: { items: [] }
  },
  UserTaskNoticeResponse: {
    title: '待展示提醒',
    description: '领取后不重复展示。scheduledAt 为原计划的 Unix 毫秒时间戳。',
    example: { items: [] }
  },
  JobDto: {
    title: '后台任务',
    description: '持久化任务队列中的任务及其执行状态',
    example: {
      id: 'job_01M8Y3K2E0E2J9MADB0945K5S8',
      type: 'generation',
      status: 'succeeded',
      attempts: 1,
      maxAttempts: 3,
      progress: 1,
      errorCode: null,
      errorMessage: null,
      result: { generationId: 'gen_01M8Y3K2E0ET45Z7SZNAH53ZDZ' },
      cancelRequested: false,
      createdAt: '2026-12-03T08:40:00.000Z',
      updatedAt: '2026-12-03T08:45:00.000Z'
    },
    properties: {
      id: '任务 ID',
      type: '任务类型',
      status: '任务状态',
      attempts: '已尝试次数',
      maxAttempts: '最大尝试次数',
      progress: '执行进度（0-1）',
      errorCode: '失败时的错误码',
      errorMessage: '失败时的错误说明',
      result: '任务结果，结构随任务类型变化',
      cancelRequested: '是否已请求取消',
      createdAt: '创建时间',
      updatedAt: '更新时间'
    }
  },
  JobStatus: {
    title: '后台任务状态',
    description: '后台任务的执行状态',
    example: 'succeeded'
  },
  JobEventDto: {
    title: '任务事件',
    description: '后台任务执行过程中的日志与进度事件',
    example: jobEventExample,
    properties: {
      id: '事件 ID',
      seq: '事件序号',
      type: '事件类型',
      payload: '事件负载，结构随事件类型变化',
      createdAt: '创建时间'
    }
  },
  JobEventListResponse: {
    title: '任务事件列表响应',
    description: '按序号排列的任务事件',
    example: {
      items: [jobEventExample]
    },
    properties: {
      items: '任务事件条目'
    }
  },
  AssetDto: {
    title: '资产',
    description: '内容寻址的二进制资产及其元数据',
    example: {
      id: 'ast_01M8Y3K2DZZSMHNDYMXWJMNT1S',
      sha256: '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
      mediaType: 'image/png',
      byteSize: 2457600,
      width: 2048,
      height: 2048,
      createdAt: '2026-12-03T08:45:00.000Z'
    },
    properties: {
      id: '资产 ID',
      sha256: '内容哈希',
      mediaType: '媒体类型',
      byteSize: '文件大小（字节）',
      width: '图片宽度；非图片为 null',
      height: '图片高度；非图片为 null',
      createdAt: '创建时间'
    }
  },
  ProviderConnectionDto: {
    title: '供应商连接',
    description: '模型供应商的连接配置与能力声明',
    example: providerConnectionExample,
    properties: {
      id: '连接 ID',
      label: '显示名',
      kind: '连接用途',
      adapter: '供应商适配器',
      baseUrl: '接口地址；内置预设为 null',
      presetId: '固定预设分类；自定义为 custom，Mock 为 null',
      defaultModelId: '目录中的默认模型 ID',
      enabled: '是否启用',
      models: '可用模型列表',
      modelsRefreshedAt: '模型列表最近刷新时间',
      hasSecret: '是否已保存密钥',
      createdAt: '创建时间',
      updatedAt: '更新时间',
      rowVersion: '行版本号，用于乐观并发控制'
    }
  },
  ProviderModelProfile: {
    title: '供应商模型',
    description: '供应商连接下的单个模型及其能力',
    example: providerModelExample,
    properties: {
      id: '模型 ID',
      name: '模型显示名',
      kind: '模型用途',
      adapter: '供应商适配器',
      capabilities: '模型能力声明',
      'capabilities.schemaVersion': '能力声明版本',
      'capabilities.chat': '对话与视觉理解能力',
      'capabilities.chat.maxImages': '单次请求最多接收的图片数',
      'capabilities.chat.maxPromptChars': '提示词最大字符数',
      'capabilities.chat.supportsVision': '是否支持视觉输入',
      'capabilities.image': '图像生成能力',
      'capabilities.image.maxReferenceImages': '最多参考图数量',
      'capabilities.image.maxPromptChars': '提示词最大字符数',
      'capabilities.image.supportsNegativePrompt': '是否支持负向提示词',
      'capabilities.image.supportsWeightSyntax': '是否支持权重语法',
      'capabilities.image.supportsSeed': '是否支持随机种子',
      'capabilities.image.maxCount': '单次最多生成张数',
      'capabilities.image.sizes': '支持的尺寸档位'
    }
  },
  ProviderModelListDto: {
    title: '供应商模型列表响应',
    description: '供应商连接下的全部模型',
    example: {
      items: [providerModelExample]
    },
    properties: {
      items: '模型条目'
    }
  },
  ProviderListResponse: {
    title: '供应商连接列表响应',
    description: '全部供应商连接',
    example: {
      items: [providerConnectionExample]
    },
    properties: {
      items: '连接条目'
    }
  },
  ProviderProbeDto: {
    title: '供应商探测结果',
    description: '对供应商连接做连通性探测的结果',
    example: {
      ok: true,
      kind: 'image',
      adapter: 'seedream',
      model: 'seedream-4.0',
      latencyMs: 412,
      checkedAt: 1764750300000,
      billable: true
    },
    properties: {
      ok: '探测是否成功',
      kind: '连接用途',
      adapter: '供应商适配器',
      model: '探测使用的模型 ID',
      latencyMs: '往返延迟（毫秒）',
      checkedAt: '探测时间（毫秒时间戳）',
      billable: '本次探测是否可能产生费用'
    }
  },
  ProviderCapabilities: {
    title: '供应商能力声明',
    description: '供应商连接或模型支持的对话与生图能力',
    example: capabilitiesExample,
    properties: {
      schemaVersion: '能力声明版本',
      chat: '对话与视觉理解能力',
      'chat.maxImages': '单次请求最多接收的图片数',
      'chat.maxPromptChars': '提示词最大字符数',
      'chat.supportsVision': '是否支持视觉输入',
      image: '图像生成能力',
      'image.maxReferenceImages': '最多参考图数量',
      'image.maxPromptChars': '提示词最大字符数',
      'image.supportsNegativePrompt': '是否支持负向提示词',
      'image.supportsWeightSyntax': '是否支持权重语法',
      'image.supportsSeed': '是否支持随机种子',
      'image.maxCount': '单次最多生成张数',
      'image.sizes': '支持的尺寸档位'
    }
  },
  AgentRunStatus: {
    title: '智能体运行状态',
    description: '智能体运行的状态',
    example: 'completed'
  },
  AgentRunResponse: {
    title: '智能体运行',
    description: '一次智能体运行的定义、状态、输入输出与父子关系',
    example: agentRunExample,
    properties: {
      id: '运行 ID',
      definitionId: '智能体定义 ID',
      definitionVersion: '智能体定义版本',
      scope: '运行作用域',
      'scope.kind': '作用域类型',
      'scope.id': '作用域实体 ID',
      status: '运行状态',
      inputHash: '输入哈希',
      output: '结构化输出，随智能体定义变化',
      errorCode: '失败时的错误码',
      createdAt: '创建时间',
      finishedAt: '完成时间',
      parentRunId: '父运行 ID',
      depth: '在运行树中的深度',
      sessionId: '所属会话 ID',
      causedByRunId: '触发本次运行的上游运行 ID'
    }
  },
  AgentChildRunListResponse: {
    title: '子运行列表响应',
    description: '某次智能体运行的全部直接子运行',
    example: {
      items: [childRunExample]
    },
    properties: {
      items: '子运行条目'
    }
  },
  AgentEventResponse: {
    title: '智能体运行事件',
    description: '一次智能体运行中持久化的事件分块',
    example: {
      schemaVersion: 'agent-chunk/2',
      eventId: 'aevt_01J00000000000000000000000',
      runId: 'arun_01J00000000000000000000000',
      parentRunId: null,
      seq: 1,
      kind: 'tool.call.requested',
      emittedAt: 1760000000000,
      eventHash: 'a'.repeat(64),
      payload: { call: { id: 'wf_1', name: 'tool.echo', argumentsJson: '{}' } },
      surfaceOp: 'none'
    },
    properties: {
      schemaVersion: '事件 schema 版本',
      eventId: '事件 ID',
      runId: '所属运行 ID',
      parentRunId: '父运行 ID',
      seq: '运行内单调事件序号',
      kind: '事件类型',
      emittedAt: '事件产生时间',
      eventHash: '事件内容哈希',
      payload: '结构化事件负载',
      surfaceOp: '会话消息投影操作',
      sourceEventSeqs: '被替换事件在同一运行内的序号',
      messageId: '写入时生成的会话消息身份',
      source: '消息归属标记'
    }
  },
  AgentEventListResponse: {
    title: '智能体运行事件列表响应',
    description: '按事件序号排列的运行历史快照',
    example: {
      items: []
    },
    properties: {
      items: '运行事件条目'
    }
  },
  AgentDefinitionDebugDto: {
    title: '智能体定义调试元数据',
    description: '供本地调试台选择智能体和评估工具副作用的结构化定义信息',
    example: {
      id: 'agent.debug.chat',
      version: '1.0.0',
      executionMode: 'model',
      systemPrompt: 'Return one diagnostic JSON object.',
      allowedTools: [],
      toolSideEffects: [],
      proposalSchema: 'agent-debug-chat/1',
      ambiguityHandling: 'fail_with_questions',
      projection: { id: 'agent.debug.chat.context', version: '1.0.0' },
      limits: {
        contextBudgetTokens: 32000
      },
      internal: false
    },
    properties: {
      id: '智能体定义 ID',
      version: '智能体定义版本',
      executionMode: '模型执行或工具工作流执行',
      systemPrompt: '固定的系统提示词',
      allowedTools: '允许调用的工具 ID',
      toolSideEffects: '工具副作用类别',
      proposalSchema: '输出 proposal schema',
      ambiguityHandling: '歧义处理策略',
      projection: '上下文投影标识',
      limits: 'token 与上下文限制',
      internal: '是否为内部智能体'
    }
  },
  AgentDefinitionDebugListResponse: {
    title: '智能体定义调试元数据列表',
    description: '本地调试台可选择的全部注册智能体',
    example: { items: [] },
    properties: {
      items: '智能体定义调试元数据'
    }
  },
  AgentSessionResponse: {
    title: '智能体会话',
    description:
      '一段可复用 Agent 上下文及其界面状态。消息包含 system、user、assistant、tool 四类角色，由运行事件投影。',
    example: {
      id: 'ases_01M8Y3K2E03MJB0B8WXY25D759',
      entrypoint: 'live2d.layers',
      scope: { kind: 'live2dDocument', id: 'l2ddoc_01M8Y3K2E03MJB0B8WXY25D759' },
      title: '调整眼睛高光',
      titleSource: 'auto',
      state: {
        draft: '只调整眼睛',
        model: { connectionId: 'conn_01M8Y3K2E03MJB0B8WXY25D759', modelId: 'model_1' },
        scrollTop: 0
      },
      messages: [
        {
          id: 'sys:arun_01M8Y3K2E0JRZVGG3VK1XN77RF',
          role: 'system',
          text: '只修改用户选中的图层。',
          at: '2026-12-03T09:00:00.000Z',
          runId: 'arun_01M8Y3K2E0JRZVGG3VK1XN77RF'
        }
      ],
      rowVersion: 1,
      activeRunId: null,
      createdAt: '2026-12-03T09:00:00.000Z',
      updatedAt: '2026-12-03T09:00:00.000Z',
      archivedAt: null,
      runs: [agentRunExample]
    },
    properties: {
      id: '会话 ID',
      entrypoint: '使用该 Session 的产品区域',
      scope: 'Session 绑定的资源',
      title: '历史列表标题',
      titleSource: '标题来源：自动或手动',
      'scope.kind': '资源类型',
      'scope.id': '资源 ID',
      state: '草稿、模型与滚动位置；不包含消息',
      messages: '由 durable 事件投影的消息历史',
      rowVersion: '条件更新版本',
      activeRunId: '最新非终态根运行 ID',
      createdAt: '创建时间',
      updatedAt: '更新时间',
      archivedAt: '归档时间；归档不删除历史',
      runs: '会话内的运行'
    }
  },
  AgentSessionSummaryResponse: {
    title: '智能体会话摘要',
    description: '阶段历史列表中的一条会话。',
    example: {
      id: 'ases_01M8Y3K2E03MJB0B8WXY25D759',
      entrypoint: 'live2d.psd',
      scope: { kind: 'live2dDocument', id: 'l2ddoc_01M8Y3K2E03MJB0B8WXY25D759' },
      title: '调整眼睛高光',
      titleSource: 'auto',
      hasDraft: false,
      activeRunId: null,
      lastRunStatus: 'completed',
      createdAt: '2026-12-03T09:00:00.000Z',
      updatedAt: '2026-12-03T09:01:00.000Z',
      archivedAt: null
    },
    properties: {
      id: '会话 ID',
      entrypoint: '产品区域',
      scope: '绑定资源',
      title: '历史标题',
      titleSource: '标题来源',
      hasDraft: '是否有草稿',
      activeRunId: '活动运行',
      lastRunStatus: '最近根运行状态',
      createdAt: '创建时间',
      updatedAt: '更新时间',
      archivedAt: '归档时间'
    }
  },
  AgentSessionSummaryListResponse: {
    title: '智能体会话历史',
    description: '按更新时间倒序返回的阶段会话摘要。',
    example: { items: [] },
    properties: { items: '会话摘要' }
  },
  AgentSessionStateResponse: {
    title: '智能体会话界面状态',
    description: 'Session 的草稿、模型选择与滚动位置；消息不在此对象中重复保存。',
    example: {
      draft: '只调整眼睛',
      model: { connectionId: 'conn_01M8Y3K2E03MJB0B8WXY25D759', modelId: 'model_1' },
      scrollTop: 0
    },
    properties: {
      draft: '尚未发送的输入',
      model: '当前模型选择',
      scrollTop: '聊天流滚动位置'
    }
  },
  AgentSessionMessageResponse: {
    title: '智能体会话消息',
    description: '由 durable 事件投影的 system、user、assistant 或 tool 消息。',
    example: {
      id: 'aevt_01M8Y3K2E0JRZVGG3VK1XN77RF',
      role: 'user',
      source: 'input',
      text: '提高眼睛高光',
      at: '2026-12-03T09:00:00.000Z',
      runId: 'arun_01M8Y3K2E0JRZVGG3VK1XN77RF'
    },
    properties: {
      'anyOf.0.id': '消息标识',
      'anyOf.0.role': '角色：system',
      'anyOf.0.text': '系统提示词正文',
      'anyOf.0.at': '消息时间',
      'anyOf.0.runId': '来源运行 ID',
      'anyOf.0.kind': '系统消息种类，subagent-settled 表示子任务结算说明',
      'anyOf.1.id': '消息标识',
      'anyOf.1.role': '角色：user',
      'anyOf.1.text': '用户消息正文',
      'anyOf.1.at': '消息时间',
      'anyOf.1.runId': '来源运行 ID',
      'anyOf.2.id': '消息标识',
      'anyOf.2.role': '角色：assistant',
      'anyOf.2.text': '助手消息正文',
      'anyOf.2.at': '消息时间',
      'anyOf.2.runId': '来源运行 ID',
      'anyOf.2.toolCalls': 'assistant 发起的工具调用',
      'anyOf.2.toolCalls.items.id': '工具调用 ID',
      'anyOf.2.toolCalls.items.name': '工具名称',
      'anyOf.2.toolCalls.items.argumentsJson': '工具参数 JSON',
      'anyOf.2.senderSessionId': '子级转述消息的发送方会话 ID',
      'anyOf.3.id': '消息标识',
      'anyOf.3.role': '角色：tool',
      'anyOf.3.text': '工具结果正文',
      'anyOf.3.at': '消息时间',
      'anyOf.3.runId': '来源运行 ID',
      'anyOf.3.toolCallId': '对应的工具调用 ID'
    }
  },
  AgentRunStartResult: {
    title: '智能体运行启动结果',
    description: '创建智能体运行后返回的运行 ID',
    example: {
      runId: 'arun_01M8Y3K2E0JRZVGG3VK1XN77RF'
    },
    properties: {
      runId: '运行 ID'
    }
  },
  AgentRuntimeCapabilitiesResponse: {
    title: '智能体运行时能力',
    description: '本地智能体运行时的沙箱可用性',
    example: {
      sandbox: {
        available: true,
        backend: 'sandbox-exec',
        profileVersion: '1',
        runtimeVersion: 'node22.23.2',
        reason: null
      }
    },
    properties: {
      sandbox: '脚本沙箱状态',
      'sandbox.available': '沙箱是否可用',
      'sandbox.backend': '沙箱后端',
      'sandbox.profileVersion': '沙箱策略版本',
      'sandbox.runtimeVersion': '沙箱运行时版本',
      'sandbox.reason': '不可用原因'
    }
  },
  AgentApprovalStatus: {
    title: '审批状态',
    description: '工具调用审批的状态',
    example: 'pending'
  },
  AgentApprovalResponse: {
    title: '工具调用审批',
    description: '智能体请求执行敏感工具时产生的审批记录',
    example: approvalExample,
    properties: {
      id: '审批 ID',
      runId: '发起审批的运行 ID',
      toolId: '请求执行的工具 ID',
      status: '审批状态',
      surface: '审批展示入口（省略表示内联）',
      reviewKind: '详细审批提示类别',
      createdAt: '创建时间',
      resolvedAt: '处理时间'
    }
  },
  AgentPendingApprovalResponse: {
    title: '待处理审批',
    description: '运行当前等待处理的审批；没有待处理审批时为 null',
    example: approvalExample
  },
  SkillApprovalResponse: {
    title: 'Skill 批准信息',
    description: '本地 Skill 的生效版本与批准状态',
    example: {
      id: 'skil_01M8Y3K2E0PQXMQ8R0MJDWERCY',
      version: '1.0.0',
      hash: '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
      title: 'Live2D 图层处理',
      status: 'active',
      allowedTools: ['live2d.read', 'live2d.write'],
      createdAt: '2026-12-03T09:45:00.000Z'
    },
    properties: {
      id: 'Skill ID',
      version: '版本号',
      hash: '内容哈希',
      title: 'Skill 名称',
      status: '批准状态',
      allowedTools: '允许调用的工具 ID',
      createdAt: '批准时间'
    }
  }
}
