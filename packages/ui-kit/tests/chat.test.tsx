import React from 'react'
import { readFileSync } from 'node:fs'
import { fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import {
  Button,
  ChatAttachment,
  ChatAssistantMark,
  ChatComposer,
  ChatHistory,
  ChatInteractionDock,
  ChatMessage,
  ChatMessageActions,
  ChatNoticeCard,
  ChatPanel,
  ChatResultCard,
  ChatRunHeader,
  ChatRunTrace,
  Select
} from '../src'

const moduleUrl = import.meta.url

const messageCss = readFileSync(
  new URL('../src/components/chat/ChatMessage/ChatMessage.module.scss', moduleUrl),
  'utf8'
)

const messageActionsCss = readFileSync(
  new URL('../src/components/chat/ChatMessageActions/ChatMessageActions.module.scss', moduleUrl),
  'utf8'
)

const chatPanelCss = readFileSync(
  new URL('../src/components/chat/ChatPanel/ChatPanel.module.scss', moduleUrl),
  'utf8'
)

const composerCss = readFileSync(
  new URL('../src/components/chat/ChatComposer/ChatComposer.module.scss', moduleUrl),
  'utf8'
)

interface ComposerHarnessProps {
  onSubmit: () => void
}

const ComposerHarness: React.FC<ComposerHarnessProps> = ({ onSubmit }) => {
  const [value, setValue] = React.useState('继续修改')
  return (
    <ChatComposer
      label="消息"
      placeholder="说一句要改哪里"
      value={value}
      onValueChange={setValue}
      onSubmit={onSubmit}
      submitLabel="发送"
      modelSelect={<Button type="button">模型 A</Button>}
    />
  )
}

describe('ChatPanel', () => {
  it('renders thread content and composer in thread mode', () => {
    render(
      <ChatPanel title="图层助手" mode="thread" composer={<div>输入区</div>} history={<div>历史内容</div>}>
        <div>当前消息</div>
      </ChatPanel>
    )

    const panel = screen.getByRole('region', { name: '图层助手' })
    expect(panel).toBeInTheDocument()
    expect(screen.getByRole('log', { name: '图层助手对话' })).toHaveTextContent('当前消息')
    expect(screen.queryByText('历史内容')).not.toBeInTheDocument()
    expect(screen.getByText('输入区')).toBeInTheDocument()
  })

  it('replaces thread content with history while keeping the composer', () => {
    render(
      <ChatPanel title="图层助手" mode="history" composer={<div>输入区</div>} history={<div>历史内容</div>}>
        <div>当前消息</div>
      </ChatPanel>
    )

    expect(screen.getByText('历史内容')).toBeInTheDocument()
    expect(screen.queryByText('当前消息')).not.toBeInTheDocument()
    expect(screen.getByText('输入区')).toBeInTheDocument()
  })

  it('groups header actions beside an optional leading mark', () => {
    render(
      <ChatPanel
        title="图层助手"
        leading={<span>助手标识</span>}
        headerActions={<button type="button">历史消息</button>}
      >
        <div>当前消息</div>
      </ChatPanel>
    )

    expect(screen.getByText('助手标识')).toBeInTheDocument()
    expect(
      screen.getByRole('button', { name: '历史消息' }).closest('[data-chat-header-actions]')
    ).not.toBeNull()
  })

  it('mounts input notices in a dock above the composer', () => {
    render(
      <ChatPanel title="图层助手" dock={<div>问题澄清</div>} composer={<div>输入区</div>}>
        <div>当前消息</div>
      </ChatPanel>
    )

    const notice = screen.getByText('问题澄清')
    const composer = screen.getByText('输入区')
    expect(notice.closest('[data-chat-dock]')).not.toBeNull()
    expect(notice.closest('[role="log"]')).toBeNull()
    expect(notice.compareDocumentPosition(composer) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })
})

describe('ChatMessage', () => {
  it('keeps user bubbles at the responsive 300px or 88% limit', () => {
    render(<ChatMessage align="end">把高光调亮</ChatMessage>)

    expect(screen.getByText('把高光调亮')).toBeInTheDocument()
    expect(messageCss).toContain('max-inline-size: min(300px, 88%)')
  })

  it('keeps leading attachments outside the message bubble', () => {
    render(
      <ChatMessage align="end" leading={<span>附件纸片</span>}>
        按这张重画
      </ChatMessage>
    )

    expect(screen.getByText('附件纸片').closest('p')).toBeNull()
    expect(screen.getByText('按这张重画').tagName).toBe('P')
  })

  it('uses the star mark instead of a text avatar for assistant labels', () => {
    render(
      <ChatMessage align="start" author="图层助手">
        眼睛高光提亮一档。
      </ChatMessage>
    )

    const mark = screen.getByTestId('chat-assistant-mark')
    expect(mark).toBeVisible()
    expect(mark.querySelector('svg')).not.toBeNull()
    expect(screen.queryByText('图')).not.toBeInTheDocument()
  })

  it('reserves space for user actions and reveals them on hover or keyboard focus', () => {
    render(
      <ChatMessage
        align="end"
        actions={<ChatMessageActions align="end" actions={[{ label: '复制', icon: <span>⧉</span> }]} />}
      >
        眼睛高光提亮一档。
      </ChatMessage>
    )

    const message = screen.getByText('眼睛高光提亮一档。').closest('article')
    expect(message).toContainElement(screen.getByRole('toolbar', { name: '消息操作' }))
    expect(messageCss).toMatch(/\.message\[data-align='end'\] \.actions\s*\{[^}]*opacity: 0/s)
    expect(messageCss).toMatch(/\.message\[data-align='end'\]:hover \.actions/s)
    expect(messageCss).toMatch(/\.message\[data-align='end'\]:has\(:focus-visible\) \.actions/s)
    expect(messageCss).toMatch(/\.actions\s*\{[^}]*min-height: 24px/s)
    expect(chatPanelCss).toMatch(/\.flow\s*\{[^}]*gap: var\(--a2l-space-4\)/s)
  })

  it('renders after-content outside the bubble and before the action toolbar', () => {
    render(
      <ChatMessage
        align="start"
        author="图层助手"
        after={<div data-testid="message-result">结果卡片</div>}
        actions={<ChatMessageActions align="start" actions={[{ label: '复制', icon: <span>⧉</span> }]} />}
      >
        已生成图层改动，请在下方审查。
      </ChatMessage>
    )

    const card = screen.getByTestId('message-result')
    const toolbar = screen.getByRole('toolbar', { name: '消息操作' })
    expect(card.closest('p')).toBeNull()
    expect(card.compareDocumentPosition(toolbar) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('reuses the assistant star mark across AI surfaces', () => {
    render(<ChatAssistantMark />)

    expect(screen.getByTestId('chat-assistant-mark')).toBeVisible()
  })
})

describe('ChatHistory', () => {
  it('renders grouped rows with current and draft indicators as separate targets', () => {
    render(
      <ChatHistory
        groups={[
          {
            id: 'today',
            label: '今天',
            items: [
              {
                id: 'current',
                title: '发梢和肩线对不齐',
                updatedAt: '刚刚',
                current: true,
                draft: true
              },
              { id: 'previous', title: '领口高光压低一点', updatedAt: '11:04' }
            ]
          }
        ]}
      />
    )

    expect(screen.getByRole('heading', { name: '今天' })).toBeVisible()
    expect(
      screen.getByRole('button', { name: /^发梢和肩线对不齐$/ }).closest('[aria-current]')
    ).toHaveAttribute('aria-current', 'page')
    expect(screen.getByText('当前')).toBeVisible()
    expect(screen.getByLabelText('有未发送草稿')).toBeVisible()
    expect(screen.getByRole('button', { name: '重命名 发梢和肩线对不齐' })).toBeVisible()
    expect(screen.getByRole('button', { name: '删除 发梢和肩线对不齐' })).toBeVisible()
    expect(document.querySelector('[data-chat-history-row] button button')).toBeNull()
  })

  it('hides row management for local conversations', () => {
    render(
      <ChatHistory
        groups={[
          {
            id: 'today',
            label: '今天',
            items: [{ id: 'local', title: '新对话', updatedAt: '刚刚', current: true, manageable: false }]
          }
        ]}
      />
    )

    expect(screen.getByRole('button', { name: /^新对话$/ })).toBeVisible()
    expect(screen.queryByRole('button', { name: '重命名 新对话' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '删除 新对话' })).not.toBeInTheDocument()
  })

  it('renames a row with Enter and cancels with Escape', async () => {
    const user = userEvent.setup()
    const onRename = vi.fn()
    render(
      <ChatHistory
        groups={[
          {
            id: 'today',
            label: '今天',
            items: [{ id: 'one', title: '旧标题', updatedAt: '刚刚' }]
          }
        ]}
        onRename={onRename}
      />
    )

    await user.click(screen.getByRole('button', { name: '重命名 旧标题' }))
    const input = screen.getByRole('textbox', { name: '对话标题' })
    await user.clear(input)
    await user.type(input, '新标题{Enter}')

    expect(onRename).toHaveBeenCalledWith('one', '新标题')
    expect(screen.getByRole('button', { name: /^旧标题$/ })).toBeVisible()

    await user.click(screen.getByRole('button', { name: '重命名 旧标题' }))
    await user.type(screen.getByRole('textbox', { name: '对话标题' }), '{Escape}')
    expect(onRename).toHaveBeenCalledOnce()
  })

  it('delegates row deletion to the host', async () => {
    const user = userEvent.setup()
    const onDelete = vi.fn()
    render(
      <ChatHistory
        groups={[
          {
            id: 'today',
            label: '今天',
            items: [{ id: 'one', title: '待删除对话', updatedAt: '刚刚' }]
          }
        ]}
        onDelete={onDelete}
      />
    )

    await user.click(screen.getByRole('button', { name: '删除 待删除对话' }))
    expect(onDelete).toHaveBeenCalledWith('one')
  })
})

describe('ChatMessageActions', () => {
  it('renders icon-only message actions with accessible labels', async () => {
    const onSelect = vi.fn()
    render(
      <ChatMessageActions
        align="start"
        actions={[
          { label: '复制', icon: <span>⧉</span>, onSelect },
          { label: '编辑后重发', icon: <span>✎</span> },
          { label: '删除', icon: <span>×</span> }
        ]}
      />
    )

    expect(screen.getByRole('toolbar', { name: '消息操作' })).toBeVisible()
    expect(screen.getByRole('toolbar', { name: '消息操作' }).parentElement).toHaveAttribute(
      'data-align',
      'start'
    )
    const copy = screen.getByRole('button', { name: '复制' })
    expect(copy).toHaveAttribute('title', '复制')
    expect(copy).not.toHaveTextContent('复制')
    expect(screen.queryByText('编辑后重发')).not.toBeInTheDocument()
    expect(messageActionsCss).not.toMatch(/\.toolbar\s*\{[^}]*background:/s)
    expect(messageActionsCss).not.toMatch(/\.action:hover\s*\{[^}]*background:/s)
    await userEvent.click(copy)
    expect(onSelect).toHaveBeenCalledOnce()
  })
})

describe('ChatRunHeader', () => {
  it('renders elapsed time and exposes a labelled collapse action', async () => {
    const onToggle = vi.fn()
    render(<ChatRunHeader label="正在重绘选区内的 2 个图层" elapsed="12s" onToggle={onToggle} />)

    expect(screen.getByText('正在重绘选区内的 2 个图层')).toBeVisible()
    expect(screen.getByText('12s')).toBeVisible()
    await userEvent.click(screen.getByRole('button', { name: '收起运行详情' }))
    expect(onToggle).toHaveBeenCalledOnce()
  })

  it('points the run chevron right when collapsed and down when expanded', () => {
    const { container, rerender } = render(
      <ChatRunHeader label="运行" elapsed="1s" expanded={false} onToggle={() => undefined} />
    )

    expect(container.querySelector('[data-run-chevron="collapsed"]')).not.toBeNull()

    rerender(<ChatRunHeader label="运行" elapsed="1s" expanded onToggle={() => undefined} />)
    expect(container.querySelector('[data-run-chevron="expanded"]')).not.toBeNull()
  })
})

describe('ChatResultCard', () => {
  it('renders a titled result with metadata and actions', () => {
    render(
      <ChatResultCard
        title="提示词有 3 处改动"
        meta="12s"
        icon={<span>✓</span>}
        actions={<Button size="sm">查看差异</Button>}
      >
        光照方向已改为左前上方。
      </ChatResultCard>
    )

    expect(screen.getByText('提示词有 3 处改动')).toBeVisible()
    expect(screen.getByText('12s')).toBeVisible()
    expect(screen.getByText('光照方向已改为左前上方。')).toBeVisible()
    expect(screen.getByRole('button', { name: '查看差异' })).toBeVisible()
  })

  it('omits the body region when there is no content', () => {
    const { container } = render(<ChatResultCard title="已停止" />)

    const card = container.querySelector('[data-chat-result-card]')

    expect(card?.childElementCount).toBe(1)
  })
})

describe('ChatRunTrace', () => {
  const steps = [
    { id: 'read', label: '读取选区与图层命名', elapsed: '0.4s', status: 'completed' as const },
    { id: 'light', label: '比对光照方向', elapsed: '1.8s', status: 'completed' as const },
    { id: 'write', label: '写入图层', elapsed: '5.5s', status: 'running' as const }
  ]

  it('keeps a single header line until the reader asks for details', async () => {
    const user = userEvent.setup()
    render(<ChatRunTrace label="正在重绘选区内的 2 个图层" elapsed="12s" steps={steps} />)

    expect(screen.getByText('正在重绘选区内的 2 个图层')).toBeVisible()
    expect(screen.queryByRole('list')).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: '展开运行详情' }))

    expect(screen.getByRole('list')).toBeVisible()
    expect(screen.getByText('读取选区与图层命名')).toBeVisible()
    expect(screen.getByText('0.4s')).toBeVisible()
  })

  it('folds the remaining steps into one line with an optional action', () => {
    render(
      <ChatRunTrace
        label="正在重绘选区内的 2 个图层"
        elapsed="12s"
        defaultExpanded
        steps={steps}
        moreLabel="其余 2 步"
        action={<Button size="sm">后台运行</Button>}
      />
    )

    expect(screen.getAllByRole('listitem')).toHaveLength(3)
    expect(screen.getByText('其余 2 步')).toBeVisible()
    expect(screen.getByRole('button', { name: '后台运行' })).toBeVisible()
  })

  it('reports expansion changes and keeps a finished run collapsed', async () => {
    const user = userEvent.setup()
    const onExpandedChange = vi.fn()
    render(
      <ChatRunTrace
        label="读选区、比对光照、写入 3 个图层"
        elapsed="42s"
        status="completed"
        steps={steps}
        onExpandedChange={onExpandedChange}
      />
    )

    expect(screen.queryByRole('list')).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: '展开运行详情' }))
    expect(onExpandedChange).toHaveBeenCalledWith(true)
    expect(screen.getByRole('list')).toBeVisible()
  })

  it('renders operation icons and text content through the row disclosure', async () => {
    const user = userEvent.setup()
    render(
      <ChatRunTrace
        label="生成回复"
        defaultExpanded
        steps={[
          {
            id: 'model',
            label: '模型回复',
            icon: 'message',
            status: 'running',
            body: { kind: 'text', text: '正在拆分裙子' }
          },
          { id: 'read', label: '读取图层文档', icon: 'eye', status: 'completed' }
        ]}
      />
    )

    const details = screen.getByText('模型回复').closest('details')
    expect(details).not.toBeNull()
    expect(details).not.toHaveAttribute('open')
    expect(screen.queryByText('查看内容')).not.toBeInTheDocument()
    expect(
      screen.getByText('模型回复').closest('li')?.querySelector('[data-step-icon="message"]')
    ).not.toBeNull()
    expect(
      screen.getByText('读取图层文档').closest('li')?.querySelector('[data-step-icon="eye"]')
    ).not.toBeNull()
    expect(screen.getByText('模型回复').parentElement?.querySelector('[data-step-action]')).not.toBeNull()
    expect(screen.getByText('读取图层文档')).toBeVisible()

    await user.click(screen.getByText('模型回复'))
    expect(details).toHaveAttribute('open')
    expect(screen.getByText('正在拆分裙子')).toBeVisible()
  })

  it('renders command content as a terminal code block', async () => {
    const user = userEvent.setup()
    render(
      <ChatRunTrace
        label="执行"
        defaultExpanded
        steps={[
          {
            id: 'command',
            label: '运行命令',
            icon: 'terminal',
            status: 'running',
            body: { kind: 'terminal', text: 'pnpm test' }
          }
        ]}
      />
    )

    await user.click(screen.getByText('运行命令'))
    expect(screen.getByText('pnpm test').closest('pre')).toHaveAttribute('data-body-kind', 'terminal')
  })

  it('keeps a user-closed process group closed across rerenders', async () => {
    const user = userEvent.setup()
    const element = (
      <ChatRunTrace
        label="正在处理"
        defaultExpanded
        steps={[
          {
            id: 'group',
            label: '运行了 2 步',
            status: 'completed',
            defaultOpen: true,
            children: [
              { id: 'read', label: '读取文档', status: 'completed' },
              { id: 'locate', label: '定位图层', status: 'completed' }
            ]
          }
        ]}
      />
    )
    const { rerender } = render(element)
    const details = screen.getByText('运行了 2 步').closest('details')

    expect(details).toHaveAttribute('open')
    await user.click(screen.getByText('运行了 2 步'))
    expect(details).not.toHaveAttribute('open')

    rerender(
      <ChatRunTrace
        label="仍在处理"
        defaultExpanded
        steps={[
          {
            id: 'group',
            label: '运行了 2 步',
            status: 'completed',
            defaultOpen: true,
            children: [
              { id: 'read', label: '读取文档', status: 'completed' },
              { id: 'locate', label: '定位图层', status: 'completed' }
            ]
          }
        ]}
      />
    )
    expect(details).not.toHaveAttribute('open')
  })

  it('renders only one nested operation layer', () => {
    render(
      <ChatRunTrace
        label="运行"
        defaultExpanded
        steps={[
          {
            id: 'parent',
            label: '查看素材',
            status: 'completed',
            children: [
              {
                id: 'child',
                label: '查看图片',
                status: 'completed',
                children: [{ id: 'grandchild', label: '内部工具调用', status: 'completed' }]
              }
            ]
          }
        ]}
      />
    )

    expect(screen.getByText('查看图片')).toBeInTheDocument()
    expect(screen.queryByText('内部工具调用')).not.toBeInTheDocument()
  })
})

describe('ChatNoticeCard', () => {
  it('renders a warning notice with its note and actions', () => {
    render(
      <ChatNoticeCard
        tone="warning"
        title="需要你的许可"
        meta="本次任务内有效"
        icon={<span>!</span>}
        actions={<Button size="sm">允许</Button>}
        note="这次调用之后不再重复询问"
      >
        读取图层文档的 24 个图层名。
      </ChatNoticeCard>
    )

    const card = screen.getByRole('region', { name: '需要你的许可' })
    expect(card).toHaveAttribute('data-tone', 'warning')
    expect(screen.getByText('本次任务内有效')).toBeVisible()
    expect(screen.getByText('读取图层文档的 24 个图层名。')).toBeVisible()
    expect(screen.getByText('这次调用之后不再重复询问')).toBeVisible()
    expect(screen.getByRole('button', { name: '允许' })).toBeVisible()
  })

  it('uses the accent tone for questions that need an answer', () => {
    render(
      <ChatNoticeCard title="需要确认" meta="等待回答">
        这次只重绘眼睛，还是连眉毛一起？
      </ChatNoticeCard>
    )

    expect(screen.getByRole('region', { name: '需要确认' })).toHaveAttribute('data-tone', 'accent')
  })
})

describe('ChatAttachment', () => {
  it('exposes attachment metadata and a contextual remove action', async () => {
    const user = userEvent.setup()
    const onRemove = vi.fn()
    render(
      <ChatAttachment
        name="眼睛-高光.png"
        description="1080 × 720"
        thumbnail="preview.png"
        onRemove={onRemove}
        removeLabel="移除 眼睛-高光.png"
      />
    )

    expect(screen.getByText('眼睛-高光.png')).toBeVisible()
    expect(screen.getByText('1080 × 720')).toBeVisible()
    expect(screen.getByText('1080 × 720').closest('[data-chat-attachment]')).toHaveAttribute(
      'data-has-thumbnail',
      'true'
    )
    await user.click(screen.getByRole('button', { name: '移除 眼睛-高光.png' }))
    expect(onRemove).toHaveBeenCalledOnce()
  })
})

describe('ChatComposer', () => {
  it('uses the chat card as the only input frame', () => {
    render(<ComposerHarness onSubmit={vi.fn()} />)

    const input = screen.getByRole('textbox', { name: '消息' })
    expect(input).toHaveAttribute('rows', '2')
    expect(input.closest('[data-control-shell]')).toHaveAttribute('data-appearance', 'borderless')
    expect(composerCss).not.toContain('border-top')
    expect(composerCss).toContain('border: var(--a2l-border-width) solid var(--a2l-color-input-border)')
    expect(composerCss).toContain('min-height: 30px')
    expect(composerCss).toContain('gap: 6px')
    expect(composerCss).toContain('border-radius: 50%')
    expect(composerCss).toMatch(/\.submit\s*\{[^}]*min-height: 30px/s)
  })

  it('submits from Enter and keeps the controlled text', async () => {
    const user = userEvent.setup()
    const onSubmit = vi.fn()
    render(<ComposerHarness onSubmit={onSubmit} />)
    const input = screen.getByRole('textbox', { name: '消息' })

    await user.click(input)
    await user.keyboard('{Enter}')

    expect(onSubmit).toHaveBeenCalledOnce()
    expect(input).toHaveValue('继续修改')
  })

  it('replaces submit with a stop action in the same control position', async () => {
    const user = userEvent.setup()
    const onSubmit = vi.fn()
    const onStop = vi.fn()
    render(
      <ChatComposer
        label="消息"
        value=""
        onValueChange={vi.fn()}
        submitLabel="发送"
        stop={{ label: '停止', onStop }}
        onSubmit={onSubmit}
      />
    )

    const stop = screen.getByRole('button', { name: '停止' })
    expect(screen.queryByRole('button', { name: '发送' })).not.toBeInTheDocument()

    await user.click(stop)

    expect(onStop).toHaveBeenCalledOnce()
    expect(onSubmit).not.toHaveBeenCalled()
  })

  it('does not submit on Shift+Enter or IME composition', () => {
    const onSubmit = vi.fn()
    render(<ComposerHarness onSubmit={onSubmit} />)
    const input = screen.getByRole('textbox', { name: '消息' })

    fireEvent.keyDown(input, { key: 'Enter', shiftKey: true })
    fireEvent.compositionStart(input)
    fireEvent.keyDown(input, { key: 'Enter' })
    fireEvent.compositionEnd(input)

    expect(onSubmit).not.toHaveBeenCalled()
  })

  it('keeps typing available while only submit is blocked', async () => {
    const user = userEvent.setup()
    const onSubmit = vi.fn()
    const onValueChange = vi.fn()
    render(
      <ChatComposer
        label="消息"
        value=""
        onValueChange={onValueChange}
        submitLabel="发送"
        submitDisabled
        onSubmit={onSubmit}
      />
    )

    const input = screen.getByRole('textbox', { name: '消息' })
    expect(input).toBeEnabled()
    await user.click(input)
    await user.keyboard('你好')
    expect(onValueChange).toHaveBeenCalled()

    expect(screen.getByRole('button', { name: '发送' })).toBeDisabled()
    await user.keyboard('{Enter}')
    expect(onSubmit).not.toHaveBeenCalled()
  })

  it('keeps the model slot immediately before the submit action', () => {
    render(<ComposerHarness onSubmit={vi.fn()} />)

    const model = screen.getByRole('button', { name: '模型 A' })
    const submit = screen.getByRole('button', { name: '发送' })
    expect(model.compareDocumentPosition(submit) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('does not focus or submit the message when changing models', async () => {
    const onSubmit = vi.fn()
    const inputRef = React.createRef<HTMLTextAreaElement>()
    render(
      <ChatComposer
        label="消息"
        value=""
        onValueChange={vi.fn()}
        inputRef={inputRef}
        submitLabel="发送"
        modelSelect={
          <Select aria-label="对话模型" defaultValue="flash">
            <option value="flash">DeepSeek-V4.1-Flash</option>
            <option value="glm">GLM-5.4</option>
          </Select>
        }
        onSubmit={onSubmit}
      />
    )

    await userEvent.click(screen.getByRole('combobox', { name: '对话模型' }))
    await userEvent.click(screen.getByRole('option', { name: 'GLM-5.4' }))

    expect(inputRef.current).not.toHaveFocus()
    expect(onSubmit).not.toHaveBeenCalled()
  })

  it('can anchor a model Select to the whole composer surface', () => {
    let anchor: React.RefObject<HTMLElement> | null = null
    render(
      <ChatComposer
        label="消息"
        value=""
        onValueChange={vi.fn()}
        submitLabel="发送"
        modelSelect={(composerAnchor) => {
          anchor = composerAnchor
          return <span>模型槽位</span>
        }}
        onSubmit={vi.fn()}
      />
    )

    const box = screen.getByText('模型槽位').closest('[data-chat-composer-box]')
    expect(anchor).not.toBeNull()
    expect(anchor!.current).toBe(box)
  })
})

it('scopes pending interactions to their own chat and removes them when switching to history', () => {
  const { rerender } = render(
    <>
      <ChatPanel title="图层助手" history={<span>历史记录</span>}>
        <ChatInteractionDock>
          <button type="button">允许图层生成</button>
        </ChatInteractionDock>
      </ChatPanel>
      <ChatPanel title="绑定助手">
        <ChatInteractionDock>
          <button type="button">允许绑定</button>
        </ChatInteractionDock>
      </ChatPanel>
    </>
  )
  const layer = screen.getByRole('region', { name: '图层助手' })
  const rig = screen.getByRole('region', { name: '绑定助手' })
  expect(layer).toContainElement(screen.getByRole('button', { name: '允许图层生成' }))
  expect(rig).toContainElement(screen.getByRole('button', { name: '允许绑定' }))
  rerender(
    <>
      <ChatPanel title="图层助手" mode="history" history={<span>历史记录</span>}>
        <ChatInteractionDock>
          <button type="button">允许图层生成</button>
        </ChatInteractionDock>
      </ChatPanel>
      <ChatPanel title="绑定助手">
        <ChatInteractionDock>
          <button type="button">允许绑定</button>
        </ChatInteractionDock>
      </ChatPanel>
    </>
  )
  expect(screen.queryByRole('button', { name: '允许图层生成' })).not.toBeInTheDocument()
  expect(rig).toContainElement(screen.getByRole('button', { name: '允许绑定' }))
})
