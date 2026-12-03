import { createHash } from 'node:crypto';
import { mkdir, open, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { load, save } from './state.mjs';

const choices = ['build-next', 'later', 'dismiss'];
const id = /^[a-z0-9][a-z0-9-]{0,79}$/;
const hash = value => createHash('sha256').update(value).digest('hex');
const unique = list => [...new Set(list)];
const pathFor = (dir, target) => join(dir, 'inbox', `${hash(`${target.repository.toLowerCase()}:${target.ref}`)}.json`);

async function change(dir, target, mutate) {
  const file = pathFor(dir, target);
  await mkdir(dirname(file), { recursive: true });
  let lock;
  try { lock = await open(`${file}.lock`, 'wx'); }
  catch (error) { if (error.code === 'EEXIST') return { status: 'busy', reason: 'Inbox is busy; retry when the other command finishes' }; throw error; }
  try {
    const cards = await load(file) ?? [];
    const result = mutate(cards);
    await save(file, cards);
    return result;
  } finally { await lock.close(); await rm(`${file}.lock`); }
}

// Stable feature ids and explicitly reviewed aliases carry a decision across sources.
// Titles and shared release notes are not enough to infer that two ideas are the same.
export function aliasesFor(row) {
  if (row.aliases == null) return [];
  if (!Array.isArray(row.aliases) || row.aliases.length > 8 || row.aliases.some(value => typeof value !== 'string' || !id.test(value))) throw new Error('aliases must contain up to eight stable feature ids');
  return unique(row.aliases.filter(value => value !== row.feature));
}

export async function recordInbox(dir, target, candidates) {
  if (!candidates.length) return { offered: [], suppressed: [], candidates: [] };
  return change(dir, target, cards => {
    const offered = [], suppressed = [], accepted = [];
    for (const row of candidates) {
      const keys = [row.feature, ...(row.aliases ?? [])];
      const matches = cards.filter(c => keys.some(k => k === c.feature || c.aliases.includes(k)));
      if (matches.length > 1) throw new Error('Inbox aliases match more than one card; separate the feature ids');
      let card = matches[0];
      if (!card) {
        if (row.decision === 'skip') { accepted.push(row); continue; }
        card = { feature: row.feature, aliases: [], signals: [], firstSeenAt: new Date().toISOString() };
        cards.push(card);
      }
      card.aliases = unique([...card.aliases, ...keys]).filter(k => k !== card.feature);
      card.signals = [...card.signals.filter(s => s.evidenceId !== row.evidenceId), { evidenceId: row.evidenceId, url: row.sourceUrl }].slice(-20);
      const proposal = { ...row, feature: card.feature };
      card.proposal = proposal;
      card.lastSeenAt = new Date().toISOString();
      if (['dismiss', 'later'].includes(card.choice?.decision)) {
        suppressed.push({ feature: card.feature, decision: card.choice.decision, reason: card.choice.reason });
        // A human veto also prevents a queued-but-not-started entry from planning.
      } else {
        accepted.push(proposal);
        if (row.decision !== 'skip') offered.push(card.feature);
      }
    }
    const first = new Set(cards.filter(c => c.choice?.decision === 'build-next').map(c => c.feature));
    return { offered: unique(offered), suppressed: [...new Map(suppressed.map(s => [s.feature, s])).values()], candidates: accepted.sort((a, b) => Number(first.has(b.feature)) - Number(first.has(a.feature))) };
  });
}

export async function inbox(dir, target, { all = false } = {}) {
  const rows = await load(pathFor(dir, target)) ?? [];
  const counts = { pending: 0, 'build-next': 0, later: 0, dismiss: 0 };
  for (const row of rows) counts[row.choice?.decision ?? 'pending']++;
  const priority = row => row.choice?.decision === 'build-next' ? 0 : 1;
  return {
    status: 'inbox', counts,
    cards: rows.filter(row => all || (!['dismiss', 'later'].includes(row.choice?.decision) && row.proposal.decision !== 'skip'))
      .sort((a, b) => priority(a) - priority(b) || b.lastSeenAt.localeCompare(a.lastSeenAt) || a.proposal.rank - b.proposal.rank)
  };
}

export async function inboxChoices(dir, target) {
  const cards = await load(pathFor(dir, target)) ?? [];
  return new Map(cards.filter(c => c.choice).flatMap(c => [c.feature, ...c.aliases].map(key => [key, c.choice])));
}

export const veto = choice => ['later', 'dismiss'].includes(choice?.decision);

export async function decide(dir, target, { feature, decision, reason }) {
  if (typeof feature !== 'string' || !id.test(feature) || !choices.includes(decision) || typeof reason !== 'string' || !reason.trim() || reason.length > 1500) throw new Error('Use --feature, --decision build-next|later|dismiss, and --reason');
  return change(dir, target, cards => {
    const card = cards.find(c => c.feature === feature || c.aliases.includes(feature));
    if (!card) throw new Error('No inbox card has that feature id');
    card.choice = { decision, reason: reason.trim(), at: new Date().toISOString() };
    return { status: 'decided', feature: card.feature, choice: card.choice, scope: 'local-only' };
  });
}