export function normalizeRepoPath(rawPath: string): string {
  const posix = rawPath.replace(/\\/g, '/').trim();
  const withoutLeadingDot = posix.replace(/^(\.\/)+/, '').replace(/^\/+/, '');
  const segments = withoutLeadingDot.split('/').filter((seg) => seg.length > 0 && seg !== '.');
  const resolved: string[] = [];
  for (const seg of segments) {
    if (seg === '..') {
      if (resolved.length > 0) {
        resolved.pop();
      }
    } else {
      resolved.push(seg);
    }
  }
  return resolved.join('/');
}

export function normalizeRepoPaths(paths: readonly string[]): string[] {
  const unique = new Set<string>();
  for (const p of paths) {
    const norm = normalizeRepoPath(p);
    if (norm.length > 0) {
      unique.add(norm);
    }
  }
  return [...unique].sort();
}
