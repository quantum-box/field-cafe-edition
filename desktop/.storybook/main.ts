import { fileURLToPath } from 'node:url'
import type { StorybookConfig } from '@storybook/react-vite'
import { mergeConfig } from 'vite'

const config: StorybookConfig = {
  framework: '@storybook/react-vite',
  stories: ['../src/**/*.stories.tsx'],
  async viteFinal(config) {
    return mergeConfig(config, {
      resolve: { dedupe: ['react', 'react-dom'] },
      server: { fs: { allow: [fileURLToPath(new URL('../..', import.meta.url))] } },
    })
  },
}

export default config
