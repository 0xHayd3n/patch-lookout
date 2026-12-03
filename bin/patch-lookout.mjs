#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { execute } from '../src/lookout.mjs';

const help = `patch-lookout scan    --config <file>
patch-lookout sweep   --config <file>
patch-lookout event   --config <file> --input <trusted GitHub release payload>
patch-lookout review  --config <file> --input <ranked review> [--queue]
patch-lookout inbox   --config <file> [--all]
patch-lookout health  --config <file>
patch-lookout decide  --config <file> --feature <id> --decision <build-next|later|dismiss> --reason <text>
patch-lookout plan    --config <file>
patch-lookout prepare --config <file> [--input <related-evidence.json>]
patch-lookout deliver --config <file> --plan <plan id>
patch-lookout resume  --config <file> --plan <parked plan id>

Scan, sweep, event, and review never write to GitHub. Only deliver can push a tested
commit or write to a draft, and only for an explicitly enabled destination.
Use --state-dir <directory> to set a different local state directory.`;
try {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    config: { type: 'string' }, input: { type: 'string' }, queue: { type: 'boolean' },
    'state-dir': { type: 'string' }, plan: { type: 'string' }, all: { type: 'boolean' }, feature: { type: 'string' }, decision: { type: 'string' }, reason: { type: 'string' }, help: { type: 'boolean', short: 'h' }
  } });
  if (values.help) console.log(help);
  else {
    if (positionals.length !== 1) throw new Error(help);
    console.log(JSON.stringify(await execute(positionals[0], values), null, 2));
  }
} catch (error) {
  console.error(`patch-lookout: ${error.message}`);
  process.exitCode = 1;
}
