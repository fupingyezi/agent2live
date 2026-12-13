const SUMMARY_LIMIT = 300

export interface PersonaView {
  name: string
  summary: string | null
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function text(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length === 0 ? null : trimmed
}

function firstName(identity: Record<string, unknown> | null): string | null {
  if (identity === null) return null
  const direct = text(identity.fullName) ?? text(identity.givenName)
  if (direct !== null) return direct
  const aliases = identity.aliases
  return Array.isArray(aliases) ? text(aliases[0]) : null
}

/** 将冻结的人格快照投影为设置在常驻界面展示的可读文本。 */
export function readPersonaView(personaJson: string): PersonaView {
  const persona = record(JSON.parse(personaJson))
  const identity = record(persona?.identity)
  const background = record(persona?.background)
  const personality = record(persona?.personality)
  const behavior = record(persona?.behavior)
  const summary =
    text(background?.summary) ??
    text(personality?.speechStyle) ??
    text(behavior?.interactionStyle) ??
    text(persona?.notes)
  return {
    name: firstName(identity) ?? '角色设定',
    summary: summary === null ? null : summary.slice(0, SUMMARY_LIMIT)
  }
}
