/**
 * Metric catalogue — single source of truth for free/premium classification
 * and mock x402 pricing. Query IDs map to the dashboard's
 * celoQueries.seed.json entries; data comes from static snapshots only
 * (no live Dune in this stage).
 *
 * Pricing units: "credits" are the document's pricing units, NOT live Dune
 * credit consumption. priceUsd = credits * CREDIT_USD * MARKUP.
 *
 * Availability is NOT stored here: a metric is requestable only while the
 * upstream reports usable data (snapshot present). Entries for metrics
 * awaiting CSV exports stay classified+priced so they restore automatically.
 */

export const PRICING = {
  /** USD cost per pricing credit (from Celo Prices.docx) */
  creditUsd: 0.01625,
  /** 30% customer markup, applied server-side */
  markup: 1.3,
};

const FREE = {
  8137345: "Total Transactions",
  8137548: "Daily Transactions (Today)",
  8137569: "Total Unique Wallets",
  8137622: "Daily Active Wallets",
  8137688: "Total Gas Fee (USD)",
  8162241: "New Wallets Today",
  8161956: "AVG Block Time",
  8161959: "Average TPS",
  8161921: "AVG Gas Fee (USD)",
  8162055: "Transaction Success Rate",
  8760807: "Network Summary",
  8209814: "Cumulative Transactions",
  8209933: "Cumulative Unique Wallets",
  8625861: "Median Gas Price (GWEI)",
  8647658: "Blocks Produced",
  8699058: "Successful Transactions",
  8699183: "Failed Transactions",
};

// [queryId, name, credits]
const PREMIUM = [
  [8317259, "New vs Returning Wallets", 20],
  [8210185, "Cumulative Transactions vs Cumulative Wallets", 10],
  [8210065, "Monthly Wallet Growth Rate", 10],
  [8271862, "Top Active Wallets by Transactions", 30],
  [8317100, "Transaction Volume Over Time", 10],
  [8271515, "Transaction Types", 20],
  [8625658, "Daily Gas Used", 10],
  [8625714, "Total Fees (CELO)", 10],
  [8625997, "Gas Fee Distribution", 20],
  [8626083, "Top Gas Consumers", 30],
  [8647960, "Block Utilization", 10],
  [8647957, "AVG Transactions per Block", 10],
  [8647954, "Average Block Time (daily)", 10],
  [8647956, "Block Gas Usage", 10],
  [8699196, "Transaction Success Rate (%) (daily)", 10],
  [8699198, "Failed Transaction Rate (%)", 10],
  [8699199, "Daily Failed Transaction Count", 10],
  [8709637, "Active Wallets by Hour", 10],
  [8709714, "Active Wallets by Day of Week", 10],
  [8709485, "Network Activity by Hour", 10],
  [8710150, "Network Activity by Day of Week", 10],
  [8759401, "Top Smart Contracts by Gas Used", 30],
  [8759378, "Top Smart Contracts by Transactions", 30],
  [8786776, "Top CELO Holders", 30],
  [8786803, "CELO Holder Distribution", 20],
];

/**
 * Premium metrics from the pricing document that have NO query ID in the
 * dashboard seed. Kept for catalogue completeness — they are NOT addressable
 * via /v1/data/:queryId and can never be paid for.
 */
export const UNMAPPED_PREMIUM = [
  "Daily Active Wallets (line chart)",
  "Average Transactions per Wallet",
  "CELO Supply Distribution by Holder Size",
];

/** queryId (number) -> { queryId, name, tier, credits } */
export const METRICS = new Map();

for (const [id, name] of Object.entries(FREE)) {
  METRICS.set(Number(id), { queryId: Number(id), name, tier: "free", credits: 0 });
}
for (const [id, name, credits] of PREMIUM) {
  METRICS.set(id, { queryId: id, name, tier: "premium", credits });
}

export function getMetricById(queryId) {
  const id = Number(queryId);
  if (!Number.isInteger(id)) return undefined;
  return METRICS.get(id);
}

export function isFreeQueryId(queryId) {
  return METRICS.get(Number(queryId))?.tier === "free";
}
