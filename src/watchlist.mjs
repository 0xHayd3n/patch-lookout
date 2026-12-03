import { createHash, randomUUID } from 'node:crypto';
import { link, mkdir, open, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { health } from './health.mjs';
import { load, save } from './state.mjs';
import { packagePage, validPackage } from './npm.mjs';

const repoName = /^[\w.-]{1,100}\/[\w.-]{1,100}$/;
const refName = /^[a-zA-Z0-9._/-]{1,180}$/;
const slug = /^[a-z0-9][a-z0-9-]{0,79}$/;
const listing = /^https:\/\/www\.moddb\.com\/mods\/[a-z0-9_-]+\/downloads\/[a-z0-9_-]+\/?$/i;
const dots = part => /^\.{1,2}$/.test(part);
const choices = ['watch', 'use-once', 'dont-ask'];
export const validRepo = repo => typeof repo === 'string' && repoName.test(repo) && !repo.split('/').some(dots);
export const validRef = ref => typeof ref === 'string' && refName.test(ref) && !ref.split('/').some(part => !part || dots(part));

export function readSource(s) {
  if (!s || typeof s.id !== 'string' || !slug.test(s.id)) throw new Error('Each source needs a stable lowercase id');
  if (s.paused != null && typeof s.paused !== 'boolean') throw new Error(`Invalid pause setting for ${s.id}`);
  const paused = s.paused === true;
  if (s.kind === 'github-releases' && validRepo(s.repository)) {
    const limit = s.limit ?? 5;
    if (!Number.isInteger(limit) || limit < 1 || limit > 5 || (s.branch != null && !validRef(s.branch))) throw new Error(`Invalid release limit or branch for ${s.id}`);
    return { kind: s.kind, id: s.id, repository: s.repository, limit, branch: s.branch, paused };
  }
  if (s.kind === 'npm-package' && validPackage(s.package)) return { kind: s.kind, id: s.id, package: s.package, paused };
  if (s.kind === 'moddb-listing' && typeof s.url === 'string' && listing.test(s.url)) {
    return { kind: s.kind, id: s.id, url: s.url.replace(/\/$/, ''), paused };
  }
  throw new Error(`Unsupported opt-in source: ${s.id}`);
}

export function address(value) {
  const help = 'Use a supported HTTPS GitHub, npm package, or ModDB listing URL';
  if (typeof value !== 'string' || value.length > 1000 || /[\\\u0000-\u0020\u007f]/.test(value)) throw new Error(help);
  let parsed;
  try { parsed = new URL(value); } catch { throw new Error(help); }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port) throw new Error('Use a supported HTTPS URL without credentials or a port');
  if (parsed.hostname === 'github.com') {
    const [, owner, repo, sub] = parsed.pathname.split('/');
    const repository = `${owner ?? ''}/${(repo ?? '').replace(/\.git$/i, '')}`.toLowerCase();
    if (validRepo(repository) && (!sub || /^(releases|tree|blob|commit|pull|issues)$/.test(sub))) return { kind: 'github-releases', repository };
  }
  if (parsed.hostname === 'www.npmjs.com' || parsed.hostname === 'npmjs.com') {
    let match;
    try { match = decodeURIComponent(parsed.pathname).match(/^\/package\/((?:@[^/]+\/)?[^/]+)(?:\/v\/[^/]+)?\/?$/); } catch {}
    if (validPackage(match?.[1])) return { kind: 'npm-package', package: match[1] };
  }
  if (parsed.hostname === 'www.moddb.com' || parsed.hostname === 'moddb.com') {
    const canonical = `https://www.moddb.com${parsed.pathname.toLowerCase().replace(/\/$/, '')}`;
    if (listing.test(canonical)) return { kind: 'moddb-listing', url: canonical };
  }
  throw new Error('Only GitHub repository links, npm package pages, and exact ModDB download listing URLs are supported');
}

export const canonical = source => source.kind === 'github-releases' ? `https://github.com/${source.repository.toLowerCase()}` : source.kind === 'npm-package' ? packagePage(source.package) : source.url.toLowerCase();
function nextId(info, sources) {
  const key = canonical(info);
  const base = key.split('/').at(-1).replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 64) || 'source';
  if (!sources.some(s => s.id === base)) return base;
  const hash = createHash('sha256').update(key).digest('hex').slice(0, 10);
  const option = `${base}-${hash}`;
  if (sources.some(s => s.id === option)) throw new Error('Source id is already in use; edit the local config to remove the collision');
  return option;
}

export async function init(file, { target, ref }) {
  if (!validRepo(target) || !validRef(ref)) throw new Error('Use --target owner/repo and provide an explicit --ref');
  await mkdir(dirname(file), { recursive: true });
  const tmp = `${file}.${randomUUID()}.tmp`;
  const config = { target: { repository: target, ref }, sources: [] };
  try {
    await writeFile(tmp, JSON.stringify(config, null, 2) + '\n', { flag: 'wx' });
    await link(tmp, file);
    return { status: 'created', config: file, target: config.target, mode: 'report-only', schedule: 'host-managed' };
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    return { status: 'already-configured', config: file, target: (await load(file))?.target };
  } finally { await rm(tmp, { force: true }); }
}

export function muted(raw) {
  if (raw.mutedSources == null) return [];
  if (!Array.isArray(raw.mutedSources) || raw.mutedSources.length > 250) throw new Error('mutedSources must be a list of up to 250 supported URLs');
  return [...new Set(raw.mutedSources.map(value => canonical(address(value))))];
}

export async function watchlist(raw, dir, target, sources) {
  const status = await health(dir, target, sources);
  return {
    status: 'watchlist', target, mode: raw.execution?.allowDraftWrites === true ? 'draft-writes-enabled' : 'report-only', schedule: 'host-managed',
    sources: sources.map((s, i) => ({ id: s.id, kind: s.kind, url: canonical(s), status: s.paused ? 'paused' : 'active', health: status.sources[i] })), muted: muted(raw)
  };
}

async function change(file, fn) {
  let lock;
  try { lock = await open(`${file}.lock`, 'wx'); }
  catch (error) { if (error.code === 'EEXIST') return { status: 'busy', reason: 'Watchlist is being updated; retry after the other command finishes' }; throw error; }
  try {
    const raw = await load(file);
    if (!raw) throw new Error('Watchlist config was removed');
    const result = fn(raw);
    if (result.changed) await save(file, raw);
    return result.value;
  } finally { await lock.close(); await rm(`${file}.lock`); }
}

export async function sourceDecision(file, raw, { url, source, decision = 'offer' }) {
  if (source) {
    if (url || !slug.test(source) || !['pause', 'resume'].includes(decision)) throw new Error('Use --source ID with --decision pause or resume');
    return change(file, current => {
      const row = (current.sources ?? []).find(s => s.id === source);
      if (!row) throw new Error('No source with that id');
      const paused = decision === 'pause';
      const changed = (row.paused === true) !== paused;
      if (changed) row.paused = paused;
      return { changed, value: { status: paused ? 'paused' : 'watching', source: readSource(row) } };
    });
  }
  if (decision !== 'offer' && !choices.includes(decision)) throw new Error('Use --url with --decision offer, watch, use-once or dont-ask');
  const info = address(url), key = canonical(info);
  const currentRows = (raw.sources ?? []).map(readSource);
  const match = currentRows.find(s => canonical(s) === key);
  const proposed = readSource({ ...info, id: match?.id ?? nextId(info, currentRows) });
  if (decision === 'offer') {
    if (match) return { status: match.paused ? 'paused' : 'already-watching', url: key, source: match };
    if (muted(raw).includes(key)) return { status: 'muted', url: key };
    return { status: 'offered', url: key, source: proposed, choices };
  }
  if (decision === 'use-once') return { status: 'preview-only', url: key, source: proposed };
  return change(file, current => {
    const all = (current.sources ?? []).map(readSource);
    const existing = all.find(s => canonical(s) === key);
    const quiet = muted(current);
    if (decision === 'dont-ask') {
      if (!quiet.includes(key) && quiet.length === 250) throw new Error('Watch suggestion mute list is full');
      current.mutedSources = [...new Set([...quiet, key])];
      return { changed: !quiet.includes(key), value: { status: 'muted', url: key, ...(existing ? { source: existing } : {}) } };
    }
    if (existing) return { changed: false, value: { status: existing.paused ? 'paused' : 'already-watching', url: key, source: existing } };
    if (all.length >= 20) throw new Error('This project already has the maximum of 20 opted-in sources');
    const row = { ...info, id: nextId(info, all) };
    current.sources = [...(current.sources ?? []), row];
    if (quiet.includes(key)) current.mutedSources = quiet.filter(value => value !== key);
    return { changed: true, value: { status: 'watching', url: key, source: readSource(row), firstScan: true } };
  });
}
