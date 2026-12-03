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
import { init, muted, readSource, sourceDecision, validRef, validRepo, watchlist } from './watchlist.mjs';
import { discover } from './discover.mjs';
import { npmChanges } from './npm.mjs';

const slug = /^[a-z0-9][a-z0-9-]{0,79}$/;
const idPattern = /^[a-f0-9]{64}$/;
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
async function json(path) { return JSON.parse(await readFile(path, 'utf8')); }
function settings(raw) {
  const t = raw?.target;
  if (!validRepo(t?.repository) || !validRef(t?.ref)) throw new Error('target must specify a GitHub repository and branch ref');
  const sweep = configureSweep(raw.fixSweep);
  const items = raw.sources ?? [];
  if (!Array.isArray(items) || items.length > 20) throw new Error('Use up to 20 opted-in sources');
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
const reasonFor = error => String(error.message ?? 'Source could not be read').replace(/\s+/g, ' ').slice(0, 250);
const fetchSource = (get, source, releaseId) => source.kind === 'github-releases' ? githubChanges(get, source, releaseId) : source.kind === 'npm-package' ? npmChanges(get, source) : moddbChanges(get, source);

async function scan(cfg, dir, get, { event, source } = {}) {
  if (source && !cfg.sources.some(s => s.id === source)) throw new Error('No source with that id');
  const chosen = cfg.sources.filter(s => !s.paused && (!source || s.id === source) && (!event || (s.kind === 'github-releases' && s.repository.toLowerCase() === event.repository)));
  if (!chosen.length) return { status: 'ignored', reason: source ? 'Source is paused' : event ? 'Repository is not actively watched' : 'No active watched sources', sources: [], evidence: [], digest: { status: 'quiet', needsReview: 0, notices: [] } };
  const target = await targetSnapshot(get, cfg.target);
  const sources = [];
  const evidence = [];
  for (const s of chosen) {
    let items;
    try { items = await fetchSource(get, s, event?.releaseId); }
    catch (error) {
      const reason = reasonFor(error);
      sources.push({ id: s.id, status: 'unavailable', reason, ...(!event ? { health: await observe(dir, cfg.target, s, { reason }) } : {}) });
      continue;
    }
    const rows = [];
    for (const item of items) rows.push(await saveEvidence(dir, target, s, item));
    evidence.push(...rows);
    const ids = rows.map(row => row.id);
    sources.push({ id: s.id, status: rows.length ? 'checked' : 'no-published-updates', evidence: ids, ...(!event ? { health: await observe(dir, cfg.target, s, { ids }) } : {}) });
  }
  const notices = sources.filter(row => row.health?.notice).map(row => ({ source: row.id, notice: row.health.notice }));
  const needsReview = evidence.filter(e => e.needsReview).length;
  return { status: 'scanned', target, sources, evidence, digest: { status: needsReview || notices.length ? 'report' : 'quiet', needsReview, notices } };
}

async function manageSource(dir, file, raw, flags, get) {
  const result = await sourceDecision(file, raw, flags);
  if (result.status === 'preview-only') {
    try { return { ...result, preview: await fetchSource(get, result.source) }; }
    catch (error) { return { ...result, preview: [], reason: reasonFor(error) }; }
  }
  if (!result.firstScan) return result;
  const current = settings(await json(file));
  const { firstScan, ...added } = result;
  try { return { ...added, scan: await scan(current, dir, get, { source: result.source.id }) }; }
  catch (error) { return { ...added, scan: { status: 'unavailable', reason: reasonFor(error) } }; }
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
      if (source.kind === 'npm-version') throw new Error('npm version metadata alone cannot authorize a draft; use corroborating change evidence');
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
  if (!runner && !['init', 'discover', 'source', 'watchlist', 'scan', 'sweep', 'event', 'review', 'inbox', 'decide', 'health'].includes(command)) throw new Error('Unknown command (see --help)');
  if (!flags.config) throw new Error('--config is required');
  if (flags.queue && command !== 'review') throw new Error('--queue is only for review');
  if (['review', 'event'].includes(command) && !flags.input) throw new Error('--input is required');
  const file = resolve(flags.config);
  if (command === 'init') return init(file, flags);
  const raw = await json(file);
  const cfg = settings(raw);
  const dir = resolve(flags['state-dir'] ?? join(dirname(file), '.patch-lookout'));
  if (command === 'discover') return discover({ ...cfg, mutedSources: muted(raw) }, { project: flags.project, ref: flags.ref, get });
  if (command === 'source') return manageSource(dir, file, raw, flags, get);
  if (command === 'watchlist') return watchlist(raw, dir, cfg.target, cfg.sources);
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
  if (command === 'scan') return scan(cfg, dir, get, { source: flags.source });
  if (command === 'event') {
    const event = eventWake(await json(flags.input));
    return event ? scan(cfg, dir, get, { event }) : { status: 'ignored', reason: 'Not a published or edited release event', evidence: [] };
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
