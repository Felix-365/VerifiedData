import { x402Client, x402HTTPClient } from "@x402/core/client";
import { registerExactEvmScheme } from "@x402/evm/exact/client";
// Subpath import: the package root pulls in server-only extensions
// (bazaar etc.) that are not browser-safe.
import {
  BuilderCodeClientExtension,
  MAX_CLIENT_SERVICE_CODES,
} from "@x402/extensions/builder-code";
import { ATTRIBUTION_CODES } from "../attribution";
import { decodePaymentRequiredHeader, decodePaymentResponseHeader } from "@x402/core/http";
import { signTypedDataV4, describeWalletError } from "../auth/wallet";

/**
 * Browser-side x402 payment flow (Celo Sepolia or Celo mainnet, exact
 * scheme / EIP-3009). The network and asset come from the server's 402
 * requirements — this module is network-agnostic.
 *
 * The payer is the customer's connected wallet — NOT the SIWE session and
 * NOT the Self agent. Signing happens only after explicit user approval.
 *
 * signer adapter: ClientEvmSigner requires { address, signTypedData } —
 * satisfied by eth_signTypedData_v4 on the injected provider.
 */

export interface PaymentRequirement {
  scheme: string;
  network: string;
  amount: string;
  asset: string;
  payTo: string;
  maxTimeoutSeconds?: number;
  extra?: Record<string, unknown>;
}

export interface PaymentRequiredInfo {
  x402Version?: number;
  accepts: PaymentRequirement[];
  resource?: unknown;
  description?: string;
}

/** Decode a 402 response into payment requirements (header first, body fallback). */
export function decodePaymentRequired(
  headers: Headers,
  body: unknown
): PaymentRequiredInfo | null {
  const header = headers.get("payment-required");
  if (header) {
    try {
      return decodePaymentRequiredHeader(header) as PaymentRequiredInfo;
    } catch {
      /* fall through to body */
    }
  }
  const b = body as Record<string, unknown> | null;
  if (b && typeof b === "object" && "x402Version" in b) {
    return b as unknown as PaymentRequiredInfo;
  }
  return null;
}

export interface SettlementInfo {
  success: boolean;
  transaction?: string;
  network?: string;
  payer?: string;
  amount?: string;
  errorReason?: string;
  errorMessage?: string;
}

export function decodeSettlement(headers: Headers): SettlementInfo | null {
  const header = headers.get("payment-response");
  if (!header) return null;
  try {
    return decodePaymentResponseHeader(header) as SettlementInfo;
  } catch {
    return null;
  }
}

/** Build the PAYMENT-SIGNATURE header value for the given requirements. */
export async function createPaymentSignature(
  payerAddress: string,
  paymentRequired: PaymentRequiredInfo
): Promise<string> {
  const signer = {
    address: payerAddress as `0x${string}`,
    signTypedData: (args: {
      domain: Record<string, unknown>;
      types: Record<string, unknown>;
      primaryType: string;
      message: Record<string, unknown>;
    }) => signTypedDataV4(payerAddress, args),
  };
  const client = new x402Client();
  registerExactEvmScheme(client, { signer });
  // ERC-8021 builder-code: attach VerifiedData's service codes (`s`) to the
  // payment payload. Facilitators that support the extension encode them
  // into the settlement transaction's Schema 2 suffix; others ignore them.
  client.registerExtension(
    new BuilderCodeClientExtension([...ATTRIBUTION_CODES].slice(0, MAX_CLIENT_SERVICE_CODES))
  );
  const http = new x402HTTPClient(client);
  const payload = await http.createPaymentPayload(paymentRequired as never);
  const encoded = http.encodePaymentSignatureHeader(payload);
  const sig = encoded["PAYMENT-SIGNATURE"];
  if (!sig) throw new Error("x402 client did not produce a PAYMENT-SIGNATURE header");
  return sig;
}

/**
 * Classify a payment-flow failure for display. Wallet/provider rejections
 * arrive as plain objects — describeWalletError normalizes them so the real
 * reason (and error code) reaches the UI instead of "unknown error".
 *
 * `stage` is the step that was in progress when the error was thrown
 * ("network", "wallet signature", "submit"). A rejected wallet prompt means
 * no signature exists and nothing was broadcast — safe to retry. Any other
 * failure keeps the ambiguous-settlement warning.
 */
export function describePaymentFailure(
  err: unknown,
  stage: string
): { rejected: boolean; message: string } {
  const info = describeWalletError(err);
  const detail = `${info.message}${info.code !== undefined ? ` (code ${info.code})` : ""}`;
  if (info.rejected) {
    return {
      rejected: true,
      message: `Payment stopped — ${detail}. No payment signature was created; nothing was signed or charged.`,
    };
  }
  return {
    rejected: false,
    message: `Payment failed during ${stage}: ${detail}. If a signature was broadcast, check your wallet and the Payments page before retrying — do not resubmit blindly.`,
  };
}
