import { useEffect, useState } from "react";
import { endpoints, type UsageEntry, type UsageSummary } from "../api/client";
import { Card, Spinner, ErrorBox, EmptyState, Badge, shortAddr, fmtDate, fmtUsdc } from "../components/ui";

const PAGE = 20;

export default function Usage() {
  const [summary, setSummary] = useState<UsageSummary | null>(null);
  const [rows, setRows] = useState<UsageEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [offset, setOffset] = useState(0);
  const [hasMore, setHasMore] = useState(false);

  useEffect(() => {
    endpoints
      .usageSummary()
      .then(({ data }) => setSummary(data.summary))
      .catch((err) => setError(err instanceof Error ? err.message : "failed to load summary"));
  }, []);

  useEffect(() => {
    setRows(null);
    endpoints
      .usage(PAGE, offset)
      .then(({ data }) => {
        setRows(data.usage);
        setHasMore(data.usage.length === PAGE);
      })
      .catch((err) => setError(err instanceof Error ? err.message : "failed to load usage"));
  }, [offset]);

  if (error) return <ErrorBox message={error} />;
  if (!summary || !rows) return <Spinner />;

  const top = summary.byMetric.slice(0, 5);
  const maxReq = Math.max(1, ...top.map((m) => m.requests));

  return (
    <div>
      <h1 style={{ fontSize: 24, marginTop: 0 }}>Usage</h1>

      <div className="grid grid-4">
        <Card><div className="stat-label">Total requests</div><div className="stat">{summary.totalRequests}</div></Card>
        <Card><div className="stat-label">Free</div><div className="stat">{summary.freeRequests}</div></Card>
        <Card><div className="stat-label">Paid</div><div className="stat">{summary.paidRequests}</div></Card>
        <Card><div className="stat-label">Errors</div><div className="stat">{summary.errorResponses}</div></Card>
        <Card><div className="stat-label">Settled payments</div><div className="stat">{summary.settledPayments}</div></Card>
        <Card><div className="stat-label">Total paid</div><div className="stat">{fmtUsdc(summary.totalPaidUnits)}</div></Card>
      </div>

      <Card title="Most-used metrics">
        {top.length === 0 ? (
          <EmptyState title="No usage yet" hint="Requests to /v1/data will show up here." />
        ) : (
          top.map((m) => (
            <div key={m.metricQueryId} style={{ marginBottom: 10 }}>
              <div className="row spread small">
                <span className="mono">#{m.metricQueryId}</span>
                <span className="muted">{m.requests} req · {m.paid} paid</span>
              </div>
              <div style={{ background: "var(--bg)", borderRadius: 4, height: 6, marginTop: 4 }}>
                <div style={{ background: "var(--accent)", height: 6, borderRadius: 4, width: `${(m.requests / maxReq) * 100}%` }} />
              </div>
            </div>
          ))
        )}
      </Card>

      <Card title="Recent activity">
        {rows.length === 0 ? (
          <EmptyState title="No activity yet" />
        ) : (
          <table className="data">
            <thead>
              <tr><th>Metric</th><th>Type</th><th>Status</th><th>Agent</th><th>Duration</th><th>Time</th></tr>
            </thead>
            <tbody>
              {rows.map((u) => (
                <tr key={u.id}>
                  <td className="mono">#{u.metricQueryId}</td>
                  <td><Badge tone={u.accessType === "paid" ? "premium" : "free"}>{u.accessType}</Badge></td>
                  <td className="mono small">{u.httpStatus}</td>
                  <td className="mono small">{u.selfAgentId != null ? `#${u.selfAgentId}` : shortAddr(u.agentAddress)}</td>
                  <td className="muted small">{u.durationMs}ms</td>
                  <td className="muted small">{fmtDate(u.requestedAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        <div className="row" style={{ marginTop: 14 }}>
          <button className="btn btn-sm" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE))}>← Newer</button>
          <button className="btn btn-sm" disabled={!hasMore} onClick={() => setOffset(offset + PAGE)}>Older →</button>
        </div>
      </Card>
    </div>
  );
}
