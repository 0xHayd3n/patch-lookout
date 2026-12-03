import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { execute } from '../src/lookout.mjs';

const target = 'project/client';
const url = 'https://github.com/Vendor/Weather-Kit/releases/tag/v1';
const rootURL = 'https://github.com/vendor/weather-kit';
const release = { id: 1, tag_name: 'v1', published_at: '2026-11-01T00:00:00Z', body: 'Make wind changes easier to see.' };

async function scenario(fn) {
  const root = await mkdtemp(join(tmpdir(), 'patch-lookout-watch-'));
  try {
    const config = join(root, 'project.json'), files = join(root, '.patch-lookout');
    const requests = [];
    const state = { blocked: false };
    const get = async url => {
      requests.push(url);
      const body = url.includes('/releases') ? [release] : url.includes('/pulls?') ? [] : { sha: 'a'.repeat(40) };
      return { status: url.includes('/releases') && state.blocked ? 403 : 200, text: JSON.stringify(body) };
    };
    const call = (command, flags = {}) => execute(command, { config, ...flags }, { get });
    await fn({ call, config, files, requests, state });
  } finally { await rm(root, { recursive: true, force: true }); }
}

test('chat setup creates a report-only project without fetching anything or overwriting a config', () => scenario(async ({ call, config, requests }) => {
  const result = await call('init', { target, ref: 'nightly' });
  assert.equal(result.status, 'created');
  assert.equal(result.mode, 'report-only');
  assert.equal(result.schedule, 'host-managed');
  assert.equal((await call('init', { target: 'other/place', ref: 'main' })).status, 'already-configured');
  assert.deepEqual(JSON.parse(await readFile(config, 'utf8')), { target: { repository: target, ref: 'nightly' }, sources: [] });
  assert.equal((await call('watchlist')).sources.length, 0);
  assert.equal((await call('scan')).status, 'ignored');
  assert.equal(requests.length, 0);
}));

test('contextual offer, use once and mute do not add sources; watch does one scoped baseline', () => scenario(async ({ call, config, files, requests }) => {
  await call('init', { target, ref: 'nightly' });
  const get = (decision, address = url) => call('source', { url: address, decision });
  const offer = await get(undefined);
  assert.equal(offer.status, 'offered');
  assert.equal(offer.url, rootURL);
  assert.deepEqual(offer.choices, ['watch', 'use-once', 'dont-ask']);
  assert.equal(requests.length, 0);
  await assert.rejects(get('watch', 'https://github.com@elsewhere.test/vendor/weather-kit'), /https|supported/i);
  assert.deepEqual((await get('use-once')).preview[0].notes, release.body);
  assert.equal((await call('watchlist')).sources.length, 0);
  assert.deepEqual(JSON.parse(await readFile(config, 'utf8')).sources, []);
  await assert.rejects(readdir(files), { code: 'ENOENT' });
  assert.equal((await get('dont-ask')).status, 'muted');
  const watched = requests.length;
  assert.equal((await get(undefined, 'https://github.com/vendor/WEATHER-KIT.git')).status, 'muted');
  assert.equal(requests.length, watched);
  const added = await get('watch');
  assert.equal(added.status, 'watching');
  assert.equal(added.scan.sources[0].health.status, 'baseline');
  assert.equal(added.scan.evidence[0].needsReview, true);
  const before = requests.length;
  assert.equal((await get('watch', 'https://github.com/vendor/weather-kit')).status, 'already-watching');
  assert.equal(requests.length, before);
  const list = await call('watchlist');
  assert.equal(list.sources.length, 1);
  assert.equal(list.sources[0].status, 'active');
  assert(list.sources[0].health.lastSuccess);
  assert.equal(list.muted.length, 0);
}));

test('a paused source stays out of scheduled polls and events; resume keeps identity and history', () => scenario(async ({ call, config, requests }) => {
  await call('init', { target, ref: 'nightly' });
  const added = await call('source', { url, decision: 'watch' });
  const id = added.source.id;
  const previous = (await call('watchlist')).sources[0].health.lastSuccess;
  assert.equal((await call('source', { source: id, decision: 'pause' })).status, 'paused');
  const before = requests.length;
  assert.equal((await call('scan')).status, 'ignored');
  assert.equal((await call('scan', { source: id })).status, 'ignored');
  const input = join(config, '..', 'event.json');
  await writeFile(input, JSON.stringify({ action: 'published', repository: { full_name: 'vendor/weather-kit' }, release: { id: 1 } }));
  assert.equal((await call('event', { input })).status, 'ignored');
  assert.equal(requests.length, before);
  const [paused] = (await call('watchlist')).sources;
  assert.equal(paused.status, 'paused');
  assert.equal(paused.health.lastSuccess, previous);
  assert.equal((await call('source', { source: id, decision: 'resume' })).status, 'watching');
  const scan = await call('scan', { source: id });
  assert.equal(scan.sources[0].health.status, 'unchanged');
  assert.equal(scan.evidence[0].id, added.scan.evidence[0].id);
}));

test('watch addition fetches only the chosen source, preserves existing configuration and canonicalizes ModDB links', () => scenario(async ({ call, config, requests }) => {
  const existing = { id: 'existing', kind: 'github-releases', repository: 'vendor/other', limit: 3 };
  const compare = { upstream: { repository: 'parent/project', ref: 'main' } };
  await writeFile(config, JSON.stringify({ target: { repository: target, ref: 'main' }, sources: [existing], overlap: compare }));
  const result = await call('source', { url, decision: 'watch' });
  assert.equal(result.status, 'watching');
  assert.equal(result.scan.sources.length, 1);
  assert(!requests.some(url => url.includes('vendor/other')));
  const saved = JSON.parse(await readFile(config, 'utf8'));
  assert.deepEqual(saved.sources[0], existing);
  assert.deepEqual(saved.overlap, compare);
  const offer = await call('source', { url: 'https://moddb.com/mods/weather/downloads/edition/?utm_source=chat#recap' });
  assert.equal(offer.url, 'https://www.moddb.com/mods/weather/downloads/edition');
  await assert.rejects(call('source', { url: 'https://www.moddb.com/downloads/mirror/22', decision: 'watch' }), /exact ModDB download listing/);
}));

test('watch records consent even if a first scan is unavailable; unchanged reviewed notes are quiet', () => scenario(async ({ call, config, state }) => {
  await call('init', { target, ref: 'nightly' });
  state.blocked = true;
  const added = await call('source', { url, decision: 'watch' });
  assert.equal(added.status, 'watching');
  assert.equal(added.scan.sources[0].health.status, 'failed');
  assert.equal((await call('watchlist')).sources[0].status, 'active');
  const down = await call('scan');
  assert.equal(down.digest.status, 'report');
  assert.equal(down.sources[0].health.notice, 'repeated-failure');
  state.blocked = false;
  const up = await call('scan');
  assert.equal(up.digest.status, 'report');
  assert.equal(up.sources[0].health.notice, 'recovered');
  const evidenceId = up.evidence[0].id;
  const input = join(config, '..', 'review.json');
  await writeFile(input, JSON.stringify({ candidates: [{ evidenceId, title: 'Wind visibility exists', feature: 'wind-visibility', decision: 'skip', citation: 'Make wind changes easier to see.', reason: 'Already in the target.', targetEvidence: 'Renderer covers the case.' }] }));
  await call('review', { input });
  assert.equal((await call('scan')).digest.status, 'quiet');
}));
