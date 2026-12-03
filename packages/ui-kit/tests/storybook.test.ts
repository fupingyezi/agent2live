import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const moduleUrl = import.meta.url

const EXPECTED_STORIES = {
  actions: [
    'ButtonVariants',
    'ButtonStates',
    'IconInteraction',
    'ButtonBusy',
    'LinkVariants',
    'ToggleVariants',
    'ButtonGroupVariants',
    'ToggleGroupVariants'
  ],
  chat: [
    'ChatMessages',
    'ChatRunStates',
    'ChatMessageStates',
    'ChatEvidenceStates',
    'ChatDraftStates',
    'ChatHistoryStates',
    'ChatModelSelect',
    'ChatNarrow'
  ],
  'chat-workbench': ['ChatWorkbench'],
  'data-display': [
    'BadgeTagPill',
    'AvatarVariants',
    'CardStates',
    'ImageStates',
    'ListVariants',
    'TableStates',
    'TreeLifecycle',
    'ReducedMotionTree'
  ],
  feedback: [
    'BannerStates',
    'BannerLifecycle',
    'NotificationQueue',
    'ProgressStates',
    'LoadingSizes',
    'SkeletonStates',
    'ReducedMotionBanner'
  ],
  forms: [
    'FieldStates',
    'InputStates',
    'TextareaStates',
    'NumberInputStates',
    'SelectLifecycle',
    'ModelSelectLifecycle',
    'CheckboxAndRadioStates',
    'SwitchStates',
    'SliderStates',
    'SearchStates',
    'FileUploadStates',
    'ReducedMotionSelect'
  ],
  foundations: ['Colors', 'Typography', 'IconSizes', 'DividerStates', 'SurfaceLevels'],
  layout: ['StackSpacing', 'GridColumns', 'ScrollAreaStates', 'ResizableStates'],
  navigation: [
    'BreadcrumbStates',
    'TabsStates',
    'TabListStates',
    'MenuLifecycle',
    'PaginationStates',
    'StepsStates'
  ],
  overlays: [
    'ModalLifecycle',
    'ReducedMotionModal',
    'ConfirmModalStates',
    'DrawerLifecycle',
    'PopoverLifecycle',
    'TooltipStates',
    'ReducedMotionDrawer',
    'ReducedMotionPopover'
  ]
} as const

describe('Storybook coverage', () => {
  it('publishes component-level stories with lifecycle inspection entries', () => {
    const missing: string[] = []

    for (const [category, stories] of Object.entries(EXPECTED_STORIES)) {
      const source = readFileSync(new URL(`../src/stories/${category}.stories.tsx`, moduleUrl), 'utf8')
      for (const story of stories) {
        if (!source.includes(`export const ${story}: Story`)) missing.push(`${category}/${story}`)
      }
    }

    expect(missing).toEqual([])
  })
})
