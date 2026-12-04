interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

// キャッシュの管理。有効期限つきで値を保持し、期限切れは読み取りで捨てる。
export class Cache<T> {
  private readonly entries = new Map<string, CacheEntry<T>>();

  set(key: string, value: T, ttlSeconds: number, now = Date.now()): void {
    this.entries.set(key, { value, expiresAt: now + ttlSeconds * 1000 });
  }

  get(key: string, now = Date.now()): T | null {
    const entry = this.entries.get(key);
    if (!entry) return null;
    if (now > entry.expiresAt) {
      this.entries.delete(key);
      return null;
    }
    return entry.value;
  }

  invalidate(key: string): void {
    this.entries.delete(key);
  }
}
