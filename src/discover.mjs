import { stat } from 'node:fs/promises';
import { posix, resolve } from 'node:path';
import { processResult } from './forge.mjs';
import { exactVersion, gitHubProject, npmMetadata, packagePage, publicResolution, validPackage } from './npm.mjs';
import { address, canonical, validRef } from './watchlist.mjs';

const limits = { manifests: 32, docs: 32, npmQueries: 40, references: 60 };
const kinds = ['dependencies', 'optionalDependencies', 'devDependencies', 'peerDependencies'];
const ignored = /(?:^|\/)(?:node_modules|vendor|vendors|third.party|fixtures|dist|coverage|\.git)(?:\/|$)/i;
const pathSafe = path => !/[\u0000-\u001f\\]/.test(path) && !ignored.test(path);
const rootOf = file => posix.dirname(file) === '.' ? '' : posix.dirname(file);
const join = (dir, name) => dir ? `${dir}/${name}` : name;
const knownDocs = /(?:^|\/)(?:README|CHANGELOG|BUILD|AGENTS|[^/]*(?:reference|renderer|rollout|credits|attribution|dependencies)[^/]*)\.md$/i;
const docRank = file => /reference.tracker|render.*rollout/i.test(file) ? 0 : /reference|renderer|credits|dependencies/i.test(file) ? 1 : 2;

function gitRead(cwd, args) {
  const r = processResult('git', args, { cwd, timeout: 7000, env: { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0', GIT_NO_REPLACE_OBJECTS: '1' } });
  if (r.code !== 0) throw new Error(`Local Git ${args[0]} failed (${r.error ?? r.code}); read requires locally available committed files`);
  return r.stdout;
}

function ancestorDirs(dir) {
  const list = [];
  for (;;) {
    list.push(dir);
    if (!dir) return list;
    dir = rootOf(dir);
  }
}

function locate(lockfiles, file, name, role, declared) {
  const dir = rootOf(file);
  for (const root of ancestorDirs(dir)) {
    const lockfile = join(root, 'package-lock.json');
    const lock = lockfiles.get(lockfile);
    if (!lock?.packages) continue;
    const relative = root ? dir.slice(root.length).replace(/^\//, '') : dir;
    // A parent's lock only applies to the nested directory if it is a recorded workspace.
    if (relative && !Object.hasOwn(lock.packages, relative)) continue;
    const captured = lock.packages[relative]?.[role]?.[name];
    if (captured !== declared) break; // Do not present a stale lock entry as this manifest's pin.
    for (const location of ancestorDirs(relative)) {
      const entry = lock.packages[join(location, `node_modules/${name}`)];
      if (!entry || !exactVersion(entry.version) || entry.link || (entry.name && entry.name !== name)) continue;
      return { version: entry.version, versionBasis: 'lockfile', lockfile, public: publicResolution(entry.resolved, name) };
    }
    break;
  }
  return { version: exactVersion(declared) ? declared : null, versionBasis: exactVersion(declared) ? 'manifest-pin' : 'unresolved', public: false };
}

export async function discover({ target, sync, sources, mutedSources }, { project, ref, get }) {
  if (typeof project !== 'string' || !project || !(await stat(resolve(project)).catch(() => null))?.isDirectory()) throw new Error('Use --project with a local Git checkout directory');
  if (ref != null && !validRef(ref)) throw new Error('Use a valid local Git ref');
  const at = resolve(project);
  const cwd = gitRead(at, ['rev-parse', '--show-toplevel']).trim();
  const sha = gitRead(cwd, ['rev-parse', '--verify', '--end-of-options', `${ref ?? 'HEAD'}^{commit}`]).trim();
  if (!/^[a-f0-9]{40,64}$/.test(sha)) throw new Error('Could not pin the local checkout');
  const names = gitRead(cwd, ['ls-tree', '-r', '-z', '--name-only', sha]).split('\0').filter(path => path && pathSafe(path));
  const blob = file => gitRead(cwd, ['cat-file', 'blob', `${sha}:${file}`]);
  const skipped = [];
  function json(file) {
    try { return JSON.parse(blob(file)); }
    catch { skipped.push(file); return null; }
  }
  const registered = new Map(sources.map(s => [canonical(s), s.paused ? 'paused' : 'watching']));
  const state = url => registered.get(url) ?? (mutedSources.includes(url) ? 'muted' : 'not-watched');
  const fork = new Map();
  if (sync) {
    const url = gitHubProject(`https://github.com/${sync.repository}`);
    fork.set(url, { url, ref: sync.ref, evidence: 'Configured fork overlap reference', watch: state(url) });
  }
  let remote;
  try { remote = gitHubProject(gitRead(cwd, ['remote', 'get-url', 'upstream']).trim()); } catch {}
  if (remote && !fork.has(remote) && remote !== `https://github.com/${target.repository.toLowerCase()}`) fork.set(remote, { url: remote, evidence: 'Local Git remote named upstream (verify fork relationship)', watch: state(remote) });

  const allManifests = names.filter(file => /(?:^|\/)package\.json$/.test(file));
  const manifests = allManifests.slice(0, limits.manifests);
  const present = new Set(names);
  const locks = new Map();
  for (const dir of new Set(manifests.flatMap(file => ancestorDirs(rootOf(file))))) {
    const lock = join(dir, 'package-lock.json');
    if (present.has(lock)) locks.set(lock, json(lock));
  }
  const dependencies = new Map();
  for (const file of manifests) {
    const manifest = json(file);
    if (!manifest || typeof manifest !== 'object') continue;
    for (const role of kinds) {
      for (const [name, declared] of Object.entries(manifest[role] ?? {})) {
        if (!validPackage(name) || typeof declared !== 'string' || !declared.length || declared.length > 512 || /^(?:file:|link:|workspace:)/.test(declared)) continue;
        const rows = dependencies.get(name) ?? [];
        rows.push({ manifest: file, role, declared, ...locate(locks, file, name, role, declared) });
        dependencies.set(name, rows);
      }
    }
  }
  const output = [], unresolved = [];
  let used = 0, capped = false;
  // Resolve only public-registry lock entries, so local/private package names are not sent to npm.
  for (const [name, rows] of dependencies) {
    const versions = [...new Set(rows.filter(row => row.public && row.version).map(row => row.version))];
    const entries = rows.filter(row => row.public).map(({ public: verified, ...row }) => row);
    if (!versions.length) {
      unresolved.push({ name, reason: 'No verified public npm lockfile resolution; no registry request', declarations: rows.map(({ public: _verified, ...row }) => row) });
      continue;
    }
    const checks = [];
    for (const version of versions) {
      if (used >= limits.npmQueries) {
        capped = true;
        checks.push({ version, status: 'not-checked', reason: 'Discovery query limit' });
        continue;
      }
      used++;
      try {
        const row = await npmMetadata(get, name, version);
        checks.push({ version, status: 'verified', url: row.url, repository: row.repository });
      } catch (error) { checks.push({ version, status: 'unavailable', reason: String(error.message).slice(0, 180) }); }
    }
    const sources = [...new Set(checks.map(check => check.repository).filter(Boolean))];
    const url = packagePage(name);
    const entry = { name, url, watch: state(url), declarations: entries, registry: checks, repositories: sources.map(url => ({ url, watch: state(url) })) };
    if (checks.some(check => check.status === 'verified')) output.push(entry);
    else unresolved.push({ ...entry, reason: 'No verified pinned package metadata' });
  }

  const docs = names.filter(file => knownDocs.test(file) && (!file.includes('/') || /^(?:docs|doc|renderer-stack)\//i.test(file))).sort((a, b) => docRank(a) - docRank(b) || a.localeCompare(b));
  const refs = new Map();
  const dependencyRepos = new Set(output.flatMap(row => row.repositories.map(repo => repo.url)));
  function remember(url, file, line, kind, reference) {
    if (fork.has(url) || dependencyRepos.has(url) || url === `https://github.com/${target.repository.toLowerCase()}`) return;
    if (!refs.has(url)) refs.set(url, { url, kind, evidence: [], watch: state(url) });
    const record = refs.get(url);
    if (record.evidence.length < 4 && !record.evidence.some(row => row.file === file && row.line === line)) record.evidence.push({ file, line, reference });
  }
  for (const file of docs.slice(0, limits.docs)) {
    let content;
    try { content = blob(file); } catch { skipped.push(file); continue; }
    for (const [index, line] of content.split(/\r?\n/).entries()) {
      for (const hit of line.matchAll(/https:\/\/(?:github\.com|(?:www\.)?moddb\.com)\/[^\s<>()\[\]"'`]+/gi)) {
        const url = hit[0].replace(/[.,;:]+$/, '');
        try {
          const source = address(url);
          remember(canonical(source), file, index + 1, source.kind, url);
        } catch {
          // Project pages help the user find a listing, but are not watchable as-is.
          const match = url.match(/^https:\/\/(?:www\.)?moddb\.com\/mods\/([\w-]+)\/?(?:[?#].*)?$/i);
          if (match) remember(`https://www.moddb.com/mods/${match[1].toLowerCase()}`, file, index + 1, 'moddb-project-reference', url);
        }
      }
    }
  }
  return {
    status: 'discovered', mode: 'suggestions-only', project: { path: cwd, ref: ref ?? 'HEAD', sha }, target,
    forkUpstreams: [...fork.values()], buildDependencies: output, unresolvedDependencies: unresolved,
    externalReferences: [...refs.values()].slice(0, limits.references).map(row => ({ ...row, ...((row.kind === 'moddb-project-reference') ? { watch: 'listing-required' } : {}) })),
    coverage: { manifests: manifests.length, docs: Math.min(docs.length, limits.docs), npmQueries: used, skipped, bounded: allManifests.length > limits.manifests || docs.length > limits.docs || capped || refs.size > limits.references }
  };
}
