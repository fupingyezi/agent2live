import React from 'react'
import type { EmptyProps } from '@agent2live/ui-kit'
import { ModelErrorCard } from './ModelErrorCard'
import { PetCanvas } from './PetCanvas'
import styles from './pet.module.scss'
import { usePetRuntime } from './usePetRuntime'
import { usePetWindowBinding } from './usePetWindowBinding'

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

  return (
    <main className={styles.app!} data-testid="pet-ready">
      <PetCanvas
        runtime={runtime}
        onMetrics={binding.metrics}
        onReady={binding.ready}
        onError={binding.failed}
      />
      {error !== null ? (
        <ModelErrorCard
          hasPreviousFrame={binding.hasPreviousFrame}
          onRetry={binding.retry}
          onOpenSettings={() => void window.agent2live.showStudio()}
        />
      ) : null}
    </main>
  )
}
