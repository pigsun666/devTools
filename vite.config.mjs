import { defineConfig } from 'vite';

export default defineConfig(({ mode }) => ({
  base: './',
  build: { outDir: 'dist/renderer' },
  plugins: mode === 'prototype' ? [{
    name: 'tauri-local-ipc',
    transformIndexHtml(html) {
      return html.replace("default-src 'self';", "default-src 'self'; connect-src 'self' ipc: http://ipc.localhost;");
    },
  }] : [],
}));
