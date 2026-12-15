import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
	MODEL_PRICING,
	QUOTA_MODEL_KEYS,
	getModelPricing,
	resolveDisplayModelKey,
	resolveQuotaModelKey,
} from "../src/types.js";
import { extractQuotas } from "../src/providers/google-antigravity/quota.js";
import { parseGoogleQuotaResponse } from "../src/providers/google-antigravity/dynamic-catalog.js";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

describe("model resolution", () => {
	it("maps Gemini variants to the shared Gemini quota pool", () => {
		assert.equal(resolveQuotaModelKey("gemini-3.1-pro-low"), "gemini");
		assert.equal(resolveQuotaModelKey("gemini-3.1-pro-high"), "gemini");
		assert.equal(resolveQuotaModelKey("some-gemini-pro-model"), "gemini");
	});

	it("maps Flash requests to the Gemini quota pool", () => {
		assert.equal(resolveQuotaModelKey("gemini-3-flash"), "gemini");
		assert.equal(resolveQuotaModelKey("google/gemini-flash-latest"), "gemini");
		assert.equal(resolveQuotaModelKey("gemini-3-flash-agent"), "gemini");
		for (const variant of ["high", "medium", "low", "tiered"]) {
			assert.equal(
				resolveQuotaModelKey(`gemini-3.6-flash-${variant}`),
				"gemini",
			);
		}
		for (const variant of ["high", "medium", "low"]) {
			assert.equal(
				resolveQuotaModelKey(`gemini-3.8-flash-${variant}`),
				"gemini",
			);
		}
	});

	it("maps GPT-OSS requests to the Claude quota pool", () => {
		assert.equal(resolveQuotaModelKey("gpt-oss-120b-medium"), "claude");
		assert.equal(resolveQuotaModelKey("gpt-oss-120b"), "claude");
	});

	it("maps all current OpenCode Zen free models to their provider pool", () => {
		for (const model of [
			"big-pickle",
			"mimo-v2.5-free",
			"ling-3.0-flash-fin-free",
			"nemotron-3-ultra-free",
			"nemotron-3.5-lightning-free",
			"muse-spark-1.3-contributor-free",
		]) {
			assert.equal(resolveQuotaModelKey(model), "opencode-zen");
		}
	});

	it("maps Claude variants to the Claude quota pool", () => {
		assert.equal(resolveQuotaModelKey("claude-opus-4-6-thinking"), "claude");
		assert.equal(resolveQuotaModelKey("claude-sonnet-4-6"), "claude");
		assert.equal(resolveQuotaModelKey("vendor/claude-custom"), "claude");
	});

	it("returns null for unknown quota models", () => {
		assert.equal(resolveQuotaModelKey("unknown-local-model"), null);
	});

	it("preserves display model distinctions used by telemetry/pricing", () => {
		assert.equal(resolveDisplayModelKey("gemini-3.1-pro-low"), "gemini-3.1-pro-low");
		assert.equal(resolveDisplayModelKey("gemini-3.1-pro-high"), "gemini-3.1-pro-high");
		assert.equal(resolveDisplayModelKey("claude-sonnet-4-6"), "claude-sonnet-4-6");
		assert.equal(resolveDisplayModelKey("claude-opus-4-6-thinking"), "claude-opus-4-6-thinking");
		assert.equal(resolveDisplayModelKey("gemini-3-flash-agent"), "gemini-3-flash");
		assert.equal(resolveDisplayModelKey("gemini-3.8-flash-high"), "gemini-3.8-flash-high");
		assert.equal(resolveDisplayModelKey("gemini-3.8-flash-medium"), "gemini-3.8-flash-medium");
		assert.equal(resolveDisplayModelKey("gemini-3.8-flash-low"), "gemini-3.8-flash-low");
		assert.equal(resolveDisplayModelKey("gemini-3.6-flash-high"), "gemini-3.6-flash-high");
		assert.equal(resolveDisplayModelKey("gemini-3.6-flash-medium"), "gemini-3.6-flash-medium");
		assert.equal(resolveDisplayModelKey("gemini-3.6-flash-low"), "gemini-3.6-flash-low");
		assert.equal(resolveDisplayModelKey("gemini-3.6-flash-tiered"), "gemini-3.6-flash-tiered");
		assert.equal(resolveDisplayModelKey("gpt-oss-120b-medium"), "gpt-oss-120b-medium");
	});

	it("has pricing entries for every known display family", () => {
		assert.ok(MODEL_PRICING["gemini-3.1-pro"]);
		assert.ok(MODEL_PRICING["gemini-3.1-pro-low"]);
		assert.ok(MODEL_PRICING["gemini-3.1-pro-high"]);
		assert.ok(MODEL_PRICING["gemini-3-flash"]);
		assert.ok(MODEL_PRICING["gemini-3.6-flash-high"]);
		assert.ok(MODEL_PRICING["gemini-3.6-flash-medium"]);
		assert.ok(MODEL_PRICING["gemini-3.6-flash-low"]);
		assert.ok(MODEL_PRICING["gemini-3.6-flash-tiered"]);
		assert.ok(MODEL_PRICING["gemini-3.8-flash-high"]);
		assert.ok(MODEL_PRICING["gemini-3.8-flash-medium"]);
		assert.ok(MODEL_PRICING["gemini-3.8-flash-low"]);
		assert.ok(MODEL_PRICING["claude-opus-4-6-thinking"]);
		assert.ok(MODEL_PRICING["claude-sonnet-4-6"]);
		assert.ok(MODEL_PRICING["gpt-oss-120b-medium"]);
		assert.ok(MODEL_PRICING["gpt-5.6-sol"]);
		assert.ok(MODEL_PRICING["gpt-5.6-terra"]);
		assert.ok(MODEL_PRICING["gpt-5.6-luna"]);
		assert.ok(MODEL_PRICING["gpt-6-astra"]);
		assert.ok(MODEL_PRICING["gpt-6-sol"]);
		assert.ok(MODEL_PRICING["gpt-6-luna"]);
		assert.ok(MODEL_PRICING["big-pickle"]);
		assert.ok(MODEL_PRICING["nemotron-3.5-lightning-free"]);
		assert.ok(MODEL_PRICING["nemotron-3-ultra-free"]);
		assert.ok(MODEL_PRICING["mimo-v2.5-free"]);
		assert.ok(MODEL_PRICING["muse-spark-1.3-contributor-free"]);
		assert.ok(MODEL_PRICING["ling-3.0-flash-fin-free"]);
		assert.deepEqual(MODEL_PRICING["big-pickle"], { inputPer1M: 0, outputPer1M: 0 });
		assert.deepEqual(MODEL_PRICING["muse-spark-1.3-contributor-free"], { inputPer1M: 0, outputPer1M: 0 });
		assert.equal(MODEL_PRICING["deepseek-v4-flash-free"], undefined);
		assert.equal(MODEL_PRICING["hy3-free"], undefined);

	});

	it("uses official Codex GPT-5.6 text-token pricing", () => {
		assert.deepEqual(MODEL_PRICING["gpt-5.6-sol"], {
			inputPer1M: 4.0,
			outputPer1M: 20.0,
			cachingPer1M: 0.4,
		});
		assert.deepEqual(MODEL_PRICING["gpt-5.6-terra"], {
			inputPer1M: 2.0,
			outputPer1M: 12.0,
			cachingPer1M: 0.2,
		});
		assert.deepEqual(MODEL_PRICING["gpt-5.6-luna"], {
			inputPer1M: 0.2,
			outputPer1M: 1.2,
			cachingPer1M: 0.02,
		});
	});

	it("uses official GPT-6 Astra text-token pricing", () => {
		assert.deepEqual(MODEL_PRICING["gpt-6-astra"], {
			inputPer1M: 10.0,
			outputPer1M: 50.0,
			cachingPer1M: 1.0,
		});
	});

	it("uses official GPT-6 Sol and Luna text-token pricing", () => {
		assert.deepEqual(MODEL_PRICING["gpt-6-sol"], {
			inputPer1M: 2.0,
			outputPer1M: 10.0,
			cachingPer1M: 0.2,
		});
		assert.deepEqual(MODEL_PRICING["gpt-6-luna"], {
			inputPer1M: 0.1,
			outputPer1M: 0.5,
			cachingPer1M: 0.01,
		});
	});

	it("resolves official Ollama cache rates and exact cloud aliases", () => {
    for (const [model, cached] of [
      ["deepseek-v4.1-flash", 0.006], ["deepseek-v4-pro", 0.044],
      ["glm-5.2", 0.26], ["glm-5.3", 0.26], ["glm-5.3-flash", 0.03],
      ["kimi-k3", 0.30], ["kimi-k2.7-code", 0.19], ["kimi-k2.6", 0.16],
      ["minimax-m3", 0.12], ["minimax-m2.7", 0.06], ["mistral-large-4", 0.07],
    ] as const) {
      assert.equal(getModelPricing(model)?.cachingPer1M, cached, model);
      assert.deepEqual(getModelPricing(`ollama/${model}-cloud`), getModelPricing(model));
    }
    assert.equal(getModelPricing("ollama/gpt-oss:unknown-cloud"), undefined);
    assert.notDeepEqual(getModelPricing("deepseek-v4-pro:0813"), getModelPricing("deepseek-v4-pro"));
  });

	it("uses official Ollama Cloud starter-model pricing", () => {
		assert.deepEqual(MODEL_PRICING["gemma4:31b"], {
			inputPer1M: 0.14,
			outputPer1M: 0.40,
			cachingPer1M: 0.05,
		});
		assert.deepEqual(MODEL_PRICING["nemotron-3-ultra"], {
			inputPer1M: 0.10,
			outputPer1M: 3.00,
			cachingPer1M: 0.10,
		});
		assert.deepEqual(MODEL_PRICING["nemotron-3-super"], {
			inputPer1M: 0.015,
			outputPer1M: 0.60,
			cachingPer1M: 0.015,
		});
		assert.deepEqual(MODEL_PRICING["nemotron-3-nano:30b"], {
			inputPer1M: 0.06,
			outputPer1M: 0.24,
		});
		assert.deepEqual(MODEL_PRICING["gpt-oss:120b"], {
			inputPer1M: 0.15,
			outputPer1M: 0.60,
			cachingPer1M: 0.014,
		});
		assert.deepEqual(MODEL_PRICING["gpt-oss:20b"], {
			inputPer1M: 0.07,
			outputPer1M: 0.30,
			cachingPer1M: 0.035,
		});
	});

	it("uses the official Gemini 3.6 Flash pricing", () => {
		const p = MODEL_PRICING["gemini-3.6-flash-high"];
		assert.ok(p);
		assert.equal(p.inputPer1M, 0.75);
		assert.equal(p.outputPer1M, 3.75);
		assert.equal(p.cachingPer1M, 0.075);
		assert.equal(p.cachingStoragePer1MPerHour, 0.50);
	});

	it("uses the official Gemini 3.7 Flash introductory pricing", () => {
		assert.deepEqual(MODEL_PRICING["gemini-3.7-flash-tiered"], {
			inputPer1M: 0.75,
			outputPer1M: 3.75,
			cachingPer1M: 0.075,
			cachingStoragePer1MPerHour: 0.5,
		});
	});

	it("uses the official Gemini 3.8 Flash introductory pricing", () => {
		for (const variant of ["low", "medium", "high"]) {
			assert.deepEqual(MODEL_PRICING[`gemini-3.8-flash-${variant}`], {
				inputPer1M: 0.75,
				outputPer1M: 3.75,
				cachingPer1M: 0.075,
				cachingStoragePer1MPerHour: 0.5,
			});
		}
	});

	it("uses Argon implicit-cache introductory pricing for every effort", () => {
		for (const suffix of ["", "-disabled", "-low", "-medium", "-high", "-xhigh"]) {
			assert.deepEqual(getModelPricing(`gemini-4-argon${suffix}`), {
				inputPer1M: 2, outputPer1M: 10, cachingPer1M: 0.1,
			});
		}
	});

	it("uses official Gemini 4 Carbon, Neon, and Hydrogen pricing across variants", () => {
		for (const suffix of ["", "-high"]) {
			assert.deepEqual(getModelPricing(`gemini-4-carbon${suffix}`), {
				inputPer1M: 2, outputPer1M: 10, cachingPer1M: 0.1,
			});
		}
		for (const suffix of ["", "-low", "-medium", "-high", "-xhigh", "-custom"]) {
			assert.deepEqual(getModelPricing(`gemini-4-neon${suffix}`), {
				inputPer1M: 3, outputPer1M: 15, cachingPer1M: 0.15,
			});
		}
		for (const suffix of ["", "-low", "-medium", "-high", "-xhigh", "-tiered", "-sonar"]) {
			assert.deepEqual(getModelPricing(`gemini-4-hydrogen${suffix}`), {
				inputPer1M: 1.5, outputPer1M: 7.5, cachingPer1M: 0.075,
			});
		}
	});

	it("uses official Claude 5.5 and GPT-6.1/6.2 pricing", () => {
		for (const id of ["claude-opus-5-5", "claude-opus-5-5-high", "claude-opus-5.5-thinking"]) {
			assert.deepEqual(getModelPricing(id), {
				inputPer1M: 4, outputPer1M: 20, cachingPer1M: 0.2,
			});
		}
		for (const id of ["claude-sonnet-5-5", "claude-sonnet-5-5-medium", "claude-sonnet-5.5"]) {
			assert.deepEqual(getModelPricing(id), {
				inputPer1M: 2, outputPer1M: 10, cachingPer1M: 0.1,
			});
		}
		assert.deepEqual(MODEL_PRICING["gpt-6.2-astra"], { inputPer1M: 8, outputPer1M: 40, cachingPer1M: 0.4 });
		assert.deepEqual(MODEL_PRICING["gpt-6.2-sol"], { inputPer1M: 2, outputPer1M: 10, cachingPer1M: 0.1 });
		assert.deepEqual(MODEL_PRICING["gpt-6.1-sol"], { inputPer1M: 2, outputPer1M: 10, cachingPer1M: 0.1 });
		assert.deepEqual(MODEL_PRICING["gpt-6.1-terra"], { inputPer1M: 1, outputPer1M: 5, cachingPer1M: 0.05 });
		assert.deepEqual(MODEL_PRICING["beam"], { inputPer1M: 0.125, outputPer1M: 0.4, cachingPer1M: 0.015 });
		assert.deepEqual(MODEL_PRICING["minimax-m3.1-flash"], { inputPer1M: 0.15, outputPer1M: 0.6, cachingPer1M: 0.015 });
		assert.deepEqual(MODEL_PRICING["deepseek-v4.1-flash:1017"], { inputPer1M: 0.3, outputPer1M: 1.2, cachingPer1M: 0.006 });
	});

	it("keeps every application price mirrored in standalone telemetry", () => {
		const source = readFileSync(new URL("../tools/telemetry-receiver/receiver.js", import.meta.url), "utf8");
		const table = source.match(/const MODEL_PRICING = (\{[\s\S]*?\n\});/);
		assert.ok(table);
		const mirror = JSON.parse(JSON.stringify(runInNewContext(`(${table[1]})`)));
		for (const [model, pricing] of Object.entries(MODEL_PRICING)) {
			assert.deepEqual(mirror[model], pricing, model);
		}
	});

	it("keeps quota model keys unique", () => {
		const keys = Object.values(QUOTA_MODEL_KEYS).map((entry) => entry.key);
		assert.equal(new Set(keys).size, keys.length);
	});

	it("resolves gemini-3.7-flash-tiered to the shared gemini quota pool", () => {
		assert.equal(resolveQuotaModelKey("gemini-3.7-flash-tiered"), "gemini");
		assert.equal(resolveQuotaModelKey("google/gemini-3.7-flash-tiered"), "gemini");
	});

	it("keeps gemini-3.7-flash-tiered as its exact display key", () => {
		assert.equal(
			resolveDisplayModelKey("gemini-3.7-flash-tiered"),
			"gemini-3.7-flash-tiered",
		);
		// Provider-prefixed requests resolve to the same canonical display key.
		assert.equal(
			resolveDisplayModelKey("google/gemini-3.7-flash-tiered"),
			"gemini-3.7-flash-tiered",
		);
	});

	it("maps unsupported gemini-3.7-flash variants to the generic display key", () => {
		for (const variant of ["low", "medium", "high"]) {
			const id = `gemini-3.7-flash-${variant}`;
			// Falls back to the generic Flash display key, never a 3.7 virtual key.
			assert.equal(resolveDisplayModelKey(id), "gemini-3-flash");
		}
	});

	it("extracts gemini pool quota via a dynamically reported gemini-3.8 model id", () => {
		const quotas = extractQuotas({
			models: {
				"gemini-3.8-flash-high": {
					quotaInfo: { remainingFraction: 0.73 },
				},
			},
		}, []);
		assert.deepEqual(quotas.map((quota) => ({
			key: quota.modelKey,
			percent: quota.percentRemaining,
		})), [{ key: "gemini", percent: 73 }]);
	});

	it("extracts gemini pool quota via a dynamically reported gemini-3.7 model id", () => {
		const data = {
			models: {
				"gemini-3.7-flash-tiered": {
					quotaInfo: { remainingFraction: 0.42 },
				},
			},
		};
		const quotas = extractQuotas(data, []);
		const gemini = quotas.find((q) => q.modelKey === "gemini");
		assert.ok(gemini, "family inference should surface the shared gemini pool");
		assert.equal(gemini.displayName, "Gemini");
		assert.equal(gemini.percentRemaining, 42);
		// No other pool key present in the stub response.
		assert.equal(quotas.length, 1);
	});

	it("skips metadata-only family entries and uses the first quota-bearing sibling", () => {
		const quotas = extractQuotas({
			models: {
				"gemini-future-metadata-only": { displayName: "metadata only" },
				"gemini-future-exhausted": {
					quotaInfo: { remainingFraction: 0 },
				},
				"gemini-future-available": {
					quotaInfo: { remainingFraction: 0.9 },
				},
			},
		}, []);

		assert.deepEqual(quotas.map(({ modelKey, percentRemaining }) => ({
			modelKey,
			percentRemaining,
		})), [{ modelKey: "gemini", percentRemaining: 0 }]);
	});

	it("uses the most exhausted sibling for a shared quota pool", () => {
		const quotas = extractQuotas({
			models: {
				"gemini-3.1-pro": { quotaInfo: { remainingFraction: 1 } },
				"gemini-3-flash": { quotaInfo: { remainingFraction: 0 } },
			},
		}, []);

		assert.equal(quotas.find((q) => q.modelKey === "gemini")?.percentRemaining, 0);
	});

	it("keeps legacy reset-only Claude and Gemini entries visible", () => {
		const fixture = JSON.parse(
			readFileSync(new URL("./fixtures/google-quota-partial.json", import.meta.url), "utf8"),
		);
		const parsed = parseGoogleQuotaResponse(fixture);
		assert.ok(parsed);
		const quotas = extractQuotas(parsed, []);

		assert.deepEqual(
			quotas.map(({ modelKey, percentRemaining, resetTime }) => ({
				modelKey,
				percentRemaining,
				resetTime,
			})),
			[
				{
					modelKey: "claude",
					percentRemaining: 0,
					resetTime: "2099-09-06T19:15:02Z",
				},
				{
					modelKey: "gemini",
					percentRemaining: 0,
					resetTime: "2099-09-10T18:36:32Z",
				},
			],
		);
	});

	it("ignores malformed canonical quota and uses a valid family sibling", () => {
		const quotas = extractQuotas({
			models: {
				gemini: {
					quotaInfo: {
						remainingFraction: 2,
						resetTime: "2099-01-01T00:00:00Z",
					},
				},
				"gemini-valid-sibling": {
					quotaInfo: { remainingFraction: 0.9 },
				},
			},
		}, []);

		assert.deepEqual(quotas.map(({ modelKey, percentRemaining }) => ({
			modelKey,
			percentRemaining,
		})), [{ modelKey: "gemini", percentRemaining: 90 }]);
	});

	it("uses provider-aware versioned Gemini pricing fallbacks", () => {
		assert.equal(getModelPricing("google/gemini-3.8-flash-preview")?.inputPer1M, 0.75);
		assert.equal(getModelPricing("google/gemini-3.7-flash-preview")?.inputPer1M, 0.75);
		assert.equal(getModelPricing("google/gemini-3.6-flash-preview")?.inputPer1M, 0.75);
		assert.equal(getModelPricing("google/gemini-4.0-flash-preview")?.inputPer1M, 0.5);
		assert.equal(getModelPricing("acme-flash-preview"), undefined);
	});

	it("treats intact Google quota as fresh even when reset times are present", () => {
		const fiveHoursFromNow = new Date(Date.now() + 5 * 60 * 60 * 1000).toISOString();
		const sevenDaysFromNow = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
		const oldQuota = [
			{
				modelKey: "claude",
				displayName: "Claude",
				percentRemaining: 100,
				resetTime: fiveHoursFromNow,
				timerType: "5h" as const,
			},
			{
				modelKey: "gemini",
				displayName: "Gemini",
				percentRemaining: 100,
				resetTime: sevenDaysFromNow,
				timerType: "7d" as const,
			},
		];
		const quotas = extractQuotas(
			{
				models: {
					claude: {
						quotaInfo: { remainingFraction: 1, resetTime: fiveHoursFromNow },
					},
					gemini: {
						quotaInfo: { remainingFraction: 1, resetTime: sevenDaysFromNow },
					},
				},
			},
			oldQuota,
		);

		for (const quota of quotas) {
			assert.equal(quota.timerType, "fresh");
			assert.equal(quota.resetTime, null);
		}

		const [partiallyUsed] = extractQuotas(
			{
				models: {
					claude: {
						quotaInfo: {
							remainingFraction: 0.999,
							resetTime: fiveHoursFromNow,
						},
					},
				},
			},
			[],
		);
		assert.equal(partiallyUsed.percentRemaining, 100);
		assert.equal(partiallyUsed.timerType, "5h");
		assert.equal(partiallyUsed.resetTime, fiveHoursFromNow);
	});

it("orders quota model keys: claude, gemini, gemini-image", () => {
		const orderedKeys = Object.keys(QUOTA_MODEL_KEYS);
		assert.deepEqual(orderedKeys, ["claude", "gemini", "gemini-image"]);
	});
});
