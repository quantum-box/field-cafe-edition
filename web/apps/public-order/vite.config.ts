import { cloudflare } from '@cloudflare/vite-plugin'
import { tanstackStart } from '@tanstack/react-start/plugin/vite'
import react from '@vitejs/plugin-react'
import { createRequire } from 'node:module'
import { dirname } from 'node:path'
import { defineConfig, normalizePath } from 'vite'
import { viteStaticCopy } from 'vite-plugin-static-copy'

const require = createRequire(import.meta.url)
const packageFile = (packageName: string, file: string) =>
  normalizePath(dirname(require.resolve(packageName + '/package.json')) + '/' + file)
const ocrAssets = 'reception-ocr/v7'

export default defineConfig({
  server: {
    port: 5174,
  },
  resolve: {
    tsconfigPaths: true,
  },
  plugins: [
    viteStaticCopy({
      targets: [
        { src: packageFile('tesseract.js', 'dist/worker.min.js'), dest: ocrAssets },
        { src: packageFile('tesseract.js-core', 'tesseract-core*-lstm.wasm.js'), dest: ocrAssets },
        ...['jpn', 'eng'].map(language => ({
          src: packageFile('@tesseract.js-data/' + language, '4.0.0_best_int/' + language + '.traineddata.gz'),
          dest: ocrAssets,
        })),
      ].map(target => ({ ...target, rename: { stripBase: true } })),
    }),
    cloudflare({ viteEnvironment: { name: 'ssr' } }),
    tanstackStart({
      router: {
        routeFileIgnorePattern: '(^|/)order-flow\\.tsx$',
      },
    }),
    react(),
  ],
})
