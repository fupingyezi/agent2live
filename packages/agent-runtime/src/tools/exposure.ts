import { hashCanonical } from '@agent2live/contracts'
import { estimateToolTokens } from '../context/tool-budget'
import type { ProviderToolSpec, ToolTokenEstimator } from '../ports/provider'
import { toolSpecOf, type ToolSpecification } from './definition'
import type { ToolRegistry } from './registry'
import {
  createToolSearch,
  readToolSearchResult,
  TOOL_SEARCH_ID,
  type ToolIdentity,
  type ToolSearchResult
} from './search'

interface CatalogEntry {
  identity: ToolIdentity
  spec: ProviderToolSpec
  deferred: boolean
}

export interface RecoveredToolExposure {
  catalog: ToolIdentity[] | null
  selected: ToolIdentity[]
}

function entryOf(tool: ToolSpecification<unknown, unknown>): CatalogEntry {
  const spec = toolSpecOf(tool)
  return {
    spec,
    identity: { name: spec.name, version: tool.version, schemaHash: hashCanonical(spec) },
    deferred: tool.exposure === 'deferred'
  }
}

function sameIdentity(a: ToolIdentity, b: ToolIdentity): boolean {
  return a.name === b.name && a.version === b.version && a.schemaHash === b.schemaHash
}

function sourceOf(name: string): 'mcp' | 'custom' | 'extension' {
  if (name.startsWith('mcp.')) return 'mcp'
  if (name.startsWith('custom.')) return 'custom'
  return 'extension'
}

function matchesQuery(entry: CatalogEntry, query: string): boolean {
  const text = `${entry.spec.name} ${entry.spec.description}`.toLowerCase()
  return query
    .toLowerCase()
    .split(/\s+/u)
    .every((word) => text.includes(word))
}

function findMatches(entries: CatalogEntry[], query: string): CatalogEntry[] {
  const exact = entries.find((entry) => entry.spec.name.toLowerCase() === query.toLowerCase())
  if (exact) return [exact]
  return entries.filter((entry) => matchesQuery(entry, query)).slice(0, 5)
}

/** 已授权目录在 run 内冻结；每步只重新检查停用状态，不接受中途新增或改版的工具。 */
class ToolExposure {
  readonly catalog: ToolIdentity[]
  readonly hasDeferred: boolean
  private readonly approved: CatalogEntry[]
  private readonly selected = new Set<string>()
  private searchSpec: ProviderToolSpec | null = null
  private pending: CatalogEntry[] = []
  private stepSpecs: ProviderToolSpec[] = []
  private capacity = 0

  constructor(
    private readonly registry: ToolRegistry,
    allowed: readonly string[],
    recovered?: RecoveredToolExposure,
    private readonly modelEstimate?: ToolTokenEstimator
  ) {
    const entries = registry
      .listFor([...new Set(allowed)])
      .filter((tool) => tool.id !== TOOL_SEARCH_ID)
      .map(entryOf)
    this.catalog = recovered?.catalog ?? entries.map((entry) => entry.identity)
    const byName = new Map(this.catalog.map((identity) => [identity.name, identity]))
    this.approved = entries.filter((entry) => {
      const identity = byName.get(entry.spec.name)
      return identity !== undefined && sameIdentity(identity, entry.identity)
    })
    this.hasDeferred = this.approved.some((entry) => entry.deferred)
    for (const entry of this.approved) {
      if (recovered?.selected.some((identity) => sameIdentity(identity, entry.identity)))
        this.selected.add(entry.spec.name)
    }
  }

  private active() {
    const live = new Set(
      this.registry.listFor(this.approved.map((entry) => entry.spec.name)).map((tool) => tool.id)
    )
    return this.approved.filter((entry) => live.has(entry.spec.name))
  }

  private search(query: string): ToolSearchResult {
    const enabled = new Set(this.active().map((entry) => entry.spec.name))
    const candidates = findMatches(
      this.pending.filter((entry) => enabled.has(entry.spec.name)),
      query
    )
    const matches: ToolSearchResult['matches'] = []
    const unavailable: string[] = []
    const proposed = [...this.stepSpecs]
    for (const entry of candidates) {
      if (this.estimateTokens([...proposed, entry.spec]) > this.capacity) {
        unavailable.push(entry.spec.name)
        continue
      }
      proposed.push(entry.spec)
      matches.push({
        ...entry.identity,
        description: entry.spec.description.slice(0, 120),
        source: sourceOf(entry.spec.name)
      })
    }
    return {
      matches,
      unavailable,
      message:
        matches.length > 0
          ? '命中工具将在下一步按预算装入。'
          : unavailable.length > 0
            ? '命中工具的完整参数定义无法放入当前预算，请勿重复查询。'
            : '没有匹配的未装入工具。'
    }
  }

  private ensureSearchSpec(): ProviderToolSpec | null {
    if (!this.searchSpec) {
      this.registry.register(createToolSearch((query) => this.search(query)))
      this.searchSpec = toolSpecOf(this.registry.resolve(TOOL_SEARCH_ID)!)
    }
    return this.registry.listFor([TOOL_SEARCH_ID]).length > 0 ? this.searchSpec : null
  }

  estimateTokens(tools: readonly ProviderToolSpec[]): number {
    return estimateToolTokens(tools, this.modelEstimate)
  }

  select(availableTokens: number): ProviderToolSpec[] {
    this.capacity = Math.max(0, availableTokens)
    const current = this.active()
    const full = current.map((entry) => entry.spec)
    this.pending = []
    if (!current.some((entry) => entry.deferred) || this.estimateTokens(full) <= this.capacity) {
      this.stepSpecs = full
      return full
    }
    const search = this.ensureSearchSpec()
    if (!search) {
      // 宿主拒绝搜索入口时保留原清单；总预算不足则由现有装配路径明确失败。
      this.stepSpecs = full
      return full
    }
    this.stepSpecs = [...current.filter((entry) => !entry.deferred).map((entry) => entry.spec), search]
    for (const entry of current.filter((item) => item.deferred)) {
      if (
        this.selected.has(entry.spec.name) &&
        this.estimateTokens([...this.stepSpecs, entry.spec]) <= this.capacity
      ) {
        this.stepSpecs.push(entry.spec)
      } else {
        this.pending.push(entry)
      }
    }
    if (this.pending.length === 0)
      this.stepSpecs = this.stepSpecs.filter((tool) => tool.name !== TOOL_SEARCH_ID)
    return [...this.stepSpecs]
  }

  record(name: string, value: unknown) {
    if (name !== TOOL_SEARCH_ID) return
    const result = readToolSearchResult(value)
    for (const match of result?.matches ?? []) {
      if (this.pending.some((entry) => sameIdentity(entry.identity, match))) this.selected.add(match.name)
    }
  }

  deferredCount() {
    return this.pending.length
  }
}

export function createToolExposure(
  registry: ToolRegistry,
  allowed: readonly string[],
  recovered?: RecoveredToolExposure,
  modelEstimate?: ToolTokenEstimator
) {
  return new ToolExposure(registry, allowed, recovered, modelEstimate)
}
