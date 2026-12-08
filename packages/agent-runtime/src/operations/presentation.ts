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

const COMMAND_TOOL = /^(bash|shell|exec_command|terminal)(?:\.|_|$)/i
const IMAGE_READ_TOOL = /(^|\.)(image\.(observe|inspect)|asset\.read|layer\.read_image)$/i
const DOCUMENT_READ_TOOL = /(^|\.)(document\.read|rig\.read_state|artifact\.read|skill\.read_)/i

/** 固定工具 id 的中文语义；不在表里的动态名称由 fallback 组合中文动作与原名。 */
const KNOWN_TOOL_TITLES: Record<string, { kind: AgentOperationKind; title: string }> = {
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
  if (toolId === 'orchestration.dispatch') {
    const label = textOf(args?.['label']) ?? textOf(args?.['task'])
    return {
      kind: 'delegate',
      title: label === null ? '派发任务' : `任务 · ${label}`,
      subtitle: textOf(args?.['definitionId']),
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
