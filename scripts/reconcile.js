/**
 * Reconciliation, runnable on a schedule.
 *
 *   npm run reconcile                  reads ./data/provider-rows.json
 *   npm run reconcile -- path/to.json  reads another file
 *
 * The input is the canonical state — the rows you export from Data Share or
 * Reports. The ledger is what we recorded from notifications. This compares
 * the two and writes:
 *   ./data/reconciliation-report.json
 *   ./data/reconciliation-report.csv
 *
 * Exit code 1 when there is any difference, so a cron job or CI step fails and
 * someone is told. Exit code 0 when the books agree.
 *
 * Row shape, on both sides:
 *   { eventId, kind, cardId, amount, currency }
 * kind is one of: authorization, capture, refund, reversal.
 */
import fs from 'node:fs';
import path from 'node:path';
import { openDb } from '../src/db.js';
import { Repo } from '../src/repo.js';
import { reconcile, toCsv } from '../src/reconcile.js';

const inputPath = process.argv[2] ?? './data/provider-rows.json';
const dbPath = process.env.DB_PATH ?? './data/app.db';
const outDir = process.env.OUT_DIR ?? './data';
fs.mkdirSync(outDir, { recursive: true });
const outJson = path.join(outDir, 'reconciliation-report.json');
const outCsv = path.join(outDir, 'reconciliation-report.csv');

if (!fs.existsSync(inputPath)) {
  console.error(`No provider rows at ${inputPath}.`);
  console.error('Export the rows from Data Share or Reports, then run again.');
  process.exit(2);
}
