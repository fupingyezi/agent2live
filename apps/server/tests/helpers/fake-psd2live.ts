import { randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { dirname, join } from 'node:path'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult
} from '@modelcontextprotocol/sdk/types.js'

export const FAKE_PSD2LIVE_TOOLS = ['workspace_inspect', 'workspace_call'] as const

export type FakePsd2LiveTool = (typeof FAKE_PSD2LIVE_TOOLS)[number]

/** 导入工作区在真实 PSD2Live 中是不透明字符串；导出必须原样回传。 */
export const FAKE_PSD2LIVE_STATE = 'fake-state-imported'

export const FAKE_PSD2LIVE_INITIAL_STATE = 'fake-state-initial'

export interface FakePsd2LiveCall {
  /** 顶层 MCP 工具名。 */
  name: string
  /** workspace_call 的操作 ID；其他工具为 null。 */
  operation: string | null
  /** workspace_call 的操作 request；workspace_inspect 的 request；其他工具的参数。 */
  request: Record<string, unknown>
}

export type FakePsd2LiveOutcome =
  | { kind: 'payload'; payload: unknown; isError?: boolean }
  | { kind: 'text'; text: string; isError?: boolean }
  | { kind: 'crash' }
  | { kind: 'hang' }

export interface FakePsd2LiveContext {
  call: FakePsd2LiveCall
  jobKind(jobId: string): 'import' | 'export' | null
  exportDirectory(jobId: string): string | null
}

export interface FakePsd2LiveOptions {
  token?: string
  serverName?: string
  serverVersion?: string
  /** 导出任务完成时写入 output_directory 的文件族。 */
  exportFiles?: Record<string, Uint8Array>
  /** 导出任务在 job_wait 中的终态；failed 仍会先写出部分文件。 */
  exportJobStatus?: 'succeeded' | 'failed' | 'running'
  /** 在默认协议行为前截获调用；返回 undefined 时走默认行为。 */
  handleCall?: (
    context: FakePsd2LiveContext
  ) => FakePsd2LiveOutcome | undefined | Promise<FakePsd2LiveOutcome | undefined>
}

export interface FakePsd2Live {
  url: string
  token: string
  calls: FakePsd2LiveCall[]
  close(): Promise<void>
  crash(): Promise<void>
  onCrash(listener: () => void): void
  waitForCall(nameOrOperation: string, count?: number): Promise<FakePsd2LiveCall>
}

interface CallWaiter {
  name: string
  count: number
  resolve: (call: FakePsd2LiveCall) => void
}

interface FakeJob {
  kind: 'import' | 'export'
  inputState: string
  outputDirectory: string | null
  target: string | null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function requestOf(params: unknown): Record<string, unknown> {
  if (!isRecord(params)) return {}
  const args = params['arguments']
  if (!isRecord(args)) return {}
  const request = args['request']
  return isRecord(request) ? request : {}
}

function toolResult(outcome: FakePsd2LiveOutcome & { kind: 'payload' | 'text' }): CallToolResult {
  const text = outcome.kind === 'text' ? outcome.text : JSON.stringify(outcome.payload)
  const result: CallToolResult = { content: [{ type: 'text', text }] }
  if (outcome.isError === true) result.isError = true
  return result
}

function success(operation: string, data: Record<string, unknown>): FakePsd2LiveOutcome {
  return { kind: 'payload', payload: { ok: true, operation, data } }
}

function rejection(code: string, message: string): FakePsd2LiveOutcome {
  return { kind: 'payload', payload: { ok: false, error: { code, message } } }
}

function unknownFields(request: Record<string, unknown>, allowed: readonly string[]): string | null {
  const permitted = new Set(allowed)
  for (const key of Object.keys(request)) {
    if (!permitted.has(key)) return key
  }
  return null
}

function jobState(
  jobId: string,
  job: FakeJob,
  status: string,
  terminal: boolean,
  result?: Record<string, unknown>,
  error?: Record<string, unknown>
): Record<string, unknown> {
  return {
    id: jobId,
    operation: job.kind === 'import' ? 'project_import_psd' : 'project_export_target',
    input_state: job.inputState,
    status,
    terminal,
    progress: terminal ? 1 : 0.5,
    message: terminal ? 'Completed' : 'Running',
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
    ...(result === undefined ? {} : { result }),
    ...(error === undefined ? {} : { error })
  }
}

async function writeExportFiles(root: string, files: Record<string, Uint8Array>): Promise<void> {
  for (const [relativePath, bytes] of Object.entries(files)) {
    const target = join(root, relativePath)
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, bytes)
  }
}

/**
 * 进程内的 PSD2Live MCP 端点：只暴露 workspace_inspect/workspace_call 两个顶层工具，
 * 操作请求、作业封装与错误 envelope 按真实服务形状收窄测试。
 */
export async function startFakePsd2Live(options: FakePsd2LiveOptions = {}): Promise<FakePsd2Live> {
  const token = options.token ?? 'fake-psd2live-token'
  const exportFiles = options.exportFiles ?? {
    'model/model3.json': new TextEncoder().encode('{"Version":3}'),
    'model/texture_00.png': new Uint8Array([1, 2, 3, 4])
  }
  const calls: FakePsd2LiveCall[] = []
  const jobs = new Map<string, FakeJob>()
  const callWaiters: CallWaiter[] = []
  const crashListeners = new Set<() => void>()
  let importSequence = 0
  let exportSequence = 0
  let workspaceState = FAKE_PSD2LIVE_INITIAL_STATE
  let workspaceProjectId: string | null = null
  let crashed = false
  let closed = false

  const matchesWaiter = (call: FakePsd2LiveCall, name: string): boolean =>
    call.name === name || call.operation === name

  const notifyCall = (call: FakePsd2LiveCall): void => {
    for (const waiter of [...callWaiters]) {
      const matching = calls.filter((entry) => matchesWaiter(entry, waiter.name)).length
      if (matching < waiter.count) continue
      callWaiters.splice(callWaiters.indexOf(waiter), 1)
      waiter.resolve(call)
    }
  }

  const defaultOutcome = async (call: FakePsd2LiveCall): Promise<FakePsd2LiveOutcome> => {
    if (call.name === 'workspace_inspect') {
      return success('workspace_inspect', {
        scope: 'project',
        state: workspaceState,
        project_id: workspaceProjectId,
        loaded: workspaceProjectId !== null,
        busy: false,
        layers: workspaceProjectId === null ? 0 : 2
      })
    }
    if (call.name !== 'workspace_call') {
      return { kind: 'text', text: `unknown tool: ${call.name}`, isError: true }
    }
    const operation = call.operation
    const request = call.request
    if (operation === 'project_import_psd') {
      const extra = unknownFields(request, ['path', 'discard_unsaved', 'request_id', 'project_id', 'state'])
      if (extra !== null) return rejection('UNKNOWN_FIELD', `unknown field ${extra}`)
      if (typeof request['path'] !== 'string' || request['path'].length === 0) {
        return rejection('REQUEST_INVALID', 'path is required')
      }
      if (typeof request['request_id'] !== 'string' || request['request_id'].length === 0) {
        return rejection('REQUEST_INVALID', 'request_id is required')
      }
      if (typeof request['state'] !== 'string' || request['state'].length === 0) {
        return rejection('STATE_INVALID', 'state is required')
      }
      if (!(request['project_id'] === null || typeof request['project_id'] === 'string')) {
        return rejection('REQUEST_INVALID', 'project_id must be a string or null')
      }
      importSequence += 1
      const jobId = `import-job-${importSequence}`
      jobs.set(jobId, {
        kind: 'import',
        inputState: request['state'],
        outputDirectory: null,
        target: null
      })
      return success('project_import_psd', jobState(jobId, jobs.get(jobId)!, 'running', false))
    }
    if (operation === 'project_export_target') {
      const extra = unknownFields(request, ['request_id', 'state', 'target', 'output_directory', 'settings'])
      if (extra !== null) return rejection('UNKNOWN_FIELD', `unknown field ${extra}`)
      if (typeof request['request_id'] !== 'string' || request['request_id'].length === 0) {
        return rejection('REQUEST_INVALID', 'request_id is required')
      }
      if (typeof request['state'] !== 'string' || request['state'].length === 0) {
        return rejection('STATE_INVALID', 'state is required')
      }
      if (typeof request['target'] !== 'string' || request['target'].length === 0) {
        return rejection('TARGET_INVALID', 'target is required')
      }
      if (typeof request['output_directory'] !== 'string' || request['output_directory'].length === 0) {
        return rejection('REQUEST_INVALID', 'output_directory is required')
      }
      exportSequence += 1
      const jobId = `export-job-${exportSequence}`
      jobs.set(jobId, {
        kind: 'export',
        inputState: request['state'],
        outputDirectory: request['output_directory'],
        target: request['target']
      })
      return success('project_export_target', jobState(jobId, jobs.get(jobId)!, 'running', false))
    }
    if (operation === 'job_wait' || operation === 'job_get') {
      const extra = unknownFields(request, operation === 'job_wait' ? ['id', 'timeout_ms'] : ['id'])
      if (extra !== null) return rejection('UNKNOWN_FIELD', `unknown field ${extra}`)
      const jobId = request['id']
      const job = typeof jobId === 'string' ? jobs.get(jobId) : undefined
      if (typeof jobId !== 'string' || job === undefined) {
        return rejection('JOB_NOT_FOUND', 'job not found')
      }
      if (job.kind === 'import') {
        workspaceProjectId = 'project-fake'
        workspaceState = FAKE_PSD2LIVE_STATE
        return success(
          operation,
          jobState(jobId, job, 'completed', true, {
            project_id: 'project-fake',
            state: FAKE_PSD2LIVE_STATE,
            layers: ['mouth#0', 'eyes#1']
          })
        )
      }
      if (options.exportJobStatus === 'running') {
        return success(operation, jobState(jobId, job, 'running', false))
      }
      const outputDirectory = job.outputDirectory
      if (outputDirectory !== null) await writeExportFiles(outputDirectory, exportFiles)
      if (options.exportJobStatus === 'failed') {
        return success(
          operation,
          jobState(jobId, job, 'failed', true, undefined, {
            code: 'PSD2LIVE_EXPORT_FAILED',
            message: 'export failed'
          })
        )
      }
      return success(
        operation,
        jobState(jobId, job, 'completed', true, {
          state: workspaceState,
          target: job.target,
          directory: outputDirectory,
          files: Object.keys(exportFiles),
          losses: []
        })
      )
    }
    return rejection('UNKNOWN_OPERATION', `unknown operation: ${operation ?? 'missing'}`)
  }

  const mcpServer = new Server(
    { name: options.serverName ?? 'fake-psd2live', version: options.serverVersion ?? '3.4.0' },
    { capabilities: { tools: {} } }
  )
  mcpServer.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: FAKE_PSD2LIVE_TOOLS.map((name) => ({
      name,
      description: `fake ${name}`,
      inputSchema: { type: 'object' as const, properties: { request: { type: 'object' as const } } }
    }))
  }))
  mcpServer.setRequestHandler(CallToolRequestSchema, async (request) => {
    const args = isRecord(request.params.arguments) ? request.params.arguments : {}
    const operation =
      request.params.name === 'workspace_call' && typeof args['operation'] === 'string'
        ? args['operation']
        : null
    const call: FakePsd2LiveCall = {
      name: request.params.name,
      operation,
      request: requestOf(request.params)
    }
    calls.push(call)
    notifyCall(call)
    const override = await options.handleCall?.({
      call,
      jobKind: (jobId) => jobs.get(jobId)?.kind ?? null,
      exportDirectory: (jobId) => jobs.get(jobId)?.outputDirectory ?? null
    })
    const outcome = override ?? (await defaultOutcome(call))
    if (outcome.kind === 'hang') return await new Promise<never>(() => undefined)
    if (outcome.kind === 'crash') {
      await crash()
      return await new Promise<never>(() => undefined)
    }
    return toolResult(outcome)
  })

  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: () => randomUUID(),
    enableJsonResponse: true
  })
  await mcpServer.connect(transport)

  const httpServer = createServer((request, response) => {
    void (async () => {
      if (request.headers.authorization !== `Bearer ${token}`) {
        response.statusCode = 401
        response.setHeader('content-type', 'application/json')
        response.end('{"error":"unauthorized"}')
        return
      }
      try {
        await transport.handleRequest(request, response)
      } catch {
        if (!response.headersSent) {
          response.statusCode = 500
          response.end()
        }
      }
    })()
  })
  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', reject)
    httpServer.listen(0, '127.0.0.1', () => {
      httpServer.off('error', reject)
      resolve()
    })
  })
  const address = httpServer.address()
  if (address === null || typeof address === 'string') throw new Error('fake psd2live has no port')
  const url = `http://127.0.0.1:${address.port}/mcp`

  const crash = async (): Promise<void> => {
    if (crashed) return
    crashed = true
    for (const listener of crashListeners) listener()
    httpServer.closeAllConnections()
    await new Promise<void>((resolve) => {
      httpServer.close(() => resolve())
      setTimeout(resolve, 50)
    })
    await transport.close().catch(() => undefined)
  }

  const close = async (): Promise<void> => {
    if (closed) return
    closed = true
    await crash()
    await mcpServer.close().catch(() => undefined)
  }

  return {
    url,
    token,
    calls,
    close,
    crash,
    onCrash(listener) {
      crashListeners.add(listener)
    },
    waitForCall(nameOrOperation, count = 1) {
      const matching = calls.filter((entry) => matchesWaiter(entry, nameOrOperation))
      if (matching.length >= count) return Promise.resolve(matching[count - 1]!)
      return new Promise<FakePsd2LiveCall>((resolve) => {
        callWaiters.push({ name: nameOrOperation, count, resolve })
      })
    }
  }
}
