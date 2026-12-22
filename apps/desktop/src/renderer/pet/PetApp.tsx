import { ToolReview } from '@renderer/shared'
import React, { useState } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { NotificationProvider, type EmptyProps } from '@agent2live/ui-kit'
import { ModelErrorCard, PetRuntimeView } from './components'
import { usePetRuntime, usePetWindowBinding } from './hooks'
import styles from './components/Pet/pet.module.scss'

const PetAppContent: React.FC<EmptyProps> = () => {
  const loader = usePetRuntime()
  const binding = usePetWindowBinding(loader)
  const { runtime } = loader
  const { error } = binding

  if (runtime === null) {
    return (
      <main className={styles.app!} data-testid="pet-loading" aria-busy={loader.loading}>
        {error !== null ? (
          <ModelErrorCard
            hasPreviousFrame={false}
            onRetry={binding.retry}
            onOpenSettings={() => void window.agent2live.showStudio()}
          />
        ) : null}
      </main>
    )
  }

  return (
    <>
      <ToolReview petId={runtime.petId} />
      <PetRuntimeView runtime={runtime} binding={binding} reloadKey={loader.reloadKey} />
    </>
  )
}

export const PetApp: React.FC<EmptyProps> = () => {
  const [queryClient] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: false } } }))
  return (
    <QueryClientProvider client={queryClient}>
      <NotificationProvider>
        <PetAppContent />
      </NotificationProvider>
    </QueryClientProvider>
  )
}
