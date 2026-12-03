const api = 'https://api.github.com/repos/';
const bytesLimit = 2 * 1024 * 1024;
const notesLimit = 48_000;
export const clean = value => String(value ?? '').replace(/\s+/g, ' ').trim();
const content = value => String(value ?? '').replace(/\r\n?/g, '\n').trim().slice(0, notesLimit);
const first = value => clean(String(value ?? '').split('\n')[0]);

export async function publicGet(address) {
  const url = new URL(address);
  if (url.protocol !== 'https:' || url.port || url.username || url.password || !['api.github.com', 'www.moddb.com', 'registry.npmjs.org'].includes(url.hostname)) {
    throw new Error('Source is outside the supported public hosts');
  }
  const github = url.hostname === 'api.github.com';
  const headers = github ? { accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' } : url.hostname === 'registry.npmjs.org' ? { accept: 'application/json' } : {
    accept: 'text/html', 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)'
  };
  const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
  if (github && token) headers.authorization = `Bearer ${token}`;
  const response = await fetch(url, { headers, redirect: 'error', signal: AbortSignal.timeout(15_000) });
  if (!response.ok) {
    await response.body?.cancel();
    return { status: response.status, text: '' };
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > bytesLimit) throw new Error('Response exceeds the text size limit');
    chunks.push(chunk);
  }
  return { status: response.status, text: Buffer.concat(chunks).toString('utf8') };
}

export async function gh(get, repo, route) {
  const response = await get(`${api}${repo}/${route}`);
  if (response.status !== 200) throw new Error(`GitHub ${response.status}`);
  return JSON.parse(response.text);
}

export async function targetSnapshot(get, target) {
  const [tip, open] = await Promise.all([
    gh(get, target.repository, `commits/${encodeURIComponent(target.ref)}`),
    gh(get, target.repository, `pulls?state=open&base=${encodeURIComponent(target.ref)}&per_page=100`)
  ]);
  if (!/^[a-f0-9]{40}$/i.test(tip.sha) || !Array.isArray(open)) throw new Error('Destination ref or open PRs could not be verified');
  return {
    ...target, sha: tip.sha, url: `https://github.com/${target.repository}/tree/${tip.sha}`,
    prsMayBeTruncated: open.length === 100,
    openPulls: open.map(pr => ({ number: pr.number, title: pr.title, url: pr.html_url, draft: !!pr.draft }))
  };
}

function releaseItem(source, r) {
  if (r.draft || !r.published_at || !Number.isSafeInteger(r.id) || !r.tag_name) return null;
  return {
    kind: 'release', item: String(r.id), title: clean(r.name || r.tag_name), tag: r.tag_name,
    updatedAt: r.published_at, notes: content(r.body),
    url: `https://github.com/${source.repository}/releases/tag/${encodeURIComponent(r.tag_name)}`
  };
}

export async function githubChanges(get, source, releaseId) {
  const raw = releaseId == null
    ? await gh(get, source.repository, `releases?per_page=${source.limit}`)
    : [await gh(get, source.repository, `releases/${releaseId}`)];
  if (!Array.isArray(raw)) throw new Error('Invalid release response');
  const releases = raw.map(r => releaseItem(source, r)).filter(Boolean);
  if (!source.branch || releaseId != null || !releases.length) return releases;
  const tag = releases[0].tag;
  const head = await gh(get, source.repository, `commits/${encodeURIComponent(source.branch)}`);
  if (!/^[a-f0-9]{40}$/i.test(head.sha)) throw new Error('Source branch could not be pinned');
  const range = `${encodeURIComponent(tag)}...${head.sha}`;
  const delta = await gh(get, source.repository, `compare/${range}?per_page=30`);
  if (!Array.isArray(delta.commits) || !Array.isArray(delta.files) || !Number.isSafeInteger(delta.ahead_by)) throw new Error('Invalid branch comparison');
  if (delta.ahead_by < 1) return releases;
  const notes = [
    `${delta.ahead_by} commits after ${tag} on ${source.branch}${delta.ahead_by > delta.commits.length ? ' (commit list truncated)' : ''}.`,
    ...delta.commits.map(c => `${c.sha}: ${first(c.commit?.message)}`),
    'Changed paths (up to 300):', ...delta.files.map(f => f.filename)
  ].join('\n');
  return [...releases, {
    kind: 'branch-delta', item: source.branch, title: `Unreleased changes after ${tag}`, tag,
    updatedAt: head.commit?.committer?.date || null, notes: content(notes), url: `https://github.com/${source.repository}/compare/${range}`
  }];
}

const entities = { amp: '&', lt: '<', gt: '>', nbsp: ' ', quot: '"', apos: "'", hellip: '…' };
function htmlText(html) {
  return html.replace(/<br\s*\/?>|<\/(?:p|li|div)>/gi, '\n').replace(/<[^>]+>/g, '').replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (all, key) => {
    if (key[0] !== '#') return entities[key.toLowerCase()] ?? all;
    const n = /^#x/i.test(key) ? parseInt(key.slice(2), 16) : Number(key.slice(1));
    return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : all;
  }).split('\n').map(clean).filter(Boolean).join('\n');
}

export async function moddbChanges(get, source) {
  const page = await get(source.url);
  if (page.status !== 200) throw new Error(`ModDB ${page.status}; changelog unavailable`);
  const html = page.text.replace(/<!--[\s\S]*?-->|<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, '');
  const updatedAt = html.match(/<h5>\s*(?:Updated|Added)\s*<\/h5>[\s\S]{0,500}?<time\b[^>]*\bdatetime=["']([^"']+)["']/gi)
    ?.sort((a, b) => Number(/Updated/i.test(b)) - Number(/Updated/i.test(a)))[0]?.match(/datetime=["']([^"']+)["']/i)?.[1];
  const section = html.match(/<h[2-5]\b[^>]*>\s*(?:Recap of updates|Changelog|Release notes)\s*:?\s*<\/h[2-5]>([\s\S]*?)(?=<h[1-6]\b|<hr\b|<\/article>|$)/i)?.[1];
  const notes = section && content(htmlText(section));
  if (!updatedAt || !Number.isFinite(Date.parse(updatedAt)) || !notes) throw new Error('ModDB date or public changelog missing');
  return [{
    kind: 'listing', item: source.url, title: first(htmlText(html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || 'ModDB listing')),
    updatedAt, notes, url: source.url
  }];
}
