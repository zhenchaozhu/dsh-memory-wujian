// Builds the settings page into ui/dist: one ES module carrying its own Vue runtime, and one
// style sheet. The client loads both through the internal API (api/ui-assets.mjs).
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
    outDir: here('./dist'),
    emptyOutDir: true,
    lib: { entry: here('./element.js'), formats: ['es'], fileName: () => 'memory-settings.js', cssFileName: 'memory-settings' },
    rollupOptions: { output: { inlineDynamicImports: true } },
  },
})
