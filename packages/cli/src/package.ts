import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const here = path.dirname(fileURLToPath(import.meta.url));

/** Builds the installable package of this very version, so teammates get what the hub runs. */
export async function buildTeamPackage(): Promise<string> {
  const windows = process.platform === 'win32';
  const installed = path.join(here, '..');
  const { name } = JSON.parse(fs.readFileSync(path.join(installed, 'package.json'), 'utf8')) as { name: string };
  if (name === 'synapse-team') {
    const out = fs.mkdtempSync(path.join(os.tmpdir(), 'synapse-pack-'));
    // npm is a script on Windows and needs a shell there; the quotes keep a path with spaces together.
    const target = windows ? `"${out}"` : out;
    await run('npm', ['pack', '--ignore-scripts', '--pack-destination', target], { cwd: installed, shell: windows });
    return path.join(out, fs.readdirSync(out).find((f) => f.endsWith('.tgz'))!);
  }
  const clone = path.resolve(here, '..', '..', '..');
  await run(process.execPath, [path.join('scripts', 'pack.mjs')], { cwd: clone });
  const build = path.join(clone, 'build');
  return path.join(build, fs.readdirSync(build).find((f) => f.endsWith('.tgz'))!);
}
