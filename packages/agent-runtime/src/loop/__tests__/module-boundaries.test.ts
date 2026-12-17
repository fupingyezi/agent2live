import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const loopDir = (name: string): string => fileURLToPath(new URL(`../${name}`, import.meta.url))

const modules = [
  'engine.ts',
  'runner.ts',
  'model-call.ts',
  'tool-batch.ts',
  'output-validator.ts',
  'step-budget.ts',
  'types.ts'
] as const

function localImports(name: string): string[] {
  const source = readFileSync(loopDir(name), 'utf8')
  return [...source.matchAll(/from '(\.\/[^']+)'/g)].map((match) => match[1]!.replace('./', ''))
}

describe('loop module dependency direction', () => {
  it('keeps the facade and orchestration at the top of the dependency graph', () => {
    for (const name of [
      'model-call.ts',
      'tool-batch.ts',
      'output-validator.ts',
      'step-budget.ts',
      'types.ts'
    ]) {
      const imports = localImports(name)
      expect(imports, name).not.toContain('engine')
      expect(imports, name).not.toContain('runner')
    }
    expect(localImports('engine.ts')).toContain('runner')
    const engineSource = readFileSync(loopDir('engine.ts'), 'utf8')
    expect(engineSource).not.toMatch(/\bfunction\s+\w+/)
  })

  it('keeps loop modules acyclic through the extracted stage modules', () => {
    const graph = new Map<string, string[]>(modules.map((name) => [name, localImports(name)]))
    const visiting = new Set<string>()
    const visited = new Set<string>()
    const visit = (name: string, path: string[]): void => {
      if (visited.has(name)) return
      if (visiting.has(name)) throw new Error(`cycle: ${[...path, name].join(' -> ')}`)
      visiting.add(name)
      for (const target of graph.get(name) ?? []) {
        if (graph.has(target)) visit(target, [...path, name])
      }
      visiting.delete(name)
      visited.add(name)
    }
    expect(() => {
      for (const name of modules) visit(name, [])
    }).not.toThrow()
  })
})
