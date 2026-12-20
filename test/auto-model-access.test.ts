import assert from "node:assert/strict";
import { it } from "node:test";
import { AccessEvidenceStore } from "../src/access-evidence.js";
import { evaluateAutoModelAccess } from "../src/auto-model-access.js";

const now = Date.parse("2026-10-31T12:00:00Z");

it("enforces the confirmed seven-model Ollama Free list", () => {
  const account = { email: "ollama@test", credentials: [{ provider: "ollama", apiKey: "test" }] };
  const store = new AccessEvidenceStore();
  const allowed = [
    "beam",
    "gemma4:31b",
    "gpt-oss:120b",
    "gpt-oss:20b",
    "nemotron-3-nano:30b",
    "nemotron-3-super",
    "nemotron-3-ultra",
  ];
  for (const model of allowed) {
    assert.equal(evaluateAutoModelAccess(account, "ollama", model, store, now).eligible, true, model);
  }
  assert.equal(evaluateAutoModelAccess(account, "ollama", "deepseek-v4.1-flash:1017", store, now).eligible, false);
  assert.equal(evaluateAutoModelAccess(account, "ollama", "future-free-model", store, now).eligible, false);
});

it("honors provider-specific plan evidence and never transfers a linked account tier to Codex", () => {
  const account = {
    email: "linked@test",
    tier: "plus" as const,
    provider: "google-antigravity",
    credentials: [
      { provider: "google-antigravity", refreshToken: "google" },
      { provider: "openai-codex", refreshToken: "codex", providerAccountId: "codex-id" },
    ],
  };
  const store = new AccessEvidenceStore();
  const unknownCodex = evaluateAutoModelAccess(account, "openai-codex", "gpt-6.1-terra", store, now);
  assert.equal(unknownCodex.plan, "unknown");
  assert.equal(unknownCodex.eligible, false);

  store.declarePlan(account, "openai-codex", "free", now);
  assert.equal(evaluateAutoModelAccess(account, "openai-codex", "gpt-6-luna", store, now).eligible, true);
  assert.equal(evaluateAutoModelAccess(account, "openai-codex", "gpt-6.1-terra", store, now).eligible, false);

  store.declarePlan(account, "openai-codex", "plus", now + 1);
  assert.equal(evaluateAutoModelAccess(account, "openai-codex", "gpt-6.1-terra", store, now + 1).eligible, true);
});

it("uses account/model 402 evidence as a temporary exclusion and re-enables after expiry", () => {
  const account = { email: "codex@test", credentials: [{ provider: "openai-codex", refreshToken: "codex", providerAccountId: "codex-id" }] };
  const store = new AccessEvidenceStore();
  store.declarePlan(account, "openai-codex", "free", now);
  store.observe(account, "openai-codex", "gpt-6-luna", "other", 402, "", false, now + 10);
  assert.equal(evaluateAutoModelAccess(account, "openai-codex", "gpt-6-luna", store, now + 100).eligible, false);
  assert.equal(evaluateAutoModelAccess(account, "openai-codex", "gpt-6-luna", store, now + 3_600_011).eligible, true);
});

it("keeps documented Codex Free models eligible on/after the 2026-12-20 review boundary (prod incident)", () => {
  // Production shape: tier=free, multi-provider account (Google + Codex +
  // Zen), no declared Codex plan evidence. The plan stays "unknown", so
  // eligibility comes from the documented-Free shortcut. The previous
  // reviewAfter=2026-12-20 flipped evaluateModelAccess to "unknown" at
  // 2026-12-20T00:00:00Z and every such account became ineligible, so
  // gpt-6-luna returned "all accounts exhausted" despite live quota.
  const account = {
    email: "linked-free@test",
    tier: "free" as const,
    provider: "google-antigravity",
    credentials: [
      { provider: "google-antigravity", refreshToken: "google" },
      { provider: "openai-codex", refreshToken: "codex", providerAccountId: "codex-id" },
      { provider: "opencode-zen", apiKey: "zen" },
    ],
  };
  const store = new AccessEvidenceStore();
  for (const at of [
    Date.parse("2026-12-19T23:59:00Z"),
    Date.parse("2026-12-20T00:01:00Z"),
    Date.parse("2026-12-20T12:00:00Z"),
  ]) {
    const decision = evaluateAutoModelAccess(account, "openai-codex", "gpt-6-luna", store, at);
    assert.equal(decision.plan, "unknown");
    assert.equal(decision.eligible, true, new Date(at).toISOString());
  }
});

it("limits Codex Free to the documented model IDs and fails closed on unknown plans", () => {
  const store = new AccessEvidenceStore();
  const account = { email: "free-codex@test", credentials: [{ provider: "openai-codex", refreshToken: "free", providerAccountId: "free" }] };
  assert.equal(evaluateAutoModelAccess(account, "openai-codex", "gpt-6.1-sol", store, now).eligible, false);
  assert.equal(evaluateAutoModelAccess(account, "openai-codex", "gpt-6-luna", store, now).eligible, true);
  store.declarePlan(account, "openai-codex", "free", now);
  for (const model of ["gpt-6-luna", "gpt-5.6-terra"]) {
    assert.equal(evaluateAutoModelAccess(account, "openai-codex", model, store, now).eligible, true, model);
  }
  for (const model of ["gpt-5.6-luna", "gpt-6.1-terra", "gpt-6.1-sol", "gpt-6.2-sol", "gpt-6-luna-extra"]) {
    assert.equal(evaluateAutoModelAccess(account, "openai-codex", model, store, now).eligible, false, model);
  }
});

it("applies the dated Antigravity Free legacy-model window", () => {
  const account = { email: "google@test", credentials: [{ provider: "google-antigravity", refreshToken: "google" }] };
  const store = new AccessEvidenceStore();
  store.declarePlan(account, "google-antigravity", "free", now);
  assert.equal(evaluateAutoModelAccess(account, "google-antigravity", "claude-opus-4-6-thinking", store, Date.parse("2026-11-17T23:59:59Z")).eligible, true);
  assert.equal(evaluateAutoModelAccess(account, "google-antigravity", "claude-opus-4-6-thinking", store, Date.parse("2026-11-18T00:00:00Z")).eligible, false);
});

it("applies the documented Gemini 4 plan distinctions", () => {
  const store = new AccessEvidenceStore();
  for (const [plan, expected] of [["free", [false, false, false]], ["pro-paid", [true, true, true]], ["ultra", [true, true, true]]] as const) {
    const account = { email: `${plan}@test`, credentials: [{ provider: "google-antigravity", refreshToken: plan }] };
    store.declarePlan(account, "google-antigravity", plan, now);
    for (const [i, model] of ["gemini-4-argon-high", "gemini-4-carbon-high", "gemini-4-hydrogen-high"].entries()) {
      assert.equal(evaluateAutoModelAccess(account, "google-antigravity", model, store, now).eligible, expected[i], `${plan} ${model}`);
    }
  }
});

it("does not permit a documented denial when the policy review becomes overdue", () => {
  const account = { email: "trial@test", credentials: [{ provider: "google-antigravity", refreshToken: "trial" }] };
  const store = new AccessEvidenceStore();
  const later = Date.parse("2026-12-21T00:00:00Z");
  store.declarePlan(account, "google-antigravity", "pro-trial", later);
  assert.equal(evaluateAutoModelAccess(account, "google-antigravity", "claude-opus-5-5-high", store, later).eligible, false);
});

it("keeps Antigravity Free and Plus auto candidates within their confirmed model list", () => {
  for (const plan of ["free", "plus"] as const) {
    const account = { email: `google-${plan}@test`, credentials: [{ provider: "google-antigravity", refreshToken: plan }] };
    const store = new AccessEvidenceStore();
    store.declarePlan(account, "google-antigravity", plan, now);
    for (const model of ["gemini-3.8-flash-high", "claude-sonnet-4-6-thinking", "claude-opus-4-6-thinking"]) {
      assert.equal(evaluateAutoModelAccess(account, "google-antigravity", model, store, now).eligible, true, `${plan} ${model}`);
    }
    for (const model of ["gemini-3-flash", "gemini-4-argon-high", "claude-sonnet-5-5", "unlisted-model"]) {
      assert.equal(evaluateAutoModelAccess(account, "google-antigravity", model, store, now).eligible, false, `${plan} ${model}`);
    }
  }
});
