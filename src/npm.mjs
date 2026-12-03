const registry = 'https://registry.npmjs.org';
const versionPattern = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
export const exactVersion = value => typeof value === 'string' && value.length <= 128 && versionPattern.test(value);
export const validPackage = value => typeof value === 'string' && value.length <= 214 && /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(value);
export const packagePage = name => `https://www.npmjs.com/package/${name}`;

export function publicResolution(value, name) {
  try {
    const u = new URL(value);
    return u.origin === registry && !u.username && !u.password && !u.search && !u.hash && decodeURIComponent(u.pathname).startsWith(`/${name}/-/`) && u.pathname.endsWith('.tgz');
  } catch { return false; }
}

export function gitHubProject(value) {
  if (typeof value !== 'string' || /[\\\u0000-\u0020]/.test(value)) return null;
  const remote = /^(?:git@github\.com:|ssh:\/\/git@github\.com\/)([^?#]+)$/i.exec(value);
  try {
    const u = new URL(remote ? `https://github.com/${remote[1]}` : value.replace(/^git\+/, '').replace(/^git:\/\//, 'https://'));
    if (u.origin !== 'https://github.com' || u.username || u.password) return null;
    const [, owner, rawRepo] = u.pathname.split('/');
    const repo = rawRepo?.replace(/\.git$/i, '');
    if (![owner, repo].every(p => typeof p === 'string' && /^[\w.-]{1,100}$/.test(p) && !/^\.{1,2}$/.test(p))) return null;
    return `https://github.com/${owner.toLowerCase()}/${repo.toLowerCase()}`;
  } catch { return null; }
}

export async function npmMetadata(get, name, selector = 'latest') {
  if (!validPackage(name) || !(selector === 'latest' || exactVersion(selector))) throw new Error('Unsupported npm package or version');
  const url = `${registry}/${encodeURIComponent(name)}/${encodeURIComponent(selector)}`;
  const response = await get(url);
  if (response.status !== 200) throw new Error(`npm registry ${response.status}; package metadata unavailable`);
  const row = JSON.parse(response.text);
  if (row?.name !== name || !exactVersion(row.version) || (selector !== 'latest' && row.version !== selector)) throw new Error('npm registry did not verify the requested package/version');
  const repository = typeof row.repository === 'string' ? row.repository : row.repository?.url;
  return { name, version: row.version, url, packageUrl: packagePage(name), repository: gitHubProject(repository), deprecated: typeof row.deprecated === 'string' && !!row.deprecated.trim() };
}

export async function npmChanges(get, source) {
  const row = await npmMetadata(get, source.package);
  return [{
    kind: 'npm-version', item: source.package, title: `${source.package} ${row.version}`, tag: row.version, updatedAt: null,
    url: `${row.packageUrl}/v/${row.version}`, repository: row.repository,
    notes: `The public npm registry latest tag points to ${row.name}@${row.version}. ${row.deprecated ? 'The registry marks this version deprecated. ' : ''}Registry metadata is not a changelog; inspect release notes or linked source before proposing work.`
  }];
}
