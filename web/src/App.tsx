import { Routes, Route, Navigate } from "react-router-dom";
import { useAuth } from "./auth/AuthContext";
import { Layout } from "./components/Layout";
import { Spinner } from "./components/ui";
import Login from "./pages/Login";
import Dashboard from "./pages/Dashboard";
import Agent from "./pages/Agent";
import Marketplace from "./pages/Marketplace";
import Metric from "./pages/Metric";
import Payments, { PaymentDetail } from "./pages/Payments";
import Usage from "./pages/Usage";
import AgentIdentity from "./pages/AgentIdentity";

function RequireAuth({ children }: { children: React.ReactNode }) {
  const { status } = useAuth();
  if (status === "loading") return <Spinner label="Checking session…" />;
  if (status === "anonymous") return <Navigate to="/login" replace />;
  return <>{children}</>;
}

export default function App() {
  return (
    <Routes>
      <Route path="/login" element={<Login />} />
      {/* Public operator page: ERC-8004 registration is gated by the Loops
          agent wallet itself, not by a customer SIWE session. */}
      <Route path="/agent-identity" element={<AgentIdentity />} />
      <Route
        element={
          <RequireAuth>
            <Layout />
          </RequireAuth>
        }
      >
        <Route index element={<Dashboard />} />
        <Route path="/agent" element={<Agent />} />
        <Route path="/metrics" element={<Marketplace />} />
        <Route path="/metrics/:queryId" element={<Metric />} />
        <Route path="/payments" element={<Payments />} />
        <Route path="/payments/:id" element={<PaymentDetail />} />
        <Route path="/usage" element={<Usage />} />
      </Route>
      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  );
}
