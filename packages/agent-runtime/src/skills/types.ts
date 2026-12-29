import type { SkillRef } from '@agent2live/contracts'
export type { SkillRef } from '@agent2live/contracts'

/** 宿主读取的单个 Skill 文件；文本与二进制互斥，由加载器按清单角色校验。 */
export interface SkillFile {
  path: string
  text: string | null
  bytes: Uint8Array | null
}

/** 宿主对某个 Skill 版本的当前授权状态；hash 是最近一次批准或标记时看到的内容。 */
export interface SkillApprovalRecord {
  hash: string
  status: 'active' | 'pending_reapproval'
}

/**
 * Skill 的来源适配器：清单与文件必须来自同一版本快照，缺失版本返回 null。
 * 适配器负责文件系统语义：根路径规范化、符号链接与特殊文件拒绝、条目数与字节上限，
 * 以及按扩展名决定文本（严格 UTF-8）还是二进制。加载器只消费已归一化的相对路径。
 * 审批方法为可选能力：实现 `readApproval` 的来源启用批准账本门禁，运行必须同时持有
 * 绑定与当前批准；未实现的测试/嵌入来源只按绑定 hash 比较。
 */
export interface SkillStore {
  readManifest(ref: SkillRef): Promise<{ manifest: unknown; files: SkillFile[] } | null>
  listVersions(id: string): Promise<string[]>
  /** 读取该版本的批准行；没有记录返回 null。实现后 Harness 会对无授权内容的 Skill 失败关闭。 */
  readApproval?(ref: SkillRef): Promise<SkillApprovalRecord | null>
  /** 首次使用时把该版本以当前内容写入活动状态；hash 必须与来源当前内容一致。 */
  activate?(ref: SkillRef, hash: string): Promise<void>
  /**
   * 把宿主记录的该版本标记为待重新审批，并写入当前内容 hash。只读来源可以不实现；
   * Harness 仍按 hash 不符排除该 Skill，标记失败只影响后续展示，不影响本次运行结论。
   * 账本已是 active 且 hash 相同（刚批准过）时必须保持原状态，不能把新批准降级。
   */
  markPending?(id: string, version: string, hash: string): Promise<void>
}

/** 单次加载生效的字节限额，随 LoadedSkill 交给后续读取与审计。 */
export interface SkillLimits {
  maxReferenceBytes: number
  maxTotalBytes: number
}

/** 已通过校验的 Skill；hash 覆盖清单与全部声明文件，内容不可变。 */
export interface LoadedSkill {
  id: string
  version: string
  hash: string
  title: string
  description: string
  invocation?: { model: boolean; user: boolean }
  instructions: string
  references: readonly string[]
  allowedTools: readonly string[]
  status: 'active' | 'pending_reapproval'
  limits: SkillLimits
}

/** 拒绝原因使用稳定错误码；hash 变化等重审结论复用同一字段。 */
export type SkillRejectionReason =
  | 'SKILL_INVALID'
  | 'SKILL_TOOL_NOT_ALLOWED'
  | 'SKILL_BUDGET_EXCEEDED'
  | 'SKILL_HASH_CHANGED'
  | 'SKILL_PENDING_REAPPROVAL'

/** 被拒绝的 Skill 引用；detail 只用于定位，不参与决策。 */
export interface SkillRejection {
  ref: SkillRef
  reason: SkillRejectionReason
  detail?: string
}

/** 未在清单声明的文件只做审计，不参与 hash，也不允许读取。 */
export interface IgnoredSkillFiles {
  ref: SkillRef
  paths: string[]
}

/** 一次加载的完整结果：可运行快照、逐项拒绝原因与被忽略文件的审计记录。 */
export interface SkillLoadResult {
  skills: LoadedSkill[]
  rejected: SkillRejection[]
  ignored: IgnoredSkillFiles[]
}
