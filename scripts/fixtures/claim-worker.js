/**
 * Test helper: a separate OS process that claims events and handles them.
 * Used to prove the claim is atomic across processes, which one process
 * cannot prove on its own.
 *
 * usage: node scripts/fixtures/claim-worker.js <dbPath> <owner> [ok|crash] [staleMs]
 */
import { openDb } from '../../src/db.js';
import { Repo } from '../../src/repo.js';
import { processEvent } from '../../src/processor.js';

const [dbPath, owner = 'worker_test', mode = 'ok', staleArg] = process.argv.slice(2);
const repo = new Repo(openDb(dbPath));

let handled = 0;
for (;;) {
  const event = repo.claimNext({
    owner,
    nowIso: new Date().toISOString(),
    staleMs: Number(staleArg ?? 5000)
  });
  if (!event) break;

  processEvent({ repo, event, allowCaptureWithoutAuth: false });

  if (mode === 'crash') process.exit(99); // after the money write, before "done"

  repo.markProcessed(event.id);
  handled += 1;
}

process.stdout.write(String(handled));
