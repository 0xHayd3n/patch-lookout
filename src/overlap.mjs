import { gh } from './sources.mjs';

const prLimit = 12;
const disclaimer = 'Advisory exact-path overlap, not a conflict or mergeability check.';
const isSha = s => typeof s === 'string' && /^[a-f0-9]{40}$/i.test(s);
const uniq = list => [...new Set(list)];

export function candidatePaths(paths) {
  if (paths == null) return [];
  if (!Array.isArray(paths) || paths.length > 25 || paths.some(p => typeof p !== 'string' || !p.length || p.length > 512 || /[\\\u0000-\u001f]/.test(p) || p.split('/').some(part => !part || part === '.' || part === '..'))) {
    throw new Error('paths must be up to 25 exact repository-relative file names, not globs or absolute paths');
  }
  if (paths.some(p => /[*?\[\]:]/.test(p))) throw new Error('paths must be exact file names');
  return uniq(paths);
}

function filePaths(files) {
  if (!Array.isArray(files) || files.some(f => typeof f?.filename !== 'string' || !f.filename)) throw new Error('File list could not be verified');
  return new Set(files.flatMap(f => [f.filename, ...(typeof f.previous_filename === 'string' ? [f.previous_filename] : [])]));
}
const failure = e => String(e.message ?? 'File list unavailable').slice(0, 220);

export async function overlap(get, target, rows, upstream, reviewedSha) {
  const checkedAt = new Date().toISOString();
  if (!rows.some(c => c.paths.length)) return null;
  if (!target || (reviewedSha && reviewedSha !== target.sha)) return {
    status: 'unavailable', advisory: true, checkedAt, disclaimer,
    reason: target ? 'Target advanced since this review' : 'Target commit or open PR list was not available',
    candidates: rows.map(c => ({ feature: c.feature, status: c.paths.length ? 'incomplete' : 'not-assessed' }))
  };
  const prs = target.openPulls.slice(0, prLimit);
  const prFiles = [];
  let truncated = target.prsMayBeTruncated || target.openPulls.length > prLimit;
  // Bounded, read-only queries; never fetch a patch or act on a PR.
  for (const pr of prs) {
    try {
      if (!Number.isSafeInteger(pr.number) || pr.number < 1) throw new Error('Invalid pull request number');
      const files = await gh(get, target.repository, `pulls/${pr.number}/files?per_page=100`);
      const paths = filePaths(files);
      if (files.length >= 100) truncated = true;
      prFiles.push({ pr, paths, status: files.length >= 100 ? 'partial' : 'checked' });
    } catch (error) { prFiles.push({ pr, status: 'unavailable', reason: failure(error) }); }
  }
  const details = { status: 'off' };
  let upstreamFiles;
  if (upstream) {
    Object.assign(details, upstream);
    try {
      const tip = await gh(get, upstream.repository, `commits/${encodeURIComponent(upstream.ref)}`);
      if (!isSha(tip.sha)) throw new Error('Could not pin sync reference');
      const range = `${target.sha}...${upstream.repository.split('/')[0]}:${tip.sha}`;
      const delta = await gh(get, target.repository, `compare/${range}?per_page=1`);
      if (!['ahead', 'behind', 'diverged', 'identical'].includes(delta?.status) || !Number.isInteger(delta.ahead_by)) throw new Error('Sync comparison was not available');
      upstreamFiles = filePaths(delta.files);
      Object.assign(details, { status: delta.files.length >= 300 ? 'partial' : 'checked', head: tip.sha, incomingCommits: delta.ahead_by, comparedPaths: upstreamFiles.size });
    } catch (error) { Object.assign(details, { status: 'unavailable', reason: failure(error) }); }
  }
  const coverage = truncated || prFiles.some(p => p.status !== 'checked') || ['partial', 'unavailable'].includes(details.status);
  return {
    status: coverage ? 'partial' : 'checked', advisory: true, disclaimer, checkedAt,
    target: { repository: target.repository, ref: target.ref, sha: target.sha },
    pullRequests: { totalListed: target.openPulls.length, inspected: prFiles.filter(p => p.paths).length, truncated, unavailable: prFiles.filter(p => p.status === 'unavailable').map(p => ({ number: p.pr.number, reason: p.reason })) },
    upstream: details,
    candidates: rows.map(c => {
      if (!c.paths.length) return { feature: c.feature, status: 'not-assessed' };
      const matches = prFiles.filter(p => p.paths).map(({ pr, paths }) => ({ number: pr.number, title: pr.title, url: pr.url, paths: c.paths.filter(path => paths.has(path)) })).filter(p => p.paths.length);
      const incoming = c.paths.filter(path => upstreamFiles?.has(path));
      return { feature: c.feature, paths: c.paths, status: matches.length || incoming.length ? 'overlap' : coverage ? 'incomplete' : 'no-exact-match', pullRequests: matches, incoming, ...(matches.length || incoming.length ? { suggestion: 'Check whether to wait, fold into related work, or review separately.' } : {}) };
    })
  };
}
