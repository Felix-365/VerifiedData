import { useCallback, useEffect, useRef, useState } from "react";
import {
  endpoints,
  ApiError,
  type Agent,
  type AgentKeyRecovery,
  type Registration,
} from "../api/client";
import { Card, Badge, Spinner, ErrorBox, EmptyState, StatusBadge, fmtDate } from "../components/ui";
import {
  createAgentKeyBackup,
  generateEd25519AgentKey,
  importEvmAgentKey,
  signRegistrationChallenge,
  type AgentKeyBackup,
  type LoadedAgentKey,
} from "../agent/signer";
import { useAgentKey } from "../agent/useAgentKey";
import { ACTIVE_CELO_NETWORK } from "../networks";

const POLL_MS = 5000;
// Self documents key export as available for roughly 30 minutes after a
// completed EVM-mode registration. completedAt is when VerifiedData observed
// completion, so this estimate is intentionally conservative UI guidance.
const SELF_EXPORT_WINDOW_MS = 30 * 60 * 1000;

type RegMode = "ed25519" | "linked";

export default function Agent() {
  const [agent, setAgent] = useState<Agent | null | undefined>(undefined);
  const [registration, setRegistration] = useState<Registration | null>(null);
  const [keyRecovery, setKeyRecovery] = useState<AgentKeyRecovery | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [regMode, setRegMode] = useState<RegMode>("ed25519");
  const [storeKeyConsent, setStoreKeyConsent] = useState(true);
  // Ed25519 keypair generated in-browser for an in-flight registration.
  // Lives only in memory until the customer consents to store it.
  const [pendingKey, setPendingKey] = useState<LoadedAgentKey | null>(null);
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const agentCreds = useAgentKey();

  const stopPolling = () => {
    if (pollRef.current) {
      clearInterval(pollRef.current);
      pollRef.current = null;
    }
  };

  const refresh = useCallback(async () => {
    try {
      const { data } = await endpoints.agent();
      setAgent(data.agent);
      setKeyRecovery(data.keyRecovery ?? null);
      if (data.agent) stopPolling();
    } catch (err) {
      setError(err instanceof Error ? err.message : "failed to load agent");
    }
  }, []);

  useEffect(() => {
    void refresh();
    return stopPolling;
  }, [refresh]);

  // Poll a pending registration until it reaches a terminal state.
  useEffect(() => {
    if (!registration || registration.status !== "pending") {
      stopPolling();
      return;
    }
    pollRef.current = setInterval(async () => {
      try {
        const { data } = await endpoints.registrationStatus(registration.id);
        setRegistration(data.registration);
        if (data.registration.status !== "pending") {
          stopPolling();
          if (data.agent) {
            setAgent(data.agent);
            // Browser-generated Ed25519 key: verify the registered address
            // matches our key, then store it if the customer consented.
            if (pendingKey) {
              const match =
                data.agent.agentAddress.toLowerCase() === pendingKey.address.toLowerCase();
              if (match && storeKeyConsent) {
                await agentCreds.remember(pendingKey).catch(() => {});
                setPendingKey(null);
              } else if (!match) {
                setError("registered agent address does not match the generated key — do not use these credentials");
                setPendingKey(null);
              }
              // If matched but no consent: keep pendingKey so the UI can
              // offer a save prompt — the key exists nowhere else.
            } else if (data.agent.keyType !== "ed25519" && !pendingKey) {
              // Linked (EVM) mode: Self generated the agent key server-side.
              // Export it once (Self allows ~30 min post-completion), verify
              // it derives the registered agent address, then offer to save.
              try {
                const { data: exp } = await endpoints.exportAgentKey(registration.id);
                const rawKey = exp.privateKey.trim();
                const key = await importEvmAgentKey(
                  rawKey.startsWith("0x") ? rawKey : `0x${rawKey}`
                );
                if (key.address.toLowerCase() === data.agent.agentAddress.toLowerCase()) {
                  setPendingKey(key);
                } else {
                  setError("exported key does not match the registered agent address — do not use these credentials");
                }
              } catch (err) {
                setError(
                  err instanceof Error
                    ? err.message
                    : "agent key export failed — the agent cannot sign requests on this device"
                );
              }
            }
          }
          void refresh();
        }
      } catch {
        // transient poll failure — keep polling
      }
    }, POLL_MS);
    return stopPolling;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [registration?.id, registration?.status, refresh, pendingKey, storeKeyConsent]);

  const startRegistration = async () => {
    setBusy(true);
    setError(null);
    setPendingKey(null);
    try {
      if (regMode === "ed25519") {
        // Generate the agent keypair in-browser. Only the PUBLIC key and a
        // signature over Self's public challenge ever leave this machine.
        const key = await generateEd25519AgentKey();
        const { data: challenge } = await endpoints.ed25519Challenge(key.publicKeyHex!);
        const signature = await signRegistrationChallenge(key.secretKeyHex!, challenge.challengeHash);
        const { data } = await endpoints.startRegistration({
          mode: "ed25519-linked",
          ed25519Pubkey: key.publicKeyHex!,
          ed25519Signature: signature,
        });
        setPendingKey(key);
        setRegistration(data.registration);
      } else {
        const { data } = await endpoints.startRegistration({ mode: "linked" });
        setRegistration(data.registration);
      }
    } catch (err) {
      if (err instanceof ApiError && err.status === 409 && (err.body as { registration?: Registration })?.registration) {
        setRegistration((err.body as { registration: Registration }).registration);
      } else {
        setError(err instanceof Error ? err.message : "registration failed to start");
      }
    } finally {
      setBusy(false);
    }
  };

  const savePendingKey = async () => {
    if (!pendingKey) return;
    try {
      await agentCreds.remember(pendingKey);
      setPendingKey(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "could not save agent credentials");
    }
  };

  if (agent === undefined) return <Spinner />;

  return (
    <div>
      <h1 style={{ fontSize: 24, marginTop: 0 }}>Self Agent</h1>

      {agent ? (
        <>
          <Card title="Registered agent">
            <dl className="kv">
              <dt>Agent ID</dt><dd className="mono">#{agent.agentId}</dd>
              <dt>Agent address</dt><dd className="mono">{agent.agentAddress}</dd>
              <dt>Human wallet</dt><dd className="mono">{agent.humanAddress}</dd>
              <dt>Key type</dt><dd><Badge tone="neutral">{agent.keyType}</Badge></dd>
              <dt>Network</dt><dd>{agent.network}</dd>
              <dt>Status</dt><dd><StatusBadge status={agent.status} /></dd>
              <dt>Registered</dt><dd>{fmtDate(agent.registeredAt)}</dd>
              <dt>Proof expires</dt><dd>{fmtDate(agent.proofExpiresAt)}</dd>
            </dl>
            <p className="muted small" style={{ marginTop: 14 }}>
              One customer → one agent. Agent private keys are never stored by VerifiedData.
            </p>
          </Card>
          <AgentKeyManagement
            agent={agent}
            creds={agentCreds}
            recovery={keyRecovery}
            fallbackRegistrationId={
              registration?.status === "completed" ? registration.id : null
            }
          />
        </>
      ) : registration?.status === "pending" ? (
        <Card title="Registration in progress">
          <div className="row">
            <StatusBadge status={registration.status} />
            <span className="muted small">expires {fmtDate(registration.expiresAt)}</span>
          </div>
          {registration.deepLink && (
            <p style={{ marginTop: 14 }}>
              <a className="btn btn-primary" href={registration.deepLink} target="_blank" rel="noreferrer">
                Open Self verification
              </a>{" "}
              {registration.scanUrl && (
                <a href={registration.scanUrl} target="_blank" rel="noreferrer">QR / scan link</a>
              )}
            </p>
          )}
          {(registration as { humanInstructions?: string[] }).humanInstructions?.length ? (
            <ul className="muted small">
              {((registration as { humanInstructions?: string[] }).humanInstructions ?? []).map((i, n) => (
                <li key={n}>{i}</li>
              ))}
            </ul>
          ) : (
            <p className="muted small" style={{ marginTop: 10 }}>
              Complete verification in the Self app — this page updates automatically.
            </p>
          )}
        </Card>
      ) : registration && registration.status !== "pending" ? (
        <Card title="Registration">
          <StatusBadge status={registration.status} />
          {registration.status === "failed" || registration.status === "expired" ? (
            <p style={{ marginTop: 12 }}>
              <button className="btn btn-primary btn-sm" disabled={busy} onClick={() => void startRegistration()}>
                {busy ? "Starting…" : "Retry registration"}
              </button>
            </p>
          ) : null}
        </Card>
      ) : (
        <Card title="Register your agent">
          <EmptyState
            title="No Self Agent registered"
            hint={`One customer → one agent. Registration links your wallet to a Self Agent ID on ${ACTIVE_CELO_NETWORK.label}.`}
          >
            <div style={{ marginBottom: 14 }}>
              <label className="small" style={{ display: "flex", gap: 6, alignItems: "center", marginBottom: 6 }}>
                <input
                  type="radio"
                  name="reg-mode"
                  checked={regMode === "ed25519"}
                  onChange={() => setRegMode("ed25519")}
                />
                <span>
                  <strong>Browser-managed Ed25519 agent</strong> — recommended.
                  The signing key is generated in this browser and never leaves it.
                </span>
              </label>
              <label className="small" style={{ display: "flex", gap: 6, alignItems: "center" }}>
                <input
                  type="radio"
                  name="reg-mode"
                  checked={regMode === "linked"}
                  onChange={() => setRegMode("linked")}
                />
                <span>
                  Linked EVM agent — Self generates the agent key; requires a separate
                  key export step before it can sign requests.
                </span>
              </label>
            </div>
            {regMode === "ed25519" && (
              <label className="small" style={{ display: "flex", gap: 6, alignItems: "center", marginBottom: 12 }}>
                <input
                  type="checkbox"
                  checked={storeKeyConsent}
                  onChange={(e) => setStoreKeyConsent(e.target.checked)}
                />
                Save the agent signing key in this browser when registration completes
                (stored only locally — never sent to any server).
              </label>
            )}
            <button className="btn btn-primary" disabled={busy} onClick={() => void startRegistration()}>
              {busy ? "Starting…" : "Start registration"}
            </button>
          </EmptyState>
        </Card>
      )}

      {pendingKey && agent && !agentCreds.persisted && (
        <Card title="Save agent credentials">
          <p className="small" style={{ marginTop: 0 }}>
            Registration completed, but the agent signing key is not stored on
            this device yet. If you don't save it now, the agent cannot sign
            requests here — for linked EVM agents the exported key cannot be
            retrieved again after Self's export window closes.
          </p>
          <div className="row">
            <button className="btn btn-primary btn-sm" onClick={() => void savePendingKey()}>
              Save on this device
            </button>
            <button className="btn btn-ghost btn-sm" onClick={() => setPendingKey(null)}>
              Discard (agent will be unusable)
            </button>
          </div>
        </Card>
      )}

      {error && <ErrorBox message={error} />}
      <p className="muted small">
        New agents use browser-managed Ed25519 keys — no private key is ever pasted
        or stored on a server. Existing EVM-linked keys can still be imported on the
        metric page.
      </p>
    </div>
  );
}

function AgentKeyManagement({
  agent,
  creds,
  recovery,
  fallbackRegistrationId,
}: {
  agent: Agent;
  creds: ReturnType<typeof useAgentKey>;
  recovery: AgentKeyRecovery | null;
  fallbackRegistrationId: string | null;
}) {
  const [recoveredKey, setRecoveredKey] = useState<LoadedAgentKey | null>(null);
  const [busy, setBusy] = useState<"export" | "save" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [backupArmed, setBackupArmed] = useState(false);

  const isEvmAgent = agent.keyType !== "ed25519";
  const registrationId = recovery?.registrationId ?? fallbackRegistrationId;
  const completedAt = recovery?.completedAt ?? agent.registeredAt;
  const exportWindowEndsAt = completedAt
    ? new Date(new Date(completedAt).getTime() + SELF_EXPORT_WINDOW_MS)
    : null;
  const exportWindowOpen = exportWindowEndsAt
    ? exportWindowEndsAt.getTime() > Date.now()
    : null;
  const localKey =
    creds.key && creds.key.address.toLowerCase() === agent.agentAddress.toLowerCase()
      ? creds.key
      : null;
  const keyForBackup = recoveredKey ?? localKey;
  const showSave = Boolean(keyForBackup) && !(creds.persisted && Boolean(localKey));

  const exportKey = async () => {
    if (!registrationId || busy) return;
    setBusy("export");
    setError(null);
    setBackupArmed(false);
    try {
      const { data } = await endpoints.exportAgentKey(registrationId);
      if (typeof data.privateKey !== "string" || !data.privateKey.trim()) {
        throw new Error("key export returned no key material");
      }
      const rawKey = data.privateKey.trim();
      const key = await importEvmAgentKey(
        rawKey.startsWith("0x") ? rawKey : `0x${rawKey}`
      );
      if (key.address.toLowerCase() !== agent.agentAddress.toLowerCase()) {
        throw new Error("exported key does not match the registered agent address");
      }
      setRecoveredKey(key);
      const alreadyPersisted =
        creds.persisted &&
        creds.key?.address.toLowerCase() === key.address.toLowerCase();
      if (!alreadyPersisted) creds.setEphemeral(key);
    } catch (err) {
      if (err instanceof ApiError && err.status === 410) {
        setError(
          "Self's key export window has expired. The agent remains registered, but this browser can no longer recover the key unless another device still has it."
        );
      } else if (err instanceof ApiError && err.status === 400) {
        setError("This agent type does not support Self key export.");
      } else {
        setError(err instanceof Error ? err.message : "key export failed");
      }
    } finally {
      setBusy(null);
    }
  };

  const saveKey = async () => {
    const key = keyForBackup;
    if (!key || busy) return;
    setBusy("save");
    setError(null);
    try {
      await creds.remember(key);
      setRecoveredKey(null);
      setBackupArmed(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : "could not save agent credentials");
    } finally {
      setBusy(null);
    }
  };

  const confirmBackup = () => {
    const key = keyForBackup;
    if (!key) return;
    setError(null);
    try {
      downloadAgentKeyBackup(createAgentKeyBackup(key, agent));
      setBackupArmed(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : "could not create key backup");
    }
  };

  return (
    <Card title="Agent key management">
      <dl className="kv">
        <dt>Registration</dt>
        <dd><StatusBadge status={agent.status} /></dd>
        <dt>Key type</dt>
        <dd><Badge tone="neutral">{agent.keyType}</Badge></dd>
        <dt>Browser credentials</dt>
        <dd>
          {creds.status === "loading" && <span className="muted">checking…</span>}
          {creds.status === "ready" && creds.persisted && (
            <Badge tone="ok">saved on this device</Badge>
          )}
          {creds.status === "ready" && !creds.persisted && (
            <Badge tone="warn">this session only</Badge>
          )}
          {creds.status === "none" && <Badge tone="warn">not found on this device</Badge>}
          {creds.status === "error" && <Badge tone="warn">storage unavailable</Badge>}
        </dd>
      </dl>

      {localKey && (
        <p className="mono small muted" style={{ marginTop: 10 }}>
          signing as {localKey.address}
        </p>
      )}
      {creds.key && !localKey && (
        <p className="small" style={{ color: "var(--warn, #b45309)", marginTop: 10 }}>
          The signing key stored in this browser does not match this agent's
          registered address. Recover or import the correct key before use.
        </p>
      )}

      {isEvmAgent ? (
        <div style={{ marginTop: 12 }}>
          <p className="small" style={{ marginTop: 0 }}>
            <strong>Self key export:</strong>{" "}
            {exportWindowOpen === true && <Badge tone="ok">window may be open</Badge>}
            {exportWindowOpen === false && <Badge tone="warn">window likely expired</Badge>}
            {exportWindowOpen === null && <Badge tone="neutral">time-limited</Badge>}
          </p>
          <p className="muted small">
            Self generally allows export for about 30 minutes after registration
            completes
            {exportWindowEndsAt
              ? ` (estimated until ${fmtDate(exportWindowEndsAt.toISOString())})`
              : ""}
            . Recovery is not guaranteed after that window.
          </p>
          {!registrationId && (
            <p className="small" style={{ color: "var(--warn, #b45309)" }}>
              No completed registration session is available for key recovery.
            </p>
          )}
        </div>
      ) : (
        <p className="muted small" style={{ marginTop: 12 }}>
          Ed25519 agent keys are generated and controlled by the customer.
          VerifiedData cannot export a replacement key; if this browser does
          not have the key, the agent cannot sign requests here.
        </p>
      )}

      <div className="row" style={{ marginTop: 14 }}>
        {isEvmAgent && registrationId && (
          <button
            className="btn btn-primary btn-sm"
            disabled={busy !== null}
            onClick={() => void exportKey()}
          >
            {busy === "export" ? "Exporting…" : "Export / recover agent key"}
          </button>
        )}
        {showSave && (
          <button
            className="btn btn-sm"
            disabled={busy !== null}
            onClick={() => void saveKey()}
          >
            {busy === "save" ? "Saving…" : "Save on this device"}
          </button>
        )}
        {keyForBackup && !backupArmed && (
          <button
            className="btn btn-ghost btn-sm"
            disabled={busy !== null}
            onClick={() => setBackupArmed(true)}
          >
            Download backup
          </button>
        )}
        {creds.key && (
          <button
            className="btn btn-ghost btn-sm"
            disabled={busy !== null}
            onClick={() => {
              setRecoveredKey(null);
              setBackupArmed(false);
              void creds.forget();
            }}
          >
            Forget credentials
          </button>
        )}
      </div>

      {backupArmed && keyForBackup && (
        <div
          style={{
            marginTop: 14,
            border: "1px solid rgba(245,158,11,.4)",
            background: "rgba(245,158,11,.07)",
            borderRadius: 10,
            padding: 14,
          }}
        >
          <p className="small" style={{ marginTop: 0 }}>
            <strong>Backup warning:</strong> anyone with this file can control
            the agent identity and sign requests as this agent. Download it only
            to a device and location you control.
          </p>
          <div className="row">
            <button className="btn btn-danger btn-sm" onClick={confirmBackup}>
              I understand — download backup
            </button>
            <button className="btn btn-ghost btn-sm" onClick={() => setBackupArmed(false)}>
              Cancel
            </button>
          </div>
        </div>
      )}

      {error && <ErrorBox message={error} />}
      {isEvmAgent && creds.status === "none" && exportWindowOpen === false && (
        <p className="muted small" style={{ marginTop: 12 }}>
          If the Self export window has expired and no device still has the key,
          this browser cannot recover signing credentials. The agent remains
          registered on-chain; use a device that still has the key if available.
        </p>
      )}
    </Card>
  );
}

function downloadAgentKeyBackup(backup: AgentKeyBackup) {
  if (typeof URL.createObjectURL !== "function") {
    throw new Error("this browser does not support file downloads");
  }
  const blob = new Blob([backup.content], { type: backup.mimeType });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = backup.fileName;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}
