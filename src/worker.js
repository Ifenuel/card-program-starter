/**
 * Retry worker.
 *
 * The webhook route answers 200 as soon as the event is stored, so a provider
 * never sees our failures and never retries into a storm. This worker owns
 * retries: exponential backoff, a maximum attempt count, then a dead letter
 * with the reason kept.
 */
export class RetryWorker {
  constructor({
    repo,
    processEvent,
    maxAttempts = 5,
    baseDelayMs = 1000,
    batchSize = 25,
    now = () => Date.now(),
    allowCaptureWithoutAuth = false
  }) {
    this.repo = repo;
    this.processEvent = processEvent;
    this.maxAttempts = maxAttempts;
    this.baseDelayMs = baseDelayMs;
    this.batchSize = batchSize;
    this.now = now;
    this.allowCaptureWithoutAuth = allowCaptureWithoutAuth;
  }

  tick() {
    const nowIso = new Date(this.now()).toISOString();
    const due = this.repo.dueEvents(nowIso, this.batchSize);
    const result = { examined: due.length, processed: 0, retried: 0, dead: 0 };

    for (const event of due) {
      try {
        this.processEvent({
          repo: this.repo,
          event,
          allowCaptureWithoutAuth: this.allowCaptureWithoutAuth
        });
        this.repo.markProcessed(event.id);
        result.processed += 1;
      } catch (error) {
        const attempts = event.attempts + 1;
        const message = error instanceof Error ? error.message : String(error);

        if (attempts >= this.maxAttempts) {
          this.repo.markDead(event.id, attempts, message);
          this.repo.addDeadLetter({
            eventId: event.id,
            reason: message,
            payload: event.payload
          });
          result.dead += 1;
        } else {
          const delay = this.baseDelayMs * 2 ** (attempts - 1);
          this.repo.markFailed(
            event.id,
            attempts,
            message,
            new Date(this.now() + delay).toISOString()
          );
          result.retried += 1;
        }
      }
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
  }
}
