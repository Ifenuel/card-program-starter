# card-program-starter

I built this after reading Highnote's docs. The docs are good. But they tell you, in plain words, to build four things yourself before you take a card live. So I built them, tested them, and wrote down every choice.

## The problem I found

Their examples repo says this about its own code:

> "These examples are illustrative only... they are not production-ready and are not intended as templates to fork."

And the notification docs say this to every team that integrates:

> "Webhook endpoints may receive duplicate events... you should implement idempotent event handling."
> "Set up your event handler to use an asynchronous queue."
> "Webhook notifications can arrive out of order... Do not use webhook arrival order to drive money movement."
> "If a notification fails all attempts, we will disable the webhook target."

Read those four together. A team has to build a verified intake, an idempotent log, a queue with retries, and a way to check the numbers. If they do not, their webhook gets switched off and their books stop matching. Every customer writes the same four things, alone, after the examples stop.

That is the gap I worked on. It is not a fault in their platform. It is just the next step, and nobody publishes it.

## What I did about it

I wrote a small Node service that does each of the four things, plus a page that shows me what it is doing.

| What the docs ask for | What I wrote | File |
|---|---|---|
| Check the signature on the raw body | HMAC-SHA256 over the exact bytes, a comma-separated list of signatures, timing-safe compare, and a rotation window so two keys work during a change | `src/signature.js` |
| Know the event is fresh | Timestamp from `extensions.signatureTimestamp`, 15-minute window, stale and future payloads refused | `src/signature.js` |
| Survive a duplicate delivery | One row per event id, and a second delivery changes nothing but still answers 200 | `src/server.js`, `src/db.js` |
| Never post money twice | The ledger key is `(event_id, kind)`, so a retry cannot write the same row twice | `src/db.js` |
| Never lose a failure | Store the event, answer 200, process it, and let a worker retry with backoff | `src/worker.js` |
| Never guess | Unknown shapes and broken money rules stop, keep their reason, and wait for a person | `src/processor.js` |
| Stay switched on | Activation and test pings answer at once, so the target reaches `ACTIVE` | `src/processor.js` |
| Check the numbers | Compare my ledger with the provider rows and name every difference | `src/reconcile.js` |
| Do it daily, not by hand | `npm run reconcile` writes a report and a CSV, and exits 1 when anything differs | `scripts/reconcile.js` |
| See the state | One page: counts, recent events, the reason for each stop, a replay button | `src/ops.js` |

## What it fixes in practice

- A duplicate notification cannot move money twice. A test sends the same event ten times and checks for one ledger row.
- A bug in my handler cannot switch the webhook off. Every signed request gets a 2xx, because the retry loop is mine, not theirs.
- A payload I do not understand cannot get into the books. It parks with a name like `unmapped_amount_path`, and the event is kept.
- A reversal after a clearing is not a hold release. When `settlementImpact` is true I book it as a refund, which is what their schema says that flag means.
- A difference in the books has a name, a row, and an exit code, so a cron job can shout about it.

## Run it

```
npm install
npm run seed     # 13 notifications, 4 of them meant to fail
npm start        # http://localhost:3000/ops
npm test         # 31 tests
npm run bench    # the two numbers below
npm run e2e      # 23 checks against a real server over HTTP
```

## What I measured

I measured on one machine: Node 24.22.1, SQLite through `node:sqlite`, one process, no tuning. These are local numbers, not production numbers.

```
duplicate delivery   1,000 events, 5,000 deliveries
  duplicates accepted : 5,000
  ledger rows         : 1,000
  double postings     : 0

intake throughput   5,000 unique events
  rate              : 39,275 events per second
```

The seed leaves the demo in a known state, with four things parked on purpose:

```
Ledger rows: 8
Needs review:
  evt_c1: refund_exceeds_captured
  evt_d2: capture_exceeds_authorization
  evt_e1: invalid_amount
  evt_h1: unmapped_amount_path
Reconciliation: matched 7, missingInLedger 1, amountMismatch 1, netDifference -100
```

A reconciliation report that always says "all good" proves nothing. So the seed plants two differences and the report has to find them.

## What I checked

`npm run e2e` starts the real server and talks to it over HTTP. It covers 23 things, including:

- a signed authorization is stored once, and a repeat delivery changes nothing
- a clearing is accepted, and a reversal with settlement impact becomes a refund
- a clearing with no authorization is queued, retried, and ends in the review queue with its reason
- a bad signature, a stale payload, and a broken JSON body are all refused and nothing is written
- the old key still works inside the rotation window, and a header with two signatures is accepted
- the server restarts and the events are still there
- the ledger totals are exactly right, and a refused event wrote no row
- `npm run reconcile` exits 0 on a clean day, 1 on a difference, and 2 when the export file is missing

The worker has its own tests, because the hard part is not the retry. It is what happens when two workers want the same event, or when one dies holding it.

- **Two connections, one row.** Two database connections ask for work at the same moment. They never get the same event. The claim is one `UPDATE ... RETURNING` statement, which SQLite runs as a unit.
- **Four processes, 120 events.** Four separate Node processes share one database file and drain the queue. All 120 events are handled exactly once, 120 ledger rows exist, and the sum is exact.
- **A dead worker.** A claim that is older than 30 seconds is taken again. Until then, nobody else may take it.
- **A crash between the money and the ack.** A test process writes the ledger row and kills itself before marking the event done. On restart the claim is stale, the event runs again, and the ledger still has one row, because the ledger key is `(event_id, kind)`.

`GET /metrics` returns the counts in the plain text a scraper expects, including the age of the oldest event that has not settled. That is the one number to alert on.

## The part I got wrong, and how I found it

I read the published GraphQL schema after my first version worked. It says a payment event carries the card as `cardId`. My code was reading `paymentCard.id`. No payment event has that field, so every live event would have parked with `unmapped_card_id_path`. The tests passed, because my own mock used my wrong field name. The schema is the source of truth, not my mock.

The same schema says `Amount.value` is an integer in minor units: `1099` is $10.99 for US dollars, and ¥1099 for yen. So I store the integer and the currency together, and I do not call it cents.

## What is real, and what I could not do yet

Real and running: the service, the signature check, the timestamp window, idempotency at two levels, the retry worker, the review queue, the ledger rules, reconciliation, the CSV, the page, the metrics endpoint, 31 tests and 23 end-to-end checks. Also real: several worker processes on one database, and a crash between the money write and the acknowledgement that leaves no double posting.

Not done: I never had a sandbox key, so no real delivery has hit this code. That is not for lack of trying. Highnote has no public sign-up for a developer: the link on their site opens a sign-in form, and a new email is refused as a wrong password. An account has to come from their team. I asked for a test account, and until one arrives I cannot confirm the live payload.

The delivery adds `extensions.signatureTimestamp`; that field is in the notification docs, not in the schema type. If a field path is still wrong, the service parks the event with a name instead of writing a wrong number, so a first sandbox run shows me a list, not a mess.

When I get a test key, the first job is one real authorization to one real clearing, and I will write down what the payload actually looked like.

## Choices you could argue with

I answer 200 before the work is done. That keeps the webhook target alive, but it also means a processing bug is invisible to Highnote. The page and the queue are how I see it instead.

I use SQLite. It means you can run this with one command and no database server. Every query sits in `src/repo.js`, so moving to Postgres means replacing one file.

I retry inside the process, not on a queue server. Several processes can share one database safely, and a claim left by a dead one is taken again, but the schedule still lives in the process. A real queue would separate that, and the worker interface is small on purpose so it can move.

I refuse instead of guessing. A wrong amount in a ledger is worse than a stopped event, because the stopped event is visible and the wrong amount is not.

## Where things are

```
src/db.js             schema and connection
src/repo.js           every SQL statement
src/signature.js      signature list, rotation window, payload timestamp
src/processor.js      event name to ledger effects, and the money rules
src/worker.js         backoff, max attempts, dead letters
src/reconcile.js      difference report and CSV
src/ops.js            the page
src/server.js         routes, wiring, shutdown
scripts/seed.js       demo data, four planted failures
scripts/bench.js      the two numbers above
scripts/e2e.js        23 checks over HTTP
scripts/reconcile.js  the daily comparison
scripts/fixtures/claim-worker.js  a second process, for the claim tests
```

## Next

1. One sandbox delivery, to confirm the header and the field paths. Blocked on an account, not on code.
2. Postgres behind `src/repo.js`, so more than one machine can run the worker.
3. Declines, disputes, chargebacks and adjustments.
4. Alerting on a dead letter and on the age of the oldest unsettled event, so nobody has to remember the page.

MIT licence.
