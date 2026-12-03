import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	FIRST_EVENT_TIMEOUT_MS,
	resolveStreamTimeoutMs,
	STREAM_IDLE_TIMEOUT_MS,
} from "../src/stream-guards.js";

describe("stream first-event timeout", () => {
	it("uses the shorter first-event timeout before any upstream byte", () => {
		assert.equal(
			resolveStreamTimeoutMs(false, FIRST_EVENT_TIMEOUT_MS),
			FIRST_EVENT_TIMEOUT_MS,
		);
		assert.ok(FIRST_EVENT_TIMEOUT_MS < STREAM_IDLE_TIMEOUT_MS);
	});

	it("falls back to the full idle timeout after the first byte", () => {
		assert.equal(
			resolveStreamTimeoutMs(true, FIRST_EVENT_TIMEOUT_MS),
			STREAM_IDLE_TIMEOUT_MS,
		);
	});

	it("keeps the idle timeout when no first-event bound is configured", () => {
		assert.equal(resolveStreamTimeoutMs(false, undefined), STREAM_IDLE_TIMEOUT_MS);
		assert.equal(resolveStreamTimeoutMs(false, 0), STREAM_IDLE_TIMEOUT_MS);
	});

	it("never exceeds the idle timeout", () => {
		assert.equal(
			resolveStreamTimeoutMs(false, STREAM_IDLE_TIMEOUT_MS * 2),
			STREAM_IDLE_TIMEOUT_MS,
		);
	});
});
