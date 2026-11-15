import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { resolve } from 'node:path'

const SERVER_PORT = Number(process.env['PORT'] ?? 3000)

export default defineConfig({
  root: 'client',
  plugins: [react()],
  resolve: {
    alias: {
      '@': resolve(__dirname, 'client/src'),
      '@shared': resolve(__dirname, 'shared')
    }
  },
  build: {
    outDir: resolve(__dirname, 'dist/client'),
    emptyOutDir: true
  },
  server: {
    port: 5173,
    host: true,
    proxy: {
      // changeOrigin: サーバーは Host が localhost:<PORT> の要求だけを受ける。開発中の Origin(http://localhost:5173)を通すには
      // サーバー側を QC_PUBLIC_URL=http://localhost:5173 で起動する
      '/api': { target: `http://localhost:${SERVER_PORT}`, ws: true, changeOrigin: true }
    }
  }
})
