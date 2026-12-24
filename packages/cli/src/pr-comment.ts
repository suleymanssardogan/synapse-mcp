import fs from 'node:fs';
import path from 'node:path';

const FILES = {
  'synapse-overlap.yml': '.github/workflows/synapse-overlap.yml',
  'synapse-overlap.mjs': '.github/synapse-overlap.mjs',
};

/** Adds the GitHub workflow that comments on pull requests. It needs git and GitHub only, not the hub. */
export function installPrComment(repoRoot: string): string[] {
  if (!fs.existsSync(path.join(repoRoot, '.git'))) throw new Error('Run this in the top folder of a git repository.');
  return Object.entries(FILES).map(([asset, file]) => {
    const target = path.join(repoRoot, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(new URL(`../assets/${asset}`, import.meta.url), target);
    return file;
  });
}
