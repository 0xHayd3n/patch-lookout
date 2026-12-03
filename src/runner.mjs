import { randomUUID } from 'node:crypto';
import { mkdir, open, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { githubForge } from './forge.mjs';
import { clean } from './sources.mjs';
import { checkedClone, checkTree, matchingProbe, trustedCommand, verifyFix } from './checks.mjs';

const id = /^[a-f0-9]{64}$/;
const sha = /^[a-f0-9]{40}$/;
const uuid = /^[a-f0-9-]{36}$/;
const prefix = 'patch-lookout/';
const branchFor = job => prefix + job.id;
const jobMarker = job => `<!-- patch-lookout:job=${job.id} -->`;
const checkMarker = head => `<!-- patch-lookout:checked=${head} -->`;
// Older managed branches must hold the lane, even if they have a different namespace.
function managed(pr) {
  const ref = String(pr.head?.ref);
  if (ref.startsWith(prefix)) return true;
  const match = ref.match(/^[a-z][a-z0-9-]*\/([a-f0-9]{64})$/);
  return !!match && [...String(pr.body).matchAll(/<!-- [a-z][a-z0-9-]*:job=([a-f0-9]{64}) -->/g)].some(marker => marker[1] === match[1]);
}
const refFor = name => `refs/heads/${name}`;
const keyFor = target => `${target.repository.toLowerCase()}:${target.ref}`;
const same = (a, b) => typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();

async function load(file) {
  try { return JSON.parse(await readFile(file, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}
async function save(file, value) {
  const tmp = `${file}.${randomUUID()}.tmp`;
  try { await writeFile(tmp, JSON.stringify(value, null, 2) + '\n', { flag: 'wx' }); await rename(tmp, file); }
  finally { await rm(tmp, { force: true }); }
}

function gateList(list, name) {
  if (!Array.isArray(list) || list.length < 1 || list.length > 16) throw new Error(`execution.${name} requires 1–16 trusted commands`);
  return list.map(row => {
    if (typeof row?.name !== 'string' || !row.name.trim() || row.name.length > 120) throw new Error(`Each ${name} entry needs a name and argv array`);
    return { name: row.name, ...trustedCommand(row.argv, row.timeoutMs ?? 300_000, name) };
  });
}

function bind(target, execution, dir, deps, sweep) {
  if (execution?.allowDraftWrites !== true) throw new Error('Draft runner is off: owner must explicitly set execution.allowDraftWrites=true');
  const clone = checkedClone(target, execution.checkout, 'execution.checkout', deps.git, true);
  if (target.ref.startsWith(prefix)) throw new Error('The destination cannot be a Patch Lookout branch');
  const forge = deps.forge ?? githubForge(target.repository);
  const paths = execution.paths;
  if (!Array.isArray(paths) || !paths.length || paths.some(p => typeof p !== 'string' || !/^[\w][\w./-]*\/?$/.test(p) || p.split('/').some(s => s === '..' || s === '.'))) throw new Error('execution.paths must list writable files or directory prefixes ending in /');
  return {
    target, dir, ...clone, forge, paths, sweep,
    gates: [ ['project', gateList(execution.projectChecks, 'projectChecks')], ['acceptance', gateList(execution.acceptanceChecks, 'acceptanceChecks')] ]
  };
}

async function jobsIn(ctx) {
  const dir = join(ctx.dir, 'jobs');
  await mkdir(dir, { recursive: true });
  const jobs = [];
  for (const name of await readdir(dir)) {
    if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
    const job = await load(join(dir, name));
    if (job?.id === name.slice(0, -5) && job.targetKey === keyFor(ctx.target) && job.state === 'queued-local') jobs.push(job);
  }
  return jobs.sort((a, b) => (a.queuedAt ?? '').localeCompare(b.queuedAt ?? '') || a.id.localeCompare(b.id));
}

function owns(ctx, pr, job, login) {
  return pr?.head?.ref === branchFor(job) && pr?.base?.ref === ctx.target.ref &&
    same(pr.head?.repo?.full_name, ctx.target.repository) && same(pr.user?.login, login) &&
    String(pr.body).includes(jobMarker(job));
}

const proofPath = (ctx, head) => join(ctx.dir, 'proofs', `${head}.json`);
async function verified(ctx, job, head) {
  if (!sha.test(head)) return null;
  const row = await load(proofPath(ctx, head));
  return row?.jobId === job.id && row.targetKey === keyFor(ctx.target) ? row : null;
}

async function next(ctx) {
  const jobs = await jobsIn(ctx);
  const open = ctx.forge.open(ctx.target.ref);
  if (!Array.isArray(open) || open.length >= 100) return { status: 'held', reason: 'Cannot verify the complete open PR list' };
  const scoped = open.filter(pr => same(pr.head?.repo?.full_name, ctx.target.repository) && managed(pr));
  if (scoped.length > 1) return { status: 'held', reason: 'More than one Patch Lookout branch has an open PR; reconcile manually' };
  const login = ctx.forge.viewer();
  if (scoped.length === 1) {
    const pr = scoped[0];
    const job = jobs.find(j => branchFor(j) === pr.head.ref);
    if (!job || !owns(ctx, pr, job, login) || !pr.draft || !await verified(ctx, job, pr.head.sha)) return { status: 'held', reason: 'Existing Patch Lookout PR is not a draft owned at a verified head; human review needed', pr: pr.html_url };
    return { status: 'active', job, pr, reason: 'Only changes serving this draft’s goal may update it' };
  }
  for (const job of jobs) {
    const history = ctx.forge.history(ctx.target.ref, branchFor(job));
    if (history.some(pr => !owns(ctx, pr, job, login))) return { status: 'held', reason: 'Reserved branch has an unrecognized PR' };
    if (history.some(pr => pr.merged_at)) continue;
    // API results can lag. Never move on while an unmerged PR exists.
    if (history.length) return { status: 'held', reason: 'A previous draft was not merged; keep the lane stopped for the owner', pr: history[0].html_url };
    return { status: 'next', job };
  }
  return { status: 'empty' };
}

function remotePins(ctx, branch) {
  ctx.verifyRemote();
  const names = [refFor(ctx.target.ref), refFor(branch)];
  const out = ctx.remote(['ls-remote', '--refs', 'origin', ...names]);
  const refs = new Map(out.split(/\r?\n/).filter(Boolean).map(row => row.split('\t').reverse()));
  const tip = refs.get(names[0]);
  if (!sha.test(tip)) throw new Error('Could not pin destination branch');
  return { base: tip, head: refs.get(names[1]) ?? null };
}

async function evidenceAt(ctx, sources, evidenceId, job, current) {
  if (typeof evidenceId !== 'string' || !id.test(evidenceId)) throw new Error('Use an evidence id from scan, sweep, or event');
  const e = await load(join(ctx.dir, 'evidence', `${evidenceId}.json`));
  if (!e?.notes || !(e.kind === 'local-check' ? matchingProbe(ctx.target, ctx.sweep, e) : sources.has(e.sourceKey))) throw new Error('No verified evidence for an opted-in source or probe');
  if (current) {
    const prior = await verified(ctx, job, current);
    if ((prior?.evidenceIds ?? [job.proposal.evidenceId]).includes(evidenceId)) throw new Error('This evidence already reached the current draft');
  }
  return { id: evidenceId, url: e.url, notes: e.notes, ...(e.localCheck ? { kind: e.kind, localCheck: e.localCheck } : {}) };
}

async function prepare(ctx, sources, flags) {
  const selected = await next(ctx);
  if (!['next', 'active'].includes(selected.status)) return selected;
  const { job, pr } = selected;
  const branch = branchFor(job);
  if (pr && !flags.input) return { status: 'held', pr: pr.html_url, reason: 'Provide a related-evidence review via --input to update this draft' };
  if (!pr && flags.input) throw new Error('New drafts must start from the queued evidence');
  const pins = remotePins(ctx, branch);
  if (pr ? pins.head !== pr.head.sha : pins.head !== null) return { status: 'held', reason: 'Unexpected remote branch head; if a push was interrupted, retry deliver with its original plan id' };
  const update = pr && await load(flags.input);
  if (pr && (update?.feature !== job.proposal.feature || typeof update?.reason !== 'string' || clean(update.reason).length < 12 || update.reason.length > 1500)) throw new Error('An update needs the active feature id and a reason explaining why it serves the same goal');
  const { notes, ...evidence } = await evidenceAt(ctx, sources, update?.evidenceId ?? job.proposal.evidenceId, job, pins.head);
  if (pr) {
    if (typeof update.citation !== 'string' || clean(update.citation).length < 8 || !clean(notes).includes(clean(update.citation))) throw new Error('Update citation must match captured evidence');
    evidence.reason = clean(update.reason);
  }
  ctx.remote(['fetch', '--no-tags', 'origin', refFor(ctx.target.ref), ...(pins.head ? [refFor(branch)] : [])]);
  const planId = randomUUID();
  const workspace = join(ctx.dir, 'worktrees', planId);
  await mkdir(join(ctx.dir, 'worktrees'), { recursive: true });
  await mkdir(join(ctx.dir, 'plans'), { recursive: true });
  ctx.g(['worktree', 'add', '--detach', workspace, pins.head ?? pins.base]);
  const plan = { planId, workspace, targetKey: keyFor(ctx.target), branch, job, pins, evidence, prNumber: pr?.number ?? null };
  await save(join(ctx.dir, 'plans', `${planId}.json`), plan);
  return { status: 'prepared', planId, workspace, targetSha: pins.base, startingSha: pins.head ?? pins.base, proposal: job.proposal, evidence, pr: pr?.html_url ?? null };
}

async function runGates(ctx, candidate, proof = []) {
  return checkTree(ctx, candidate, runCheck => {
    const result = [...proof];
    for (const [group, checks] of ctx.gates) for (const check of checks) {
      const r = runCheck(check);
      result.push({ group, name: check.name, code: r.code, ...(r.error ? { error: r.error } : {}) });
      if (r.code !== 0 || r.error) return { passed: false, result };
    }
    return { passed: true, result };
  });
}

function canShip(selected, plan, remote, candidate, proof) {
  if (remote.base !== plan.pins.base || selected.job?.id !== plan.job.id) return false;
  if (remote.head !== plan.pins.head && !(remote.head === candidate && proof)) return false;
  if (plan.prNumber) return selected.status === 'active' && selected.pr.number === plan.prNumber && selected.pr.head.sha === remote.head;
  return (selected.status === 'next' && !selected.pr) || (selected.status === 'active' && selected.pr.head.sha === candidate && proof);
}
const plain = s => String(s).replace(/[<>@]/g, '').replace(/[\r\n]+/g, ' ');
function receipt(plan, head, check) {
  return `${checkMarker(head)}\n\nTested commit: \`${head}\`\n\n${plan.evidence.localCheck ? 'Reproduced at' : 'Source'}: ${plan.evidence.url}\n${plan.evidence.reason ? `\nSame goal: ${plain(plan.evidence.reason)}\n` : ''}\n${check.map(r => `- Passed ${plain(r.group)}: ${plain(r.name)}`).join('\n')}`;
}

async function deliver(ctx, flags) {
  if (!uuid.test(flags.plan ?? '')) throw new Error('--plan must be a prepare plan id');
  const plan = await load(join(ctx.dir, 'plans', `${flags.plan}.json`));
  if (!plan || plan.targetKey !== keyFor(ctx.target) || !id.test(plan.job.id) || plan.branch !== branchFor(plan.job)) throw new Error('No matching plan in this destination state');
  const targetRef = refFor(plan.branch);
  const replay = () => next(ctx);
  let lock;
  const lockFile = join(ctx.dir, 'delivery.lock');
  try { lock = await open(lockFile, 'wx'); }
  catch (error) { if (error.code === 'EEXIST') return { status: 'busy', reason: 'Another delivery is underway' }; throw error; }
  try {
    const head = ctx.g(['rev-parse', 'HEAD'], plan.workspace);
    if (!sha.test(head) || ctx.g(['status', '--porcelain=v1', '--untracked-files=normal'], plan.workspace)) throw new Error('Commit the worktree changes before delivery');
    if (head === (plan.pins.head ?? plan.pins.base) || !ctx.g(['diff', '--name-only', plan.pins.head ?? plan.pins.base, head], plan.workspace)) return { status: 'held', reason: 'Candidate contains no change' };
    const changed = ctx.g(['diff', '--name-only', '--no-renames', '-z', plan.pins.base, head], plan.workspace).split('\0').filter(Boolean);
    const forbidden = changed.filter(p => /(^|\/)(?:\.git[^/]*|AGENTS\.md|SKILL\.md)(?:\/|$)/i.test(p) || !ctx.paths.some(allowed => allowed.endsWith('/') ? p.startsWith(allowed) : p === allowed));
    if (forbidden.length) return { status: 'held', reason: 'Candidate changes paths outside the approved scope', paths: forbidden };
    ctx.g(['merge-base', '--is-ancestor', plan.pins.base, head], plan.workspace);
    if (plan.pins.head) ctx.g(['merge-base', '--is-ancestor', plan.pins.head, head], plan.workspace);
    const proof = await verified(ctx, plan.job, head);
    const recover = proof?.planId === plan.planId ? proof : null;
    let selected = await replay();
    let pins = remotePins(ctx, plan.branch);
    if (!canShip(selected, plan, pins, head, recover)) return { status: 'held', reason: 'Destination, PR, or branch changed since prepare; do not overwrite it' };
    const previous = plan.pins.head && await verified(ctx, plan.job, plan.pins.head);
    const localEvidence = new Map(Object.entries(previous?.localBaselines ?? {}));
    if (plan.evidence.localCheck) localEvidence.set(plan.evidence.id, plan.pins.head ?? plan.pins.base);
    const checkedProbes = [];
    for (const [evidenceId, before] of localEvidence) {
      if (!id.test(evidenceId) || !sha.test(before)) return { status: 'held', reason: 'Invalid local verification receipt' };
      const e = await load(join(ctx.dir, 'evidence', `${evidenceId}.json`));
      if (!matchingProbe(ctx.target, ctx.sweep, e)) return { status: 'held', reason: 'The approved local probe was changed or disabled' };
      checkedProbes.push({ e, before });
    }
    let journal = recover && pins.head === head ? recover : null;
    if (!journal) {
      const localProof = [];
      for (const { e, before } of checkedProbes) {
        // Fixes must reproduce on the actual starting tree. Later updates must preserve them.
        const reproduced = await verifyFix(ctx, e, before, head);
        localProof.push(...reproduced.result);
        if (!reproduced.passed) return { status: 'checks-failed', candidate: head, checks: localProof };
      }
      const checked = await runGates(ctx, head, localProof);
      if (!checked.passed) return { status: 'checks-failed', candidate: head, checks: checked.result };
      journal = { planId: plan.planId, jobId: plan.job.id, targetKey: plan.targetKey, base: plan.pins.base, checks: checked.result, evidenceIds: [...new Set([...(previous?.evidenceIds ?? []), plan.evidence.id])], localBaselines: Object.fromEntries(localEvidence) };
      await mkdir(join(ctx.dir, 'proofs'), { recursive: true });
      await save(proofPath(ctx, head), journal);
      selected = await replay();
      pins = remotePins(ctx, plan.branch);
      if (!canShip(selected, plan, pins, head, journal)) return { status: 'held', reason: 'Remote drifted while tests ran; no push' };
    }
    const needsPush = pins.head !== head;
    if (needsPush) {
      // The explicit lease is a compare-and-swap, not permission to rewrite a branch.
      // The ancestor checks above require every update to be fast-forward.
      ctx.remote(['push', `--force-with-lease=${targetRef}:${pins.head ?? ''}`, 'origin', `${head}:${targetRef}`]);
    }
    const note = receipt(plan, head, journal.checks);
    if (!selected.pr) {
      const pr = ctx.forge.create({ title: plain(plan.job.proposal.title), head: plan.branch, base: ctx.target.ref, draft: true, body: `${jobMarker(plan.job)}\n\n${plain(plan.job.proposal.reason)}\n\nAcceptance: ${plain(plan.job.proposal.acceptance)}\n\n${note}` });
      if (!pr.draft || !owns(ctx, pr, plan.job, ctx.forge.viewer())) throw new Error('GitHub did not confirm the expected draft ownership');
      return { status: 'opened', pr: pr.html_url, number: pr.number, candidate: head, checks: journal.checks };
    }
    if (!String(selected.pr.body).includes(checkMarker(head))) ctx.forge.receipt(selected.pr.number, checkMarker(head), note);
    return { status: needsPush ? 'updated' : 'already-published', pr: selected.pr.html_url, number: selected.pr.number, candidate: head, checks: journal.checks };
  } finally { await lock.close(); await rm(lockFile); }
}

export async function run(command, target, execution, dir, sources, flags, deps = {}, sweep) {
  const ctx = bind(target, execution, dir, deps, sweep);
  await mkdir(dir, { recursive: true });
  if (command === 'plan') {
    const p = await next(ctx);
    return { ...p, ...(p.pr?.number ? { pr: { number: p.pr.number, url: p.pr.html_url, head: p.pr.head.sha } } : {}) };
  }
  if (command === 'prepare') return prepare(ctx, sources, flags);
  if (command === 'deliver') return deliver(ctx, flags);
  throw new Error('Unknown runner command');
}
