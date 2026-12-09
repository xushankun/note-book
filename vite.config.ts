import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { fileURLToPath, URL } from 'node:url'

const host = process.env.TAURI_DEV_HOST

export default defineConfig({
  plugins: [react()],
  // 相对路径：Tauri 打包后资源从 tauri://localhost 加载
  base: './',
  resolve: {
    alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) },
  },
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host ? { protocol: 'ws', host, port: 1421 } : undefined,
    watch: { ignored: ['**/src-tauri/**'] },
  },
  envPrefix: ['VITE_', 'TAURI_ENV_*'],
  build: {
    // Tauri 用 tauri://localhost 自定义协议加载资源，
    // 绝对路径 /assets/x.js 会解析到协议根而 404，必须走相对路径。
    target: 'chrome105',
    minify: 'esbuild',
    sourcemap: false,
    outDir: 'dist',
    emptyOutDir: true,
    // 两个入口：主窗（index.html）与桌面贴纸窗（sticker.html）。
    //
    // 贴纸窗做成独立页面而不是给主窗挂 `?mode=sticker`：贴纸最多同时开 8 个，
    // 每个都是独立 WebView2 进程，让它只加载自己需要的代码能省下可观的常驻内存。
    rollupOptions: {
      input: {
        main: fileURLToPath(new URL('./index.html', import.meta.url)),
        sticker: fileURLToPath(new URL('./sticker.html', import.meta.url)),
      },
    },
  },
})
