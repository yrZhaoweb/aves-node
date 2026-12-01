interface RateLimitBucket {
  tokens: number;
  lastRefill: number;
  violations: number;
  lastViolationAt: number;
}

const DEFAULT_MAX_BUCKETS = 100_000;
const DEFAULT_VIOLATION_DECAY_MS = 60_000;

/**
 * Token-bucket rate limiter with bounded memory (LRU eviction) and decaying
 * violation tracking for WebSocket message handling.
 */
export class RateLimiter {
  private buckets = new Map<string, RateLimitBucket>();

  constructor(
    private maxTokens: number = 60,
    private refillRate: number = 10,
    private maxBuckets: number = DEFAULT_MAX_BUCKETS,
    private violationDecayMs: number = DEFAULT_VIOLATION_DECAY_MS,
  ) {}

  /**
   * Attempt to consume a token for the given key.
   * Returns true if allowed, false if rate-limited (incrementing violation counter).
   */
  consume(key: string): boolean {
    const now = Date.now();
    const existing = this.buckets.get(key);
    const bucket: RateLimitBucket = existing ?? {
      tokens: this.maxTokens,
      lastRefill: now,
      violations: 0,
      lastViolationAt: 0,
    };

    const elapsed = Math.max(0, (now - bucket.lastRefill) / 1000);
    bucket.tokens = Math.min(
      this.maxTokens,
      bucket.tokens + elapsed * this.refillRate,
    );
    bucket.lastRefill = now;

    // Decay violations only after a quiet window without rate-limit hits.
    if (
      bucket.violations > 0 &&
      this.violationDecayMs > 0 &&
      now - bucket.lastViolationAt >= this.violationDecayMs
    ) {
      bucket.violations = 0;
    }

    // Refresh insertion order for O(1) LRU eviction.
    if (existing) {
      this.buckets.delete(key);
    } else if (this.maxBuckets > 0 && this.buckets.size >= this.maxBuckets) {
      const oldestKey = this.buckets.keys().next().value;
      if (oldestKey !== undefined) {
        this.buckets.delete(oldestKey);
      }
    }

    if (bucket.tokens < 1) {
      bucket.violations += 1;
      bucket.lastViolationAt = now;
      this.buckets.set(key, bucket);
      return false;
    }

    bucket.tokens -= 1;
    this.buckets.set(key, bucket);
    return true;
  }

  getViolations(key: string): number {
    const bucket = this.buckets.get(key);
    if (!bucket) return 0;
    if (
      bucket.violations > 0 &&
      this.violationDecayMs > 0 &&
      Date.now() - bucket.lastViolationAt >= this.violationDecayMs
    ) {
      return 0;
    }
    return bucket.violations;
  }

  clear(key: string): void {
    this.buckets.delete(key);
  }

  /**
   * Remove buckets that haven't been accessed recently.
   */
  prune(olderThanMs: number = 60_000): void {
    const cutoff = Date.now() - olderThanMs;
    for (const [key, bucket] of this.buckets) {
      if (bucket.lastRefill < cutoff) {
        this.buckets.delete(key);
      }
    }
  }

  getBucketCount(): number {
    return this.buckets.size;
  }
}
