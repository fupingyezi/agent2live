import React from 'react'
import type { Meta, StoryObj } from '@storybook/react-vite'
import { action } from 'storybook/actions'
import { expect, userEvent, within } from 'storybook/test'
import {
  Check,
  ChevronRight,
  Clock3,
  Copy,
  EllipsisVertical,
  HelpCircle,
  History,
  Image as ImageIcon,
  Layers,
  Maximize2,
  MessageCirclePlus,
  Pencil,
  Play,
  Plus,
  RotateCcw,
  Send,
  ShieldAlert,
  Sparkles,
  Square,
  Trash2,
  TriangleAlert,
  X
} from 'lucide-react'
import {
  Banner,
  Button,
  ChatAttachment,
  ChatAssistantMark,
  ChatComposer,
  ChatHistory,
  ChatMessage,
  ChatMessageActions,
  ChatNoticeCard,
  ChatPanel,
  ChatResultCard,
  ChatRunHeader,
  ChatRunTrace,
  Icon,
  Pill,
  Select,
  TechnicalDetailsDisclosure
} from '../index'
import { StoryGrid, StoryPanel, StoryStack, StoryViewportFrame } from './story-ui'

const chatResultImage = new URL('./assets/chat-result.png', import.meta.url).href

const meta = {
  title: 'Chat',
  parameters: { layout: 'fullscreen' }
} satisfies Meta

export default meta

type Story = StoryObj<typeof meta>

const openHistory = action('history-open')

const startChat = action('chat-start')

const openMore = action('more-open')

const addAttachment = action('attachment-add')

const sendMessage = action('message-send')

const changeModel = action('model-change')

const manageModels = action('model-manage')

interface ChatPreviewProps {
  title: string
  subtitle?: string
  children: React.ReactNode
  composer?: React.ReactNode
  dock?: React.ReactNode
}

const ChatPreview: React.FC<ChatPreviewProps> = ({
  title,
  subtitle = '当前对话',
  children,
  composer,
  dock
}) => (
  <div style={{ height: '560px' }}>
    <ChatPanel
      title={title}
      subtitle={subtitle}
      leading={<ChatAssistantMark />}
      headerActions={
        <>
          <Icon interactive label="历史消息" size={26} glyphSize={16} strokeWidth={1.7} onClick={openHistory}>
            <History />
          </Icon>
          <Icon interactive label="新对话" size={26} glyphSize={16} strokeWidth={1.7} onClick={startChat}>
            <MessageCirclePlus />
          </Icon>
          <Icon interactive label="更多" size={26} glyphSize={16} strokeWidth={1.7} onClick={openMore}>
            <EllipsisVertical />
          </Icon>
        </>
      }
      dock={dock}
      composer={composer}
    >
      {children}
    </ChatPanel>
  </div>
)

interface PreviewMessageProps {
  align: 'start' | 'end'
  name?: string
  children: React.ReactNode
  attachments?: React.ReactNode
  actions?: React.ReactNode
}

const PreviewMessage: React.FC<PreviewMessageProps> = ({
  align,
  name,
  children,
  attachments = null,
  actions
}) => (
  <ChatMessage
    align={align}
    {...(name === undefined ? {} : { author: name })}
    {...(attachments === null ? {} : { leading: attachments })}
    {...(actions === undefined ? {} : { actions })}
  >
    {children}
  </ChatMessage>
)

interface PreviewPaperProps {
  icon: React.ReactNode
  name: string
  meta: string
}

const PreviewPaper: React.FC<PreviewPaperProps> = ({ icon, name, meta }) => (
  <ChatAttachment name={name} description={meta} icon={icon} />
)

interface PreviewComposerProps {
  placeholder?: string
  disabled?: boolean
  inputRef?: React.RefObject<HTMLTextAreaElement>
}

const PreviewComposer: React.FC<PreviewComposerProps> = ({
  placeholder = '描述问题，或补充说明',
  disabled = false,
  inputRef
}) => {
  const [value, setValue] = React.useState('')
  return (
    <ChatComposer
      label="消息"
      placeholder={placeholder}
      value={value}
      onValueChange={setValue}
      disabled={disabled}
      {...(inputRef === undefined ? {} : { inputRef })}
      leadingAction={
        <Icon interactive label="添加附件" size={26} glyphSize={16} strokeWidth={1.7} onClick={addAttachment}>
          <Plus />
        </Icon>
      }
      modelSelect={(composerAnchor) => (
        <Select
          aria-label="对话模型"
          defaultValue="deepseek-flash"
          placement="top"
          size="sm"
          tone="accent"
          menuWidth="content"
          menuMaxHeight={320}
          menuAnchorRef={composerAnchor}
          disabled={disabled}
          onValueChange={changeModel}
          menuHeader={
            <div style={{ display: 'flex', width: '100%', alignItems: 'center' }}>
              <span style={{ fontSize: '11px', fontWeight: 500 }}>对话模型</span>
              <span style={{ flex: '1 1 auto' }} />
              <span style={{ color: 'var(--a2l-color-text-faint)', fontSize: '9.5px' }}>
                只列已连接的供应商
              </span>
            </div>
          }
          menuFooter={
            <button
              type="button"
              onClick={manageModels}
              style={{
                display: 'flex',
                width: '100%',
                alignItems: 'center',
                gap: '6px',
                padding: 0,
                color: 'var(--a2l-color-text-secondary)',
                background: 'transparent',
                border: 0,
                font: 'inherit',
                cursor: 'pointer'
              }}
            >
              前往模型库管理
              <span style={{ flex: '1 1 auto' }} />
              <ChevronRight size={12} aria-hidden="true" />
            </button>
          }
        >
          <optgroup label="DeepSeek">
            <option value="deepseek-flash" data-badge="看图">
              DeepSeek-V4.1-Flash
            </option>
            <option value="deepseek-pro" data-badge="文本" data-badge-tone="muted">
              DeepSeek-V4-Pro
            </option>
          </optgroup>
          <optgroup label="智谱 GLM">
            <option value="glm" data-badge="看图">
              GLM-5.4
            </option>
            <option value="glm-failed" disabled data-badge="不可选" data-badge-tone="muted">
              GLM-5.3 Flash
            </option>
          </optgroup>
        </Select>
      )}
      submitLabel="发送"
      onSubmit={sendMessage}
    />
  )
}

const HistoryContents: React.FC<{ empty?: boolean }> = ({ empty = false }) => (
  <div>
    <ChatHistory
      empty={empty ? '还没有别的对话。新建对话后，旧对话会保留在这里。' : undefined}
      groups={
        empty
          ? []
          : [
              {
                id: 'today',
                label: '今天',
                items: [
                  {
                    id: 'hair',
                    title: '发梢和肩线对不齐',
                    updatedAt: '刚刚',
                    current: true
                  },
                  {
                    id: 'collar',
                    title: '领口高光压低一点',
                    updatedAt: '11:04',
                    draft: true
                  }
                ]
              },
              {
                id: 'yesterday',
                label: '昨天',
                items: [
                  { id: 'tail', title: '尾巴那层先别动', updatedAt: '21:40' },
                  { id: 'eye', title: '左眼高光位置', updatedAt: '19:02' }
                ]
              },
              {
                id: 'earlier',
                label: '更早',
                items: [
                  { id: 'outline', title: '整身轮廓再看一遍', updatedAt: '11-30' },
                  { id: 'fringe', title: '前发和眉眼分开', updatedAt: '11-28' }
                ]
              }
            ]
      }
    />
    {empty ? null : (
      <div
        style={{
          display: 'flex',
          height: '34px',
          padding: '0 12px',
          alignItems: 'center',
          gap: '6px',
          borderTop: 'var(--a2l-border-width) solid var(--a2l-color-surface-subtle)',
          color: 'var(--a2l-color-text-secondary)',
          fontSize: 'var(--a2l-text-meta-size)'
        }}
      >
        <span>查看全部历史</span>
        <span style={{ flex: '1 1 auto' }} />
        <span style={{ color: 'var(--a2l-color-text-faint)', fontSize: 'var(--a2l-text-caption-size)' }}>
          最近 20 条
        </span>
        <ChevronRight size={12} aria-hidden="true" />
      </div>
    )}
  </div>
)

const HistoryPreview: React.FC<{ empty?: boolean }> = ({ empty = false }) => (
  <div style={{ height: '560px' }}>
    <ChatPanel
      title="图层助手"
      subtitle={empty ? '共 1 条' : '共 12 条'}
      leading={<ChatAssistantMark />}
      mode="history"
      history={<HistoryContents empty={empty} />}
      headerActions={
        <>
          <Icon
            interactive
            label="返回当前对话"
            size={26}
            glyphSize={16}
            strokeWidth={1.7}
            pressed
            onClick={openHistory}
          >
            <History />
          </Icon>
          <Icon interactive label="新对话" size={26} glyphSize={16} strokeWidth={1.7} onClick={startChat}>
            <MessageCirclePlus />
          </Icon>
          <Icon interactive label="更多" size={26} glyphSize={16} strokeWidth={1.7} onClick={openMore}>
            <EllipsisVertical />
          </Icon>
        </>
      }
      composer={<PreviewComposer />}
    >
      <></>
    </ChatPanel>
  </div>
)

interface ChatRunStripProps {
  title: string
  time: string
}

const ChatRunStrip: React.FC<ChatRunStripProps> = ({ title, time }) => (
  <div
    style={{
      display: 'flex',
      minHeight: '34px',
      padding: '8px 10px',
      alignItems: 'center',
      gap: '6px',
      border: 'var(--a2l-border-width) solid var(--a2l-color-border)',
      borderRadius: 'var(--a2l-radius-md)',
      background: 'var(--a2l-color-surface)'
    }}
  >
    <Clock3 size={14} color="var(--a2l-color-text-muted)" aria-hidden="true" />
    <span style={{ flex: '1 1 auto', fontSize: '11px' }}>{title}</span>
    <span style={{ color: 'var(--a2l-color-text-faint)', fontSize: '10px' }}>{time}</span>
  </div>
)

export const ChatMessages: Story = {
  render: () => (
    <StoryGrid columns={3} gap={28} maxWidth={1328} minItemWidth={400}>
      <StoryPanel title="纯文本">
        <StoryStack gap={10}>
          <PreviewMessage align="end">把眼睛的高光调亮一点，眉毛别动。</PreviewMessage>
          <PreviewMessage align="end">发梢的透明度也降一点。</PreviewMessage>
        </StoryStack>
      </StoryPanel>
      <StoryPanel title="文件与图片">
        <PreviewMessage
          align="end"
          attachments={
            <StoryStack gap={4}>
              <PreviewPaper icon={<Layers size={14} />} name="图层文档.psd" meta="2.4 MB · 24 个图层" />
              <PreviewPaper icon={<ImageIcon size={14} />} name="眼睛-高光.png" meta="1080 × 720" />
            </StoryStack>
          }
        >
          高光参考这张。
        </PreviewMessage>
      </StoryPanel>
      <StoryPanel title="选区与引用">
        <PreviewMessage
          align="end"
          attachments={
            <StoryStack gap={4}>
              <PreviewPaper icon={<Layers size={14} />} name="选区" meta="眼睛、眉毛 2 个图层" />
              <PreviewPaper icon={<Pill>立绘</Pill>} name="当前立绘" meta="第 3 版" />
            </StoryStack>
          }
        >
          只重画选区里的眼睛，光照方向按第 3 版。
        </PreviewMessage>
      </StoryPanel>
    </StoryGrid>
  ),
  play: async ({ canvasElement }) => {
    const attachments = Array.from(canvasElement.querySelectorAll<HTMLElement>('[data-chat-attachment]'))
    await expect(attachments).toHaveLength(4)
    for (const attachment of attachments) {
      await expect(attachment.getBoundingClientRect().height).toBe(30)
    }
  }
}

const runNameStyle: React.CSSProperties = { display: 'flex', alignItems: 'center', gap: '7px' }

const runNameTextStyle: React.CSSProperties = {
  color: 'var(--a2l-color-text-muted)',
  fontSize: 'var(--a2l-text-meta-size)'
}

/** 设计稿里的助手名行：22px 星标加一行称呼。 */
const PreviewRunName: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <div style={runNameStyle}>
    <ChatAssistantMark />
    <span style={runNameTextStyle}>{children}</span>
  </div>
)

export const ChatRunStates: Story = {
  render: () => (
    <StoryGrid columns={3} gap={28} maxWidth={1328} minItemWidth={400}>
      <StoryPanel title="B1 思考中">
        <StoryStack gap={10}>
          <PreviewMessage align="end">眼睛再亮一点。</PreviewMessage>
          <StoryStack gap={8}>
            <PreviewRunName>图层助手</PreviewRunName>
            <ChatRunTrace
              label="正在重绘选区内的 2 个图层"
              elapsed="12s"
              onExpandedChange={action('run-expand')}
            />
          </StoryStack>
        </StoryStack>
      </StoryPanel>
      <StoryPanel title="B2 展开步骤">
        <StoryStack gap={8}>
          <PreviewRunName>图层助手</PreviewRunName>
          <ChatRunTrace
            label="正在重绘选区内的 2 个图层"
            elapsed="12s"
            onExpandedChange={action('run-collapse')}
            defaultExpanded
            steps={[
              { id: 'read', label: '读取选区与图层命名', elapsed: '0.4s', status: 'completed' },
              { id: 'light', label: '比对光照方向', elapsed: '1.8s', status: 'completed' },
              { id: 'write', label: '写入图层', elapsed: '5.5s', status: 'running' }
            ]}
            moreLabel="其余 2 步"
            action={
              <span style={{ color: 'var(--a2l-color-accent-strong)', fontSize: '10px' }}>后台运行</span>
            }
          />
        </StoryStack>
      </StoryPanel>
      <StoryPanel title="B3 结束后收起">
        <StoryStack gap={10}>
          <PreviewMessage align="end">眼睛再亮一点。</PreviewMessage>
          <StoryStack gap={8}>
            <PreviewRunName>图层助手</PreviewRunName>
            <ChatRunTrace label="读选区、比对光照、写入 3 个图层" elapsed="42s" status="completed" />
          </StoryStack>
          <PreviewMessage align="start">眼睛高光提亮一档，眉毛保持原样。</PreviewMessage>
        </StoryStack>
      </StoryPanel>
      <StoryPanel title="E3 已停止">
        <StoryStack gap={8}>
          <PreviewRunName>图层助手</PreviewRunName>
          <ChatRunTrace
            label="在写入前停止"
            elapsed="42s"
            status="stopped"
            defaultExpanded
            steps={[
              { id: 'read', label: '读取选区与图层命名', elapsed: '0.4s', status: 'completed' },
              { id: 'plan', label: '生成改动方案', elapsed: '6.1s', status: 'completed' },
              { id: 'write', label: '写入图层', elapsed: '已停止', status: 'stopped' }
            ]}
          />
          <ChatResultCard
            title="已停止"
            meta="42s"
            icon={<TriangleAlert size={16} style={{ color: 'var(--a2l-color-warning)' }} />}
            actions={
              <>
                <Button size="sm" variant="primary" onClick={action('run-resume')}>
                  继续这一任务
                </Button>
                <Button size="sm" variant="quiet" onClick={action('run-undo')}>
                  撤销已写入的 1 个
                </Button>
              </>
            }
          >
            已写入的 1 个图层保留，其余 2 个没有动。
          </ChatResultCard>
        </StoryStack>
      </StoryPanel>
      <StoryPanel title="D3 权限请求">
        <StoryStack gap={8}>
          <PreviewRunName>图层助手</PreviewRunName>
          <ChatNoticeCard
            tone="warning"
            title="需要许可"
            meta="本次任务内有效"
            icon={<ShieldAlert size={16} />}
            actions={
              <>
                <Button size="sm" variant="primary" onClick={action('approval-allow')}>
                  允许
                </Button>
                <Button size="sm" variant="quiet" onClick={action('approval-deny')}>
                  拒绝
                </Button>
              </>
            }
          >
            读取图层文档的 24 个图层名，用来判断选区属于哪一层。
          </ChatNoticeCard>
        </StoryStack>
      </StoryPanel>
      <StoryPanel title="D4 问题澄清">
        <StoryStack gap={8}>
          <PreviewRunName>图层助手</PreviewRunName>
          <ChatNoticeCard
            tone="accent"
            title="需要确认"
            meta="等待回答"
            icon={<HelpCircle size={16} />}
            note="选择一项，或直接输入"
            actions={
              <Button size="sm" variant="primary" onClick={action('question-answer')}>
                提交回答
              </Button>
            }
          >
            这次只重绘眼睛，还是连眉毛一起？
            <StoryStack gap={6}>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px' }}>
                {['只改眼睛', '连眉毛', '框选范围'].map((option) => (
                  <Button key={option} size="sm" variant="secondary" onClick={action(`question-${option}`)}>
                    {option}
                  </Button>
                ))}
              </div>
            </StoryStack>
          </ChatNoticeCard>
        </StoryStack>
      </StoryPanel>
    </StoryGrid>
  ),
  play: async ({ canvasElement }) => {
    const traces = Array.from(canvasElement.querySelectorAll<HTMLElement>('[data-chat-run-trace]'))
    await expect(traces).toHaveLength(4)
    const header = traces[0]?.querySelector<HTMLElement>('[data-chat-run-header]')
    await expect(header).not.toBeNull()
    await expect(header!.getBoundingClientRect().height).toBe(34)
    const collapsed = traces[0]?.querySelectorAll('[data-chat-run-trace] li') ?? []
    await expect(collapsed).toHaveLength(0)
    const steps = traces[1]?.querySelectorAll('li') ?? []
    await expect(steps).toHaveLength(3)
    for (const step of Array.from(steps)) {
      await expect(step.getBoundingClientRect().height).toBe(26)
    }
  }
}

export const ChatMessageStates: Story = {
  render: () => (
    <StoryGrid columns={3} gap={28} maxWidth={1328} minItemWidth={400}>
      <StoryPanel title="E1 消息操作">
        <StoryStack gap={10}>
          <PreviewMessage align="end">发梢的透明度也降一点。</PreviewMessage>
          <PreviewMessage align="start" name="图层助手">
            发梢透明度从 0.9 降到 0.75，其余不动。
          </PreviewMessage>
          <PreviewMessage
            align="end"
            actions={
              <ChatMessageActions
                align="end"
                actions={[
                  { label: '复制', icon: <Copy size={14} />, onSelect: action('message-copy') },
                  {
                    label: '编辑后重发',
                    icon: <Pencil size={14} />,
                    onSelect: action('message-edit')
                  },
                  { label: '删除', icon: <Trash2 size={14} />, onSelect: action('message-delete') }
                ]}
              />
            }
          >
            把眼睛的高光调亮一点，眉毛别动。
          </PreviewMessage>
          <PreviewMessage
            align="start"
            name="图层助手"
            actions={
              <ChatMessageActions
                align="start"
                actions={[
                  { label: '复制', icon: <Copy size={14} />, onSelect: action('message-copy') },
                  { label: '重试', icon: <RotateCcw size={14} />, onSelect: action('message-retry') }
                ]}
              />
            }
          >
            眼睛高光提亮一档，眉毛保持原样。
          </PreviewMessage>
        </StoryStack>
      </StoryPanel>
      <StoryPanel title="E2 开场">
        <ChatPreview title="图层助手" composer={<PreviewComposer />}>
          <PreviewMessage align="start" name="图层助手">
            我在这个图层文档里。可以改选区、整理图层命名，或检查越界改动。
          </PreviewMessage>
          <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
            {['重绘选区里的眼睛', '整理图层命名', '检查越界改动'].map((label) => (
              <Button
                key={label}
                size="sm"
                block
                variant="quiet"
                leadingIcon={<Sparkles size={12} />}
                onClick={action(`opening-${label}`)}
                style={{ minHeight: '34px', fontSize: '11px' }}
              >
                <span style={{ display: 'flex', width: '100%', alignItems: 'center' }}>
                  <span>{label}</span>
                  <span style={{ flex: '1 1 auto' }} />
                  <ChevronRight size={12} aria-hidden="true" />
                </span>
              </Button>
            ))}
          </div>
        </ChatPreview>
      </StoryPanel>
      <StoryPanel title="E3 已停止">
        <StoryStack gap={10}>
          <PreviewMessage align="start" name="图层助手">
            任务已停止，当前结果保留。
          </PreviewMessage>
          <div
            style={{
              borderRadius: '10px',
              background: 'var(--a2l-color-surface-subtle)',
              paddingBottom: '6px'
            }}
          >
            <ChatRunHeader label="在写入前停止" elapsed="42s" status="stopped" />
            {[
              ['✓', '读取选区与图层命名', '0.4s'],
              ['✓', '生成改动方案', '6.1s'],
              ['◌', '写入图层', '已停止']
            ].map(([mark, name, time]) => (
              <div
                key={name}
                style={{
                  display: 'flex',
                  minHeight: '26px',
                  padding: '0 10px',
                  alignItems: 'center',
                  gap: '7px',
                  color: 'var(--a2l-color-text-secondary)',
                  fontSize: '11px'
                }}
              >
                <span style={{ width: '14px', color: 'var(--a2l-color-text-faint)' }}>{mark}</span>
                <span style={{ flex: '1 1 auto' }}>{name}</span>
                <span style={{ color: 'var(--a2l-color-text-faint)', fontSize: '10px' }}>{time}</span>
              </div>
            ))}
          </div>
          <ChatResultCard
            title="已停止"
            meta="42s"
            icon={<Check size={16} />}
            actions={
              <>
                <Button size="sm">继续这一任务</Button>
                <Button size="sm" variant="quiet">
                  撤销已写入的 1 个
                </Button>
              </>
            }
          >
            已写入的 1 个图层保留，其余 2 个没有动。
          </ChatResultCard>
        </StoryStack>
      </StoryPanel>
    </StoryGrid>
  )
}

export const ChatEvidenceStates: Story = {
  render: () => (
    <StoryGrid columns={3} gap={28} maxWidth={1328} minItemWidth={400}>
      <StoryPanel title="C1 立绘准备 · 改提示词">
        <StoryStack gap={10}>
          <PreviewMessage align="end">把发梢的光照方向改成从左上来。</PreviewMessage>
          <PreviewMessage align="start" name="角色板助手">
            这段现在写的是「右侧偏后、发梢压暗」，我按左前上方的光源重写，旧的表述删掉。
          </PreviewMessage>
          <ChatResultCard
            title="提示词有 3 处改动"
            meta="12s"
            icon={<Check size={16} />}
            actions={
              <>
                <Button size="sm">查看差异</Button>
                <Button size="sm" variant="quiet">
                  丢弃
                </Button>
              </>
            }
          >
            <span>改写「发丝与服装」一段，另加一句负面约束。</span>
            {[
              ['−', '光照：右侧偏后，发梢压暗', 'var(--a2l-color-danger-soft)'],
              ['+', '光照：左前上方，发梢透光', 'var(--a2l-color-accent-soft)']
            ].map(([mark, text, background]) => (
              <div
                key={text}
                style={{
                  display: 'flex',
                  minHeight: '23px',
                  padding: '4px 8px',
                  alignItems: 'center',
                  gap: '6px',
                  background,
                  borderRadius: '6px',
                  fontSize: '10.5px',
                  lineHeight: '15px'
                }}
              >
                <span aria-hidden="true">{mark}</span>
                <span>{text}</span>
              </div>
            ))}
            <span style={{ color: 'var(--a2l-color-text-muted)', fontSize: '10px', lineHeight: '16px' }}>
              完整差异在弹窗里逐段确认，应用后不会自动生图。
            </span>
          </ChatResultCard>
        </StoryStack>
      </StoryPanel>
      <StoryPanel title="C2 图层工作台 · 改图">
        <StoryStack gap={10}>
          <PreviewMessage align="end">把眼睛高光提亮一档，眉毛别动。</PreviewMessage>
          <PreviewMessage align="start">眼睛高光提亮一档，眉毛保持原样。</PreviewMessage>
          <ChatResultCard
            title="改动已就绪"
            meta="3 个图层 42s"
            icon={<Check size={16} />}
            actions={
              <>
                <Button size="sm">应用改动</Button>
                <Button size="sm" variant="quiet" leadingIcon={<Maximize2 size={14} />}>
                  放大对比
                </Button>
              </>
            }
          >
            <span>眼睛高光提亮一档，眉毛保持原样。</span>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px' }}>
              {['原图层', '结果图层'].map((label, index) => (
                <figure key={label} style={{ position: 'relative', margin: 0 }}>
                  <img
                    src={chatResultImage}
                    alt={label}
                    style={{ display: 'block', width: '100%', borderRadius: '8px' }}
                  />
                  <figcaption
                    style={{
                      position: 'absolute',
                      top: '6px',
                      left: '6px',
                      padding: '0 6px',
                      color: 'var(--a2l-color-text-muted)',
                      background: 'var(--a2l-color-surface)',
                      borderRadius: '4px',
                      fontSize: '9px',
                      lineHeight: '18px'
                    }}
                  >
                    {label}
                  </figcaption>
                  {index === 1 ? (
                    <span
                      aria-hidden="true"
                      style={{
                        position: 'absolute',
                        top: '29%',
                        left: '16%',
                        width: '47%',
                        height: '18%',
                        border: '1px solid var(--a2l-color-accent)',
                        borderRadius: '3px'
                      }}
                    />
                  ) : null}
                </figure>
              ))}
            </div>
            <div style={{ display: 'flex', gap: '10px', fontSize: '10px' }}>
              {[
                ['图层', '24'],
                ['改动', '3'],
                ['新增', '0'],
                ['删除', '0']
              ].map(([label, value]) => (
                <span key={label}>
                  {label} <strong style={{ fontSize: '10.5px', fontWeight: 500 }}>{value}</strong>
                </span>
              ))}
            </div>
            <span style={{ color: 'var(--a2l-color-text-muted)', fontSize: '10px', lineHeight: '16px' }}>
              应用后可撤销，只回退这 3 个图层。
            </span>
          </ChatResultCard>
        </StoryStack>
      </StoryPanel>
      <StoryPanel title="C3 绑定工作台 · 改参数">
        <StoryStack gap={10}>
          <PreviewMessage align="end">头往左偏一点，嘴型开合小一些。</PreviewMessage>
          <PreviewMessage align="start" name="绑定助手">
            四项参数里改两项，视线跟随按你的习惯保留原值。
          </PreviewMessage>
          <ChatResultCard
            title="参数已就绪"
            meta="4 项 18s"
            icon={<Check size={16} />}
            actions={
              <>
                <Button size="sm">应用参数</Button>
                <Button size="sm" variant="quiet" leadingIcon={<Play size={14} />}>
                  试播一遍
                </Button>
              </>
            }
          >
            <span>头部角度与口型开合各改一项，其余不动。</span>
            <div style={{ padding: '5px 10px', borderRadius: '8px' }}>
              {[
                ['头部角度 Y', '0°', '−6°'],
                ['口型开合', '1.00', '0.85'],
                ['视线跟随', '0.40', '0.55']
              ].map(([label, before, after]) => (
                <div
                  key={label}
                  style={{
                    display: 'flex',
                    height: '26px',
                    alignItems: 'center',
                    gap: '8px',
                    fontSize: '10.5px'
                  }}
                >
                  <span style={{ flex: '1 1 auto' }}>{label}</span>
                  <span>{before}</span>
                  <span aria-hidden="true">→</span>
                  <strong style={{ fontWeight: 500 }}>{after}</strong>
                </div>
              ))}
            </div>
            <span style={{ color: 'var(--a2l-color-text-muted)', fontSize: '10px', lineHeight: '16px' }}>
              应用后按新参数重算顶点，约 2 秒。
            </span>
          </ChatResultCard>
        </StoryStack>
      </StoryPanel>
    </StoryGrid>
  )
}

export const ChatDraftStates: Story = {
  render: () => (
    <StoryGrid columns={3} gap={28} maxWidth={1328} minItemWidth={400}>
      <StoryPanel title="D1 待发送">
        <ChatPreview
          title="图层助手"
          dock={
            <Banner
              layout="pending"
              tone="neutral"
              icon={<Clock3 size={16} />}
              meta="当前任务结束后发出"
              action={
                <div style={{ display: 'flex', gap: '4px' }}>
                  <Icon interactive label="立即发送" size={22} glyphSize={14}>
                    <Send />
                  </Icon>
                  <Icon interactive label="移除待发送消息" size={22} glyphSize={12}>
                    <X />
                  </Icon>
                </div>
              }
            >
              把发梢的透明度也降一点，别太狠。
            </Banner>
          }
          composer={<PreviewComposer />}
        >
          <PreviewMessage align="end">眼睛再亮一点。</PreviewMessage>
          <ChatRunStrip title="正在重绘选区内的 2 个图层" time="12s" />
        </ChatPreview>
      </StoryPanel>
      <StoryPanel title="D2 待发送多条">
        <ChatPreview
          title="图层助手"
          dock={
            <Banner
              layout="pending"
              tone="neutral"
              icon={<Clock3 size={16} />}
              meta="当前任务结束后发出"
              action={
                <div style={{ display: 'flex', gap: '4px' }}>
                  <Icon interactive label="立即发送" size={22} glyphSize={14}>
                    <Send />
                  </Icon>
                  <Icon interactive label="移除待发送消息" size={22} glyphSize={12}>
                    <X />
                  </Icon>
                </div>
              }
            >
              把发梢的透明度也降一点，别太狠。
            </Banner>
          }
          composer={<PreviewComposer />}
        >
          <ChatRunStrip title="正在重绘选区内的 2 个图层" time="12s" />
          <div
            style={{
              display: 'flex',
              minHeight: '24px',
              alignItems: 'center',
              gap: '6px',
              color: 'var(--a2l-color-text-muted)',
              fontSize: '10.5px'
            }}
          >
            <span>另外 2 条待发送</span>
            <span style={{ flex: '1 1 auto' }} />
            <span>展开</span>
            <ChevronRight size={12} aria-hidden="true" />
          </div>
        </ChatPreview>
      </StoryPanel>
      <StoryPanel title="D3 权限请求">
        <ChatPreview
          title="图层助手"
          dock={
            <Banner
              layout="stacked"
              tone="warning"
              icon={<TriangleAlert size={16} />}
              title="需要许可"
              meta="本次任务内有效"
              action={
                <div style={{ display: 'flex', gap: '8px' }}>
                  <Button size="sm">允许</Button>
                  <Button size="sm" variant="quiet">
                    拒绝
                  </Button>
                </div>
              }
            >
              读取图层文档的 24 个图层名，用来判断选区属于哪一层。
            </Banner>
          }
          composer={<PreviewComposer placeholder="等许可结果，或直接取消这次任务" />}
        >
          <PreviewMessage align="start" name="图层助手">
            整理图层命名前，要先看一眼文档里的图层。
          </PreviewMessage>
        </ChatPreview>
      </StoryPanel>
      <StoryPanel title="D4 问题澄清">
        <ChatPreview
          title="图层助手"
          dock={
            <Banner
              layout="stacked"
              tone="info"
              icon={<Sparkles size={16} />}
              title="需要确认"
              meta="等待回答"
              action={
                <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px' }}>
                    <Button size="sm" variant="secondary">
                      只改眼睛
                    </Button>
                    <Button size="sm" variant="secondary">
                      连眉毛
                    </Button>
                    <Button size="sm" variant="secondary">
                      框选范围
                    </Button>
                  </div>
                  <span style={{ color: 'var(--a2l-color-text-muted)', fontSize: '10px' }}>
                    选择一项，或直接输入
                  </span>
                </div>
              }
            >
              这次只重绘眼睛，还是连眉毛一起？
            </Banner>
          }
          composer={<PreviewComposer placeholder="直接打字回答也可以" />}
        >
          <PreviewMessage align="start" name="图层助手">
            眼睛和眉毛挨在一起，先确认改哪个范围。
          </PreviewMessage>
        </ChatPreview>
      </StoryPanel>
      <StoryPanel title="D5 附件错误">
        <ChatPreview
          title="图层助手"
          dock={
            <Banner
              layout="stacked"
              tone="danger"
              icon={<TriangleAlert size={16} />}
              title="图片没有发出去"
              meta="12.4 MB"
              action={
                <Button size="sm" variant="quiet">
                  重新选择
                </Button>
              }
            >
              超过 8 MB 上限。压缩后重发，或换一张小一点的。
            </Banner>
          }
          composer={<PreviewComposer placeholder="文字已经发出，补一张图就能继续" />}
        >
          <PreviewMessage align="end">按这张重新生成。</PreviewMessage>
        </ChatPreview>
      </StoryPanel>
      <StoryPanel title="D6 排队已满">
        <ChatPreview
          title="图层助手"
          dock={
            <Banner
              layout="stacked"
              tone="neutral"
              icon={<Clock3 size={16} />}
              title="待发送已满 3 条"
              meta="这条没排上"
              action={
                <Button size="sm" variant="quiet">
                  查看待发送
                </Button>
              }
            >
              最多排 3 条。清掉一条，或等当前任务结束再发。
            </Banner>
          }
          composer={<PreviewComposer placeholder="清掉一条后再发这一条" />}
        >
          <ChatRunStrip title="正在重绘选区内的 2 个图层" time="12s" />
        </ChatPreview>
      </StoryPanel>
    </StoryGrid>
  ),
  play: async ({ canvasElement }) => {
    const shells = Array.from(canvasElement.querySelectorAll<HTMLElement>('[data-chat-dock]'))
    await expect(shells).toHaveLength(6)
    for (const shell of shells) {
      const notice = shell.querySelector<HTMLElement>('[data-banner]')
      const composer = shell.parentElement?.querySelector<HTMLElement>('[data-chat-composer-box]')
      await expect(notice).not.toBeNull()
      await expect(composer).not.toBeNull()
      await expect(notice!.getBoundingClientRect().width).toBe(composer!.getBoundingClientRect().width)
    }
  }
}

export const ChatHistoryStates: Story = {
  render: () => (
    <StoryGrid columns={2} minItemWidth={360}>
      <StoryViewportFrame width={384} label="分组历史">
        <HistoryPreview />
      </StoryViewportFrame>
      <StoryViewportFrame width={384} label="空历史">
        <HistoryPreview empty />
      </StoryViewportFrame>
    </StoryGrid>
  )
}

export const ChatModelSelect: Story = {
  render: () => {
    const inputRef = React.createRef<HTMLTextAreaElement>()
    return (
      <StoryViewportFrame width={384} label="模型切换窄栏">
        <ChatPreview title="图层助手" composer={<PreviewComposer inputRef={inputRef} />}>
          <PreviewMessage
            align="start"
            name="图层助手"
            attachments={
              <Select aria-label="示例对话模型" defaultValue="deepseek-flash" menuWidth="content">
                <optgroup label="DeepSeek">
                  <option value="deepseek-flash">DeepSeek-V4.1-Flash</option>
                  <option value="deepseek-pro" disabled data-reason="当前消息带图片，需要视觉模型">
                    DeepSeek-V4-Pro
                  </option>
                </optgroup>
                <optgroup label="智谱 GLM">
                  <option value="glm-missing" disabled data-reason="连接密钥不可用">
                    GLM-5.4
                  </option>
                </optgroup>
              </Select>
            }
          >
            请选择这一个对话使用的视觉模型。
          </PreviewMessage>
        </ChatPreview>
      </StoryViewportFrame>
    )
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await userEvent.click(canvas.getByRole('combobox', { name: '对话模型' }))
    const composer = canvasElement.querySelector('[data-chat-composer-box]')
    const menu = canvasElement.ownerDocument.querySelector('[data-select-menu]')
    await expect(composer).not.toBeNull()
    await expect(menu).not.toBeNull()
    await expect(menu!.getBoundingClientRect().width).toBe(composer!.getBoundingClientRect().width)
    await expect(menu).toHaveAttribute('data-max-height', '320')
    const chevron = canvas.getByRole('combobox', { name: '对话模型' }).querySelector('[data-select-chevron]')
    await expect(chevron).not.toBeNull()
    await expect(getComputedStyle(chevron!).transform).not.toBe('none')
  }
}

export const ChatNarrow: Story = {
  render: () => (
    <StoryViewportFrame width={360} label="桌宠对话气泡">
      <ChatPreview title="角色助手" composer={<PreviewComposer placeholder="说一句要改哪里" />}>
        <PreviewMessage align="end">发梢的透明度也降一点。</PreviewMessage>
        <PreviewMessage align="start" name="角色助手">
          发梢透明度从 0.9 降到 0.75，其余不动。
        </PreviewMessage>
        <TechnicalDetailsDisclosure summary="运行详情">
          <span>运行事件与工具调用详情</span>
        </TechnicalDetailsDisclosure>
      </ChatPreview>
    </StoryViewportFrame>
  )
}
