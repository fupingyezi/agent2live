type SecretStore = (input: { label: string; value: string }) => Promise<{ secretRef: string }>

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

async function protectManifest(
  value: unknown,
  index: number,
  store: SecretStore,
  created: string[],
  onCreated?: (secretRef: string) => void
): Promise<unknown> {
  if (!isRecord(value) || !isRecord(value.execution) || !isRecord(value.execution.headers)) {
    return value
  }
  const headers: Record<string, unknown> = {}
  for (const [name, entry] of Object.entries(value.execution.headers)) {
    if (typeof entry !== 'string' || entry.startsWith('secret:')) {
      headers[name] = entry
      continue
    }
    const { secretRef } = await store({
      label: `custom-tool:${String(value.id ?? index)}:${name}`,
      value: entry
    })
    created.push(secretRef)
    onCreated?.(secretRef)
    headers[name] = `secret:${secretRef}`
  }
  return {
    ...value,
    execution: { ...value.execution, headers }
  }
}

export async function protectCustomToolSecrets(
  input: unknown,
  store: SecretStore,
  deleteSecret?: (secretRef: string) => Promise<void>,
  onCreated?: (secretRef: string) => void
): Promise<unknown> {
  const created: string[] = []
  try {
    if (!Array.isArray(input)) {
      return await protectManifest(input, 0, store, created, onCreated)
    }
    return await Promise.all(
      input.map((entry, index) => protectManifest(entry, index, store, created, onCreated))
    )
  } catch (error) {
    if (deleteSecret) {
      await Promise.allSettled(created.map((secretRef) => deleteSecret(secretRef)))
    }
    throw error
  }
}
