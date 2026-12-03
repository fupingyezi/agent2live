import React from 'react'
import type {
  ArtProjectDto,
  ArtVersionDto,
  CharacterDto,
  PromptSpecV2,
  PromptVersionDto,
  PromptWorkspaceDto
} from '@studio/api'
import { Button, Modal, InlineNotice } from '@agent2live/ui-kit'
import type { AiJobRoutingController } from '../../../hooks/useAiJobRouting'
import type { PromptModalsController } from '../../../hooks/usePromptModals'
import type { PromptVersioningController } from '../../../hooks/usePromptVersioning'
import { useWorkbenchStore } from '../../../store'
import { ProjectInfoModal } from '../ProjectInfoModal/ProjectInfoModal'
import { VersionHistoryDrawer } from '../VersionHistoryDrawer/VersionHistoryDrawer'
import { ReferenceGalleryModal } from '../ReferenceGalleryModal'
import { PromptBlockModal } from '../PromptBlockModal'
import { FullPromptModal } from '../FullPromptModal'
import { RenameModal } from '../RenameModal'
import styles from './PromptModalsHost.module.scss'

export interface PromptModalsHostProps {
  project: ArtProjectDto
  character: CharacterDto | null
  characterTitle: string
  characterSummary: string | null
  workspace: PromptWorkspaceDto
  displaySpec: PromptSpecV2 | null
  readOnly: boolean
  selectedPromptVersion: PromptVersionDto | null
  artVersions: ArtVersionDto[]
  versionError: string | null
  modals: PromptModalsController
  versioning: PromptVersioningController
  ai: AiJobRoutingController
}

export const PromptModalsHost: React.FC<PromptModalsHostProps> = ({
  project,
  character,
  characterTitle,
  characterSummary,
  workspace,
  displaySpec,
  readOnly,
  selectedPromptVersion,
  artVersions,
  versionError,
  modals,
  versioning,
  ai
}) => (
  <>
    <ProjectInfoModal
      open={modals.projectInfoOpen}
      project={project}
      characterTitle={characterTitle}
      characterSummary={characterSummary}
      promptVersion={selectedPromptVersion ?? workspace.activePromptVersion}
      artVersions={artVersions}
      onClose={modals.closeProjectInfo}
    />

    <VersionHistoryDrawer
      open={modals.versionDrawerOpen}
      project={project}
      promptVersions={workspace.versions}
      selectedPromptVersionId={selectedPromptVersion?.id ?? null}
      onClose={modals.closeVersionDrawer}
      onSelectPromptVersion={modals.selectPromptVersion}
      onRollback={versioning.requestRollback}
    />

    <ReferenceGalleryModal
      open={modals.referenceGalleryOpen}
      spec={displaySpec}
      readOnly={readOnly}
      onClose={modals.closeReferences}
      onChange={(references) => useWorkbenchStore.getState().updateMaterialRefs(references)}
      onOpenReverse={() => {
        modals.closeReferences()
        ai.openReverse()
      }}
    />

    <PromptBlockModal
      open={modals.blockModal !== null}
      spec={displaySpec}
      block={modals.blockModal?.block ?? null}
      negative={modals.blockModal?.negative ?? false}
      readOnly={readOnly}
      saving={modals.modalSaving}
      error={modals.modalError}
      onClose={modals.closeBlockModal}
      onSave={modals.saveBlock}
      onDelete={modals.deleteBlock}
    />

    <FullPromptModal
      open={modals.fullPromptOpen}
      value={displaySpec?.fullPrompt ?? ''}
      readOnly={readOnly}
      saving={modals.modalSaving}
      error={modals.modalError}
      onClose={modals.closeFullPrompt}
      onSave={modals.saveFullPrompt}
    />

    <RenameModal
      open={modals.renameOpen}
      currentTitle={character?.title ?? characterTitle}
      saving={modals.modalSaving}
      error={modals.modalError}
      onClose={modals.closeRename}
      onSave={modals.saveRename}
    />

    <Modal
      open={versioning.pendingRollback !== null}
      title="回到旧版提示词"
      description="会新建一个版本，旧版本保持不变。"
      onOpenChange={(open) => {
        if (!open && !versioning.rollbackBusy) versioning.setPendingRollback(null)
      }}
    >
      <p>当前有未保存的提示词修改。</p>
      {versionError ? (
        <div>
          <InlineNotice tone="danger">{versionError}</InlineNotice>
        </div>
      ) : null}
      <div className={styles['modal-actions']!}>
        <Button
          variant="primary"
          disabled={versioning.rollbackBusy}
          onClick={() => {
            if (versioning.pendingRollback) void versioning.executeRollback(versioning.pendingRollback, true)
          }}
        >
          保存当前并回到此版
        </Button>
        <Button
          variant="secondary"
          disabled={versioning.rollbackBusy}
          onClick={() => {
            if (versioning.pendingRollback) void versioning.executeRollback(versioning.pendingRollback, false)
          }}
        >
          放弃修改并回到此版
        </Button>
        <Button
          variant="quiet"
          disabled={versioning.rollbackBusy}
          onClick={() => versioning.setPendingRollback(null)}
        >
          取消
        </Button>
      </div>
    </Modal>
  </>
)
