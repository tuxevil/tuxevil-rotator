import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  COMPACT_SESSION_REQUIRED,
  CONVERSATION_FINGERPRINT_TURNS,
  CONVERSATION_LINK_LIMIT,
  conversationFingerprint,
  extractConversationSessionId,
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

  it("separates two distinct sessions with identical opening turns when a stable session ID is provided", () => {
    const a = conversationFingerprint("m", session, [tool("a")], "session-1");
    const b = conversationFingerprint("m", session, [tool("a")], "session-2");
    assert.ok(a);
    assert.ok(b);
    assert.notEqual(a, b);
  });

  it("keeps the same fingerprint across later turns for the same session ID and changes it after compaction", () => {
    const base = conversationFingerprint("m", session, [tool("a")], "session-1");
    const grown = conversationFingerprint("m", [...session, turn("assistant", "a3")], [tool("a")], "session-1");
    const compacted = conversationFingerprint(
      "m",
      [
        turn("user", "summary of prior session"),
        turn("assistant", "ready"),
        turn("user", "next step"),
        turn("assistant", "done"),
      ],
      [tool("a")],
      "session-1",
    );
    const shortCompacted = conversationFingerprint("m", [turn("user", "summary")], [tool("a")], "session-1");
    assert.ok(base);
    assert.equal(grown, base);
    assert.notEqual(compacted, base);
    assert.equal(shortCompacted, null);
  });

  it("falls back to identical fingerprints for identical opening turns when no session ID is available", () => {
    const first = conversationFingerprint("m", session, [tool("a")]);
    const second = conversationFingerprint("m", session, [tool("a")], null);
    const blank = conversationFingerprint("m", session, [tool("a")], "   ");
    assert.ok(first);
    assert.equal(second, first);
    assert.equal(blank, first);
  });
});

describe("extractConversationSessionId", () => {
  it("extracts supported session headers case-insensitively in priority order", () => {
    assert.equal(extractConversationSessionId({ "X-Session-Id": "s-1" }), "s-1");
    assert.equal(extractConversationSessionId({ "x-session-affinity": "aff-1" }), "aff-1");
    assert.equal(extractConversationSessionId({ "x-conversation-id": "conv-1" }), "conv-1");
    assert.equal(extractConversationSessionId({ session_id: "codex-1" }), "codex-1");
    assert.equal(
      extractConversationSessionId(
        { "x-session-id": "hdr-1", "x-conversation-id": "hdr-2" },
        { metadata: { session_id: "body-1" } },
      ),
      "hdr-1",
    );
  });

  it("falls back to stable body session identifiers when no session header is present", () => {
    assert.equal(extractConversationSessionId({}, { metadata: { session_id: "meta-1" } }), "meta-1");
    assert.equal(extractConversationSessionId({}, { metadata: { conversation_id: "mc-1" } }), "mc-1");
    assert.equal(extractConversationSessionId({}, { prompt_cache_key: "cache-1" }), "cache-1");
    assert.equal(extractConversationSessionId({}, { session_id: "top-1" }), "top-1");
    assert.equal(extractConversationSessionId({}, { conversation_id: "top-conv-1" }), "top-conv-1");
  });

  it("does not use caller identity (user_id, user, or virtual key) as a session ID", () => {
    assert.equal(extractConversationSessionId({}, { metadata: { user_id: "caller-1" } }), null);
    assert.equal(extractConversationSessionId({}, { user: "caller-1" }), null);
    assert.equal(extractConversationSessionId({}, {}, "key-hash-a"), null);
    assert.equal(
      extractConversationSessionId({}, { metadata: { user_id: "caller-1" } }, "key-hash-a"),
      null,
    );
  });

  it("combines caller scope with an explicit session ID when both are present", () => {
    const combinedA = extractConversationSessionId(
      { "x-session-id": "same" },
      {},
      "key-hash-a",
    );
    const combinedB = extractConversationSessionId(
      { "x-session-id": "same" },
      {},
      "key-hash-b",
    );
    assert.ok(combinedA);
    assert.ok(combinedB);
    assert.notEqual(combinedA, combinedB);
    assert.notEqual(combinedA, "same");
  });

  it("keeps the content-based fallback when caller identity alone is the only identifier", () => {
    const firstCaller = extractConversationSessionId(
      {},
      { metadata: { user_id: "caller-1" } },
      "key-hash-a",
    );
    const secondCaller = extractConversationSessionId(
      {},
      { user: "caller-2" },
      "key-hash-b",
    );
    assert.equal(firstCaller, null);
    assert.equal(secondCaller, null);
    assert.equal(
      conversationFingerprint("m", session, [tool("a")], firstCaller),
      conversationFingerprint("m", session, [tool("a")], secondCaller),
    );
  });

  it("ignores blank, non-string, and oversized identifiers", () => {
    assert.equal(extractConversationSessionId({ "x-session-id": "   " }, { user: 123 }, null), null);
    assert.equal(extractConversationSessionId({ "x-session-id": "a".repeat(513) }, {}), null);
    assert.equal(extractConversationSessionId({}, {}), null);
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
