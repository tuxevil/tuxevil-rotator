import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  COMPACT_SESSION_REQUIRED,
  CONVERSATION_FINGERPRINT_TURNS,
  CONVERSATION_LINK_LIMIT,
  conversationFingerprint,
  pruneConversationLinks,
} from "../src/conversation-guard.js";
import { compactSessionResponse } from "../src/compat.js";

const tool = (name: string) => ({ type: "function", function: { name, parameters: { type: "object", properties: {} } } });
const turn = (role: string, content: string) => ({ role, content });
const session = [
  turn("system", "S"),
  turn("user", "u1"),
  turn("assistant", "a1"),
  turn("user", "u2"),
  turn("assistant", "a2"),
  turn("user", "u3"),
];

describe("conversationFingerprint", () => {
  it("uses the first turns, so later messages keep the same conversation", () => {
    const base = conversationFingerprint("m", session, [tool("a")]);
    const grown = conversationFingerprint("m", [...session, turn("assistant", "a3")], [tool("a")]);
    assert.ok(base);
    assert.equal(grown, base);
  });

  it("ignores the system prompt, which some clients change per request", () => {
    const base = conversationFingerprint("m", session, [tool("a")]);
    const other = conversationFingerprint("m", [turn("system", "other"), ...session.slice(1)], [tool("a")]);
    assert.equal(other, base);
  });

  it("separates sessions that open with the same text but use different tools", () => {
    const a = conversationFingerprint("m", session, [tool("a")]);
    const b = conversationFingerprint("m", session, [tool("a"), tool("b")]);
    assert.notEqual(a, b);
  });

  it("separates the same history sent to a different model", () => {
    const a = conversationFingerprint("gemini-a", session, [tool("a")]);
    const b = conversationFingerprint("gemini-b", session, [tool("a")]);
    assert.notEqual(a, b);
  });

  it("returns null when the request has too few turns to identify a session", () => {
    assert.equal(conversationFingerprint("m", [turn("user", "hi")], [tool("a")]), null);
    assert.equal(CONVERSATION_FINGERPRINT_TURNS, 4);
  });

  it("returns null when messages are not an array", () => {
    assert.equal(conversationFingerprint("m", undefined, [tool("a")]), null);
  });

  it("reads Anthropic and Gemini-style content blocks", () => {
    const anthropic = [
      { role: "user", content: [{ type: "text", text: "u1" }] },
      { role: "assistant", content: [{ type: "text", text: "a1" }] },
      { role: "user", content: [{ type: "text", text: "u2" }] },
      { role: "assistant", content: [{ type: "text", text: "a2" }] },
    ];
    const plain = [
      { role: "user", content: "u1" },
      { role: "assistant", content: "a1" },
      { role: "user", content: "u2" },
      { role: "assistant", content: "a2" },
    ];
    assert.equal(conversationFingerprint("m", anthropic, []), conversationFingerprint("m", plain, []));
  });
});

describe("compactSessionResponse", () => {
  it("answers 409 with the compaction code and no Retry-After for a bare conversation refusal", () => {
    const out = compactSessionResponse(409, COMPACT_SESSION_REQUIRED);
    assert.ok(out);
    assert.equal(out.status, 409);
    assert.equal((out.body.error as { code: string }).code, COMPACT_SESSION_REQUIRED);
    assert.deepEqual(out.headers, {});
  });

  it("drops a Google wait carried in the error text: no Retry-After, no retry_after_seconds", () => {
    const out = compactSessionResponse(409, `${COMPACT_SESSION_REQUIRED}; retryAfterMs=3600000`);
    assert.ok(out);
    assert.deepEqual(out.headers, {}, "the client must not be told to wait for Google");
    assert.equal("retry_after_seconds" in (out.body.error as object), false);
  });

  it("ignores other 409s and other codes", () => {
    assert.equal(compactSessionResponse(409, "some other conflict"), null);
    assert.equal(compactSessionResponse(429, COMPACT_SESSION_REQUIRED), null);
  });
});

describe("pruneConversationLinks", () => {
  it("keeps only links that have not expired", () => {
    const live = pruneConversationLinks(
      {
        old: { expiresAt: 100, account: "a" },
        fresh: { expiresAt: 1_000, account: "b" },
      },
      500,
    );
    assert.deepEqual(Object.keys(live), ["fresh"]);
  });

  it("keeps at most CONVERSATION_LINK_LIMIT of the newest links", () => {
    const links: Record<string, { expiresAt: number; account: string }> = {};
    for (let i = 0; i < CONVERSATION_LINK_LIMIT + 5; i++) {
      links[`fp-${i}`] = { expiresAt: 10_000 + i, account: "a" };
    }
    const live = pruneConversationLinks(links, 0);
    assert.equal(Object.keys(live).length, CONVERSATION_LINK_LIMIT);
    assert.ok("fp-" + (CONVERSATION_LINK_LIMIT + 4) in live, "the newest link is kept");
    assert.ok(!("fp-0" in live), "the oldest link is dropped");
  });
});
