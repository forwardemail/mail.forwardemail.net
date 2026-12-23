import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['specs/**/*.spec.ts'],
    setupFiles: ['./setup/undici-dispatcher.ts', './setup/per-test.ts'],
    // There is one phone, so one spec file at a time. The stand-in in a
    // browser (scripts/web.mjs) can open several.
    fileParallelism: process.env.E2E_REMOTE === 'web',
    maxWorkers: 3,
    // Cold-start emulator + WebView appearance can take 30–60s.
    testTimeout: 180_000,
    hookTimeout: 60_000,
    reporters: ['default', ['junit', { outputFile: './reports/junit.xml' }]],
  },
});
