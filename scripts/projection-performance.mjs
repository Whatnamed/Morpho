import { build } from 'vite';

await build({
  configFile: false,
  envFile: false,
  logLevel: 'error',
  build: {
    target: 'node22', ssr: true, outDir: 'temp/projection-performance', emptyOutDir: false,
    rollupOptions: {
      input: 'scripts/projection-performance.ts',
      output: { entryFileNames: 'measure.js' }
    }
  }
});
await import('../temp/projection-performance/measure.js');
