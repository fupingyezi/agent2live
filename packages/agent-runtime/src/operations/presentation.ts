import { agentOperationContentSchema, agentOperationKindSchema } from '@agent2live/contracts'
import { z } from 'zod'
import type { AgentOperationContent, AgentOperationKind, AgentOperationStatus } from './model'

export interface OperationPresentation {
  kind: AgentOperationKind
  title: string
  subtitle: string | null
  content: AgentOperationContent[]
}

export interface ToolPresentationDeclaration {
  kind: AgentOperationKind
  title(input: unknown): string
  subtitle?(input: unknown): string | null
  content?(input: unknown): AgentOperationContent[]
}

export interface ToolUI<I, O> {
  pending(input: I): OperationPresentation
  success?(input: I, output: O): OperationPresentation
  failure?(input: I | undefined, error: { code: string }): OperationPresentation
}

const presentationSchema = z
  .object({
    kind: agentOperationKindSchema,
    title: z.string().min(1).max(200),
    subtitle: z.string().max(400).nullable(),
    content: z.array(agentOperationContentSchema).max(64)
  })
  .strict()

/** 展示代码异常或超限不能改变工具执行结果。 */
export function safeToolView(render: () => OperationPresentation): OperationPresentation | undefined {
  try {
    const view = presentationSchema.safeParse(render())
    if (view.success && Buffer.byteLength(JSON.stringify(view.data)) <= 64 * 1024) return view.data
  } catch {
    // 工具展示失败时使用运行时通用摘要。
  }
  return undefined
}

const COMMAND_TOOL = /^(bash|shell|exec_command|terminal)(?:\.|_|$)/i
const IMAGE_READ_TOOL = /(^|\.)(image\.(observe|inspect)|asset\.read|layer\.read_image)$/i
const DOCUMENT_READ_TOOL = /(^|\.)(document\.read|rig\.read_state|artifact\.read|skill\.read_)/i

/** 固定工具 id 的中文语义；不在表里的动态名称由 fallback 组合中文动作与原名。 */
const KNOWN_TOOL_TITLES: Record<string, { kind: AgentOperationKind; title: string }> = {
  'files.list': { kind: 'other', title: '浏览授权目录' },
  'files.search': { kind: 'other', title: '搜索文件' },
  'files.read': { kind: 'other', title: '读取文件' },
  'web.fetch': { kind: 'other', title: '读取网页' },
  'web.search': { kind: 'other', title: '联网搜索' },
  'task.create': { kind: 'other', title: '创建待办' },
  'task.list': { kind: 'other', title: '查看待办' },
  'task.update': { kind: 'other', title: '更新待办' },
  'task.schedule': { kind: 'other', title: '设置提醒' },
  'task.cancel': { kind: 'other', title: '取消待办或提醒' },
  'memory.search': { kind: 'other', title: '查找记忆' },
  'memory.get': { kind: 'other', title: '读取记忆' },
  'memory.propose_update': { kind: 'other', title: '提出记忆修改' },
  'clock.now': { kind: 'read', title: '查询时间' },
  'calc.eval': { kind: 'read', title: '计算' },
  'system.get_context': { kind: 'read', title: '读取系统上下文' },
  'mcp.a2l-utilities.convert_unit@1': { kind: 'read', title: '换算单位' },
  'mcp.a2l-utilities.hex_to_rgb@1': { kind: 'read', title: '转换颜色' },
  'mcp.a2l-utilities.fit_image@1': { kind: 'read', title: '计算图片尺寸' },
  'selection.inspect': { kind: 'read', title: '检查选区' },
  'layer.locate': { kind: 'search', title: '定位图层' },
  'layer.preview': { kind: 'read', title: '生成预览' },
  'rig.preview_proposals': { kind: 'read', title: '预览绑定改动' },
  'asset.generate': { kind: 'other', title: '生成图层像素' },
  'image.generate': { kind: 'other', title: '生成图片' },
  'artwork.image.generate': { kind: 'other', title: '生成图片' },
  'live2d.board.generate': { kind: 'other', title: '生成角色板' },
  'layers.import_psd': { kind: 'other', title: '导入 PSD' },
  'layers.decompose': { kind: 'other', title: '分解图层' },
  'agent.ask_user': { kind: 'other', title: '等待回答' },
  'agent.tool_result.read': { kind: 'read', title: '读取工具结果' },
  'artifact.read': { kind: 'read', title: '读取产物' }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function textOf(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
}

function scriptInfo(input: Record<string, unknown> | null): {
  filename: string
  language: string | null
} {
  const script = isRecord(input?.['script']) ? input['script'] : null
  const explicit =
    textOf(input?.['name']) ??
    textOf(input?.['filename']) ??
    textOf(input?.['fileName']) ??
    textOf(script?.['name']) ??
    textOf(script?.['filename'])
  const language =
    textOf(input?.['language']) ?? textOf(script?.['language']) ?? textOf(input?.['scriptLanguage'])
  const fallback = language?.toLowerCase().includes('javascript') === true ? 'script.js' : 'script.ts'
  return { filename: explicit ?? fallback, language }
}

function imageContent(input: Record<string, unknown> | null): AgentOperationContent[] {
  const assetId = textOf(input?.['assetId'])
  return [
    {
      type: 'image',
      assetId,
      mimeType: textOf(input?.['mimeType']),
      filename: textOf(input?.['filename']) ?? textOf(input?.['fileName'])
    }
  ]
}

/** 工具展示语义由 runtime 生成，renderer 不再按 tool id 选择文案或图标。 */
export function operationPresentation(
  toolId: string,
  input: unknown,
  _status: AgentOperationStatus,
  declaration?: ToolPresentationDeclaration
): OperationPresentation {
  const args = isRecord(input) ? input : null
  if (declaration !== undefined) {
    return {
      kind: declaration.kind,
      title: declaration.title(input),
      subtitle: declaration.subtitle?.(input) ?? null,
      content: declaration.content?.(input) ?? []
    }
  }
  if (COMMAND_TOOL.test(toolId)) {
    const command = textOf(args?.['command']) ?? textOf(args?.['cmd']) ?? ''
    return {
      kind: 'execute',
      title: '运行命令',
      subtitle: null,
      content: [{ type: 'terminal', command, output: null, exitCode: null }]
    }
  }
  const known = KNOWN_TOOL_TITLES[toolId]
  if (known !== undefined) {
    return { kind: known.kind, title: known.title, subtitle: null, content: [] }
  }
  if (toolId === 'sandbox.execute_script' || toolId === 'sandbox.append_script') {
    const script = scriptInfo(args)
    const action = toolId === 'sandbox.append_script' ? '编写脚本' : '执行脚本'
    return {
      kind: 'execute',
      title: `${action} · ${script.filename}`,
      subtitle: null,
      content: [
        {
          type: 'code',
          filename: script.filename,
          language: script.language,
          text: null,
          showSource: false
        }
      ]
    }
  }
  if (IMAGE_READ_TOOL.test(toolId)) {
    return {
      kind: 'read',
      title: '读取图片',
      subtitle: null,
      content: imageContent(args)
    }
  }
  if (DOCUMENT_READ_TOOL.test(toolId)) {
    const title = toolId.includes('rig.read_state')
      ? '查看绑定'
      : toolId.includes('skill.read_')
        ? '查看 Skill'
        : '查看文档'
    return {
      kind: 'read',
      title,
      subtitle: textOf(args?.['documentKind']),
      content: []
    }
  }
  return {
    kind: 'other',
    title: `工具 · ${toolId}`,
    subtitle: null,
    content: [{ type: 'text', text: toolId, format: 'plain' }]
  }
}
