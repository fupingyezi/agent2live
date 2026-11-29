interface HashHandle {
  update(input: string | Uint8Array): HashHandle
  digest(encoding: 'hex'): string
}

interface CryptoModule {
  createHash(algorithm: string): HashHandle
}

interface ProcessWithBuiltins {
  getBuiltinModule?: (id: string) => unknown
}

interface GlobalWithProcess {
  process?: ProcessWithBuiltins
}

let cachedCrypto: CryptoModule | undefined

/**
 * Lazily resolves Node's crypto module so browser bundles only carry the hash
 * API surface, not a node:crypto dependency. Hashing stays sync where a Node
 * runtime is present and fails loudly elsewhere; the renderer never hashes
 * through this path.
 */
function loadNodeCrypto(): CryptoModule {
  if (cachedCrypto) return cachedCrypto
  const nodeProcess = (globalThis as GlobalWithProcess).process
  const loaded =
    nodeProcess && typeof nodeProcess.getBuiltinModule === 'function'
      ? nodeProcess.getBuiltinModule('node:crypto')
      : undefined
  if (!loaded || typeof (loaded as CryptoModule).createHash !== 'function') {
    throw new Error('sha256Hex requires process.getBuiltinModule("node:crypto")')
  }
  cachedCrypto = loaded as CryptoModule
  return cachedCrypto
}

function sortValue(value: unknown, seen: WeakSet<object>): unknown {
  if (value === null) return null
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('non-finite number is not JSON')
    return value
  }
  if (typeof value === 'bigint') throw new TypeError('bigint is not supported')
  if (typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'undefined') return undefined
  if (typeof value === 'function' || typeof value === 'symbol') {
    throw new TypeError('function/symbol is not JSON')
  }
  if (typeof value !== 'object') throw new TypeError('unsupported value')
  if (seen.has(value)) throw new TypeError('cyclic structure')
  seen.add(value)
  try {
    if (Array.isArray(value)) return value.map((item) => sortValue(item, seen))
    const source = value as Record<string, unknown>
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(source).sort()) {
      const item = sortValue(source[key], seen)
      if (item !== undefined) out[key] = item
    }
    return out
  } finally {
    seen.delete(value)
  }
}

export function canonicalJson(value: unknown): string {
  const normalized = sortValue(value, new WeakSet())
  if (normalized === undefined) throw new TypeError('top-level undefined is not JSON')
  return JSON.stringify(normalized)
}

export function sha256Hex(input: string | Uint8Array): string {
  return loadNodeCrypto().createHash('sha256').update(input).digest('hex')
}

export function hashCanonical(value: unknown): string {
  return sha256Hex(canonicalJson(value))
}
