import { NavLink, Outlet } from "react-router-dom";
import { useAuth } from "../auth/AuthContext";
import { shortAddr } from "./ui";

const NAV = [
  { to: "/", label: "Overview" },
  { to: "/agent", label: "Self Agent" },
  { to: "/metrics", label: "Metrics" },
  { to: "/payments", label: "Payments" },
  { to: "/usage", label: "Usage" },
];

export function Layout() {
  const { status, customer, walletAddress, connect, logout, error } = useAuth();

  return (
    <div className="shell">
      <header className="topbar">
        <div className="brand">
          <span className="brand-mark">V</span>
          <span className="brand-name">VerifiedData</span>
        </div>
        <nav className="nav">
          {NAV.map((n) => (
            <NavLink key={n.to} to={n.to} end={n.to === "/"} className={({ isActive }) => `nav-link${isActive ? " active" : ""}`}>
              {n.label}
            </NavLink>
          ))}
        </nav>
        <div className="wallet-box">
          {status === "authenticated" ? (
            <>
              <span className="wallet-addr" title={customer?.walletAddress ?? walletAddress ?? ""}>
                {shortAddr(customer?.walletAddress ?? walletAddress)}
              </span>
              <button className="btn btn-ghost" onClick={() => void logout()}>Sign out</button>
            </>
          ) : status === "loading" ? (
            <span className="muted">…</span>
          ) : (
            <button className="btn btn-primary" onClick={() => void connect()}>
              Connect wallet
            </button>
          )}
        </div>
      </header>
      {error && <div className="banner-error">{error}</div>}
      <main className="main">
        <Outlet />
      </main>
    </div>
  );
}
