import type { SchemaMeta } from './types'

const documentExample = {
  id: 'l2ddoc_01M8Y3K2E0SHMRQ3Y7MXK3BR14',
  live2dProjectVersionId: 'l2dpv_01M8Y3K2E0P59ZDRQA9QQHEBNR',
  kind: 'preparation',
  state: {
    schemaVersion: 'live2d-preparation/1',
    canvas: { width: 2048, height: 2048 },
    checks: []
  },
  contentHash: '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
  createdAt: '2026-12-03T09:00:00.000Z',
  updatedAt: '2026-12-03T09:10:00.000Z',
  rowVersion: 3
}

const auditDecisionExample = {
  id: 'l2ddec_01M8Y3K2E0MACRY74Z5RTYGG2D',
  decision: 'acknowledge_warnings',
  checkIds: ['hair_edge_coverage'],
  reason: '发丝边缘略超出画布，可接受'
}

const buildExample = {
  id: 'bld_01M8Y3K2E0XMQZHRGFSV8AHJE9',
  live2dProjectVersionId: 'l2dpv_01M8Y3K2E0P59ZDRQA9QQHEBNR',
  sourceKind: 'binder',
  bindingReadyPsdAssetId: 'psd_01M8Y3K2E029T6MFC5T4430PTY',
  preparationDocumentHash: '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
  layerState: { layers: [{ id: 'hair_front', opacity: 1 }] },
  rigState: { parameters: [{ id: 'ParamAngleX' }] },
  canvasTransform: { scale: 1, offsetX: 0, offsetY: 0 },
  inputManifest: { files: ['model.model3.json'] },
  inputHash: '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
  binderVersion: '1.0.0',
  status: 'handoff_ready',
  stageValidation: { ok: true, warnings: [] },
  jobId: 'job_01M8Y3K2E0E2J9MADB0945K5S8',
  rowVersion: 5,
  createdAt: '2026-12-03T09:20:00.000Z',
  finishedAt: '2026-12-03T09:22:00.000Z'
}

const editOperationExample = {
  id: 'l2dop_01M8Y3K2E0H2K27W18ZW1V9HZ1',
  documentId: 'l2ddoc_01M8Y3K2E0SHMRQ3Y7MXK3BR14',
  sequence: 12,
  source: 'ai',
  status: 'applied',
  resultRowVersion: 18,
  createdAt: '2026-12-03T09:30:00.000Z',
  undoneAt: null
}

const editRunExample = {
  id: 'l2drun_01M8Y3K2E0RQR50N2F60SW2MJY',
  agentRunId: 'arun_01M8Y3K2E0JRZVGG3VK1XN77RF',
  resultId: 'default',
  documentId: 'l2ddoc_01M8Y3K2E0SHMRQ3Y7MXK3BR14',
  intent: '调整刘海图层的透明度',
  operationSource: 'ai',
  status: 'preview_ready',
  proposalSchema: 'live2d-edit-proposal/1',
  proposalHash: '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
  baseRowVersion: 17,
  baseContentHash: '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
  context: { selectedLayerId: 'hair_front' },
  candidateState: { layers: [{ id: 'hair_front', opacity: 0.8 }] },
  candidateOperations: null,
  beforeAssetIds: [],
  afterAssetIds: ['ast_01M8Y3K2DZZSMHNDYMXWJMNT1S'],
  evidence: { previewImage: 'ast_01M8Y3K2DZZSMHNDYMXWJMNT1S' },
  createdAt: '2026-12-03T09:35:00.000Z',
  finishedAt: '2026-12-03T09:36:00.000Z'
}

const layerRunExample = {
  id: 'arun_01M8Y3K2E0JRZVGG3VK1XN77RF',
  definitionId: 'live2d.layers.see-through',
  status: 'completed',
  createdAt: '2026-12-03T09:15:00.000Z',
  finishedAt: '2026-12-03T09:16:00.000Z',
  errorCode: null
}

/** Live2D 项目、文档、构建、编辑与审核模型的中文元数据。 */
export const live2dSchemaMeta: Record<string, SchemaMeta> = {
  Live2DProjectDto: {
    title: 'Live2D 项目',
    description: '稳定的 Live2D 生产项目，可包含多个项目版本',
    example: {
      id: 'l2d_01M8Y3K2E0XE9M6S3XY462RX0Y',
      artProjectId: 'artp_01M8Y3K2DZZ6P18C5MEX4ANNW3',
      title: '雨夜便利店·Live2D',
      activeVersionId: 'l2dpv_01M8Y3K2E0P59ZDRQA9QQHEBNR',
      createdAt: '2026-12-03T09:00:00.000Z',
      updatedAt: '2026-12-03T09:10:00.000Z',
      rowVersion: 2
    },
    properties: {
      id: 'Live2D 项目 ID',
      artProjectId: '来源艺术项目 ID',
      title: '项目标题',
      activeVersionId: '当前生效的项目版本 ID',
      createdAt: '创建时间',
      updatedAt: '更新时间',
      rowVersion: '行版本号，用于乐观并发控制'
    }
  },
  Live2DProjectListResponse: {
    title: 'Live2D 项目列表响应',
    description: '艺术项目下的全部 Live2D 项目',
    example: {
      items: [
        {
          id: 'l2d_01M8Y3K2E0XE9M6S3XY462RX0Y',
          artProjectId: 'artp_01M8Y3K2DZZ6P18C5MEX4ANNW3',
          title: '雨夜便利店·Live2D',
          activeVersionId: 'l2dpv_01M8Y3K2E0P59ZDRQA9QQHEBNR',
          createdAt: '2026-12-03T09:00:00.000Z',
          updatedAt: '2026-12-03T09:10:00.000Z',
          rowVersion: 2
        }
      ]
    },
    properties: {
      items: 'Live2D 项目条目'
    }
  },
  Live2DProjectVersionDto: {
    title: 'Live2D 项目版本',
    description: '基于单张立绘版本创建的独立制作版本，承载三个可编辑文档',
    example: {
      id: 'l2dpv_01M8Y3K2E0P59ZDRQA9QQHEBNR',
      live2dProjectId: 'l2d_01M8Y3K2E0XE9M6S3XY462RX0Y',
      parentVersionId: null,
      sourceArtVersionId: 'av_01M8Y3K2E0AG2RTXGZ374G63Z1',
      sourceArtVersionNumber: 1,
      versionNumber: 1,
      stage: 'layers',
      createdAt: '2026-12-03T09:00:00.000Z',
      updatedAt: '2026-12-03T09:10:00.000Z',
      rowVersion: 4
    },
    properties: {
      id: '项目版本 ID',
      live2dProjectId: '所属 Live2D 项目 ID',
      parentVersionId: '父版本 ID',
      sourceArtVersionId: '来源立绘版本 ID',
      sourceArtVersionNumber: '来源立绘版本号',
      versionNumber: '项目版本号',
      stage: '当前制作阶段',
      createdAt: '创建时间',
      updatedAt: '更新时间',
      rowVersion: '行版本号，用于乐观并发控制'
    }
  },
  Live2DProjectVersionListResponse: {
    title: 'Live2D 项目版本列表响应',
    description: 'Live2D 项目的全部项目版本',
    example: {
      items: [
        {
          id: 'l2dpv_01M8Y3K2E0P59ZDRQA9QQHEBNR',
          live2dProjectId: 'l2d_01M8Y3K2E0XE9M6S3XY462RX0Y',
          parentVersionId: null,
          sourceArtVersionId: 'av_01M8Y3K2E0AG2RTXGZ374G63Z1',
          sourceArtVersionNumber: 1,
          versionNumber: 1,
          stage: 'layers',
          createdAt: '2026-12-03T09:00:00.000Z',
          updatedAt: '2026-12-03T09:10:00.000Z',
          rowVersion: 4
        }
      ]
    },
    properties: {
      items: '项目版本条目'
    }
  },
  Live2DDocumentDto: {
    title: 'Live2D 可编辑文档',
    description: '项目版本下的立绘准备、图层或绑定文档',
    example: documentExample,
    properties: {
      id: '文档 ID',
      live2dProjectVersionId: '所属项目版本 ID',
      kind: '文档类型',
      state: '文档内容',
      contentHash: '内容哈希',
      createdAt: '创建时间',
      updatedAt: '更新时间',
      rowVersion: '行版本号，用于乐观并发控制'
    }
  },
  Live2DDocumentListResponse: {
    title: 'Live2D 文档列表响应',
    description: '项目版本下的全部可编辑文档',
    example: {
      items: [
        documentExample,
        {
          id: 'l2ddoc_01M8Y3K2E0SHMRQ3Y7MXK3BR15',
          live2dProjectVersionId: 'l2dpv_01M8Y3K2E0P59ZDRQA9QQHEBNR',
          kind: 'layers',
          state: { schemaVersion: 'live2d-layers/1', layers: [] },
          contentHash: '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
          createdAt: '2026-12-03T09:00:00.000Z',
          updatedAt: '2026-12-03T09:10:00.000Z',
          rowVersion: 1
        }
      ]
    },
    properties: {
      items: '文档条目'
    }
  },
  Live2DStage: {
    title: 'Live2D 制作阶段',
    description: 'Live2D 项目版本所处的制作阶段',
    example: 'layers'
  },
  Live2DDocumentKind: {
    title: 'Live2D 文档类型',
    description: 'Live2D 项目版本下可编辑文档的种类',
    example: 'layers'
  },
  ModelBuildDto: {
    title: '模型构建',
    description: '冻结完整输入的模型构建快照，产出可运行的 Live2D 模型',
    example: buildExample,
    properties: {
      id: '构建 ID',
      live2dProjectVersionId: '所属项目版本 ID',
      sourceKind: '构建来源类型',
      bindingReadyPsdAssetId: '绑定用 PSD 资产 ID',
      preparationDocumentHash: '立绘准备文档哈希',
      layerState: '图层文档快照',
      rigState: '绑定文档快照',
      canvasTransform: '画布变换参数',
      inputManifest: '构建输入清单',
      inputHash: '完整输入哈希',
      binderVersion: '绑定器版本',
      status: '构建状态',
      stageValidation: '阶段校验结果',
      jobId: '执行构建的后台任务 ID',
      rowVersion: '行版本号，用于乐观并发控制',
      createdAt: '创建时间',
      finishedAt: '完成时间'
    }
  },
  ModelBuildListResponse: {
    title: '模型构建列表响应',
    description: '项目版本下的全部模型构建记录',
    example: {
      items: [buildExample]
    },
    properties: {
      items: '构建条目'
    }
  },
  ModelBuildStartResult: {
    title: '模型构建启动结果',
    description: '提交构建后返回的构建与任务 ID',
    example: {
      buildId: 'bld_01M8Y3K2E0XMQZHRGFSV8AHJE9',
      jobId: 'job_01M8Y3K2E0E2J9MADB0945K5S8'
    },
    properties: {
      buildId: '构建 ID',
      jobId: '执行构建的后台任务 ID'
    }
  },
  ModelImportStartResult: {
    title: '模型导入启动结果',
    description: '导入外部模型后返回的构建、产物与任务 ID',
    example: {
      buildId: 'bld_01M8Y3K2E0XMQZHRGFSV8AHJE9',
      artifactId: 'mdl_01M8Y3K2E0S1NEW4C4GMNGMP3H',
      jobId: 'job_01M8Y3K2E0E2J9MADB0945K5S8'
    },
    properties: {
      buildId: '构建 ID',
      artifactId: '模型产物 ID',
      jobId: '校验模型的后台任务 ID'
    }
  },
  ModelPreviewResponse: {
    title: '模型预览',
    description: '可在渲染器中打开的模型入口',
    example: {
      modelUrl: '/api/v1/model-builds/bld_01M8Y3K2E0XMQZHRGFSV8AHJE9/preview/model.model3.json',
      entry: 'model.model3.json'
    },
    properties: {
      modelUrl: '模型入口文件的本地代理地址',
      entry: '模型入口文件名'
    }
  },
  Live2DEditOperationDto: {
    title: 'Live2D 编辑操作',
    description: '文档上的一次可撤销编辑操作',
    example: editOperationExample,
    properties: {
      id: '操作 ID',
      documentId: '所属文档 ID',
      sequence: '操作序号，用于撤销重做排序',
      source: '操作来源',
      status: '操作状态',
      resultRowVersion: '操作后的文档行版本号',
      createdAt: '创建时间',
      undoneAt: '撤销时间'
    }
  },
  Live2DEditOperationListResponse: {
    title: 'Live2D 编辑操作列表响应',
    description: '文档的操作历史',
    example: {
      items: [editOperationExample]
    },
    properties: {
      items: '操作条目'
    }
  },
  Live2DEditRunStatus: {
    title: 'Live2D 编辑运行状态',
    description: 'AI 编辑运行的状态',
    example: 'preview_ready'
  },
  Live2DEditRunDto: {
    title: 'Live2D 编辑运行',
    description: 'AI 对可编辑文档提出的一组修改，需用户接受或拒绝',
    example: editRunExample,
    properties: {
      id: '编辑运行 ID',
      agentRunId: '执行编辑的智能体运行 ID',
      resultId: '同一智能体运行内的子任务结果 ID；传统候选为 default',
      documentId: '目标文档 ID',
      intent: '修改意图说明',
      operationSource: '操作来源',
      status: '运行状态',
      proposalSchema: '修改提案模型版本',
      proposalHash: '修改提案哈希',
      baseRowVersion: '基线文档行版本号',
      baseContentHash: '基线内容哈希',
      context: '编辑上下文',
      candidateState: '候选文档状态；失败或增量操作候选为 null',
      candidateOperations: '补层候选的增量图层操作；传统文档候选为 null',
      beforeAssetIds: '修改前的图片资产 ID',
      afterAssetIds: '修改后的图片资产 ID',
      evidence: '运行证据',
      createdAt: '创建时间',
      finishedAt: '完成时间'
    }
  },
  Live2DEditRunListResponse: {
    title: 'Live2D 编辑运行列表响应',
    description: '按文档筛选的 AI 编辑运行记录',
    example: {
      items: [editRunExample]
    },
    properties: {
      items: '编辑运行条目'
    }
  },
  Live2DFacialExpressionResultListResponse: {
    title: 'Live2D 脸部表情结果列表响应',
    description: '按文档与可选运行筛选的脸部表情逐项结果',
    example: {
      items: [
        {
          id: 'l2dfr_01M8Y3K2E0JRZVGG3VK1XN77R',
          agentRunId: 'arun_01M8Y3K2E0JRZVGG3VK1XN77RF',
          documentId: 'l2ddoc_01M8Y3K2E0JRZVGG3VK1XN77RG',
          actionKey: 'eyes.closed',
          label: '闭眼',
          scope: 'eyes',
          required: true,
          order: 1,
          planVersion: 'facial-expression-plan/1:0a1b2c3d',
          source: 'default',
          status: 'needs_confirmation',
          stage: 'completed',
          reason: null,
          retryable: false,
          candidateId: 'l2drun_01M8Y3K2E0JRZVGG3VK1XN77RH',
          materialSource: 'generated',
          evidence: {},
          dependencyFingerprint: 'a'.repeat(64),
          createdAt: 1_700_000_000_000,
          updatedAt: 1_700_000_000_000
        }
      ]
    },
    properties: { items: '脸部表情逐项结果' }
  },
  Live2DFacialPartsViewResponse: {
    title: 'Live2D 脸部部件归组响应',
    description: '当前图层文档的部件归组、阻塞项与确认状态',
    example: {
      parts: {
        schemaVersion: 'live2d-facial-parts/1',
        baseFingerprint: 'a'.repeat(64),
        groups: ['eyes.left', 'eyes.right', 'eyes.shared', 'mouth'].map((id) => ({
          id,
          replaceIds: [],
          protectedIds: [],
          unresolvedIds: [],
          evidence: [],
          confirmedSource: 'auto',
          fingerprint: 'b'.repeat(64),
          bbox: null
        })),
        protectedIds: [],
        unresolvedIds: [],
        blockers: []
      },
      saved: false,
      rowVersion: null
    },
    properties: {
      parts: '部件归组与阻塞项',
      saved: '是否已保存分组确认',
      rowVersion: '分组确认行版本'
    }
  },
  Live2DBoardPromptStartResult: {
    title: '画板提示词启动结果',
    description: '发起画板提示词生成后返回的智能体运行 ID',
    example: {
      agentRunId: 'arun_01M8Y3K2E0JRZVGG3VK1XN77RF'
    },
    properties: {
      agentRunId: '智能体运行 ID'
    }
  },
  Live2DBoardGenerationStartResult: {
    title: '画板生图启动结果',
    description: '发起画板生图后返回的智能体运行 ID',
    example: {
      agentRunId: 'arun_01M8Y3K2E0JRZVGG3VK1XN77RF'
    },
    properties: {
      agentRunId: '智能体运行 ID'
    }
  },
  Live2DBoardSourceUploadResult: {
    title: '画板素材上传结果',
    description: '上传画板素材后返回的资产与文档状态',
    example: {
      assetId: 'ast_01M8Y3K2DZZSMHNDYMXWJMNT1S',
      document: documentExample
    },
    properties: {
      assetId: '上传的素材资产 ID',
      document: '更新后的立绘准备文档'
    }
  },
  Live2DAuditDecisionDto: {
    title: 'Live2D 审核决策',
    description: '用户对审核警告或阻塞项的处理决定',
    example: auditDecisionExample,
    properties: {
      id: '决策 ID',
      decision: '决策类型',
      checkIds: '适用的检查项 ID',
      reason: '决策说明'
    }
  },
  Live2DAuditStatus: {
    title: 'Live2D 审核状态',
    description: '立绘适合度审核的状态',
    example: 'preview_ready'
  },
  SuitabilityOverall: {
    title: '立绘适合度结论',
    description: '审核得到的立绘适合度总体结论',
    example: 'warning'
  },
  Live2DAuditDto: {
    title: 'Live2D 适合度审核',
    description: '对来源立绘是否适合制作 Live2D 的检查结果',
    example: {
      id: 'l2daud_01M8Y3K2E0969JCYDEA7S7TXXT',
      agentRunId: 'arun_01M8Y3K2E0JRZVGG3VK1XN77RF',
      live2dProjectVersionId: 'l2dpv_01M8Y3K2E0P59ZDRQA9QQHEBNR',
      subjectAssetId: 'av_01M8Y3K2E0AG2RTXGZ374G63Z1',
      inputHash: '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
      status: 'preview_ready',
      overall: 'warning',
      report: {
        checks: [
          {
            id: 'hair_edge_coverage',
            severity: 'warning',
            summary: '发丝边缘略超出画布'
          }
        ]
      },
      decisions: [auditDecisionExample],
      createdAt: '2026-12-03T09:05:00.000Z',
      finishedAt: '2026-12-03T09:06:00.000Z'
    },
    properties: {
      id: '审核 ID',
      agentRunId: '执行审核的智能体运行 ID',
      live2dProjectVersionId: '所属项目版本 ID',
      subjectAssetId: '被检查的立绘资产 ID',
      inputHash: '输入哈希',
      status: '审核状态',
      overall: '总体适合度结论',
      report: '审核报告详情',
      decisions: '用户的决策记录',
      createdAt: '创建时间',
      finishedAt: '完成时间'
    }
  },
  Live2DAuditStartResult: {
    title: 'Live2D 审核启动结果',
    description: '发起适合度审核后返回的审核与智能体运行 ID',
    example: {
      auditId: 'l2daud_01M8Y3K2E0969JCYDEA7S7TXXT',
      agentRunId: 'arun_01M8Y3K2E0JRZVGG3VK1XN77RF'
    },
    properties: {
      auditId: '审核 ID',
      agentRunId: '智能体运行 ID'
    }
  },
  Live2DAuditListResponse: {
    title: 'Live2D 审核列表响应',
    description: '项目版本下的全部适合度审核',
    example: {
      items: [
        {
          id: 'l2daud_01M8Y3K2E0969JCYDEA7S7TXXT',
          agentRunId: 'arun_01M8Y3K2E0JRZVGG3VK1XN77RF',
          live2dProjectVersionId: 'l2dpv_01M8Y3K2E0P59ZDRQA9QQHEBNR',
          subjectAssetId: 'av_01M8Y3K2E0AG2RTXGZ374G63Z1',
          inputHash: '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
          status: 'preview_ready',
          overall: 'warning',
          report: null,
          decisions: [],
          createdAt: '2026-12-03T09:05:00.000Z',
          finishedAt: '2026-12-03T09:06:00.000Z'
        }
      ]
    },
    properties: {
      items: '审核条目'
    }
  },
  Live2DPreparationPlanStartResult: {
    title: '立绘准备计划启动结果',
    description: '发起立绘准备计划后返回的智能体运行与计划哈希',
    example: {
      agentRunId: 'arun_01M8Y3K2E0JRZVGG3VK1XN77RF',
      planHash: '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08'
    },
    properties: {
      agentRunId: '智能体运行 ID；纯本地计划为 null',
      planHash: '计划内容哈希'
    }
  },
  Live2DReadyArtRunStartResult: {
    title: '待机立绘生成启动结果',
    description: '单个待机立绘候选的生成结果',
    example: {
      candidateIndex: 0,
      agentRunId: 'arun_01M8Y3K2E0JRZVGG3VK1XN77RF',
      editRunId: 'l2drun_01M8Y3K2E0RQR50N2F60SW2MJY'
    },
    properties: {
      candidateIndex: '候选序号',
      agentRunId: '智能体运行 ID',
      editRunId: '生成的编辑运行 ID'
    }
  },
  Live2DReadyArtRunsStartResult: {
    title: '待机立绘批量生成启动结果',
    description: '多个待机立绘候选的生成结果',
    example: {
      items: [
        {
          candidateIndex: 0,
          agentRunId: 'arun_01M8Y3K2E0JRZVGG3VK1XN77RF',
          editRunId: null
        }
      ]
    },
    properties: {
      items: '候选生成结果'
    }
  },
  Live2DReadyArtUploadResult: {
    title: '待机立绘上传结果',
    description: '上传待机立绘后返回的资产与审核 ID',
    example: {
      assetId: 'ast_01M8Y3K2DZZSMHNDYMXWJMNT1S',
      auditId: 'l2daud_01M8Y3K2E0969JCYDEA7S7TXXT'
    },
    properties: {
      assetId: '上传的立绘资产 ID',
      auditId: '针对该资产的审核 ID'
    }
  },
  Live2DLayerImportStartResult: {
    title: '图层导入启动结果',
    description: '发起 PSD 图层导入后返回的智能体运行与 PSD 资产 ID',
    example: {
      agentRunId: 'arun_01M8Y3K2E0JRZVGG3VK1XN77RF',
      psdAssetId: 'psd_01M8Y3K2E029T6MFC5T4430PTY'
    },
    properties: {
      agentRunId: '智能体运行 ID',
      psdAssetId: 'PSD 资产 ID'
    }
  },
  Live2DSeeThroughRunStartResult: {
    title: '去背运行启动结果',
    description: '发起去背处理后返回的智能体运行 ID',
    example: {
      agentRunId: 'arun_01M8Y3K2E0JRZVGG3VK1XN77RF'
    },
    properties: {
      agentRunId: '智能体运行 ID'
    }
  },
  Live2DSeeThroughModesResponse: {
    title: '去背模式列表',
    description: '当前可用的去背执行模式',
    example: {
      modes: ['private_worker', 'hf_space']
    },
    properties: {
      modes: '可用模式',
      'modes.items': '去背执行模式'
    }
  },
  Live2DLayerRunSummaryDto: {
    title: '图层运行摘要',
    description: '图层相关智能体运行的列表摘要',
    example: layerRunExample,
    properties: {
      id: '智能体运行 ID',
      definitionId: '智能体定义 ID',
      status: '运行状态',
      createdAt: '创建时间',
      finishedAt: '完成时间',
      errorCode: '失败时的错误码'
    }
  },
  Live2DLayerRunListResponse: {
    title: '图层运行列表响应',
    description: '项目版本下的图层相关智能体运行',
    example: {
      items: [layerRunExample]
    },
    properties: {
      items: '运行摘要条目'
    }
  },
  Live2DLayerAgentRunStartResult: {
    title: '图层智能体启动结果',
    description: '发起图层智能体后返回的运行 ID',
    example: {
      agentRunId: 'arun_01M8Y3K2E0JRZVGG3VK1XN77RF'
    },
    properties: {
      agentRunId: '智能体运行 ID'
    }
  },
  Live2DRigCapabilities: {
    title: '内置绑定服务状态',
    description: '独立工作区及绑定编辑工具是否可用',
    example: { available: true, reason: null, requiresProject: true },
    properties: { requiresProject: '是否需要绑定工程', available: '是否可用', reason: '不可用原因' }
  },
  Live2DRigAgentRunStartResult: {
    title: '绑定智能体启动结果',
    description: '发起绑定智能体后返回的运行 ID',
    example: {
      agentRunId: 'arun_01M8Y3K2E0JRZVGG3VK1XN77RF'
    },
    properties: {
      agentRunId: '智能体运行 ID'
    }
  }
}
