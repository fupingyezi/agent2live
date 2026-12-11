type SecretStore = (input: { label: string; value: string }) => Promise<{ secretRef: string }>

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

async function protectRecord(
  value: unknown,
  label: string,
  store: SecretStore,
  created: string[],
  onCreated?: (secretRef: string) => void
): Promise<unknown> {
  if (!isRecord(value)) return value
  const output: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry !== 'string' || entry.startsWith('secret:')) {
      output[key] = entry
      continue
    }
    const { secretRef } = await store({ label: `${label}:${key}`, value: entry })
    created.push(secretRef)
    onCreated?.(secretRef)
    output[key] = `secret:${secretRef}`
  }
  return output
}

async function protectServer(
  value: unknown,
  label: string,
  store: SecretStore,
  created: string[],
  onCreated?: (secretRef: string) => void
): Promise<unknown> {
  if (!isRecord(value)) return value
  const output = { ...value }
  if (value.env !== undefined) {
    output.env = await protectRecord(value.env, `${label}:env`, store, created, onCreated)
  }
  if (value.headers !== undefined) {
    output.headers = await protectRecord(value.headers, `${label}:headers`, store, created, onCreated)
  }
  return output
}

export async function protectMcpSecrets(
  input: unknown,
  store: SecretStore,
  deleteSecret?: (secretRef: string) => Promise<void>,
  onCreated?: (secretRef: string) => void
): Promise<unknown> {
  const created: string[] = []
  try {
    if (Array.isArray(input)) {
      return await Promise.all(
        input.map((server, index) =>
          protectServer(server, `mcp:server-${index + 1}`, store, created, onCreated)
        )
      )
    }
    if (!isRecord(input)) return input
    if (isRecord(input.mcpServers) || isRecord(input.servers)) {
      const field = isRecord(input.mcpServers) ? 'mcpServers' : 'servers'
      const collection = input[field] as Record<string, unknown>
      return {
        ...input,
        [field]: Object.fromEntries(
          await Promise.all(
            Object.entries(collection).map(async ([name, server]) => [
              name,
              await protectServer(server, `mcp:${name}`, store, created, onCreated)
            ])
          )
        )
      }
    }
    return await protectServer(input, 'mcp:server', store, created, onCreated)
  } catch (error) {
    if (deleteSecret) {
      await Promise.allSettled(created.map((secretRef) => deleteSecret(secretRef)))
    }
    throw error
  }
}
