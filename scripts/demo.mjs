// Starts an in-memory hub with sample data so you can try the dashboard: npm run demo
import { SqliteStorage } from '../packages/storage-sqlite/dist/index.js';
import { createHubServer } from '../packages/server/dist/index.js';

const agentToken = 'demo-agent-token-0123456789';
const adminToken = 'demo-admin-token-0123456789';
const projectId = 'campus-market';
const storage = new SqliteStorage(':memory:');
const app = createHubServer({ storage, agentToken, adminToken, projectId });

// Use your own team's names without committing them: DEMO_NAMES=a,b,c,d,e npm run demo
const names = (process.env.DEMO_NAMES ?? '').split(',').map((n) => n.trim()).filter(Boolean);
const team = ['suleyman', 'ayse', 'mert', 'elif', 'deniz'].map((n, i) => names[i] ?? n);
const [me, second, third, fourth] = team;

for (const name of team) {
  storage.redeemInvite(projectId, storage.createInvite(projectId, name).code);
}
const work = [
  [me, 'claude-code', 'feat/auth', ['src/api/auth.ts', 'src/api/session.ts'], 'Move login to session cookies'],
  [second, 'cursor', 'feat/profile', ['src/web/Profile.tsx', 'src/api/session.ts'], 'Show the signed-in user'],
  [third, 'copilot', 'feat/search', ['src/search/index.ts'], 'Add listing search'],
  [fourth, 'claude-code', 'feat/payments', ['src/api/payments.ts', 'db/schema.sql'], 'Store payment intents'],
];
for (const [memberId, agentId, branch, files, intent] of work) {
  const sessionId = `s-${memberId}`;
  storage.registerSession({ projectId, sessionId, memberId, agentId, role: 'developer', ttlSeconds: 86400 });
  storage.claimWip({ projectId, sessionId, memberId, agentId, branch, files, intent, storyRef: branch, ttlSeconds: 86400 });
}
storage.proposeContract({
  projectId, name: 'POST /login', contractVersion: '2.0', kind: 'rest', breaking: true,
  schema: '{ "email": "string", "password": "string" } -> Set-Cookie: sid',
  relatedFiles: ['src/api/auth.ts'], proposedBy: `${me}/claude-code`,
});
storage.createHandoff({
  projectId, fromAgent: 'claude-code', fromMemberId: me, toRole: 'frontend',
  title: 'Switch the client to cookies', summary: 'Remove the bearer header from fetch calls.',
});
storage.shareLesson({
  projectId, authorId: `${third}/copilot`, symptom: 'Search returned deleted listings',
  rootCause: 'Index was not updated on delete', resolution: 'Reindex inside the delete transaction',
});

await app.listen({ host: '127.0.0.1', port: 4747 });
console.log(`Open http://127.0.0.1:4747\nadmin key: ${adminToken}\nagent key: ${agentToken}`);
