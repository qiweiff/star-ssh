export const pollInterval = 60_000;
export const idleInterval = 5 * pollInterval;
const uploadDelay = 2_000;

// Activity extends the idle deadline without postponing the next poll.
export class SyncScheduler {
  private enabled = false;
  private foreground = false;
  private online = true;
  private activeAt = -Infinity;
  private checkedAt = -Infinity;
  private dirtyAt: number | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private running: Promise<void> | undefined;

  constructor(private readonly synchronize: () => Promise<void>) {}

  enable(value: boolean) {
    if (value && !this.enabled) this.checkedAt = -Infinity;
    this.enabled = value;
    this.schedule();
  }

  focus(value: boolean) {
    this.foreground = value;
    this.schedule();
  }

  network(value: boolean) {
    if (value && !this.online) this.checkedAt = -Infinity;
    this.online = value;
    this.schedule();
  }

  activity() {
    const wasIdle = Date.now() - this.activeAt >= idleInterval;
    this.activeAt = Date.now();
    if (wasIdle || !this.timer) this.schedule();
  }

  dirty() {
    this.dirtyAt ??= Date.now() + uploadDelay;
    this.schedule();
  }

  run(): Promise<void> {
    if (this.running) return this.running;
    if (!this.enabled) return Promise.resolve();
    clearTimeout(this.timer);
    this.timer = undefined;
    this.checkedAt = Date.now();
    this.dirtyAt = undefined;
    this.running = Promise.resolve()
      .then(this.synchronize)
      .finally(() => {
        this.running = undefined;
        this.schedule();
      });
    return this.running;
  }

  private schedule() {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.enabled || !this.foreground || !this.online || this.running) return;
    const now = Date.now();
    const idleAt = this.activeAt + idleInterval;
    if (now >= idleAt) return;
    const due = Math.max(now, Math.min(this.checkedAt + pollInterval, this.dirtyAt ?? Infinity));
    if (due < idleAt) {
      this.timer = setTimeout(() => {
        this.timer = undefined;
        if (Date.now() < this.activeAt + idleInterval) void this.run().catch(() => {});
      }, due - now);
    }
  }
}
