import React from 'react'
import { useQuery } from '@tanstack/react-query'
import {
  AtSign,
  Blocks,
  ChevronRight,
  Code,
  ExternalLink,
  Folder,
  Mail,
  MessageSquare,
  Package,
  Rabbit,
  Scale,
  Server
} from 'lucide-react'
import { type EmptyProps } from '@agent2live/ui-kit'
import { ManagementPage, ResourceCard, getAbout } from '@studio/agent-management'
import { StudioError, StudioLoading } from '@studio/components'
import styles from './AboutPage.module.scss'

const REPO_URL = 'https://github.com/fupingyezi/agent2live'

const CONTACT_EMAIL = '3457432742@qq.com'

const GITHUB_PROFILE_URL = 'https://github.com/fupingyezi'

const LICENSE_NAME = 'GPL-3.0-only'

const THIRD_PARTY_COMPONENTS = 'Electron　Live2D SDK　React'

function openExternal(url: string): void {
  window.open(url, '_blank', 'noopener,noreferrer')
}

function servicePort(baseUrl: string): string | null {
  try {
    return new URL(baseUrl).port || null
  } catch {
    return null
  }
}

function runtimeText(nodeVersion: string, baseUrl?: string): string {
  const major = nodeVersion.split('.')[0] ?? nodeVersion
  const port = baseUrl === undefined ? null : servicePort(baseUrl)
  return port === null ? `Node ${major}` : `Node ${major}　本地服务 :${port}`
}

interface RowActionProps {
  label: string
  icon: React.ReactNode
  href?: string
}

/** 行尾动作：有目标地址时渲染打开外链的按钮，无目标时仅作视觉占位。 */
const RowAction: React.FC<RowActionProps> = ({ label, icon, href }) => {
  if (href === undefined) {
    return (
      <span aria-hidden="true" className={styles.rowAction!}>
        {icon}
      </span>
    )
  }
  return (
    <button
      type="button"
      className={styles.rowAction!}
      aria-label={label}
      title={label}
      onClick={() => openExternal(href)}
    >
      {icon}
    </button>
  )
}

interface AboutRowProps {
  icon: React.ReactNode
  label: string
  value: React.ReactNode
  action: React.ReactNode
}

/** 键值行：20px 图标位 + 76px 固定键列 + 弹性值列 + 行尾动作，高度 40px。 */
const AboutRow: React.FC<AboutRowProps> = ({ icon, label, value, action }) => (
  <div className={styles.row!}>
    <span className={styles.rowIcon!}>{icon}</span>
    <span className={styles.rowKey!}>{label}</span>
    <span className={styles.rowValue!}>{value}</span>
    {action}
  </div>
)

interface BrandBlockProps {
  appName: string
  appVersion: string
}

/** 品牌头块：32px 应用标识 + 名称 + 右侧版本签与许可证标签。 */
const BrandBlock: React.FC<BrandBlockProps> = ({ appName, appVersion }) => (
  <div className={styles.brand!}>
    <span className={styles.brandMark!}>
      <Rabbit size={18} strokeWidth={1.5} aria-hidden="true" />
    </span>
    <span className={styles.brandName!}>{appName}</span>
    <span className={styles.versionChip!}>v{appVersion}</span>
    <span className={styles.licenseTag!}>{LICENSE_NAME}</span>
  </div>
)

/** 关于页：品牌头块 + 项目、联系方式、本地数据、第三方与许可证四张键值信息卡。 */
export const AboutPage: React.FC<EmptyProps> = () => {
  const query = useQuery({
    queryKey: ['system', 'about'],
    queryFn: ({ signal }) => getAbout(signal)
  })
  const localServiceQuery = useQuery({
    queryKey: ['system', 'local-service'],
    queryFn: () => window.agent2live.getLocalServiceInfo()
  })
  return (
    <ManagementPage title="关于" backTo="/settings">
      <div data-testid="about-page" className={styles.stack!}>
        {query.isPending ? <StudioLoading label="正在读取应用信息…" /> : null}
        {query.isError ? <StudioError error={query.error} onRetry={() => void query.refetch()} /> : null}
        {query.data ? (
          <>
            <BrandBlock appName={query.data.appName} appVersion={query.data.appVersion} />
            <ResourceCard title="项目">
              <AboutRow
                icon={<Code size={15} strokeWidth={1.25} aria-hidden="true" />}
                label="源代码"
                value="github.com/fupingyezi/agent2live"
                action={
                  <RowAction
                    label="打开源代码"
                    icon={<ExternalLink size={16} strokeWidth={1.33} aria-hidden="true" />}
                    href={REPO_URL}
                  />
                }
              />
              <AboutRow
                icon={<MessageSquare size={15} strokeWidth={1.25} aria-hidden="true" />}
                label="问题反馈"
                value="issues"
                action={
                  <RowAction
                    label="打开问题反馈"
                    icon={<ExternalLink size={16} strokeWidth={1.33} aria-hidden="true" />}
                    href={`${REPO_URL}/issues`}
                  />
                }
              />
              <AboutRow
                icon={<Package size={15} strokeWidth={1.25} aria-hidden="true" />}
                label="版本发布"
                value="releases"
                action={
                  <RowAction
                    label="打开版本发布"
                    icon={<ExternalLink size={16} strokeWidth={1.33} aria-hidden="true" />}
                    href={`${REPO_URL}/releases`}
                  />
                }
              />
            </ResourceCard>
            <ResourceCard title="联系方式">
              <AboutRow
                icon={<Mail size={15} strokeWidth={1.25} aria-hidden="true" />}
                label="邮箱"
                value={CONTACT_EMAIL}
                action={
                  <RowAction
                    label="发送邮件"
                    icon={<ExternalLink size={16} strokeWidth={1.33} aria-hidden="true" />}
                    href={`mailto:${CONTACT_EMAIL}`}
                  />
                }
              />
              <AboutRow
                icon={<AtSign size={15} strokeWidth={1.25} aria-hidden="true" />}
                label="GitHub"
                value="@fupingyezi"
                action={
                  <RowAction
                    label="打开 GitHub 主页"
                    icon={<ExternalLink size={16} strokeWidth={1.33} aria-hidden="true" />}
                    href={GITHUB_PROFILE_URL}
                  />
                }
              />
            </ResourceCard>
            <ResourceCard title="本地数据">
              <AboutRow
                icon={<Folder size={15} strokeWidth={1.25} aria-hidden="true" />}
                label="数据目录"
                value={query.data.dataDirectory}
                action={
                  <RowAction
                    label="数据目录"
                    icon={<ChevronRight size={16} strokeWidth={1.33} aria-hidden="true" />}
                  />
                }
              />
              <AboutRow
                icon={<Server size={15} strokeWidth={1.25} aria-hidden="true" />}
                label="运行时"
                value={runtimeText(query.data.runtime.node, localServiceQuery.data?.baseUrl)}
                action={
                  <RowAction
                    label="运行时"
                    icon={<ChevronRight size={16} strokeWidth={1.33} aria-hidden="true" />}
                  />
                }
              />
            </ResourceCard>
            <ResourceCard title="第三方与许可证">
              <AboutRow
                icon={<Scale size={15} strokeWidth={1.25} aria-hidden="true" />}
                label="许可证"
                value={LICENSE_NAME}
                action={
                  <RowAction
                    label="许可证"
                    icon={<ChevronRight size={16} strokeWidth={1.33} aria-hidden="true" />}
                  />
                }
              />
              <AboutRow
                icon={<Blocks size={15} strokeWidth={1.25} aria-hidden="true" />}
                label="第三方组件"
                value={THIRD_PARTY_COMPONENTS}
                action={
                  <RowAction
                    label="第三方组件"
                    icon={<ChevronRight size={16} strokeWidth={1.33} aria-hidden="true" />}
                  />
                }
              />
            </ResourceCard>
          </>
        ) : null}
      </div>
    </ManagementPage>
  )
}
