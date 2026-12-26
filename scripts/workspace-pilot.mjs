import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { z } from 'zod';
import { createWorkspaceServer } from '../packages/server/dist/index.js';
import { SqliteStorage } from '../packages/storage-sqlite/dist/index.js';

const measurement = z.object({
  participant: z.string().min(1),
  client: z.enum(['claude', 'cursor', 'copilot', 'codex', 'gemini', 'scripted']),
  scenario: z.enum(['overlap', 'handoff']),
  waitMs: z.number().nonnegative().nullable(),
  reworkMinutes: z.number().nonnegative().nullable(),
  falseWarnings: z.number().int().nonnegative().nullable(),
});

function summarize(kind, rows) {
  const metric = (field) => {
    const values = rows.flatMap((row) => row[field] === null ? [] : [row[field]]).sort((a, b) => a - b);
    return {
      measured: values.length, missing: rows.length - values.length,
      median: values.length ? (values[Math.floor(values.length / 2)] + values[Math.floor((values.length - 1) / 2)]) / 2 : null,
      total: values.length ? values.reduce((sum, value) => sum + value, 0) : null,
    };
  };
  return { kind, participants: new Set(rows.map((row) => row.participant)).size,
    clients: [...new Set(rows.map((row) => row.client))], scenarios: [...new Set(rows.map((row) => row.scenario))],
    waitMs: metric('waitMs'), reworkMinutes: metric('reworkMinutes'), falseWarnings: metric('falseWarnings') };
}

async function scriptedPilot() {
  const workspaceId = randomUUID();
  const scope = 'workspace:' + workspaceId;
  const storage = new SqliteStorage();
  const app = createWorkspaceServer({ storage, workspaceId, name: 'Pilot fixture', repos: ['api', 'web'],
    agentToken: randomUUID(), adminToken: randomUUID() });
  const people = Array.from({ length: 5 }, (_, index) => {
    const invite = storage.createInvite(scope, 'member-' + (index + 1));
    return storage.redeemInvite(scope, invite.code);
  });
  const rows = [];
  const record = (person, scenario, waitMs = null, falseWarnings = null) => rows.push({
    participant: person.member.name, client: 'scripted', scenario, waitMs, reworkMinutes: null, falseWarnings,
  });
  try {
    const url = await app.listen({ host: '127.0.0.1', port: 0 });
    async function call(person, endpoint, payload, method = payload ? 'POST' : 'GET') {
      const response = await fetch(url + endpoint, { method, signal: AbortSignal.timeout(5000),
        headers: { authorization: 'Bearer ' + person.token, ...(payload ? { 'content-type': 'application/json' } : {}) },
        body: payload ? JSON.stringify(payload) : undefined });
      if (!response.ok) throw new Error(method + ' ' + endpoint + ' returned ' + response.status);
      return response.json();
    }
    const reserve = (person, repo) => call(person, '/repos/' + repo + '/api/v1/wip/reserve', {
      sessionId: person.member.name, memberId: person.member.name, agentId: 'pilot', branch: 'pilot', files: ['src/shared.ts'], intent: 'Pilot',
    });
    const release = (person) => call(person, '/repos/api/api/v1/file-release', { file: 'src/shared.ts' });
    if (!(await reserve(people[0], 'api')).claim || !(await reserve(people[3], 'web')).claim) throw new Error('Cross-repo paths overlapped');
    record(people[3], 'overlap', 0, 0);
    const queued = [];
    for (const person of people.slice(1, 3)) {
      if ((await reserve(person, 'api')).claim) throw new Error('A conflicting reservation was granted');
      await call(person, '/repos/api/api/v1/file-queue', { file: 'src/shared.ts' });
      queued.push({ person, start: performance.now() });
    }
    await release(people[0]);
    if ((await reserve(people[2], 'api')).claim) throw new Error('A later waiter bypassed the queue');
    for (const { person, start } of queued) {
      if (!(await reserve(person, 'api')).claim) throw new Error('FIFO reservation failed');
      record(person, 'overlap', Math.round(performance.now() - start));
      await release(person);
    }
    const task = await call(people[0], '/repos/api/api/v1/handoffs', { fromAgent: 'pilot', fromMemberId: people[0].member.name,
      toRepo: 'web', toMember: people[4].member.name, toRole: 'developer', title: 'Adapt sample consumer', summary: 'Use the new cursor.' });
    const taken = await call(people[4], '/repos/web/api/v1/handoffs/' + task.id + '/work',
      { expectedVersion: task.version, change: { branch: 'pilot-web' } }, 'PATCH');
    await call(people[4], '/repos/web/api/v1/handoffs/' + task.id + '/checkpoint', { expectedVersion: taken.version,
      checkpoint: { nextStep: 'Run consumer tests', files: ['src/shared.ts'] } }, 'PUT');
    const resumed = await call(people[3], '/repos/web/api/v1/context/handoff/' + task.id);
    if (resumed.checkpoint?.nextStep !== 'Run consumer tests') throw new Error('Continuation card unavailable to the incoming client');
    record(people[0], 'handoff');
    record(people[4], 'handoff');
    return rows;
  } finally {
    await app.close();
    storage.close();
  }
}

const [mode, file] = process.argv.slice(2);
if (mode === '--scripted') {
  console.log(JSON.stringify(summarize('scripted-fixture', measurement.array().parse(await scriptedPilot())), null, 2));
} else if (mode === '--report' && file) {
  const observed = measurement.refine((row) => row.client !== 'scripted', 'Use a native client for observed rows');
  const rows = observed.array().min(1).parse(JSON.parse(await readFile(file, 'utf8')));
  console.log(JSON.stringify(summarize('team-reported', rows), null, 2));
} else {
  console.error('Usage: node scripts/workspace-pilot.mjs --scripted | --report observations.json');
  process.exitCode = 1;
}
