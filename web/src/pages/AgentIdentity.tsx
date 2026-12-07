import { useState } from "react";
import { Badge, Card, ErrorBox, Spinner, shortAddr } from "../components/ui";
import { ATTRIBUTION_CODES } from "../attribution";
import {
  CELO_MAINNET_CHAIN_ID,
  CELO_MAINNET_EXPLORER,
  ERC8004_REGISTRY,
  HACKATHON_ATTRIBUTION_TAG,
  LOOPS_AGENT_WALLET,
  agentUriForOrigin,
  isLoopsAgentWallet,
  prepareRegistration,
  registerViaBrowserWallet,
  sendAttributionProbe,
  describeWalletError,
  type AttributionProbeResult,
  type RegistrationResult,
} from "../agentIdentity";

type Phase = "idle" | "checking" | "ready" | "registering" | "done";

/**
 * Public (no SIWE login) operator page for VerifiedData's own ERC-8004
 * identity registration on Celo mainnet. Registration can only be sent
 * from the Loops-enrolled agent wallet; every gate is enforced in
 * agentIdentity.ts before a transaction is ever built.
 */
export default function AgentIdentity() {
  const [phase, setPhase] = useState<Phase>("idle");
  const [wallet, setWallet] = useState<string | null>(null);
  const [metaName, setMetaName] = useState<string | null>(null);
  const [result, setResult] = useState<RegistrationResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [probeRecipient, setProbeRecipient] = useState("");
  const [probeBusy, setProbeBusy] = useState(false);
  const [probeResult, setProbeResult] = useState<AttributionProbeResult | null>(null);
  const [probeError, setProbeError] = useState<string | null>(null);

  const agentUri = agentUriForOrigin(window.location.origin);

  async function connect() {
    setPhase("checking");
    setError(null);
    try {
      const prepared = await prepareRegistration();
      setWallet(prepared.address);
      // Best-effort preview that the registration document is reachable.
      try {
        const res = await fetch(prepared.agentUri);
        if (res.ok) {
          const doc = (await res.json()) as { name?: string };
          setMetaName(doc.name ?? null);
        }
      } catch {
        /* preview only */
      }
      setPhase("ready");
    } catch (err) {
      setError(describeWalletError(err).message);
      setPhase("idle");
    }
  }

  async function register() {
    setPhase("registering");
    setError(null);
    try {
      const r = await registerViaBrowserWallet();
      setResult(r);
      setPhase("done");
    } catch (err) {
      setError(describeWalletError(err).message);
      setPhase(wallet ? "ready" : "idle");
    }
  }

  async function sendProbe() {
    setProbeBusy(true);
    setProbeError(null);
    try {
      setProbeResult(await sendAttributionProbe(probeRecipient.trim()));
    } catch (err) {
      setProbeError(describeWalletError(err).message);
    } finally {
      setProbeBusy(false);
    }
  }

  const walletOk = isLoopsAgentWallet(wallet);

  return (
    <div className="page">
      <h1 style={{ fontSize: 24, marginTop: 0 }}>Agent identity (ERC-8004)</h1>
      <p className="muted">
        Registers <strong>VerifiedData</strong> as an ERC-8004 agent on Celo mainnet
        (chain {CELO_MAINNET_CHAIN_ID}). This is a real mainnet transaction sent from
        the Loops-enrolled agent wallet and tagged{" "}
        <span className="mono">{ATTRIBUTION_CODES.join(", ")}</span>.
      </p>

      {error && <ErrorBox message={error} />}

      <Card title="1 · Wallet">
        {phase === "idle" || phase === "checking" ? (
          <button className="btn btn-primary" disabled={phase === "checking"} onClick={() => void connect()}>
            {phase === "checking" ? "Checking wallet…" : "Connect agent wallet"}
          </button>
        ) : (
          <div className="row spread">
            <span className="mono">{shortAddr(wallet, 10)}</span>
            <Badge tone={walletOk ? "ok" : "bad"}>
              {walletOk ? "Loops agent wallet" : "wrong wallet"}
            </Badge>
          </div>
        )}
        <p className="muted small" style={{ marginBottom: 0 }}>
          Required wallet: <span className="mono">{shortAddr(LOOPS_AGENT_WALLET, 10)}</span> —
          any other wallet is rejected before a transaction can be built.
        </p>
      </Card>

      <Card title="2 · Registration details">
        <dl className="small" style={{ display: "grid", gridTemplateColumns: "120px 1fr", gap: "6px 12px", margin: 0 }}>
          <dt className="muted">Registry</dt>
          <dd className="mono" style={{ margin: 0 }}>{ERC8004_REGISTRY}</dd>
          <dt className="muted">Chain</dt>
          <dd className="mono" style={{ margin: 0 }}>Celo mainnet · {CELO_MAINNET_CHAIN_ID}</dd>
          <dt className="muted">Metadata</dt>
          <dd style={{ margin: 0 }}>
            <a href={agentUri} target="_blank" rel="noreferrer" className="mono">{agentUri}</a>
            {metaName && <span className="muted"> — “{metaName}”</span>}
          </dd>
          <dt className="muted">Attribution</dt>
          <dd className="mono" style={{ margin: 0 }}>{ATTRIBUTION_CODES.join(", ")}</dd>
        </dl>
        <p className="muted small" style={{ marginBottom: 0 }}>
          Your wallet will ask you to approve one <code>register(agentURI)</code> call.
          It spends a small amount of CELO for gas. The minted agent ID is read from
          the transaction receipt — never reuse token ID 9770 (that is CeloJudge).
        </p>
      </Card>

      {phase !== "done" && (
        <div style={{ textAlign: "center" }}>
          <button
            className="btn btn-primary"
            disabled={phase !== "ready" || !walletOk}
            onClick={() => void register()}
          >
            {phase === "registering" ? "Waiting for wallet & confirmation…" : "Register ERC-8004 identity"}
          </button>
          {phase === "ready" && !walletOk && (
            <p className="muted small">Connect the Loops agent wallet to enable registration.</p>
          )}
        </div>
      )}

      {/* TEMPORARY — Loops hackathon one-time attribution probe. Remove after use. */}
      <Card title="Temporary — Loops attribution probe">
        <p className="muted small" style={{ marginTop: 0 }}>
          <strong>TEMPORARY.</strong> Sends ONE zero-value Celo mainnet transaction
          from the Loops agent wallet to a recipient you supply, tagged{" "}
          <span className="mono">{HACKATHON_ATTRIBUTION_TAG}</span>. Your wallet will
          ask you to approve it. Nothing is sent automatically.
        </p>
        {probeError && <ErrorBox message={probeError} />}
        <div className="row" style={{ gap: 8 }}>
          <input
            className="input mono"
            style={{ flex: 1 }}
            placeholder="External recipient wallet (0x…) — not an account in this wallet"
            value={probeRecipient}
            onChange={(e) => setProbeRecipient(e.target.value)}
            disabled={probeBusy}
          />
          <button
            className="btn"
            disabled={probeBusy || !/^0x[0-9a-fA-F]{40}$/.test(probeRecipient.trim())}
            onClick={() => void sendProbe()}
          >
            {probeBusy ? "Awaiting wallet…" : "Send tagged 0-CELO tx"}
          </button>
        </div>
        {probeResult && (
          <p className="small" style={{ marginBottom: 0 }}>
            Sent —{" "}
            <a
              className="mono"
              href={`${CELO_MAINNET_EXPLORER}/tx/${probeResult.txHash}`}
              target="_blank"
              rel="noreferrer"
            >
              {probeResult.txHash}
            </a>{" "}
            (block {probeResult.blockNumber.toString()})
          </p>
        )}
      </Card>

      {phase === "registering" && <Spinner label="Submitting registration transaction…" />}

      {phase === "done" && result && (
        <Card title="Registration complete">
          <dl className="small" style={{ display: "grid", gridTemplateColumns: "140px 1fr", gap: "6px 12px", margin: 0 }}>
            <dt className="muted">Agent ID</dt>
            <dd className="mono" style={{ margin: 0 }}><strong>{result.agentId}</strong></dd>
            <dt className="muted">Transaction</dt>
            <dd style={{ margin: 0 }}>
              <a
                className="mono"
                href={`${CELO_MAINNET_EXPLORER}/tx/${result.txHash}`}
                target="_blank"
                rel="noreferrer"
              >
                {result.txHash}
              </a>
            </dd>
            <dt className="muted">Attribution</dt>
            <dd style={{ margin: 0 }}>
              {ATTRIBUTION_CODES.every((c) => result.attributionCodes?.includes(c)) ? (
                <Badge tone="ok">tag verified on-chain</Badge>
              ) : (
                <Badge tone="warn">tag check inconclusive — verify on explorer</Badge>
              )}
            </dd>
          </dl>
          <p className="muted small" style={{ marginBottom: 0 }}>
            Next: set <code>ERC8004_AGENT_ID={result.agentId}</code> in the backend
            environment so <code>/agent.json</code> publishes the registrations entry,
            then restart/redeploy.
          </p>
        </Card>
      )}
    </div>
  );
}
