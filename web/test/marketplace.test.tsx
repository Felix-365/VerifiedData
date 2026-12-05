import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import Marketplace from "../src/pages/Marketplace";
import { ACTIVE_CELO_NETWORK } from "../src/networks";
import type { Catalogue } from "../src/api/client";

const mocks = vi.hoisted(() => ({
  catalogue: vi.fn(),
}));

vi.mock("../src/api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/api/client")>();
  return {
    ...actual,
    endpoints: { ...actual.endpoints, catalogue: mocks.catalogue },
  };
});

const HIDDEN = [
  [8317100, "Transaction Volume Over Time"],
  [8210185, "Cumulative Transactions vs Cumulative Wallets"],
  [8317259, "New vs Returning Wallets"],
  [8699196, "Transaction Success Rate (%) (daily)"],
  [8699198, "Failed Transaction Rate (%)"],
] as const;

function catalogueFixture(): Catalogue {
  return {
    ok: true,
    pricing: { creditUsd: 0.01625, markup: 1.3, note: "internal" },
    unmappedPremium: [
      "Daily Active Wallets (line chart)",
      "Average Transactions per Wallet",
      "CELO Supply Distribution by Holder Size",
    ],
    metrics: [
      {
        queryId: 8137345,
        name: "Total Transactions",
        tier: "free",
        credits: 0,
        priceUsd: 0,
        priceBaseUnits: null,
      },
      {
        queryId: 8210065,
        name: "Monthly Wallet Growth Rate",
        tier: "premium",
        credits: 10,
        priceUsd: 0.21125,
        priceBaseUnits: "211250",
      },
      ...HIDDEN.map(([queryId, name]) => ({
        queryId,
        name,
        tier: "premium" as const,
        credits: 10,
        priceUsd: 0.21125,
        priceBaseUnits: "211250",
      })),
    ],
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.catalogue.mockResolvedValue({ data: catalogueFixture() });
});

describe("Marketplace customer-facing catalogue", () => {
  it("hides internal markup and the five unavailable metrics", async () => {
    render(
      <MemoryRouter>
        <Marketplace />
      </MemoryRouter>
    );

    expect(
      await screen.findByText(
        `0.01625 USD/credit · USDC on ${ACTIVE_CELO_NETWORK.label}`
      )
    ).toBeTruthy();
    expect(document.body.textContent).not.toContain("markup");
    expect(document.body.textContent).not.toContain("1.3×");

    expect(screen.getByText("Total Transactions")).toBeTruthy();
    expect(screen.getByText("Monthly Wallet Growth Rate")).toBeTruthy();
    for (const [, name] of HIDDEN) {
      expect(screen.queryByText(name)).toBeNull();
    }
    for (const [queryId] of HIDDEN) {
      expect(screen.queryByText(new RegExp(`#${queryId}\\b`))).toBeNull();
    }
  });

  it("keeps the future premium metrics visible with updated copy", async () => {
    render(
      <MemoryRouter>
        <Marketplace />
      </MemoryRouter>
    );

    expect(
      await screen.findByText(/currently under development and are not yet available/i)
    ).toBeTruthy();
    expect(
      screen.getByText(/working on making them accessible in a future update/i)
    ).toBeTruthy();
    expect(screen.queryByText(/no dashboard query ID/i)).toBeNull();
    expect(screen.getByText("Daily Active Wallets (line chart)")).toBeTruthy();
    expect(screen.getByText("Average Transactions per Wallet")).toBeTruthy();
    expect(screen.getByText("CELO Supply Distribution by Holder Size")).toBeTruthy();
  });
});
