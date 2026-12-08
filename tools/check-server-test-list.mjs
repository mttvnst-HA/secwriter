// Guard for the hand-maintained file list in package.json's `test:server`.
//
// `node --test` is given explicit files (not a glob) so the Azurite
// integration suite stays out of the default run, and Vitest excludes
// `server/**`. A new server test file that nobody adds to the list is
// therefore never executed anywhere — which is how logger.test.mjs and
// shared-type-stringify.test.mjs went unrun in CI. This script fails when a
// server test file on disk is missing from the list, or the list names a
// file that no longer exists.
//
// Runs as the first half of `npm run test:server`.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Suites that deliberately run elsewhere (need an external service).
const EXCLUDED = new Set([
  'server/__tests__/storage-azure.integration.test.mjs', // npm run test:azure:integration
]);

const TEST_FILE = /\.test\.(mjs|cjs|js)$/;

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name.startsWith('collab-db')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (TEST_FILE.test(entry.name)) out.push(path.relative(root, full).split(path.sep).join('/'));
  }
  return out;
}

const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const listed = new Set(pkg.scripts['test:server'].split(/\s+/).filter((t) => TEST_FILE.test(t)));
const onDisk = walk(path.join(root, 'server')).filter((f) => !EXCLUDED.has(f));

const unlisted = onDisk.filter((f) => !listed.has(f));
const missing = [...listed].filter((f) => !fs.existsSync(path.join(root, f)));

if (unlisted.length || missing.length) {
  for (const f of unlisted) console.error(`NOT RUN: ${f} is not in package.json "test:server"`);
  for (const f of missing) console.error(`MISSING: "test:server" names ${f}, which does not exist`);
  console.error('Fix the "test:server" file list in package.json (or add to EXCLUDED in tools/check-server-test-list.mjs).');
  process.exit(1);
}
console.log(`test:server list OK (${listed.size} files)`);
