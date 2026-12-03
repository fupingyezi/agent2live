import React from 'react'
import type { Preview } from '@storybook/react-vite'
import '../src/styles/index.css'

const preview: Preview = {
  globalTypes: {
    motion: {
      description: '动效检查',
      toolbar: {
        title: '动效',
        icon: 'mirror',
        items: [
          { value: 'system', title: '跟随系统' },
          { value: 'reduced', title: '减弱动效' }
        ]
      }
    }
  },
  initialGlobals: {
    motion: 'system'
  },
  decorators: [
    (Story, context) =>
      React.createElement(
        'div',
        {
          'data-theme': 'studio',
          'data-motion': context.globals.motion === 'reduced' ? 'reduced' : undefined,
          style: {
            minHeight: '100vh',
            padding: '32px',
            background: 'var(--a2l-color-app-bg)',
            color: 'var(--a2l-color-text)'
          }
        },
        React.createElement(Story)
      )
  ],
  parameters: {
    controls: {
      expanded: true
    },
    actions: {
      argTypesRegex: '^on[A-Z].*'
    },
    a11y: {
      test: 'error'
    },
    viewport: {
      viewports: {
        desktop: {
          name: 'Desktop',
          styles: { width: '1280px', height: '800px' }
        },
        inspector: {
          name: 'Inspector',
          styles: { width: '384px', height: '900px' }
        },
        narrow: {
          name: 'Narrow',
          styles: { width: '720px', height: '800px' }
        },
        pet: {
          name: 'Pet',
          styles: { width: '360px', height: '640px' }
        }
      }
    }
  }
}

export default preview
