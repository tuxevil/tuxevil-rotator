import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import {
	applyAntigravityTwinPayload,
	isAnthropicWireModel,
	normalizeFunctionResponseRoles,
} from "../src/providers/google-antigravity/twin-payload.js";

const call = { functionCall: { id: "c1", name: "run", args: {} } };
const result = { functionResponse: { id: "c1", name: "run", response: { output: "ok" } } };

afterEach(() => {
	delete process.env.TUXEVIL_ROTATOR_ANTIGRAVITY_NATIVE_TOOL_ROLES;
});

describe("Antigravity native tool-result roles (ccpa.processToolMessages)", () => {
	it("matches model_config.InferAPIProviderFromModelName for Anthropic models", () => {
		for (const model of [
			"claude-sonnet-4-6",
			"claude-opus-4-6-thinking",
			"publishers/anthropic/models/x",
			"sonnet-4",
			"opus-4",
			"haiku-4",
			"fable-1",
		]) {
			assert.equal(isAnthropicWireModel(model), true, model);
		}
		for (const model of ["gemini-3-flash", "gemini-4-hydrogen-high", "gpt-oss-120b"]) {
			assert.equal(isAnthropicWireModel(model), false, model);
		}
	});

	it("uses role model for Gemini tool results and user for Claude", () => {
		const contents = [
			{ role: "user", parts: [{ text: "go" }] },
			{ role: "model", parts: [call] },
			{ role: "user", parts: [result] },
		];
		const gemini = normalizeFunctionResponseRoles(contents, "gemini-3-flash") as any[];
		assert.equal(gemini[2].role, "model");
		assert.equal(contents[2].role, "user");

		const claude = normalizeFunctionResponseRoles(gemini, "claude-sonnet-4-6") as any[];
		assert.equal(claude[2].role, "user");
		assert.equal(normalizeFunctionResponseRoles(contents, "claude-sonnet-4-6"), contents);
	});

	it("splits mixed turns, keeps media with its result and never starts with a model turn", () => {
		const image = { inlineData: { mimeType: "image/png", data: "AAAA" } };
		const contents = [
			{ role: "user", parts: [result] },
			{ role: "model", parts: [call] },
			{ role: "user", parts: [result, image, { text: "Also check this." }] },
		];
		const out = normalizeFunctionResponseRoles(contents, "gemini-3-flash") as any[];
		assert.deepEqual(out, [
			{ role: "user", parts: [result] },
			{ role: "model", parts: [call] },
			{ role: "model", parts: [result, image] },
			{ role: "user", parts: [{ text: "Also check this." }] },
		]);
	});

	it("folds client reminders into the last tool output for Gemini targets", () => {
		const contents = [
			{ role: "user", parts: [{ text: "go" }] },
			{ role: "model", parts: [call] },
			{ role: "user", parts: [result, { text: "<system-reminder>todo list</system-reminder>" }] },
		];
		const out = normalizeFunctionResponseRoles(contents, "gemini-3-flash") as any[];
		assert.equal(out.length, 3);
		assert.equal(out[2].role, "model");
		assert.equal(out[2].parts.length, 1);
		assert.equal(
			out[2].parts[0].functionResponse.response.output,
			"ok\n\n<system-reminder>todo list</system-reminder>",
		);
		const claude = normalizeFunctionResponseRoles(contents, "claude-sonnet-4-6");
		assert.equal(claude, contents);
	});

	it("applies native roles and strips the Gemini-only sentinel in the twin payload", () => {
		const payload = {
			model: "claude-sonnet-4-6",
			request: {
				contents: [
					{ role: "user", parts: [{ text: "go" }] },
					{
						role: "model",
						parts: [{ ...call, thoughtSignature: "skip_thought_signature_validator" }],
					},
					{ role: "model", parts: [result] },
				],
			},
		};
		const snapshot = structuredClone(payload);
		const twin = applyAntigravityTwinPayload(payload) as any;
		assert.deepEqual(payload, snapshot);
		assert.equal(twin.request.contents[1].parts[0].thoughtSignature, undefined);
		assert.equal(twin.request.contents[2].role, "user");

		const gemini = applyAntigravityTwinPayload({ ...structuredClone(payload), model: "gemini-3-flash" }) as any;
		assert.equal(gemini.request.contents[1].parts[0].thoughtSignature, "skip_thought_signature_validator");
		assert.equal(gemini.request.contents[2].role, "model");

		process.env.TUXEVIL_ROTATOR_ANTIGRAVITY_NATIVE_TOOL_ROLES = "off";
		const disabled = applyAntigravityTwinPayload(structuredClone(payload)) as any;
		assert.equal(disabled.request.contents[2].role, "model");
	});
});
