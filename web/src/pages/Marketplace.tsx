import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { endpoints, type Catalogue, type CatalogueMetric } from "../api/client";
import { Card, Badge, Spinner, ErrorBox, EmptyState } from "../components/ui";
import { ACTIVE_CELO_NETWORK } from "../networks";

// Temporarily hidden from the customer-facing catalogue while upstream data is
// unavailable. Definitions remain in the backend catalogue for easy restore.
const HIDDEN_QUERY_IDS = new Set([8317100, 8210185, 8317259, 8699196, 8699198]);

export default function Marketplace() {
  const [catalogue, setCatalogue] = useState<Catalogue | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<"all" | "free" | "premium">("all");
  const [query, setQuery] = useState("");

  useEffect(() => {
    endpoints
      .catalogue()
      .then(({ data }) => setCatalogue(data))
      .catch((err) => setError(err instanceof Error ? err.message : "failed to load catalogue"));
  }, []);

  const visibleMetrics = useMemo(
    () => catalogue?.metrics.filter((m) => !HIDDEN_QUERY_IDS.has(m.queryId)) ?? [],
    [catalogue]
  );

  const metrics = useMemo(() => {
    const q = query.trim().toLowerCase();
    return visibleMetrics.filter(
      (m) =>
        (filter === "all" || m.tier === filter) &&
        (!q || m.name.toLowerCase().includes(q) || String(m.queryId).includes(q))
    );
  }, [visibleMetrics, filter, query]);

  if (error) return <ErrorBox message={error} />;
  if (!catalogue) return <Spinner label="Loading catalogue…" />;

  const free = visibleMetrics.filter((m) => m.tier === "free").length;
  const premium = visibleMetrics.filter((m) => m.tier === "premium").length;

  return (
    <div>
      <h1 style={{ fontSize: 24, marginTop: 0 }}>Metrics marketplace</h1>

      <div className="grid grid-4" style={{ marginBottom: 20 }}>
        <Card><div className="stat-label">Total metrics</div><div className="stat">{visibleMetrics.length}</div></Card>
        <Card><div className="stat-label">Free</div><div className="stat">{free}</div></Card>
        <Card><div className="stat-label">Premium</div><div className="stat">{premium}</div></Card>
        <Card>
          <div className="stat-label">Pricing</div>
          <div className="small muted">
            {catalogue.pricing.creditUsd} USD/credit · USDC on {ACTIVE_CELO_NETWORK.label}
          </div>
        </Card>
      </div>

      <div className="row" style={{ marginBottom: 16 }}>
        <input
          className="input"
          placeholder="Search metrics…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          style={{ flex: 1, minWidth: 200 }}
        />
        {(["all", "free", "premium"] as const).map((f) => (
          <button
            key={f}
            className={`btn btn-sm ${filter === f ? "btn-primary" : ""}`}
            onClick={() => setFilter(f)}
          >
            {f[0].toUpperCase() + f.slice(1)}
          </button>
        ))}
      </div>

      {metrics.length === 0 ? (
        <EmptyState title="No metrics match" />
      ) : (
        <div className="grid grid-3">
          {metrics.map((m) => (
            <MetricCard key={m.queryId} metric={m} />
          ))}
        </div>
      )}

      {catalogue.unmappedPremium.length > 0 && (
        <Card title="Premium (no query ID yet)">
          <p className="muted small" style={{ marginTop: 0 }}>
            These premium analytics are currently under development and are not yet available. We are working on making them accessible in a future update.
          </p>
          <ul className="muted small">
            {catalogue.unmappedPremium.map((n) => (
              <li key={n}>{n}</li>
            ))}
          </ul>
        </Card>
      )}
    </div>
  );
}

function MetricCard({ metric }: { metric: CatalogueMetric }) {
  const premium = metric.tier === "premium";
  return (
    <Card>
      <div className="row spread">
        <span className="mono muted small">#{metric.queryId}</span>
        <Badge tone={premium ? "premium" : "free"}>{metric.tier}</Badge>
      </div>
      <h3 style={{ margin: "10px 0 6px", fontSize: 16 }}>{metric.name}</h3>
      <div className="muted small" style={{ minHeight: 36 }}>
        {premium
          ? `${metric.credits} credits · $${metric.priceUsd.toFixed(4)} USDC`
          : "Included with any verified agent"}
      </div>
      <div style={{ marginTop: 12 }}>
        <Link className="btn btn-sm" to={`/metrics/${metric.queryId}`}>
          {premium ? "Request with payment" : "Request data"}
        </Link>
      </div>
    </Card>
  );
}
