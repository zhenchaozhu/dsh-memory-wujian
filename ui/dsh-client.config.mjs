// Builds the DeepSeek Harness Client bundle into client/client.js: a ModuleLoader
// factory carrying the Vue page, its styles, and the React settings-section component.
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'

const here = path => fileURLToPath(new URL(path, import.meta.url))

export default defineConfig({
  root: here('.'),
  publicDir: false,
  plugins: [vue()],
  define: { 'process.env.NODE_ENV': JSON.stringify('production') },
  build: {
    outDir: here('../client'),
    emptyOutDir: true,
    lib: { entry: here('./dsh-client.js'), formats: ['cjs'], fileName: () => 'client.js' },
    rollupOptions: {
      external: ['react'],
      output: {
        inlineDynamicImports: true,
        banner: "window.__ModuleLoader__.load({ id: 'dsh-memory-wujian', factory: (require) => { var module = { exports: {} }; var exports = module.exports;",
        footer: 'return module.exports; } });',
      },
    },
  },
})
