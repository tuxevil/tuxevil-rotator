import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";

const testDir = mkdtempSync(join(tmpdir(), "rotator-image-pool-"));
process.env.TUXEVIL_ROTATOR_DIR = testDir;
process.env.PI_ROTATOR_DIR = testDir;
delete process.env.DATABASE_URL;
delete process.env.TUXEVIL_ROTATOR_DATABASE_URL;
delete process.env.PI_ROTATOR_DATABASE_URL;
process.env.ANTIGRAVITY_CLIENT_ID = "test-client-id";
process.env.ANTIGRAVITY_CLIENT_SECRET = "test-client-secret";

let AccountRotator: typeof import("../src/rotator.js").AccountRotator;
let closeDb: typeof import("../src/db-store.js").closeDb;
let accessEvidenceStore: typeof import("../src/access-evidence.js").accessEvidenceStore;
let types: typeof import("../src/types.js");
let quotaModule: typeof import("../src/providers/google-antigravity/quota.js");
let dynamicCatalogModule: typeof import("../src/providers/google-antigravity/dynamic-catalog.js");

before(async () => {
  ({ AccountRotator } = await import("../src/rotator.js"));
  ({ accessEvidenceStore } = await import("../src/access-evidence.js"));
  const db = await import("../src/db-store.js");
  closeDb = db.closeDb;
  await db.initDb();
  types = await import("../src/types.js");
  quotaModule = await import("../src/providers/google-antigravity/quota.js");
  dynamicCatalogModule = await import("../src/providers/google-antigravity/dynamic-catalog.js");
});

after(async () => {
  await closeDb();
  rmSync(testDir, { recursive: true, force: true });
});

describe("image models get their own quota pool (gemini-image)", () => {
  it("resolves pool keys separately from text Gemini models", () => {
    assert.equal(types.resolveQuotaModelKey("gemini-nano-banana-3"), "gemini-image");
    assert.equal(types.resolveQuotaModelKey("gemini-3.1-flash-image"), "gemini-image");
    assert.equal(types.resolveQuotaModelKey("imagen-4"), "gemini-image");
    assert.equal(types.resolveQuotaModelKey("gemini-3.8-flash"), "gemini");
    assert.equal(types.resolveQuotaModelKey("gemini-4-hydrogen-high"), "gemini");
    assert.equal(types.resolveQuotaModelKey("claude-sonnet-4-6"), "claude");

    const infer = dynamicCatalogModule.DynamicModelRegistry.inferFamilyAndPool;
    assert.deepEqual(infer("gemini-nano-banana-3"), {
      family: "gemini",
      quotaPool: "gemini-image",
    });
    assert.equal(infer("gemini-3.8-flash-high").quotaPool, "gemini");
    assert.equal(infer("gemini-3.1-flash-image").quotaPool, "gemini-image");
    assert.equal(infer("imagen-4").quotaPool, "gemini-image");
  });

  it("fallback quota aggregation keeps an exhausted image pool from dragging the text pool to 0%", () => {
    const now = Date.now();
    const reset = new Date(now + 2 * 24 * 3600_000).toISOString();
    const quotas = quotaModule.extractQuotas(
      {
        models: {
          "gemini-3.8-flash": {
            displayName: "Gemini 3.8 Flash",
            quotaInfo: { remainingFraction: 0.8, resetTime: reset },
          },
          "gemini-4-hydrogen": {
            displayName: "Gemini 4 Hydrogen",
            quotaInfo: { remainingFraction: 0.9, resetTime: reset },
          },
          "gemini-nano-banana-3": {
            displayName: "Nano Banana 3",
            quotaInfo: { remainingFraction: 0, resetTime: reset },
          },
        },
      },
      [],
      undefined,
      now,
    );

    const text = quotas.find((q) => q.modelKey === "gemini")!;
    assert.ok(text, "gemini text pool row exists");
    assert.equal(text.percentRemaining, 80, "text pool uses most-exhausted TEXT sibling, not nano-banana");
    const image = quotas.find((q) => q.modelKey === "gemini-image")!;
    assert.ok(image, "gemini-image pool row exists");
    assert.equal(image.percentRemaining, 0);
    assert.equal(image.displayName, "Gemini Image");
  });

  it("summary pool mapping never assigns image models to the text Gemini group", () => {
    const now = Date.now();
    const reset5h = new Date(now + 3 * 3600_000).toISOString();
    const resetWeekly = new Date(now + 2 * 24 * 3600_000).toISOString();
    const data = {
      models: {
        "gemini-3.8-flash-high": {
          displayName: "Gemini 3.8 Flash (High)",
          quotaInfo: { remainingFraction: 0.85, resetTime: reset5h },
        },
        "gemini-nano-banana-3": {
          displayName: "Nano Banana 3",
          quotaInfo: { remainingFraction: 0, resetTime: resetWeekly },
        },
      },
    };
    const summary = {
      groups: [
        {
          displayName: "Gemini Models",
          // Even if Google lists the image model inside the text group…
          description: "Models within this group: Gemini 3.8 Flash, Nano Banana 3",
          buckets: [
            { bucketId: "gemini-weekly", displayName: "Weekly Limit Remaining", window: "weekly", resetTime: resetWeekly, remainingFraction: 0.39 },
            { bucketId: "gemini-5h", displayName: "Five Hour Limit Remaining", window: "5h", resetTime: reset5h, remainingFraction: 0.85 },
          ],
        },
      ],
    };
    const map = quotaModule.buildSummaryModelPoolMap(data as never, summary as never);
    assert.equal(map.get("gemini-nano-banana-3"), "gemini-image");
    assert.equal(map.get("gemini-3.8-flash-high"), "gemini");

    const quotas = quotaModule.extractQuotas(data as never, [], summary as never, now);
    const text = quotas.find((q) => q.modelKey === "gemini")!;
    assert.ok(text);
    assert.notEqual(text.percentRemaining, 0, "summary text pool is not dragged to 0 by nano-banana");
  });

  it("a nano-banana 429 cooldown blocks only the image pool, not Gemini text models", async () => {
    const rotator = new AccountRotator({
      proxyPort: 51200,
      requestsPerRotation: 5,
      rotateOnQuotaDrop: 20,
      quotaPollIntervalMs: 300_000,
      maxConcurrentRequestsPerAccount: 5,
      accounts: [
        {
          email: "img@example.com",
          tier: "pro",
          credentials: [{ provider: "google-antigravity", refreshToken: "r1", projectId: "project-img" }],
        },
      ],
    });
    rotator.stopQuotaPolling();
    const internal = rotator as unknown as {
      accounts: Array<{
        config: NonNullable<ConstructorParameters<typeof AccountRotator>[0]>["accounts"][number];
        accessToken: string;
        tokenExpires: number;
        cooldownsByModel: Record<string, number>;
        quota: Array<Record<string, unknown>>;
      }>;
      isAvailableForModel: (account: unknown, modelKey: string, now: number) => boolean;
    };
    const acc = internal.accounts[0];
    acc.accessToken = "access-img";
    acc.tokenExpires = Date.now() + 60_000;
    acc.quota = ["gemini", "gemini-image", "claude"].map((modelKey) => ({
      modelKey,
      displayName: modelKey,
      percentRemaining: 100,
      resetTime: null,
      timerType: "fresh",
      providerId: "google-antigravity",
    }));
    accessEvidenceStore().declarePlan(acc.config, "google-antigravity", "enterprise");

    const NANO = "gemini-nano-banana-3";
    const TEXT = "gemini-3.8-flash";
    const nanoKey = rotator.resolveQuotaModelKeyForDisplay(NANO);
    const textKey = rotator.resolveQuotaModelKeyForDisplay(TEXT);
    assert.equal(nanoKey, "gemini-image");
    assert.equal(textKey, "gemini");

    // Sanity: both models route to the account before any cooldown.
    const nanoAcc = await rotator.getActiveAccount(NANO);
    assert.ok(nanoAcc, "nano-banana routes before cooldown");
    rotator.finishRequest(nanoAcc, nanoKey);
    const textAcc = await rotator.getActiveAccount(TEXT);
    assert.ok(textAcc, "text model routes before cooldown");
    rotator.finishRequest(textAcc, textKey);

    // Upstream weekly image quota exhausted: multi-hour retry like production.
    rotator.markExhausted(acc as never, NANO, 3600_000, "RESOURCE_EXHAUSTED", {
      providerId: "google-antigravity",
    });

    assert.ok((acc.cooldownsByModel["gemini-image"] ?? 0) > Date.now(), "image pool cooldown recorded");
    assert.equal(acc.cooldownsByModel["gemini"], undefined, "text pool cooldown untouched");
    assert.equal(
      acc.quota.find((q) => q.modelKey === "gemini")?.percentRemaining,
      100,
      "text quota display untouched",
    );
    assert.equal(acc.quota.find((q) => q.modelKey === "gemini-image")?.percentRemaining, 0);

    const now = Date.now();
    assert.equal(internal.isAvailableForModel(acc, nanoKey, now), false, "image model blocked by its pool cooldown");
    assert.equal(internal.isAvailableForModel(acc, textKey, now), true, "text model NOT blocked");

    const admitted = await rotator.getActiveAccount(TEXT);
    assert.ok(admitted, "text request still admitted after nano-banana 429");
    rotator.finishRequest(admitted, textKey);
  });
});
