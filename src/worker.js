import crypto from 'node:crypto';

/**
 * Retry worker.
 *
 * The webhook route answers 200 as soon as the event is stored, so a provider
 * never sees our failures and never retries into a storm. This worker owns
 * retries: exponential backoff, a maximum attempt count, then a dead letter
 * with the reason kept.
 *
 * Several workers can run at once, in one process or in several. Each one takes
 * work with an atomic claim, so no event is handled twice. A claim that is older
 * than `staleMs` is taken again, which is what happens when a worker dies in the
 * middle of a job.
 *
 * `crashAfterLedger` exists for one test: it stops the process after the ledger
 * write and before the event is marked done, so the recovery path can be proven
 * rather than described.
 */
export class RetryWorker {
  constructor({
    repo,
    processEvent,
    maxAttempts = 5,
    baseDelayMs = 1000,
    batchSize = 25,
    staleMs = 30_000,
    owner = `worker_${process.pid}_${crypto.randomBytes(3).toString('hex')}`,
    now = () => Date.now(),
    allowCaptureWithoutAuth = false,
    crashAfterLedger = false
  }) {
    this.repo = repo;
    this.processEvent = processEvent;
    this.maxAttempts = maxAttempts;
    this.baseDelayMs = baseDelayMs;
    this.batchSize = batchSize;
    this.staleMs = staleMs;
    this.owner = owner;
    this.now = now;
    this.allowCaptureWithoutAuth = allowCaptureWithoutAuth;
    this.crashAfterLedger = crashAfterLedger;
    this.stopped = false;
  }

  /** Handle one claimed event. Exported so a test can call it directly. */
  handle(event) {
    try {
      this.processEvent({
        repo: this.repo,
        event,
        allowCaptureWithoutAuth: this.allowCaptureWithoutAuth
      });

      if (this.crashAfterLedger) {
        // The ledger row is written. The process dies before the event is marked
        // done. On restart the claim goes stale and the event is handled again.
        process.exit(99);
      }

      this.repo.markProcessed(event.id);
      return 'processed';
    } catch (error) {
      const attempts = event.attempts + 1;
      const message = error instanceof Error ? error.message : String(error);

      if (attempts >= this.maxAttempts) {
        this.repo.markDead(event.id, attempts, message);
        this.repo.addDeadLetter({ eventId: event.id, reason: message, payload: event.payload });
        return 'dead';
      }

      const delay = this.baseDelayMs * 2 ** (attempts - 1);
      this.repo.markFailed(
        event.id,
        attempts,
        message,
        new Date(this.now() + delay).toISOString()
      );
      return 'retried';
    }
  }

  tick() {
    const result = { examined: 0, processed: 0, retried: 0, dead: 0 };
    const nowIso = new Date(this.now()).toISOString();

    for (let i = 0; i < this.batchSize; i += 1) {
      const event = this.repo.claimNext({ owner: this.owner, nowIso, staleMs: this.staleMs });
      if (!event) break;

      result.examined += 1;
      result[this.handle(event)] += 1;
    }

    return result;
  }

  start(intervalMs = 1000) {
    this.timer = setInterval(() => {
      try {
        this.tick();
      } catch (error) {
        console.error('[worker] tick failed', error);
      }
    }, intervalMs);
    this.timer.unref?.();
    return this;
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.stopped = true;
  }
}
