import type { SchemaMeta } from './types'

/** 桌宠模型导入与运行时模型的中文元数据。 */
export const petSchemaMeta: Record<string, SchemaMeta> = {
  PetDto: {
    title: '桌宠',
    description: '桌宠实例、当前模型、窗口配置和启用状态',
    example: {
      id: 'pet_01M9Q76H8A7FJ6Q4C1Z3Y5X2V0',
      name: '紫苑',
      characterId: 'chr_01M9Q76H8B2D4E6F8G0H2J4K6M',
      avatarAssetId: 'ast_01M9Q76H8C3E5F7G9H1J3K5M7N',
      activeModelId: 'mdl_01M9Q76H8D4F6G8H0J2K4M6N8P',
      window: {
        x: 1084,
        y: 300,
        displayId: 1,
        scale: 1,
        clickThrough: false
      },
      enabled: false,
      lastStartedAt: null,
      rowVersion: 2,
      createdAt: '2026-12-13T15:30:00+08:00',
      updatedAt: '2026-12-13T15:30:00+08:00'
    },
    properties: {
      id: '桌宠 ID',
      name: '显示名称',
      characterId: '角色 ID',
      avatarAssetId: '头像资产 ID',
      activeModelId: '当前模型产物 ID',
      window: '窗口位置、缩放与穿透配置',
      enabled: '是否为当前启用桌宠',
      lastStartedAt: '最近一次成功启用时间',
      rowVersion: '乐观并发版本'
    }
  },
  PetEligibleModelDto: {
    title: '可创建桌宠的模型',
    description: '已有完成构建、可用于创建桌宠的模型线',
    example: {
      modelId: 'l2dpv_01M9Q76H8A7FJ6Q4C1Z3Y5X2V0',
      characterId: 'chr_01M9Q76H8C3E5F7G9H1J3K5M7N',
      characterName: '紫苑',
      title: 'Live2D 制作',
      artVersionNumber: 2,
      sourceKind: 'external_import',
      releasedAt: '2026-12-13T15:20:00+08:00',
      previewAssetId: 'ast_01M9Q76H8D4F6G8H0J2K4M6N8P',
      available: true
    },
    properties: {
      modelId: '模型线 ID',
      characterId: '角色 ID',
      characterName: '角色名称',
      title: '模型标题',
      artVersionNumber: '来源立绘版本号',
      sourceKind: '最新构建来源',
      releasedAt: '最近完成时间',
      previewAssetId: '预览图资产 ID',
      available: '当前是否可创建桌宠'
    }
  },
  PetListResponse: {
    title: '桌宠列表',
    description: '按启用状态和最近启动时间排序的桌宠',
    example: {
      items: []
    },
    properties: {
      items: '桌宠条目'
    }
  },
  PetEligibleModelListResponse: {
    title: '可创建桌宠的模型列表',
    description: '当前可创建桌宠的模型构建',
    example: {
      items: []
    },
    properties: {
      items: '模型条目'
    }
  },
  PetLaunchDto: {
    title: '桌宠启用请求',
    description: '模型加载前创建、加载成功提交或失败结束的短生命周期请求',
    example: {
      id: 'plt_01M9Q76H8A7FJ6Q4C1Z3Y5X2V0',
      petId: 'pet_01M9Q76H8B2D4E6F8G0H2J4K6M',
      artifactId: 'mdl_01M9Q76H8C3E5F7G9H1J3K5M7N',
      bindingId: 'rtb_01M9Q76H8D4F6G8H0J2K4M6N8P',
      status: 'pending',
      errorCode: null,
      expiresAt: '2026-12-13T15:30:30+08:00',
      createdAt: '2026-12-13T15:30:00+08:00',
      finishedAt: null
    },
    properties: {
      id: '启用请求 ID',
      petId: '桌宠 ID',
      artifactId: '模型产物 ID',
      bindingId: '运行时绑定 ID',
      status: '启用请求状态',
      errorCode: '失败错误码',
      expiresAt: '过期时间',
      createdAt: '创建时间',
      finishedAt: '完成时间'
    }
  },
  PetLaunchStartResult: {
    title: '桌宠启用准备结果',
    description: '打开运行窗口前取得的短时启用请求',
    example: {
      launchId: 'plt_01M9Q76H8A7FJ6Q4C1Z3Y5X2V0',
      expiresAt: '2026-12-13T15:30:30+08:00'
    },
    properties: {
      launchId: '启用请求 ID',
      expiresAt: '过期时间'
    }
  },
  PetModelUpdateStartResult: {
    title: '桌宠模型更新结果',
    description: '未启用桌宠直接应用更新；运行中的桌宠返回更新 launch',
    example: {
      kind: 'launch',
      launchId: 'plt_01M9Q76H8A7FJ6Q4C1Z3Y5X2V0',
      expiresAt: '2026-12-13T15:30:30+08:00'
    }
  },
  StartPetChatResult: {
    title: '桌宠对话运行创建结果',
    description: 'Direct Chat 运行的会话与运行标识，模型执行经共享 Agent Harness',
    example: {
      sessionId: 'ags_01M9Q76H8F6G8H0J2K4M6N8P0',
      runId: 'arun_01M9Q76H8G7H9J1K3M5N7P9Q1',
      model: { connectionId: 'pdc_01M9Q76H8H8J0K2M4N6P8Q0R2', modelId: 'deepseek-chat' }
    },
    properties: {
      sessionId: 'Agent 会话 ID',
      runId: 'Agent 运行 ID',
      model: '本次使用的聊天模型'
    }
  },
  PetMemoryDto: {
    title: '桌宠记忆',
    description: '绑定到当前模型记忆空间的长期记忆条目',
    example: {
      id: 'pmem_01M9Q76H8I7J9K1M3N5P7Q9S1',
      spaceId: 'msp_01M9Q76H8E5G7H9J1K3M5N7P9',
      kind: 'preference',
      content: '用户偏好简洁回答',
      sourceKind: 'chat',
      sourceRef: 'msg_01M9Q76H8F6G8H0J2K4M6N8P0',
      status: 'active',
      importance: 4,
      confidence: 90,
      supersedesId: null,
      expiresAt: null,
      tombstonedAt: null,
      createdAt: '2026-12-14T10:00:00+08:00',
      updatedAt: '2026-12-14T10:00:00+08:00',
      rowVersion: 1
    },
    properties: {
      id: '记忆 ID',
      spaceId: '记忆空间 ID',
      kind: '记忆类型',
      content: '记忆正文',
      sourceKind: '来源类型',
      sourceRef: '来源标识',
      status: '记忆状态',
      importance: '重要度，1 到 5',
      confidence: '置信度，0 到 100',
      supersedesId: '被替代的记忆 ID',
      expiresAt: '过期时间',
      tombstonedAt: '墓碑时间',
      createdAt: '创建时间',
      updatedAt: '更新时间',
      rowVersion: '乐观并发版本'
    }
  },
  PetMemoryListResult: {
    title: '桌宠记忆列表',
    description: '按更新时间倒序排列的记忆条目与游标',
    example: {
      items: [],
      nextCursor: null
    },
    properties: {
      items: '记忆条目',
      nextCursor: '下一页游标'
    }
  },
  ExternalTaskDto: {
    title: '外部任务',
    description: '由归一化外部事件投影出的任务状态，不读取非稳定 transcript',
    example: {
      id: 'extt_01M9Q76H8J7K9M1N3P5Q7S9T1',
      source: 'claude',
      externalRunId: 'sess_01M9Q76H8K8L0M2N4P6Q8S0T2',
      eventId: 'evt_001',
      projectLabel: 'agent2live',
      activityLabel: '编辑 src/app/app.ts',
      status: 'working',
      startedAt: '2026-12-14T12:00:00+08:00',
      updatedAt: '2026-12-14T12:01:00+08:00',
      durationMs: 60000,
      completedAt: null,
      expiresInMs: 240000,
      rowVersion: 2
    },
    properties: {
      id: '任务投影 ID',
      source: '外部任务来源',
      externalRunId: '外部运行 ID',
      eventId: '最近事件 ID',
      projectLabel: '项目标签',
      activityLabel: '当前活动描述',
      status: '任务状态',
      startedAt: '开始时间',
      updatedAt: '最近事件时间',
      durationMs: '累计时长',
      completedAt: '完成时间',
      expiresInMs: '距离活动过期的剩余时间',
      rowVersion: '乐观并发版本'
    }
  },
  ExternalTaskSourceStatus: {
    title: '外部任务来源综合状态',
    description: '结合安装配置与有效信号观测得出的来源状态',
    example: 'active'
  },
  ExternalTaskSourceConfigState: {
    title: '外部任务来源配置状态',
    description: 'main 校准本地 CLI 配置后同步的安装状态',
    example: 'installed'
  },
  ExternalTaskSourceHealth: {
    title: '外部任务来源健康',
    description: '来源状态、可用性与不可用原因码',
    example: {
      source: 'codex',
      status: 'pending_trust',
      available: false,
      reasonCode: 'HOOK_TRUST_REQUIRED',
      lastSyncAt: null
    },
    properties: {
      source: '外部任务来源',
      status: '来源综合状态',
      available: '来源是否可用',
      reasonCode: '不可用原因码',
      lastSyncAt: '最近有效信号时间'
    }
  },
  ExternalTaskSourceDto: {
    title: '外部任务来源',
    description: '来源安装意图、配置状态与观测出的可用性',
    example: {
      source: 'claude',
      enabled: true,
      installationId: 'ins_01M9Q76H8A7FJ6Q4C1Z3Y5X2V0',
      configState: 'installed',
      reasonCode: null,
      status: 'installed',
      available: false,
      lastSyncAt: null,
      rowVersion: 2,
      updatedAt: '2026-12-22T12:00:00+08:00'
    },
    properties: {
      source: '外部任务来源',
      enabled: '是否启用监听',
      installationId: '当前安装实例 ID',
      configState: 'main 校准出的配置状态',
      reasonCode: '不可用原因码',
      status: '来源综合状态',
      available: '是否已收到有效信号',
      lastSyncAt: '最近有效信号时间',
      rowVersion: '乐观并发版本',
      updatedAt: '更新时间'
    }
  },
  ExternalTaskSourceListResult: {
    title: '外部任务来源列表',
    description: '两个来源的安装与观测状态',
    example: { items: [] },
    properties: { items: '来源状态条目' }
  },
  ExternalTaskListResult: {
    title: '桌宠任务状态列表',
    description: '仅返回可用来源的 working/waiting 任务与来源健康',
    example: {
      available: false,
      items: [],
      sources: []
    },
    properties: {
      available: '是否存在可用来源',
      items: '任务条目',
      sources: '来源健康'
    }
  },
  IngestExternalTaskResult: {
    title: '外部任务事件上报结果',
    description: '事件是否接收、是否重复、是否触发完成转换',
    example: { accepted: true, deduplicated: false, completedTransition: false },
    properties: {
      accepted: '事件是否已接收',
      deduplicated: '事件是否重复',
      completedTransition: '是否从 working/waiting 转为 completed'
    }
  },
  PetMonitorSettings: {
    title: '桌宠监控设置',
    description: '头顶任务条与完成提醒两项独立开关',
    example: {
      petId: 'pet_01M9Q76H8A7FJ6Q4C1Z3Y5X2V0',
      statusBarEnabled: true,
      completeAlertEnabled: false,
      rowVersion: 1,
      updatedAt: '2026-12-14T12:00:00+08:00'
    },
    properties: {
      petId: '桌宠 ID',
      statusBarEnabled: '是否显示头顶任务条',
      completeAlertEnabled: '是否显示完成提醒',
      rowVersion: '乐观并发版本',
      updatedAt: '更新时间'
    }
  },
  PetRuntimeDto: {
    title: '桌宠运行信息',
    description: 'Pet renderer 加载模型所需的受控 URL、绑定快照与窗口配置',
    example: {
      petId: 'pet_01M9Q76H8B2D4E6F8G0H2J4K6M',
      artifactId: 'mdl_01M9Q76H8C3E5F7G9H1J3K5M7N',
      artifactHash: 'b11eebcb3798423c39751d540f602bb2a1cd311c0966c1460f3c733fd363b660',
      bindingId: 'rtb_01M9Q76H8D4F6G8H0J2K4M6N8P',
      personaVersionId: 'per_01M9Q76H8E5G7H9J1K3M5N7P9Q',
      personaName: '紫苑',
      personaSummary: '冷静、简短，习惯先说明结论。',
      modelUrl: 'agent2live-model://models/bld_example/Haru.model3.json',
      window: {
        x: 1084,
        y: 300,
        displayId: 1,
        scale: 1,
        clickThrough: false
      },
      motionMap: {},
      modelError: null,
      updateAvailable: false
    },
    properties: {
      petId: '桌宠 ID',
      artifactId: '模型产物 ID',
      artifactHash: '模型内容摘要，用于提交启用校验',
      bindingId: '运行时绑定 ID',
      personaVersionId: '人格版本 ID',
      personaName: '可读的人格名称',
      personaSummary: '可读的人格摘要',
      modelUrl: '受控模型 URL',
      window: '窗口配置',
      motionMap: '动作意图映射',
      modelError: '当前模型错误',
      updateAvailable: '模型线是否有可更新的已完成构建'
    }
  },
  PetModelImportResult: {
    title: '桌宠外部模型导入结果',
    description: '通过静态校验、可在后续创建桌宠时使用的独立 Live2D 模型产物',
    example: {
      importId: 'pmi_01M9Q76H8A7FJ6Q4C1Z3Y5X2V0',
      artifactId: 'mdl_01M9Q76H8B2D4E6F8G0H2J4K6M',
      displayName: 'Haru',
      entry: 'Haru.model3.json',
      capabilities: {
        motions: ['Idle'],
        expressions: 1,
        physics: true,
        pose: false
      }
    },
    properties: {
      importId: '模型导入 ID',
      artifactId: '模型产物 ID',
      displayName: '默认显示名称',
      entry: 'Live2D 模型入口文件',
      capabilities: '模型声明的动作、表情、物理和姿态能力'
    }
  }
}
