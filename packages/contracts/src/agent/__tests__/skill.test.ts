import { describe, expect, it } from 'vitest'
import { ERROR_REGISTRY, getErrorDefinition } from '../../system/errors'
import { ID_PREFIXES, isId, newId } from '../../system/ids'
import { agentSkillBindingDtoSchema, skillDtoSchema, skillManifestSchema, skillRefSchema } from '../skill'

const sha256 = 'a'.repeat(64)

const manifest = {
  schemaVersion: 'skill-manifest/1',
  id: 'psd-layer-assistant',
  version: '1.0.0',
  title: 'PSD 图层助手',
  instructions: 'instructions.md',
  references: ['references/layer-roles.md'],
  resources: ['resources/example.png'],
  allowedTools: ['document.read', 'layer.preview'],
  limits: { maxReferenceBytes: 262_144, maxTotalBytes: 1_048_576 }
}

const skillDto = {
  id: 'psd-layer-assistant',
  version: '1.0.0',
  hash: sha256,
  title: 'PSD 图层助手',
  status: 'active',
  allowedTools: ['document.read', 'layer.preview'],
  createdAt: 1_760_000_000_000
}

const skillBinding = {
  id: 'skbd_01J0000000000000000000000',
  runId: 'arun_01J0000000000000000000000',
  skillId: 'psd-layer-assistant',
  skillVersion: '1.0.0',
  skillHash: sha256,
  status: 'active',
  createdAt: 1_760_000_000_000
}

function repeatPaths(count: number, make: (index: number) => string): string[] {
  return Array.from({ length: count }, (_, index) => make(index))
}

describe('skillManifestSchema', () => {
  it('accepts a valid manifest', () => {
    expect(skillManifestSchema.parse(manifest).id).toBe('psd-layer-assistant')
  })

  it('rejects path traversal in references', () => {
    expect(() => skillManifestSchema.parse({ ...manifest, references: ['references/../x.md'] })).toThrow()
  })

  it('rejects scripts as resources', () => {
    expect(() => skillManifestSchema.parse({ ...manifest, resources: ['resources/run.js'] })).toThrow()
  })

  it('rejects non-semver versions', () => {
    expect(() => skillManifestSchema.parse({ ...manifest, version: 'v1' })).toThrow()
  })

  it('accepts only the declared instruction file and schema version', () => {
    expect(skillManifestSchema.parse(manifest).instructions).toBe('instructions.md')
    expect(() => skillManifestSchema.parse({ ...manifest, instructions: 'README.md' })).toThrow()
    expect(() => skillManifestSchema.parse({ ...manifest, schemaVersion: 'skill-manifest/2' })).toThrow()
  })

  it('accepts the text and image extensions and rejects everything else', () => {
    for (const reference of ['references/a.md', 'references/a.txt', 'references/Az09._-.md']) {
      expect(skillManifestSchema.parse({ ...manifest, references: [reference] }).references).toEqual([
        reference
      ])
    }
    for (const reference of ['references/a.js', 'references/a.markdown', 'refs/a.md', '/etc/passwd']) {
      expect(() => skillManifestSchema.parse({ ...manifest, references: [reference] })).toThrow()
    }
    for (const resource of ['resources/a.png', 'resources/a.jpg', 'resources/a.jpeg', 'resources/a.webp']) {
      expect(skillManifestSchema.parse({ ...manifest, resources: [resource] }).resources).toEqual([resource])
    }
    for (const resource of [
      'resources/a.gif',
      'resources/a.svg',
      'resources/a.js',
      'resources/sub/a.png',
      '/tmp/a.png'
    ]) {
      expect(() => skillManifestSchema.parse({ ...manifest, resources: [resource] })).toThrow()
    }
  })

  it('bounds the id to 2..64 lowercase path-safe characters', () => {
    expect(skillManifestSchema.parse({ ...manifest, id: 'ab' }).id).toBe('ab')
    expect(skillManifestSchema.parse({ ...manifest, id: `a${'b'.repeat(63)}` }).id).toHaveLength(64)
    expect(() => skillManifestSchema.parse({ ...manifest, id: 'a' })).toThrow()
    expect(() => skillManifestSchema.parse({ ...manifest, id: `a${'b'.repeat(64)}` })).toThrow()
    for (const id of ['Psd-helper', '1helper', '../evil', 'a b']) {
      expect(() => skillManifestSchema.parse({ ...manifest, id })).toThrow()
    }
  })

  it('bounds reference and resource paths at 128 characters', () => {
    const reference128 = `references/${'a'.repeat(128 - 'references/'.length - '.md'.length)}.md`
    const reference129 = `references/${'a'.repeat(129 - 'references/'.length - '.md'.length)}.md`
    expect(reference128).toHaveLength(128)
    expect(reference129).toHaveLength(129)
    expect(skillManifestSchema.parse({ ...manifest, references: [reference128] }).references).toEqual([
      reference128
    ])
    expect(() => skillManifestSchema.parse({ ...manifest, references: [reference129] })).toThrow()
    const resource128 = `resources/${'a'.repeat(128 - 'resources/'.length - '.png'.length)}.png`
    const resource129 = `resources/${'a'.repeat(129 - 'resources/'.length - '.png'.length)}.png`
    expect(resource128).toHaveLength(128)
    expect(resource129).toHaveLength(129)
    expect(skillManifestSchema.parse({ ...manifest, resources: [resource128] }).resources).toEqual([
      resource128
    ])
    expect(() => skillManifestSchema.parse({ ...manifest, resources: [resource129] })).toThrow()
  })

  it('bounds the title and allowed tool ids', () => {
    expect(skillManifestSchema.parse({ ...manifest, title: 'x'.repeat(200) }).title).toHaveLength(200)
    expect(() => skillManifestSchema.parse({ ...manifest, title: '' })).toThrow()
    expect(() => skillManifestSchema.parse({ ...manifest, title: 'x'.repeat(201) })).toThrow()
    expect(skillManifestSchema.parse({ ...manifest, allowedTools: ['t'.repeat(128)] }).allowedTools).toEqual([
      't'.repeat(128)
    ])
    expect(() => skillManifestSchema.parse({ ...manifest, allowedTools: [''] })).toThrow()
    expect(() => skillManifestSchema.parse({ ...manifest, allowedTools: ['t'.repeat(129)] })).toThrow()
  })

  it('bounds manifest arrays at 50 entries', () => {
    expect(skillManifestSchema.parse(manifest).references).toHaveLength(1)
    expect(skillManifestSchema.parse({ ...manifest, references: [] }).references).toEqual([])
    expect(
      skillManifestSchema.parse({
        ...manifest,
        references: repeatPaths(50, (index) => `references/file-${index}.md`)
      }).references
    ).toHaveLength(50)
    expect(() =>
      skillManifestSchema.parse({
        ...manifest,
        references: repeatPaths(51, (index) => `references/file-${index}.md`)
      })
    ).toThrow()
    expect(
      skillManifestSchema.parse({
        ...manifest,
        resources: repeatPaths(50, (index) => `resources/file-${index}.png`)
      }).resources
    ).toHaveLength(50)
    expect(() =>
      skillManifestSchema.parse({
        ...manifest,
        resources: repeatPaths(51, (index) => `resources/file-${index}.png`)
      })
    ).toThrow()
    expect(
      skillManifestSchema.parse({
        ...manifest,
        allowedTools: repeatPaths(50, (index) => `tool.${index}`)
      }).allowedTools
    ).toHaveLength(50)
    expect(() =>
      skillManifestSchema.parse({
        ...manifest,
        allowedTools: repeatPaths(51, (index) => `tool.${index}`)
      })
    ).toThrow()
  })

  it('bounds the size limits with positive integers and caps', () => {
    expect(
      skillManifestSchema.parse({
        ...manifest,
        limits: { maxReferenceBytes: 1_048_576, maxTotalBytes: 8_388_608 }
      }).limits
    ).toEqual({ maxReferenceBytes: 1_048_576, maxTotalBytes: 8_388_608 })
    expect(
      skillManifestSchema.parse({
        ...manifest,
        limits: { maxReferenceBytes: 1, maxTotalBytes: 1 }
      }).limits
    ).toEqual({ maxReferenceBytes: 1, maxTotalBytes: 1 })
    for (const limits of [
      { maxReferenceBytes: 0, maxTotalBytes: 1_048_576 },
      { maxReferenceBytes: 1_048_577, maxTotalBytes: 8_388_608 },
      { maxReferenceBytes: 1.5, maxTotalBytes: 1_048_576 },
      { maxReferenceBytes: 1_048_576, maxTotalBytes: 0 },
      { maxReferenceBytes: 1_048_576, maxTotalBytes: 8_388_609 }
    ]) {
      expect(() => skillManifestSchema.parse({ ...manifest, limits })).toThrow()
    }
  })

  it('rejects unknown and missing fields at every level', () => {
    expect(() => skillManifestSchema.parse({ ...manifest, extra: true })).toThrow()
    expect(() =>
      skillManifestSchema.parse({ ...manifest, limits: { ...manifest.limits, extra: 1 } })
    ).toThrow()
    expect(() => skillManifestSchema.parse({ ...manifest, limits: { maxReferenceBytes: 1 } })).toThrow()
    expect(() => skillManifestSchema.parse({ ...manifest, limits: undefined })).toThrow()
    const { title: _title, ...withoutTitle } = manifest
    expect(() => skillManifestSchema.parse(withoutTitle)).toThrow()
  })
})

describe('skillRefSchema', () => {
  it('accepts a manifest-shaped id with a semver version', () => {
    expect(skillRefSchema.parse({ id: 'psd-layer-assistant', version: '1.0.0' })).toEqual({
      id: 'psd-layer-assistant',
      version: '1.0.0'
    })
  })

  it('rejects non-semver versions', () => {
    for (const version of ['v1', '1', '1.0', '1.0.0-beta.1', '01..0']) {
      expect(() => skillRefSchema.parse({ id: 'psd-layer-assistant', version })).toThrow()
    }
  })

  it('rejects ids outside the manifest pattern', () => {
    for (const id of ['PSD', '1helper', '../evil', 'a', `a${'b'.repeat(64)}`]) {
      expect(() => skillRefSchema.parse({ id, version: '1.0.0' })).toThrow()
    }
  })

  it('rejects extra and missing fields', () => {
    expect(() =>
      skillRefSchema.parse({ id: 'psd-layer-assistant', version: '1.0.0', hash: sha256 })
    ).toThrow()
    expect(() => skillRefSchema.parse({ id: 'psd-layer-assistant' })).toThrow()
  })
})

describe('skillDtoSchema', () => {
  it('accepts a valid DTO', () => {
    expect(skillDtoSchema.parse(skillDto)).toEqual(skillDto)
  })

  it('accepts only the two lifecycle statuses', () => {
    expect(skillDtoSchema.parse({ ...skillDto, status: 'pending_reapproval' }).status).toBe(
      'pending_reapproval'
    )
    for (const status of ['disabled', 'draft', 'ACTIVE']) {
      expect(() => skillDtoSchema.parse({ ...skillDto, status })).toThrow()
    }
  })

  it('requires a lowercase sha256 hash and non-negative integer timestamps', () => {
    expect(() => skillDtoSchema.parse({ ...skillDto, hash: sha256.toUpperCase() })).toThrow()
    expect(() => skillDtoSchema.parse({ ...skillDto, hash: 'a'.repeat(63) })).toThrow()
    expect(() => skillDtoSchema.parse({ ...skillDto, createdAt: -1 })).toThrow()
    expect(() => skillDtoSchema.parse({ ...skillDto, createdAt: 1.5 })).toThrow()
  })

  it('applies manifest-shaped id, version and tool bounds', () => {
    expect(() => skillDtoSchema.parse({ ...skillDto, id: 'PSD' })).toThrow()
    expect(() => skillDtoSchema.parse({ ...skillDto, version: 'v1' })).toThrow()
    expect(() => skillDtoSchema.parse({ ...skillDto, allowedTools: ['t'.repeat(129)] })).toThrow()
    expect(() =>
      skillDtoSchema.parse({
        ...skillDto,
        allowedTools: repeatPaths(51, (index) => `tool.${index}`)
      })
    ).toThrow()
  })

  it('rejects extra fields', () => {
    expect(() => skillDtoSchema.parse({ ...skillDto, extra: true })).toThrow()
  })
})

describe('agentSkillBindingDtoSchema', () => {
  it('accepts a valid binding DTO', () => {
    expect(agentSkillBindingDtoSchema.parse(skillBinding)).toEqual(skillBinding)
  })

  it('accepts only the two lifecycle statuses', () => {
    expect(agentSkillBindingDtoSchema.parse({ ...skillBinding, status: 'pending_reapproval' }).status).toBe(
      'pending_reapproval'
    )
    expect(() => agentSkillBindingDtoSchema.parse({ ...skillBinding, status: 'expired' })).toThrow()
  })

  it('requires a manifest-shaped skill reference and sha256 hash', () => {
    expect(() => agentSkillBindingDtoSchema.parse({ ...skillBinding, skillId: 'PSD' })).toThrow()
    expect(() => agentSkillBindingDtoSchema.parse({ ...skillBinding, skillVersion: 'v1' })).toThrow()
    expect(() => agentSkillBindingDtoSchema.parse({ ...skillBinding, skillHash: 'A'.repeat(64) })).toThrow()
    expect(() => agentSkillBindingDtoSchema.parse({ ...skillBinding, createdAt: -1 })).toThrow()
  })

  it('requires the binding identity fields and rejects extra fields', () => {
    expect(() => agentSkillBindingDtoSchema.parse({ ...skillBinding, id: '' })).toThrow()
    expect(() => agentSkillBindingDtoSchema.parse({ ...skillBinding, runId: '' })).toThrow()
    expect(() => agentSkillBindingDtoSchema.parse({ ...skillBinding, extra: true })).toThrow()
    const { skillHash: _skillHash, ...withoutHash } = skillBinding
    expect(() => agentSkillBindingDtoSchema.parse(withoutHash)).toThrow()
  })
})

describe('skill error codes', () => {
  it('registers the skill codes with stable metadata', () => {
    const expectations = {
      SKILL_INVALID: {
        httpStatus: 422,
        category: 'validation',
        retryable: false,
        severity: 'warning',
        messageKey: 'errors.skillInvalid'
      },
      SKILL_HASH_CHANGED: {
        httpStatus: 409,
        category: 'conflict',
        retryable: false,
        severity: 'warning',
        messageKey: 'errors.skillHashChanged'
      },
      SKILL_TOOL_NOT_ALLOWED: {
        httpStatus: 403,
        category: 'permission',
        retryable: false,
        severity: 'warning',
        messageKey: 'errors.skillToolNotAllowed'
      },
      SKILL_BUDGET_EXCEEDED: {
        httpStatus: 422,
        category: 'validation',
        retryable: false,
        severity: 'warning',
        messageKey: 'errors.skillBudgetExceeded'
      },
      SKILL_PENDING_REAPPROVAL: {
        httpStatus: 409,
        category: 'conflict',
        retryable: false,
        severity: 'warning',
        messageKey: 'errors.skillPendingReapproval'
      },
      SKILL_NOT_FOUND: {
        httpStatus: 404,
        category: 'not_found',
        retryable: false,
        severity: 'warning',
        messageKey: 'errors.skillNotFound',
        userAction: 'none'
      }
    } as const
    for (const [code, metadata] of Object.entries(expectations)) {
      expect(getErrorDefinition(code)).toMatchObject(metadata)
      expect(ERROR_REGISTRY[code as keyof typeof ERROR_REGISTRY].code).toBe(code)
    }
  })

  it('registers the reapproval conflict with a refresh action', () => {
    expect(getErrorDefinition('SKILL_PENDING_REAPPROVAL')).toMatchObject({
      httpStatus: 409,
      category: 'conflict',
      retryable: false,
      userAction: 'refresh_resource'
    })
  })
})

describe('skill ids', () => {
  it('creates prefixed skill and skill binding ids', () => {
    expect(ID_PREFIXES.skill).toBe('skil')
    expect(ID_PREFIXES.skillBinding).toBe('skbd')
    expect(newId('skill')).toMatch(/^skil_[0-9A-HJKMNP-TV-Z]{26}$/)
    expect(newId('skillBinding')).toMatch(/^skbd_[0-9A-HJKMNP-TV-Z]{26}$/)
    expect(isId('skill', newId('skill'))).toBe(true)
    expect(isId('skillBinding', newId('skillBinding'))).toBe(true)
    expect(isId('skill', newId('skillBinding'))).toBe(false)
    expect(isId('skillBinding', newId('skill'))).toBe(false)
  })
})
