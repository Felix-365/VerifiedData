import { useEffect, useState } from "react";
import { useParams, Link } from "react-router-dom";
import { endpoints, type CatalogueMetric } from "../api/client";
import { useAuth } from "../auth/AuthContext";
import { ensureActiveCeloNetwork, getProvider } from "../auth/wallet";
import { ACTIVE_CELO_NETWORK, explorerTxUrl, networkLabel } from "../networks";
import {
  importEvmAgentKey,
  signAgentRequest,
} from "../agent/signer";
import { useAgentKey } from "../agent/useAgentKey";
import {
  getTempAgentKey,
  takeExpiredTempAgentKey,
  clearTempAgentKey,
  tempAgentKeyRemainingMs,
  type TempAgentKey,
} from "../agent/tempKey";
import {
  decodePaymentRequired,
  decodeSettlement,
  createPaymentSignature,
  describePaymentFailure,
  type PaymentRequiredInfo,
  type SettlementInfo,
} from "../x402/pay";
import { Card, Badge, Spinner, ErrorBox, shortAddr, fmtUsdc, MaskedSecret } from "../components/ui";

type Phase =
  | { kind: "idle" }
  | { kind: "loading" }
  | { kind: "free-data"; body: unknown; durationMs: number }
  | { kind: "payment-required"; info: PaymentRequiredInfo }
  | { kind: "paying"; info: PaymentRequiredInfo }
  | { kind: "paid-data"; body: unknown; settlement: SettlementInfo | null; durationMs: number }
  | { kind: "error"; message: string };

function formatCountdown(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

export default function Metric() {
  const { queryId } = useParams();
  const id = Number(queryId);
  const { walletAddress, connect } = useAuth();

  const [metric, setMetric] = useState<CatalogueMetric | null>(null);
  const [catalogueError, setCatalogueError] = useState<string | null>(null);
  const agentCreds = useAgentKey();
  const agentKey = agentCreds.key;
  const [keyError, setKeyError] = useState<string | null>(null);
  const [evmKeyInput, setEvmKeyInput] = useState("");
  const [showEvmKey, setShowEvmKey] = useState(false);
  const [rememberChoice, setRememberChoice] = useState(true);
  const [phase, setPhase] = useState<Phase>({ kind: "idle" });
  // Temporary in-memory credentials exported during registration on the
  // Self Agent page. Never persisted — only offered for explicit saving.
  const [tempCreds, setTempCreds] = useState<TempAgentKey | null>(null);
  const [tempExpired, setTempExpired] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const [tempBusy, setTempBusy] = useState(false);
  const [tempError, setTempError] = useState<string | null>(null);

  useEffect(() => {
    endpoints
      .catalogue()
      .then(({ data }) => {
        const m = data.metrics.find((x) => x.queryId === id);
        if (!m) setCatalogueError(`Metric #${id} is not in the catalogue`);
        else setMetric(m);
      })
      .catch((err) => setCatalogueError(err instanceof Error ? err.message : "catalogue unavailable"));
  }, [id]);

  // Offer the temporary registration key here only when it is still valid
  // AND matches this customer's registered agent on the backend.
  useEffect(() => {
    const entry = getTempAgentKey();
    if (!entry) {
      if (takeExpiredTempAgentKey()) setTempExpired(true);
      return;
    }
    let active = true;
    endpoints
      .agent()
      .then(({ data }) => {
        if (!active) return;
        const agent = data.agent;
        const matches =
          agent !== null &&
          agent.agentAddress.toLowerCase() === entry.agentAddress.toLowerCase() &&
          agent.agentAddress.toLowerCase() === entry.key.address.toLowerCase();
        if (matches) {
          setTempCreds(entry);
        } else {
          clearTempAgentKey();
        }
      })
      .catch(() => {
        if (active) clearTempAgentKey();
      });
    return () => {
      active = false;
    };
  }, []);

  // Countdown + expiry while the temporary key is being offered.
  useEffect(() => {
    if (!tempCreds) return;
    const timer = setInterval(() => {
      setNow(Date.now());
      if (!getTempAgentKey()) {
        setTempCreds(null);
        if (takeExpiredTempAgentKey()) setTempExpired(true);
      }
    }, 1000);
    return () => clearInterval(timer);
  }, [tempCreds]);

  const saveTempCreds = async () => {
    if (!tempCreds || tempBusy) return;
    setTempBusy(true);
    setTempError(null);
    try {
      await agentCreds.remember(tempCreds.key);
      clearTempAgentKey();
      setTempCreds(null);
    } catch (err) {
      setTempError(err instanceof Error ? err.message : "could not save agent credentials");
    } finally {
      setTempBusy(false);
    }
  };

  const onEvmKey = async () => {
    setKeyError(null);
    try {
      const key = await importEvmAgentKey(evmKeyInput);
      setEvmKeyInput("");
      agentCreds.setEphemeral(key);
      if (rememberChoice) await agentCreds.remember(key);
    } catch (err) {
      setKeyError(err instanceof Error ? err.message : "invalid EVM agent key");
    }
  };

  /** Signed GET /v1/data/:id. Returns {status, headers, body}. */
  const signedFetch = async (paymentSignature?: string) => {
    if (!agentKey) throw new Error("agent key required");
    const path = `/v1/data/${id}`;
    const headers = await signAgentRequest(agentKey, "GET", path);
    if (paymentSignature) headers["payment-signature"] = paymentSignature;
    const started = performance.now();
    const res = await fetch(path, { headers });
    const body = await res.json().catch(() => null);
    return { status: res.status, headers: res.headers, body, durationMs: Math.round(performance.now() - started) };
  };

  const requestData = async () => {
    setPhase({ kind: "loading" });
    try {
      const r = await signedFetch();
      if (r.status === 402) {
        const info = decodePaymentRequired(r.headers, r.body);
        if (!info?.accepts?.length) {
          setPhase({ kind: "error", message: "Server returned 402 without payment requirements" });
          return;
        }
        setPhase({ kind: "payment-required", info });
        return;
      }
      if (r.status === 200) {
        setPhase({ kind: "free-data", body: r.body, durationMs: r.durationMs });
        return;
      }
      const msg = (r.body as { error?: string })?.error ?? `request failed (${r.status})`;
      setPhase({ kind: "error", message: msg });
    } catch (err) {
      setPhase({ kind: "error", message: err instanceof Error ? err.message : "request failed" });
    }
  };

  const approveAndPay = async () => {
    if (phase.kind !== "payment-required") return;
    const provider = getProvider();
    if (!provider || !walletAddress) {
      setPhase({ kind: "error", message: "Connect your wallet to approve the payment" });
      return;
    }
    setPhase({ kind: "paying", info: phase.info });
    let stage = `switching to ${ACTIVE_CELO_NETWORK.label}`;
    try {
      await ensureActiveCeloNetwork();
      stage = "wallet signature";
      // Explicit approval happens here: the wallet shows the EIP-3009
      // transferWithAuthorization signature request.
      const paymentSignature = await createPaymentSignature(walletAddress, phase.info);
      stage = "payment submission";
      const r = await signedFetch(paymentSignature);
      const settlement = decodeSettlement(r.headers);
      if (r.status === 200) {
        setPhase({ kind: "paid-data", body: r.body, settlement, durationMs: r.durationMs });
      } else {
        const msg = settlement?.errorMessage ?? settlement?.errorReason ??
          (r.body as { error?: string })?.error ?? `payment failed (${r.status})`;
        setPhase({ kind: "error", message: msg });
      }
    } catch (err) {
      // Never auto-retry: an ambiguous failure may have settled on-chain.
      // describePaymentFailure preserves the real error (wallet rejections
      // arrive as plain objects, not Error instances).
      setPhase({ kind: "error", message: `Payment aborted: ${describePaymentFailure(err, stage).message}` });
    }
  };

  if (catalogueError) return <ErrorBox message={catalogueError} />;
  if (!metric) return <Spinner label="Loading metric…" />;

  const premium = metric.tier === "premium";

  return (
    <div>
      <div className="row spread" style={{ marginBottom: 16 }}>
        <div>
          <h1 style={{ fontSize: 22, margin: 0 }}>{metric.name}</h1>
          <span className="mono muted small">queryId #{metric.queryId}</span>
        </div>
        <Badge tone={premium ? "premium" : "free"}>{metric.tier}</Badge>
      </div>

      <Card title="Agent credentials">
        <p className="muted small" style={{ marginTop: 0 }}>
          /v1/data requires a Self Agent signature. Keys are used in memory and,
          only if you opt in, stored in this browser's local storage — never sent
          to any server except as request signatures.
        </p>
        {agentKey ? (
          <div>
            <div className="row">
              <Badge tone="ok">{agentKey.keyType}</Badge>
              <span className="mono small">{agentKey.address}</span>
              {agentCreds.persisted ? (
                <Badge tone="neutral">saved on this device</Badge>
              ) : (
                <Badge tone="warn">this session only</Badge>
              )}
              <button
                className="btn btn-ghost btn-sm"
                onClick={() => void agentCreds.forget()}
              >
                Forget
              </button>
            </div>
            {agentKey.secretKeyHex && (
              <div style={{ marginTop: 8 }}>
                <span className="muted small">Private key — keep it secret:</span>
                <MaskedSecret
                  value={
                    agentKey.keyType === "secp256k1"
                      ? `0x${agentKey.secretKeyHex}`
                      : agentKey.secretKeyHex
                  }
                />
              </div>
            )}
            {!agentCreds.persisted && (
              <div className="row" style={{ marginTop: 8 }}>
                <label className="small" style={{ display: "flex", gap: 6, alignItems: "center" }}>
                  <input
                    type="checkbox"
                    checked={rememberChoice}
                    onChange={(e) => setRememberChoice(e.target.checked)}
                  />
                  Remember this agent key on this device
                </label>
                <button
                  className="btn btn-sm"
                  onClick={() => void agentCreds.remember().catch((e) => setKeyError(String(e)))}
                >
                  Save
                </button>
              </div>
            )}
          </div>
        ) : (
          <div>
            {agentCreds.status === "loading" && (
              <p className="muted small">Checking for saved agent credentials…</p>
            )}
            <label className="small" style={{ display: "flex", gap: 6, alignItems: "center", marginBottom: 10 }}>
              <input
                type="checkbox"
                checked={rememberChoice}
                onChange={(e) => setRememberChoice(e.target.checked)}
              />
              Remember imported agent keys on this device (stored only in this browser)
            </label>
            <div>
              <div className="row">
                <input
                  className="input mono"
                  style={{ flex: 1 }}
                  placeholder="0x + 64 hex (EVM agent key)"
                  value={evmKeyInput}
                  onChange={(e) => setEvmKeyInput(e.target.value)}
                  type={showEvmKey ? "text" : "password"}
                  autoComplete="off"
                />
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() => setShowEvmKey((v) => !v)}
                  aria-label={showEvmKey ? "Hide private key" : "Show private key"}
                  aria-pressed={showEvmKey}
                  title={showEvmKey ? "Hide private key" : "Show private key"}
                >
                  <svg
                    width="14"
                    height="14"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true"
                  >
                    <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z" />
                    <circle cx="12" cy="12" r="3" />
                    {showEvmKey && <line x1="4" y1="4" x2="20" y2="20" />}
                  </svg>
                </button>
                <button className="btn btn-sm" onClick={() => void onEvmKey()}>Use</button>
              </div>
              <p className="muted small" style={{ marginTop: 6 }}>
                EVM-linked agent private key. Ed25519 agent keys registered
                earlier still work from this browser's saved credentials.
              </p>
            </div>
          </div>
        )}
        {agentCreds.error && <ErrorBox message={agentCreds.error} />}
        {keyError && <ErrorBox message={keyError} />}
      </Card>

      {tempCreds && !agentCreds.key && (
        <Card title="Agent credentials">
          <p className="small" style={{ marginTop: 0 }}>
            Your agent key from registration is still held in this tab's
            memory — it has not been saved on this device. Save it now or it
            will be discarded when the timer expires.
          </p>
          <dl className="kv">
            <dt>Agent address</dt>
            <dd className="mono small">{tempCreds.key.address}</dd>
            <dt>Time remaining</dt>
            <dd>{formatCountdown(tempAgentKeyRemainingMs(tempCreds, now))}</dd>
          </dl>
          <div className="row" style={{ marginTop: 12 }}>
            <button
              className="btn btn-primary btn-sm"
              disabled={tempBusy}
              onClick={() => void saveTempCreds()}
            >
              {tempBusy ? "Saving…" : "Save on this device"}
            </button>
            <button
              className="btn btn-ghost btn-sm"
              onClick={() => {
                clearTempAgentKey();
                setTempCreds(null);
                setTempExpired(true);
              }}
            >
              Discard
            </button>
          </div>
          {tempError && <ErrorBox message={tempError} />}
        </Card>
      )}

      {tempExpired && !tempCreds && !agentCreds.key && (
        <Card title="Agent credentials">
          <p className="small" style={{ marginTop: 0 }}>
            The temporary agent credentials from registration have expired and
            been cleared from memory. They cannot be recovered on this page —
            return to the Self Agent page to export or restore credentials.
          </p>
          <Link className="btn btn-sm" to="/agent">
            Go to Self Agent
          </Link>
        </Card>
      )}

      <div className="row" style={{ marginBottom: 16 }}>
        <button
          className="btn btn-primary"
          disabled={!agentKey || phase.kind === "loading" || phase.kind === "paying"}
          onClick={() => void requestData()}
        >
          {phase.kind === "loading" ? "Requesting…" : premium ? "Request metric (may require payment)" : "Request free data"}
        </button>
        {!walletAddress && premium && (
          <button className="btn" onClick={() => void connect()}>Connect wallet to pay</button>
        )}
      </div>

      {phase.kind === "payment-required" && (
        <PaymentCard info={phase.info} metric={metric} onApprove={() => void approveAndPay()} paying={false} />
      )}
      {phase.kind === "paying" && (
        <PaymentCard info={phase.info} metric={metric} onApprove={() => {}} paying />
      )}

      {phase.kind === "free-data" && (
        <ResultCard title={`Data · ${phase.durationMs}ms`} body={phase.body} />
      )}
      {phase.kind === "paid-data" && (
        <ResultCard
          title={`Paid data · ${phase.durationMs}ms`}
          body={phase.body}
          settlement={phase.settlement}
        />
      )}
      {phase.kind === "error" && <ErrorBox message={phase.message} />}
      {phase.kind === "loading" && <Spinner label="Contacting VerifiedData…" />}

      <p className="muted small">
        <Link to="/metrics">← Back to marketplace</Link>
      </p>
    </div>
  );
}

function PaymentCard({
  info,
  metric,
  onApprove,
  paying,
}: {
  info: PaymentRequiredInfo;
  metric: CatalogueMetric;
  onApprove: () => void;
  paying: boolean;
}) {
  const req = info.accepts?.[0];
  return (
    <div className="pay-req">
      <h3 style={{ marginTop: 0 }}>Payment required — {metric.name}</h3>
      {req ? (
        <dl className="kv">
          <dt>Amount</dt><dd>{fmtUsdc(Number(req.amount))} <span className="muted small">({req.amount} base units)</span></dd>
          <dt>Asset</dt><dd className="mono small">{shortAddr(req.asset, 8)}</dd>
          <dt>Network</dt><dd className="mono">{req.network}</dd>
          <dt>Recipient</dt><dd className="mono">{req.payTo}</dd>
          <dt>Scheme</dt><dd>{req.scheme}</dd>
        </dl>
      ) : (
        <p className="muted">Waiting for payment requirements…</p>
      )}
      <div className="row" style={{ marginTop: 14 }}>
        <button className="btn btn-primary" disabled={paying || !req} onClick={onApprove}>
          {paying ? "Awaiting wallet signature…" : "Approve & pay with wallet"}
        </button>
        <span className="muted small">
          Your wallet will ask you to sign an EIP-3009 authorization on{" "}
          {networkLabel(req.network)}.
          Nothing is signed automatically.
        </span>
      </div>
    </div>
  );
}

function ResultCard({
  title,
  body,
  settlement,
}: {
  title: string;
  body: unknown;
  settlement?: SettlementInfo | null;
}) {
  const txUrl = settlement?.transaction
    ? explorerTxUrl(settlement.network, settlement.transaction)
    : null;
  return (
    <Card title={title}>
      {settlement?.transaction && (
        <p className="small">
          Transaction:{" "}
          {txUrl ? (
            <a
              className="mono tx-link"
              href={txUrl}
              target="_blank"
              rel="noreferrer"
            >
              {settlement.transaction}
            </a>
          ) : (
            <span className="mono">{settlement.transaction}</span>
          )}{" "}
          <span className="muted">({networkLabel(settlement.network)})</span>
        </p>
      )}
      <pre className="data-preview">{JSON.stringify(body, null, 2)}</pre>
    </Card>
  );
}
