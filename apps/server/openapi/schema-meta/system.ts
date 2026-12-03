import type { SchemaMeta } from './types'

/** 系统健康、事件流与错误模型的中文元数据。 */
export const systemSchemaMeta: Record<string, SchemaMeta> = {
  HealthResponse: {
    title: '健康检查响应',
    description: '服务健康状态、运行时版本与数据库就绪情况',
    example: {
      schemaVersion: 'health/1',
      ok: true,
      pid: 48213,
      uptimeMs: 842123,
      startedAt: '2026-12-03T08:00:00.000Z',
      runtime: { node: '22.23.2', modules: '127', electron: '39.2.4' },
      data: { db: true, events: true },
      db: {
        schemaVersion: 'sqlite/1',
        migration: '0042_prompt_versions.sql',
        wal: true,
        vectorDim: 768
      }
    },
    properties: {
      schemaVersion: '响应模型版本',
      ok: '服务是否可用',
      pid: '服务进程号',
      uptimeMs: '服务已运行时长（毫秒）',
      startedAt: '服务启动时间',
      runtime: '运行时版本信息',
      'runtime.node': 'Node.js 版本',
      'runtime.modules': '原生模块 ABI 版本',
      'runtime.electron': 'Electron 版本；独立启动时为 null',
      data: '数据依赖就绪状态',
      'data.db': '数据库是否可用',
      'data.events': '事件流是否可用',
      db: '数据库结构详情',
      'db.schemaVersion': '数据库结构版本',
      'db.migration': '最近应用的迁移文件名',
      'db.wal': '是否启用 WAL 模式',
      'db.vectorDim': '向量索引维度'
    }
  },
  SseEvent: {
    title: '领域事件',
    description: '通过 SSE 推送的持久化领域事件，seq 单调递增，可用于断点重放',
    example: {
      schemaVersion: 'event/1',
      seq: 1024,
      type: 'job.succeeded',
      scope: { kind: 'job', id: 'job_01M8Y3K2E0E2J9MADB0945K5S8' },
      payload: { jobId: 'job_01M8Y3K2E0E2J9MADB0945K5S8' },
      requestId: 'req_01M8Y3K2E0P5TMJ5KS4GR852PG',
      traceId: 'trc_01M8Y3K2E1KSBNF41EWZPWH58G',
      createdAt: 1764750000000
    },
    properties: {
      schemaVersion: '事件模型版本',
      seq: '事件序号，全局单调递增',
      type: '事件类型名',
      scope: '事件作用域',
      'scope.kind': '作用域类型',
      'scope.id': '作用域实体 ID',
      payload: '事件负载，结构随事件类型变化',
      requestId: '触发事件的请求 ID',
      traceId: '调用链追踪 ID',
      createdAt: '事件创建时间（毫秒时间戳）'
    }
  },
  ProblemDetails: {
    title: '错误响应',
    description: 'RFC 7807 问题详情，附带结构化错误码与字段错误；所有失败响应共用该模型',
    example: {
      type: 'about:blank',
      title: '请求参数校验失败',
      status: 422,
      detail: 'artProjectId 不存在',
      instance: '/api/v1/art-projects/artp_01M8Y3K2DZZ6P18C5MEX4ANNW3/prompt-inputs',
      schemaVersion: 'error/1',
      requestId: 'req_01M8Y3K2E0P5TMJ5KS4GR852PG',
      traceId: 'trc_01M8Y3K2E1KSBNF41EWZPWH58G',
      retryable: false,
      retryAfterMs: null,
      error: {
        code: 'PROMPT_PROJECT_NOT_FOUND',
        category: 'validation',
        severity: 'error',
        messageKey: 'errors.prompt.projectNotFound',
        userAction: '返回项目列表并重新选择',
        details: { artProjectId: 'artp_01M8Y3K2DZZ6P18C5MEX4ANNW3' },
        fieldErrors: []
      },
      supportId: 'sup_01M8Y3K2E1KSBNF41EWZPWH58G'
    },
    properties: {
      type: '问题类型 URI',
      title: '问题简短标题',
      status: 'HTTP 状态码',
      detail: '面向开发者的详细说明',
      instance: '请求对应的资源 URI',
      schemaVersion: '错误模型版本',
      requestId: '服务端请求 ID',
      traceId: '调用链追踪 ID',
      retryable: '是否可重试',
      retryAfterMs: '建议的重试等待时长（毫秒）',
      error: '结构化错误信息',
      'error.code': '稳定错误码，可用于分支判断',
      'error.category': '错误类别',
      'error.severity': '错误严重级别',
      'error.messageKey': '用户文案的 i18n key',
      'error.userAction': '建议用户采取的操作',
      'error.details': '与错误码相关的附加信息',
      'error.fieldErrors': '字段级校验错误',
      supportId: '反馈问题时提供给支持人员的 ID'
    }
  },
  FieldError: {
    title: '字段错误',
    description: '单个请求字段的校验错误',
    example: {
      path: 'state.blocks[2].weight',
      code: 'too_small',
      messageKey: 'errors.validation.tooSmall'
    },
    properties: {
      path: '出错的字段路径',
      code: '校验错误码',
      messageKey: '用户文案的 i18n key'
    }
  }
}
