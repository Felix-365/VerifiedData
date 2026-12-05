import { useEffect, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { endpoints, ApiError, type Payment } from "../api/client";
import { Card, Spinner, ErrorBox, EmptyState, StatusBadge, shortAddr, fmtDate, fmtUsdc } from "../components/ui";
import { explorerTxUrl, networkLabel } from "../networks";

const PAGE = 20;

export default function Payments() {
  const [rows, setRows] = useState<Payment[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [offset, setOffset] = useState(0);
  const [hasMore, setHasMore] = useState(false);

  useEffect(() => {
    setRows(null);
    endpoints
      .payments(PAGE, offset)
      .then(({ data }) => {
        setRows(data.payments);
        setHasMore(data.payments.length === PAGE);
      })
      .catch((err) => setError(err instanceof Error ? err.message : "failed to load payments"));
  }, [offset]);

  if (error) return <ErrorBox message={error} />;
  if (!rows) return <Spinner />;

  return (
    <div>
      <h1 style={{ fontSize: 24, marginTop: 0 }}>Payments</h1>
      <Card>
        {rows.length === 0 ? (
          <EmptyState title="No payments yet" hint="Premium metric purchases paid via x402 will appear here." />
        ) : (
          <table className="data">
            <thead>
              <tr>
                <th>Metric</th><th>Amount</th><th>Payer</th><th>Network</th><th>Status</th><th>Date</th><th />
              </tr>
            </thead>
            <tbody>
              {rows.map((p) => (
                <tr key={p.id}>
                  <td className="mono">#{p.metricQueryId}</td>
                  <td>{fmtUsdc(p.amountUnits)}</td>
                  <td className="mono small">{shortAddr(p.payerAddress)}</td>
                  <td className="mono small">{p.network ?? "—"}</td>
                  <td><StatusBadge status={p.status} /></td>
                  <td className="muted small">{fmtDate(p.createdAt)}</td>
                  <td><Link to={`/payments/${p.id}`}>details</Link></td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        <div className="row" style={{ marginTop: 14 }}>
          <button className="btn btn-sm" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE))}>
            ← Newer
          </button>
          <button className="btn btn-sm" disabled={!hasMore} onClick={() => setOffset(offset + PAGE)}>
            Older →
          </button>
          <span className="muted small">page offset {offset}</span>
        </div>
      </Card>
    </div>
  );
}

export function PaymentDetail() {
  const { id } = useParams();
  const [payment, setPayment] = useState<Payment | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    endpoints
      .payment(id!)
      .then(({ data }) => setPayment(data.payment))
      .catch((err) => {
        if (err instanceof ApiError && err.status === 404) setError("Payment not found");
        else setError(err instanceof Error ? err.message : "failed to load payment");
      });
  }, [id]);

  if (error) return <ErrorBox message={error} />;
  if (!payment) return <Spinner />;

  const txUrl = payment.txHash ? explorerTxUrl(payment.network, payment.txHash) : null;

  return (
    <div>
      <h1 style={{ fontSize: 24, marginTop: 0 }}>Payment</h1>
      <Card>
        <dl className="kv">
          <dt>ID</dt><dd className="mono small">{payment.id}</dd>
          <dt>Metric</dt><dd className="mono">#{payment.metricQueryId}</dd>
          <dt>Status</dt><dd><StatusBadge status={payment.status} /></dd>
          <dt>Amount</dt><dd>{fmtUsdc(payment.amountUnits)} {payment.assetAddress && <span className="muted small mono">({shortAddr(payment.assetAddress, 8)})</span>}</dd>
          <dt>Payer</dt><dd className="mono">{payment.payerAddress ?? "—"}</dd>
          <dt>Agent</dt><dd className="mono">{payment.selfAgentId != null ? `#${payment.selfAgentId}` : "—"} {payment.agentAddress ? shortAddr(payment.agentAddress) : ""}</dd>
          <dt>Network</dt><dd className="mono">{payment.network ?? "—"} <span className="muted small">({networkLabel(payment.network)})</span></dd>
          <dt>Transaction</dt>
          <dd>
            {payment.txHash ? (
              txUrl ? (
                <a className="mono tx-link" href={txUrl} target="_blank" rel="noreferrer">
                  {payment.txHash}
                </a>
              ) : (
                <span className="mono">{payment.txHash}</span>
              )
            ) : "—"}
          </dd>
          <dt>Created</dt><dd>{fmtDate(payment.createdAt)}</dd>
          <dt>Settled</dt><dd>{fmtDate(payment.settledAt)}</dd>
        </dl>
        <p style={{ marginTop: 16 }}><Link to="/payments">← All payments</Link></p>
      </Card>
    </div>
  );
}
