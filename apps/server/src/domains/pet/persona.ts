import { hashCanonical, type CharacterBriefVersion } from '@agent2live/contracts'

export interface PersonaSnapshot {
  personaJson: string
  overridesJson: string
  promptHash: string
}

/** 运行时人格只投影固定角色设定版本，不保留可独立漂移的第二份事实源。 */
export function compilePersonaSnapshot(brief: CharacterBriefVersion): PersonaSnapshot {
  const persona = {
    schemaVersion: 'pet-persona/1',
    characterId: brief.characterId,
    characterBriefVersionId: brief.id,
    characterBriefHash: brief.contentHash,
    identity: brief.content.identity,
    personality: brief.content.personality,
    behavior: brief.content.behavior,
    appearance: brief.content.appearance,
    background: brief.content.background,
    notes: brief.content.notes
  }
  const personaJson = JSON.stringify(persona)
  return {
    personaJson,
    overridesJson: '{}',
    promptHash: hashCanonical(persona)
  }
}
