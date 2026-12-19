import React from 'react'
import { Button, Icon } from '@agent2live/ui-kit'
import styles from './management.module.scss'

function joinClass(...values: Array<string | false | undefined>): string {
  return values.filter(Boolean).join(' ')
}

export type ChipTone = 'accent' | 'warning' | 'danger' | 'neutral'

const CHIP_TONE_CLASS: Record<ChipTone, string> = {
  accent: styles.chipAccent!,
  warning: styles.chipWarning!,
  danger: styles.chipDanger!,
  neutral: styles.chipNeutral!
}

export interface StatusChipProps {
  label: React.ReactNode
  tone?: ChipTone
  className?: string
}

/** 资源行上的状态小签，胶囊形、低饱和底色，按语义分四种色调。 */
export const StatusChip: React.FC<StatusChipProps> = ({ label, tone = 'neutral', className }) => (
  <span className={joinClass(styles.chip, CHIP_TONE_CLASS[tone], className)}>{label}</span>
)

export interface TextKeyProps extends Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, 'className'> {
  className?: string
}

/** 行内文字键：无边框的小号强调色动作按钮，高度 24px。 */
export const TextKey: React.FC<TextKeyProps> = ({ className, type = 'button', ...rest }) => (
  <Button variant="quiet" type={type} className={joinClass(styles.textKey!, className)} {...rest} />
)

export interface RowIconButtonProps extends Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, 'className'> {
  label: string
  icon: React.ReactNode
  className?: string
}

/** 26×26 的方形图标按钮，用于行尾的更多菜单或进入箭头。 */
export const RowIconButton: React.FC<RowIconButtonProps> = ({
  label,
  icon,
  className,
  type = 'button',
  ...rest
}) => (
  <Icon
    interactive
    type={type}
    label={label}
    title={label}
    size={26}
    className={joinClass(styles.rowButton!, className)}
    {...rest}
  >
    {icon}
  </Icon>
)

export interface InitialsAvatarProps {
  label: string
  className?: string
}

/** 服务商等没有图标的资源用字母圆形标识，取展示名前两个字符。 */
export const InitialsAvatar: React.FC<InitialsAvatarProps> = ({ label, className }) => (
  <span aria-hidden="true" className={joinClass(styles.initials, className)}>
    {label.slice(0, 2)}
  </span>
)
