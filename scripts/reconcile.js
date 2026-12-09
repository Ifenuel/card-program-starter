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

let parsed;
try {
  parsed = JSON.parse(fs.readFileSync(inputPath, 'utf8'));
} catch (error) {
  console.error(`Cannot read ${inputPath}: ${error.message}`);
  process.exit(2);
}

const provider = Array.isArray(parsed) ? parsed : parsed.rows;
if (!Array.isArray(provider)) {
  console.error('The file must hold an array of rows, or an object with a rows array.');
  process.exit(2);
}

const repo = new Repo(openDb(dbPath));
const ledger = repo.listLedger();

const report = reconcile({ ledger, provider });

fs.writeFileSync(outJson, JSON.stringify(report, null, 2));
fs.writeFileSync(outCsv, toCsv(report));

const { summary } = report;
console.log(JSON.stringify(summary, null, 2));

// Name every difference on stdout, so a log holds the names, not just a count.
for (const r of report.missingInLedger) {
  console.log(`missing_in_ledger  ${r.eventId} ${r.kind} ${r.amount} ${r.currency ?? ''}`);
}
for (const r of report.missingAtProvider) {
  console.log(`missing_at_provider ${r.eventId} ${r.kind} ${r.amount} ${r.currency ?? ''}`);
}
for (const r of report.amountMismatch) {
  console.log(
    `amount_mismatch    ${r.eventId} ${r.kind} ledger=${r.ledgerAmount} provider=${r.providerAmount} difference=${r.difference}`
  );
}

console.log(`Report: ${outJson}`);
console.log(`CSV:    ${outCsv}`);

const differences =
  summary.missingInLedger + summary.missingAtProvider + summary.amountMismatch;

if (differences > 0) {
  console.error(`${differences} difference(s). Someone must look at these.`);
  process.exit(1);
}

console.log('No differences.');
