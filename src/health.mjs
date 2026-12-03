import { createHash } from 'node:crypto';
import { mkdir, open, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { load, save } from './state.mjs';

export const sourceIdentity = source => [source.kind, source.id, source.repository?.toLowerCase() ?? source.package ?? source.url].join(':');
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const fileFor = (dir, target, source) => join(dir, 'health', `${hash([target.repository.toLowerCase(), target.ref, sourceIdentity(source)])}.json`);
const expose = ({ fingerprint, ...visible }) => visible;

export async function health(dir, target, sources) {
  return { status: 'source-health', sources: await Promise.all(sources.map(async source => ({ id: source.id, ...expose(await load(fileFor(dir, target, source)) ?? { status: 'never-checked' }) }))) };
}

// Only complete polls affect the streak. Event-scoped fetches and failed destination lookups
// are not measurements of the whole source. A lock keeps parallel polls from losing a streak.
export async function observe(dir, target, source, observation) {
  const file = fileFor(dir, target, source);
  await mkdir(dirname(file), { recursive: true });
  let lock;
  try { lock = await open(`${file}.lock`, 'wx'); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    return { status: 'not-recorded', reason: 'Concurrent poll; source health was not updated' };
  }
  try {
    const prior = await load(file) ?? {};
    const lastAttempt = new Date().toISOString();
    let record, notice;
    if (observation.reason != null) {
      const consecutiveFailures = (prior.consecutiveFailures ?? 0) + 1;
      if (consecutiveFailures === 2) notice = 'repeated-failure';
      record = { status: 'failed', lastAttempt, lastSuccess: prior.lastSuccess ?? null, fingerprint: prior.fingerprint ?? null, consecutiveFailures, reason: observation.reason };
    } else {
      const fingerprint = hash([...new Set(observation.ids)].sort());
      const status = !prior.fingerprint ? 'baseline' : fingerprint === prior.fingerprint ? 'unchanged' : 'changed';
      if (prior.consecutiveFailures >= 2) notice = 'recovered';
      record = { status, lastAttempt, lastSuccess: lastAttempt, fingerprint, consecutiveFailures: 0 };
    }
    if (notice) record.lastNotice = { notice, at: lastAttempt };
    else if (prior.lastNotice) record.lastNotice = prior.lastNotice;
    await save(file, record);
    return { ...expose(record), ...(notice ? { notice } : {}) };
  } finally { await lock.close(); await rm(`${file}.lock`); }
}
