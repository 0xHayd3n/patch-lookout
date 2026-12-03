import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, open, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { git, githubForge, processResult } from './forge.mjs';
import { clean } from './sources.mjs';

const id = /^[a-f0-9]{64}$/;
const sha = /^[a-f0-9]{40}$/;
const uuid = /^[a-f0-9-]{36}$/;
const prefix = 'upstream-scout/';
const branchFor = job => prefix + job.id;
const jobMarker = job => `<!-- upstream-scout:job=${job.id} -->`;
const checkMarker = head => `<!-- upstream-scout:checked=${head} -->`;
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
    if (typeof row?.name !== 'string' || !row.name.trim() || row.name.length > 120 || !Array.isArray(row.argv) || !row.argv.length || row.argv.length > 32 || row.argv.some(s => typeof s !== 'string' || !s.length || s.includes('\0'))) throw new Error(`Each ${name} entry needs a name and argv array`);
    const timeoutMs = row.timeoutMs ?? 300_000;
    if (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 1_800_000) throw new Error('Check timeout must be between 100 ms and 30 minutes');
    return { name: row.name, argv: row.argv, timeoutMs };
  });
}

function remoteRepo(value) {
  return value.match(/^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+\/[\w.-]+?)(?:\.git)?$/i)?.[1];
}
function bind(target, execution, dir, deps) {
  if (!execution || typeof execution.checkout !== 'string' || !isAbsolute(execution.checkout)) throw new Error('execution.checkout must be an absolute path to a local target clone');
  if (execution.allowDraftWrites !== true) throw new Error('Draft runner is off: owner must explicitly set execution.allowDraftWrites=true');
  const cwd = resolve(execution.checkout);
  const repoGit = deps.git ?? git;
  const g = (args, at = cwd) => repoGit(at, args);
  const remote = args => g(['-c', 'credential.helper=', '-c', 'credential.helper=!gh auth git-credential', ...args]);
  function verifyRemote() {
    if (!same(remoteRepo(g(['remote', 'get-url', 'origin'])), target.repository) || !same(remoteRepo(g(['remote', 'get-url', '--push', 'origin'])), target.repository)) throw new Error('origin fetch and push URLs must both match the authorized GitHub target');
  }
  verifyRemote();
  g(['check-ref-format', refFor(target.ref)]);
  if (target.ref.startsWith(prefix)) throw new Error('The destination cannot be a Scout branch');
  const forge = deps.forge ?? githubForge(target.repository);
  const paths = execution.paths;
  if (!Array.isArray(paths) || !paths.length || paths.some(p => typeof p !== 'string' || !/^[\w][\w./-]*\/?$/.test(p) || p.split('/').some(s => s === '..' || s === '.'))) throw new Error('execution.paths must list writable files or directory prefixes ending in /');
  return {
    target, dir, cwd, g, remote, verifyRemote, forge, paths,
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
  const scoped = open.filter(pr => same(pr.head?.repo?.full_name, ctx.target.repository) && String(pr.head?.ref).startsWith(prefix));
  if (scoped.length > 1) return { status: 'held', reason: 'More than one Scout branch has an open PR; reconcile manually' };
  const login = ctx.forge.viewer();
  if (scoped.length === 1) {
    const pr = scoped[0];
    const job = jobs.find(j => branchFor(j) === pr.head.ref);
    if (!job || !owns(ctx, pr, job, login) || !pr.draft || !await verified(ctx, job, pr.head.sha)) return { status: 'held', reason: 'Existing Scout PR is not a draft owned at a verified head; human review needed', pr: pr.html_url };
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
  if (!id.test(evidenceId)) throw new Error('Use an evidence id from scan/event');
  const e = await load(join(ctx.dir, 'evidence', `${evidenceId}.json`));
  if (!e?.notes || !sources.has(e.sourceKey)) throw new Error('No verified notes for an opted-in source');
  if (current) {
    const prior = await verified(ctx, job, current);
    if ((prior?.evidenceIds ?? [job.proposal.evidenceId]).includes(evidenceId)) throw new Error('This evidence already reached the current draft');
  }
  return { id: evidenceId, url: e.url, notes: e.notes };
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
    if (typeof update.citation !== 'string' || clean(update.citation).length < 8 || !clean(notes).includes(clean(update.citation))) throw new Error('Update citation must match captured upstream notes');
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

function cleanEnvironment(home) {
  const pass = /^(PATH|PATHEXT|SYSTEMROOT|SYSTEMDRIVE|WINDIR|COMSPEC|LANG|LC_[A-Z_]+|NUMBER_OF_PROCESSORS|PROCESSOR_ARCHITECTURE|TERM)$/i;
  return { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => pass.test(name))), HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, TEMP: home, TMP: home, TMPDIR: home, GH_CONFIG_DIR: home, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', CI: '1' };
}
async function runGates(ctx, candidate) {
  const root = await mkdtemp(join(ctx.dir, 'checks-'));
  const workspace = join(root, 'tree');
  const home = join(root, 'home');
  let added = false;
  const result = [];
  try {
    await mkdir(home);
    ctx.g(['worktree', 'add', '--detach', workspace, candidate]);
    added = true;
    for (const [group, checks] of ctx.gates) for (const { name, argv, timeoutMs } of checks) {
      const r = processResult(argv[0] === 'node' ? process.execPath : argv[0], argv.slice(1), { cwd: workspace, timeout: timeoutMs, env: cleanEnvironment(home) });
      const clean = ctx.g(['status', '--porcelain=v1', '--untracked-files=no'], workspace) === '' && ctx.g(['rev-parse', 'HEAD'], workspace) === candidate;
      result.push({ group, name, code: r.code, ...(r.error ? { error: r.error } : {}), ...(clean ? {} : { error: 'Check modified the verification commit or tracked content' }) });
      if (r.code !== 0 || !clean) return { passed: false, result };
    }
    return { passed: true, result };
  } finally {
    if (added) ctx.g(['worktree', 'remove', '--force', workspace]);
    await rm(root, { recursive: true, force: true });
  }
}

function canShip(selected, plan, remote, candidate, proof) {
  if (remote.base !== plan.pins.base || selected.job?.id !== plan.job.id) return false;
  if (remote.head !== plan.pins.head && !(remote.head === candidate && proof)) return false;
  if (plan.prNumber) return selected.status === 'active' && selected.pr.number === plan.prNumber && selected.pr.head.sha === remote.head;
  return (selected.status === 'next' && !selected.pr) || (selected.status === 'active' && selected.pr.head.sha === candidate && proof);
}
const plain = s => String(s).replace(/[<>@]/g, '').replace(/[\r\n]+/g, ' ');
function receipt(plan, head, check) {
  return `${checkMarker(head)}\n\nTested commit: \`${head}\`\n\nSource: ${plan.evidence.url}\n${plan.evidence.reason ? `\nSame goal: ${plain(plan.evidence.reason)}\n` : ''}\n${check.map(r => `- Passed ${plain(r.group)}: ${plain(r.name)}`).join('\n')}`;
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
    let journal = recover && pins.head === head ? recover : null;
    if (!journal) {
      const checked = await runGates(ctx, head);
      if (!checked.passed) return { status: 'checks-failed', candidate: head, checks: checked.result };
      const previous = plan.pins.head && await verified(ctx, plan.job, plan.pins.head);
      journal = { planId: plan.planId, jobId: plan.job.id, targetKey: plan.targetKey, base: plan.pins.base, checks: checked.result, evidenceIds: [...new Set([...(previous?.evidenceIds ?? []), plan.evidence.id])] };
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

export async function run(command, target, execution, dir, sources, flags, deps = {}) {
  const ctx = bind(target, execution, dir, deps);
  await mkdir(dir, { recursive: true });
  if (command === 'plan') {
    const p = await next(ctx);
    return { ...p, ...(p.pr?.number ? { pr: { number: p.pr.number, url: p.pr.html_url, head: p.pr.head.sha } } : {}) };
  }
  if (command === 'prepare') return prepare(ctx, sources, flags);
  if (command === 'deliver') return deliver(ctx, flags);
  throw new Error('Unknown runner command');
}
