// Each reader gets one early check per fixed deadline. Retries use the monotonic
// clock because the first response can expire before server time is established.
export class Renewal {
  private checked = 0;
  private early = Infinity;
  private scheduledFor = 0;
  private retryAt = Infinity;
  private delay = 750;
  private expedited = false;

  reset() {
    this.checked = this.scheduledFor = 0;
    this.early = this.retryAt = Infinity;
    this.delay = 750;
    this.expedited = false;
  }

  schedule(time: number, deadline: number, keepEarlier = false) {
    if (keepEarlier && this.retryAt !== Infinity) return;
    if (!keepEarlier) {
      this.retryAt = Infinity;
      this.delay = 750;
      this.expedited = false;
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

  due(time: number, deadline: number) {
    if (time >= deadline) return false;
    if (this.retryAt !== Infinity) {
      // Use the remaining grant at dispatch. Another response may have
      // shortened it during backoff, or a credit may have expired in flight.
      const tick = performance.now();
      const half = (deadline - time) / 2;
      if (this.retryAt - tick >= half) {
        // Allow one immediate retry between successful reads. Repeated
        // stale answers still leave a gap, even at the end of a grant.
        if (!this.expedited) {
          this.expedited = true;
          this.retryAt = tick;
        } else {
          this.retryAt = Math.min(this.retryAt, tick + Math.max(100, half));
        }
      }
      if (tick < this.retryAt) return false;
      this.retryAt = this.early = Infinity;
      return true;
    }
    if (time < this.early) return false;
    this.checked = this.scheduledFor;
    this.early = Infinity;
    return true;
  }

  wake(time: number) {
    return Math.min(this.early, time + Math.max(0, this.retryAt - performance.now()));
  }
}
