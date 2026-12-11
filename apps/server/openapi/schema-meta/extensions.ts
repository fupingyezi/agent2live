import type { SchemaMeta } from './types'

const extensionItem = {
  id: 'project-summary',
  extensionKind: 'tool',
  source: 'custom',
  name: '项目摘要',
  description: '读取项目摘要',
  version: '1.0.0',
  contentHash: '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
  status: 'ready',
  enabled: false,
  readOnly: false,
  rowVersion: 1,
  transport: null,
  connectionStatus: null,
  toolCount: null,
  approval: 'policy',
  fileCount: null,
  allowedToolCount: null
}

const externalAgent = {
  id: 'xag_01J00000000000000000000000',
  source: 'external',
  app: 'claude',
  name: 'Claude Agent',
  version: '1.0.0',
  detectionStatus: 'detected',
  processStatus: 'running',
  connectionStatus: 'monitor_only',
  controlChannels: ['monitor'],
  allowedWorkspaces: ['/workspace'],
  permissionOverrides: {},
  monitorEnabled: true,
  queryForwardEnabled: false,
  summaryEnabled: true,
  enabled: false,
  rowVersion: 2,
  checkedAt: '2026-12-12T02:00:00.000Z'
}

export const extensionSchemaMeta: Record<string, SchemaMeta> = {
  PetExtensionItemDto: {
    title: '桌宠扩展资源',
    description: '工具、MCP 服务或技能的只读管理投影',
    example: extensionItem,
    properties: {
      id: '稳定资源 ID',
      extensionKind: '资源类型',
      source: '内置或自定义来源',
      name: '展示名称',
      description: '资源说明',
      version: '内容版本；MCP 为 null',
      contentHash: '内容哈希',
      status: '资源状态',
      enabled: '是否在桌宠启用',
      readOnly: '是否只读',
      rowVersion: '行版本号'
    }
  },
  PetExtensionGroupsResponse: {
    title: '桌宠扩展资源列表',
    description: '按 Tool、MCP 与 Skill 分组并按来源拆分的桌宠资源',
    example: {
      schemaVersion: 'extensions/1',
      tools: { builtin: [], custom: [extensionItem] },
      mcpServers: { builtin: [], custom: [] },
      skills: { builtin: [], custom: [] },
      counts: { builtin: 0, custom: 1 }
    }
  },
  PetExtensionMutationResponse: {
    title: '扩展启用结果',
    description: '资源启用或停用后的最小结果',
    example: { id: extensionItem.id, extensionKind: 'tool', enabled: true, rowVersion: 2 }
  },
  CustomToolListResponse: {
    title: '自定义工具列表',
    description: '用户导入的声明式 HTTP 工具',
    example: { items: [extensionItem] }
  },
  CustomToolPreviewResponse: {
    title: '自定义工具预览',
    description: '保存前的规范化清单、hash 与脱敏 header',
    example: {
      id: 'project-summary',
      version: '1.0.0',
      name: '项目摘要',
      description: '读取项目摘要',
      contentHash: '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
      manifest: { execution: { headers: { Authorization: '[secret]' } } }
    }
  },
  CustomToolCommitResponse: {
    title: '自定义工具保存结果',
    description: '已保存并保持桌宠关闭的自定义工具',
    example: { items: [extensionItem] }
  },
  McpImportPreviewResponse: {
    title: 'MCP 导入预览',
    description: '归一化后的 MCP server 候选与字段问题',
    example: {
      candidates: [{ candidateId: 'filesystem', suggestedId: 'filesystem', transport: 'stdio' }],
      issues: []
    }
  },
  McpImportCommitResponse: {
    title: 'MCP 导入结果',
    description: '成功写入的 MCP server 摘要',
    example: { items: [{ id: 'filesystem', name: '文件系统', toolCount: 3 }] }
  },
  SkillPreviewResponse: {
    title: '技能包预览',
    description: '技能 manifest、文件清单和内容 hash',
    example: {
      id: 'layer-helper',
      version: '1.0.0',
      title: '图层助手',
      description: '辅助整理图层',
      manifest: {},
      files: [],
      contentHash: '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
      source: 'custom',
      includedInPet: true,
      modelInvocable: true,
      userInvocable: true
    }
  },
  SkillInstallResponse: {
    title: '技能安装结果',
    description: '已安装并默认关闭桌宠启用的技能',
    example: {
      id: 'layer-helper',
      version: '1.0.0',
      title: '图层助手',
      contentHash: '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
      source: 'custom',
      includedInPet: true,
      modelInvocable: true,
      userInvocable: true,
      enabled: false
    }
  },
  SkillListResponse: {
    title: '自定义技能列表',
    description: '用户安装的桌宠技能',
    example: { items: [] }
  },
  AgentListResponse: {
    title: '智能体列表',
    description: '内置智能体与本地外部进程智能体',
    example: { items: [externalAgent] }
  },
  ExternalAgentResponse: {
    title: '外部智能体',
    description: 'Claude 或 Codex 本地进程的检测、连接与桌宠启用状态',
    example: externalAgent,
    properties: {
      id: '连接 ID',
      app: '本地应用种类',
      detectionStatus: '安装检测状态',
      processStatus: '进程状态',
      connectionStatus: '控制通道状态',
      controlChannels: '可用控制通道',
      allowedWorkspaces: '允许访问的工作区',
      queryForwardEnabled: '是否允许转发任务',
      enabled: '是否在桌宠启用'
    }
  },
  PermissionPolicyListResponse: {
    title: '权限策略列表',
    description: '本机六类能力策略',
    example: { items: [] }
  },
  PermissionPolicyResponse: {
    title: '权限策略',
    description: '单类本地能力的 allow、ask 或 deny 策略',
    example: {
      capability: 'network',
      decision: 'deny',
      options: {},
      rowVersion: 1,
      updatedAt: '2026-12-12T02:00:00.000Z'
    }
  },
  AboutResponse: {
    title: '关于信息',
    description: '应用版本、运行时、数据目录和许可证入口',
    example: {
      appName: 'agent2live',
      appVersion: '0.1.0',
      runtime: { node: '22.0.0', electron: '44.0.0' },
      dataDirectory: '/Users/me/Library/Application Support/agent2live',
      licenses: []
    }
  }
}
