import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { git, processResult } from './forge.mjs';

const sha = /^[a-f0-9]{40}$/;
const slug = /^[a-z0-9][a-z0-9-]{0,79}$/;
const pair = target => `${target.repository.toLowerCase()}:${target.ref}`;
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const normalized = value => String(value ?? '').replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').replace(/\s+/g, ' ').trim();
const repoName = value => value.match(/^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+\/[\w.-]+?)(?:\.git)?$/i)?.[1]?.toLowerCase();

export function checkedClone(target, checkout, label, gitImpl = git, forDelivery = false) {
  if (typeof checkout !== 'string' || !isAbsolute(checkout)) throw new Error(`${label} must be an absolute path to a dedicated target clone`);
  const cwd = resolve(checkout);
  const g = (args, at = cwd) => gitImpl(at, args);
  const remote = args => g(['-c', 'credential.helper=', '-c', 'credential.helper=!gh auth git-credential', ...args]);
  function verifyRemote() {
    const expected = target.repository.toLowerCase();
    if (repoName(g(['remote', 'get-url', 'origin'])) !== expected || (forDelivery && repoName(g(['remote', 'get-url', '--push', 'origin'])) !== expected)) throw new Error('origin does not match the authorized GitHub target');
  }
  verifyRemote();
  g(['check-ref-format', `refs/heads/${target.ref}`]);
  return { cwd, g, remote, verifyRemote };
}

function checkEnvironment(home) {
  const pass = /^(PATH|PATHEXT|SYSTEMROOT|SYSTEMDRIVE|WINDIR|COMSPEC|LANG|LC_[A-Z_]+|NUMBER_OF_PROCESSORS|PROCESSOR_ARCHITECTURE|TERM)$/i;
  return { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => pass.test(name))), HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, TEMP: home, TMP: home, TMPDIR: home, GH_CONFIG_DIR: home, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', CI: '1' };
}

export function trustedCommand(argv, timeoutMs, label) {
  if (!Array.isArray(argv) || argv.length < 1 || argv.length > 32 || argv.some(s => typeof s !== 'string' || !s.length || s.includes('\0'))) throw new Error(`${label} requires a trusted argv array`);
  if (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 1_800_000) throw new Error(`${label} timeout must be between 100 ms and 30 minutes`);
  return { argv, timeoutMs };
}

export async function checkTree(ctx, commit, fn) {
  const root = await mkdtemp(join(ctx.dir, 'checks-'));
  const workspace = join(root, 'tree');
  const home = join(root, 'home');
  let added = false;
  try {
    await mkdir(home);
    ctx.g(['worktree', 'add', '--detach', workspace, commit]);
    added = true;
    return await fn(({ argv, timeoutMs }) => {
      const result = processResult(argv[0] === 'node' ? process.execPath : argv[0], argv.slice(1), { cwd: workspace, timeout: timeoutMs, env: checkEnvironment(home) });
      const clean = ctx.g(['status', '--porcelain=v1', '--untracked-files=no'], workspace) === '' && ctx.g(['rev-parse', 'HEAD'], workspace) === commit;
      return clean ? result : { ...result, error: 'Check modified the verification commit or tracked content' };
    });
  } finally {
    if (added) ctx.g(['worktree', 'remove', '--force', workspace]);
    await rm(root, { recursive: true, force: true });
  }
}

export function configureSweep(raw) {
  if (raw?.enabled !== true) return null;
  if (typeof raw.checkout !== 'string' || !isAbsolute(raw.checkout)) throw new Error('fixSweep.checkout must be an absolute path to a dedicated target clone');
  if (!Array.isArray(raw.probes) || raw.probes.length < 1 || raw.probes.length > 16) throw new Error('fixSweep.probes requires 1–16 owner-approved checks');
  const probes = raw.probes.map(p => {
    if (!slug.test(p?.id ?? '') || typeof p.title !== 'string' || !p.title.trim() || p.title.length > 120) throw new Error('Each probe requires an id and title');
    const { argv, timeoutMs } = trustedCommand(p.argv, p.timeoutMs ?? 120_000, `Probe ${p.id}`);
    const failureText = p.failureText ?? null;
    if (failureText != null && (typeof failureText !== 'string' || normalized(failureText).length < 8 || failureText.length > 200)) throw new Error('failureText must be an unambiguous 8–200 character literal');
    return { id: p.id, title: p.title, argv, timeoutMs, failureText: failureText && normalized(failureText), digest: hash([argv, timeoutMs, failureText && normalized(failureText)]) };
  });
  if (new Set(probes.map(p => p.id)).size !== probes.length) throw new Error('Fix sweep probe ids must be unique');
  return { checkout: raw.checkout, probes };
}

export function matchingProbe(target, sweep, evidence) {
  const local = evidence?.localCheck;
  if (evidence?.kind !== 'local-check' || local?.targetKey !== pair(target) || !sha.test(local.sha ?? '') || !Number.isInteger(local.exit) || local.exit <= 0) return null;
  return sweep?.probes.find(p => p.id === local.id && p.digest === local.digest) ?? null;
}

async function probeAt(ctx, commit, probe) {
  const result = await checkTree(ctx, commit, run => run(probe));
  if (result.error || !Number.isInteger(result.code)) return { status: 'unavailable', error: result.error || 'Check did not exit normally' };
  if (result.code === 0) return { status: 'passed' };
  const output = normalized(`${result.stdout}\n${result.stderr}`);
  if (probe.failureText && !output.includes(probe.failureText)) return { status: 'unavailable', error: 'Exit did not include the configured failureText' };
  return { status: 'failed', exit: result.code, detail: probe.failureText || output.slice(0, 1200) };
}

export async function sweepChecks(dir, target, sweep, { git: gitImpl } = {}) {
  if (!sweep) throw new Error('Fix sweep is off: opt in with fixSweep.enabled=true');
  const ctx = { dir, ...checkedClone(target, sweep.checkout, 'fixSweep.checkout', gitImpl) };
  await mkdir(dir, { recursive: true });
  const branch = `refs/heads/${target.ref}`;
  const remote = () => ctx.remote(['ls-remote', '--refs', 'origin', branch]).split('\t')[0];
  const base = remote();
  if (!sha.test(base)) throw new Error('Could not pin the published destination branch for sweep');
  ctx.remote(['fetch', '--no-tags', 'origin', branch]);
  const findings = [], checks = [];
  for (const probe of sweep.probes) {
    const result = await probeAt(ctx, base, probe);
    if (result.status !== 'failed') { checks.push({ id: probe.id, ...result }); continue; }
    const again = await probeAt(ctx, base, probe);
    if (again.status !== 'failed' || again.exit !== result.exit || again.detail !== result.detail) {
      checks.push({ id: probe.id, status: 'unavailable', error: 'Failure did not reproduce in a fresh worktree' });
      continue;
    }
    checks.push({ id: probe.id, status: 'reproduced', exit: result.exit });
    findings.push({
      kind: 'local-check', item: probe.id, title: probe.title, updatedAt: null,
      url: `https://github.com/${target.repository}/tree/${base}`,
      notes: `${probe.title} failed twice with exit ${result.exit} on the published destination.\n${result.detail}`.trim(),
      localCheck: { id: probe.id, digest: probe.digest, sha: base, targetKey: pair(target), exit: result.exit, signature: hash(result.detail) }
    });
  }
  if (remote() !== base) return { status: 'held', reason: 'Destination advanced while probes ran', checks, findings: [] };
  return { status: 'swept', target: { ...target, sha: base }, checks, findings };
}

export async function verifyFix(ctx, evidence, before, candidate) {
  const probe = matchingProbe(ctx.target, ctx.sweep, evidence);
  if (!probe) return { passed: false, result: [{ group: 'reproduction', name: 'Configured local probe changed or was disabled', code: null }] };
  const { exit, signature } = evidence.localCheck;
  const baseline = await probeAt(ctx, before, probe);
  const reproduced = baseline.status === 'failed' && baseline.exit === exit && hash(baseline.detail) === signature;
  const result = [{ group: 'reproduction', name: `${probe.title} fails on starting commit`, code: reproduced ? 0 : null, ...(!reproduced ? { output: baseline.error || baseline.detail || `Probe ${baseline.status}` } : {}) }];
  if (!reproduced) return { passed: false, result };
  const proposed = await probeAt(ctx, candidate, probe);
  result.push({ group: 'regression', name: `${probe.title} passes on candidate`, code: proposed.status === 'passed' ? 0 : null, ...(proposed.status !== 'passed' ? { output: proposed.error || proposed.detail || `Probe ${proposed.status}` } : {}) });
  return { passed: proposed.status === 'passed', result };
}
