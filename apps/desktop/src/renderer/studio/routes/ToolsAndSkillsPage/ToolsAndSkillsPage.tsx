import React, { useMemo, useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useSearchParams } from 'react-router-dom'
import {
  Button,
  EmptyState,
  InlineNotice,
  Modal,
  PageHeader,
  SectionHeader,
  StatusPill,
  Switch,
  type EmptyProps
} from '@agent2live/ui-kit'
import type { PetExtensionItem } from '@agent2live/contracts'
import { ApiError } from '@studio/api'
import { StudioError, StudioLoading } from '@studio/components'
import {
  commitCustomTool,
  commitMcpImport,
  enableExtension,
  installSkill,
  listPetExtensions,
  previewCustomTool,
  previewMcpImport,
  previewSkill
} from '@studio/agent-management'
import styles from './ToolsAndSkillsPage.module.scss'

type ToolTab = 'tools' | 'mcp' | 'skills'

const TABS: Array<{ id: ToolTab; label: string }> = [
  { id: 'tools', label: '工具' },
  { id: 'mcp', label: 'MCP 服务' },
  { id: 'skills', label: '技能' }
]

function tabFrom(value: string | null): ToolTab {
  return value === 'mcp' || value === 'skills' ? value : 'tools'
}

function ItemRow({
  item,
  onToggle,
  busy
}: {
  item: PetExtensionItem
  onToggle?: (item: PetExtensionItem) => void
  busy: boolean
}) {
  return (
    <article
      className={styles['resource-row']!}
      data-testid={`${item.readOnly ? 'builtin' : 'custom'}-extension-${item.id}`}
    >
      <div className={styles['resource-copy']!}>
        <div className={styles['resource-title']!}>
          <strong>{item.name}</strong>
          <span>{'version' in item ? item.version : item.transport}</span>
        </div>
        <p>{item.description}</p>
        <div className={styles['resource-meta']!}>
          <StatusPill
            label={
              item.status === 'ready'
                ? '可用'
                : item.status === 'reauthorization_required'
                  ? '需要重新授权'
                  : item.status === 'needs_test'
                    ? '未测试'
                    : item.status === 'partial'
                      ? '部分可用'
                      : '不可用'
            }
            tone={
              item.status === 'ready'
                ? 'success'
                : item.status === 'unavailable'
                  ? 'danger'
                  : 'warning'
            }
          />
          <span>{item.source === 'builtin' ? '内置' : '自定义'}</span>
        </div>
      </div>
      {item.readOnly ? (
        <span className={styles['readonly-label']!}>只读</span>
      ) : (
        <Switch
          aria-label={`${item.name} 桌宠启用`}
          checked={item.enabled}
          busy={busy}
          onCheckedChange={() => onToggle?.(item)}
        />
      )}
    </article>
  )
}

export const ToolsAndSkillsPage: React.FC<EmptyProps> = () => {
  const [searchParams, setSearchParams] = useSearchParams()
  const tab = tabFrom(searchParams.get('tab'))
  const queryClient = useQueryClient()
  const [busyId, setBusyId] = useState<string | null>(null)
  const [modalOpen, setModalOpen] = useState(false)
  const [importText, setImportText] = useState('')
  const [skillFile, setSkillFile] = useState<File | null>(null)
  const [preview, setPreview] = useState<Record<string, unknown> | null>(null)
  const [importBusy, setImportBusy] = useState(false)
  const [importError, setImportError] = useState<string | null>(null)
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([])

  const query = useQuery({
    queryKey: ['extensions', 'pet-resources'],
    queryFn: ({ signal }) => listPetExtensions(signal)
  })

  const invalidate = (): Promise<void> =>
    queryClient.invalidateQueries({ queryKey: ['extensions', 'pet-resources'] })

  const selectTab = (next: ToolTab): void => {
    setSearchParams(next === 'tools' ? {} : { tab: next }, { replace: true })
  }

  const onTabKeyDown = (event: React.KeyboardEvent<HTMLElement>, index: number): void => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
    event.preventDefault()
    const next =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? TABS.length - 1
          : (index + (event.key === 'ArrowRight' ? 1 : -1) + TABS.length) % TABS.length
    selectTab(TABS[next]!.id)
    tabRefs.current[next]?.focus()
  }

  const toggle = async (item: PetExtensionItem): Promise<void> => {
    if (busyId) return
    setBusyId(item.id)
    try {
      await enableExtension(
        item.extensionKind,
        item.id,
        {
          ...(item.extensionKind === 'mcp' ? {} : { version: item.version }),
          contentHash: item.contentHash,
          enabled: !item.enabled
        },
        item.rowVersion
      )
      await invalidate()
    } catch (error) {
      setImportError(error instanceof ApiError ? error.message : '更新桌宠状态失败。')
    } finally {
      setBusyId(null)
    }
  }

  const beginImport = (): void => {
    setImportText('')
    setSkillFile(null)
    setPreview(null)
    setImportError(null)
    setModalOpen(true)
  }

  const previewImport = async (): Promise<void> => {
    if (importBusy) return
    setImportBusy(true)
    setImportError(null)
    try {
      if (tab === 'skills') {
        if (!skillFile) throw new Error('请选择技能 zip 包。')
        setPreview(await previewSkill(skillFile))
      } else {
        const parsed = JSON.parse(importText) as unknown
        setPreview(
          tab === 'mcp' ? await previewMcpImport(parsed) : await previewCustomTool(parsed)
        )
      }
    } catch (error) {
      setImportError(error instanceof ApiError ? error.message : (error as Error).message)
    } finally {
      setImportBusy(false)
    }
  }

  const confirmImport = async (): Promise<void> => {
    if (importBusy) return
    setImportBusy(true)
    setImportError(null)
    try {
      if (tab === 'skills') {
        if (!skillFile) throw new Error('请选择技能 zip 包。')
        await installSkill(skillFile)
      } else {
        const parsed = JSON.parse(importText) as unknown
        if (tab === 'mcp') await commitMcpImport(parsed)
        else await commitCustomTool(parsed)
      }
      setModalOpen(false)
      await invalidate()
    } catch (error) {
      setImportError(error instanceof ApiError ? error.message : (error as Error).message)
    } finally {
      setImportBusy(false)
    }
  }

  const groups = useMemo(() => {
    if (!query.data) return null
    return tab === 'tools' ? query.data.tools : tab === 'mcp' ? query.data.mcpServers : query.data.skills
  }, [query.data, tab])
  const label = tab === 'tools' ? '工具' : tab === 'mcp' ? 'MCP 服务' : '技能'

  return (
    <div className={`studio-page ${styles.page!}`} data-testid="tools-and-skills-page">
      <PageHeader
        eyebrow="桌宠能力"
        title="工具与技能"
        description="管理桌宠可使用的工具、MCP 服务与技能。"
        actions={
          <Button data-testid="open-extension-import" onClick={beginImport}>
            导入{label}
          </Button>
        }
      />

      <div
        className={styles.tabs!}
        role="tablist"
        aria-label="资源类型"
        onKeyDown={(event) => {
          const target = event.target as HTMLButtonElement
          const index = tabRefs.current.indexOf(target)
          if (index >= 0) onTabKeyDown(event, index)
        }}
      >
        {TABS.map((item, index) => (
          <button
            key={item.id}
            ref={(node) => {
              tabRefs.current[index] = node
            }}
            type="button"
            role="tab"
            aria-selected={tab === item.id}
            tabIndex={tab === item.id ? 0 : -1}
            onClick={() => selectTab(item.id)}
          >
            {item.label}
          </button>
        ))}
      </div>

      {importError && !modalOpen ? <InlineNotice tone="danger">{importError}</InlineNotice> : null}
      {query.isPending ? <StudioLoading label="正在加载桌宠资源…" /> : null}
      {query.isError ? (
        <StudioError error={query.error} onRetry={() => void query.refetch()} />
      ) : null}
      {groups ? (
        <div role="tabpanel" aria-label={label} tabIndex={0} className={styles.panel!}>
          <section aria-labelledby="pet-builtin-heading">
            <SectionHeader
              title={`桌宠内置${label}`}
              description="由应用发布并明确提供给桌宠的只读资源。"
            />
            <div id="pet-builtin-heading" className={styles['resource-list']!}>
              {groups.builtin.length > 0 ? (
                groups.builtin.map((item) => <ItemRow key={item.id} item={item} busy={false} />)
              ) : (
                <EmptyState icon="◇" title={`暂无桌宠内置${label}`} description="当前构建未发布此类资源。" />
              )}
            </div>
          </section>

          <section aria-labelledby="custom-resource-heading">
            <SectionHeader
              title={`自定义${label}`}
              description="导入的资源默认关闭，只允许桌宠阶段使用。"
            />
            <div id="custom-resource-heading" className={styles['resource-list']!}>
              {groups.custom.length > 0 ? (
                groups.custom.map((item) => (
                  <ItemRow
                    key={item.id}
                    item={item}
                    busy={busyId === item.id}
                    onToggle={(entry) => void toggle(entry)}
                  />
                ))
              ) : (
                <EmptyState
                  icon="＋"
                  title={`还没有自定义${label}`}
                  description="通过导入添加可用资源。"
                  action={<Button onClick={beginImport}>导入{label}</Button>}
                />
              )}
            </div>
          </section>
        </div>
      ) : null}

      <Modal
        open={modalOpen}
        onOpenChange={setModalOpen}
        title={`导入${label}`}
        description={tab === 'skills' ? '选择技能 zip 包并预览内容。' : '粘贴 JSON，确认预览后再保存。'}
        busy={importBusy}
        footer={
          <>
            <Button variant="quiet" disabled={importBusy} onClick={() => setModalOpen(false)}>
              取消
            </Button>
            <Button variant="quiet" busy={importBusy} onClick={() => void previewImport()}>
              预览
            </Button>
            <Button busy={importBusy} disabled={!preview} onClick={() => void confirmImport()}>
              保存
            </Button>
          </>
        }
      >
        <div className={styles.import!}>
          {importError ? <InlineNotice tone="danger">{importError}</InlineNotice> : null}
          {tab === 'skills' ? (
            <label>
              技能包
              <input
                type="file"
                accept=".zip,application/zip"
                onChange={(event) => {
                  setSkillFile(event.target.files?.[0] ?? null)
                  setPreview(null)
                }}
              />
            </label>
          ) : (
            <label>
              JSON 配置
              <textarea
                value={importText}
                rows={12}
                onChange={(event) => {
                  setImportText(event.target.value)
                  setPreview(null)
                }}
                spellCheck={false}
              />
            </label>
          )}
          {preview ? (
            <pre className={styles['preview-json']!}>{JSON.stringify(preview, null, 2)}</pre>
          ) : null}
        </div>
      </Modal>
    </div>
  )
}
