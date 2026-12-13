import React from 'react'
import type { EmptyProps } from '@agent2live/ui-kit'
import { ModelErrorCard } from './components/ModelErrorCard'
import { PetRuntimeView } from './components/PetRuntimeView'
import { usePetRuntime } from './hooks/usePetRuntime'
import { usePetWindowBinding } from './hooks/usePetWindowBinding'
import styles from './components/pet.module.scss'

export const PetApp: React.FC<EmptyProps> = () => {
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

  return <PetRuntimeView runtime={runtime} binding={binding} reloadKey={loader.reloadKey} />
}
