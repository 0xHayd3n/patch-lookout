#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { execute } from '../src/scout.mjs';

const help = `upstream-scout scan   --config <file>
upstream-scout event  --config <file> --input <trusted GitHub release payload>
upstream-scout review --config <file> --input <ranked review> [--queue]

Read-only network checks; --queue writes at most one local job, never a PR.
Use --state-dir <directory> to set a different local state directory.`;
try {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    config: { type: 'string' }, input: { type: 'string' }, queue: { type: 'boolean' },
    'state-dir': { type: 'string' }, help: { type: 'boolean', short: 'h' }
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
