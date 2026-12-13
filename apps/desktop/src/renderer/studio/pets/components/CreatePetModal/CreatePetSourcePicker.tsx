import React from 'react'
import { FileDropZone, InlineNotice, Input, RadioGroup, Spinner } from '@agent2live/ui-kit'
import { formatDateTime } from '@studio/format'
import { useAssetUrl } from '@studio/hooks'
import type { PetEligibleModelDto } from '../../api'
import type { CreatePetForm } from './useCreatePetForm'
import styles from './CreatePetModal.module.scss'

export interface CreatePetSourcePickerProps {
  form: CreatePetForm
}

const SOURCE_OPTIONS = [
  { value: 'live2d', label: '从 Live2D 模型创建' },
  { value: 'import', label: '导入外部模型' }
]

const ModelOption: React.FC<{ model: PetEligibleModelDto }> = ({ model }) => {
  const preview = useAssetUrl(model.previewAssetId)
  return (
    <span className={styles.modelOption} data-state={model.available ? 'ready' : 'unavailable'}>
      <span className={styles.modelIdentity}>
        <span className={styles.modelThumb}>
          {preview.url === null ? (
            model.characterName.slice(0, 1)
          ) : (
            <img src={preview.url} alt={model.characterName} />
          )}
        </span>
        <span>
          <strong>{model.characterName}</strong>
          <small>
            {model.sourceKind === 'external_import' ? '外部模型' : 'Live2D 模型'} · 交付于
            {formatDateTime(model.releasedAt)}
          </small>
        </span>
      </span>
      <span>{model.available ? '已完成' : '不可用'}</span>
    </span>
  )
}

const Live2DModelPicker: React.FC<CreatePetSourcePickerProps> = ({ form }) => {
  const query = form.modelsQuery
  return (
    <section className={styles.section} aria-label="Live2D 模型">
      {query.isPending ? <Spinner label="正在加载可交付模型" /> : null}
      {query.isError ? <InlineNotice tone="danger">可交付模型加载失败，请稍后重试。</InlineNotice> : null}
      {query.isSuccess ? (
        <RadioGroup
          ariaLabel="Live2D 模型列表"
          options={query.data.map((model) => ({
            value: model.buildId,
            label: <ModelOption model={model} />,
            disabled: !model.available
          }))}
          value={form.selectedBuildId}
          onValueChange={form.setSelectedBuildId}
          className={styles.models!}
        />
      ) : null}
    </section>
  )
}

const ExternalModelPicker: React.FC<CreatePetSourcePickerProps> = ({ form }) => (
  <section className={styles.section} aria-label="外部模型">
    <FileDropZone
      label="选择 Live2D 模型包"
      accept=".zip,application/zip"
      disabled={form.busy}
      onFiles={(files) => {
        const file = files[0]
        if (file !== undefined) void form.importFile(file)
      }}
    >
      <span className={styles.dropTitle}>
        {form.imported === null ? '选择或拖入模型 ZIP' : form.imported.displayName}
      </span>
      <span className={styles.dropMeta}>
        {form.imported === null ? '导入前会检查路径、资源与运行时兼容性' : '模型包已通过检查'}
      </span>
    </FileDropZone>
    {form.imported === null ? null : (
      <label className={styles.nameField}>
        <span>桌宠名称</span>
        <Input value={form.name} onValueChange={form.setName} maxLength={100} />
      </label>
    )}
  </section>
)

export const CreatePetSourcePicker: React.FC<CreatePetSourcePickerProps> = ({ form }) => (
  <>
    <RadioGroup
      ariaLabel="桌宠来源"
      options={SOURCE_OPTIONS}
      value={form.mode}
      onValueChange={(value) => form.setMode(value === 'import' ? 'import' : 'live2d')}
    />
    {form.mode === 'live2d' ? <Live2DModelPicker form={form} /> : <ExternalModelPicker form={form} />}
    {form.error === null ? null : <InlineNotice tone="danger">{form.error}</InlineNotice>}
  </>
)
