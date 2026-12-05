import { useCallback, useEffect, useRef, useState } from "react";
import { useAuth } from "../auth/AuthContext";
import {
  toStoredAgentKey,
  type LoadedAgentKey,
  type StoredAgentKey,
} from "./signer";
import {
  loadStoredAgentKey,
  saveStoredAgentKey,
  deleteStoredAgentKey,
} from "./keyStore";

/**
 * Customer-scoped agent credential state.
 *
 * - On login, automatically loads THIS customer's stored agent key from
 *   IndexedDB (never another customer's — records are keyed by customerId).
 * - In-memory credentials are cleared whenever the customer changes or
 *   logs out.
 * - Persistence is always explicit: `remember()` is only called after the
 *   user consents in the UI.
 */
export type AgentKeyStatus = "loading" | "none" | "ready" | "error";

export interface AgentKeyState {
  status: AgentKeyStatus;
  /** Live signing key when status === "ready". */
  key: LoadedAgentKey | null;
  /** Whether the current key is backed by browser storage. */
  persisted: boolean;
  /** Set an ephemeral (non-persisted) key for this session. */
  setEphemeral: (key: LoadedAgentKey) => void;
  /** Persist the current (or given) key for this customer — call only after consent. */
  remember: (key?: LoadedAgentKey) => Promise<void>;
  /** Remove stored credentials and clear in-memory state. */
  forget: () => Promise<void>;
  /** Store error message, if any. */
  error: string | null;
}

export function useAgentKey(): AgentKeyState {
  const { customer, status: authStatus } = useAuth();
  const customerId = customer?.id ?? null;
  const [key, setKey] = useState<LoadedAgentKey | null>(null);
  const [persisted, setPersisted] = useState(false);
  const [status, setStatus] = useState<AgentKeyStatus>("loading");
  const [error, setError] = useState<string | null>(null);
  // Guards against a slow load resolving after the customer changed.
  const loadSeq = useRef(0);

  useEffect(() => {
    const seq = ++loadSeq.current;
    setKey(null);
    setPersisted(false);
    setError(null);
    if (authStatus === "loading") {
      setStatus("loading");
      return;
    }
    if (!customerId) {
      setStatus("none");
      return;
    }
    setStatus("loading");
    loadStoredAgentKey(customerId)
      .then((loaded) => {
        if (loadSeq.current !== seq) return; // customer changed mid-load
        if (loaded) {
          setKey(loaded);
          setPersisted(true);
          setStatus("ready");
        } else {
          setStatus("none");
        }
      })
      .catch(() => {
        if (loadSeq.current !== seq) return;
        setStatus("error");
        setError("could not access browser credential storage");
      });
  }, [customerId, authStatus]);

  const setEphemeral = useCallback((k: LoadedAgentKey) => {
    setKey(k);
    setPersisted(false);
    setStatus("ready");
    setError(null);
  }, []);

  const remember = useCallback(
    async (k?: LoadedAgentKey) => {
      const target = k ?? key;
      if (!customerId || !target) {
        throw new Error("no customer session or agent key to store");
      }
      const stored: StoredAgentKey = toStoredAgentKey(customerId, target);
      await saveStoredAgentKey(customerId, stored);
      setKey(target);
      setPersisted(true);
      setStatus("ready");
    },
    [customerId, key]
  );

  const forget = useCallback(async () => {
    if (customerId) {
      try {
        await deleteStoredAgentKey(customerId);
      } catch {
        // Storage may be unavailable — still clear in-memory state.
      }
    }
    setKey(null);
    setPersisted(false);
    setStatus("none");
  }, [customerId]);

  return { status, key, persisted, setEphemeral, remember, forget, error };
}
