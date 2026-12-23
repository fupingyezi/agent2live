import type { SchemaMeta } from './types'

const requestExample = {
  schemaVersion: 'generation-request/1',
  generationId: 'gen_01M8Y3K2E0ET45Z7SZNAH53ZDZ',
  artProjectId: 'artp_01M8Y3K2DZZ6P18C5MEX4ANNW3',
  promptVersionId: 'pv_01M8Y3K2DZX53M72MPWVYD80P7',
  baseArtVersionId: null,
  providerConnectionId: 'conn_01M8Y3K2E0X2VTBYC65HKDH11Y',
  promptContentHash: '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
  compiled: {
    prompt: '银发齐肩短发的少女，穿深蓝便利店制服，雨夜便利店，冷色调',
    negativePrompt: '多余的手指',
    truncated: false,
    droppedBlockIds: [],
    warnings: [],
    promptLength: 33
  },
  referenceAssetIds: [],
  references: {
    mode: 'none',
    requested: [],
    sentAssetIds: [],
    droppedAssetIds: [],
    fingerprint: '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
    warnings: []
  },
  count: 4,
  size: '2K',
  seed: 123456,
  requestHash: '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
  model: {
    providerConnectionId: 'conn_01M8Y3K2E0X2VTBYC65HKDH11Y',
    modelId: 'seedream-4.0',
    adapter: 'seedream',
    capabilities: {
      schemaVersion: 'provider-capabilities/1',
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
  }
}

const archivedRequestExample = {
  schemaVersion: 'generation-request/1',
  generationJobId: 'gen_01M8Y3K2E0ET45Z7SZNAH53ZDZ',
  artProjectId: 'artp_01M8Y3K2DZZ6P18C5MEX4ANNW3',
  promptVersionId: 'pv_01M8Y3K2DZX53M72MPWVYD80P7',
  baseArtVersionId: null,
  providerConnectionId: 'conn_01M8Y3K2E0X2VTBYC65HKDH11Y',
  promptContentHash: '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
  compiled: {
    prompt: '银发齐肩短发的少女，穿深蓝便利店制服，雨夜便利店，冷色调',
    negativePrompt: '多余的手指',
    truncated: false,
    droppedBlockIds: [],
    warnings: [],
    promptLength: 33
  },
  referenceAssetIds: [],
  references: {
    mode: 'none',
    requested: [],
    sentAssetIds: [],
    droppedAssetIds: [],
    fingerprint: '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
    warnings: []
  },
  count: 4,
  size: '2K',
  seed: 123456,
  requestHash: '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08'
}

const artVersionExample = {
  id: 'av_01M8Y3K2E0AG2RTXGZ374G63Z1',
  artProjectId: 'artp_01M8Y3K2DZZ6P18C5MEX4ANNW3',
  versionNumber: 1,
  artworkAssetId: 'ast_01M8Y3K2DZZSMHNDYMXWJMNT1S',
  promptVersionId: 'pv_01M8Y3K2DZX53M72MPWVYD80P7',
  generationId: 'gen_01M8Y3K2E0ET45Z7SZNAH53ZDZ',
  parentVersionId: null,
  originVersionId: null,
  sourceKind: 'generated',
  source: { candidateId: 'cand_01M8Y3K2E0RX3M9PC2ZZJH0YBD' },
  validation: { ok: true, warnings: [] },
  canvasTransform: { scale: 1, offsetX: 0, offsetY: 0 },
  contentHash: '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
  createdAt: '2026-12-03T08:50:00.000Z'
}

const candidateExample = {
  id: 'cand_01M8Y3K2E0RX3M9PC2ZZJH0YBD',
  generationId: 'gen_01M8Y3K2E0ET45Z7SZNAH53ZDZ',
  assetId: 'ast_01M8Y3K2DZZSMHNDYMXWJMNT1S',
  asset: {
    id: 'ast_01M8Y3K2DZZSMHNDYMXWJMNT1S',
    sha256: '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
    mediaType: 'image/png',
    byteSize: 2457600,
    width: 2048,
    height: 2048,
    createdAt: '2026-12-03T08:45:00.000Z'
  },
  status: 'accepted',
  validation: { ok: true, warnings: [] },
  acceptedArtVersionId: 'av_01M8Y3K2E0AG2RTXGZ374G63Z1',
  createdAt: '2026-12-03T08:45:00.000Z'
}

const generationExample = {
  id: 'gen_01M8Y3K2E0ET45Z7SZNAH53ZDZ',
  artProjectId: 'artp_01M8Y3K2DZZ6P18C5MEX4ANNW3',
  promptVersionId: 'pv_01M8Y3K2DZX53M72MPWVYD80P7',
  baseArtVersionId: null,
  providerConnectionId: 'conn_01M8Y3K2E0X2VTBYC65HKDH11Y',
  modelId: 'seedream-4.0',
  agentRunId: 'arun_01M8Y3K2E0JRZVGG3VK1XN77RF',
  status: 'succeeded',
  attempts: 1,
  errorCode: null,
  errorMessage: null,
  progress: 1,
  count: 4,
  size: '2K',
  seed: 123456,
  droppedBlockIds: [],
  compiledWarnings: [],
  request: requestExample,
  requestHash: '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
  candidates: [candidateExample],
  createdAt: '2026-12-03T08:40:00.000Z',
  updatedAt: '2026-12-03T08:50:00.000Z'
}

/** 生图任务、候选与立绘版本模型的中文元数据。 */
export const generationSchemaMeta: Record<string, SchemaMeta> = {
  GenerationDto: {
    title: '生图任务',
    description: '一次图像生成请求及其候选结果',
    example: generationExample,
    properties: {
      id: '生图任务 ID',
      artProjectId: '艺术项目 ID',
      promptVersionId: '使用的提示词版本 ID',
      baseArtVersionId: '作为修改起点的立绘版本 ID',
      providerConnectionId: '使用的供应商连接 ID',
      modelId: '使用的模型 ID',
      agentRunId: '发起任务的智能体运行 ID',
      status: '任务状态',
      attempts: '已尝试次数',
      errorCode: '失败时的错误码',
      errorMessage: '失败时的错误说明',
      progress: '执行进度（0-1）',
      count: '期望生成张数',
      size: '图像尺寸档位',
      seed: '随机种子',
      droppedBlockIds: '因超出预算被丢弃的提示词块 ID',
      compiledWarnings: '编译提示词时的提示',
      request: '实际发送给模型的请求快照',
      requestHash: '请求哈希',
      candidates: '候选结果',
      createdAt: '创建时间',
      updatedAt: '更新时间'
    }
  },
  GenerationCandidateDto: {
    title: '生图候选',
    description: '一次生图任务产生的单个候选图片',
    example: candidateExample,
    properties: {
      id: '候选 ID',
      generationId: '所属生图任务 ID',
      assetId: '候选图片资产 ID',
      asset: '候选图片资产详情',
      status: '候选状态',
      validation: '候选校验结果',
      acceptedArtVersionId: '采纳后生成的立绘版本 ID',
      createdAt: '创建时间'
    }
  },
  GenerationListResponse: {
    title: '生图任务列表响应',
    description: '艺术项目的生图任务记录',
    example: {
      items: [generationExample]
    },
    properties: {
      items: '生图任务条目'
    }
  },
  GenerationRequest: {
    title: '生图请求快照',
    description: '生图任务发送给模型的请求参数，包含模型选择与生成参数',
    example: requestExample,
    properties: {
      schemaVersion: '请求模型版本',
      generationId: '对应的生图任务 ID',
      artProjectId: '艺术项目 ID',
      promptVersionId: '提示词版本 ID',
      baseArtVersionId: '作为修改起点的立绘版本 ID',
      providerConnectionId: '供应商连接 ID',
      promptContentHash: '提示词内容哈希',
      compiled: '编译后的提示词快照',
      'compiled.prompt': '编译后的正向提示词',
      'compiled.negativePrompt': '编译后的负向提示词',
      'compiled.truncated': '是否因超出预算被截断',
      'compiled.droppedBlockIds': '被丢弃的提示词块 ID',
      'compiled.warnings': '编译提示',
      'compiled.promptLength': '正向提示词字符数',
      referenceAssetIds: '实际发送的参考图资产 ID',
      references: '参考图计划',
      'references.mode': '参考图计划模式',
      'references.requested': '请求引用的全部参考图',
      'references.requested.items.assetId': '参考图资产 ID',
      'references.requested.items.source': '参考来源',
      'references.requested.items.role': '参考用途',
      'references.requested.items.note': '参考备注',
      'references.requested.items.weight': '参考权重',
      'references.requested.items.locked': '是否锁定',
      'references.requested.items.sortOrder': '排序序号',
      'references.sentAssetIds': '实际发送的参考图资产 ID',
      'references.droppedAssetIds': '被丢弃的参考图资产 ID',
      'references.fingerprint': '参考图计划指纹',
      'references.warnings': '参考图警告',
      count: '生成张数',
      size: '图像尺寸档位',
      seed: '随机种子',
      requestHash: '请求哈希',
      model: '模型选择',
      'model.providerConnectionId': '供应商连接 ID',
      'model.modelId': '模型 ID',
      'model.adapter': '供应商适配器',
      'model.capabilities': '模型能力声明',
      'model.capabilities.schemaVersion': '能力声明版本',
      'model.capabilities.chat': '对话能力；非对话模型为 null 或缺失',
      'model.capabilities.chat.maxImages': '单次请求最多接收的图片数',
      'model.capabilities.chat.maxPromptChars': '提示词最大字符数',
      'model.capabilities.chat.supportsVision': '是否支持视觉输入',
      'model.capabilities.image': '图像生成能力；非生图模型为 null 或缺失',
      'model.capabilities.image.maxReferenceImages': '最多参考图数量',
      'model.capabilities.image.maxPromptChars': '提示词最大字符数',
      'model.capabilities.image.supportsNegativePrompt': '是否支持负向提示词',
      'model.capabilities.image.supportsWeightSyntax': '是否支持权重语法',
      'model.capabilities.image.supportsSeed': '是否支持随机种子',
      'model.capabilities.image.maxCount': '单次最多生成张数',
      'model.capabilities.image.sizes': '支持的尺寸档位'
    }
  },
  GenerationRequestArchive: {
    title: '归档的生图请求快照',
    description: '升级前缺少模型依据的生图请求，保留原始字节只读归档，仅用于历史展示',
    example: archivedRequestExample,
    properties: {
      schemaVersion: '请求模型版本',
      generationJobId: '对应的生图任务 ID（旧字段名）',
      artProjectId: '艺术项目 ID',
      promptVersionId: '提示词版本 ID',
      baseArtVersionId: '作为修改起点的立绘版本 ID',
      providerConnectionId: '供应商连接 ID',
      promptContentHash: '提示词内容哈希',
      compiled: '编译后的提示词快照',
      'compiled.prompt': '编译后的正向提示词',
      'compiled.negativePrompt': '编译后的负向提示词',
      'compiled.truncated': '是否因超出预算被截断',
      'compiled.droppedBlockIds': '被丢弃的提示词块 ID',
      'compiled.warnings': '编译提示',
      'compiled.promptLength': '正向提示词字符数',
      referenceAssetIds: '实际发送的参考图资产 ID',
      references: '参考图计划',
      'references.mode': '参考图计划模式',
      'references.requested': '请求引用的全部参考图',
      'references.requested.items.assetId': '参考图资产 ID',
      'references.requested.items.source': '参考来源',
      'references.requested.items.role': '参考用途',
      'references.requested.items.note': '参考备注',
      'references.requested.items.weight': '参考权重',
      'references.requested.items.locked': '是否锁定',
      'references.requested.items.sortOrder': '排序序号',
      'references.sentAssetIds': '实际发送的参考图资产 ID',
      'references.droppedAssetIds': '被丢弃的参考图资产 ID',
      'references.fingerprint': '参考图计划指纹',
      'references.warnings': '参考图警告',
      count: '生成张数',
      size: '图像尺寸档位',
      seed: '随机种子',
      requestHash: '请求哈希',
      model: '模型选择；归档记录可能缺失',
      'model.providerConnectionId': '供应商连接 ID',
      'model.modelId': '模型 ID',
      'model.adapter': '供应商适配器',
      'model.capabilities': '模型能力声明',
      'model.capabilities.schemaVersion': '能力声明版本',
      'model.capabilities.chat': '对话能力；非对话模型为 null 或缺失',
      'model.capabilities.chat.maxImages': '单次请求最多接收的图片数',
      'model.capabilities.chat.maxPromptChars': '提示词最大字符数',
      'model.capabilities.chat.supportsVision': '是否支持视觉输入',
      'model.capabilities.image': '图像生成能力；非生图模型为 null 或缺失',
      'model.capabilities.image.maxReferenceImages': '最多参考图数量',
      'model.capabilities.image.maxPromptChars': '提示词最大字符数',
      'model.capabilities.image.supportsNegativePrompt': '是否支持负向提示词',
      'model.capabilities.image.supportsWeightSyntax': '是否支持权重语法',
      'model.capabilities.image.supportsSeed': '是否支持随机种子',
      'model.capabilities.image.maxCount': '单次最多生成张数',
      'model.capabilities.image.sizes': '支持的尺寸档位'
    }
  },
  ReferencePlan: {
    title: '参考图计划',
    description: '按模型图片输入预算规划参考图的发送与丢弃',
    example: {
      mode: 'full',
      requested: [
        {
          assetId: 'ast_01M8Y3K2DZZSMHNDYMXWJMNT1S',
          source: 'prompt_version',
          role: 'identity_reference',
          note: '角色面部参考',
          weight: 1,
          locked: false,
          sortOrder: 0
        }
      ],
      sentAssetIds: ['ast_01M8Y3K2DZZSMHNDYMXWJMNT1S'],
      droppedAssetIds: [],
      fingerprint: '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
      warnings: []
    },
    properties: {
      mode: '参考图计划模式',
      requested: '请求引用的全部参考图',
      'requested.items.assetId': '参考图资产 ID',
      'requested.items.source': '参考来源',
      'requested.items.role': '参考用途',
      'requested.items.note': '参考备注',
      'requested.items.weight': '参考权重',
      'requested.items.locked': '是否锁定',
      'requested.items.sortOrder': '排序序号',
      sentAssetIds: '实际发送的参考图资产 ID',
      droppedAssetIds: '被丢弃的参考图资产 ID',
      fingerprint: '参考图计划指纹',
      warnings: '参考图警告'
    }
  },
  ArtVersionDto: {
    title: '立绘版本',
    description: '不可变的立绘版本，记录图片来源与画布变换',
    example: artVersionExample,
    properties: {
      id: '立绘版本 ID',
      artProjectId: '艺术项目 ID',
      versionNumber: '版本号，从 1 开始递增',
      artworkAssetId: '立绘图片资产 ID',
      promptVersionId: '使用的提示词版本 ID',
      generationId: '来源生图任务 ID',
      parentVersionId: '父版本 ID',
      originVersionId: 'Fork 或复制前的原始版本 ID',
      sourceKind: '版本来源类型',
      source: '来源详情',
      validation: '生成后的校验结果',
      canvasTransform: '画布变换参数',
      contentHash: '内容哈希',
      createdAt: '创建时间'
    }
  },
  ArtVersionListDto: {
    title: '立绘版本列表响应',
    description: '艺术项目全部立绘版本与当前生效版本',
    example: {
      items: [artVersionExample],
      activeVersionId: 'av_01M8Y3K2E0AG2RTXGZ374G63Z1'
    },
    properties: {
      items: '立绘版本条目',
      activeVersionId: '当前生效的立绘版本 ID'
    }
  },
  ArtVersionMutationDto: {
    title: '立绘版本变更结果',
    description: '立绘版本状态变化后返回的版本与项目',
    example: {
      artVersion: artVersionExample,
      artProject: {
        id: 'artp_01M8Y3K2DZZ6P18C5MEX4ANNW3',
        characterId: 'chr_01M8Y3K2DY46SJER4Z3GCA7NNC',
        title: '雨夜便利店',
        description: '雨夜场景立绘',
        stage: 'art_version_active',
        activeVersionId: 'av_01M8Y3K2E0AG2RTXGZ374G63Z1',
        activePromptVersionId: 'pv_01M8Y3K2DZX53M72MPWVYD80P7',
        forkedFrom: null,
        createdAt: '2026-12-01T10:00:00.000Z',
        updatedAt: '2026-12-03T08:50:00.000Z',
        rowVersion: 6,
        deletedAt: null
      }
    },
    properties: {
      artVersion: '立绘版本',
      artProject: '更新后的艺术项目'
    }
  }
}
