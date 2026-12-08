import { defineConfig } from 'vitest/config';
import os from 'node:os';
import path from 'node:path';

export default defineConfig({
  resolve: {
    alias: {
      '@synapse-mcp/core': path.resolve(__dirname, 'packages/core/src/index.ts'),
      '@synapse-mcp/storage-sqlite': path.resolve(__dirname, 'packages/storage-sqlite/src/index.ts'),
      '@synapse-mcp/server': path.resolve(__dirname, 'packages/server/src/index.ts'),
      '@synapse-mcp/mcp-bridge': path.resolve(__dirname, 'packages/mcp-bridge/src/index.ts'),
      '@synapse-mcp/cli': path.resolve(__dirname, 'packages/cli/src/index.ts'),
    },
  },
  test: {
    globals: false,
    environment: 'node',
    include: ['packages/*/test/**/*.test.ts'],
    testTimeout: 15000,
    // Never let tests read or write the developer's real ~/.synapse credentials.
    env: {
      SYNAPSE_HOME: path.join(os.tmpdir(), `synapse-test-home-${process.pid}`),
    },
  },
});
