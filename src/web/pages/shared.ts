import { signal } from "@preact/signals";

export type AddAccountProviderId =
  | "antigravity-agy"
  | "google-antigravity"
  | "openai-codex"
  | "ollama"
  | "opencode-zen";

export interface AddAccountModalState {
  open: boolean;
  /** Preselected provider when opened from a provider-specific surface (e.g. /dashboard/models/antigravity-agy). */
  preselectedProvider: AddAccountProviderId | null;
}

export const ADD_ACCOUNT_PROVIDERS: ReadonlyArray<{
  id: AddAccountProviderId;
  label: string;
  description: string;
}> = [
  {
    id: "antigravity-agy",
    label: "Antigravity AGY",
    description: "Sign in via `agy` CLI or import cc-switch agy_accounts.json.",
  },
  {
    id: "google-antigravity",
    label: "Google (Antigravity)",
    description: "Google OAuth login or manual callback exchange.",
  },
  {
    id: "openai-codex",
    label: "OpenAI Codex",
    description: "Sign in with ChatGPT / OpenAI Codex OAuth.",
  },
  {
    id: "ollama",
    label: "Ollama Cloud",
    description: "Connect with an Ollama Cloud API key.",
  },
  {
    id: "opencode-zen",
    label: "OpenCode Zen",
    description: "Connect with an OpenCode Zen API key.",
  },
];

const VALID_PROVIDER_IDS = new Set<string>(ADD_ACCOUNT_PROVIDERS.map((p) => p.id));

export const addAccountModal = signal<AddAccountModalState>({
  open: false,
  preselectedProvider: null,
});

export function normalizeAddAccountProvider(value: unknown): AddAccountProviderId | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return VALID_PROVIDER_IDS.has(trimmed) ? (trimmed as AddAccountProviderId) : null;
}

/**
 * Open the Add Account modal.
 * Pass a provider ID (e.g. `"antigravity-agy"`) when triggered from a provider
 * context so new accounts associate directly with that provider; omit it on
 * global surfaces (e.g. `/dashboard/accounts`) so the user picks the provider.
 */
export function openAddAccount(providerOrEvent?: unknown): void {
  addAccountModal.value = {
    open: true,
    preselectedProvider: normalizeAddAccountProvider(providerOrEvent),
  };
}

export function closeAddAccount(): void {
  addAccountModal.value = {
    open: false,
    preselectedProvider: null,
  };
}

export function downloadUrl(href: string): void {
  const link = document.createElement("a");
  link.href = href;
  link.rel = "noopener";
  document.body.appendChild(link);
  link.click();
  link.remove();
}

export function downloadText(filename: string, text: string, type = "application/json"): void {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}
