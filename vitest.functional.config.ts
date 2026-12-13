import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

// Functional smoke tests hit real YouTube: kept out of `npm test` (vitest.config.ts
// excludes them) and run only with `npm run test:functional`, through this config.
export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    include: ['src/tests/functional/**/*.test.ts'],
  },
  resolve: {
    alias: {
      src: fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
});
