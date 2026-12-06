import { defineConfig } from 'vitest/config';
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
  },
});
