export class TokenBucket {
  constructor({ perMinute, burst }) {
    this.perMinute = perMinute;
    this.capacity = burst ?? Math.max(1, perMinute);
    this.buckets = new Map();
  }

  check(key, cost = 1) {
    const ts = Date.now();
    let bucket = this.buckets.get(key);
    if (!bucket) {
      bucket = { tokens: this.capacity, updatedAt: ts };
      this.buckets.set(key, bucket);
    }
    const elapsed = ts - bucket.updatedAt;
    bucket.tokens = Math.min(this.capacity, bucket.tokens + (elapsed * this.perMinute) / 60000);
    bucket.updatedAt = ts;
    if (bucket.tokens >= cost) {
      bucket.tokens -= cost;
      return { allowed: true, remaining: Math.floor(bucket.tokens), retryAfterMs: 0 };
    }
    const deficit = cost - bucket.tokens;
    const retryAfterMs = Math.ceil((deficit * 60000) / this.perMinute);
    return { allowed: false, remaining: 0, retryAfterMs };
  }

  prune(maxEntries = 10000) {
    if (this.buckets.size <= maxEntries) return;
    const entries = [...this.buckets.entries()].sort((a, b) => a[1].updatedAt - b[1].updatedAt);
    for (let i = 0; i < entries.length - maxEntries; i += 1) this.buckets.delete(entries[i][0]);
  }
}
