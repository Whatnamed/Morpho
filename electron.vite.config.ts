import { defineConfig } from 'electron-vite';
import react from '@vitejs/plugin-react';
export default defineConfig({
  main: { build: { rollupOptions: { input: { index: 'src/main/index.ts', 'chunks/reader-worker': 'src/backend/assets/reader-worker.ts' } } } },
  preload: {
    build: { externalizeDeps: false, rollupOptions: { output: { format: 'cjs', entryFileNames: 'index.cjs', codeSplitting: false } } }
  },
  renderer: { plugins: [react()] }
});
