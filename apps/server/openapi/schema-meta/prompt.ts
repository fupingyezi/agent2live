import type { SchemaMeta } from './types'

const promptSpecExample = {
  schemaVersion: 'prompt-spec/2',
  fullPrompt: '',
  lockAll: false,
  sourceRequirements: [{ id: 'req_identity', text: '银发少女在便利店值夜班', strength: 'must' }],
  materialRefs: [],
  blocks: [
    {
      id: 'subject.identity',
      category: 'subject',
      label: '主体',
      text: '银发齐肩短发的少女，穿深蓝便利店制服',
      weight: 1,
      locked: false,
      strength: 'must',
      confidence: 0.9,
      evidence: [],
      source: 'user',
      priority: 0,
      requirementRefs: ['req_identity'],
      materialRefs: []
    }
  ],
  negativeBlocks: [
    {
      id: 'negative.extra_fingers',
      category: 'negative',
      label: '手部',
      text: '多余的手指',
      weight: 1,
      locked: true,
      strength: 'avoid',
      confidence: 1,
      evidence: [],
      source: 'user',
      priority: 0,
      requirementRefs: [],
      materialRefs: []
    }
  ],
  constraints: {
    canvas: { width: 1024, height: 1536 },
    background: 'scene',
    aspect: 'portrait'
  },
  contentHash: '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08'
}

/** 提示词草稿、版本、反推与建议模型的中文元数据。 */
export const promptSchemaMeta: Record<string, SchemaMeta> = {
  PromptDraftDto: {
    title: '提示词草稿',
    description: '单行可变的提示词草稿，提交后转为不可变版本',
    example: {
      id: 'pd_01M8Y3K2DZ8YPCZ0DNAWMXBQXN',
      artProjectId: 'artp_01M8Y3K2DZZ6P18C5MEX4ANNW3',
      revision: 3,
      status: 'active',
      state: promptSpecExample,
      contentHash: '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
      inputSubmissionId: 'pin_01M8Y3K2DZV9R6M56T7DSWS9VE',
      baseVersionId: 'pv_01M8Y3K2DZX53M72MPWVYD80P7',
      rowVersion: 7,
      updatedAt: '2026-12-03T08:15:30.000Z'
    },
    properties: {
      id: '草稿 ID',
      artProjectId: '所属艺术项目 ID',
      revision: '草稿修订号，每次保存递增',
      status: '草稿状态',
      state: '提示词规格内容',
      contentHash: '内容哈希',
      inputSubmissionId: '产生草稿的输入提交 ID',
      baseVersionId: '草稿基于的提示词版本 ID',
      rowVersion: '行版本号，用于乐观并发控制',
      updatedAt: '更新时间'
    }
  },
  PromptVersionSummary: {
    title: '提示词版本摘要',
    description: '提示词版本的列表摘要',
    example: {
      id: 'pv_01M8Y3K2DZX53M72MPWVYD80P7',
      versionNumber: 1,
      parentVersionId: null,
      contentHash: '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
      createdAt: '2026-12-01T10:30:00.000Z'
    },
    properties: {
      id: '版本 ID',
      versionNumber: '版本号，从 1 开始递增',
      parentVersionId: '父版本 ID；首个版本为 null',
      contentHash: '内容哈希',
      createdAt: '创建时间'
    }
  },
  PromptVersionDto: {
    title: '提示词版本',
    description: '不可变的提示词版本，修正通过创建新版本完成',
    example: {
      id: 'pv_01M8Y3K2DZX53M72MPWVYD80P7',
      versionNumber: 1,
      parentVersionId: null,
      contentHash: '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
      createdAt: '2026-12-01T10:30:00.000Z',
      artProjectId: 'artp_01M8Y3K2DZZ6P18C5MEX4ANNW3',
      inputSubmissionId: 'pin_01M8Y3K2DZV9R6M56T7DSWS9VE',
      characterBriefVersionId: 'cbv_01M8Y3K2DZ7S3G3EDTM9B594F2',
      state: promptSpecExample,
      references: []
    },
    properties: {
      id: '版本 ID',
      versionNumber: '版本号，从 1 开始递增',
      parentVersionId: '父版本 ID；首个版本为 null',
      contentHash: '内容哈希',
      createdAt: '创建时间',
      artProjectId: '所属艺术项目 ID',
      inputSubmissionId: '产生该版本的输入提交 ID',
      characterBriefVersionId: '生成时使用的角色设定版本 ID',
      state: '提示词规格内容',
      references: '版本携带的素材引用'
    }
  },
  PromptVersionListResponse: {
    title: '提示词版本列表响应',
    description: '艺术项目全部提示词版本摘要',
    example: {
      items: [
        {
          id: 'pv_01M8Y3K2DZX53M72MPWVYD80P7',
          versionNumber: 1,
          parentVersionId: null,
          contentHash: '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
          createdAt: '2026-12-01T10:30:00.000Z'
        }
      ]
    },
    properties: {
      items: '版本摘要条目'
    }
  },
  PromptWorkspaceDto: {
    title: '提示词工作区',
    description: '一个艺术项目的提示词编辑状态汇总',
    example: {
      artProjectId: 'artp_01M8Y3K2DZZ6P18C5MEX4ANNW3',
      activeDraft: null,
      activePromptVersion: {
        id: 'pv_01M8Y3K2DZX53M72MPWVYD80P7',
        versionNumber: 1,
        parentVersionId: null,
        contentHash: '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
        createdAt: '2026-12-01T10:30:00.000Z',
        artProjectId: 'artp_01M8Y3K2DZZ6P18C5MEX4ANNW3',
        inputSubmissionId: 'pin_01M8Y3K2DZV9R6M56T7DSWS9VE',
        characterBriefVersionId: 'cbv_01M8Y3K2DZ7S3G3EDTM9B594F2',
        state: promptSpecExample,
        references: []
      },
      latestSubmission: null,
      versions: [
        {
          id: 'pv_01M8Y3K2DZX53M72MPWVYD80P7',
          versionNumber: 1,
          parentVersionId: null,
          contentHash: '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
          createdAt: '2026-12-01T10:30:00.000Z'
        }
      ]
    },
    properties: {
      artProjectId: '艺术项目 ID',
      activeDraft: '当前活动草稿；提交后为 null',
      activePromptVersion: '当前生效的提示词版本',
      latestSubmission: '最近一次输入提交',
      versions: '版本摘要列表'
    }
  },
  PromptInputSubmissionDto: {
    title: '提示词输入提交',
    description: '用户提交的需求、素材与全局说明，用于生成或修订提示词',
    example: {
      id: 'pin_01M8Y3K2DZV9R6M56T7DSWS9VE',
      artProjectId: 'artp_01M8Y3K2DZZ6P18C5MEX4ANNW3',
      draftId: 'pd_01M8Y3K2DZ8YPCZ0DNAWMXBQXN',
      revision: 3,
      characterBriefVersionId: 'cbv_01M8Y3K2DZ7S3G3EDTM9B594F2',
      globalNotes: '保持雨夜氛围，整体偏冷色',
      requirements: [{ id: 'req_identity', text: '银发少女在便利店值夜班', strength: 'must' }],
      materials: []
    },
    properties: {
      id: '提交 ID',
      artProjectId: '艺术项目 ID',
      draftId: '应用到的草稿 ID',
      revision: '应用到的草稿修订号',
      characterBriefVersionId: '参考的角色设定版本 ID',
      globalNotes: '全局补充说明',
      requirements: '拆分的需求条目',
      materials: '上传的参考素材'
    }
  },
  PromptInputMaterialDto: {
    title: '提示词输入素材',
    description: '输入提交中引用的素材及其用途',
    example: {
      id: 'mat_01M8Y3K2E0',
      assetId: 'ast_01M8Y3K2DZZSMHNDYMXWJMNT1S',
      role: 'style_reference',
      note: '参考这张图的冷色调',
      weight: 0.8,
      locked: false,
      sortOrder: 0
    },
    properties: {
      id: '素材条目 ID',
      assetId: '素材资产 ID',
      role: '素材用途',
      note: '素材备注',
      weight: '影响权重',
      locked: '是否锁定，锁定后 AI 不得改动',
      sortOrder: '排序序号'
    }
  },
  PromptInputResult: {
    title: '提示词输入结果',
    description: '输入提交应用后的提交记录、草稿与提示',
    example: {
      submission: {
        id: 'pin_01M8Y3K2DZV9R6M56T7DSWS9VE',
        artProjectId: 'artp_01M8Y3K2DZZ6P18C5MEX4ANNW3',
        draftId: 'pd_01M8Y3K2DZ8YPCZ0DNAWMXBQXN',
        revision: 3,
        characterBriefVersionId: 'cbv_01M8Y3K2DZ7S3G3EDTM9B594F2',
        globalNotes: '保持雨夜氛围，整体偏冷色',
        requirements: [{ id: 'req_identity', text: '银发少女在便利店值夜班', strength: 'must' }],
        materials: []
      },
      draft: {
        id: 'pd_01M8Y3K2DZ8YPCZ0DNAWMXBQXN',
        artProjectId: 'artp_01M8Y3K2DZZ6P18C5MEX4ANNW3',
        revision: 3,
        status: 'active',
        state: promptSpecExample,
        contentHash: '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
        inputSubmissionId: 'pin_01M8Y3K2DZV9R6M56T7DSWS9VE',
        baseVersionId: 'pv_01M8Y3K2DZX53M72MPWVYD80P7',
        rowVersion: 7,
        updatedAt: '2026-12-03T08:15:30.000Z'
      },
      warnings: []
    },
    properties: {
      submission: '已应用的输入提交',
      draft: '应用后的草稿',
      warnings: '应用过程中的提示'
    }
  },
  PromptCommitResult: {
    title: '提示词提交结果',
    description: '草稿提交为正式版本后的版本与项目状态',
    example: {
      version: {
        id: 'pv_01M8Y3K2DZX53M72MPWVYD80P7',
        versionNumber: 1,
        parentVersionId: null,
        contentHash: '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
        createdAt: '2026-12-01T10:30:00.000Z',
        artProjectId: 'artp_01M8Y3K2DZZ6P18C5MEX4ANNW3',
        inputSubmissionId: 'pin_01M8Y3K2DZV9R6M56T7DSWS9VE',
        characterBriefVersionId: 'cbv_01M8Y3K2DZ7S3G3EDTM9B594F2',
        state: promptSpecExample,
        references: []
      },
      artProject: {
        id: 'artp_01M8Y3K2DZZ6P18C5MEX4ANNW3',
        characterId: 'chr_01M8Y3K2DY46SJER4Z3GCA7NNC',
        title: '雨夜便利店',
        description: '雨夜场景立绘',
        stage: 'prompt_ready',
        activeVersionId: null,
        activePromptVersionId: 'pv_01M8Y3K2DZX53M72MPWVYD80P7',
        forkedFrom: null,
        createdAt: '2026-12-01T10:00:00.000Z',
        updatedAt: '2026-12-01T10:30:00.000Z',
        rowVersion: 4,
        deletedAt: null
      }
    },
    properties: {
      version: '新建的提示词版本',
      artProject: '更新后的艺术项目'
    }
  },
  PromptSyncConflict: {
    title: '提示词同步冲突',
    description: '提示词同步时与锁定块冲突的条目',
    example: {
      blockId: 'subject.identity',
      message: '该块已锁定，AI 修改被忽略'
    },
    properties: {
      blockId: '冲突的提示词块 ID',
      message: '冲突说明'
    }
  },
  PromptSyncResultDto: {
    title: '提示词同步结果',
    description: '将版本或反推内容同步回草稿的结果',
    example: {
      state: promptSpecExample,
      conflicts: [],
      warnings: []
    },
    properties: {
      state: '同步后的提示词规格',
      conflicts: '与锁定块冲突的条目',
      warnings: '同步过程中的提示'
    }
  },
  PromptReverseResultDto: {
    title: '提示词反推结果',
    description: '从图片反推得到的提示词结果，需用户显式应用',
    example: {
      id: 'prv_01M8Y3K2E07G64A7C30FNZQ5M0',
      agentRunId: 'arun_01M8Y3K2E0JRZVGG3VK1XN77RF',
      artProjectId: 'artp_01M8Y3K2DZZ6P18C5MEX4ANNW3',
      inputSubmissionId: 'pin_01M8Y3K2DZV9R6M56T7DSWS9VE',
      baseDraftId: 'pd_01M8Y3K2DZ8YPCZ0DNAWMXBQXN',
      baseDraftRevision: 3,
      baseDraftRowVersion: 7,
      baseContentHash: '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
      state: promptSpecExample,
      contentHash: '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
      status: 'ready',
      createdAt: '2026-12-03T08:25:00.000Z'
    },
    properties: {
      id: '反推结果 ID',
      agentRunId: '产生结果的智能体运行 ID',
      artProjectId: '艺术项目 ID',
      inputSubmissionId: '输入提交 ID',
      baseDraftId: '基准草稿 ID',
      baseDraftRevision: '基准草稿修订号',
      baseDraftRowVersion: '基准草稿行版本号',
      baseContentHash: '基准内容哈希',
      state: '反推得到的提示词规格',
      contentHash: '结果内容哈希',
      status: '结果状态',
      createdAt: '创建时间'
    }
  },
  PromptReverseResultListResponse: {
    title: '提示词反推结果列表响应',
    description: '按智能体运行或提示词版本查询到的反推结果',
    example: {
      items: [
        {
          id: 'prv_01M8Y3K2E07G64A7C30FNZQ5M0',
          agentRunId: 'arun_01M8Y3K2E0JRZVGG3VK1XN77RF',
          artProjectId: 'artp_01M8Y3K2DZZ6P18C5MEX4ANNW3',
          inputSubmissionId: 'pin_01M8Y3K2DZV9R6M56T7DSWS9VE',
          baseDraftId: 'pd_01M8Y3K2DZ8YPCZ0DNAWMXBQXN',
          baseDraftRevision: 3,
          baseDraftRowVersion: 7,
          baseContentHash: '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
          state: null,
          contentHash: '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
          status: 'discarded',
          createdAt: '2026-12-03T08:25:00.000Z'
        }
      ]
    },
    properties: {
      items: '反推结果条目'
    }
  },
  PromptReverseApplyResult: {
    title: '提示词反推应用结果',
    description: '反推结果应用后的结果与草稿状态',
    example: {
      result: {
        id: 'prv_01M8Y3K2E07G64A7C30FNZQ5M0',
        agentRunId: 'arun_01M8Y3K2E0JRZVGG3VK1XN77RF',
        artProjectId: 'artp_01M8Y3K2DZZ6P18C5MEX4ANNW3',
        inputSubmissionId: 'pin_01M8Y3K2DZV9R6M56T7DSWS9VE',
        baseDraftId: 'pd_01M8Y3K2DZ8YPCZ0DNAWMXBQXN',
        baseDraftRevision: 3,
        baseDraftRowVersion: 7,
        baseContentHash: '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
        state: promptSpecExample,
        contentHash: '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
        status: 'applied',
        createdAt: '2026-12-03T08:25:00.000Z'
      },
      draft: {
        id: 'pd_01M8Y3K2DZ8YPCZ0DNAWMXBQXN',
        artProjectId: 'artp_01M8Y3K2DZZ6P18C5MEX4ANNW3',
        revision: 4,
        status: 'active',
        state: promptSpecExample,
        contentHash: '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
        inputSubmissionId: 'pin_01M8Y3K2DZV9R6M56T7DSWS9VE',
        baseVersionId: 'pv_01M8Y3K2DZX53M72MPWVYD80P7',
        rowVersion: 8,
        updatedAt: '2026-12-03T08:30:00.000Z'
      }
    },
    properties: {
      result: '已应用的反推结果',
      draft: '应用后的草稿'
    }
  },
  PromptSuggestionDto: {
    title: '提示词建议',
    description: 'AI 对草稿或版本提出的结构化修改建议，需用户显式接受',
    example: {
      id: 'psg_01M8Y3K2DZ74MGGQTBC4ZW8AF4',
      artProjectId: 'artp_01M8Y3K2DZZ6P18C5MEX4ANNW3',
      agentRunId: 'arun_01M8Y3K2E0JRZVGG3VK1XN77RF',
      baseKind: 'prompt_draft',
      baseVersionId: null,
      baseDraftId: 'pd_01M8Y3K2DZ8YPCZ0DNAWMXBQXN',
      baseDraftRevision: 3,
      baseDraftRowVersion: 7,
      baseContentHash: '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
      operations: [
        {
          op: 'replace',
          blockId: 'subject.identity',
          before: '银发齐肩短发的少女，穿深蓝便利店制服',
          after: '银发齐肩短发的少女，穿深蓝便利店制服，站在收银台后',
          reason: '补充场景位置'
        }
      ],
      warnings: [],
      intent: '让构图更明确',
      status: 'proposed',
      acceptedDraftId: null,
      acceptedDraftRevision: null,
      createdAt: '2026-12-03T08:35:00.000Z',
      resolvedAt: null
    },
    properties: {
      id: '建议 ID',
      artProjectId: '艺术项目 ID',
      agentRunId: '产生建议的智能体运行 ID',
      baseKind: '建议的基准类型',
      baseVersionId: '基准提示词版本 ID',
      baseDraftId: '基准草稿 ID',
      baseDraftRevision: '基准草稿修订号',
      baseDraftRowVersion: '基准草稿行版本号',
      baseContentHash: '基准内容哈希',
      operations: '结构化修改操作',
      warnings: '建议附带的提示',
      intent: '建议意图说明',
      status: '建议状态',
      acceptedDraftId: '接受后生成的草稿 ID',
      acceptedDraftRevision: '接受后生成的草稿修订号',
      createdAt: '创建时间',
      resolvedAt: '处理时间'
    }
  },
  PromptSuggestionAcceptResult: {
    title: '提示词建议接受结果',
    description: '建议接受后的建议与草稿状态',
    example: {
      suggestion: {
        id: 'psg_01M8Y3K2DZ74MGGQTBC4ZW8AF4',
        artProjectId: 'artp_01M8Y3K2DZZ6P18C5MEX4ANNW3',
        agentRunId: 'arun_01M8Y3K2E0JRZVGG3VK1XN77RF',
        baseKind: 'prompt_draft',
        baseVersionId: null,
        baseDraftId: 'pd_01M8Y3K2DZ8YPCZ0DNAWMXBQXN',
        baseDraftRevision: 3,
        baseDraftRowVersion: 7,
        baseContentHash: '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
        operations: [],
        warnings: [],
        intent: '让构图更明确',
        status: 'accepted',
        acceptedDraftId: 'pd_01M8Y3K2DZ8YPCZ0DNAWMXBQXN',
        acceptedDraftRevision: 4,
        createdAt: '2026-12-03T08:35:00.000Z',
        resolvedAt: '2026-12-03T08:40:00.000Z'
      },
      draft: {
        id: 'pd_01M8Y3K2DZ8YPCZ0DNAWMXBQXN',
        artProjectId: 'artp_01M8Y3K2DZZ6P18C5MEX4ANNW3',
        revision: 4,
        status: 'active',
        state: promptSpecExample,
        contentHash: '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
        inputSubmissionId: 'pin_01M8Y3K2DZV9R6M56T7DSWS9VE',
        baseVersionId: 'pv_01M8Y3K2DZX53M72MPWVYD80P7',
        rowVersion: 8,
        updatedAt: '2026-12-03T08:40:00.000Z'
      }
    },
    properties: {
      suggestion: '已接受的建议',
      draft: '接受后的草稿'
    }
  },
  PromptSpecV2: {
    title: '提示词规格',
    description: '结构化提示词规格：需求、素材引用、正负块与画布约束',
    example: promptSpecExample,
    properties: {
      schemaVersion: '提示词规格版本',
      fullPrompt: '自由文本整体提示词，结构化块之外的手写内容',
      lockAll: '是否锁定全部块，锁定后 AI 只能建议不能覆盖',
      sourceRequirements: '用户需求条目',
      'sourceRequirements.items.id': '需求条目 ID',
      'sourceRequirements.items.text': '需求描述',
      'sourceRequirements.items.strength': '需求强度',
      materialRefs: '素材引用',
      'materialRefs.items.assetId': '素材资产 ID',
      'materialRefs.items.role': '素材用途',
      'materialRefs.items.note': '素材备注',
      'materialRefs.items.weight': '影响权重',
      'materialRefs.items.locked': '是否锁定',
      blocks: '正向提示词块',
      'blocks.items.id': '块 ID',
      'blocks.items.category': '块类别',
      'blocks.items.label': '块显示名',
      'blocks.items.text': '块文本',
      'blocks.items.weight': '影响权重',
      'blocks.items.locked': '是否锁定',
      'blocks.items.strength': '块强度',
      'blocks.items.confidence': '置信度（0-1）',
      'blocks.items.evidence': '块对应的图片证据',
      'blocks.items.evidence.items.assetId': '证据资产 ID',
      'blocks.items.evidence.items.region': '证据区域',
      'blocks.items.evidence.items.region.x': '区域左上角 x 坐标',
      'blocks.items.evidence.items.region.y': '区域左上角 y 坐标',
      'blocks.items.evidence.items.region.width': '区域宽度',
      'blocks.items.evidence.items.region.height': '区域高度',
      'blocks.items.source': '块来源',
      'blocks.items.priority': '排序优先级',
      'blocks.items.requirementRefs': '关联的需求条目 ID',
      'blocks.items.materialRefs': '关联的素材资产 ID',
      negativeBlocks: '负向提示词块',
      'negativeBlocks.items.id': '块 ID',
      'negativeBlocks.items.category': '块类别',
      'negativeBlocks.items.label': '块显示名',
      'negativeBlocks.items.text': '块文本',
      'negativeBlocks.items.weight': '影响权重',
      'negativeBlocks.items.locked': '是否锁定',
      'negativeBlocks.items.strength': '块强度',
      'negativeBlocks.items.confidence': '置信度（0-1）',
      'negativeBlocks.items.evidence': '块对应的图片证据',
      'negativeBlocks.items.evidence.items.assetId': '证据资产 ID',
      'negativeBlocks.items.evidence.items.region': '证据区域',
      'negativeBlocks.items.evidence.items.region.x': '区域左上角 x 坐标',
      'negativeBlocks.items.evidence.items.region.y': '区域左上角 y 坐标',
      'negativeBlocks.items.evidence.items.region.width': '区域宽度',
      'negativeBlocks.items.evidence.items.region.height': '区域高度',
      'negativeBlocks.items.source': '块来源',
      'negativeBlocks.items.priority': '排序优先级',
      'negativeBlocks.items.requirementRefs': '关联的需求条目 ID',
      'negativeBlocks.items.materialRefs': '关联的素材资产 ID',
      constraints: '画布约束',
      'constraints.canvas': '画布尺寸',
      'constraints.canvas.width': '画布宽度（像素）',
      'constraints.canvas.height': '画布高度（像素）',
      'constraints.background': '背景类型',
      'constraints.aspect': '画面方向',
      promptVersionId: '所属提示词版本 ID',
      artProjectId: '所属艺术项目 ID',
      characterId: '所属角色 ID',
      parentVersionId: '父版本 ID',
      inputSubmissionId: '产生规格的输入提交 ID',
      characterBriefVersionId: '参考的角色设定版本 ID',
      contentHash: '内容哈希'
    }
  },
  PromptReference: {
    title: '提示词素材引用',
    description: '提示词绑定的素材及用途',
    example: {
      assetId: 'ast_01M8Y3K2DZZSMHNDYMXWJMNT1S',
      role: 'identity_reference',
      note: '角色面部参考',
      weight: 1,
      locked: false
    },
    properties: {
      assetId: '素材资产 ID',
      role: '素材用途',
      note: '素材备注',
      weight: '影响权重',
      locked: '是否锁定'
    }
  },
  PromptRequirement: {
    title: '提示词需求',
    description: '用户提出的一条提示词需求',
    example: {
      id: 'req_identity',
      text: '银发少女在便利店值夜班',
      strength: 'must'
    },
    properties: {
      id: '需求条目 ID',
      text: '需求描述',
      strength: '需求强度'
    }
  },
  PromptOperation: {
    title: '提示词修改操作',
    description: 'AI 建议使用的结构化修改操作，按 op 区分变体',
    example: {
      op: 'replace',
      blockId: 'subject.identity',
      before: '银发齐肩短发的少女',
      after: '银发齐肩短发的少女，站在收银台后',
      reason: '补充场景位置'
    },
    properties: {
      'anyOf.0.op': '操作类型',
      'anyOf.0.blockId': '目标块 ID',
      'anyOf.0.before': '修改前文本',
      'anyOf.0.after': '修改后文本',
      'anyOf.0.reason': '修改原因',
      'anyOf.1.op': '操作类型',
      'anyOf.1.blockId': '目标块 ID',
      'anyOf.1.before': '修改前权重',
      'anyOf.1.after': '修改后权重',
      'anyOf.1.reason': '修改原因',
      'anyOf.2.op': '操作类型',
      'anyOf.2.block': '要新增的提示词块',
      'anyOf.2.block.id': '块 ID',
      'anyOf.2.block.category': '块类别',
      'anyOf.2.block.label': '块显示名',
      'anyOf.2.block.text': '块文本',
      'anyOf.2.block.weight': '影响权重',
      'anyOf.2.block.locked': '是否锁定',
      'anyOf.2.block.strength': '块强度',
      'anyOf.2.block.confidence': '置信度（0-1）',
      'anyOf.2.block.evidence': '块对应的图片证据',
      'anyOf.2.block.evidence.items.assetId': '证据资产 ID',
      'anyOf.2.block.evidence.items.region': '证据区域',
      'anyOf.2.block.evidence.items.region.x': '区域左上角 x 坐标',
      'anyOf.2.block.evidence.items.region.y': '区域左上角 y 坐标',
      'anyOf.2.block.evidence.items.region.width': '区域宽度',
      'anyOf.2.block.evidence.items.region.height': '区域高度',
      'anyOf.2.block.source': '块来源',
      'anyOf.2.block.priority': '排序优先级',
      'anyOf.2.block.requirementRefs': '关联的需求条目 ID',
      'anyOf.2.block.materialRefs': '关联的素材资产 ID',
      'anyOf.3.op': '操作类型',
      'anyOf.3.blockId': '目标块 ID',
      'anyOf.3.before': '移除前的块文本',
      'anyOf.3.reason': '移除原因'
    }
  }
}
