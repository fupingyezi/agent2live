import type { BoardReferenceAssetRole } from '@agent2live/contracts'

export interface BoardReferencePrompt {
  role: BoardReferenceAssetRole
  label: string
  expressionKey?: string
  prompt: string
}

export interface ParsedBoardPrompt {
  hasHeadings: boolean
  mainPrompt: string | null
  references: BoardReferencePrompt[]
  unknownTitles: string[]
}

interface RawSection {
  title: string | null
  text: string
}

function rawSectionsOf(prompt: string): RawSection[] {
  const sections: RawSection[] = []
  let current: { title: string | null; lines: string[] } | null = null
  for (const line of prompt.split(/\r?\n/)) {
    const trimmed = line.trim()
    const heading = /^【(.+)】$/.exec(trimmed)
    if (heading !== null) {
      if (current !== null) {
        sections.push({ title: current.title, text: current.lines.join('\n').trim() })
      }
      current = { title: heading[1]!.trim(), lines: [] }
      continue
    }
    if (current === null) {
      if (trimmed.length === 0) continue
      current = { title: null, lines: [line] }
    } else {
      current.lines.push(line)
    }
  }
  if (current !== null) sections.push({ title: current.title, text: current.lines.join('\n').trim() })
  return sections
}

function expressionReferenceOf(text: string, title: string): BoardReferencePrompt | null {
  const match = /^表情参考(?:\s*[：:·-]\s*(.+))?$/.exec(title)
  if (match === null || text.length === 0) return null
  const expression = match[1]?.trim()
  return {
    role: 'expression',
    label: expression === undefined || expression.length === 0 ? '表情参考' : `表情参考 · ${expression}`,
    ...(expression === undefined || expression.length === 0 ? {} : { expressionKey: expression }),
    prompt: text
  }
}

function referenceOf(text: string, title: string): BoardReferencePrompt | null {
  if (text.length === 0) return null
  if (title === '配色参考') return { role: 'palette', label: '配色参考', prompt: text }
  if (title === '视角参考') return { role: 'view', label: '视角参考', prompt: text }
  if (title === '局部细节参考') return { role: 'detail', label: '局部细节参考', prompt: text }
  if (title === '遮挡参考') return { role: 'occlusion', label: '遮挡参考', prompt: text }
  return null
}

/**
 * 角色板提示词用【】分节：主视图节进入分层主图，其余节各自作为一张参考图的生图提示词。
 * 没有分节标题的旧提示词整段作为主视图提示词，参考图由默认补充。
 */
export function parseBoardPromptSections(prompt: string): ParsedBoardPrompt {
  const sections = rawSectionsOf(prompt)
  const hasHeadings = sections.some((section) => section.title !== null)
  if (!hasHeadings) {
    const mainPrompt = prompt.trim()
    return {
      hasHeadings: false,
      mainPrompt: mainPrompt.length === 0 ? null : mainPrompt,
      references: [],
      unknownTitles: []
    }
  }
  let mainPrompt: string | null = null
  const references: BoardReferencePrompt[] = []
  const unknownTitles: string[] = []
  for (const section of sections) {
    if (section.title === null) continue
    if (section.title === '主视图') {
      if (mainPrompt === null && section.text.length > 0) mainPrompt = section.text
      continue
    }
    const reference =
      expressionReferenceOf(section.text, section.title) ?? referenceOf(section.text, section.title)
    if (reference !== null) {
      references.push(reference)
      continue
    }
    unknownTitles.push(section.title)
  }
  return { hasHeadings: true, mainPrompt, references, unknownTitles }
}
