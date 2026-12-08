import type { LoadedAgentKey } from "./signer";

/**
 * Temporary agent credentials kept in application memory only.
 *
 * After a successful Self Agent registration the exported key is held here
 * for TEMP_AGENT_KEY_TTL_MS so the customer can still save it from another
 * page (e.g. Metrics) without repeating registration. The record lives in
 * module state — it is NEVER written to localStorage or IndexedDB and is
 * lost on reload. When the TTL lapses the entry is dropped and reported via
 * takeExpiredTempAgentKey() so the UI can show an honest expiry message.
 */
export const TEMP_AGENT_KEY_TTL_MS = 30 * 60 * 1000;

export interface TempAgentKey {
  key: LoadedAgentKey;
  /** Registered agent address the key was verified against at registration. */
  agentAddress: string;
  /** ms epoch when the key material became available. */
  createdAt: number;
}

let current: TempAgentKey | null = null;
let expiredEntry: TempAgentKey | null = null;

export function setTempAgentKey(
  entry: { key: LoadedAgentKey; agentAddress: string },
  now: number = Date.now(),
): void {
  current = { ...entry, createdAt: now };
  expiredEntry = null;
}

/** Returns the live entry, or null. Expired entries move to the expired slot. */
export function getTempAgentKey(now: number = Date.now()): TempAgentKey | null {
  if (!current) return null;
  if (now - current.createdAt >= TEMP_AGENT_KEY_TTL_MS) {
    expiredEntry = current;
    current = null;
    return null;
  }
  return current;
}

/** Returns and clears the most recently expired entry, if any. */
export function takeExpiredTempAgentKey(): TempAgentKey | null {
  const entry = expiredEntry;
  expiredEntry = null;
  return entry;
}

export function clearTempAgentKey(): void {
  current = null;
  expiredEntry = null;
}

export function tempAgentKeyRemainingMs(
  entry: TempAgentKey,
  now: number = Date.now(),
): number {
  return Math.max(0, entry.createdAt + TEMP_AGENT_KEY_TTL_MS - now);
}
