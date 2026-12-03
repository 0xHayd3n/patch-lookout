import { randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readdir, realpath, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { githubForge } from './forge.mjs';
import { clean } from './sources.mjs';
import { checkedClone, checkTree, matchingProbe, trustedCommand, verifyFix } from './checks.mjs';
import { deferralPath, load, parked, save } from './state.mjs';
import { inboxChoices, veto } from './inbox.mjs';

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

const planPath = (ctx, planId) => join(ctx.dir, 'plans', `${planId}.json`);
const treePath = (ctx, planId) => join(ctx.dir, 'worktrees', planId);
const parkedResult = (row, extra = {}) => ({ status: 'parked', reason: 'Both candidate attempts failed', report: row.report, patch: row.patch, cleanup: row.cleanup, ...extra });

async function lockDelivery(ctx, fn) {
  const file = join(ctx.dir, 'delivery.lock');
  let lock;
  try { lock = await open(file, 'wx'); }
  catch (error) { if (error.code === 'EEXIST') return { status: 'busy', reason: 'Another plan operation is underway' }; throw error; }
  try { return await fn(); }
  finally { await lock.close(); await rm(file); }
}

async function readPlan(ctx, planId) {
  if (!uuid.test(planId ?? '')) throw new Error('--plan must be a prepare plan id');
  const plan = await load(planPath(ctx, planId));
  if (!plan || plan.planId !== planId || plan.targetKey !== keyFor(ctx.target) || !id.test(plan.job?.id) || !id.test(plan.evidence?.id) || plan.branch !== branchFor(plan.job) || plan.workspace !== treePath(ctx, planId)) throw new Error('No matching owned plan in this destination state');
  return plan;
}

async function pendingPlan(ctx, job, evidence) {
  const plans = join(ctx.dir, 'plans');
  await mkdir(plans, { recursive: true });
  for (const f of await readdir(plans)) {
    if (!/^[a-f0-9-]{36}\.json$/.test(f)) continue;
    const plan = await load(join(plans, f));
    if (plan?.job?.id === job.id && plan.evidence?.id === evidence.id && !plan.complete && !plan.archive) return readPlan(ctx, f.slice(0, -5));
  }
  return null;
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
    if (job?.id === name.slice(0, -5) && job.targetKey === keyFor(ctx.target) && job.state === 'queued-local' && job.recheck?.decision !== 'skip') jobs.push(job);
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
  const choices = await inboxChoices(ctx.dir, ctx.target);
  const choice = job => choices.get(job.proposal.feature);
  const jobs = (await jobsIn(ctx)).sort((a, b) => Number(choice(b)?.decision === 'build-next') - Number(choice(a)?.decision === 'build-next'));
  const open = ctx.forge.open(ctx.target.ref);
  if (!Array.isArray(open) || open.length >= 100) return { status: 'held', reason: 'Cannot verify the complete open PR list' };
  const scoped = open.filter(pr => same(pr.head?.repo?.full_name, ctx.target.repository) && managed(pr));
  if (scoped.length > 1) return { status: 'held', reason: 'More than one Patch Lookout branch has an open PR; reconcile manually' };
  const login = ctx.forge.viewer();
  if (scoped.length === 1) {
    const pr = scoped[0];
    const job = jobs.find(j => branchFor(j) === pr.head.ref);
    if (!job || !owns(ctx, pr, job, login) || !pr.draft || !await verified(ctx, job, pr.head.sha)) return { status: 'held', reason: 'Existing Patch Lookout PR is not a draft owned at a verified head; human review needed', pr: pr.html_url };
    return { status: 'active', job, pr, blockedByChoice: veto(choice(job)), backlog: jobs.filter(row => row.id !== job.id && !veto(choice(row))).map(row => row.proposal.feature), reason: 'Only changes serving this draft’s goal may update it' };
  }
  const waiting = { recheck: [], parked: [] };
  let base;
  for (const job of jobs) {
    const history = ctx.forge.history(ctx.target.ref, branchFor(job));
    if (history.some(pr => !owns(ctx, pr, job, login))) return { status: 'held', reason: 'Reserved branch has an unrecognized PR' };
    if (history.some(pr => pr.merged_at)) continue;
    // API results can lag. Never move on while an unmerged PR exists.
    if (history.length) return { status: 'held', reason: 'A previous draft was not merged; keep the lane stopped for the owner', pr: history[0].html_url };
    if (veto(choice(job))) continue;
    const deferred = await parked(ctx.dir, job.id, job.proposal.evidenceId);
    if (deferred) { waiting.parked.push({ job, planId: deferred.planId, report: deferred.report, cleanup: deferred.cleanup }); continue; }
    base ??= remotePins(ctx, branchFor(job)).base;
    if ((job.recheck?.sha ?? job.target.sha) !== base) { waiting.recheck.push(job); continue; }
    if (job.recheck?.decision === 'hold') continue;
    return { status: 'next', job: { ...job, proposal: job.recheck?.proposal ?? job.proposal }, ...waiting };
  }
  if (waiting.recheck.length) return { status: 'recheck', targetSha: base, ...waiting, reason: 'Re-rank waiting jobs against the current target before preparing work' };
  return waiting.parked.length ? { status: 'parked', ...waiting } : { status: 'empty' };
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
  if (e.kind === 'npm-version') throw new Error('npm version metadata alone cannot authorize a draft; use corroborating change evidence');
  if (current) {
    const prior = await verified(ctx, job, current);
    if ((prior?.evidenceIds ?? [job.proposal.evidenceId]).includes(evidenceId)) throw new Error('This evidence already reached the current draft');
  }
  return { id: evidenceId, url: e.url, notes: e.notes, ...(e.localCheck ? { kind: e.kind, localCheck: e.localCheck } : {}) };
}

async function prepare(ctx, sources, flags) {
  const selected = await next(ctx);
  if (!['next', 'active'].includes(selected.status)) return selected;
  if (selected.blockedByChoice) return { status: 'held', reason: 'Inbox decision pauses edits to this draft' };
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
  const deferred = await parked(ctx.dir, job.id, evidence.id);
  if (deferred) return parkedResult(deferred);
  if (!pr && (job.recheck?.sha ?? job.target.sha) !== pins.base) return { status: 'recheck', targetSha: pins.base, recheck: [job], reason: 'Target advanced after the backlog review' };
  const pending = await pendingPlan(ctx, job, evidence);
  if (pending) {
    if (pending.attempts?.length === 2) return archiveFailure(ctx, pending);
    if (pending.pins.base !== pins.base || pending.pins.head !== pins.head) return { status: 'held', planId: pending.planId, reason: 'Existing worktree has stale pins; inspect it rather than create a duplicate' };
    if (!await present(pending.workspace)) return { status: 'held', planId: pending.planId, reason: 'The original worktree is missing; inspect plan state' };
    return prepared(pending, pr);
  }
  ctx.remote(['fetch', '--no-tags', 'origin', refFor(ctx.target.ref), ...(pins.head ? [refFor(branch)] : [])]);
  const planId = randomUUID();
  const workspace = treePath(ctx, planId);
  await mkdir(join(ctx.dir, 'worktrees'), { recursive: true });
  ctx.g(['worktree', 'add', '--detach', workspace, pins.head ?? pins.base]);
  const plan = { planId, workspace, targetKey: keyFor(ctx.target), branch, job, pins, evidence, prNumber: pr?.number ?? null };
  await save(planPath(ctx, planId), plan);
  return prepared(plan, pr);
}

function prepared(plan, pr) {
  return { status: 'prepared', planId: plan.planId, workspace: plan.workspace, targetSha: plan.pins.base, startingSha: plan.pins.head ?? plan.pins.base, proposal: plan.job.proposal, evidence: plan.evidence, pr: pr?.html_url ?? null, ...(plan.attempts?.length ? { retryRemaining: 1, failure: plan.attempts[0] } : {}) };
}

async function present(path) {
  try { return await lstat(path); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

async function ownedTree(ctx, plan) {
  const stat = await present(plan.workspace);
  if (!stat) return false;
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Not an owned worktree directory');
  const place = await realpath(plan.workspace);
  if (place !== join(await realpath(join(ctx.dir, 'worktrees')), plan.planId)) throw new Error('Worktree path escaped the plan directory');
  const root = await realpath(ctx.g(['rev-parse', '--show-toplevel'], place));
  const common = args => realpath(ctx.g(['rev-parse', '--path-format=absolute', '--git-common-dir'], args));
  if (place !== root || await common(ctx.cwd) !== await common(place) || !ctx.g(['worktree', 'list', '--porcelain']).split(/\r?\n/).some(line => line === `worktree ${place.replaceAll('\\', '/')}`)) throw new Error('Worktree registration or ownership could not be verified');
  return true;
}

async function cleanArchived(ctx, plan) {
  if (plan.archive.cleanup !== 'removed') {
    try {
      const report = await load(plan.archive.report);
      if (report?.planId !== plan.planId || report.attempts?.length !== 2 || !(await present(plan.archive.patch))?.isFile()) throw new Error('Failure archive is incomplete; keep the worktree');
      if (await ownedTree(ctx, plan)) {
        if (ctx.g(['rev-parse', 'HEAD'], plan.workspace) !== plan.attempts.at(-1).candidate || ctx.g(['status', '--porcelain=v1', '--untracked-files=all', '--ignored=matching'], plan.workspace)) throw new Error('Worktree contents changed; keep it for inspection');
        ctx.g(['worktree', 'remove', '--', plan.workspace]);
      }
      plan.archive.cleanup = 'removed';
      delete plan.archive.cleanupReason;
    } catch (error) {
      plan.archive.cleanup = 'retained';
      plan.archive.cleanupReason = error.message;
    }
    await save(planPath(ctx, plan.planId), plan);
    const file = deferralPath(ctx.dir, plan.job.id, plan.evidence.id);
    const deferred = await load(file);
    if (deferred?.planId === plan.planId && !deferred.resumedAt) await save(file, { ...deferred, ...plan.archive });
  }
  return parkedResult(plan.archive, { planId: plan.planId, ...(plan.archive.cleanupReason ? { cleanupReason: plan.archive.cleanupReason, workspace: plan.workspace } : {}) });
}

async function archiveFailure(ctx, plan) {
  const dir = join(ctx.dir, 'failures', plan.planId);
  const report = join(dir, 'report.json'), patch = join(dir, 'candidate.patch');
  const file = deferralPath(ctx.dir, plan.job.id, plan.evidence.id);
  if (!plan.archive) {
    const last = plan.attempts.at(-1);
    if (!await ownedTree(ctx, plan) || ctx.g(['rev-parse', 'HEAD'], plan.workspace) !== last.candidate) return { status: 'held', reason: 'Cannot archive the verified failed candidate; worktree retained', workspace: plan.workspace };
    const base = plan.pins.head ?? plan.pins.base;
    await mkdir(dir, { recursive: true });
    await mkdir(join(ctx.dir, 'deferrals'), { recursive: true });
    if (!await present(report)) {
      const tmp = `${patch}.${randomUUID()}.tmp`;
      try {
        ctx.g(['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--binary', '--full-index', `--output=${tmp}`, base, last.candidate, '--'], plan.workspace);
        await rename(tmp, patch);
      } finally { await rm(tmp, { force: true }); }
      await save(report, { planId: plan.planId, jobId: plan.job.id, evidence: plan.evidence, target: ctx.target, base, attempts: plan.attempts });
    }
    if (!await present(patch)) return { status: 'held', reason: 'Failure patch is missing; worktree retained', workspace: plan.workspace };
    plan.archive = { report, patch, cleanup: 'pending' };
    await save(file, { planId: plan.planId, ...plan.archive });
    await save(planPath(ctx, plan.planId), plan);
  }
  return cleanArchived(ctx, plan);
}

async function failed(ctx, plan, head, tree, checks) {
  const attempt = { candidate: head, tree, checks };
  plan.attempts = [...(plan.attempts ?? []), attempt];
  await save(planPath(ctx, plan.planId), plan);
  if (plan.attempts.length === 2) return archiveFailure(ctx, plan);
  return { status: 'checks-failed', planId: plan.planId, candidate: head, checks, retryRemaining: 1, workspace: plan.workspace };
}

async function resume(ctx, flags) {
  const plan = await readPlan(ctx, flags.plan);
  const file = deferralPath(ctx.dir, plan.job.id, plan.evidence.id);
  const deferred = await parked(ctx.dir, plan.job.id, plan.evidence.id);
  if (!deferred || deferred.planId !== plan.planId || !plan.archive) return { status: 'held', reason: 'This plan does not have an active parked candidate' };
  const result = await cleanArchived(ctx, plan);
  if (result.cleanup !== 'removed') return result;
  await save(file, { ...deferred, ...plan.archive, resumedAt: new Date().toISOString() });
  return { status: 'resumed', planId: plan.planId, reason: 'The archived work remains available; rerank if the target has changed' };
}

async function runGates(ctx, candidate, proof = []) {
  return checkTree(ctx, candidate, runCheck => {
    const result = [...proof];
    for (const [group, checks] of ctx.gates) for (const check of checks) {
      const r = runCheck(check);
      const output = r.code !== 0 || r.error ? `${r.stdout}\n${r.stderr}`.trim().slice(-2000) : '';
      result.push({ group, name: check.name, code: r.code, ...(r.error ? { error: r.error } : {}), ...(output ? { output } : {}) });
      if (r.code !== 0 || r.error) return { passed: false, result };
    }
    return { passed: true, result };
  });
}

function canShip(selected, plan, remote, candidate, proof) {
  if (selected.blockedByChoice || remote.base !== plan.pins.base || selected.job?.id !== plan.job.id) return false;
  if (remote.head !== plan.pins.head && !(remote.head === candidate && proof)) return false;
  if (plan.prNumber) return selected.status === 'active' && selected.pr.number === plan.prNumber && selected.pr.head.sha === remote.head;
  return (selected.status === 'next' && !selected.pr) || (selected.status === 'active' && selected.pr.head.sha === candidate && proof);
}
const plain = s => String(s).replace(/[<>@]/g, '').replace(/[\r\n]+/g, ' ');
function receipt(plan, head, check) {
  return `${checkMarker(head)}\n\nTested commit: \`${head}\`\n\n${plan.evidence.localCheck ? 'Reproduced at' : 'Source'}: ${plan.evidence.url}\n${plan.evidence.reason ? `\nSame goal: ${plain(plan.evidence.reason)}\n` : ''}\n${check.map(r => `- Passed ${plain(r.group)}: ${plain(r.name)}`).join('\n')}`;
}

async function deliver(ctx, flags) {
  const plan = await readPlan(ctx, flags.plan);
  if (plan.attempts?.length === 2) return archiveFailure(ctx, plan);
  const targetRef = refFor(plan.branch);
  const replay = () => next(ctx);
  {
    if (!await ownedTree(ctx, plan)) throw new Error('Owned candidate worktree is missing');
    const head = ctx.g(['rev-parse', 'HEAD'], plan.workspace);
    if (!sha.test(head) || ctx.g(['status', '--porcelain=v1', '--untracked-files=normal'], plan.workspace)) throw new Error('Commit the worktree changes before delivery');
    const tree = ctx.g(['rev-parse', 'HEAD^{tree}'], plan.workspace);
    const priorAttempt = plan.attempts?.find(row => row.tree === tree);
    if (priorAttempt) return { status: 'checks-failed', planId: plan.planId, candidate: head, checks: priorAttempt.checks, retryRemaining: 1, workspace: plan.workspace, cached: true };
    if (plan.complete && plan.complete !== head) return { status: 'held', reason: 'Completed plan is immutable; prepare a new plan with new evidence' };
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
        if (!reproduced.passed) return failed(ctx, plan, head, tree, localProof);
      }
      const checked = await runGates(ctx, head, localProof);
      if (!checked.passed) return failed(ctx, plan, head, tree, checked.result);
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
      await save(planPath(ctx, plan.planId), { ...plan, complete: head });
      return { status: 'opened', pr: pr.html_url, number: pr.number, candidate: head, checks: journal.checks };
    }
    if (!String(selected.pr.body).includes(checkMarker(head))) ctx.forge.receipt(selected.pr.number, checkMarker(head), note);
    if (!plan.complete) await save(planPath(ctx, plan.planId), { ...plan, complete: head });
    return { status: needsPush ? 'updated' : 'already-published', pr: selected.pr.html_url, number: selected.pr.number, candidate: head, checks: journal.checks };
  }
}

export async function run(command, target, execution, dir, sources, flags, deps = {}, sweep) {
  const ctx = bind(target, execution, dir, deps, sweep);
  await mkdir(dir, { recursive: true });
  if (command === 'plan') {
    const p = await next(ctx);
    return { ...p, ...(p.pr?.number ? { pr: { number: p.pr.number, url: p.pr.html_url, head: p.pr.head.sha } } : {}) };
  }
  if (command === 'prepare') return lockDelivery(ctx, () => prepare(ctx, sources, flags));
  if (command === 'deliver') return lockDelivery(ctx, () => deliver(ctx, flags));
  if (command === 'resume') return lockDelivery(ctx, () => resume(ctx, flags));
  throw new Error('Unknown runner command');
}
