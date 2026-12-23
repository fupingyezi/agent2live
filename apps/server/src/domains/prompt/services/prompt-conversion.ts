import type Database from 'better-sqlite3'
import { hashCanonical, promptSpecSchema, type PromptSpecV2 } from '@agent2live/contracts'
import { deriveFullPrompt } from '../engine/full-prompt'
import { specContentHash } from '../engine/compile'

const PROMPT_VERSION_NO_UPDATE_TRIGGER = `CREATE TRIGGER trg_prompt_versions_no_update
BEFORE UPDATE ON prompt_versions
BEGIN SELECT RAISE(ABORT, 'PROMPT_VERSION_IMMUTABLE'); END;`

export type PromptConversionSkipReason = 'state_invalid' | 'read_result_mismatch'

export interface PromptConversionSkip {
  kind: 'version' | 'draft'
  id: string
  reason: PromptConversionSkipReason
}

export interface PromptConversionReport {
  mode: 'preflight' | 'apply'
  /** 写回派生正文的提示词版本数。 */
  versions: number
  /** 写回派生正文的草稿数。 */
  drafts: number
  /** 已带正文（手写或此前派生）的行数。 */
  storedBodies: number
  /** 没有正文也没有正向块的行数。 */
  emptyBlocks: number
  /** 由块派生正文的行数。 */
  derivedBodies: number
  /** 转换后严格读取结果与旧读取补全一致的版本数。 */
  versionReads: number
  /** 引用已转换版本的 prompt fork 引用数。 */
  forks: number
  skipped: PromptConversionSkip[]
}

interface RowUpdate {
  id: string
  json: string
  contentHash: string
}

interface PlannedRow {
  json: string
  contentHash: string
  changed: boolean
  category: 'stored' | 'empty' | 'derived'
  readMatch: boolean
}

interface ConversionPlan {
  versions: RowUpdate[]
  drafts: RowUpdate[]
  report: PromptConversionReport
}

interface PromptRow {
  id: string
  raw: string
  hash: string
}

function sameReadResult(left: PromptSpecV2, right: PromptSpecV2): boolean {
  return (
    hashCanonical({ ...left, contentHash: undefined }) === hashCanonical({ ...right, contentHash: undefined })
  )
}

/**
 * 旧读取时按需补全正文并返回补全后的状态；转换后严格解析写回的状态必须得到同一结果。
 * 内嵌的 contentHash 随新正文更新，比较读取结果时忽略该字段。
 */
function planRow(rawJson: string, rowHash: string): PlannedRow | null {
  let parsed: PromptSpecV2
  try {
    parsed = promptSpecSchema.parse(JSON.parse(rawJson))
  } catch {
    return null
  }
  const normalized = deriveFullPrompt(parsed)
  const contentHash = specContentHash(normalized)
  const hasContentHash = Object.hasOwn(parsed, 'contentHash')
  const next: PromptSpecV2 = hasContentHash ? { ...normalized, contentHash } : normalized
  const json = JSON.stringify(next)
  let readMatch = false
  try {
    readMatch = sameReadResult(normalized, promptSpecSchema.parse(JSON.parse(json)))
  } catch {
    readMatch = false
  }
  const changed = parsed.fullPrompt !== next.fullPrompt || rowHash !== contentHash
  const category =
    parsed.fullPrompt.trim().length > 0 ? 'stored' : parsed.blocks.length > 0 ? 'derived' : 'empty'
  return { json, contentHash, changed, category, readMatch }
}

function classify(report: PromptConversionReport, category: PlannedRow['category']): void {
  if (category === 'stored') report.storedBodies += 1
  else if (category === 'empty') report.emptyBlocks += 1
  else report.derivedBodies += 1
}

function loadRows(db: Database.Database): { versions: PromptRow[]; drafts: PromptRow[] } {
  const versions = (
    db.prepare('select id, content_json, content_hash from prompt_versions order by id').all() as Array<{
      id: string
      content_json: string
      content_hash: string
    }>
  ).map((row) => ({ id: row.id, raw: row.content_json, hash: row.content_hash }))
  const drafts = (
    db.prepare('select id, state_json, content_hash from prompt_drafts order by id').all() as Array<{
      id: string
      state_json: string
      content_hash: string
    }>
  ).map((row) => ({ id: row.id, raw: row.state_json, hash: row.content_hash }))
  return { versions, drafts }
}

function buildPlan(db: Database.Database): ConversionPlan {
  const rows = loadRows(db)
  const versions: RowUpdate[] = []
  const drafts: RowUpdate[] = []
  const report: PromptConversionReport = {
    mode: 'preflight',
    versions: 0,
    drafts: 0,
    storedBodies: 0,
    emptyBlocks: 0,
    derivedBodies: 0,
    versionReads: 0,
    forks: 0,
    skipped: []
  }
  for (const row of rows.versions) {
    const planned = planRow(row.raw, row.hash)
    if (planned === null) {
      report.skipped.push({ kind: 'version', id: row.id, reason: 'state_invalid' })
      continue
    }
    classify(report, planned.category)
    if (!planned.readMatch) {
      report.skipped.push({ kind: 'version', id: row.id, reason: 'read_result_mismatch' })
      continue
    }
    report.versionReads += 1
    if (planned.changed) {
      versions.push({ id: row.id, json: planned.json, contentHash: planned.contentHash })
    }
  }
  for (const row of rows.drafts) {
    const planned = planRow(row.raw, row.hash)
    if (planned === null) {
      report.skipped.push({ kind: 'draft', id: row.id, reason: 'state_invalid' })
      continue
    }
    classify(report, planned.category)
    if (!planned.readMatch) {
      report.skipped.push({ kind: 'draft', id: row.id, reason: 'read_result_mismatch' })
      continue
    }
    if (planned.changed) {
      drafts.push({ id: row.id, json: planned.json, contentHash: planned.contentHash })
    }
  }
  report.versions = versions.length
  report.drafts = drafts.length
  if (versions.length > 0) {
    const changed = new Set(versions.map((update) => update.id))
    const forkRows = db
      .prepare(`select source_version_id from project_forks where source_kind = 'prompt_version'`)
      .all() as Array<{ source_version_id: string }>
    report.forks = forkRows.filter((row) => changed.has(row.source_version_id)).length
  }
  return { versions, drafts, report }
}

/** 预检只统计需要补全正文的版本、草稿与无法转换的行，不写入数据库。 */
export function preflightPromptConversion(db: Database.Database): PromptConversionReport {
  return buildPlan(db).report
}

/**
 * 一次性把旧版本与草稿的空正文按块派生补全，并同步内容哈希：
 * - 已有正文的行保持手写正文优先，只去除首尾空白；
 * - 没有正向块的行保持空正文；
 * - 无法解析的行保持原样并列入 skipped；
 * - 第二次运行没有待写回字段时返回零计数，不改写已转换的行。
 *
 * 提示词版本表默认禁止更新；写回在事务内临时移除不可变触发器，写回后立即恢复同一触发器。
 */
export function applyPromptConversion(db: Database.Database): PromptConversionReport {
  const plan = buildPlan(db)
  if (plan.versions.length > 0 || plan.drafts.length > 0) {
    const updateVersion = db.prepare(
      'update prompt_versions set content_json = ?, content_hash = ? where id = ?'
    )
    const updateDraft = db.prepare('update prompt_drafts set state_json = ?, content_hash = ? where id = ?')
    const updateFork = db.prepare(
      `update project_forks set source_hash = ?
       where source_kind = 'prompt_version' and source_version_id = ?`
    )
    const write = db.transaction(() => {
      if (plan.versions.length > 0) {
        db.exec('drop trigger if exists trg_prompt_versions_no_update')
        for (const update of plan.versions) {
          updateVersion.run(update.json, update.contentHash, update.id)
          updateFork.run(update.contentHash, update.id)
        }
        db.exec(PROMPT_VERSION_NO_UPDATE_TRIGGER)
      }
      for (const update of plan.drafts) {
        updateDraft.run(update.json, update.contentHash, update.id)
      }
    })
    write()
  }
  return { ...plan.report, mode: 'apply' }
}
