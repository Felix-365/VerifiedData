import { Navigate } from "react-router-dom";
import { useAuth } from "../auth/AuthContext";
import { Card, ErrorBox } from "../components/ui";
import { ACTIVE_CELO_NETWORK } from "../networks";

export default function Login() {
  const { connect, status, error, walletAddress } = useAuth();
  if (status === "authenticated") return <Navigate to="/" replace />;
  return (
    <div className="login-wrap">
      <Card className="login-card">
        <div className="brand" style={{ justifyContent: "center", marginBottom: 18 }}>
          <span className="brand-mark">V</span>
          <span className="brand-name" style={{ fontSize: 22 }}>VerifiedData</span>
        </div>
        <p className="muted" style={{ textAlign: "center" }}>
          Paid, human-verified blockchain analytics. Sign in with your wallet
          (SIWE) to manage your Self Agent, browse metrics and view usage.
        </p>
        {error && <ErrorBox message={error} />}
        <div style={{ textAlign: "center", marginTop: 18 }}>
          <button
            className="btn btn-primary"
            disabled={status === "loading"}
            onClick={() => void connect()}
          >
            {walletAddress ? "Reconnect & sign in" : "Connect wallet & sign in"}
          </button>
        </div>
        <p className="muted small" style={{ textAlign: "center", marginTop: 16 }}>
          {ACTIVE_CELO_NETWORK.label} · chain {ACTIVE_CELO_NETWORK.chainId} · no passwords, no seed phrases stored
        </p>
      </Card>
    </div>
  );
}
