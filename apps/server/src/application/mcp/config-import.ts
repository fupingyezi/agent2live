import { AppError } from '../../platform/errors'
import {
  normalizeMcpServerId,
  type McpServerConfig,
  type McpTransport
} from './server-config'

export interface McpImportIssue {
  path: string
  code: string
  message: string
}

export interface McpImportCandidate {
  candidateId: string
  suggestedId: string
  name: string
  transport: McpTransport
  config: McpServerConfig
  warnings: string[]
}

export interface McpImportResult {
  candidates: McpImportCandidate[]
  issues: McpImportIssue[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function stringRecord(value: unknown): Record<string, string> | null {
  if (value === undefined) return {}
  if (!isRecord(value)) return null
  const result: Record<string, string> = {}
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry !== 'string') return null
    result[key] = entry
  }
  return result
}

function stringArray(value: unknown): string[] | null {
  if (value === undefined) return []
  if (!Array.isArray(value) || !value.every((entry) => typeof entry === 'string')) return null
  return [...value]
}

function normalizeTransport(value: Record<string, unknown>): McpTransport | null {
  const declared = typeof value.type === 'string' ? value.type.trim().toLowerCase() : ''
  if (declared === 'sse') return 'sse'
  if (
    declared === 'http' ||
    declared === 'streamable-http' ||
    declared === 'streamable_http' ||
    declared === 'streamablehttp'
  ) {
    return 'http'
  }
  if (declared === 'stdio') return 'stdio'
  if (declared.length > 0) return null
  if (typeof value.command === 'string') return 'stdio'
  if (typeof value.url === 'string') return 'http'
  return null
}

function issue(path: string, code: string, message: string): McpImportIssue {
  return { path, code, message }
}

function configOf(
  value: Record<string, unknown>,
  path: string,
  name: string
): { candidate?: McpImportCandidate; issue?: McpImportIssue } {
  const suggestedId = normalizeMcpServerId(
    typeof value.id === 'string' && value.id.trim().length > 0 ? value.id : name
  )
  const transport = normalizeTransport(value)
  if (transport === null) {
    return {
      issue: issue(`${path}.type`, 'unsupported_transport', 'transport must be stdio, http, or sse')
    }
  }
  const timeoutMs =
    typeof value.timeoutMs === 'number' && Number.isInteger(value.timeoutMs) && value.timeoutMs > 0
      ? value.timeoutMs
      : undefined

  if (transport === 'stdio') {
    const command = typeof value.command === 'string' ? value.command.trim() : ''
    const args = stringArray(value.args)
    const env = stringRecord(value.env)
    if (command.length === 0 || args === null || env === null) {
      return {
        issue: issue(path, 'invalid_stdio_config', 'stdio requires command, string args, and string env')
      }
    }
    return {
      candidate: {
        candidateId: suggestedId,
        suggestedId,
        name,
        transport,
        config: {
          id: suggestedId,
          transport,
          command,
          args,
          env,
          ...(timeoutMs === undefined ? {} : { timeoutMs })
        },
        warnings: []
      }
    }
  }

  const rawUrl = typeof value.url === 'string' ? value.url.trim() : ''
  const headers = stringRecord(value.headers)
  if (rawUrl.length === 0 || headers === null) {
    return {
      issue: issue(path, 'invalid_http_config', 'HTTP and SSE require url and string headers')
    }
  }
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    return { issue: issue(`${path}.url`, 'invalid_url', 'url must be absolute') }
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return { issue: issue(`${path}.url`, 'invalid_url_scheme', 'url must use HTTP or HTTPS') }
  }
  return {
    candidate: {
      candidateId: suggestedId,
      suggestedId,
      name,
      transport,
      config: {
        id: suggestedId,
        transport,
        url: parsed.toString(),
        headers,
        ...(timeoutMs === undefined ? {} : { timeoutMs })
      },
      warnings: []
    }
  }
}

function addCandidate(
  result: McpImportResult,
  seen: Set<string>,
  value: Record<string, unknown>,
  path: string,
  fallbackName: string
): void {
  const name =
    typeof value.name === 'string' && value.name.trim().length > 0
      ? value.name.trim()
      : fallbackName
  const normalized = configOf(value, path, name)
  if (normalized.issue) {
    result.issues.push(normalized.issue)
    return
  }
  const candidate = normalized.candidate!
  if (seen.has(candidate.suggestedId)) {
    result.issues.push(issue(`${path}.id`, 'duplicate_id', 'server id is duplicated in this import'))
    return
  }
  seen.add(candidate.suggestedId)
  result.candidates.push(candidate)
}

export function normalizeMcpImport(input: unknown): McpImportResult {
  const result: McpImportResult = { candidates: [], issues: [] }
  if (typeof input === 'string') {
    throw new AppError('MCP_IMPORT_INVALID', { reason: 'JSON expected' })
  }
  const seen = new Set<string>()
  if (Array.isArray(input)) {
    input.forEach((entry, index) => {
      if (!isRecord(entry)) {
        result.issues.push(issue(String(index), 'invalid_server', 'server must be an object'))
        return
      }
      const fallback =
        typeof entry.id === 'string'
          ? entry.id
          : typeof entry.name === 'string'
            ? entry.name
            : `server-${index + 1}`
      addCandidate(result, seen, entry, String(index), fallback)
    })
    return result
  }
  if (!isRecord(input)) {
    throw new AppError('MCP_IMPORT_INVALID', { reason: 'object expected' })
  }
  const collection = input.mcpServers ?? input.servers
  if (collection !== undefined) {
    if (!isRecord(collection)) {
      throw new AppError('MCP_IMPORT_INVALID', { reason: 'server collection must be an object' })
    }
    for (const [name, value] of Object.entries(collection)) {
      if (!isRecord(value)) {
        result.issues.push(issue(name, 'invalid_server', 'server must be an object'))
        continue
      }
      addCandidate(result, seen, value, name, name)
    }
    return result
  }
  if (typeof input.command === 'string' || typeof input.url === 'string' || typeof input.type === 'string') {
    const fallback =
      typeof input.id === 'string'
        ? input.id
        : typeof input.name === 'string'
          ? input.name
          : 'mcp-server'
    addCandidate(result, seen, input, 'server', fallback)
    return result
  }
  throw new AppError('MCP_IMPORT_INVALID', { reason: 'unsupported shape' })
}
