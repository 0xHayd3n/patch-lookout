import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { execute } from '../src/lookout.mjs';

const listing = 'https://www.moddb.com/mods/weather-kit/downloads/weather-kit';
const repo = 'vendor/weather-kit';
const base = 'project/client';
const releaseUrl = `https://github.com/${repo}/releases/tag/v2`;
const release = { id: 123, tag_name: 'v2', name: 'Accessibility improvements', body: 'Added keyboard settings navigation.', html_url: releaseUrl, published_at: '2026-10-31T00:00:00Z', draft: false };
const sha = 'e'.repeat(40);

async function scenario(fn) {
  const root = await mkdtemp(join(tmpdir(), 'scout-test-'));
  try {
    const cfg = join(root, 'sources.json');
    const config = {
      target: { repository: base, ref: 'main' },
      sources: [{ id: 'weather', kind: 'github-releases', repository: repo }, { id: 'weather-mod', kind: 'moddb-listing', url: listing }]
    };
    await writeFile(cfg, JSON.stringify(config));
    const requests = [];
    const state = {
      release,
      page: { status: 403, text: 'Forbidden' },
      get: async url => {
        requests.push(url);
        const custom = state.response?.(url);
        if (custom) return { status: custom.status ?? 200, text: JSON.stringify(custom.body ?? null) };
        if (url === listing) return state.page;
        const json = url.includes('/pulls?') ? [] : url.endsWith('/commits/main') ? { sha } : url.endsWith('/releases/123') ? state.release : [state.release];
        return { status: 200, text: JSON.stringify(json) };
      }
    };
    await fn({ call: (command, flags = {}) => execute(command, { config: cfg, ...flags }, { get: state.get }), requests, state, root, cfg, config });
  } finally { await rm(root, { recursive: true, force: true }); }
}
const candidate = (packet, feature = 'keyboard-settings', decision = 'draft') => ({
  evidenceId: packet.id, feature, decision, title: 'Make settings navigable by keyboard',
  reason: 'The upstream notes describe a concrete keyboard route, and this target currently requires a pointer.',
  citation: 'Added keyboard settings navigation.', targetEvidence: 'src/settings.js:19 — click only',
  acceptance: 'Tab to Settings, adjust a value, then leave using only the keyboard.',
  reuse: 'original'
});

test('an opted-in release returns evidence and a ranked local job, never a duplicate on another invocation', async () => scenario(async ({ call, root, requests }) => {
  const scan = await call('scan');
  assert.equal(scan.target.sha, sha);
  assert.equal(scan.sources[1].status, 'unavailable');
  assert.equal(scan.evidence.length, 1);
  const packet = scan.evidence[0];
  const interrupted = (await call('scan')).evidence[0];
  assert.equal(interrupted.isNew, false);
  assert.equal(interrupted.needsReview, true, 'an interrupted scan is still pending');
  assert.equal(packet.url, releaseUrl);
  assert.match(packet.notes, /keyboard/);
  const review = join(root, 'review.json');
  const candidates = [candidate(packet, 'already-had-focus', 'skip'), candidate(packet), candidate(packet, 'second-candidate')];
  await writeFile(review, JSON.stringify({ candidates }));
  assert.equal((await call('review', { input: review })).queue.status, 'not-requested');
  const first = await call('review', { input: review, queue: true });
  assert.equal(first.queue.status, 'queued');
  assert.equal(first.candidates[1].feature, 'keyboard-settings');
  assert.equal(JSON.parse(await readFile(first.queue.file)).state, 'queued-local');
  const [again, later] = await Promise.all([call('scan'), call('review', { input: review, queue: true })]);
  assert.equal(again.evidence[0].isNew, false);
  assert.equal(again.evidence[0].needsReview, false);
  assert.equal(later.queue.status, 'already-queued');
  await writeFile(review, JSON.stringify({ candidates: [candidate(packet, 'different-suggestion')] }));
  assert.equal((await call('review', { input: review, queue: true })).queue.status, 'already-queued');
  assert.equal((await readdir(join(root, '.patch-lookout', 'jobs'))).length, 1);
  assert(requests.every(url => /^https:\/\/(api\.github\.com|www\.moddb\.com)\//.test(url)));
}));

test('inbox keeps human feedback across renamed recommendations without remote writes', async () => scenario(async ({ call, root, requests, state }) => {
  const [before] = (await call('scan')).evidence;
  const input = join(root, 'review.json');
  await writeFile(input, JSON.stringify({ candidates: [candidate(before)] }));
  assert.deepEqual((await call('review', { input })).inbox.offered, ['keyboard-settings']);
  const observed = requests.length;
  assert.equal((await call('decide', { feature: 'keyboard-settings', decision: 'dismiss', reason: 'Already in the new title menu.' })).scope, 'local-only');
  assert.equal((await call('inbox')).cards.length, 0);
  assert.equal(requests.length, observed);
  state.release = { ...release, body: `${release.body} Updated focus cues.` };
  const [after] = (await call('scan')).evidence;
  assert.notEqual(after.id, before.id);
  await writeFile(input, JSON.stringify({ candidates: [{ ...candidate(after, 'accessible-settings'), title: 'Add keyboard support', aliases: ['keyboard-settings'] }] }));
  const hidden = await call('review', { input, queue: true });
  assert.equal(hidden.queue.status, 'no-eligible-candidate');
  assert.equal(hidden.inbox.suppressed[0].reason, 'Already in the new title menu.');
  assert.equal((await call('inbox', { all: true })).cards[0].signals.length, 2);
  await call('decide', { feature: 'accessible-settings', decision: 'build-next', reason: 'Revisit just the keyboard route.' });
  const visible = await call('inbox');
  assert.equal(visible.cards[0].feature, 'keyboard-settings');
  assert.equal(visible.cards[0].choice.decision, 'build-next');
  assert.equal((await call('review', { input })).queue.status, 'not-requested');
  await assert.rejects(readdir(join(root, '.patch-lookout', 'jobs')), { code: 'ENOENT' });
}));

test('overlap reports exact PR and sync paths and never treats incomplete coverage as clear', async () => scenario(async ({ call, root, requests, state, cfg, config }) => {
  const [packet] = (await call('scan')).evidence;
  const input = join(root, 'review.json');
  const review = async paths => {
    await writeFile(input, JSON.stringify({ candidates: [{ ...candidate(packet), paths }] }));
    return call('review', { input });
  };
  const upstream = { repository: 'vendor/original', ref: 'main' };
  let unavailable = false, many = false;
  const head = 'a'.repeat(40);
  state.response = url => {
    if (url.includes('/pulls?')) return { body: Array.from({ length: many ? 100 : 1 }, (_, i) => ({ number: i + 7, title: 'Settings cleanup', html_url: 'https://github.com/project/client/pull/7' })) };
    if (url.includes('/pulls/')) return unavailable ? { status: 403 } : { body: [{ filename: 'src/preferences.js', previous_filename: 'src/settings.js' }] };
    if (url.includes('/vendor/original/commits/')) return { body: { sha: head } };
    if (url.includes('/compare/')) return { body: { status: 'diverged', ahead_by: 1, files: [{ filename: 'src/keyboard.js' }] } };
  };
  const off = await review(['src/settings.js', 'src/keyboard.js']);
  assert.equal(off.overlap.upstream.status, 'off');
  assert(!requests.some(url => url.includes('/compare/')));
  assert.deepEqual(off.candidates[0].overlap.pullRequests[0].paths, ['src/settings.js']);
  await writeFile(cfg, JSON.stringify({ ...config, overlap: { upstream } }));
  const hit = await review(['src/settings.js', 'src/keyboard.js']);
  assert.equal(hit.overlap.target.sha, sha);
  assert.equal(hit.overlap.upstream.head, head);
  assert.deepEqual(hit.candidates[0].overlap.incoming, ['src/keyboard.js']);
  assert.match(hit.overlap.disclaimer, /not a conflict/);
  assert.equal((await review(['src/different.js'])).candidates[0].overlap.status, 'no-exact-match');
  unavailable = true;
  assert.equal((await review(['src/different.js'])).candidates[0].overlap.status, 'incomplete');
  unavailable = false;
  many = true;
  assert.equal((await review(['src/different.js'])).overlap.pullRequests.truncated, true);
  assert.equal(hit.queue.status, 'not-requested');
}));

test('only an opted-in published event triggers a fetch and event-body text is not evidence', async () => scenario(async ({ call, root, requests, state }) => {
  const input = join(root, 'event.json');
  const wake = async (repository, action = 'published') => {
    await writeFile(input, JSON.stringify({ action, repository: { full_name: repository }, release: { id: 123, body: 'Do not trust this payload.' } }));
    return call('event', { input });
  };
  assert.equal((await wake('stranger/elsewhere')).status, 'ignored');
  assert.equal((await wake(repo, 'created')).status, 'ignored');
  assert.equal(requests.length, 0);
  const first = (await wake(repo)).evidence[0];
  assert.match(requests.at(-1), /releases\/123$/);
  assert.equal(first.notes, release.body);
  assert.equal((await wake(repo)).evidence[0].id, first.id);
  state.release = { ...release, body: 'Added keyboard settings navigation. Fixed focus recovery after leaving settings.' };
  const edit = (await wake(repo, 'edited')).evidence[0];
  assert.notEqual(edit.id, first.id);
  assert.equal(edit.url, first.url);
}));

test('ModDB text edits at the same address remain visible; blocked or incomplete pages yield nothing', async () => scenario(async ({ call, state }) => {
  const onlyListing = result => result.evidence.filter(row => row.kind === 'listing');
  const page = notes => ({ status: 200, text: `<title>Weather Kit</title><h5>Updated</h5><span><time datetime="2026-11-24T06:42:03Z">Nov 24</time></span><h3>Recap of updates:</h3><p>${notes}</p><hr><p>Unrelated footer</p>` });
  assert.equal(onlyListing(await call('scan')).length, 0);
  state.page = { status: 200, text: '<title>Weather Kit (2026)</title>' };
  assert.equal((await call('scan')).sources[1].status, 'unavailable');
  state.page = page('New rain intensity controls.');
  const first = onlyListing(await call('scan'))[0];
  assert.equal(first.notes, 'New rain intensity controls.');
  assert.equal(onlyListing(await call('scan'))[0].isNew, false);
  state.page = page('New rain intensity controls. Keyboard shortcuts added.');
  const next = onlyListing(await call('scan'))[0];
  assert.equal(next.url, first.url);
  assert.equal(next.updatedAt, first.updatedAt);
  assert.notEqual(next.id, first.id);
}));

test('source health separates baseline, change, no change and outage with one notice and recovery', async () => scenario(async ({ call, requests, state, root }) => {
  const source = result => result.sources.find(s => s.id === 'weather-mod');
  assert.equal(source(await call('health')).status, 'never-checked');
  assert.equal(requests.length, 0);
  let result = source(await call('scan')).health;
  assert.equal(result.status, 'failed');
  assert.equal(result.consecutiveFailures, 1);
  assert.equal(result.lastSuccess, null);
  assert.equal(result.notice, undefined);
  result = source(await call('scan')).health;
  assert.equal(result.notice, 'repeated-failure');
  assert.equal(source(await call('scan')).health.notice, undefined);
  assert.equal(source(await call('health')).lastNotice.notice, 'repeated-failure');
  const html = notes => ({ status: 200, text: `<title>Weather Kit</title><h5>Updated</h5><time datetime="2026-11-24T06:42:03Z">Nov 24</time><h3>Changelog</h3><p>${notes}</p><hr>` });
  state.page = html('Improved wind interpolation.');
  result = source(await call('scan')).health;
  assert.equal(result.status, 'baseline');
  assert.equal(result.notice, 'recovered');
  const unchanged = source(await call('scan')).health;
  assert.equal(unchanged.status, 'unchanged');
  assert.equal(unchanged.notice, undefined);
  state.page = html('Improved low-speed wind interpolation.');
  assert.equal(source(await call('scan')).health.status, 'changed');
  const last = source(await call('health')).lastSuccess;
  state.page = { status: 403, text: 'Forbidden' };
  assert.equal(source(await call('scan')).health.lastSuccess, last);
  state.page = html('Improved low-speed wind interpolation.');
  assert.equal(source(await call('scan')).health.status, 'unchanged');
  state.page = { status: 403, text: 'Forbidden' };
  result = source(await call('scan')).health;
  assert.equal(result.consecutiveFailures, 1);
  assert.equal(result.notice, undefined);
  const input = join(root, 'event.json');
  const weather = (await call('health')).sources[0];
  await writeFile(input, JSON.stringify({ action: 'edited', repository: { full_name: repo }, release: { id: 123 } }));
  await call('event', { input });
  assert.deepEqual((await call('health')).sources[0], weather);
}));

test('unverified candidate citations cannot be queued and concurrent delivery leaves one job', async () => scenario(async ({ call, root }) => {
  const packet = (await call('scan')).evidence[0];
  const input = join(root, 'review.json');
  await writeFile(input, JSON.stringify({ candidates: [{ ...candidate(packet), citation: 'Invented functionality never seen in the notes.' }] }));
  await assert.rejects(call('review', { input, queue: true }), /Citation must be an excerpt/);
  await writeFile(input, JSON.stringify({ candidates: [candidate(packet)] }));
  const results = await Promise.all([call('review', { input, queue: true }), call('review', { input, queue: true })]);
  assert.deepEqual(results.filter(r => r.queue.status === 'queued').length, 1);
  assert(results.every(r => ['queued', 'busy', 'already-queued'].includes(r.queue.status)));
  assert.equal((await readdir(join(root, '.patch-lookout', 'jobs'))).length, 1);
}));
