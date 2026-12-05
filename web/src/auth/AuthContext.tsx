import React, { createContext, useCallback, useContext, useEffect, useState } from "react";
import { endpoints, ApiError, type Customer } from "../api/client";
import {
  connectWallet,
  ensureActiveCeloNetwork,
  siweLogin,
  getProvider,
} from "./wallet";
import { ACTIVE_CELO_NETWORK } from "../networks";

export interface SiweConfig {
  domain: string;
  uri: string;
  chainId: number;
}

// Backend rejects SIWE messages whose domain/uri don't match its config.
// Per EIP-4361 the domain is the authority of the site requesting the
// signature — i.e. THIS app's origin (Vite :5173 in dev, same-origin :4100
// in prod). VITE_SIWE_DOMAIN / VITE_SIWE_URI remain explicit overrides.
export function getSiweConfig(): SiweConfig {
  return {
    domain: import.meta.env.VITE_SIWE_DOMAIN ?? window.location.host,
    uri: import.meta.env.VITE_SIWE_URI ?? window.location.origin,
    chainId: ACTIVE_CELO_NETWORK.chainId,
  };
}

interface AuthState {
  status: "loading" | "anonymous" | "authenticated";
  customer: Customer | null;
  walletAddress: string | null;
  error: string | null;
  connect: () => Promise<void>;
  logout: () => Promise<void>;
  refresh: () => Promise<void>;
}

const AuthContext = createContext<AuthState | null>(null);

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [status, setStatus] = useState<AuthState["status"]>("loading");
  const [customer, setCustomer] = useState<Customer | null>(null);
  const [walletAddress, setWalletAddress] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      const { data } = await endpoints.me();
      setCustomer(data.customer);
      setStatus("authenticated");
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        setCustomer(null);
        setStatus("anonymous");
      } else {
        // Backend unreachable — treat as anonymous but keep the error visible.
        setStatus("anonymous");
        setError(err instanceof Error ? err.message : "backend unreachable");
      }
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const connect = useCallback(async () => {
    setError(null);
    try {
      const address = await connectWallet();
      await ensureActiveCeloNetwork();
      const customer = await siweLogin(address, getSiweConfig());
      setWalletAddress(address);
      setCustomer(customer);
      setStatus("authenticated");
    } catch (err) {
      setError(err instanceof Error ? err.message : "connection failed");
      setStatus("anonymous");
    }
  }, []);

  const logout = useCallback(async () => {
    try {
      await endpoints.logout();
    } finally {
      setCustomer(null);
      setWalletAddress(null);
      setStatus("anonymous");
    }
  }, []);

  // Reflect wallet address if already connected before login, and keep it
  // fresh across chain/account changes so stale provider state can't linger.
  useEffect(() => {
    const provider = getProvider();
    if (!provider) return;
    const refreshAddress = () => {
      provider
        .request({ method: "eth_accounts" })
        .then((accounts) => {
          const a = (accounts as string[])?.[0];
          setWalletAddress((prev) => (a ?? null) === prev ? prev : (a ?? null));
        })
        .catch(() => {});
    };
    if (walletAddress) refreshAddress();
    provider.on?.("chainChanged", refreshAddress);
    provider.on?.("accountsChanged", refreshAddress);
    return () => {
      provider.removeListener?.("chainChanged", refreshAddress);
      provider.removeListener?.("accountsChanged", refreshAddress);
    };
  }, [walletAddress, status]);

  return (
    <AuthContext.Provider value={{ status, customer, walletAddress, error, connect, logout, refresh }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth(): AuthState {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth outside AuthProvider");
  return ctx;
}
