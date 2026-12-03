import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { access, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { git } from '../src/forge.mjs';
import { execute } from '../src/lookout.mjs';

const repo = 'fixture/project', sourceRepo = 'fixture/upstream';
const target = { repository: repo, ref: 'main' };

async function fixture(fn) {
  const root = await mkdtemp(join(tmpdir(), 'scout-runner-'));
  try {
    const bare = join(root, 'remote.git'), checkout = join(root, 'target'), config = join(root, 'sources.json');
    await mkdir(bare);
    await mkdir(checkout);
    git(bare, ['init', '--bare', '-b', 'main']);
    git(checkout, ['init', '-b', 'main']);
    git(checkout, ['config', 'user.name', 'Scout fixture']);
    git(checkout, ['config', 'user.email', 'fixture@example.invalid']);
    await writeFile(join(checkout, 'app.cjs'), "module.exports = 'pass seed';\n");
    await writeFile(join(checkout, 'accept.cjs'), "if (!require('./app.cjs').startsWith('pass ') || process.env.GH_TOKEN) process.exit(4);\n");
    git(checkout, ['add', '.']); git(checkout, ['commit', '-m', 'Seed']);
    git(checkout, ['remote', 'add', 'origin', bare]); git(checkout, ['push', 'origin', 'main']);
    const settings = {
      target, sources: [{ id: 'upstream', kind: 'github-releases', repository: sourceRepo }],
      execution: {
        checkout, allowDraftWrites: true, paths: ['app.cjs'],
        projectChecks: [{ name: 'Syntax', argv: ['node', '--check', 'app.cjs'] }],
        acceptanceChecks: [{ name: 'Contract', argv: ['node', 'accept.cjs'] }]
      }
    };
    await writeFile(config, JSON.stringify(settings));
    const prs = [], receipts = new Map();
    let release = null;
    const controls = {};
    const bareGit = args => git(bare, args);
    const openRow = p => ({ ...p, head: { ...p.head, sha: bareGit(['rev-parse', `refs/heads/${p.head.ref}`]) } });
    const deps = {
      git(cwd, args) {
        if (args[0] === 'remote' && args[1] === 'get-url') return `https://github.com/${repo}.git`;
        if (args[0] === 'worktree' && args[1] === 'remove' && !args.includes('--force')) controls.beforeRemove?.(args);
        return git(cwd, args);
      },
      forge: {
        viewer: () => 'fixture',
        open: () => { controls.onOpen?.(); return prs.filter(p => p.state === 'open').map(openRow); },
        history: (_ref, head) => prs.filter(p => p.head.ref === head).map(openRow),
        create({ title, head, base, draft, body }) {
          const number = prs.length + 1;
          const pr = { title, state: 'open', number, draft, body, html_url: `https://github.com/${repo}/pull/${number}`, head: { ref: head, repo: { full_name: repo } }, base: { ref: base }, user: { login: 'fixture' } };
          prs.push(pr);
          if (controls.loseCreateResponse) { controls.loseCreateResponse = false; throw new Error('simulated lost create response'); }
          return openRow(pr);
        },
        receipt: (number, marker) => { const list = receipts.get(number) ?? new Set(); list.add(marker); receipts.set(number, list); }
      },
      get: async url => ({ status: 200, text: JSON.stringify(url.includes('/pulls?') ? [] : url.endsWith('/commits/main') ? { sha: bareGit(['rev-parse', 'main']) } : [release]) })
    };
    const call = (command, flags = {}) => execute(command, { config, ...flags }, deps);
    async function note(n, feature, { targetSha, expected = 'queued' } = {}) {
      const notes = `Release ${n} introduces a sample improvement.`;
      release = { id: n, published_at: '2026-12-01T00:00:00Z', tag_name: `v${n}`, body: notes };
      const packet = (await call('scan')).evidence[0];
      if (feature) {
        const input = join(root, 'review.json');
        await writeFile(input, JSON.stringify({ targetSha, candidates: [{ title: `Implement sample ${n}`, evidenceId: packet.id, feature, decision: 'draft', citation: notes, targetEvidence: 'The fixture app only has the baseline behavior', reason: 'Sample improvement', acceptance: 'The contract command passes', reuse: 'original' }] }));
        assert.equal((await call('review', { input, queue: true })).queue.status, expected);
      }
      return packet.id;
    }
    const change = async (p, contents) => {
      assert.equal(p.status, 'prepared');
      await writeFile(join(p.workspace, 'app.cjs'), contents);
      git(p.workspace, ['add', 'app.cjs']); git(p.workspace, ['commit', '-m', 'Build candidate']);
    };
    async function related(evidenceId, number, feature = 'first') {
      const input = join(root, 'related.json');
      await writeFile(input, JSON.stringify({ evidenceId, citation: `Release ${number} introduces a sample improvement.`, feature, reason: 'Finishes the existing sample feature.' }));
      return call('prepare', { input });
    }
    await fn({ call, config, settings, checkout, note, change, related, prs, receipts, controls, bareGit });
  } finally { await rm(root, { recursive: true, force: true }); }
}

test('a verified draft is recovered on duplicate delivery, updated in place, and advances only after merge', () => fixture(async f => {
  await f.note(1, 'first');
  await f.note(2, 'second');
  const first = await f.call('prepare');
  await f.change(first, "module.exports = 'pass first';\n");
  f.controls.loseCreateResponse = true;
  await assert.rejects(f.call('deliver', { plan: first.planId }), /simulated lost/);
  const opened = await f.call('deliver', { plan: first.planId });
  assert.equal(opened.status, 'already-published');
  assert.equal(opened.number, 1);
  assert.equal(f.prs.length, 1);
  const beforeQueue = git(f.checkout, ['worktree', 'list', '--porcelain']);
  await f.note(3, 'third');
  assert((await f.call('plan')).backlog.includes('third'));
  await f.call('decide', { feature: 'third', decision: 'later', reason: 'No build until priorities change.' });
  assert(!(await f.call('plan')).backlog.includes('third'));
  await f.call('decide', { feature: 'first', decision: 'dismiss', reason: 'Pause the active draft.' });
  assert.equal((await f.call('plan')).blockedByChoice, true);
  assert.equal(f.bareGit(['rev-parse', f.prs[0].head.ref]), opened.candidate);
  await f.call('decide', { feature: 'first', decision: 'build-next', reason: 'Continue the same draft.' });
  assert.equal((await f.call('prepare')).status, 'held');
  assert.equal(git(f.checkout, ['worktree', 'list', '--porcelain']), beforeQueue);
  await assert.rejects(f.related(first.evidence.id, 1), /already reached/);
  const secondNote = await f.note(4);
  await assert.rejects(f.related(secondNote, 4, 'unrelated-work'), /active feature id/);
  const update = await f.related(secondNote, 4);
  await f.change(update, 'syntactically broken !!');
  let result = await f.call('deliver', { plan: update.planId });
  assert.equal(result.status, 'checks-failed');
  assert.equal(result.checks.at(-1).group, 'project');
  result = await f.call('deliver', { plan: update.planId });
  assert.equal(result.cached, true);
  assert.equal(result.retryRemaining, 1);
  assert.equal((await f.related(secondNote, 4)).workspace, update.workspace);
  assert.equal(f.bareGit(['rev-parse', f.prs[0].head.ref]), opened.candidate);
  await f.change(update, "module.exports = 'pass updated';\n");
  result = await f.call('deliver', { plan: update.planId });
  assert.equal(result.status, 'updated');
  assert.equal(result.number, 1);
  assert.equal(f.prs.length, 1);
  assert.equal(f.prs[0].draft, true);
  assert.equal((await f.call('deliver', { plan: update.planId })).status, 'already-published');
  assert.equal(f.receipts.get(1).size, 1);
  // Human advances the destination; the runner has no merge action.
  await f.call('plan');
  git(f.checkout, ['fetch', 'origin', f.prs[0].head.ref]);
  git(f.checkout, ['merge', '--ff-only', 'FETCH_HEAD']); git(f.checkout, ['push', 'origin', 'main']);
  f.prs[0].state = 'closed'; f.prs[0].merged_at = '2026-12-02T00:00:00Z';
  const trees = git(f.checkout, ['worktree', 'list', '--porcelain']);
  const stale = await f.call('prepare');
  assert.equal(stale.status, 'recheck');
  assert.equal(stale.recheck[0].proposal.feature, 'second');
  assert.equal(git(f.checkout, ['worktree', 'list', '--porcelain']), trees);
  await f.note(2, 'second', { expected: 'held' });
  await f.note(2, 'second', { targetSha: stale.targetSha, expected: 'refreshed' });
  const next = await f.call('prepare');
  assert.equal(next.proposal.feature, 'second');
  await f.change(next, "module.exports = 'pass second';\n");
  assert.equal((await f.call('deliver', { plan: next.planId })).number, 2);
  assert.equal(f.prs.filter(p => p.state === 'open').length, 1);
  assert.equal((await f.call('plan')).job.proposal.feature, 'second');
}));

test('a fix sweep without watched releases proves red to green before opening one draft', () => fixture(async f => {
  const bug = 'Settings reset ignores reduced motion';
  const settings = { ...f.settings, sources: [], fixSweep: { enabled: true, checkout: f.checkout, probes: [
    { id: 'reset-motion', title: 'Reset preserves reduced motion', failureText: bug, argv: ['node', '-e', `if (require('./app.cjs') !== 'pass fixed') { console.error('${bug}'); process.exit(1); }`] },
    { id: 'not-a-match', title: 'Mismatched exit', failureText: 'An expected functional failure', argv: ['node', '-e', 'process.exit(2)'] },
    { id: 'passes', title: 'Working path', argv: ['node', '--check', 'app.cjs'] }
  ] } };
  await writeFile(f.config, JSON.stringify(settings));
  assert.equal((await f.call('scan')).status, 'ignored');
  const scanned = await f.call('sweep');
  assert.deepEqual(scanned.checks.map(c => c.status), ['reproduced', 'unavailable', 'passed']);
  assert.equal(scanned.evidence.length, 1);
  const item = scanned.evidence[0];
  assert.equal(item.localCheck.sha, f.bareGit(['rev-parse', 'main']));
  assert.match(item.notes, /failed twice/);
  assert.equal((await f.call('sweep')).evidence[0].id, item.id);
  assert.equal(f.prs.length, 0);

  const input = join(f.checkout, '..', 'fix-review.json');
  await writeFile(input, JSON.stringify({ candidates: [{ evidenceId: item.id, feature: 'reset-motion', decision: 'draft', title: 'Preserve reduced motion on reset', citation: bug, targetEvidence: 'app.cjs reset', reason: 'The reset reproducibly clears the preference.', acceptance: 'Reset preserves reduced motion', reuse: 'original' }] }));
  assert.equal((await f.call('review', { input, queue: true })).queue.status, 'queued');
  const p = await f.call('prepare');
  await f.change(p, "module.exports = 'pass unrelated';\n");
  const unaffected = await f.call('deliver', { plan: p.planId });
  assert.equal(unaffected.status, 'checks-failed');
  assert.deepEqual(unaffected.checks.map(c => c.group), ['reproduction', 'regression']);
  assert.equal(f.prs.length, 0);
  await f.change(p, "module.exports = 'pass fixed';\n");
  const delivered = await f.call('deliver', { plan: p.planId });
  assert.equal(delivered.status, 'opened');
  assert.deepEqual(delivered.checks.map(c => c.group), ['reproduction', 'regression', 'project', 'acceptance']);
  assert.equal((await f.call('deliver', { plan: p.planId })).status, 'already-published');
  assert.equal(f.prs.length, 1);
  assert.equal(f.prs[0].draft, true);
}));

test('exhausted checks archive and park before non-force cleanup, then can be resumed explicitly', () => fixture(async f => {
  await f.note(1, 'first');
  const initial = await f.call('prepare');
  const branchRefs = f.bareGit(['show-ref']);
  assert.equal((await f.call('prepare')).planId, initial.planId);
  await f.change(initial, "module.exports = 'fail first';\n");
  const fail = await f.call('deliver', { plan: initial.planId });
  assert.equal(fail.checks.at(-1).group, 'acceptance');
  assert.equal(fail.retryRemaining, 1);
  await f.change(initial, "module.exports = 'fail repaired';\n");
  const untracked = join(initial.workspace, 'unexpected.txt');
  let attempted = false;
  f.controls.beforeRemove = args => {
    assert(!args.includes('--force'));
    const archive = join(initial.workspace, '..', '..', 'failures', initial.planId);
    assert.equal(JSON.parse(readFileSync(join(archive, 'report.json'), 'utf8')).attempts.length, 2);
    assert.match(readFileSync(join(archive, 'candidate.patch'), 'utf8'), /fail repaired/);
    writeFileSync(untracked, 'Do not delete this');
    attempted = true;
  };
  const parked = await f.call('deliver', { plan: initial.planId });
  assert.equal(parked.status, 'parked');
  assert.equal(parked.cleanup, 'retained');
  assert(attempted);
  assert.equal(await readFile(untracked, 'utf8'), 'Do not delete this');
  const receipt = await readFile(parked.report, 'utf8');
  assert.equal((await f.call('prepare')).status, 'parked');
  await f.note(1, 'first', { expected: 'parked' });
  assert.equal((await f.call('resume', { plan: initial.planId })).cleanup, 'retained');
  delete f.controls.beforeRemove;
  await rm(untracked);
  const cleanup = await f.call('deliver', { plan: initial.planId });
  assert.equal(cleanup.cleanup, 'removed');
  await assert.rejects(access(initial.workspace), { code: 'ENOENT' });
  assert.equal(await readFile(parked.report, 'utf8'), receipt);
  assert.equal(f.bareGit(['show-ref']), branchRefs);
  assert.deepEqual(f.prs, []);
  assert.equal((await f.call('resume', { plan: initial.planId })).status, 'resumed');
  assert.equal((await f.call('deliver', { plan: initial.planId })).status, 'parked');
  const fresh = await f.call('prepare');
  assert.notEqual(fresh.planId, initial.planId);
  assert.equal(fresh.proposal.feature, 'first');
}));

test('an older managed draft blocks the new namespace from making a competing PR', () => fixture(async f => {
  await f.note(1, 'first');
  const id = 'c'.repeat(64), ref = `previous-lane/${id}`;
  git(f.checkout, ['push', 'origin', `HEAD:refs/heads/${ref}`]);
  f.prs.push({ number: 17, state: 'open', draft: true, body: `<!-- previous-lane:job=${id} -->`, head: { ref, repo: { full_name: repo } }, base: { ref: 'main' }, user: { login: 'fixture' } });
  assert.equal((await f.call('plan')).status, 'held');
  assert.equal((await f.call('prepare')).status, 'held');
  assert.equal(f.prs.length, 1);
}));

test('delivery stays disabled without opt-in and fails closed on target drift after checks', () => fixture(async f => {
  await f.note(1, 'first');
  await writeFile(f.config, JSON.stringify({ ...f.settings, execution: { ...f.settings.execution, allowDraftWrites: false } }));
  await assert.rejects(f.call('prepare'), /owner must explicitly/);
  await writeFile(f.config, JSON.stringify(f.settings));
  const p = await f.call('prepare');
  await f.change(p, "module.exports = 'pass candidate';\n");
  await writeFile(join(p.workspace, 'accept.cjs'), 'process.exit(0);\n');
  git(p.workspace, ['add', 'accept.cjs']); git(p.workspace, ['commit', '-m', 'Change the test']);
  assert.match((await f.call('deliver', { plan: p.planId })).reason, /outside the approved scope/);
  git(p.workspace, ['reset', '--hard', 'HEAD^']);
  let opens = 0;
  f.controls.onOpen = () => {
    if (++opens === 2) {
      git(f.checkout, ['commit', '--allow-empty', '-m', 'Advance target during checks']);
      git(f.checkout, ['push', 'origin', 'main']);
    }
  };
  assert.equal((await f.call('deliver', { plan: p.planId })).status, 'held');
  assert.deepEqual(f.prs, []);
  assert.equal(f.bareGit(['for-each-ref', '--format=%(refname)', 'refs/heads/patch-lookout']), '');
}));
