#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { execute } from '../src/scout.mjs';

const help = `upstream-scout scan   --config <file>
upstream-scout event  --config <file> --input <trusted GitHub release payload>
upstream-scout review  --config <file> --input <ranked review> [--queue]
upstream-scout plan    --config <file>
upstream-scout prepare --config <file> [--input <related-evidence.json>]
upstream-scout deliver --config <file> --plan <plan id>

Scan, event, and review never write to GitHub. Only deliver can push a tested
commit or write to a draft, and only for an explicitly enabled destination.
Use --state-dir <directory> to set a different local state directory.`;
try {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    config: { type: 'string' }, input: { type: 'string' }, queue: { type: 'boolean' },
    'state-dir': { type: 'string' }, plan: { type: 'string' }, help: { type: 'boolean', short: 'h' }
  } });
  if (values.help) console.log(help);
  else {
    if (positionals.length !== 1) throw new Error(help);
    console.log(JSON.stringify(await execute(positionals[0], values), null, 2));
  }
} catch (error) {
  console.error(`upstream-scout: ${error.message}`);
  process.exitCode = 1;
}
