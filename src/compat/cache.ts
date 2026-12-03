import { createHash } from "node:crypto";
import { ResponsesStore, type StoredResponseEntry } from "../responses-store.js";

export const thoughtSignatureCache = new Map<string, string>();
const normalizedThoughtSignatureKeys = new Map<string, string>();
const THOUGHT_SIGNATURE_CACHE_MAX = 10_000;
export const responsesStore = new ResponsesStore();

export function normalizeThoughtSignatureCallId(callId: string): string {
	return callId.replace(/[^a-zA-Z0-9]/g, "");
}

export function makeCompatId(prefix: string): string {
	return `${prefix}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
}

export function getStoredResponse(id: string): StoredResponseEntry | null {
	return responsesStore.get(id);
}

export function setStoredResponse(id: string, entry: StoredResponseEntry): void {
	responsesStore.set(id, entry);
}

export function resetResponsesStoreForTests(): void {
	responsesStore.clear();
}

export async function loadResponsesStore(): Promise<void> {
	await responsesStore.load();
}

export async function flushResponsesStore(): Promise<void> {
	await responsesStore.flush();
}

export function cacheThoughtSignature(callId: string, signature: string): void {
	if (thoughtSignatureCache.has(callId)) {
		thoughtSignatureCache.delete(callId);
	}
	while (thoughtSignatureCache.size >= THOUGHT_SIGNATURE_CACHE_MAX) {
		// Evict the oldest entry
		const firstKey = thoughtSignatureCache.keys().next().value;
		if (firstKey === undefined) break;
		thoughtSignatureCache.delete(firstKey);
		if (!firstKey.startsWith("image:")) {
			const normalizedFirst = normalizeThoughtSignatureCallId(firstKey);
			if (
				normalizedFirst &&
				normalizedThoughtSignatureKeys.get(normalizedFirst) === firstKey
			) {
				normalizedThoughtSignatureKeys.delete(normalizedFirst);
			}
		}
	}
	thoughtSignatureCache.set(callId, signature);
	if (!callId.startsWith("image:")) {
		const normalized = normalizeThoughtSignatureCallId(callId);
		if (normalized && normalized !== callId) {
			normalizedThoughtSignatureKeys.delete(normalized);
			normalizedThoughtSignatureKeys.set(normalized, callId);
			while (normalizedThoughtSignatureKeys.size > THOUGHT_SIGNATURE_CACHE_MAX) {
				const oldestNormalized = normalizedThoughtSignatureKeys.keys().next().value;
				if (oldestNormalized === undefined) break;
				normalizedThoughtSignatureKeys.delete(oldestNormalized);
			}
		}
	}
}

export function getCachedThoughtSignature(callId: string): string | undefined {
	if (!callId) return undefined;
	const exact = thoughtSignatureCache.get(callId);
	if (exact !== undefined) return exact;
	if (callId.startsWith("image:")) return undefined;
	const normalized = normalizeThoughtSignatureCallId(callId);
	if (!normalized) return undefined;
	const originalKey = normalizedThoughtSignatureKeys.get(normalized);
	if (originalKey === undefined) return undefined;
	const signature = thoughtSignatureCache.get(originalKey);
	if (signature === undefined) {
		normalizedThoughtSignatureKeys.delete(normalized);
		return undefined;
	}
	return signature;
}

export function hasCachedThoughtSignature(callId: string): boolean {
	return getCachedThoughtSignature(callId) !== undefined;
}

/**
 * Generated images reach compat clients as markdown data URIs, which have no
 * room for a thought signature. Key the signature by the image bytes so it can
 * be re-attached when the client sends the image back in the history.
 */
export function imageSignatureKey(base64Data: string): string {
	return `image:${createHash("sha256").update(base64Data).digest("hex")}`;
}
