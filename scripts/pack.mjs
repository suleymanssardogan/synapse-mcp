// Bundles CLI, hub, MCP bridge and dashboard into one installable tarball: npm run pack:team
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { build } from 'esbuild';

const out = 'build/synapse-team';
const external = ['commander', 'fastify', 'zod', '@modelcontextprotocol/sdk', '@vscode/tree-sitter-wasm'];
fs.rmSync('build', { recursive: true, force: true });

await build({
  entryPoints: { bin: 'packages/cli/dist/bin.js', 'mcp-bridge': 'packages/mcp-bridge/dist/bin.js' },
  outdir: `${out}/dist`,
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  external: external.flatMap((name) => [name, `${name}/*`]),
});
fs.cpSync('packages/server/public', `${out}/public`, { recursive: true });
fs.cpSync('packages/cli/assets', `${out}/assets`, { recursive: true });
fs.copyFileSync('LICENSE', `${out}/LICENSE`);

const versions = {};
for (const pkg of ['cli', 'server', 'mcp-bridge', 'core']) {
  Object.assign(versions, JSON.parse(fs.readFileSync(`packages/${pkg}/package.json`, 'utf8')).dependencies);
}
fs.writeFileSync(
  `${out}/package.json`,
  JSON.stringify(
    {
      name: 'synapse-team',
      version: '0.3.0',
      description: 'Keep a team of coding agents out of each other’s way',
      license: 'MIT',
      type: 'module',
      bin: { synapse: 'dist/bin.js' },
      engines: { node: '>=22.5.0' },
      dependencies: Object.fromEntries(external.map((name) => [name, versions[name]])),
    },
    null,
    2,
  ),
);
execFileSync('npm', ['pack', '--pack-destination', '..'], { cwd: out, stdio: 'inherit' });
