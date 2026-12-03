/**
 * Fixed-capacity ring buffer for the order-flow tape.
 *
 * The tape keeps the most recent 5,000 aggregate trades and must never grow
 * past that: an unconditional `push`/`shift` array would allocate and memmove
 * on every trade, and a live BTCUSDT stream aggregates trades every 100 ms.
 * Here a push after a full buffer overwrites the oldest slot in place, so the
 * cost per trade stays constant and no allocation happens once the buffer is
 * warm.
 *
 * Newest-first iteration (`toArrayNewestFirst`, `forEachNewestFirst`) is what
 * the tape renders: a trading tape reads top-down from the newest print.
 */
export class RingBuffer<T> {
  private readonly items: Array<T | undefined>;
  /** Index of the oldest item while `count` > 0. */
  private start = 0;
  private count = 0;

  constructor(readonly capacity: number) {
    if (!Number.isInteger(capacity) || capacity <= 0) {
      throw new RangeError("RingBuffer capacity must be a positive integer");
    }
    this.items = new Array<T | undefined>(capacity);
  }

  get size(): number {
    return this.count;
  }

  get isFull(): boolean {
    return this.count === this.capacity;
  }

  /** Push one item, dropping the oldest when the buffer is full. */
  push(item: T): void {
    const index = (this.start + this.count) % this.capacity;
    this.items[index] = item;
    if (this.count < this.capacity) {
      this.count += 1;
    } else {
      // The buffer was full: the write above replaced the oldest slot.
      this.start = (this.start + 1) % this.capacity;
    }
  }

  /** The newest item, or undefined while the buffer is empty. */
  newest(): T | undefined {
    if (this.count === 0) return undefined;
    const index = (this.start + this.count - 1) % this.capacity;
    return this.items[index];
  }

  /** The oldest item, or undefined while the buffer is empty. */
  oldest(): T | undefined {
    return this.count === 0 ? undefined : this.items[this.start];
  }

  /** Items from newest to oldest, capped at `limit` (default: everything). */
  toArrayNewestFirst(limit = this.count): T[] {
    const out: T[] = [];
    const max = Math.min(this.count, Math.max(0, limit));
    for (let i = 0; i < max; i += 1) {
      const index = (this.start + this.count - 1 - i) % this.capacity;
      const item = this.items[index];
      if (item !== undefined) out.push(item);
    }
    return out;
  }

  forEachNewestFirst(fn: (item: T) => false | void, limit = this.count): void {
    const max = Math.min(this.count, Math.max(0, limit));
    for (let i = 0; i < max; i += 1) {
      const index = (this.start + this.count - 1 - i) % this.capacity;
      const item = this.items[index];
      if (item !== undefined && fn(item) === false) break;
    }
  }

  clear(): void {
    this.items.fill(undefined);
    this.start = 0;
    this.count = 0;
  }
}
