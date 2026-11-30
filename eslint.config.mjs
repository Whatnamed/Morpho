import tseslint from 'typescript-eslint';
export default tseslint.config(
  { ignores: ['node_modules/**', 'out/**', 'dist/**', 'temp/**', 'output/**', '.next/**', '.open-next/**', 'coverage/**', 'test-results/**', 'playwright-report/**'] },
  ...tseslint.configs.recommended,
  { files: ['src/renderer/**/*.{ts,tsx}', 'src/shared/**/*.ts'], rules: {
    'no-restricted-imports': ['error', { patterns: ['node:*', 'electron', '**/main/*', '**/backend/*', '**/preload/*'] }]
  } }
);
