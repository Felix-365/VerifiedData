import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { endpoints, type Agent, type Payment, type UsageSummary } from "../api/client";
import { Card, Badge, Spinner, ErrorBox, EmptyState, StatusBadge, shortAddr, fmtDate, fmtUsdc } from "../components/ui";

export default function Dashboard() {
  const [agent, setAgent] = useState<Agent | null | undefined>(undefined);
  const [summary, setSummary] = useState<UsageSummary | null>(null);
  const [payments, setPayments] = useState<Payment[]>([]);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    (async () => {
      try {
        const [a, s, p] = await Promise.all([
          endpoints.agent(),
          endpoints.usageSummary(),
          endpoints.payments(5, 0),
        ]);
        if (!live) return;
        setAgent(a.data.agent);
        setSummary(s.data.summary);
        setPayments(p.data.payments);
      } catch (err) {
        if (live) setError(err instanceof Error ? err.message : "failed to load");
      }
    })();
    return () => {
      live = false;
    };
  }, []);

  if (error) return <ErrorBox message={error} />;
  if (agent === undefined) return <Spinner />;

  return (
    <div>
      <h1 style={{ fontSize: 24, marginTop: 0 }}>Overview</h1>

      <div className="grid grid-3">
        <Card title="Self Agent">
          {agent ? (
            <>
              <div className="stat">#{agent.agentId}</div>
              <div className="muted small mono">{shortAddr(agent.agentAddress)}</div>
              <div style={{ marginTop: 8 }}>
                <Badge tone="neutral">{agent.keyType}</Badge>{" "}
                <StatusBadge status={agent.status} />
              </div>
            </>
          ) : (
            <EmptyState title="No agent registered" hint="Register a Self Agent to access verified data.">
              <Link className="btn btn-primary btn-sm" to="/agent">Register agent</Link>
            </EmptyState>
          )}
        </Card>

        <Card title="API usage">
          {summary ? (
            <>
              <div className="stat">{summary.totalRequests}</div>
              <div className="muted small">
                {summary.freeRequests} free · {summary.paidRequests} paid
                {summary.errorResponses > 0 && ` · ${summary.errorResponses} errors`}
              </div>
            </>
          ) : (
            <Spinner />
          )}
        </Card>

        <Card title="Spend (settled)">
          {summary ? (
            <>
              <div className="stat">{fmtUsdc(summary.totalPaidUnits)}</div>
              <div className="muted small">{summary.settledPayments} settled payment(s)</div>
            </>
          ) : (
            <Spinner />
          )}
        </Card>
      </div>

      <Card title="Recent payments">
        {payments.length === 0 ? (
          <EmptyState title="No payments yet" hint="Premium metric purchases will appear here." />
        ) : (
          <table className="data">
            <thead>
              <tr><th>Metric</th><th>Amount</th><th>Status</th><th>Date</th><th /></tr>
            </thead>
            <tbody>
              {payments.map((p) => (
                <tr key={p.id}>
                  <td className="mono">#{p.metricQueryId}</td>
                  <td>{fmtUsdc(p.amountUnits)}</td>
                  <td><StatusBadge status={p.status} /></td>
                  <td className="muted small">{fmtDate(p.createdAt)}</td>
                  <td><Link to={`/payments/${p.id}`}>details</Link></td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>
    </div>
  );
}
