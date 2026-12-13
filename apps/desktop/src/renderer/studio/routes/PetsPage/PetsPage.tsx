import React from 'react'
import { useNavigate } from 'react-router-dom'
import type { EmptyProps } from '@agent2live/ui-kit'
import { ConfirmReplacePetModal, CreatePetModal, usePetsPage } from '@studio/pets'
import { PetsPageContent } from './PetsPageContent'

export const PetsPage: React.FC<EmptyProps> = () => {
  const navigate = useNavigate()
  const page = usePetsPage()

  return (
    <>
      <PetsPageContent
        query={page.query}
        pets={page.pets}
        error={page.error}
        openCreate={page.openCreate}
        onEnable={page.setPendingEnable}
      />
      <CreatePetModal
        open={page.createMode !== null}
        initialMode={page.createMode ?? 'live2d'}
        onClose={page.closeCreate}
        onCreated={(pet) => navigate(`/pets/${pet.id}`)}
      />
      {page.pendingEnable ? (
        <ConfirmReplacePetModal
          target={page.pendingEnable}
          current={page.current}
          busy={page.launchBusy}
          onClose={() => {
            if (!page.launchBusy) page.setPendingEnable(null)
          }}
          onConfirm={page.confirmEnable}
        />
      ) : null}
    </>
  )
}
