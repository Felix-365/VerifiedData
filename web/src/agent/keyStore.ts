import { agentKeyFromStored, type StoredAgentKey, type LoadedAgentKey } from "./signer";

/**
 * Customer-scoped agent key storage in IndexedDB.
 *
 * SECURITY MODEL — read before relying on this:
 * - Records are keyed by VerifiedData customerId, so one customer's agent
 *   credentials can never be loaded under another customer's session.
 * - Secret key material lives ONLY in this origin's IndexedDB. It is never
 *   sent to the VerifiedData backend or Self's API — only request
 *   signatures leave the browser.
 * - IndexedDB is NOT a secure enclave: any script running in this origin
 *   (including XSS) can read it. This is a usability trade-off, not a
 *   vault. The agent key cannot move funds; worst-case compromise allows
 *   request impersonation until the agent is revoked via Self.
 * - Persistence is opt-in: callers must only write after explicit customer
 *   consent (see useAgentKey / registration UI).
 */

const DB_NAME = "verifieddata-agent-keys";
const DB_VERSION = 1;
const STORE = "keys";

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined") {
      reject(new Error("IndexedDB is not available in this browser"));
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) {
        db.createObjectStore(STORE, { keyPath: "customerId" });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("IndexedDB open failed"));
  });
}

function tx<T>(
  db: IDBDatabase,
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => IDBRequest<T>
): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = db.transaction(STORE, mode);
    const req = run(t.objectStore(STORE));
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("IndexedDB operation failed"));
    t.onerror = () => reject(t.error ?? new Error("IndexedDB transaction failed"));
  });
}

/** Load and validate the stored agent key for a customer. */
export async function loadStoredAgentKey(
  customerId: string
): Promise<LoadedAgentKey | null> {
  const db = await openDb();
  try {
    const stored = await tx<StoredAgentKey | undefined>(db, "readonly", (s) =>
      s.get(customerId) as IDBRequest<StoredAgentKey | undefined>
    );
    if (!stored) return null;
    const key = await agentKeyFromStored(stored);
    if (!key) {
      // Corrupt or mismatched record — remove it so it can't fail silently forever.
      await tx(db, "readwrite", (s) => s.delete(customerId));
      return null;
    }
    return key;
  } finally {
    db.close();
  }
}

/** Persist an agent key for a customer (call only with consent). */
export async function saveStoredAgentKey(
  customerId: string,
  stored: StoredAgentKey
): Promise<void> {
  if (stored.customerId !== customerId) {
    throw new Error("stored key customerId mismatch");
  }
  const db = await openDb();
  try {
    await tx(db, "readwrite", (s) => s.put(stored));
  } finally {
    db.close();
  }
}

/** Delete a customer's stored agent key. */
export async function deleteStoredAgentKey(customerId: string): Promise<void> {
  const db = await openDb();
  try {
    await tx(db, "readwrite", (s) => s.delete(customerId));
  } finally {
    db.close();
  }
}

/** List customerIds that have a stored key (no secret material returned). */
export async function listStoredAgentKeyOwners(): Promise<string[]> {
  const db = await openDb();
  try {
    const keys = await tx<IDBValidKey[]>(db, "readonly", (s) => s.getAllKeys());
    return keys.map(String);
  } finally {
    db.close();
  }
}
