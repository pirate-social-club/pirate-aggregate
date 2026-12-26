// Each reader gets one early check per fixed deadline. Retries use the monotonic
// clock because the first response can expire before server time is established.
export class Renewal {
  private checked = 0;
  private early = Infinity;
  private scheduledFor = 0;
  private retryAt = Infinity;
  private delay = 750;

  reset() {
    this.checked = this.scheduledFor = 0;
    this.early = this.retryAt = Infinity;
    this.delay = 750;
  }

  schedule(time: number, deadline: number, keepEarlier = false) {
    if (keepEarlier && this.retryAt !== Infinity) return;
    if (!keepEarlier) {
      this.retryAt = Infinity;
      this.delay = 750;
    }
    if (deadline === this.checked) {
      this.early = Infinity;
      return;
    }
    const next = deadline - Math.min(5000, (deadline - time) / 2);
    // A page can extend playback without cancelling an earlier player check.
    // That check must not consume the renewal for the new deadline.
    if (keepEarlier && this.early < next) return;
    this.early = next;
    this.scheduledFor = deadline;
  }

  defer(expiredRead = false) {
    this.early = Infinity;
    this.retryAt = Math.min(this.retryAt, performance.now() + (expiredRead ? this.delay : 500));
    if (expiredRead) this.delay = Math.min(this.delay * 2, 3000);
  }

  afterExpiry(time: number, nextDeadline: number) {
    // A credit, draw or count has just gone away. If waiting 500 ms
    // would spend at least half the next grant, read again now. This
    // consumes the old timer only, leaving the next early check intact.
    this.defer();
    if (nextDeadline - time <= 1000) this.retryAt = performance.now();
  }

  due(time: number, deadline: number) {
    if (performance.now() >= this.retryAt) {
      this.retryAt = this.early = Infinity;
      return true;
    }
    if (time < this.early || time >= deadline) return false;
    this.checked = this.scheduledFor;
    this.early = Infinity;
    return true;
  }

  wake(time: number) {
    return Math.min(this.early, time + Math.max(0, this.retryAt - performance.now()));
  }
}
