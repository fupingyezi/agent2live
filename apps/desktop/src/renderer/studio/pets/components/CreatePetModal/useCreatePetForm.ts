import { useEffect, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import type { PetModelImportResult } from '@agent2live/contracts'
import { createPet, importPetModel, listEligibleModels, petKeys, type PetDto } from '../../api'

export interface CreatePetForm {
  mode: 'live2d' | 'import'
  setMode(mode: 'live2d' | 'import'): void
  selectedModelId: string | null
  setSelectedModelId(modelId: string): void
  imported: PetModelImportResult | null
  name: string
  setName(name: string): void
  busy: boolean
  error: string | null
  canCreate: boolean
  modelsQuery: ReturnType<typeof useEligibleModels>
  importFile(file: File): Promise<void>
  submit(): Promise<void>
}

function useEligibleModels(open: boolean, mode: 'live2d' | 'import') {
  return useQuery({
    queryKey: petKeys.eligibleModels,
    queryFn: ({ signal }) => listEligibleModels(signal),
    enabled: open && mode === 'live2d'
  })
}

export function useCreatePetForm(input: {
  open: boolean
  initialMode: 'live2d' | 'import'
  onCreated(pet: PetDto): void
}): CreatePetForm {
  const selection = useCreatePetSelection(input)
  const actions = useCreatePetActions(selection, input.onCreated)
  return { ...selection, ...actions }
}

function useCreatePetSelection(input: { open: boolean; initialMode: 'live2d' | 'import' }) {
  const [mode, setMode] = useState<'live2d' | 'import'>(input.initialMode)
  const [selectedModelId, setSelectedModelId] = useState<string | null>(null)
  const [imported, setImported] = useState<PetModelImportResult | null>(null)
  const [name, setName] = useState('')
  const modelsQuery = useEligibleModels(input.open, mode)

  useEffect(() => {
    if (!input.open) return
    setMode(input.initialMode)
    setSelectedModelId(null)
    setImported(null)
    setName('')
  }, [input.initialMode, input.open])

  const selectedModel =
    modelsQuery.data?.find((model) => model.modelId === selectedModelId && model.available) ?? null
  const canCreate = mode === 'live2d' ? selectedModel !== null : imported !== null
  return {
    mode,
    setMode,
    selectedModelId,
    setSelectedModelId,
    imported,
    setImported,
    name,
    setName,
    selectedModel,
    canCreate,
    modelsQuery
  }
}

type CreatePetSelection = ReturnType<typeof useCreatePetSelection>

function createFromSelection(selection: CreatePetSelection): Promise<PetDto> | null {
  if (selection.mode === 'live2d') {
    if (selection.selectedModel === null) return null
    return createPet({
      source: 'live2d',
      modelId: selection.selectedModel.modelId,
      characterId: selection.selectedModel.characterId
    })
  }
  if (selection.imported === null) return null
  return createPet({
    source: 'import',
    importId: selection.imported.importId,
    ...(selection.name.trim().length === 0 ? {} : { name: selection.name.trim() })
  })
}

function useCreatePetActions(selection: CreatePetSelection, onCreated: (pet: PetDto) => void) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const submit = async (): Promise<void> => {
    if (!selection.canCreate || busy) return
    setBusy(true)
    setError(null)
    try {
      const request = createFromSelection(selection)
      if (request !== null) onCreated(await request)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '桌宠创建失败，请重试')
    } finally {
      setBusy(false)
    }
  }

  const importFile = async (file: File): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      const result = await importPetModel(file)
      selection.setImported(result)
      selection.setName(result.displayName)
    } catch (reason) {
      selection.setImported(null)
      setError(reason instanceof Error ? reason.message : '模型包导入失败，请检查文件')
    } finally {
      setBusy(false)
    }
  }

  return { busy, error, importFile, submit }
}
