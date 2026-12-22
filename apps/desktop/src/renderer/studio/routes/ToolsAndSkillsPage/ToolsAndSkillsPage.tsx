import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useSearchParams } from 'react-router-dom'
import { BookOpen, FileArchive, MoreVertical, Server, Wrench, X } from 'lucide-react'
import {
  Button,
  ConfirmModal,
  Icon,
  InlineNotice,
  Input,
  Menu,
  Modal,
  SearchField,
  Switch,
  TabList,
  Textarea,
  type EmptyProps
} from '@agent2live/ui-kit'
import type { PetExtensionItem } from '@agent2live/contracts'
import { ApiError } from '@studio/api'
import { StudioError, StudioLoading } from '@studio/components'
import {
  ManagementPage,
  ResourceCard,
  ResourceRow,
  RowIconButton,
  StatusChip,
  TextKey,
  commitCustomTool,
  commitMcpImport,
  deleteExtension,
  enableExtension,
  installSkill,
  listPetExtensions,
  previewCustomTool,
  previewMcpImport,
  previewSkill,
  type ChipTone
} from '@studio/agent-management'
import styles from './ToolsAndSkillsPage.module.scss'

type ToolTab = 'tools' | 'mcp' | 'skills'

type SourceMode = 'paste' | 'upload' | 'manual'

interface McpEnvRow {
  id: number
  key: string
  value: string
}

interface McpManualDraft {
  name: string
  mode: 'local' | 'remote'
  command: string
  args: string[]
  env: McpEnvRow[]
  url: string
}

const TABS: Array<{ id: ToolTab; label: string }> = [
  { id: 'tools', label: '工具' },
  { id: 'mcp', label: 'MCP 服务' },
  { id: 'skills', label: '技能' }
]

const SOURCE_ITEMS: Record<'tools' | 'mcp', Array<{ id: SourceMode; label: string }>> = {
  tools: [
    { id: 'paste', label: '粘贴 JSON' },
    { id: 'upload', label: '上传文件' }
  ],
  mcp: [
    { id: 'paste', label: '粘贴 JSON' },
    { id: 'manual', label: '手动配置' }
  ]
}

const CONNECTION_MODES: Array<{ id: McpManualDraft['mode']; label: string }> = [
  { id: 'local', label: '本机启动' },
  { id: 'remote', label: '远程地址' }
]

const EMPTY_MCP_MANUAL: McpManualDraft = {
  name: '',
  mode: 'local',
  command: '',
  args: [],
  env: [],
  url: ''
}

// 空态按设计图展示可直接修改的样例，而不是提示文字。
const TOOL_JSON_SAMPLE = `{
  "id": "fetch-page",
  "name": "读取网页",
  "description": "抓取网址正文，转成纯文本",
  "version": "1.2.0",
  "request": { "method": "GET", "url": "https://api.example.com/extract" },
  "timeout": 20
}`

const MCP_JSON_SAMPLE = `{
  "mcpServers": {
    "filesystem": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "~/code"]
    },
    "github": {
      "type": "http",
      "url": "https://mcp.example.com/github"
    }
  }
}`

function tabFrom(value: string | null): ToolTab {
  return value === 'mcp' || value === 'skills' ? value : 'tools'
}

const RESOURCE_CHIP: Record<string, { label: string; tone: ChipTone }> = {
  ready: { label: '可用', tone: 'accent' },
  partial: { label: '部分可用', tone: 'warning' },
  needs_test: { label: '未测试', tone: 'neutral' },
  reauthorization_required: { label: '需要重新授权', tone: 'warning' },
  unavailable: { label: '不可用', tone: 'danger' },
  connected: { label: '已连接', tone: 'accent' },
  failed: { label: '连接失败', tone: 'danger' },
  pending: { label: '未测试', tone: 'neutral' },
  needs_auth: { label: '需要授权', tone: 'warning' }
}

const KIND_ICON: Record<PetExtensionItem['extensionKind'], React.ReactNode> = {
  tool: <Wrench size={18} strokeWidth={1.5} aria-hidden="true" />,
  mcp: <Server size={18} strokeWidth={1.5} aria-hidden="true" />,
  skill: <BookOpen size={18} strokeWidth={1.5} aria-hidden="true" />
}

function metaFor(item: PetExtensionItem): string {
  if (item.extensionKind === 'mcp') {
    return [item.description, item.transport === 'stdio' ? '本机' : '远程', `${item.toolCount} 个工具`].join(
      '　'
    )
  }
  if (item.extensionKind === 'skill') {
    return [
      item.description,
      `v${item.version}`,
      `${item.fileCount} 个文件`,
      `${item.allowedToolCount} 个工具`
    ].join('　')
  }
  return item.description
}

function chipFor(item: PetExtensionItem): { label: string; tone: ChipTone } {
  const entry =
    item.extensionKind === 'mcp' ? RESOURCE_CHIP[item.connectionStatus] : RESOURCE_CHIP[item.status]
  return entry ?? { label: '不可用', tone: 'danger' }
}

// 手动配置在提交前组装成与 JSON 导入一致的 mcpServers 载荷，走同一条归一化与测试连接链路。
function mcpManualPayload(draft: McpManualDraft): unknown {
  const name = draft.name.trim()
  const env = Object.fromEntries(
    draft.env.filter((row) => row.key.trim() !== '').map((row) => [row.key.trim(), row.value])
  )
  const config =
    draft.mode === 'local'
      ? { command: draft.command.trim(), args: draft.args, env }
      : { url: draft.url.trim() }
  return { mcpServers: { [name]: config } }
}

interface McpCandidate {
  blockingErrors?: unknown[]
}

function mcpCandidatesFrom(preview: Record<string, unknown> | null): McpCandidate[] {
  if (!preview) return []
  const candidates = preview.candidates
  return Array.isArray(candidates) ? (candidates as McpCandidate[]) : []
}

interface FileFieldProps {
  label: string
  fileName: string | null
  emptyText: string
  accept: string
  onSelect(file: File | null): void
}

const FileField: React.FC<FileFieldProps> = ({ label, fileName, emptyText, accept, onSelect }) => {
  const inputId = useId()
  return (
    <div className={styles.field!}>
      <span className={styles.fieldLabel!}>{label}</span>
      <label className={styles.fileRow!} htmlFor={inputId}>
        <input
          id={inputId}
          className={styles.fileInput!}
          type="file"
          accept={accept}
          onChange={(event) => onSelect(event.target.files?.[0] ?? null)}
        />
        <FileArchive size={14} strokeWidth={1.5} aria-hidden="true" />
        <span className={fileName ? styles.fileName! : styles['fileName-empty']!}>
          {fileName ?? emptyText}
        </span>
        <span className={styles.fileAction!}>{fileName ? '更换' : '选择文件'}</span>
      </label>
    </div>
  )
}

interface ItemRowProps {
  item: PetExtensionItem
  busy: boolean
  deleting: boolean
  onToggle?: (item: PetExtensionItem) => void
  onRequestDelete?: (item: PetExtensionItem) => void
}

const ItemRow: React.FC<ItemRowProps> = ({ item, busy, deleting, onToggle, onRequestDelete }) => {
  const chip = chipFor(item)
  const more = onRequestDelete ? (
    <Menu
      label={`${item.name} 更多操作`}
      trigger={
        <RowIconButton
          label={`${item.name} 更多操作`}
          icon={<MoreVertical size={18} strokeWidth={1.5} aria-hidden="true" />}
        />
      }
      placement="bottom-end"
      groups={[
        {
          id: 'actions',
          items: [
            {
              id: 'delete',
              label: '删除',
              tone: 'danger',
              disabled: deleting,
              onSelect: () => onRequestDelete(item)
            }
          ]
        }
      ]}
    />
  ) : null
  return (
    <ResourceRow
      icon={KIND_ICON[item.extensionKind]}
      name={item.name}
      chips={<StatusChip label={chip.label} tone={chip.tone} />}
      meta={metaFor(item)}
      testId={`${item.readOnly ? 'builtin' : 'custom'}-extension-${item.id}`}
      actions={
        <>
          {item.readOnly ? null : (
            <Switch
              aria-label={`${item.name} 桌宠启用`}
              checked={item.enabled}
              busy={busy}
              onCheckedChange={() => onToggle?.(item)}
            />
          )}
          {more}
        </>
      }
    />
  )
}

export const ToolsAndSkillsPage: React.FC<EmptyProps> = () => {
  const [searchParams, setSearchParams] = useSearchParams()
  const tab = tabFrom(searchParams.get('tab'))
  const queryClient = useQueryClient()
  const [keyword, setKeyword] = useState('')
  const [busyId, setBusyId] = useState<string | null>(null)
  const [modalOpen, setModalOpen] = useState(false)
  const [sourceMode, setSourceMode] = useState<SourceMode>('paste')
  const [importText, setImportText] = useState('')
  const [toolFile, setToolFile] = useState<File | null>(null)
  const [skillFile, setSkillFile] = useState<File | null>(null)
  const [manual, setManual] = useState<McpManualDraft>(EMPTY_MCP_MANUAL)
  const [argEditing, setArgEditing] = useState(false)
  const [envSeq, setEnvSeq] = useState(1)
  const [preview, setPreview] = useState<Record<string, unknown> | null>(null)
  const [previewBusy, setPreviewBusy] = useState(false)
  const [importBusy, setImportBusy] = useState(false)
  const [importError, setImportError] = useState<string | null>(null)
  const [pendingDelete, setPendingDelete] = useState<PetExtensionItem | null>(null)
  const [deleting, setDeleting] = useState(false)
  const previewSeqRef = useRef(0)

  const query = useQuery({
    queryKey: ['extensions', 'pet-resources'],
    queryFn: ({ signal }) => listPetExtensions(signal)
  })

  const invalidate = (): Promise<void> =>
    queryClient.invalidateQueries({ queryKey: ['extensions', 'pet-resources'] })

  const selectTab = (next: ToolTab): void => {
    setSearchParams(next === 'tools' ? {} : { tab: next }, { replace: true })
  }

  const runPreview = useCallback((load: () => Promise<Record<string, unknown>>): Promise<void> => {
    const seq = previewSeqRef.current + 1
    previewSeqRef.current = seq
    setPreviewBusy(true)
    return load()
      .then(
        (result) => {
          if (previewSeqRef.current !== seq) return
          setPreview(result)
          setImportError(null)
        },
        (error: unknown) => {
          if (previewSeqRef.current !== seq) return
          setPreview(null)
          setImportError(error instanceof ApiError ? error.message : (error as Error).message)
        }
      )
      .finally(() => {
        if (previewSeqRef.current === seq) setPreviewBusy(false)
      })
  }, [])

  // 粘贴 JSON 时自动校验：语法错误直接提示，合法内容送服务端预览。
  useEffect(() => {
    if (!modalOpen || tab === 'skills' || sourceMode !== 'paste') return
    const timer = setTimeout(() => {
      const text = importText.trim()
      if (!text) {
        setPreview(null)
        setImportError(null)
        return
      }
      let parsed: unknown
      try {
        parsed = JSON.parse(text)
      } catch {
        setPreview(null)
        setImportError('JSON 语法错误，请检查格式。')
        return
      }
      void runPreview(() => (tab === 'mcp' ? previewMcpImport(parsed) : previewCustomTool(parsed)))
    }, 500)
    return () => clearTimeout(timer)
  }, [importText, modalOpen, sourceMode, tab, runPreview])

  const onToolFile = (file: File | null): void => {
    setToolFile(file)
    setPreview(null)
    setImportError(null)
    if (!file) return
    file
      .text()
      .then((text) => {
        setImportText(text)
        const parsed: unknown = JSON.parse(text)
        return runPreview(() => previewCustomTool(parsed))
      })
      .catch((error: unknown) => {
        setImportError(error instanceof SyntaxError ? 'JSON 语法错误，请检查文件内容。' : '读取文件失败。')
      })
  }

  const onSkillFile = (file: File | null): void => {
    setSkillFile(file)
    setPreview(null)
    setImportError(null)
    if (file) void runPreview(() => previewSkill(file))
  }

  const updateManual = (patch: Partial<McpManualDraft>): void => {
    setManual({ ...manual, ...patch })
  }

  const commitArg = (value: string): void => {
    const trimmed = value.trim()
    if (trimmed) updateManual({ args: [...manual.args, trimmed] })
    setArgEditing(false)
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

  const remove = async (): Promise<void> => {
    const item = pendingDelete
    if (!item || deleting) return
    setDeleting(true)
    setImportError(null)
    try {
      await deleteExtension(
        item.extensionKind,
        item.id,
        item.extensionKind === 'skill' ? item.version : undefined
      )
      setPendingDelete(null)
      await invalidate()
    } catch (error) {
      setImportError(error instanceof ApiError ? error.message : '删除资源失败。')
    } finally {
      setDeleting(false)
    }
  }

  const beginImport = (): void => {
    setSourceMode('paste')
    setImportText('')
    setToolFile(null)
    setSkillFile(null)
    setManual(EMPTY_MCP_MANUAL)
    setArgEditing(false)
    setPreview(null)
    setImportError(null)
    setModalOpen(true)
  }

  const commit = async (): Promise<void> => {
    if (importBusy || previewBusy) return
    setImportBusy(true)
    setImportError(null)
    try {
      if (tab === 'skills') {
        if (!skillFile) throw new Error('请选择技能 zip 包。')
        await installSkill(skillFile)
      } else if (tab === 'mcp' && sourceMode === 'manual') {
        await commitMcpImport(mcpManualPayload(manual))
      } else {
        const parsed: unknown = JSON.parse(importText)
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
  const manualActive = tab === 'mcp' && sourceMode === 'manual'
  const mcpCandidates = manualActive ? [] : tab === 'mcp' ? mcpCandidatesFrom(preview) : []
  const mcpValidCount = mcpCandidates.filter((candidate) => !(candidate.blockingErrors ?? []).length).length
  const manualReady =
    manual.name.trim() !== '' &&
    (manual.mode === 'local' ? manual.command.trim() !== '' : manual.url.trim() !== '')
  const primaryLabel = manualActive
    ? '添加并测试'
    : tab === 'mcp'
      ? mcpValidCount > 0
        ? `添加 ${mcpValidCount} 个服务`
        : '添加服务'
      : '导入'
  const primaryDisabled =
    importBusy ||
    previewBusy ||
    (manualActive
      ? !manualReady
      : preview === null || importError !== null || (tab === 'mcp' && mcpValidCount === 0))
  const modalTitle = manualActive ? (
    <>
      添加 MCP 服务
      <span className={styles.modalNote!}>手动配置</span>
    </>
  ) : (
    `导入${label}`
  )
  const resultHeadLabel =
    tab === 'mcp'
      ? `识别到 ${mcpCandidates.length} 个服务`
      : tab === 'tools'
        ? '识别到 1 个工具'
        : '识别到 1 个技能'

  const matches = matchKeyword(keyword)
  const builtinItems = groups?.builtin.filter(matches) ?? []
  const customItems = groups?.custom.filter(matches) ?? []

  return (
    <ManagementPage
      title="工具与技能"
      tabs={
        <TabList
          variant="segmented"
          items={TABS}
          value={tab}
          label="资源类型"
          onValueChange={(id) => selectTab(id as ToolTab)}
        />
      }
      search={
        <SearchField
          value={keyword}
          onValueChange={setKeyword}
          placeholder="搜索名称或说明"
          clearLabel="清空搜索"
          aria-label="搜索名称或说明"
        />
      }
      actions={
        <Button data-testid="open-extension-import" onClick={beginImport}>
          导入{label}
        </Button>
      }
    >
      <div data-testid="tools-and-skills-page">
        {importError && !modalOpen ? <InlineNotice tone="danger">{importError}</InlineNotice> : null}
        {query.isPending ? <StudioLoading label="正在加载桌宠资源…" /> : null}
        {query.isError ? <StudioError error={query.error} onRetry={() => void query.refetch()} /> : null}
        {groups ? (
          <div role="tabpanel" aria-label={label} tabIndex={0} className={styles.panel!}>
            <ResourceCard
              title={`内置${label}`}
              count={builtinItems.length}
              empty={`当前构建未提供桌宠内置${label}。`}
            >
              {builtinItems.map((item) => (
                <ItemRow key={item.id} item={item} busy={false} deleting={deleting} />
              ))}
            </ResourceCard>
            <ResourceCard
              title={`自定义${label}`}
              count={customItems.length}
              empty={
                <span>
                  还没有自定义{label}
                  <TextKey onClick={beginImport}>导入{label}</TextKey>
                </span>
              }
            >
              {customItems.map((item) => (
                <ItemRow
                  key={item.id}
                  item={item}
                  busy={busyId === item.id}
                  deleting={deleting}
                  onToggle={(entry) => void toggle(entry)}
                  onRequestDelete={setPendingDelete}
                />
              ))}
            </ResourceCard>
          </div>
        ) : null}
      </div>

      <Modal
        open={modalOpen}
        onOpenChange={setModalOpen}
        title={modalTitle}
        busy={importBusy}
        className={styles.modal!}
        footer={
          <>
            <Button variant="quiet" disabled={importBusy} onClick={() => setModalOpen(false)}>
              取消
            </Button>
            <Button busy={importBusy} disabled={primaryDisabled} onClick={() => void commit()}>
              {primaryLabel}
            </Button>
          </>
        }
      >
        <div className={styles.import!}>
          {importError ? <InlineNotice tone="danger">{importError}</InlineNotice> : null}
          {tab === 'skills' ? null : (
            <TabList
              variant="segmented"
              size="sm"
              items={SOURCE_ITEMS[tab]}
              value={sourceMode}
              label="导入来源"
              onValueChange={(id) => {
                setSourceMode(id as SourceMode)
                setPreview(null)
                setImportError(null)
              }}
            />
          )}
          {tab === 'skills' ? (
            <FileField
              label="技能包"
              fileName={skillFile?.name ?? null}
              emptyText="未选择 zip 包"
              accept=".zip,application/zip"
              onSelect={onSkillFile}
            />
          ) : null}
          {tab === 'tools' && sourceMode === 'upload' ? (
            <FileField
              label="工具清单"
              fileName={toolFile?.name ?? null}
              emptyText="未选择 JSON 文件"
              accept=".json,application/json"
              onSelect={onToolFile}
            />
          ) : null}
          {tab !== 'skills' && sourceMode === 'paste' ? (
            <div className={styles.field!}>
              <span className={styles.fieldLabel!}>JSON 配置</span>
              <Textarea
                className={styles.jsonInput!}
                value={importText}
                rows={10}
                onValueChange={setImportText}
                placeholder={tab === 'mcp' ? MCP_JSON_SAMPLE : TOOL_JSON_SAMPLE}
                spellCheck={false}
              />
            </div>
          ) : null}
          {manualActive ? (
            <>
              <div className={styles.twoCol!}>
                <div className={styles.field!}>
                  <span className={styles.fieldLabel!}>名称</span>
                  <Input
                    value={manual.name}
                    onValueChange={(name) => updateManual({ name })}
                    placeholder="例如 filesystem"
                    aria-label="名称"
                  />
                </div>
                <div className={styles.field!}>
                  <span className={styles.fieldLabel!}>连接方式</span>
                  <TabList
                    variant="segmented"
                    size="sm"
                    items={CONNECTION_MODES}
                    value={manual.mode}
                    label="连接方式"
                    onValueChange={(id) => updateManual({ mode: id as McpManualDraft['mode'] })}
                  />
                </div>
              </div>
              {manual.mode === 'local' ? (
                <>
                  <div className={styles.field!}>
                    <span className={styles.fieldLabel!}>启动命令</span>
                    <Input
                      value={manual.command}
                      onValueChange={(command) => updateManual({ command })}
                      placeholder="npx"
                      aria-label="启动命令"
                    />
                  </div>
                  <div className={styles.field!}>
                    <span className={styles.fieldLabel!}>参数</span>
                    <div className={styles.argList!}>
                      {manual.args.map((arg, index) => (
                        <span key={`${arg}-${index}`} className={styles.argChip!}>
                          {arg}
                          <Icon
                            interactive
                            size={12}
                            glyphSize={8}
                            strokeWidth={2}
                            label={`删除参数 ${arg}`}
                            className={styles.argRemove!}
                            onClick={() => updateManual({ args: manual.args.filter((_, i) => i !== index) })}
                          >
                            <X size={8} strokeWidth={2} aria-hidden="true" />
                          </Icon>
                        </span>
                      ))}
                      {argEditing ? (
                        <Input
                          className={styles.argInput!}
                          appearance="borderless"
                          autoFocus
                          placeholder="参数"
                          aria-label="新参数"
                          onBlur={(event) => commitArg(event.target.value)}
                          onKeyDown={(event) => {
                            if (event.key === 'Enter') commitArg(event.currentTarget.value)
                            if (event.key === 'Escape') setArgEditing(false)
                          }}
                        />
                      ) : (
                        <Button
                          variant="quiet"
                          className={styles.argAdd!}
                          onClick={() => setArgEditing(true)}
                        >
                          + 添加参数
                        </Button>
                      )}
                    </div>
                  </div>
                </>
              ) : (
                <div className={styles.field!}>
                  <span className={styles.fieldLabel!}>远程地址</span>
                  <Input
                    value={manual.url}
                    onValueChange={(url) => updateManual({ url })}
                    placeholder="https://…"
                    aria-label="远程地址"
                  />
                </div>
              )}
              <div className={styles.field!}>
                <div className={styles.fieldLabelRow!}>
                  <span className={styles.fieldLabel!}>环境变量</span>
                  <span className={styles.fieldHint!}>值可为密钥</span>
                </div>
                <div className={styles.envGroup!}>
                  {manual.env.map((row) => (
                    <div key={row.id} className={styles.envRow!}>
                      <Input
                        className={styles.envKey!}
                        value={row.key}
                        onValueChange={(key) =>
                          updateManual({
                            env: manual.env.map((entry) => (entry.id === row.id ? { ...entry, key } : entry))
                          })
                        }
                        placeholder="KEY"
                        aria-label="环境变量名"
                      />
                      <Input
                        className={styles.envValue!}
                        value={row.value}
                        onValueChange={(value) =>
                          updateManual({
                            env: manual.env.map((entry) =>
                              entry.id === row.id ? { ...entry, value } : entry
                            )
                          })
                        }
                        placeholder="VALUE"
                        aria-label="环境变量值"
                      />
                      <Icon
                        interactive
                        size={12}
                        strokeWidth={2}
                        label="删除环境变量"
                        className={styles.argRemove!}
                        onClick={() =>
                          updateManual({ env: manual.env.filter((entry) => entry.id !== row.id) })
                        }
                      >
                        <X size={12} strokeWidth={2} aria-hidden="true" />
                      </Icon>
                    </div>
                  ))}
                </div>
                <Button
                  variant="quiet"
                  className={styles.envAdd!}
                  onClick={() => {
                    updateManual({ env: [...manual.env, { id: envSeq, key: '', value: '' }] })
                    setEnvSeq(envSeq + 1)
                  }}
                >
                  添加变量
                </Button>
              </div>
            </>
          ) : null}
          {!manualActive && preview ? (
            <div className={styles.result!}>
              <div className={styles.resultHead!}>
                <span>{resultHeadLabel}</span>
                <span className={styles.resultOk!}>{previewBusy ? '校验中…' : '校验通过'}</span>
              </div>
              <pre className={styles.resultBody!}>{JSON.stringify(preview, null, 2)}</pre>
            </div>
          ) : null}
        </div>
      </Modal>

      <ConfirmModal
        open={pendingDelete !== null}
        title={pendingDelete ? `删除 ${pendingDelete.name}` : '删除资源'}
        confirmLabel="删除"
        busy={deleting}
        onCancel={() => setPendingDelete(null)}
        onConfirm={() => void remove()}
      >
        <p>删除后该资源从桌宠移除，历史运行记录不受影响。</p>
      </ConfirmModal>
    </ManagementPage>
  )
}

function matchKeyword(keyword: string) {
  return (item: PetExtensionItem): boolean => {
    const text = keyword.trim().toLowerCase()
    if (!text) return true
    return item.name.toLowerCase().includes(text) || item.description.toLowerCase().includes(text)
  }
}
