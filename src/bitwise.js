'use strict';
/**
 * bitwise.js — the bit-level primitives the whole system is built on.
 *
 * Three tools live here:
 *   1. Flag helpers  — 32-bit masks for states (ballot state, account state, presence).
 *   2. BitMask       — arbitrary-width mask (BigInt) used for "which positions has this
 *                      student already voted for?". One bit per position, so duplicate-vote
 *                      detection is a single AND, and there is no way to vote twice without
 *                      the bit already being set.
 *   3. BitSet/Bloom  — a fixed-width bit array used as a Bloom filter to screen duplicate
 *                      student IDs / emails in O(1) before touching the database.
 *
 * Everything is deliberately explicit (<<, |, &, ~, ^) rather than hidden behind booleans:
 * the integrity rules of this system ARE the bit operations.
 */

/* ------------------------------------------------------------------ *
 * 1. 32-bit flag helpers
 * ------------------------------------------------------------------ */

/** Is every bit of `flag` present in `mask`?  mask & flag === flag */
function has(mask, flag) {
  return ((mask | 0) & (flag | 0)) === (flag | 0);
}

/** Is ANY bit of `flag` present in `mask`? */
function hasAny(mask, flag) {
  return (((mask | 0) & (flag | 0)) | 0) !== 0;
}

/** Turn bits on:  mask | flag */
function add(mask, flag) {
  return ((mask | 0) | (flag | 0)) >>> 0;
}

/** Turn bits off: mask & ~flag */
function remove(mask, flag) {
  return ((mask | 0) & ~(flag | 0)) >>> 0;
}

/** Flip bits: mask ^ flag */
function toggle(mask, flag) {
  return ((mask | 0) ^ (flag | 0)) >>> 0;
}

/** Set/clear depending on a boolean, without branching on the caller side. */
function set(mask, flag, on) {
  return on ? add(mask, flag) : remove(mask, flag);
}

/** Hamming weight (population count) of a 32-bit integer — SWAR algorithm. */
function popcount32(v) {
  v = v | 0;
  v = v - ((v >>> 1) & 0x55555555);
  v = (v & 0x33333333) + ((v >>> 2) & 0x33333333);
  v = (v + (v >>> 4)) & 0x0f0f0f0f;
  return ((v * 0x01010101) >>> 24) & 0x3f;
}

/** Index of the lowest set bit, or -1. */
function lowestBit(mask) {
  mask = mask | 0;
  if (mask === 0) return -1;
  return popcount32((mask & -mask) - 1);
}

/**
 * Human-readable breakdown of a mask.
 * dict = { OPEN: 1, PAUSED: 2, ... }  ->  ['OPEN','PAUSED']
 */
function describe(mask, dict) {
  const out = [];
  for (const [name, bit] of Object.entries(dict)) {
    if (typeof bit === 'number' && bit !== 0 && has(mask, bit)) out.push(name);
  }
  return out;
}

/** Render a mask as binary for logs / the admin UI: 0b0000_1011 */
function toBinary(mask, width = 8) {
  const s = ((mask | 0) >>> 0).toString(2).padStart(width, '0');
  return '0b' + (s.match(/.{1,4}/g) || [s]).join('_');
}

/* ------------------------------------------------------------------ *
 * 2. BitMask — arbitrary width, backed by BigInt
 * ------------------------------------------------------------------ */

const HEX = /^[0-9a-fA-F]*$/;

class BitMask {
  /** @param {bigint|string|number} [value] hex string, bigint, or number */
  constructor(value = 0n) {
    this.value = BitMask.coerce(value);
  }

  static coerce(value) {
    if (typeof value === 'bigint') return value < 0n ? 0n : value;
    if (typeof value === 'number') return BigInt(Math.max(0, Math.trunc(value)));
    if (typeof value === 'string') {
      const raw = value.trim().replace(/^0x/i, '');
      if (raw === '') return 0n;
      if (!HEX.test(raw)) return 0n;
      return BigInt('0x' + raw);
    }
    return 0n;
  }

  static fromHex(hex) {
    return new BitMask(hex);
  }

  /** Build a mask from a list of bit indexes: [0,3,4] -> 0b11001 */
  static fromBits(bits) {
    let v = 0n;
    for (const b of bits) {
      if (b >= 0) v |= 1n << BigInt(b);
    }
    return new BitMask(v);
  }

  clone() {
    return new BitMask(this.value);
  }

  /** Is bit `index` set?  (value >> index) & 1 */
  test(index) {
    if (index < 0) return false;
    return ((this.value >> BigInt(index)) & 1n) === 1n;
  }

  /** value |= 1 << index */
  setBit(index) {
    if (index >= 0) this.value |= 1n << BigInt(index);
    return this;
  }

  /** value &= ~(1 << index) */
  clearBit(index) {
    if (index >= 0) this.value &= ~(1n << BigInt(index));
    return this;
  }

  /** value ^= 1 << index */
  toggleBit(index) {
    if (index >= 0) this.value ^= 1n << BigInt(index);
    return this;
  }

  or(other) {
    return new BitMask(this.value | BitMask.coerce(other.value ?? other));
  }

  and(other) {
    return new BitMask(this.value & BitMask.coerce(other.value ?? other));
  }

  xor(other) {
    return new BitMask(this.value ^ BitMask.coerce(other.value ?? other));
  }

  /** Bits in this mask that are NOT in `other`:  this & ~other */
  without(other) {
    return new BitMask(this.value & ~BitMask.coerce(other.value ?? other));
  }

  /** Do the two masks share any bit? Used for duplicate-vote detection. */
  intersects(other) {
    return (this.value & BitMask.coerce(other.value ?? other)) !== 0n;
  }

  /** Does this mask contain every bit of `other`? Used for "ballot complete?". */
  contains(other) {
    const o = BitMask.coerce(other.value ?? other);
    return (this.value & o) === o;
  }

  isEmpty() {
    return this.value === 0n;
  }

  /** Population count over a BigInt. */
  count() {
    let v = this.value;
    let n = 0;
    while (v) {
      v &= v - 1n; // clear the lowest set bit
      n++;
    }
    return n;
  }

  /** Which bit indexes are set? */
  bits() {
    const out = [];
    let v = this.value;
    let i = 0;
    while (v) {
      if (v & 1n) out.push(i);
      v >>= 1n;
      i++;
    }
    return out;
  }

  /** Zero-padded hex, the storage format in SQLite (TEXT). */
  toHex() {
    const s = this.value.toString(16);
    return s.length % 2 ? '0' + s : s || '00';
  }

  toBinary() {
    return '0b' + this.value.toString(2);
  }

  toString() {
    return this.toHex();
  }
}

/* ------------------------------------------------------------------ *
 * 3. BitSet + Bloom filter
 * ------------------------------------------------------------------ */

/** Fixed-size bit array over a Uint32Array. 32 bits per word, word = i >>> 5, bit = i & 31. */
class BitSet {
  constructor(size) {
    this.size = size;
    this.words = new Uint32Array((size + 31) >>> 5);
  }

  set(i) {
    const idx = i % this.size;
    this.words[idx >>> 5] |= 1 << (idx & 31);
    return this;
  }

  clear(i) {
    const idx = i % this.size;
    this.words[idx >>> 5] &= ~(1 << (idx & 31));
    return this;
  }

  get(i) {
    const idx = i % this.size;
    return (this.words[idx >>> 5] & (1 << (idx & 31))) !== 0;
  }

  reset() {
    this.words.fill(0);
    return this;
  }

  /** How many bits are set — uses the 32-bit popcount above. */
  count() {
    let n = 0;
    for (let i = 0; i < this.words.length; i++) n += popcount32(this.words[i]);
    return n;
  }

  /** Fill ratio, 0..1. A Bloom filter past ~0.5 is over-saturated. */
  saturation() {
    return this.size === 0 ? 0 : this.count() / this.size;
  }
}

/** FNV-1a — fast, dependency-free, good enough for a Bloom filter. */
function fnv1a(str, seed = 0x811c9dc5) {
  let h = seed >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/** Second hash from the first (Kirsch-Mitzenmacher double hashing). */
function mix32(h) {
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b) >>> 0;
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35) >>> 0;
  h ^= h >>> 16;
  return h >>> 0;
}

/**
 * Bloom filter guarding against duplicate accounts.
 *
 * `mightContain` is allowed to be wrong in ONE direction only: it may say "maybe"
 * for something absent (cheap extra DB lookup), but it can never say "no" for
 * something present. The UNIQUE indexes in SQLite remain the real guarantee —
 * this just makes the common case a handful of bit tests.
 */
class BloomFilter {
  constructor(bits = 1 << 16, hashes = 4) {
    this.bitset = new BitSet(bits);
    this.hashes = hashes;
  }

  _indexes(key) {
    const a = fnv1a(key);
    const b = mix32(a) | 1; // odd, so the probe sequence covers the set
    const out = new Array(this.hashes);
    for (let i = 0; i < this.hashes; i++) {
      out[i] = (a + Math.imul(i, b)) >>> 0;
    }
    return out;
  }

  add(key) {
    for (const i of this._indexes(key)) this.bitset.set(i);
    return this;
  }

  /** false = definitely absent. true = probably present, verify in SQL. */
  mightContain(key) {
    for (const i of this._indexes(key)) {
      if (!this.bitset.get(i)) return false;
    }
    return true;
  }

  reset() {
    this.bitset.reset();
    return this;
  }

  stats() {
    return { bits: this.bitset.size, set: this.bitset.count(), saturation: this.bitset.saturation() };
  }
}

module.exports = {
  has,
  hasAny,
  add,
  remove,
  toggle,
  set,
  popcount32,
  lowestBit,
  describe,
  toBinary,
  BitMask,
  BitSet,
  BloomFilter,
  fnv1a,
  mix32,
};
