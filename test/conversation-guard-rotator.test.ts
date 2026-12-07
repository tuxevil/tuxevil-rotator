import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "../src/types.js";

const testDir = mkdtempSync(join(tmpdir(), "tuxevil-conversation-guard-"));
const savedEnv = {
  TUXEVIL_ROTATOR_DIR: process.env.TUXEVIL_ROTATOR_DIR,
  PI_ROTATOR_DIR: process.env.PI_ROTATOR_DIR,
  DATABASE_URL: process.env.DATABASE_URL,
  TUXEVIL_ROTATOR_DATABASE_URL: process.env.TUXEVIL_ROTATOR_DATABASE_URL,
  PI_ROTATOR_DATABASE_URL: process.env.PI_ROTATOR_DATABASE_URL,
};
process.env.TUXEVIL_ROTATOR_DIR = testDir;
process.env.PI_ROTATOR_DIR = testDir;
delete process.env.DATABASE_URL;
delete process.env.TUXEVIL_ROTATOR_DATABASE_URL;
delete process.env.PI_ROTATOR_DATABASE_URL;

const { AccountRotator } = await import("../src/rotator.js");
const { initDb, closeDb } = await import("../src/db-store.js");

function makeConfig(): Config {
  return {
    proxyPort: 51200,
    bindHost: "127.0.0.1",
    routingPolicy: "sticky-quota",
    requestsPerRotation: 30,
    rotateOnQuotaDrop: 0,
    quotaPollIntervalMs: 900000,
    accounts: [
      { email: "a@example.com", refreshToken: "a", projectId: "pa", tier: "pro" },
      { email: "b@example.com", refreshToken: "b", projectId: "pb", tier: "pro" },
    ],
  } as unknown as Config;
}

function newRotator(): any {
  const rotator = new AccountRotator(makeConfig()) as any;
  rotator.stopQuotaPolling();
  return rotator;
}

describe("conversation links on AccountRotator", () => {
  before(async () => {
    process.env.TUXEVIL_ROTATOR_DIR = testDir;
    await initDb();
  });

  after(async () => {
    await closeDb();
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(testDir, { recursive: true, force: true });
  });

  it("returns the account that served a conversation, and null for an unknown one", () => {
    const rotator = newRotator();
    rotator.linkConversation("fp-1", "a@example.com");
    assert.equal(rotator.getConversationLink("fp-1"), "a@example.com");
    assert.equal(rotator.getConversationLink("fp-unknown"), null);
  });

  it("drops a link once it expires", () => {
    const rotator = newRotator();
    rotator.linkConversation("fp-2", "a@example.com");
    const realNow = Date.now;
    try {
      Date.now = () => realNow() + 25 * 60 * 60 * 1000;
      assert.equal(rotator.getConversationLink("fp-2"), null);
      assert.equal(rotator.conversationLinks["fp-2"], undefined);
    } finally {
      Date.now = realNow;
    }
  });

  it("moves the link when another account serves the conversation after compaction", () => {
    const rotator = newRotator();
    rotator.linkConversation("fp-3", "a@example.com");
    rotator.linkConversation("fp-3", "b@example.com");
    assert.equal(rotator.getConversationLink("fp-3"), "b@example.com");
  });

  it("forgets a link whose account was removed", () => {
    const rotator = newRotator();
    rotator.linkConversation("fp-gone", "gone@example.com");
    assert.equal(rotator.getConversationLink("fp-gone"), null);
  });

  it("clears a link explicitly", () => {
    const rotator = newRotator();
    rotator.linkConversation("fp-clear", "a@example.com");
    rotator.clearConversationLink("fp-clear");
    assert.equal(rotator.getConversationLink("fp-clear"), null);
  });

  it("keeps a live link across a state save and a restart", async () => {
    const first = newRotator();
    first.linkConversation("fp-4", "b@example.com");
    await first.saveState();
    const second = newRotator();
    assert.equal(second.getConversationLink("fp-4"), "b@example.com");
  });
});
