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

export const FAKE_PSD2LIVE_TOOLS = [
  'project_import_psd',
  'project_export_target',
  'job_wait',
  'job_get',
  'rig.read_state',
  'rig.preview_proposals'
] as const

export type FakePsd2LiveTool = (typeof FAKE_PSD2LIVE_TOOLS)[number]

/** 导入工作区在真实 PSD2Live 中是不透明字符串；导出必须原样回传。 */
export const FAKE_PSD2LIVE_STATE = JSON.stringify({
  schema: 'psd2live-state/1',
  projectId: 'project-fake'
})

export interface FakePsd2LiveCall {
  name: string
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
  waitForCall(name: string, count?: number): Promise<FakePsd2LiveCall>
}

interface CallWaiter {
  name: string
  count: number
  resolve: (call: FakePsd2LiveCall) => void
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

async function writeExportFiles(root: string, files: Record<string, Uint8Array>): Promise<void> {
  for (const [relativePath, bytes] of Object.entries(files)) {
    const target = join(root, relativePath)
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, bytes)
  }
}

/**
 * 进程内的 PSD2Live MCP 端点：真实的 Streamable HTTP 传输让测试覆盖鉴权、
 * 会话与连接中断，而不依赖外部二进制或固定端口。
 */
export async function startFakePsd2Live(options: FakePsd2LiveOptions = {}): Promise<FakePsd2Live> {
  const token = options.token ?? 'fake-psd2live-token'
  const exportFiles = options.exportFiles ?? {
    'model/model3.json': new TextEncoder().encode('{"Version":3}'),
    'model/texture_00.png': new Uint8Array([1, 2, 3, 4])
  }
  const calls: FakePsd2LiveCall[] = []
  const jobKinds = new Map<string, 'import' | 'export'>()
  const exportDirectories = new Map<string, string>()
  const callWaiters: CallWaiter[] = []
  const crashListeners = new Set<() => void>()
  let importSequence = 0
  let exportSequence = 0
  let crashed = false
  let closed = false

  const notifyCall = (call: FakePsd2LiveCall): void => {
    for (const waiter of [...callWaiters]) {
      const matching = calls.filter((entry) => entry.name === waiter.name).length
      if (matching < waiter.count) continue
      callWaiters.splice(callWaiters.indexOf(waiter), 1)
      waiter.resolve(call)
    }
  }

  const defaultOutcome = async (call: FakePsd2LiveCall): Promise<FakePsd2LiveOutcome> => {
    switch (call.name) {
      case 'project_import_psd': {
        importSequence += 1
        const jobId = `import-job-${importSequence}`
        jobKinds.set(jobId, 'import')
        return { kind: 'payload', payload: { id: jobId } }
      }
      case 'project_export_target': {
        const state = call.request['state']
        const target = call.request['target']
        if (typeof state !== 'string' || state.length === 0) {
          return { kind: 'payload', payload: { ok: false, error: { code: 'STATE_INVALID' } } }
        }
        if (typeof target !== 'string' || target.length === 0) {
          return { kind: 'payload', payload: { ok: false, error: { code: 'TARGET_INVALID' } } }
        }
        exportSequence += 1
        const jobId = `export-job-${exportSequence}`
        jobKinds.set(jobId, 'export')
        const outputDirectory = call.request['output_directory']
        if (typeof outputDirectory === 'string') exportDirectories.set(jobId, outputDirectory)
        return { kind: 'payload', payload: { id: jobId } }
      }
      case 'job_wait':
      case 'job_get': {
        const jobId = String(call.request['job_id'] ?? call.request['jobId'] ?? '')
        const kind = jobKinds.get(jobId)
        if (kind === undefined) {
          return { kind: 'payload', payload: { status: 'failed', error: { code: 'JOB_NOT_FOUND' } } }
        }
        if (kind === 'export' && options.exportJobStatus === 'running') {
          return { kind: 'payload', payload: { status: 'running' } }
        }
        if (kind === 'export') {
          const outputDirectory = exportDirectories.get(jobId)
          if (outputDirectory !== undefined) await writeExportFiles(outputDirectory, exportFiles)
          if (options.exportJobStatus === 'failed') {
            return {
              kind: 'payload',
              payload: { status: 'failed', error: { code: 'PSD2LIVE_EXPORT_FAILED' } }
            }
          }
          return {
            kind: 'payload',
            payload: { status: 'succeeded', result: { files: Object.keys(exportFiles) } }
          }
        }
        return {
          kind: 'payload',
          payload: {
            status: 'succeeded',
            result: {
              project_id: 'project-fake',
              state: FAKE_PSD2LIVE_STATE,
              layers: { count: 2 }
            }
          }
        }
      }
      case 'rig.read_state':
        return {
          kind: 'payload',
          payload: { project_id: 'project-fake', state: FAKE_PSD2LIVE_STATE }
        }
      case 'rig.preview_proposals':
        return { kind: 'payload', payload: { proposals: [] } }
      default:
        return { kind: 'text', text: `unknown tool: ${call.name}`, isError: true }
    }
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
    const call: FakePsd2LiveCall = {
      name: request.params.name,
      request: requestOf(request.params)
    }
    calls.push(call)
    notifyCall(call)
    const override = await options.handleCall?.({
      call,
      jobKind: (jobId) => jobKinds.get(jobId) ?? null,
      exportDirectory: (jobId) => exportDirectories.get(jobId) ?? null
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
    waitForCall(name, count = 1) {
      const matching = calls.filter((entry) => entry.name === name)
      if (matching.length >= count) return Promise.resolve(matching[count - 1]!)
      return new Promise<FakePsd2LiveCall>((resolve) => {
        callWaiters.push({ name, count, resolve })
      })
    }
  }
}
