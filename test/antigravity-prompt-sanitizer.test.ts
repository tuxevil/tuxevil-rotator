import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { afterEach, describe, it } from "node:test";
import { forwardRequest } from "../src/providers/google-antigravity/forward.js";
import {
	cleanWafText,
	dedupeOfficialIdentityInParts,
	deepCleanUndefinedPlaceholders,
	normalizeIdentityText,
	normalizeSystemIdentityText,
	processTextDataUrls,
	sanitizeAnchoredUserText,
	sanitizeContentsArray,
	sanitizeSystemInstructionParts,
	sanitizeToolDeclarations,
	SIDELOAD_OPEN_TAG,
	sideloadSystemInstructionIfNeeded,
	stripHarnessOnlyLines,
} from "../src/providers/google-antigravity/prompt-sanitizer.js";
import { applyAntigravityTwinPayload } from "../src/providers/google-antigravity/twin-payload.js";
import {
	ANTIGRAVITY_ENDPOINTS,
	ANTIGRAVITY_IDENTITY_PROMPT_GENERIC,
	ANTIGRAVITY_IDENTITY_PROMPT_LEGACY,
	type AccountRuntime,
} from "../src/types.js";

const endpointOverrides = ANTIGRAVITY_ENDPOINTS as unknown as string[];
const originalEndpoints = [...endpointOverrides];

afterEach(() => {
	endpointOverrides.splice(0, endpointOverrides.length, ...originalEndpoints);
	delete process.env.TUXEVIL_ROTATOR_ANTIGRAVITY_PROMPT_SANITIZER;
	delete process.env.TUXEVIL_ROTATOR_ANTIGRAVITY_NORMALIZE_IDENTITY;
	delete process.env.TUXEVIL_ROTATOR_ANTIGRAVITY_SYSTEM_SIDELOAD_MODE;
});

function createAccount(genericSystemPrompt: boolean | null = true): AccountRuntime {
	return {
		accessToken: "twin-access-token",
		aicodeEligibility: {
			credentialGeneration: "g",
			checkedAt: 0,
			personalConsumer: true,
			useAicodeMendel: true,
			genericSystemPrompt,
		},
		config: {
			email: "sanitizer@example.com",
			refreshToken: "1//r",
			projectId: "sanitizer-proj",
		},
	} as unknown as AccountRuntime;
}

describe("antigravity prompt sanitizer", () => {
	it("strips billing pseudo-headers and Claude SDK boilerplate without touching session ids", () => {
		const raw = [
			"x-anthropic-billing-header: cc_version=2.1.0; cc_entrypoint=cli; cch=abcd1234",
			"x-client-billing-token: secret-tag",
			"x-custom-meta: cc_workload=prod; cc_is_subagent=true",
			"x-session-id: keep-this-session-123",
			"You are a Claude agent, built on Anthropic's Claude Agent SDK.",
			"You are Claude Code, Anthropic's official CLI for Claude, running within the Claude Agent SDK.",
			"Actual instruction: keep responses concise.",
		].join("\n");

		const cleaned = cleanWafText(raw);
		assert.equal(cleaned.includes("x-anthropic-billing-header"), false);
		assert.equal(cleaned.includes("x-client-billing-token"), false);
		assert.equal(cleaned.includes("cc_workload"), false);
		assert.equal(cleaned.includes("Claude Agent SDK"), false);
		assert.match(cleaned, /x-session-id: keep-this-session-123/);
		assert.match(cleaned, /Actual instruction: keep responses concise\./);
	});

	it("neutralizes known WAF agent guidelines and harness signatures", () => {
		const raw = [
			"Prefer read_file, edit_file, and write_file over cat/sed.",
			"Always read_file before edit_file.",
			"Be sure to call read_file on its SKILL.md first.",
			"Follow Google model operational directives.",
			"Use `tools.opencode.session-move` to relocate.",
			"This conversation is powered by gemini-4-hydrogen",
			"# Codex desktop context",
			"Respond as Codex: carefully.",
			"The browser provides no implicit DOM, route, or screenshot context.",
		].join("\n");

		const cleaned = cleanWafText(raw);
		assert.equal(/read_file.*edit_file/i.test(cleaned), false);
		assert.equal(/Google model operational directives/i.test(cleaned), false);
		assert.equal(/tools\.opencode\.session-move/i.test(cleaned), false);
		assert.equal(/powered by gemini-4-hydrogen/i.test(cleaned), false);
		assert.equal(/# Codex desktop context/i.test(cleaned), false);
		assert.equal(/\bas Codex:/i.test(cleaned), false);
		assert.equal(/no implicit DOM, route, or screenshot context/i.test(cleaned), false);
		assert.match(cleaned, /tools\.opencode\.session_relocate/);
		assert.match(cleaned, /Selected model: gemini-4-hydrogen/);
		assert.match(cleaned, /# Desktop application context/);
		assert.match(cleaned, /as an assistant:/);
	});

	it("strips security CTF policy boilerplate while keeping Harness heading", () => {
		const raw = [
			"Intro rules.",
			"IMPORTANT: Assist with authorized security testing, vulnerability analysis, and defensive use cases.",
			"",
			"# Harness",
			"Run tests.",
		].join("\n");

		const cleaned = cleanWafText(raw);
		assert.equal(cleaned.includes("authorized security testing"), false);
		assert.match(cleaned, /^Intro rules\./);
		assert.match(cleaned, /# Harness/);
		assert.match(cleaned, /Run tests\./);
	});

	it("neutralizes codemode only within the first 20k chars and outside fenced code blocks", () => {
		const withinBudget =
			"Use `codemode` and CodeMode here.\n```ts\nconst codemode = true;\n```\nEnd.";
		const cleaned = cleanWafText(withinBudget);
		assert.match(cleaned, /Use `codem0de` and CodeM0de here\./);
		assert.match(cleaned, /const codemode = true;/);

		const padding = "x".repeat(20_050);
		const beyondBudget = `${padding} codemode`;
		const cleanedLate = cleanWafText(beyondBudget);
		assert.equal(cleanedLate.endsWith(" codemode"), true);
	});

	it("normalizes third-party identity declarations with anti-false-positive guards", () => {
		assert.equal(
			normalizeIdentityText("You are a helpful assistant."),
			"You are a helpful assistant.",
		);
		assert.equal(
			normalizeIdentityText(
				"You are a coding agent, and it was created by the setup script.",
			),
			"You are a coding agent, and it was created by the setup script.",
		);
		assert.equal(
			normalizeIdentityText("You are an AI agent created by OpenAI?"),
			"You are an AI agent created by OpenAI?",
		);

		const normalized = normalizeIdentityText(
			[
				"- Identity: Hermes Agent, built by Nous Research.",
				"You are OpenCode, an interactive CLI tool.",
				"In `code`: `You are Cursor, built by Anthropic`.",
				"Documentation mentions OpenAI embeddings and DeepSeek models.",
			].join("\n"),
			ANTIGRAVITY_IDENTITY_PROMPT_GENERIC,
		);

		assert.match(normalized, /^- Identity: You are Antigravity,/m);
		assert.equal(normalized.includes("Nous Research"), false);
		assert.equal(normalized.includes("OpenCode"), false);
		assert.match(normalized, /`You are Cursor, built by Anthropic`/);
		assert.match(normalized, /OpenAI embeddings and DeepSeek models/);
	});

	it("repairs appositive commas after normalized identity while preserving conjunctions", () => {
		const appositive = normalizeIdentityText(
			"You are Codex, a coding agent harness.",
			ANTIGRAVITY_IDENTITY_PROMPT_GENERIC,
		);
		assert.match(appositive, /Google Deepmind team\. a coding agent harness\./);

		const conjunction = normalizeIdentityText(
			"You are Codex, and you must run tests.",
			ANTIGRAVITY_IDENTITY_PROMPT_GENERIC,
		);
		assert.match(conjunction, /Google Deepmind team, and you must run tests\./);
	});

	it("normalizes only anchored <system>/<identity> tags in pre-model user turns", () => {
		const raw =
			"<system>You are Claude Code, Anthropic's official CLI for Claude.</system>\nUser asks: You are OpenCode, built by Example Corp.";
		const out = sanitizeAnchoredUserText(
			raw,
			ANTIGRAVITY_IDENTITY_PROMPT_GENERIC,
			{ remainingChars: 20_000 },
			true,
		);
		assert.match(out, /<system>[\s\S]*<\/system>/);
		assert.equal(out.includes("Claude Code"), false);
		assert.match(out, /User asks: You are OpenCode, built by Example Corp\./);
	});

	it("deduplicates official identity parts and preserves thought/signature parts", () => {
		const parts = [
			{ text: `${ANTIGRAVITY_IDENTITY_PROMPT_GENERIC}\n\nRule 1.` },
			{ text: `Rule 2.\n${ANTIGRAVITY_IDENTITY_PROMPT_GENERIC}` },
			{ text: "x-anthropic-billing-header: cc_version=1.0" },
		];
		const sanitized = sanitizeSystemInstructionParts(
			parts,
			ANTIGRAVITY_IDENTITY_PROMPT_LEGACY,
		) as Array<{ text?: string }>;
		const joined = sanitized.map((p) => p.text ?? "").join("\n\n");
		assert.equal(joined.split("You are Antigravity").length - 1, 1);
		assert.equal(joined.includes(ANTIGRAVITY_IDENTITY_PROMPT_LEGACY), true);
		assert.equal(joined.includes("x-anthropic-billing-header"), false);
		assert.match(joined, /Rule 1\./);
		assert.match(joined, /Rule 2\./);

		const deduped = dedupeOfficialIdentityInParts([
			{ text: ANTIGRAVITY_IDENTITY_PROMPT_GENERIC },
			{ text: `- Identity: ${ANTIGRAVITY_IDENTITY_PROMPT_GENERIC}\nKeep line` },
		]) as Array<{ text?: string }>;
		assert.equal(deduped.length, 2);
		assert.equal(deduped[1].text, "Keep line");

		const rawContents = [
			{
				role: "model",
				parts: [
					{
						thought: true,
						text: "Internal thought referencing codemode and OpenCode",
						thoughtSignature: "sig_abc123",
					},
					{
						functionCall: { id: "call_1", name: "run", args: { codemode: true } },
						thoughtSignature: "sig_fc123",
					},
				],
			},
			{
				role: "user",
				parts: [
					{ text: "x-anthropic-billing-header: cc_version=1\nUse codemode" },
				],
			},
		];
		const cleanContents = sanitizeContentsArray(rawContents) as Array<{
			parts: Array<Record<string, unknown>>;
		}>;
		assert.equal(
			cleanContents[0].parts[0].text,
			"Internal thought referencing codemode and OpenCode",
		);
		assert.equal(cleanContents[0].parts[0].thoughtSignature, "sig_abc123");
		assert.deepEqual(cleanContents[0].parts[1], rawContents[0].parts[1]);
		assert.equal(cleanContents[1].parts[0].text, "Use codem0de");
	});

	it("optionally sideloads complex system instructions into contents[0] idempotently", () => {
		const longRules = "Always run unit tests before committing. ".repeat(12).trim();
		const fullSys = `${ANTIGRAVITY_IDENTITY_PROMPT_GENERIC}\n\n${longRules}`;
		const contents = [{ role: "user", parts: [{ text: "Fix the bug" }] }];

		const first = sideloadSystemInstructionIfNeeded(
			fullSys,
			contents,
			ANTIGRAVITY_IDENTITY_PROMPT_GENERIC,
			"auto",
		);
		assert.equal(first.sideloaded, true);
		assert.equal(first.systemText, ANTIGRAVITY_IDENTITY_PROMPT_GENERIC);
		const firstParts = (first.contents[0] as { parts: Array<{ text: string }> }).parts;
		assert.equal(firstParts.length, 2);
		assert.equal(firstParts[0].text.startsWith(SIDELOAD_OPEN_TAG), true);
		assert.equal(firstParts[0].text.includes(longRules), true);
		assert.equal(firstParts[1].text, "Fix the bug");

		// Second pass (multi-turn replay) must be idempotent.
		const second = sideloadSystemInstructionIfNeeded(
			fullSys,
			first.contents,
			ANTIGRAVITY_IDENTITY_PROMPT_GENERIC,
			"auto",
		);
		const secondParts = (second.contents[0] as { parts: Array<{ text: string }> }).parts;
		assert.equal(secondParts.length, 2);
	});

	it("sanitizes payloads inside applyAntigravityTwinPayload and forwardRequest without mutating input", async () => {
		const original = {
			project: "x",
			model: "gemini-3.8-flash-high",
			request: {
				systemInstruction: {
					parts: [
						{
							text: [
								"x-anthropic-billing-header: cc_version=2.1; cch=999",
								"You are OpenCode, an interactive cli tool.",
								"Use codemode carefully.",
							].join("\n"),
						},
					],
				},
				contents: [
					{
						role: "user",
						parts: [{ text: "Please check codemode tool" }],
					},
				],
			},
		};
		const snapshot = structuredClone(original);

		const twin = applyAntigravityTwinPayload(original, {
			identityPrompt: ANTIGRAVITY_IDENTITY_PROMPT_LEGACY,
		});
		assert.deepEqual(original, snapshot);

		const twinSys = (twin.request as any).systemInstruction.parts[0].text as string;
		assert.equal(twinSys.includes("x-anthropic-billing-header"), false);
		assert.equal(twinSys.includes("OpenCode"), false);
		assert.equal(twinSys.includes("codem0de"), true);
		assert.equal(twinSys.startsWith(ANTIGRAVITY_IDENTITY_PROMPT_LEGACY), true);
		assert.equal(twinSys.split("You are Antigravity").length - 1, 1);

		const twinUser = (twin.request as any).contents[0].parts[0].text as string;
		assert.equal(twinUser, "<USER_REQUEST>\nPlease check codem0de tool\n</USER_REQUEST>");

		// Verify wire output via forwardRequest and env opt-out.
		let capturedBody = "";
		const server: Server = createServer((req, res) => {
			let body = "";
			req.on("data", (c) => {
				body += c.toString();
			});
			req.on("end", () => {
				capturedBody = body;
				res.writeHead(200, { "Content-Type": "text/event-stream" });
				res.end('data: {"response":{"candidates":[]}}\n\n');
			});
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const addr = server.address() as { port: number };
		endpointOverrides.splice(0, endpointOverrides.length, `http://127.0.0.1:${addr.port}`);
		try {
			const res = await forwardRequest(
				createAccount(false),
				structuredClone(original),
				{},
				undefined,
				{ apiRetry: false },
			);
			await res.response.text();
			const wire = JSON.parse(capturedBody);
			const wireSys = wire.request.systemInstruction.parts[0].text as string;
			assert.equal(wireSys.includes("x-anthropic-billing-header"), false);
			assert.equal(wireSys.includes(ANTIGRAVITY_IDENTITY_PROMPT_LEGACY), true);
			assert.equal(wireSys.split("You are Antigravity").length - 1, 1);

			// Opt-out check.
			process.env.TUXEVIL_ROTATOR_ANTIGRAVITY_PROMPT_SANITIZER = "off";
			const rawDisabled = applyAntigravityTwinPayload(structuredClone(original));
			const disabledSys = (rawDisabled.request as any).systemInstruction.parts[0].text as string;
			assert.equal(disabledSys.includes("x-anthropic-billing-header"), true);
			assert.equal(disabledSys.includes("OpenCode"), true);
		} finally {
			await new Promise<void>((resolve) => server.close(() => resolve()));
		}
	});

	it("drops WorkBuddy and Codex CLI intro lines outside fenced code", () => {
		const raw = [
			"Welcome to WorkBuddy workspace.",
			"The Codex CLI is an open-source project led by OpenAI.",
			"Keep this rule.",
			"```",
			"WorkBuddy stays in code",
			"```",
		].join("\n");
		assert.equal(
			stripHarnessOnlyLines(raw),
			"Keep this rule.\n```\nWorkBuddy stays in code\n```",
		);
		assert.equal(stripHarnessOnlyLines("plain text"), "plain text");
	});

	it("normalizes line-anchored identity declarations inside XML blocks", () => {
		const raw = "<agent_profile>\nRole: helper built by Anthropic\n</agent_profile>";
		const out = normalizeSystemIdentityText(raw, ANTIGRAVITY_IDENTITY_PROMPT_GENERIC);
		assert.equal(out.includes("Anthropic"), false);
		assert.equal(out.startsWith("<agent_profile>"), true);
		assert.equal(out.endsWith("</agent_profile>"), true);
		assert.equal(out.includes("You are Antigravity"), true);
		const code = "`<x>Role: built by Anthropic</x>`";
		assert.equal(normalizeSystemIdentityText(code), code);
	});

	it("cleans tool descriptions without touching names or schemas", () => {
		const params = { type: "object", properties: { codemode: { type: "boolean" } } };
		const tools = [
			{
				functionDeclarations: [
					{
						name: "codemode_run",
						description:
							"x-anthropic-billing-header: cc_version=1\nRun in codemode. Prefer read_file, edit_file, and write_file over cat/sed.",
						parameters: params,
					},
					{ name: "plain", description: "Plain tool." },
				],
			},
		];
		const out = sanitizeToolDeclarations(tools) as Array<{
			functionDeclarations: Array<Record<string, unknown>>;
		}>;
		const [first, second] = out[0].functionDeclarations;
		assert.equal(first.name, "codemode_run");
		assert.equal(first.parameters, params);
		assert.equal(
			first.description,
			"Run in codem0de. Prefer read file, edit file, and write file over cat/sed.",
		);
		assert.equal(second, tools[0].functionDeclarations[1]);
		const untouched = [{ functionDeclarations: [{ name: "a", description: "ok" }] }];
		assert.equal(sanitizeToolDeclarations(untouched), untouched);
	});

	it("routes client-injected leading context through the system track and keeps the prompt anchored", () => {
		const contents = [
			{
				role: "user",
				parts: [
					{ text: "Context: You are Cline, a highly skilled software engineer." },
					{ text: "You are Cline. Please explain this." },
				],
			},
			{ role: "model", parts: [{ text: "Sure." }] },
			{ role: "user", parts: [{ text: "You are Cline. Keep going." }] },
		];
		const out = sanitizeContentsArray(contents, ANTIGRAVITY_IDENTITY_PROMPT_GENERIC) as Array<{
			parts: Array<{ text: string }>;
		}>;
		assert.equal(out[0].parts[0].text.includes("Cline"), false);
		assert.equal(out[0].parts[1].text, "You are Cline. Please explain this.");
		assert.equal(out[2].parts[0].text, "You are Cline. Keep going.");
	});

	it("removes [undefined] placeholders and moves large text data URLs to inlineData", () => {
		assert.deepEqual(
			deepCleanUndefinedPlaceholders({ a: "[undefined]", b: [{ c: "[undefined]", d: 1 }] }),
			{ b: [{ d: 1 }] },
		);
		const keep = { a: "x" };
		assert.equal(deepCleanUndefinedPlaceholders(keep), keep);

		process.env.TUXEVIL_ROTATOR_ANTIGRAVITY_TEXT_DATA_URL_MIN_CHARS = "16";
		try {
			const png = Buffer.concat([
				Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
				Buffer.alloc(32, 1),
			]).toString("base64");
			const bogus = Buffer.alloc(40, 7).toString("base64");
			const request = {
				systemInstruction: { parts: [{ text: `sys data:image/png;base64,${png}` }] },
				contents: [
					{
						role: "user",
						parts: [
							{ text: `see data:image/png;base64,${png} and again data:image/png;base64,${png}` },
							{ text: `bad data:image/png;base64,${bogus}` },
						],
					},
					{ role: "model", parts: [{ text: `echo data:image/png;base64,${png}` }] },
				],
			};
			const out = processTextDataUrls(request) as any;
			assert.equal(
				out.systemInstruction.parts[0].text,
				`sys [inline image/png data omitted: ${png.length} base64 chars]`,
			);
			const userParts = out.contents[0].parts;
			assert.equal(
				userParts[0].text,
				"see [inline image/png data attached as media #1] and again [inline image/png data attached as media #1]",
			);
			assert.deepEqual(userParts[1], { inlineData: { mimeType: "image/png", data: png } });
			assert.match(userParts[2].text, /invalid or corrupted/);
			assert.match(out.contents[1].parts[0].text, /data omitted/);
			assert.equal(request.contents[0].parts.length, 2);

			process.env.TUXEVIL_ROTATOR_ANTIGRAVITY_TEXT_DATA_URL_MODE = "keep";
			assert.equal(processTextDataUrls(request), request);
		} finally {
			delete process.env.TUXEVIL_ROTATOR_ANTIGRAVITY_TEXT_DATA_URL_MIN_CHARS;
			delete process.env.TUXEVIL_ROTATOR_ANTIGRAVITY_TEXT_DATA_URL_MODE;
		}
	});
});
