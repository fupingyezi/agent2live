import { useEffect, useState } from 'react'
import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query'
import type { PetModelImportResult } from '@agent2live/contracts'
import {
  createPet,
  getPetRuntime,
  importPetModel,
  listEligibleModels,
  listPets,
  petKeys,
  startPetModelUpdate,
  type PetDto
} from '../../api'

export type CreatePetPrimaryAction = 'create' | 'update' | 'created'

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
  primaryAction: CreatePetPrimaryAction
  canSubmit: boolean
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
  const petsQuery = useQuery({
    queryKey: petKeys.list,
    queryFn: ({ signal }) => listPets(signal),
    enabled: input.open
  })
  const existingPet =
    mode === 'live2d' && selectedModel !== null
      ? (petsQuery.data?.find((pet) => pet.characterId === selectedModel.characterId) ?? null)
      : null
  const existingPetId = existingPet?.id ?? null
  const runtimeQuery = useQuery({
    queryKey: [...petKeys.detail(existingPetId ?? ''), 'preview-runtime'],
    queryFn: ({ signal }) => getPetRuntime(existingPetId ?? '', signal),
    enabled: input.open && existingPetId !== null
  })
  const primaryAction: CreatePetPrimaryAction =
    existingPet === null ? 'create' : runtimeQuery.data?.updateAvailable === true ? 'update' : 'created'
  const canSubmit =
    primaryAction === 'update' ||
    (primaryAction === 'create' && (mode === 'live2d' ? selectedModel !== null : imported !== null))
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
    existingPet,
    primaryAction,
    canSubmit,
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

async function submitExistingPetUpdate(
  selection: CreatePetSelection,
  queryClient: QueryClient,
  onCreated: (pet: PetDto) => void
): Promise<void> {
  const pet = selection.existingPet
  if (pet === null) return
  const result = await startPetModelUpdate(pet.id)
  if (result.kind === 'applied') {
    queryClient.setQueryData(petKeys.detail(pet.id), result.pet)
  } else {
    await window.agent2live.openPet({ launchId: result.launchId })
  }
  await Promise.all([
    queryClient.invalidateQueries({ queryKey: petKeys.list }),
    queryClient.invalidateQueries({ queryKey: petKeys.detail(pet.id) }),
    queryClient.invalidateQueries({ queryKey: [...petKeys.detail(pet.id), 'preview-runtime'] })
  ])
  onCreated(result.kind === 'applied' ? result.pet : pet)
}

function useCreatePetActions(selection: CreatePetSelection, onCreated: (pet: PetDto) => void) {
  const queryClient = useQueryClient()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const submit = async (): Promise<void> => {
    if (!selection.canSubmit || busy) return
    setBusy(true)
    setError(null)
    try {
      if (selection.primaryAction === 'update') {
        await submitExistingPetUpdate(selection, queryClient, onCreated)
        return
      }
      const request = createFromSelection(selection)
      if (request !== null) {
        const pet = await request
        await queryClient.invalidateQueries({ queryKey: petKeys.list })
        onCreated(pet)
      }
    } catch (reason) {
      const fallback = selection.primaryAction === 'update' ? '桌宠更新失败，请重试' : '桌宠创建失败，请重试'
      setError(reason instanceof Error ? reason.message : fallback)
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
