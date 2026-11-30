import { defineConfig } from '@playwright/test';
export default defineConfig({
  testDir: './tests', fullyParallel: false, workers: 1, retries: 0,
  timeout: 60_000, expect: { timeout: 10_000 },
  reporter: [['list']], outputDir: 'test-results',
  projects: [{ name: 'built' }, { name: 'dev' }, { name: 'packaged' }]
});
