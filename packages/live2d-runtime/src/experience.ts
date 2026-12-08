/** 体验按钮到模型能力的映射：优先使用模型声明的动作组，缺失时退化为参数驱动。 */
export type Live2DExperienceId = 'idle' | 'blink' | 'mouth' | 'expression' | 'nod' | 'wave'

export type Live2DExperienceAction =
  | { kind: 'motion'; group: string }
  | { kind: 'expression'; name: string }
  | { kind: 'mouth' }
  | { kind: 'blink' }
  | { kind: 'none' }

function findGroup(groups: readonly string[], patterns: readonly RegExp[]): string | null {
  for (const pattern of patterns) {
    const group = groups.find((candidate) => pattern.test(candidate))
    if (group !== undefined) return group
  }
  return null
}

export function live2DExperienceAction(
  id: Live2DExperienceId,
  motionGroups: readonly string[],
  expressions: readonly string[]
): Live2DExperienceAction {
  switch (id) {
    case 'idle': {
      const group = motionGroups.find((candidate) => candidate.toLowerCase() === 'idle') ?? motionGroups[0]
      return group === undefined ? { kind: 'none' } : { kind: 'motion', group }
    }
    case 'blink': {
      const group = findGroup(motionGroups, [/blink/i])
      return group === null ? { kind: 'blink' } : { kind: 'motion', group }
    }
    case 'mouth': {
      const group = findGroup(motionGroups, [/mouth/i, /talk/i, /speak/i, /lip/i])
      return group === null ? { kind: 'mouth' } : { kind: 'motion', group }
    }
    case 'expression': {
      const name = expressions[0]
      return name === undefined ? { kind: 'none' } : { kind: 'expression', name }
    }
    case 'nod': {
      const group = findGroup(motionGroups, [/nod/i, /tap_?head/i, /head/i])
      return group === null ? { kind: 'none' } : { kind: 'motion', group }
    }
    case 'wave': {
      const group = findGroup(motionGroups, [/wave/i, /hand/i, /arm/i, /tap_?body/i, /shake/i])
      return group === null ? { kind: 'none' } : { kind: 'motion', group }
    }
  }
}
