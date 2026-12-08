import { describe, expect, it } from 'vitest'

import { IPC_CHANNELS } from '@desktop/shared'
import { mountModel } from '@renderer/shared'
import { queryKeys } from '@studio/api'
import { StudioError } from '@studio/components'
import { useJob } from '@studio/hooks'
import { SourceVersionModal } from '@studio/live2d'
import { createProviderConnectionFlow } from '@studio/providers'
import { CharactersPage } from '@studio/routes'
import { ArtWorkbench } from '@studio/art'
import { GenerationModal } from '@studio/art/components'

describe('Studio public module entry points', () => {
  it('resolves stable APIs through the shared path aliases', () => {
    expect(IPC_CHANNELS.getLocalServiceInfo).toBe('local-service:get-info')
    expect(IPC_CHANNELS.openPet).toBe('window:open-pet')
    expect(mountModel).toBeTypeOf('function')
    expect(queryKeys).toBeTypeOf('object')
    expect(StudioError).toBeTypeOf('function')
    expect(useJob).toBeTypeOf('function')
    expect(createProviderConnectionFlow).toBeTypeOf('function')
    expect(CharactersPage).toBeTypeOf('function')
    expect(ArtWorkbench).toBeTypeOf('function')
    expect(GenerationModal).toBeTypeOf('function')
    expect(SourceVersionModal).toBeTypeOf('function')
  })
})
