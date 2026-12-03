import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { git } from '../src/forge.mjs';
import { execute } from '../src/lookout.mjs';

const repo = 'demo/client';
const registry = 'https://registry.npmjs.org/';
const npmURL = 'https://www.npmjs.com/package/@graphics/mesh';
const metadata = { name: '@graphics/mesh', version: '1.2.3', repository: { url: 'git+https://github.com/Graphics/Tools.git' } };
const json = value => ({ status: 200, text: JSON.stringify(value) });

async function fixture(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'patch-lookout-discovery-'));
  try {
    const project = join(dir, 'project'), config = join(dir, 'config.json'), calls = [];
    await mkdir(project);
    const put = async (file, data) => {
      const dest = join(project, file);
      await mkdir(dirname(dest), { recursive: true });
      await writeFile(dest, typeof data === 'string' ? data : JSON.stringify(data));
    };
    const remote = { latest: metadata };
    const get = async url => {
      calls.push(url);
      if (url === `${registry}%40graphics%2Fmesh/1.2.3`) return json(metadata);
      if (url === `${registry}%40graphics%2Fmesh/latest`) return json(remote.latest);
      if (url.includes('/commits/')) return json({ sha: 'a'.repeat(40) });
      if (url.includes('/pulls?')) return json([]);
      throw Error('Unexpected endpoint');
    };
    const cmd = (name, flags = {}) => execute(name, { config, ...flags }, { get });
    await cmd('init', { target: repo, ref: 'main' });
    await fn({ cmd, config, calls, dir, project, put, remote });
  } finally { await rm(dir, { recursive: true, force: true }); }
}

test('discovery groups sources, resolves the committed nested lock, and keeps private or unpinned names local', () => fixture(async f => {
  const { cmd, config, calls, dir, project, put } = f;
  git(project, ['init', '-b', 'main']);
  git(project, ['config', 'user.name', 'Test']);
  git(project, ['config', 'user.email', 'test@example.invalid']);
  git(project, ['remote', 'add', 'upstream', 'https://github.com/Example/Parent.git']);
  await put('package.json', { private: true, workspaces: ['renderer'] });
  await put('renderer/package.json', { dependencies: { '@graphics/mesh': '^1.2.0', '@team/private': '2.0.0', 'unlocked-demo': '^3.0.0' } });
  await put('package-lock.json', { lockfileVersion: 3, packages: {
    '': { workspaces: ['renderer'] }, renderer: { dependencies: { '@graphics/mesh': '^1.2.0', '@team/private': '2.0.0', 'unlocked-demo': '^3.0.0' } },
    'node_modules/@graphics/mesh': { version: '1.2.3', resolved: 'https://registry.npmjs.org/@graphics/mesh/-/mesh-1.2.3.tgz' },
    'node_modules/@team/private': { version: '2.0.0', resolved: 'https://private.example/@team/private/-/private-2.0.0.tgz' }
  } });
  await put('docs/build-reference.md', '[Shader demo](https://github.com/example/shader-demo/releases)\n[Mod](https://www.moddb.com/mods/fixture/downloads/fixture)\n');
  git(project, ['add', '.']);
  git(project, ['commit', '-m', 'Build snapshot']);
  const before = await readFile(config);
  await put('renderer/package.json', { dependencies: { 'dirty-only': '1.0.0' } });
  await put('docs/untracked-reference.md', 'https://github.com/example/untracked');
  const result = await cmd('discover', { project });
  assert.equal(result.mode, 'suggestions-only');
  assert.equal(result.project.sha, git(project, ['rev-parse', 'HEAD']));
  assert.equal(result.forkUpstreams[0].url, 'https://github.com/example/parent');
  assert.deepEqual(result.buildDependencies.map(d => d.name), ['@graphics/mesh']);
  const [pkg] = result.buildDependencies;
  assert.equal(pkg.declarations[0].manifest, 'renderer/package.json');
  assert.equal(pkg.declarations[0].lockfile, 'package-lock.json');
  assert.equal(pkg.declarations[0].version, '1.2.3');
  assert.equal(pkg.url, npmURL);
  assert.equal(pkg.repositories[0].url, 'https://github.com/graphics/tools');
  assert.deepEqual(result.unresolvedDependencies.map(d => d.name), ['@team/private', 'unlocked-demo']);
  assert.deepEqual(result.externalReferences.map(r => r.evidence[0]), [
    { file: 'docs/build-reference.md', line: 1, reference: 'https://github.com/example/shader-demo/releases' },
    { file: 'docs/build-reference.md', line: 2, reference: 'https://www.moddb.com/mods/fixture/downloads/fixture' }
  ]);
  assert.deepEqual(calls, [`${registry}%40graphics%2Fmesh/1.2.3`]);
  assert.deepEqual(await readFile(config), before);
  assert.deepEqual((await readdir(dir)).sort(), ['config.json', 'project']);
}));

test('npm watch detects latest-tag changes independently of GitHub and will not draft from a bare version', () => fixture(async ({ cmd, dir, calls, remote }) => {
  const proposal = await cmd('source', { url: `${npmURL}/v/1.2.3?utm_source=test` });
  assert.equal(proposal.status, 'offered');
  assert.equal(proposal.url, npmURL);
  assert.deepEqual(calls, []);
  const watch = await cmd('source', { url: npmURL, decision: 'watch' });
  assert.equal(watch.scan.evidence[0].tag, '1.2.3');
  assert.equal(watch.scan.evidence[0].kind, 'npm-version');
  assert.equal((await cmd('scan')).sources[0].health.status, 'unchanged');
  remote.latest = { ...metadata, version: '1.3.0' };
  const update = await cmd('scan');
  assert.equal(update.sources[0].health.status, 'changed');
  const [evidence] = update.evidence;
  assert.equal(evidence.tag, '1.3.0');
  assert.notEqual(evidence.id, watch.scan.evidence[0].id);
  const input = join(dir, 'review.json');
  const c = { decision: 'draft', evidenceId: evidence.id, feature: 'sample-update', title: 'Sample update', citation: 'The public npm registry latest tag', targetEvidence: 'Current version 1.2.3', reason: 'Investigate a new release.' };
  await writeFile(input, JSON.stringify({ candidates: [c] }));
  await assert.rejects(cmd('review', { input, queue: true }), /cannot authorize a draft/);
  await writeFile(input, JSON.stringify({ candidates: [{ ...c, decision: 'hold' }] }));
  assert.equal((await cmd('review', { input })).candidates[0].decision, 'hold');
  assert(calls.filter(u => u.startsWith(registry)).every(u => u.endsWith('/latest')));
}));
