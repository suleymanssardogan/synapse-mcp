// Written by "synapse pr-comment install". Runs in GitHub Actions on a pull request.
// Comments when another recent branch changes the same files, and says whether git can merge the two.
import { execFileSync } from 'node:child_process';

const MARKER = '<!-- synapse-overlap -->';
const RECENT_DAYS = 30;
const MAX_BRANCHES = 100;
const MAX_FILES = 10;

const { GITHUB_REPOSITORY: repo, GITHUB_TOKEN: token, PR_NUMBER: number, HEAD_REF: head, HEAD_SHA: sha, BASE_REF: base } = process.env;
const api = process.env.GITHUB_API_URL ?? 'https://api.github.com';
const web = process.env.GITHUB_SERVER_URL ?? 'https://github.com';

const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
const list = (text) => text.split('\0').filter(Boolean);

async function github(method, path, body) {
  const res = await fetch(`${api}/repos/${repo}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json' },
    body: body && JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`GitHub answered ${res.status} to ${method} ${path}`);
  return res.json();
}

async function pages(path) {
  const all = [];
  for (let page = 1; page <= 20; page++) {
    const items = await github('GET', `${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`);
    all.push(...items);
    if (items.length < 100) break;
  }
  return all;
}

/** Branch and file names are chosen by people, so they are shown as code and cannot format the comment. */
const code = (text) => `<code>${text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/[@#|`*_[\]\\]/g, (c) => `&#${c.charCodeAt(0)};`)}</code>`;

const changedFiles = (ref) => {
  try {
    return list(git('diff', '--name-only', '-z', `origin/${base}...${ref}`));
  } catch {
    return []; // no common history
  }
};

/** Files git cannot merge by itself. Undefined when this git is too old to tell. */
function conflictsWith(ref) {
  try {
    git('merge-tree', '--write-tree', '--name-only', '--no-messages', '-z', sha, ref);
    return [];
  } catch (err) {
    if (err.status !== 1) return undefined;
    return list(err.stdout).slice(1); // the first entry is the tree
  }
}

const mine = new Set(changedFiles(sha));
const since = Date.now() / 1000 - RECENT_DAYS * 24 * 60 * 60;
const branches = git('for-each-ref', '--sort=-committerdate', '--format=%(refname:lstrip=3)%09%(committerdate:unix)', 'refs/remotes/origin')
  .split('\n')
  .filter(Boolean)
  .map((line) => line.split('\t'))
  .filter(([name, at]) => ![head, base, 'HEAD'].includes(name) && Number(at) >= since)
  .slice(0, MAX_BRANCHES);

const pulls = new Map(
  (await pages('/pulls?state=open')).filter((p) => p.head.repo?.full_name === repo).map((p) => [p.head.ref, p]),
);

const found = [];
for (const [name] of branches) {
  const ref = `origin/${name}`;
  const shared = changedFiles(ref).filter((f) => mine.has(f));
  if (shared.length === 0) continue;
  found.push({ name, shared, conflicts: conflictsWith(ref), pull: pulls.get(name) });
}
found.sort((a, b) => (b.conflicts?.length ?? 0) - (a.conflicts?.length ?? 0));

const files = (names) => names.slice(0, MAX_FILES).map(code).join(', ') + (names.length > MAX_FILES ? ` and ${names.length - MAX_FILES} more` : '');
const body = [
  MARKER,
  found.length > 0
    ? `**Synapse:** ${found.length === 1 ? 'another branch changes' : `${found.length} other branches change`} the same files.`
    : '**Synapse:** no other recent branch changes the same files anymore.',
  '',
  ...found.map(({ name, shared, conflicts, pull }) => {
    const where = pull ? `<a href="${web}/${repo}/pull/${pull.number}">#${pull.number}</a> ${code(name)} by ${code(pull.user.login)}` : code(name);
    const state = conflicts === undefined ? '' : conflicts.length > 0 ? ` **Conflicts in ${files(conflicts)}.**` : ' Git can merge them.';
    return `- ${where}: ${files(shared)}.${state}`;
  }),
].join('\n');

const previous = (await pages(`/issues/${number}/comments`)).find((c) => c.user?.type === 'Bot' && c.body?.startsWith(MARKER));
if (previous) {
  if (previous.body !== body) await github('PATCH', `/issues/comments/${previous.id}`, { body });
} else if (found.length > 0) {
  await github('POST', `/issues/${number}/comments`, { body });
}
console.log(`${found.length} overlapping branch(es)`);
