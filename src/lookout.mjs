import { createHash, randomUUID } from 'node:crypto';
import { access, link, mkdir, open, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { clean, githubChanges, moddbChanges, publicGet, targetSnapshot } from './sources.mjs';
import { run } from './runner.mjs';
import { configureSweep, matchingProbe, sweepChecks } from './checks.mjs';
import { parked, save } from './state.mjs';
import { aliasesFor, decide, inbox, recordInbox } from './inbox.mjs';
import { candidatePaths, overlap } from './overlap.mjs';
import { health, observe, sourceIdentity } from './health.mjs';

const repoName = /^[\w.-]{1,100}\/[\w.-]{1,100}$/;
const refName = /^[a-zA-Z0-9._/-]{1,180}$/;
const slug = /^[a-z0-9][a-z0-9-]{0,79}$/;
const idPattern = /^[a-f0-9]{64}$/;
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
async function json(path) { return JSON.parse(await readFile(path, 'utf8')); }
function validRepo(repo) { return typeof repo === 'string' && repoName.test(repo) && !repo.split('/').some(part => /^\.{1,2}$/.test(part)); }
function validRef(ref) { return typeof ref === 'string' && refName.test(ref) && !ref.split('/').some(part => !part || /^\.{1,2}$/.test(part)); }
function readSource(s) {
  if (!s || typeof s.id !== 'string' || !slug.test(s.id)) throw new Error('Each source needs a stable lowercase id');
  if (s.kind === 'github-releases' && validRepo(s.repository)) {
    const limit = s.limit ?? 5;
    if (!Number.isInteger(limit) || limit < 1 || limit > 5 || (s.branch != null && !validRef(s.branch))) throw new Error(`Invalid release limit or branch for ${s.id}`);
    return { kind: s.kind, id: s.id, repository: s.repository, limit, branch: s.branch };
  }
  if (s.kind === 'moddb-listing' && /^https:\/\/www\.moddb\.com\/mods\/[a-z0-9_-]+\/downloads\/[a-z0-9_-]+\/?$/i.test(s.url ?? '')) {
    return { kind: s.kind, id: s.id, url: s.url.replace(/\/$/, '') };
  }
  throw new Error(`Unsupported opt-in source: ${s.id}`);
}
function settings(raw) {
  const t = raw?.target;
  if (!validRepo(t?.repository) || !validRef(t?.ref)) throw new Error('target must specify a GitHub repository and branch ref');
  const sweep = configureSweep(raw.fixSweep);
  const items = raw.sources ?? [];
  if (!Array.isArray(items) || items.length > 20 || (!items.length && !sweep)) throw new Error('Configure opted-in sources or enable a fix sweep');
  const sources = items.map(readSource);
  if (new Set(sources.map(s => s.id)).size !== sources.length) throw new Error('Source ids must be unique');
  const sync = raw.overlap?.upstream;
  if (sync != null && (!validRepo(sync?.repository) || !validRef(sync?.ref))) throw new Error('overlap.upstream must give one GitHub repository and ref');
  return { target: { repository: t.repository, ref: t.ref }, sources, sweep, sync: sync && { repository: sync.repository, ref: sync.ref } };
}
async function createOnce(file, data) {
  await mkdir(dirname(file), { recursive: true });
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, JSON.stringify(data, null, 2) + '\n', { flag: 'wx' });
    // Hard-link only a complete file, and never overwrite an immutable packet or queued job.
    await link(temp, file);
    return true;
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    return false;
  } finally { await rm(temp, { force: true }); }
}

const keyFor = target => `${target.repository.toLowerCase()}:${target.ref}`;
const reviewFile = (dir, target, id) => join(dir, 'reviewed', `${digest([keyFor(target), id])}.json`);
async function exists(path) {
  try { await access(path); return true; }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}
async function saveEvidence(dir, target, source, item) {
  const sourceKey = item.kind === 'local-check' ? `local-check:${item.item}:${keyFor(target)}` : sourceIdentity(source);
  const id = digest([sourceKey, item.kind, item.item, item.title, item.updatedAt, clean(item.notes), item.kind === 'branch-delta' ? item.url : null, ...(item.localCheck ? [item.localCheck] : [])]);
  const packet = { ...item, id, sourceId: source?.id ?? item.item, sourceKey };
  return {
    ...packet, isNew: await createOnce(join(dir, 'evidence', `${id}.json`), packet),
    needsReview: !await exists(reviewFile(dir, target, id))
  };
}
async function scan(cfg, dir, get, event) {
  const chosen = event ? cfg.sources.filter(s => s.kind === 'github-releases' && s.repository.toLowerCase() === event.repository) : cfg.sources;
  if (!chosen.length) return { status: 'ignored', reason: 'Repository is not opted in', evidence: [] };
  const target = await targetSnapshot(get, cfg.target);
  const sources = [];
  const evidence = [];
  for (const s of chosen) {
    let items;
    try { items = s.kind === 'github-releases' ? await githubChanges(get, s, event?.releaseId) : await moddbChanges(get, s); }
    catch (error) {
      const reason = String(error.message ?? 'Source could not be read').replace(/\s+/g, ' ').slice(0, 250);
      sources.push({ id: s.id, status: 'unavailable', reason, ...(!event ? { health: await observe(dir, cfg.target, s, { reason }) } : {}) });
      continue;
    }
    const rows = [];
    for (const item of items) rows.push(await saveEvidence(dir, target, s, item));
    evidence.push(...rows);
    const ids = rows.map(row => row.id);
    sources.push({ id: s.id, status: rows.length ? 'checked' : 'no-published-updates', evidence: ids, ...(!event ? { health: await observe(dir, cfg.target, s, { ids }) } : {}) });
  }
  return { status: 'scanned', target, sources, evidence };
}
function eventWake(payload) {
  if (['published', 'edited'].includes(payload?.action) && validRepo(payload.repository?.full_name) && Number.isSafeInteger(payload.release?.id) && payload.release.id > 0) {
    return { repository: payload.repository.full_name.toLowerCase(), releaseId: payload.release.id };
  }
  return null;
}

function required(value, field, limit = 2000) {
  if (typeof value !== 'string' || !value.trim() || value.length > limit) throw new Error(`Missing or too long: ${field}`);
  return value.trim();
}
async function reviewed(dir, cfg, { candidates }) {
  if (!Array.isArray(candidates) || candidates.length > 25) throw new Error('Expected ranked candidates (0–25)');
  const allowed = new Set(cfg.sources.map(sourceIdentity));
  const ranked = [];
  for (const c of candidates) {
    if (typeof c?.evidenceId !== 'string' || !idPattern.test(c.evidenceId) || typeof c.feature !== 'string' || !slug.test(c.feature) || !['draft', 'skip', 'hold'].includes(c.decision)) throw new Error('Each candidate needs an evidence id, stable feature id and draft/skip/hold decision');
    const source = await json(join(dir, 'evidence', `${c.evidenceId}.json`));
    if (!allowed.has(source.sourceKey) && !matchingProbe(cfg.target, cfg.sweep, source)) throw new Error('Candidate is not from an opted-in source or probe');
    const citation = required(c.citation, 'evidence citation');
    if (clean(citation).length < 8 || !clean(source.notes).includes(clean(citation))) throw new Error('Citation must be an excerpt of the collected evidence');
    const row = {
      rank: ranked.length + 1, evidenceId: c.evidenceId, sourceUrl: source.url, feature: c.feature, decision: c.decision,
      aliases: aliasesFor(c), paths: candidatePaths(c.paths),
      title: required(c.title, 'title', 140), citation, reason: required(c.reason, 'reason'), targetEvidence: required(c.targetEvidence, 'destination evidence')
    };
    if (source.localCheck) row.localCheck = source.localCheck;
    if (c.decision === 'draft') {
      row.acceptance = required(c.acceptance, 'focused acceptance check');
      if (!['original', 'licensed'].includes(c.reuse)) throw new Error('A draft needs an original implementation or verified reuse rights');
      row.reuse = c.reuse;
      if (c.reuse === 'licensed') row.licenseEvidence = required(c.licenseEvidence, 'license evidence');
    }
    ranked.push(row);
  }
  return ranked;
}

async function queueOne(dir, target, candidates, reviewedSha) {
  const jobs = join(dir, 'jobs');
  const lockPath = join(dir, 'queue.lock');
  await mkdir(jobs, { recursive: true });
  let lock;
  try { lock = await open(lockPath, 'wx'); }
  catch (error) { if (error.code === 'EEXIST') return { status: 'busy', message: 'Queue is locked; retry without changing the review.' }; throw error; }
  try {
    const targetKey = keyFor(target), rows = [];
    const reviewedAt = new Date().toISOString();
    const proposal = candidates.find(row => row.decision === 'draft');
    if (reviewedSha != null && reviewedSha !== target.sha) return { status: 'held', reason: 'Target changed since the supplied review', targetSha: target.sha };
    for (const f of await readdir(jobs)) {
      if (!/^[a-f0-9]{64}\.json$/.test(f)) continue;
      const file = join(jobs, f), job = await json(file);
      if (job.targetKey !== targetKey) continue;
      const judgment = candidates.find(row => row.feature === job.proposal.feature && row.evidenceId === job.proposal.evidenceId);
      if (judgment && (job.recheck?.sha ?? job.target.sha) !== target.sha && reviewedSha !== target.sha) return { status: 'held', reason: 'Re-rank the backlog and include targetSha for the current target', targetSha: target.sha };
      rows.push({ file, job, judgment });
    }
    for (const { file, job, judgment } of rows) {
      if (judgment && judgment.decision !== 'draft') {
        job.recheck = { sha: target.sha, decision: judgment.decision, reason: judgment.reason, at: reviewedAt };
        await save(file, job);
      }
    }
    if (!proposal) return { status: 'no-eligible-candidate' };
    for (const { file, job } of rows) {
      if (job.proposal.evidenceId === proposal.evidenceId) {
        if (await parked(dir, job.id, proposal.evidenceId)) return { status: 'parked', file };
        if (job.proposal.feature === proposal.feature && (job.target.sha !== target.sha || job.recheck?.decision === 'hold' || job.recheck?.decision === 'skip')) {
          job.recheck = { sha: target.sha, decision: 'draft', proposal, at: reviewedAt };
          job.target = target;
          await save(file, job);
          return { status: 'refreshed', file };
        }
        return { status: 'already-queued', file };
      }
      if (job.proposal.feature === proposal.feature && job.recheck?.decision !== 'skip' && !await parked(dir, job.id, job.proposal.evidenceId)) return { status: 'already-queued', file };
    }
    const id = digest([targetKey, proposal.evidenceId]);
    const file = join(jobs, `${id}.json`);
    const created = await createOnce(file, { id, state: 'queued-local', queuedAt: reviewedAt, targetKey, target, proposal });
    return { status: created ? 'queued' : 'already-queued', file };
  } finally { await lock.close(); await rm(lockPath); }
}

export async function execute(command, flags, dependencies = {}) {
  const { get = publicGet } = dependencies;
  const runner = ['plan', 'prepare', 'deliver', 'resume'].includes(command);
  if (!runner && !['scan', 'sweep', 'event', 'review', 'inbox', 'decide', 'health'].includes(command)) throw new Error('Unknown command (see --help)');
  if (!flags.config) throw new Error('--config is required');
  if (flags.queue && command !== 'review') throw new Error('--queue is only for review');
  if (['review', 'event'].includes(command) && !flags.input) throw new Error('--input is required');
  const raw = await json(flags.config);
  const cfg = settings(raw);
  const dir = resolve(flags['state-dir'] ?? join(dirname(resolve(flags.config)), '.patch-lookout'));
  if (runner) return run(command, cfg.target, raw.execution, dir, new Set(cfg.sources.map(sourceIdentity)), flags, dependencies, cfg.sweep);
  if (command === 'health') return health(dir, cfg.target, cfg.sources);
  if (command === 'inbox') return inbox(dir, cfg.target, flags);
  if (command === 'decide') return decide(dir, cfg.target, flags);
  if (command === 'sweep') {
    const { findings, ...result } = await sweepChecks(dir, cfg.target, cfg.sweep, dependencies);
    const evidence = [];
    for (const row of findings) evidence.push(await saveEvidence(dir, cfg.target, null, row));
    return { ...result, evidence };
  }
  if (command === 'scan') return scan(cfg, dir, get);
  if (command === 'event') {
    const event = eventWake(await json(flags.input));
    return event ? scan(cfg, dir, get, event) : { status: 'ignored', reason: 'Not a published or edited release event', evidence: [] };
  }
  const review = await json(flags.input);
  const candidates = await reviewed(dir, cfg, review);
  const target = flags.queue || candidates.some(c => c.paths.length) ? await targetSnapshot(get, cfg.target).catch(() => null) : null;
  const warnings = await overlap(get, target, candidates, cfg.sync, review.targetSha);
  if (warnings?.candidates.length) {
    for (const [i, row] of candidates.entries()) row.overlap = warnings.candidates[i];
  }
  const cards = await recordInbox(dir, cfg.target, candidates);
  if (cards.status === 'busy') return { status: 'reviewed', candidates, queue: { status: 'busy', reason: cards.reason } };
  let queue = { status: 'not-requested' };
  if (flags.queue) {
    if (!cards.candidates.length) queue = { status: 'no-eligible-candidate' };
    else {
      queue = !target ? { status: 'held', reason: 'Target commit or open PR list was not available' } : target.prsMayBeTruncated ? { status: 'held', reason: 'Open PR list exceeds the first page' } : await queueOne(dir, target, cards.candidates, review.targetSha);
    }
  }
  if (queue.status !== 'busy' && queue.status !== 'held') {
    for (const id of new Set(candidates.map(c => c.evidenceId))) {
      await createOnce(reviewFile(dir, cfg.target, id), { evidenceId: id, candidates: candidates.filter(c => c.evidenceId === id) });
    }
  }
  return { status: 'reviewed', candidates, inbox: { offered: cards.offered, suppressed: cards.suppressed }, ...(warnings ? { overlap: warnings } : {}), queue };
}
