import { build } from 'vite';

for (const name of Object.keys(process.env)) if (name.toUpperCase().startsWith('OPENAI_')) delete process.env[name];
process.env.OPENAI_LOG = 'off';

await build({
  configFile: false,
  envFile: false,
  logLevel: 'error',
  build: {
    target: 'node22', ssr: true, outDir: 'temp/agent-lab-build', emptyOutDir: false,
    rollupOptions: {
      input: { lab: 'scripts/agent-lab/run.ts', 'reader-worker': 'src/backend/assets/reader-worker.ts' },
      output: { entryFileNames: '[name].js', chunkFileNames: '[name]-[hash].js' }
    }
  }
});
await import('../temp/agent-lab-build/lab.js');
