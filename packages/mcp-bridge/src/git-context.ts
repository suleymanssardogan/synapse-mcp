import { execFileSync } from 'node:child_process';
import { normalizeRepoPaths } from '@synapse-mcp/core';

export interface GitSnapshot {
  isGitRepo: boolean;
  branch: string;
  modifiedFiles: string[];
}

export function readGitSnapshot(cwd: string): GitSnapshot {
  try {
    const branch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();

    const porcelain = execFileSync('git', ['status', '--porcelain'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });

    const files: string[] = [];
    for (const line of porcelain.split('\n')) {
      if (line.length >= 4) {
        const rawPath = line.slice(3).trim();
        const renamed = rawPath.includes(' -> ') ? rawPath.split(' -> ').pop()! : rawPath;
        files.push(renamed);
      }
    }

    return {
      isGitRepo: true,
      branch: branch || 'main',
      modifiedFiles: normalizeRepoPaths(files),
    };
  } catch {
    return {
      isGitRepo: false,
      branch: 'local',
      modifiedFiles: [],
    };
  }
}
