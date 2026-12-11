import type Database from 'better-sqlite3'
import { spawnSync } from 'node:child_process'
import {
  externalAgentDtoSchema,
  updateExternalAgentInputSchema,
  type AgentListItem,
  type BuiltinAgentDto,
  type ExternalAgentApp,
  type ExternalAgentControlChannel,
  type ExternalAgentDto,
  type PermissionCapability,
  type PermissionOverrides,
  type UpdateExternalAgentInput
} from '@agent2live/contracts'
import { AppError } from '../../platform/errors'
import type { Clock } from '../../platform/services/clock'

export interface ExternalAgentProbeResult {
  installed: boolean
  running: boolean
  version: string | null
  protocolCompatible: boolean
  controlChannels: readonly ExternalAgentControlChannel[]
}

export interface ExternalAgentProbe {
  app: ExternalAgentApp
  detect(): Promise<ExternalAgentProbeResult>
}

export interface ExternalAgentService {
  list(): Promise<ExternalAgentDto[]>
  listAgents(): Promise<AgentListItem[]>
  get(id: string): Promise<ExternalAgentDto>
  update(id: string, input: UpdateExternalAgentInput, expectedRowVersion: number): Promise<ExternalAgentDto>
  detect(id: string): Promise<ExternalAgentDto>
  test(id: string): Promise<ExternalAgentDto>
}

export interface ExternalAgentServiceOptions {
  db: Database.Database
  clock: Clock
  probes?: Partial<Record<ExternalAgentApp, ExternalAgentProbe>>
  builtinAgents?: readonly BuiltinAgentDto[]
}

interface ExternalAgentRow {
  id: string
  app: ExternalAgentApp
  name: string
  version: string | null
  detection_status: 'not_detected' | 'detected'
  process_status: 'stopped' | 'running' | 'unavailable'
  connection_status: 'disconnected' | 'monitor_only' | 'connected' | 'incompatible' | 'error'
  control_channels_json: string
  allowed_workspaces_json: string
  permissions_json: string
  monitor_enabled: number
  query_forward_enabled: number
  summary_enabled: number
  enabled: number
  row_version: number
  checked_at: number | null
}

function parseJson<T>(value: string, fallback: T): T {
  try {
    return JSON.parse(value) as T
  } catch {
    return fallback
  }
}

function rowToDto(row: ExternalAgentRow): ExternalAgentDto {
  return externalAgentDtoSchema.parse({
    id: row.id,
    source: 'external',
    app: row.app,
    name: row.name,
    version: row.version,
    detectionStatus: row.detection_status,
    processStatus: row.process_status,
    connectionStatus: row.connection_status,
    controlChannels: parseJson(row.control_channels_json, []),
    allowedWorkspaces: parseJson(row.allowed_workspaces_json, []),
    permissionOverrides: parseJson(row.permissions_json, {}),
    monitorEnabled: row.monitor_enabled === 1,
    queryForwardEnabled: row.query_forward_enabled === 1,
    summaryEnabled: row.summary_enabled === 1,
    enabled: row.enabled === 1,
    rowVersion: row.row_version,
    checkedAt: row.checked_at
  })
}

const DECISION_RANK = { allow: 1, ask: 2, deny: 3 } as const

function createCommandProbe(app: ExternalAgentApp): ExternalAgentProbe {
  return {
    app,
    async detect() {
      const executable = app === 'claude' ? 'claude' : 'codex'
      const versionResult = spawnSync(executable, ['--version'], {
        encoding: 'utf8',
        timeout: 5_000,
        maxBuffer: 64 * 1024
      })
      const installed = !versionResult.error && versionResult.status === 0
      const processResult = spawnSync('pgrep', ['-x', executable], {
        encoding: 'utf8',
        timeout: 5_000,
        maxBuffer: 64 * 1024
      })
      const running = installed && processResult.status === 0
      const version = installed
        ? versionResult.stdout.trim().split(/\s+/).at(-1)?.slice(0, 128) || null
        : null
      return {
        installed,
        running,
        version,
        protocolCompatible: false,
        controlChannels: []
      }
    }
  }
}

export function createExternalAgentService(options: ExternalAgentServiceOptions): ExternalAgentService {
  const { db, clock } = options
  const builtinAgents = options.builtinAgents ?? []
  const probes: Record<ExternalAgentApp, ExternalAgentProbe> = {
    claude: options.probes?.claude ?? createCommandProbe('claude'),
    codex: options.probes?.codex ?? createCommandProbe('codex')
  }

  function row(id: string): ExternalAgentRow {
    const found = db.prepare('select * from external_agents where id = ?').get(id) as
      | ExternalAgentRow
      | undefined
    if (!found) throw new AppError('RESOURCE_NOT_FOUND', { resource: 'external-agent' })
    return found
  }

  async function list(): Promise<ExternalAgentDto[]> {
    return (db.prepare('select * from external_agents order by app asc').all() as ExternalAgentRow[]).map(
      rowToDto
    )
  }

  async function get(id: string): Promise<ExternalAgentDto> {
    return rowToDto(row(id))
  }

  function assertOverridesNarrow(overrides: PermissionOverrides): void {
    const policies = db.prepare('select capability, decision from permission_policies').all() as Array<{
      capability: PermissionCapability
      decision: keyof typeof DECISION_RANK
    }>
    for (const policy of policies) {
      const override = overrides[policy.capability]
      if (
        override !== undefined &&
        DECISION_RANK[override as keyof typeof DECISION_RANK] < DECISION_RANK[policy.decision]
      ) {
        throw new AppError('REQUEST_INVALID', { reason: 'permission_override_widens_global_policy' })
      }
    }
  }

  async function update(
    id: string,
    input: UpdateExternalAgentInput,
    expectedRowVersion: number
  ): Promise<ExternalAgentDto> {
    const parsedInput = updateExternalAgentInputSchema.safeParse(input)
    if (!parsedInput.success) {
      throw new AppError('REQUEST_INVALID', { reason: 'invalid_external_agent_patch' })
    }
    const current = row(id)
    if (current.row_version !== expectedRowVersion) {
      throw new AppError('RESOURCE_STALE', {
        expected: String(expectedRowVersion),
        actual: String(current.row_version)
      })
    }
    const patch = parsedInput.data
    const channels = parseJson<ExternalAgentControlChannel[]>(current.control_channels_json, [])
    const queryForwardEnabled = patch.queryForwardEnabled ?? current.query_forward_enabled === 1
    const enabled = patch.enabled ?? current.enabled === 1
    if (queryForwardEnabled && (!channels.includes('query') || current.connection_status !== 'connected')) {
      throw new AppError('EXTERNAL_AGENT_NOT_CONNECTED')
    }
    if (
      enabled &&
      (current.process_status !== 'running' ||
        (current.connection_status !== 'monitor_only' && current.connection_status !== 'connected'))
    ) {
      throw new AppError('EXTERNAL_AGENT_NOT_CONNECTED')
    }
    if (patch.permissionOverrides) {
      assertOverridesNarrow(patch.permissionOverrides)
    }
    db.prepare(
      `update external_agents set
         name = coalesce(?, name),
         allowed_workspaces_json = coalesce(?, allowed_workspaces_json),
         permissions_json = coalesce(?, permissions_json),
         monitor_enabled = coalesce(?, monitor_enabled),
         query_forward_enabled = coalesce(?, query_forward_enabled),
         summary_enabled = coalesce(?, summary_enabled),
         enabled = coalesce(?, enabled),
         row_version = row_version + 1,
         updated_at = ?
       where id = ? and row_version = ?`
    ).run(
      patch.name ?? null,
      patch.allowedWorkspaces === undefined ? null : JSON.stringify(patch.allowedWorkspaces),
      patch.permissionOverrides === undefined ? null : JSON.stringify(patch.permissionOverrides),
      patch.monitorEnabled === undefined ? null : patch.monitorEnabled ? 1 : 0,
      patch.queryForwardEnabled === undefined ? null : patch.queryForwardEnabled ? 1 : 0,
      patch.summaryEnabled === undefined ? null : patch.summaryEnabled ? 1 : 0,
      patch.enabled === undefined ? null : patch.enabled ? 1 : 0,
      clock.now(),
      id,
      expectedRowVersion
    )
    return get(id)
  }

  async function detect(id: string): Promise<ExternalAgentDto> {
    const current = row(id)
    const result = await probes[current.app].detect()
    const detectionStatus = result.installed ? 'detected' : 'not_detected'
    const processStatus = !result.installed ? 'stopped' : result.running ? 'running' : 'stopped'
    const connectionStatus = !result.running
      ? 'disconnected'
      : !result.protocolCompatible
        ? 'incompatible'
        : result.controlChannels.includes('query')
          ? 'connected'
          : result.controlChannels.includes('monitor')
            ? 'monitor_only'
            : 'disconnected'
    const controlChannels = [...new Set(result.controlChannels)]
    const monitorEnabled = current.monitor_enabled === 1 && controlChannels.includes('monitor')
    const queryForwardEnabled =
      current.query_forward_enabled === 1 &&
      connectionStatus === 'connected' &&
      controlChannels.includes('query')
    const enabled =
      current.enabled === 1 &&
      processStatus === 'running' &&
      (connectionStatus === 'monitor_only' || connectionStatus === 'connected')
    db.prepare(
      `update external_agents set
         version = ?, detection_status = ?, process_status = ?, connection_status = ?,
         control_channels_json = ?, monitor_enabled = ?, query_forward_enabled = ?, enabled = ?,
         checked_at = ?, row_version = row_version + 1, updated_at = ?
       where id = ?`
    ).run(
      result.version,
      detectionStatus,
      processStatus,
      connectionStatus,
      JSON.stringify(controlChannels),
      monitorEnabled ? 1 : 0,
      queryForwardEnabled ? 1 : 0,
      enabled ? 1 : 0,
      clock.now(),
      clock.now(),
      id
    )
    return get(id)
  }

  async function test(id: string): Promise<ExternalAgentDto> {
    const detected = await detect(id)
    if (detected.detectionStatus === 'not_detected') {
      throw new AppError('EXTERNAL_AGENT_NOT_DETECTED')
    }
    if (
      detected.processStatus !== 'running' ||
      !['monitor_only', 'connected'].includes(detected.connectionStatus)
    ) {
      throw new AppError('EXTERNAL_AGENT_NOT_CONNECTED')
    }
    return detected
  }

  return {
    list,
    async listAgents() {
      return [...builtinAgents, ...(await list())]
    },
    get,
    update,
    detect,
    test
  }
}
