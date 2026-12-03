import { spawnSync } from 'node:child_process';

export function processResult(command, args, { cwd, input, env, timeout = 45_000 } = {}) {
  const r = spawnSync(command, args, { cwd, input, env, timeout, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024, windowsHide: true });
  return { code: r.status, stdout: r.stdout || '', stderr: r.stderr || '', error: r.error?.code || null };
}

export function git(port, args, options) {
  const r = processResult('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd: port, ...options });
  if (r.code !== 0) throw new Error(`git ${args[0]} failed${r.error ? ` (${r.error})` : ''}: ${r.stderr.trim().slice(0, 350)}`);
  return r.stdout.trim();
}

export function githubForge(repo) {
  const root = `repos/${repo}`;
  const owner = repo.split('/')[0];
  function api(path, method = 'GET', data) {
    const args = ['api', '--hostname', 'github.com', '--method', method, path];
    if (data) args.push('--input', '-');
    const r = processResult('gh', args, { input: data && JSON.stringify(data), env: { ...process.env, GH_PROMPT_DISABLED: '1' } });
    if (r.code !== 0) throw new Error(`GitHub ${method} failed${r.error ? ` (${r.error})` : ''}: ${r.stderr.trim().slice(0, 350)}`);
    return JSON.parse(r.stdout);
  }
  const terms = (ref, state, branch) => `base=${encodeURIComponent(ref)}&state=${state}&per_page=100${branch ? `&head=${encodeURIComponent(`${owner}:${branch}`)}` : ''}`;
  return {
    viewer: () => api('user').login,
    open: ref => api(`${root}/pulls?${terms(ref, 'open')}`),
    history: (ref, branch) => api(`${root}/pulls?${terms(ref, 'all', branch)}`).map(pr => api(`${root}/pulls/${pr.number}`)),
    create: data => api(`${root}/pulls`, 'POST', data),
    receipt(number, marker, body) {
      const route = `${root}/issues/${number}/comments`;
      // A bounded read. If the latest page is full of newer comments, hold receipt posting.
      const comments = api(`${route}?sort=created&direction=desc&per_page=100`);
      if (comments.some(c => String(c.body).includes(marker))) return;
      if (comments.length === 100) throw new Error('PR receipt lookup is truncated; inspect comments before retrying');
      api(route, 'POST', { body });
    }
  };
}
