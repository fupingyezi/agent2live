import type Database from 'better-sqlite3'
import {
  hashCanonical,
  isId,
  newId,
  petMemoryDtoSchema,
  type CreatePetMemoryInput,
  type ListPetMemoriesQuery,
  type PatchPetMemoryInput,
  type PetMemoryDto,
  type PetMemoryListResult,
  type PetMemoryRetrieved
} from '@agent2live/contracts'
import { AppError } from '../../platform/errors'
import type { EventStore } from '../../platform/events/store'
import type { AuditService } from '../../platform/services/audit'
import type { Clock } from '../../platform/services/clock'
import { withEvents } from '../../platform/services/events-buffer'
import type { RequestIds } from '../../platform/services/request-ids'

interface MemoryRow {
  id: string
  space_id: string
  pet_id: string
  kind: PetMemoryDto['kind']
  content: string
  source_kind: PetMemoryDto['sourceKind']
  source_ref: string | null
  content_hash: string
  status: PetMemoryDto['status']
  importance: number
  confidence: number | null
  supersedes_id: string | null
  expires_at: number | null
  tombstoned_at: number | null
  created_at: number
  updated_at: number
  row_version: number
}

export interface MemorySearchBudget {
  fixed: number
  total: number
}

export interface PetMemoryServiceDeps {
  db: Database.Database
  clock: Clock
  events: EventStore
  audit: AuditService
}

function toDto(row: MemoryRow): PetMemoryDto {
  return petMemoryDtoSchema.parse({
    id: row.id,
    spaceId: row.space_id,
    kind: row.kind,
    content: row.content,
    sourceKind: row.source_kind,
    sourceRef: row.source_ref,
    status: row.status,
    importance: row.importance,
    confidence: row.confidence,
    supersedesId: row.supersedes_id,
    expiresAt: row.expires_at,
    tombstonedAt: row.tombstoned_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    rowVersion: row.row_version
  })
}

function toRetrieved(row: MemoryRow): PetMemoryRetrieved {
  return {
    itemId: row.id,
    content: row.content,
    sourceKind: row.source_kind,
    sourceRef: row.source_ref
  }
}

function ftsMatch(query: string): string | null {
  const tokens = query
    .trim()
    .split(/\s+/)
    .filter((token) => token.length > 0)
    .map((token) => `"${token.replace(/"/g, '""')}"`)
  return tokens.length === 0 ? null : tokens.join(' AND ')
}

/** 记忆空间由当前模型绑定提供；服务和路由都不创建第二份空间。 */
export class PetMemoryService {
  constructor(private readonly deps: PetMemoryServiceDeps) {}

  ensureSpace(petId: string): string {
    const row = this.deps.db
      .prepare(
        `select b.memory_space_id as space_id
         from runtime_bindings b
         join pets p on p.id = b.pet_id and p.model_type = b.model_type and p.model_id = b.model_id
         where b.pet_id = ?
         order by b.updated_at desc, b.id desc
         limit 1`
      )
      .get(petId) as { space_id: string } | undefined
    if (!row) throw new AppError('PET_MODEL_NOT_READY', { reason: 'pet has no runtime binding' })
    return row.space_id
  }

  list(petId: string, filter: ListPetMemoriesQuery): PetMemoryListResult {
    const spaceId = this.ensureSpace(petId)
    const where = ['m.space_id = @spaceId']
    const params: Record<string, string | number> = { spaceId, limit: filter.limit + 1 }
    if (filter.kind !== undefined) {
      where.push('m.kind = @kind')
      params.kind = filter.kind
    }
    if (filter.status !== undefined) {
      where.push('m.status = @status')
      params.status = filter.status
    } else {
      where.push("m.status <> 'deleted'")
    }
    if (filter.sourceKind !== undefined) {
      where.push('m.source_kind = @sourceKind')
      params.sourceKind = filter.sourceKind
    }
    const match = filter.search === undefined ? null : ftsMatch(filter.search)
    if (match !== null) {
      where.push('m.rowid in (select rowid from memory_fts where memory_fts match @match)')
      params.match = match
    }
    if (filter.cursor !== undefined) {
      const cursor = /^(\d+):(.+)$/.exec(filter.cursor)
      if (!cursor) throw new AppError('REQUEST_INVALID', { reason: 'invalid memory cursor' })
      where.push('(m.updated_at < @cursorAt or (m.updated_at = @cursorAt and m.id < @cursorId))')
      params.cursorAt = Number(cursor[1])
      params.cursorId = cursor[2] ?? ''
    }
    const rows = this.deps.db
      .prepare(
        `select m.*, s.pet_id as pet_id
         from memory_items m
         join memory_spaces s on s.id = m.space_id
         where ${where.join(' and ')}
         order by m.updated_at desc, m.id desc
         limit @limit`
      )
      .all(params) as MemoryRow[]
    const items = rows.slice(0, filter.limit).map(toDto)
    const last = items.at(-1)
    return {
      items,
      nextCursor: rows.length > filter.limit && last ? `${last.updatedAt}:${last.id}` : null
    }
  }

  createCandidate(petId: string, input: CreatePetMemoryInput, ids: RequestIds): PetMemoryDto {
    const spaceId = this.ensureSpace(petId)
    const contentHash = hashCanonical(input.content)
    const duplicate = this.findDuplicate(input.sourceRef ?? null, contentHash)
    if (duplicate) return toDto(duplicate)
    const id = newId('petMemory')
    const now = this.deps.clock.now()
    return withEvents(this.deps.db, this.deps.events, (events) => {
      this.deps.db
        .prepare(
          `insert into memory_items
           (id, space_id, kind, content, source_kind, source_ref, content_hash, status,
            importance, confidence, supersedes_id, expires_at, tombstoned_at,
            created_at, updated_at, row_version)
           values (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, null, null, null, ?, ?, 1)`
        )
        .run(
          id,
          spaceId,
          input.kind,
          input.content,
          input.sourceKind,
          input.sourceRef ?? null,
          contentHash,
          input.importance,
          input.confidence ?? null,
          now,
          now
        )
      events.append({
        type: 'pet.memory.created',
        scopeKind: 'pet',
        scopeId: petId,
        payload: { memoryId: id, spaceId, kind: input.kind, status: 'pending' },
        requestId: ids.requestId,
        traceId: ids.traceId
      })
      this.deps.audit.append({
        actor: { kind: 'local-user' },
        action: 'pet.memory.created',
        targetType: 'petMemory',
        targetId: id,
        outcome: 'success',
        requestId: ids.requestId,
        traceId: ids.traceId,
        metadata: { petId, spaceId, kind: input.kind, sourceKind: input.sourceKind }
      })
      return toDto(this.loadRequired(id))
    })
  }

  patch(id: string, input: PatchPetMemoryInput, ifMatch: number, ids: RequestIds): PetMemoryDto {
    const current = this.loadRequired(id)
    if (current.status === 'deleted') {
      throw new AppError('RESOURCE_NOT_FOUND', { resource: 'petMemory' })
    }
    this.assertVersion(current, ifMatch)
    const nextContent = input.content ?? current.content
    const nextHash = input.content === undefined ? current.content_hash : hashCanonical(nextContent)
    const duplicate =
      input.content === undefined ? null : this.findDuplicate(current.source_ref, nextHash, id)
    if (duplicate) throw new AppError('REQUEST_INVALID', { reason: 'duplicate memory content' })
    const nextStatus = input.status ?? current.status
    const now = this.deps.clock.now()
    return withEvents(this.deps.db, this.deps.events, (events) => {
      this.deps.db
        .prepare(
          `update memory_items
           set content = ?, content_hash = ?, status = ?, importance = ?,
               tombstoned_at = ?, updated_at = ?, row_version = row_version + 1
           where id = ? and row_version = ?`
        )
        .run(
          nextContent,
          nextHash,
          nextStatus,
          input.importance ?? current.importance,
          nextStatus === 'deleted' ? now : current.tombstoned_at,
          now,
          id,
          ifMatch
        )
      events.append({
        type: nextStatus === 'deleted' ? 'pet.memory.deleted' : 'pet.memory.updated',
        scopeKind: 'pet',
        scopeId: current.pet_id,
        payload: {
          memoryId: id,
          spaceId: current.space_id,
          from: current.status,
          to: nextStatus
        },
        requestId: ids.requestId,
        traceId: ids.traceId
      })
      this.deps.audit.append({
        actor: { kind: 'local-user' },
        action: nextStatus === 'deleted' ? 'pet.memory.deleted' : 'pet.memory.updated',
        targetType: 'petMemory',
        targetId: id,
        outcome: 'success',
        requestId: ids.requestId,
        traceId: ids.traceId,
        metadata: { petId: current.pet_id, from: current.status, to: nextStatus }
      })
      return toDto(this.loadRequired(id))
    })
  }

  remove(id: string, ifMatch: number, ids: RequestIds): PetMemoryDto {
    return this.patch(id, { status: 'deleted' }, ifMatch, ids)
  }

  search(spaceId: string, query: string, budget: MemorySearchBudget): PetMemoryRetrieved[] {
    const match = ftsMatch(query)
    const now = this.deps.clock.now()
    try {
      const fixed = this.deps.db
        .prepare(
          `select m.*, s.pet_id as pet_id
           from memory_items m
           join memory_spaces s on s.id = m.space_id
           where m.space_id = ? and m.status = 'active' and m.importance >= 4
             and (m.expires_at is null or m.expires_at > ?)
           order by m.importance desc, m.updated_at desc, m.id desc
           limit ?`
        )
        .all(spaceId, now, budget.fixed) as MemoryRow[]
      const matched =
        match === null
          ? []
          : (this.deps.db
              .prepare(
                `select m.*, s.pet_id as pet_id
                 from memory_fts
                 join memory_items m on m.rowid = memory_fts.rowid
                 join memory_spaces s on s.id = m.space_id
                 where memory_fts match ? and m.space_id = ?
                   and m.status in ('pending', 'active')
                   and (m.expires_at is null or m.expires_at > ?)
                 order by bm25(memory_fts, 1.0, 0.2, 0.2) asc,
                          m.importance desc, m.updated_at desc, m.id desc
                 limit ?`
              )
              .all(match, spaceId, now, budget.total) as MemoryRow[])
      const seen = new Set<string>()
      const result: PetMemoryRetrieved[] = []
      for (const row of [...fixed, ...matched]) {
        if (seen.has(row.id)) continue
        seen.add(row.id)
        result.push(toRetrieved(row))
        if (result.length >= budget.total) break
      }
      return result
    } catch (error) {
      const reason = error instanceof Error ? error.message : 'unknown memory search failure'
      throw new AppError('PET_MEMORY_SEARCH_UNAVAILABLE', { reason: reason.slice(0, 200) })
    }
  }

  private loadRequired(id: string): MemoryRow {
    if (!isId('petMemory', id)) throw new AppError('RESOURCE_NOT_FOUND', { resource: 'petMemory' })
    const row = this.deps.db
      .prepare(
        `select m.*, s.pet_id as pet_id
         from memory_items m
         join memory_spaces s on s.id = m.space_id
         where m.id = ?`
      )
      .get(id) as MemoryRow | undefined
    if (!row) throw new AppError('RESOURCE_NOT_FOUND', { resource: 'petMemory' })
    return row
  }

  private findDuplicate(sourceRef: string | null, contentHash: string, excludeId?: string): MemoryRow | null {
    if (sourceRef === null) return null
    const row = this.deps.db
      .prepare(
        `select m.*, s.pet_id as pet_id
         from memory_items m
         join memory_spaces s on s.id = m.space_id
         where m.source_ref = ? and m.content_hash = ? and m.status <> 'deleted'
           and (? is null or m.id <> ?)
         limit 1`
      )
      .get(sourceRef, contentHash, excludeId ?? null, excludeId ?? null) as MemoryRow | undefined
    return row ?? null
  }

  private assertVersion(row: MemoryRow, expected: number): void {
    if (row.row_version !== expected) {
      throw new AppError('ROW_VERSION_CONFLICT', { expected, actual: row.row_version })
    }
  }
}
