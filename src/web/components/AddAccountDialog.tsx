import type { JSX } from "preact";
import { useEffect, useId, useRef, useState } from "preact/hooks";
import { Dialog } from "./overlays.js";
import { Button } from "./ui.js";
import { api } from "../state/api.js";
import { toast } from "../state/actions.js";
import { overview, refreshSnapshot } from "../state/store.js";
import { providerLabel } from "../lib/status.js";
import {
  ADD_ACCOUNT_PROVIDERS,
  addAccountModal,
  closeAddAccount,
  type AddAccountProviderId,
} from "../pages/shared.js";

function preopenAuthTab(): Window | null {
  if (typeof window === "undefined" || typeof window.open !== "function") return null;
  try {
    const tab = window.open("about:blank", "_blank");
    if (tab) {
      try {
        tab.opener = null;
      } catch {
        // ignore read-only opener in test DOMs
      }
    }
    return tab ?? null;
  } catch {
    return null;
  }
}

function navigateAuthTab(tab: Window | null, url: string): void {
  if (tab && !tab.closed) {
    try {
      tab.location.href = url;
      return;
    } catch {
      // fall through to window.open(url)
    }
  }
  if (typeof window !== "undefined" && typeof window.open === "function") {
    window.open(url, "_blank", "noopener,noreferrer");
  }
}

function closeAuthTab(tab: Window | null): void {
  if (tab && !tab.closed) {
    try {
      tab.close();
    } catch {
      // ignore
    }
  }
}

interface AgyAcquisitionStatus {
  acpAvailable?: boolean;
  acpSupported?: boolean;
  keychainAvailable?: boolean;
  uncollectedLogin?: { id: string; email?: string; label: string } | null;
  ccSwitchDetected?: { path: string; accountCount: number } | null;
}

export function AddAccountDialog(): JSX.Element {
  const modal = addAccountModal.value;
  const isLockedToProvider = modal.preselectedProvider !== null;

  const [selectedProvider, setSelectedProvider] = useState<AddAccountProviderId | null>(
    modal.preselectedProvider,
  );
  const [showPicker, setShowPicker] = useState(!isLockedToProvider);

  const [agyStatus, setAgyStatus] = useState<AgyAcquisitionStatus | null>(null);
  const [authUrl, setAuthUrl] = useState<string | null>(null);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [redirectUrl, setRedirectUrl] = useState("");
  const [accountsJson, setAccountsJson] = useState("");
  const [email, setEmail] = useState("");
  const [apiKey, setApiKey] = useState("");

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);
  const pendingAgySessionRef = useRef<string | null>(null);

  const errorId = useId();
  const statusId = useId();
  const callbackId = useId();
  const agyJsonId = useId();
  const emailId = useId();
  const apiKeyId = useId();

  const cancelPendingAgySession = () => {
    const pending = pendingAgySessionRef.current;
    if (!pending) return;
    pendingAgySessionRef.current = null;
    void api
      .cliLogin({
        provider: "antigravity-agy",
        action: "cancel",
        session: pending,
      })
      .catch(() => undefined);
  };

  const resetFlowState = () => {
    setAuthUrl(null);
    setSessionId(null);
    setRedirectUrl("");
    setAccountsJson("");
    setEmail("");
    setApiKey("");
    setBusy(false);
    setError(null);
    setSuccessMessage(null);
  };

  const refreshAgyStatus = async () => {
    try {
      const res = await api.cliLogin({ provider: "antigravity-agy", action: "status" });
      if (res?.ok) {
        setAgyStatus({
          acpAvailable: res.acpAvailable,
          acpSupported: res.acpSupported,
          keychainAvailable: res.keychainAvailable,
          uncollectedLogin: res.uncollectedLogin ?? null,
          ccSwitchDetected: res.ccSwitchDetected ?? null,
        });
      }
    } catch {
      // ignore status probe failures
    }
  };

  useEffect(() => {
    if (!modal.open) {
      cancelPendingAgySession();
      return;
    }
    setSelectedProvider(modal.preselectedProvider);
    setShowPicker(modal.preselectedProvider === null);
    setAgyStatus(null);
    resetFlowState();
  }, [modal.open, modal.preselectedProvider]);

  useEffect(() => () => cancelPendingAgySession(), []);

  useEffect(() => {
    if (!modal.open || selectedProvider !== "antigravity-agy") return;
    void refreshAgyStatus();
  }, [modal.open, selectedProvider]);

  const importCurrentAgy = async () => {
    setBusy(true);
    setError(null);
    setSuccessMessage(null);
    try {
      const res = await api.cliLogin({ provider: "antigravity-agy", action: "import-current" });
      const label = res.email || providerLabel("antigravity-agy");
      const msg = `${label} ${res.isNew ? "added to" : "updated in"} ${providerLabel("antigravity-agy")}.`;
      setSuccessMessage(msg);
      toast(msg, "success");
      void refreshSnapshot();
      void refreshAgyStatus();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const importLocalCcSwitch = async () => {
    setBusy(true);
    setError(null);
    setSuccessMessage(null);
    try {
      const res = await api.cliLogin({ provider: "antigravity-agy", action: "import-cc-switch" });
      const count = res.importedCount ?? res.emails?.length ?? 1;
      const msg = `Imported ${count} ${providerLabel("antigravity-agy")} account${count === 1 ? "" : "s"}${
        res.emails?.length ? ` (${res.emails.join(", ")})` : ""
      }.`;
      setSuccessMessage(msg);
      toast(msg, "success");
      void refreshSnapshot();
      void refreshAgyStatus();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const selectProvider = (provider: AddAccountProviderId) => {
    cancelPendingAgySession();
    setSelectedProvider(provider);
    resetFlowState();
  };

  const handleClose = () => {
    cancelPendingAgySession();
    resetFlowState();
    closeAddAccount();
  };

  const startOAuthSession = async (
    provider: "antigravity-agy" | "google-antigravity" | "openai-codex",
    openImmediately = false,
  ) => {
    if (provider === "antigravity-agy") {
      cancelPendingAgySession();
    }
    const preopened = openImmediately ? preopenAuthTab() : null;
    setBusy(true);
    setError(null);
    setSuccessMessage(null);
    try {
      const res = await api.cliLogin({ provider, action: "start" });
      if (!res.authUrl || !res.session) {
        throw new Error(res.error || "Server did not return a sign-in URL.");
      }
      if (provider === "antigravity-agy") {
        pendingAgySessionRef.current = res.session;
      }
      setAuthUrl(res.authUrl);
      setSessionId(res.session);
      setRedirectUrl("");
      if (openImmediately) {
        navigateAuthTab(preopened, res.authUrl);
      }
    } catch (err) {
      closeAuthTab(preopened);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const submitOAuthCallback = async (
    event: Event,
    provider: "antigravity-agy" | "google-antigravity" | "openai-codex",
  ) => {
    event.preventDefault();
    const trimmed = redirectUrl.trim();
    if (!sessionId) {
      setError("Generate a sign-in link first before submitting the callback.");
      return;
    }
    if (!trimmed) {
      setError("Paste the callback URL or authorization code before connecting.");
      return;
    }
    setBusy(true);
    setError(null);
    setSuccessMessage(null);
    try {
      const res = await api.cliLogin({
        provider,
        ...(provider === "antigravity-agy" ? { action: "complete" as const } : {}),
        session: sessionId,
        redirectUrl: trimmed,
      });
      const label = res.email || providerLabel(provider);
      const msg = `${label} ${res.isNew ? "added to" : "updated in"} ${providerLabel(provider)}.`;
      setSuccessMessage(msg);
      toast(msg, "success");
      if (provider === "antigravity-agy") {
        pendingAgySessionRef.current = null;
      }
      setAuthUrl(null);
      setSessionId(null);
      setRedirectUrl("");
      void refreshSnapshot();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const submitAgyJson = async (event: Event) => {
    event.preventDefault();
    const trimmed = accountsJson.trim();
    if (!trimmed) {
      setError("Paste or select a cc-switch agy_accounts.json file first.");
      return;
    }
    setBusy(true);
    setError(null);
    setSuccessMessage(null);
    try {
      const res = await api.cliLogin({
        provider: "antigravity-agy",
        action: "import-json",
        accountsJson: trimmed,
      });
      const count = res.importedCount ?? res.emails?.length ?? 1;
      const msg = `Imported ${count} ${providerLabel("antigravity-agy")} account${count === 1 ? "" : "s"}${
        res.emails?.length ? ` (${res.emails.join(", ")})` : ""
      }.`;
      setSuccessMessage(msg);
      toast(msg, "success");
      setAccountsJson("");
      void refreshSnapshot();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const submitApiKey = async (event: Event, provider: "ollama" | "opencode-zen") => {
    event.preventDefault();
    const trimmedKey = apiKey.trim();
    if (!trimmedKey) {
      setError("Enter an API key to validate and connect this account.");
      return;
    }
    setBusy(true);
    setError(null);
    setSuccessMessage(null);
    try {
      const res = await api.cliLogin({
        provider,
        email: email.trim(),
        apiKey: trimmedKey,
      });
      const label = res.email || providerLabel(provider);
      const msg = `${label} ${res.isNew ? "added to" : "updated in"} ${providerLabel(provider)}.`;
      setSuccessMessage(msg);
      toast(msg, "success");
      setApiKey("");
      setEmail("");
      void refreshSnapshot();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleJsonFile = async (event: Event) => {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      setAccountsJson(text);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not read the selected JSON file.");
    } finally {
      input.value = "";
    }
  };

  const hostedGoogle = Boolean(overview.value?.hostedOAuthConfigured);
  const activeMeta = selectedProvider
    ? ADD_ACCOUNT_PROVIDERS.find((p) => p.id === selectedProvider) ?? null
    : null;

  const title =
    selectedProvider && !showPicker
      ? `Add ${providerLabel(selectedProvider)} account`
      : "Add account";

  const description =
    selectedProvider && !showPicker && activeMeta
      ? activeMeta.description
      : "Choose which provider to associate the new account with.";

  return (
    <Dialog
      open={modal.open}
      onClose={handleClose}
      title={title}
      description={description}
      size="md"
      footer={
        <>
          {selectedProvider && (
            <a
              class="btn btn-ghost"
              href={`/login-cli?provider=${encodeURIComponent(selectedProvider)}`}
              target="_blank"
              rel="noopener"
            >
              Open full login page
            </a>
          )}
          <Button type="button" variant={successMessage ? "primary" : "ghost"} onClick={handleClose}>
            {successMessage ? "Done" : "Cancel"}
          </Button>
        </>
      }
    >
      <div class="form">
        {!showPicker && selectedProvider && (
          <div class="field-label-row">
            <span class="field-label">
              Provider: <strong>{providerLabel(selectedProvider)}</strong>
            </span>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => setShowPicker(true)}
            >
              Change provider
            </Button>
          </div>
        )}

        {showPicker && (
          <fieldset class="radio-cards">
            <legend class="field-label">Provider</legend>
            {ADD_ACCOUNT_PROVIDERS.map((p) => {
              const checked = selectedProvider === p.id;
              return (
                <label key={p.id} class={`radio-card${checked ? " is-checked" : ""}`}>
                  <input
                    type="radio"
                    name="add-account-provider"
                    value={p.id}
                    checked={checked}
                    onChange={() => selectProvider(p.id)}
                  />
                  <span>
                    <strong>{p.label}</strong>
                    <span class="radio-card-text">{p.description}</span>
                  </span>
                </label>
              );
            })}
          </fieldset>
        )}

        {selectedProvider === "antigravity-agy" && (
          <div class="form">
            <p class="callout-hint">
              Sign in via <code>agy</code> CLI or import cc-switch <code>agy_accounts.json</code>.
            </p>

            {(agyStatus?.uncollectedLogin || agyStatus?.ccSwitchDetected) && (
              <div class="form">
                {agyStatus.uncollectedLogin && (
                  <div class="callout tone-info" role="status">
                    <div>
                      <strong>
                        Active Antigravity sign-in detected:{" "}
                        {agyStatus.uncollectedLogin.email || agyStatus.uncollectedLogin.label}
                      </strong>
                      <p class="callout-hint">
                        Found in the OS keychain (same credential used by <code>agy</code> / Antigravity Desktop).
                      </p>
                      <Button
                        type="button"
                        size="sm"
                        variant="primary"
                        disabled={busy}
                        onClick={() => void importCurrentAgy()}
                      >
                        Import Current Antigravity Login
                      </Button>
                    </div>
                  </div>
                )}
                {agyStatus.ccSwitchDetected && (
                  <div class="callout tone-neutral">
                    <div>
                      <strong>
                        Local cc-switch store detected ({agyStatus.ccSwitchDetected.accountCount} account
                        {agyStatus.ccSwitchDetected.accountCount === 1 ? "" : "s"})
                      </strong>
                      <p class="callout-hint">
                        Import existing Antigravity AGY accounts directly from <code>~/.cc-switch/agy_accounts.json</code>.
                      </p>
                      <Button
                        type="button"
                        size="sm"
                        variant="secondary"
                        disabled={busy}
                        onClick={() => void importLocalCcSwitch()}
                      >
                        Import Local cc-switch Accounts
                      </Button>
                    </div>
                  </div>
                )}
              </div>
            )}

            <div class="callout tone-neutral">
              <div class="form" style="width:100%">
                <strong>
                  Option A &mdash; Sign in with <code>agy</code> CLI
                </strong>
                <div class="detail-actions">
                  {authUrl ? (
                    <>
                      <a
                        class="btn btn-primary"
                        href={authUrl}
                        target="_blank"
                        rel="noopener"
                      >
                        Sign in with Google &#8599;
                      </a>
                      <Button
                        type="button"
                        variant="ghost"
                        disabled={busy}
                        onClick={() => void startOAuthSession("antigravity-agy", true)}
                      >
                        {busy && !sessionId ? "Starting AGY sign-in…" : "New Sign-In Link"}
                      </Button>
                    </>
                  ) : (
                    <Button
                      type="button"
                      variant="primary"
                      disabled={busy}
                      onClick={() => void startOAuthSession("antigravity-agy", true)}
                    >
                      {busy ? "Starting AGY sign-in…" : "Sign in with Google \u2197"}
                    </Button>
                  )}
                </div>

                {sessionId && (
                  <form class="form" onSubmit={(e) => void submitOAuthCallback(e, "antigravity-agy")}>
                    <label class="field" htmlFor={callbackId}>
                      <span class="field-label">Callback URL or authorization code</span>
                      <textarea
                        id={callbackId}
                        class="input"
                        rows={3}
                        value={redirectUrl}
                        placeholder="https://antigravity.google/oauth-callback?state=...&code=... or authorization code"
                        aria-describedby={error ? errorId : undefined}
                        onInput={(e) => setRedirectUrl((e.target as HTMLTextAreaElement).value)}
                      />
                    </label>
                    <div>
                      <Button type="submit" variant="primary" disabled={busy}>
                        {busy ? "Connecting…" : "Connect Antigravity AGY Account"}
                      </Button>
                    </div>
                  </form>
                )}
              </div>
            </div>

            <div class="callout tone-neutral">
              <form class="form" style="width:100%" onSubmit={(e) => void submitAgyJson(e)}>
                <strong>
                  Option B &mdash; Import <code>cc-switch</code> JSON (<code>agy_accounts.json</code>)
                </strong>
                <label class="field">
                  <span class="field-label">
                    Upload <code>agy_accounts.json</code>
                  </span>
                  <input
                    type="file"
                    accept="application/json,.json"
                    onChange={(e) => void handleJsonFile(e)}
                  />
                </label>
                <label class="field" htmlFor={agyJsonId}>
                  <span class="field-label">Or paste JSON contents</span>
                  <textarea
                    id={agyJsonId}
                    class="input"
                    rows={4}
                    value={accountsJson}
                    placeholder='{"accounts": {"sub": {"email": "...", "credential": {"token": {"refresh_token": "..."}}}}}'
                    aria-describedby={error ? errorId : undefined}
                    onInput={(e) => setAccountsJson((e.target as HTMLTextAreaElement).value)}
                  />
                </label>
                <div>
                  <Button type="submit" variant="primary" disabled={busy}>
                    {busy ? "Importing…" : "Import AGY Accounts"}
                  </Button>
                </div>
              </form>
            </div>
          </div>
        )}

        {selectedProvider === "google-antigravity" && (
          <div class="form">
            <div class="detail-actions">
              {hostedGoogle && (
                <a
                  class="btn btn-primary"
                  href="/auth/antigravity/start"
                  target="_blank"
                  rel="noopener"
                >
                  Continue with Google
                </a>
              )}
              <Button
                type="button"
                variant={hostedGoogle ? "ghost" : "primary"}
                disabled={busy}
                onClick={() => void startOAuthSession("google-antigravity")}
              >
                {busy && !sessionId ? "Generating link…" : authUrl ? "New Manual Link" : "Generate Manual Sign-In Link"}
              </Button>
              {authUrl && (
                <a
                  class="btn btn-primary"
                  href={authUrl}
                  target="_blank"
                  rel="noopener"
                >
                  Open Google Sign-In
                </a>
              )}
            </div>

            {sessionId && (
              <form class="form" onSubmit={(e) => void submitOAuthCallback(e, "google-antigravity")}>
                <label class="field" htmlFor={callbackId}>
                  <span class="field-label">Google redirect URL</span>
                  <textarea
                    id={callbackId}
                    class="input"
                    rows={3}
                    value={redirectUrl}
                    placeholder="http://localhost:51121/oauth-callback?..."
                    aria-describedby={error ? errorId : undefined}
                    onInput={(e) => setRedirectUrl((e.target as HTMLTextAreaElement).value)}
                  />
                </label>
                <div>
                  <Button type="submit" variant="primary" disabled={busy}>
                    {busy ? "Connecting…" : "Connect Google Account"}
                  </Button>
                </div>
              </form>
            )}
          </div>
        )}

        {selectedProvider === "openai-codex" && (
          <div class="form">
            <div class="detail-actions">
              <Button
                type="button"
                variant="primary"
                disabled={busy}
                onClick={() => void startOAuthSession("openai-codex")}
              >
                {busy && !sessionId ? "Generating link…" : authUrl ? "New Codex Link" : "Generate Codex Sign-In Link"}
              </Button>
              {authUrl && (
                <a
                  class="btn btn-primary"
                  href={authUrl}
                  target="_blank"
                  rel="noopener"
                >
                  Open OpenAI Sign-In
                </a>
              )}
            </div>

            {sessionId && (
              <form class="form" onSubmit={(e) => void submitOAuthCallback(e, "openai-codex")}>
                <label class="field" htmlFor={callbackId}>
                  <span class="field-label">Codex callback URL</span>
                  <textarea
                    id={callbackId}
                    class="input"
                    rows={3}
                    value={redirectUrl}
                    placeholder="http://localhost:1455/auth/callback?..."
                    aria-describedby={error ? errorId : undefined}
                    onInput={(e) => setRedirectUrl((e.target as HTMLTextAreaElement).value)}
                  />
                </label>
                <div>
                  <Button type="submit" variant="primary" disabled={busy}>
                    {busy ? "Connecting…" : "Connect Codex Account"}
                  </Button>
                </div>
              </form>
            )}
          </div>
        )}

        {(selectedProvider === "ollama" || selectedProvider === "opencode-zen") && (
          <form class="form" onSubmit={(e) => void submitApiKey(e, selectedProvider)}>
            <label class="field" htmlFor={emailId}>
              <span class="field-label">Account identifier (email or label, optional)</span>
              <input
                id={emailId}
                class="input"
                type="text"
                autocomplete="off"
                value={email}
                placeholder="me@example.com"
                onInput={(e) => setEmail((e.target as HTMLInputElement).value)}
              />
            </label>
            <label class="field" htmlFor={apiKeyId}>
              <span class="field-label">
                {selectedProvider === "ollama" ? "Ollama API key" : "OpenCode Zen API key"}
              </span>
              <input
                id={apiKeyId}
                class="input"
                type="password"
                autocomplete="off"
                required
                value={apiKey}
                placeholder={selectedProvider === "ollama" ? "ollama-..." : "sk-..."}
                aria-describedby={error ? errorId : undefined}
                onInput={(e) => setApiKey((e.target as HTMLInputElement).value)}
              />
            </label>
            <div>
              <Button type="submit" variant="primary" disabled={busy}>
                {busy ? "Validating…" : `Connect ${providerLabel(selectedProvider)} Account`}
              </Button>
            </div>
          </form>
        )}

        <div id={statusId} role="status" aria-live="polite">
          {error && (
            <p id={errorId} class="form-error">
              {error}
            </p>
          )}
          {successMessage && (
            <div class="callout tone-ok">
              <div>
                <strong>{successMessage}</strong>
              </div>
            </div>
          )}
        </div>
      </div>
    </Dialog>
  );
}
