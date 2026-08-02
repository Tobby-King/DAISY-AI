import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Unit tests only. The integration suites under tests/integration are
    // plain Node/shell scripts driving the *compiled* output in dist/, so they
    // are run through their own npm scripts (see test:integration).
    include: ['tests/*.test.ts'],
  },
});
