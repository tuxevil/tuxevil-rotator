import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import type { DashboardAccount } from "../src/dashboard-types.js";

function collectNodes(node: unknown, predicate: (el: { type: unknown; props: Record<string, unknown> }) => boolean, out: Array<{ type: unknown; props: Record<string, unknown> }> = []): Array<{ type: unknown; props: Record<string, unknown> }> {
  if (!node || typeof node !== "object") return out;
  if (Array.isArray(node)) {
    for (const child of node) collectNodes(child, predicate, out);
    return out;
  }
  const vnode = node as { type?: unknown; props?: Record<string, unknown> };
  if (vnode.props) {
    if (predicate({ type: vnode.type, props: vnode.props })) {
      out.push({ type: vnode.type, props: vnode.props });
    }
    if (vnode.props.children !== undefined) {
      collectNodes(vnode.props.children, predicate, out);
    }
  }
  return out;
}

describe("Accounts Cards & List quota bars", () => {
  it("renders Meter bars for every quota pool and every quota window in both AccountCard and AccountRow", async () => {
    const output = await build({
      stdin: {
        contents: `
          export { AccountCard, AccountRow } from "./src/web/pages/Accounts.tsx";
          export { Meter } from "./src/web/components/ui.tsx";
        `,
        resolveDir: process.cwd(),
      },
      bundle: true,
      write: false,
      format: "esm",
      platform: "node",
      jsx: "automatic",
      jsxImportSource: "preact",
      plugins: [
        {
          name: "browser-state-stub",
          setup(builder) {
            builder.onLoad({ filter: /src\/web\/state\/(router|store|actions|prefs)\.ts$/ }, () => ({
              contents: `
                export const now = { value: Date.parse("2026-12-06T12:00:00Z") };
                export const accounts = { value: [] };
                export const masked = { value: false };
                export const masker = { value: { name: (s) => s, email: (s) => s, text: (s) => s } };
                export const overview = { value: { maxConcurrentRequestsPerAccount: 5, operatorControls: { googleKickstartEnabled: false } } };
                export const route = { value: {} };
                export const query = { value: new URLSearchParams() };
                export const actions = {};
                export const confirmRequest = { value: null };
                export const toasts = { value: [] };
                export function dismissToast() {}
                export const BASE = "/dashboard";
                export function navigate() {}
                export function accountPath(e) { return "/dashboard/accounts/" + encodeURIComponent(e); }
                export function setQuery() {}
                export function readPref(_k, d) { return d; }
                export function writePref() {}
              `,
              loader: "js",
            }));
          },
        },
      ],
    });

    const mod = await import(
      `data:text/javascript;base64,${Buffer.from(output.outputFiles[0].text).toString("base64")}`
    );

    const sampleAccount: DashboardAccount = {
      id: "acc-1",
      email: "user@example.com",
      label: "User Example",
      provider: "antigravity-agy",
      tier: "pro",
      proDetected: true,
      status: "active",
      healthScore: 1,
      totalRequests: 12,
      requestsSinceRotation: 4,
      dailyRequestCount: 12,
      dailyAccountStopRequests: 1000,
      dailyProjectRequestCount: 12,
      dailyProjectStopRequests: 1000,
      inFlightRequests: 0,
      inFlightByModel: {},
      activeForModels: ["agy:gemini"],
      lastUsed: 0,
      lastError: null,
      consecutiveErrors: 0,
      cooldownsByModel: {},
      allowFreshWindowStartsOverride: false,
      effectiveFreshWindowStartsAllowed: true,
      hasValidToken: true,
      tokenBucket: { enabled: false, tokens: 50, capacity: 50, nextRefillAt: null },
      quota: [
        {
          modelKey: "agy:gemini",
          displayName: "Gemini Models",
          providerId: "antigravity-agy",
          percentRemaining: 84,
          resetTime: "2026-12-06T16:00:00Z",
          timerType: "5h",
          windows: [
            { id: "gem-5h", window: "5h", label: "Five Hour Limit", percentRemaining: 84, resetTime: "2026-12-06T16:00:00Z", active: true },
            { id: "gem-7d", window: "weekly", label: "Weekly Limit", percentRemaining: 92, resetTime: "2026-12-12T00:00:00Z", active: true },
          ],
        },
        {
          modelKey: "agy:claude",
          displayName: "Claude and GPT models",
          providerId: "antigravity-agy",
          percentRemaining: 50,
          resetTime: "2026-12-09T00:00:00Z",
          timerType: "7d",
          windows: [
            { id: "c-5h", window: "5h", label: "Five Hour Limit", percentRemaining: 100, resetTime: null, active: false },
            { id: "c-7d", window: "weekly", label: "Weekly Limit", percentRemaining: 50, resetTime: "2026-12-09T00:00:00Z", active: true },
          ],
        },
        {
          modelKey: "monthly",
          displayName: "Monthly",
          providerId: "ollama",
          percentRemaining: 70,
          resetTime: null,
          timerType: "monthly",
        },
        {
          modelKey: "session",
          displayName: "Session",
          providerId: "ollama",
          percentRemaining: 95,
          resetTime: null,
          timerType: "5h",
        },
        {
          modelKey: "openai-codex",
          displayName: "Codex",
          providerId: "openai-codex",
          percentRemaining: 60,
          resetTime: null,
          timerType: "5h",
          windows: [
            { id: "cx-5h", window: "5h", label: "5h window", percentRemaining: 60, resetTime: null, active: true },
            { id: "cx-7d", window: "7d", label: "7d window", percentRemaining: 80, resetTime: null, active: true },
          ],
        },
        {
          modelKey: "opencode-zen",
          displayName: "Zen",
          providerId: "opencode-zen",
          percentRemaining: 100,
          resetTime: null,
          timerType: "monthly",
        },
      ],
    };

    // Unwrap memo if needed
    const AccountCard = mod.AccountCard.type ?? mod.AccountCard;
    const AccountRow = mod.AccountRow.type ?? mod.AccountRow;
    const MeterComp = mod.Meter;

    // Expand Meter calls inside a rendered tree
    const expandTree = (vnode: unknown): unknown => {
      if (!vnode || typeof vnode !== "object") return vnode;
      if (Array.isArray(vnode)) return vnode.map(expandTree);
      const vn = vnode as { type?: unknown; props?: Record<string, unknown> };
      if (typeof vn.type === "function") {
        const fn = (vn.type as { type?: (p: Record<string, unknown>) => unknown }).type ?? (vn.type as (p: Record<string, unknown>) => unknown);
        if (fn.name === "Menu") return null;
        return expandTree(fn(vn.props || {}));
      }
      if (vn.props?.children !== undefined) {
        return {
          ...vn,
          props: { ...vn.props, children: expandTree(vn.props.children) },
        };
      }
      return vn;
    };

    const cardTree = expandTree(
      AccountCard({
        account: sampleAccount,
        displayName: "user@example.com",
        displayEmail: "user@example.com",
        selected: false,
        maxConcurrent: 5,
      }),
    );
    const rowTree = expandTree(
      AccountRow({
        account: sampleAccount,
        displayName: "user@example.com",
        displayEmail: "user@example.com",
        selected: false,
        maxConcurrent: 5,
      }),
    );

    assert.ok(MeterComp);
    const cardMeters = collectNodes(cardTree, (el) => el.type === "span" && el.props.role === "meter");
    const rowMeters = collectNodes(rowTree, (el) => el.type === "span" && el.props.role === "meter");

    // Pools with windows render their window bars directly (no duplicate summary bar):
    // agy:gemini (2) + agy:claude (2) + ollama monthly (1) + ollama session (1) + codex (2) + zen (1) = 9 bars
    assert.equal(cardMeters.length, 9);
    assert.equal(rowMeters.length, 9);

    const cardLabels = cardMeters.map((m) => String(m.props["aria-label"]));
    const rowLabels = rowMeters.map((m) => String(m.props["aria-label"]));
    for (const expected of [
      "Gemini Models Five Hour Limit quota",
      "Gemini Models Weekly Limit quota",
      "Claude and GPT models Five Hour Limit quota",
      "Claude and GPT models Weekly Limit quota",
      "Monthly quota",
      "Session quota",
      "Codex 5h window quota",
      "Codex 7d window quota",
      "Zen quota",
    ]) {
      assert.ok(cardLabels.includes(expected), `Card missing bar for: ${expected}`);
      assert.ok(rowLabels.includes(expected), `Row missing bar for: ${expected}`);
    }
    assert.ok(!cardLabels.includes("Gemini Models quota"), "Card must not render duplicate summary bar when windows exist");
    assert.ok(!rowLabels.includes("Gemini Models quota"), "Row must not render duplicate summary bar when windows exist");
  });
});
