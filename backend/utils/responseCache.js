/**
 * Lightweight In-Memory TTL Cache for Read-Only WMS & AI Endpoints.
 * Automatically invalidated on any successful mutating API request.
 */

const STORE = new Map();
const MAX_KEYS = 200;

async function getOrSet(key, ttlMs, loader) {
  const now = Date.now();
  const cached = STORE.get(key);
  if (cached && cached.expiresAt > now) {
    return cached.value;
  }

  const value = await loader();
  if (STORE.size >= MAX_KEYS) {
    const oldestKey = STORE.keys().next().value;
    if (oldestKey) STORE.delete(oldestKey);
  }
  STORE.set(key, { value, expiresAt: now + ttlMs });
  return value;
}

function clearAll() {
  STORE.clear();
}

function size() {
  return STORE.size;
}

module.exports = { getOrSet, clearAll, size };
