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
    description: '已通过模型验收、可用于创建桌宠的构建',
    example: {
      buildId: 'bld_01M9Q76H8A7FJ6Q4C1Z3Y5X2V0',
      artifactId: 'mdl_01M9Q76H8B2D4E6F8G0H2J4K6M',
      characterId: 'chr_01M9Q76H8C3E5F7G9H1J3K5M7N',
      characterName: '紫苑',
      sourceKind: 'external_import',
      releasedAt: '2026-12-13T15:20:00+08:00',
      previewAssetId: 'ast_01M9Q76H8D4F6G8H0J2K4M6N8P',
      available: true
    },
    properties: {
      buildId: '模型构建 ID',
      artifactId: '模型产物 ID',
      characterId: '角色 ID',
      characterName: '角色名称',
      sourceKind: '模型来源',
      releasedAt: '模型就绪时间',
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
      modelError: null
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
      modelError: '当前模型错误'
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
