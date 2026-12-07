import React from 'react'
import { Copy, Pencil, RotateCcw } from 'lucide-react'
import {
  Button,
  ChatMessageActions,
  Modal,
  Textarea,
  useNotification,
  type ChatMessageAction
} from '@agent2live/ui-kit'

export interface MessageActionsProps {
  role: 'user' | 'assistant'
  text: string
  /** 用户消息：以编辑后的文本重新发起。 */
  onResend?(text: string): void
  /** 助手消息：按原意图重新发起。 */
  onRetry?(): void
}

/** 单条消息的操作条；编辑后重发在弹窗内确认，不影响输入框里的草稿。 */
export const MessageActions: React.FC<MessageActionsProps> = ({ role, text, onResend, onRetry }) => {
  const { notify } = useNotification()
  const [editing, setEditing] = React.useState(false)
  const [draft, setDraft] = React.useState(text)

  const copy = (): void => {
    void navigator.clipboard
      .writeText(text)
      .then(() => {
        notify({ tone: 'success', title: '已复制' })
      })
      .catch(() => {
        notify({ tone: 'danger', title: '复制失败', message: '请手动选择文本。' })
      })
  }

  const actions: ChatMessageAction[] =
    role === 'user'
      ? [
          { label: '复制', icon: <Copy size={14} />, onSelect: copy },
          ...(onResend === undefined
            ? []
            : [
                {
                  label: '编辑后重发',
                  icon: <Pencil size={14} />,
                  onSelect: () => {
                    setDraft(text)
                    setEditing(true)
                  }
                }
              ])
        ]
      : [
          { label: '复制', icon: <Copy size={14} />, onSelect: copy },
          ...(onRetry === undefined
            ? []
            : [{ label: '重试', icon: <RotateCcw size={14} />, onSelect: onRetry }])
        ]

  return (
    <>
      <ChatMessageActions actions={actions} align={role === 'user' ? 'end' : 'start'} />
      <Modal
        open={editing}
        onOpenChange={setEditing}
        title="编辑后重发"
        description="发送后，原消息与后续回复会重新生成。"
        footer={
          <>
            <Button variant="quiet" onClick={() => setEditing(false)}>
              取消
            </Button>
            <Button
              variant="primary"
              disabled={draft.trim().length === 0}
              onClick={() => {
                const nextText = draft.trim()
                if (nextText.length === 0 || onResend === undefined) return
                setEditing(false)
                onResend(nextText)
              }}
            >
              发送
            </Button>
          </>
        }
      >
        <Textarea
          aria-label="编辑消息"
          rows={4}
          value={draft}
          onValueChange={setDraft}
          placeholder="新的消息内容"
        />
      </Modal>
    </>
  )
}
