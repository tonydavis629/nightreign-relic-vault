// Remembers what each combo search found, in this browser, across visits. A search is keyed by its whole input (the
// relics it may use, the vessels, what it scores and how), so a result is reused only for exactly the same search:
// a new relic or a changed build searches again, and only the searches it changes. Oldest dropped first.
import { ENGINE_VERSION } from "./combo-core.js";

const PREFIX = "relicvault:search:";
const INDEX = "relicvault:searches";
const MAX = 250;

/** 53-bit string hash (cyrb53). */
function hash(str, seed = 0) {
  let h1 = 0xdeadbeef ^ seed, h2 = 0x41c6ce57 ^ seed;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

/** The key for a search input: engine version, hash and length of the input. */
export function searchKey(input) {
  const text = JSON.stringify(input);
  return `${ENGINE_VERSION}-${hash(text)}-${hash(text, 7)}-${text.length}`;
}

const memory = new Map();
const read = (key) => {
  if (memory.has(key)) return memory.get(key);
  try {
    const raw = localStorage.getItem(PREFIX + key);
    const value = raw ? JSON.parse(raw) : null;
    if (value) memory.set(key, value);
    return value;
  } catch {
    return null;
  }
};
function write(key, value) {
  memory.set(key, value);
  try {
    const index = (JSON.parse(localStorage.getItem(INDEX) ?? "[]")).filter((k) => k !== key);
    index.push(key);
    while (index.length > MAX) localStorage.removeItem(PREFIX + index.shift());
    localStorage.setItem(PREFIX + key, JSON.stringify(value));
    localStorage.setItem(INDEX, JSON.stringify(index));
  } catch {
    // storage full or unavailable: this visit still remembers it
  }
}

/**
 * Runs `search(input)` unless the same search was done before. Resolves like the search, plus `cached: true` when it
 * was remembered (its `ms` is the time it took then).
 */
export async function cachedSearch(input, search) {
  const key = searchKey(input);
  const hit = read(key);
  if (hit) return { ...hit, cached: true };
  const res = await search(input);
  if (!res.workerError || res.combinations?.length) write(key, { combinations: res.combinations, checked: res.checked, ms: res.ms });
  return res;
}
