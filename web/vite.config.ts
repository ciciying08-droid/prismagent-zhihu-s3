import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  plugins: [react()],
  base: './',
  build: {
    // Inline image imports and CSS URLs before the offline script embeds both bundles.
    assetsInlineLimit: (file) => /\.(?:avif|gif|ico|jpe?g|png|svg|webp)$/i.test(file) || undefined,
  },
  server: {
    proxy: { '/api': 'http://127.0.0.1:8787' },
  },
})
