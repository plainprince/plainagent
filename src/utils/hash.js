/**
 * BLAKE3 hashing helpers using @noble/hashes (pure-JS, no wasm issues).
 * Algorithm is genuine BLAKE3 with a 32-byte (64 hex char) digest.
 */

import { blake3 } from '@noble/hashes/blake3.js';
import { readFileSync } from 'node:fs';

function hashBytes(data) {
  if (data === null || data === undefined) return null;
  const bytes = blake3(data, 32); // returns Uint8Array of length 32
  return Buffer.from(bytes).toString('hex');
}

export function hashText(text) {
  if (text === null || text === undefined) return null;
  const s = typeof text === 'string' ? text : String(text);
  return hashBytes(new TextEncoder().encode(s));
}

export function hashFile(absPath) {
  try {
    const buf = readFileSync(absPath);
    return hashBytes(buf);
  } catch {
    return null;
  }
}

export { hashBytes };
