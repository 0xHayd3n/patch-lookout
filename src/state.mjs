import { randomUUID } from 'node:crypto';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export async function load(file) {
  try { return JSON.parse(await readFile(file, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

export async function save(file, value) {
  const tmp = `${file}.${randomUUID()}.tmp`;
  try { await writeFile(tmp, JSON.stringify(value, null, 2) + '\n', { flag: 'wx' }); await rename(tmp, file); }
  finally { await rm(tmp, { force: true }); }
}

export const deferralPath = (dir, job, evidence) => join(dir, 'deferrals', `${job}-${evidence}.json`);
export async function parked(dir, job, evidence) {
  const row = await load(deferralPath(dir, job, evidence));
  return row && !row.resumedAt ? row : null;
}
