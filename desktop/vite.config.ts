import react from '@vitejs/plugin-react'
import { defineConfig, loadEnv } from 'vite'

export default defineConfig(({ command, mode }) => {
  const env = loadEnv(mode, process.cwd(), '')
  const host = env.TAURI_DEV_HOST
  const apiTarget = env.VITE_DEV_API_PROXY_TARGET ?? 'http://127.0.0.1:8080'

  return {
    plugins: [react()],
    base: command === 'serve' ? '/' : './',
    clearScreen: false,
    server: {
      host: host || '127.0.0.1',
      port: 5173,
      strictPort: true,
      hmr: host ? { protocol: 'ws', host, port: 5174 } : undefined,
      watch: {
        ignored: ['**/src-tauri/**'],
      },
      proxy: {
        '/api': {
          target: apiTarget,
          changeOrigin: true,
          rewrite: (path) => path.replace(/^\/api/, ''),
        },
      },
    },
  }
})
