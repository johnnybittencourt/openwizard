import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'
import { licensesText } from './scripts/licenses.mjs'
import brand from './shared/brand.json' with { type: 'json' }

const engine = `http://127.0.0.1:${brand.port}`

export default defineConfig({
  root: 'ui',
  plugins: [react(), { name: 'brand', transformIndexHtml: (html) => html.replaceAll('%BRAND_NAME%', brand.name) },
    { name: 'licenses', generateBundle() { this.emitFile({ type: 'asset', fileName: 'licenses.txt', source: licensesText(import.meta.dirname) }) } }],
  build: { outDir: '../dist/ui', emptyOutDir: true,
    assetsInlineLimit: (f) => (/\.(?:woff2?|ttf)$/.test(f) ? false : undefined) /* a small font inside the stylesheet is blocked by our own CSP */ },
  // The office preview's engines run in module workers that code-split (fonts, WASM).
  worker: { format: 'es' },
  assetsInclude: ['**/*.wasm'],
  server: {
    port: brand.devPort,
    strictPort: true,
    // The engine refuses a foreign Origin, so the dev proxy presents the engine's own origin.
    proxy: { '/api': { target: engine, changeOrigin: true, configure: (p) => void p.on('proxyReq', (r) => r.setHeader('origin', engine)) } },
  },
})
