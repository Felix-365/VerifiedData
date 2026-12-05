import React from "react";

export function Card({ title, children, className = "" }: { title?: string; children: React.ReactNode; className?: string }) {
  return (
    <section className={`card ${className}`}>
      {title && <h3 className="card-title">{title}</h3>}
      {children}
    </section>
  );
}

export function Badge({ tone = "neutral", children }: { tone?: "free" | "premium" | "ok" | "warn" | "bad" | "neutral"; children: React.ReactNode }) {
  return <span className={`badge badge-${tone}`}>{children}</span>;
}

export function Spinner({ label = "Loading…" }: { label?: string }) {
  return <div className="spinner-wrap"><div className="spinner" />{label}</div>;
}

export function ErrorBox({ message }: { message: string }) {
  return <div className="error-box">{message}</div>;
}

export function EmptyState({ title, hint, children }: { title: string; hint?: string; children?: React.ReactNode }) {
  return (
    <div className="empty">
      <p className="empty-title">{title}</p>
      {hint && <p className="muted">{hint}</p>}
      {children}
    </div>
  );
}

export function shortAddr(addr: string | null | undefined, chars = 6): string {
  if (!addr) return "—";
  return addr.length > chars * 2 + 2 ? `${addr.slice(0, chars + 2)}…${addr.slice(-chars)}` : addr;
}

export function fmtDate(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "—" : d.toLocaleString();
}

export function fmtUsdc(units: number | null | undefined): string {
  if (units == null) return "—";
  return `${(units / 1e6).toFixed(6)} USDC`;
}

export function StatusBadge({ status }: { status: string }) {
  const tone =
    status === "settled" || status === "completed" || status === "registered"
      ? "ok"
      : status === "failed" || status === "expired"
        ? "bad"
        : status === "pending" || status === "reconciliation_required"
          ? "warn"
          : "neutral";
  return <Badge tone={tone as never}>{status}</Badge>;
}
