import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { build } from "esbuild";
import { Window } from "happy-dom";
import * as preact from "preact";
import { render } from "preact";
import { act } from "preact/test-utils";

const window = new Window({ url: "http://localhost/dashboard/models/antigravity-agy" });
Object.assign(globalThis, {
  React: preact,
  window,
  document: window.document,
  location: window.location,
  history: window.history,
  Event: window.Event,
  MouseEvent: window.MouseEvent,
  HTMLInputElement: window.HTMLInputElement,
  HTMLTextAreaElement: window.HTMLTextAreaElement,
});

// Polyfill native <dialog>.showModal() / .close() in happy-dom.
const proto = (window.HTMLDialogElement?.prototype ?? window.HTMLElement.prototype) as {
  open?: boolean;
  showModal?: () => void;
  close?: () => void;
};
if (!proto.showModal) {
  proto.showModal = function showModal(this: Element & { open?: boolean }) {
    this.setAttribute("open", "");
    try {
      this.open = true;
    } catch {
      // ignore readonly property
    }
  };
}
if (!proto.close) {
  proto.close = function close(this: Element & { open?: boolean }) {
    this.removeAttribute("open");
    try {
      this.open = false;
    } catch {
      // ignore readonly property
    }
  };
}

const originalSetInterval = globalThis.setInterval;
globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
  const timer = originalSetInterval(...args);
  if (timer && typeof timer === "object" && "unref" in timer && typeof timer.unref === "function") {
    timer.unref();
  }
  return timer;
}) as typeof setInterval;

const addDialogPath = "../src/web/components/AddAccountDialog.js";
const { AddAccountDialog } = (await import(addDialogPath)) as {
  AddAccountDialog: preact.FunctionComponent;
};
const { openAddAccount, closeAddAccount, addAccountModal } = await import("../src/web/pages/shared.js");
const { api } = await import("../src/web/state/api.js");
const { overview } = await import("../src/web/state/store.js");
globalThis.setInterval = originalSetInterval;

describe("AddAccountDialog provider selection and preselection", () => {
  const originalCliLogin = api.cliLogin;

  const originalCatalog = api.catalog;

  after(() => {
    api.cliLogin = originalCliLogin;
    api.catalog = originalCatalog;
    closeAddAccount();
  });

  it("asks the user which provider to add when openAddAccount is called without a provider (or with a click Event)", async () => {
    const root = document.createElement("div");
    document.body.append(root);
    try {
      await act(() => {
        render(preact.createElement(AddAccountDialog, {}), root);
        openAddAccount(new window.MouseEvent("click"));
      });

      assert.equal(addAccountModal.value.open, true);
      assert.equal(addAccountModal.value.preselectedProvider, null);

      const radios = Array.from(root.querySelectorAll<HTMLInputElement>('input[type="radio"][name="add-account-provider"]'));
      assert.deepEqual(
        radios.map((r) => r.value),
        ["antigravity-agy", "google-antigravity", "openai-codex", "ollama", "opencode-zen"],
      );
      assert.ok(radios.every((r) => !r.checked), "no provider should be auto-selected when opened from Accounts");

      const heading = root.querySelector(".dialog-title")?.textContent?.trim();
      assert.equal(heading, "Add account");
    } finally {
      await act(() => {
        closeAddAccount();
        render(null, root);
      });
      root.remove();
    }
  });

  it("preselects antigravity-agy and binds login requests to antigravity-agy when opened from /dashboard/models/antigravity-agy", async () => {
    const root = document.createElement("div");
    document.body.append(root);
    overview.value = null;

    const calls: Array<Record<string, unknown>> = [];
    api.cliLogin = (async (payload) => {
      calls.push(payload as Record<string, unknown>);
      if (payload.action === "start") {
        return {
          ok: true,
          provider: payload.provider,
          session: "agy-sess-1",
          authUrl: "https://accounts.google.com/o/oauth2/auth?state=s1",
        };
      }
      return {
        ok: true,
        provider: payload.provider,
        email: "new-agy@example.com",
        isNew: true,
      };
    }) as typeof api.cliLogin;

    try {
      await act(() => {
        render(preact.createElement(AddAccountDialog, {}), root);
        openAddAccount("antigravity-agy");
      });

      assert.equal(addAccountModal.value.preselectedProvider, "antigravity-agy");
      const heading = root.querySelector(".dialog-title")?.textContent?.trim();
      assert.equal(heading, "Add Antigravity AGY account");

      const originalWindowOpen = window.open;
      const openedUrls: string[] = [];
      window.open = ((url?: string) => {
        if (url) openedUrls.push(String(url));
        const fakeTab = {
          closed: false,
          opener: null as unknown,
          location: {
            set href(next: string) {
              openedUrls.push(next);
            },
          },
          close() {
            fakeTab.closed = true;
          },
        };
        return fakeTab as unknown as Window;
      }) as typeof window.open;

      try {
        assert.match(root.textContent ?? "", /Sign in via agy CLI or import cc-switch agy_accounts\.json\./);
        assert.match(root.textContent ?? "", /Option A — Sign in with agy CLI/);
        assert.match(root.textContent ?? "", /Option B — Import cc-switch JSON \(agy_accounts\.json\)/);

        const buttons = Array.from(root.querySelectorAll("button"));
        const startBtn = buttons.find((b) => b.textContent?.includes("Sign in with Google \u2197"));
        assert.ok(startBtn, "expected Sign in with Google ↗ button for antigravity-agy");

        await act(async () => {
          startBtn.click();
        });

        assert.ok(
          openedUrls.some((u) => u.includes("accounts.google.com/o/oauth2/auth?state=s1")),
          `expected window.open to navigate immediately to OAuth URL, got: ${JSON.stringify(openedUrls)}`,
        );

        const link = root.querySelector<HTMLAnchorElement>('a[href*="accounts.google.com"]');
        assert.ok(link, "expected OAuth URL link after start");
        assert.match(link.textContent ?? "", /Sign in with Google/);

        const textarea = root.querySelector<HTMLTextAreaElement>("textarea");
        assert.ok(textarea, "expected callback textarea after start");

        await act(async () => {
          textarea.value = "https://antigravity.google/oauth-callback?state=s1&code=test-code";
          textarea.dispatchEvent(new window.Event("input", { bubbles: true }) as unknown as Event);
        });

        const form = root.querySelector("form");
        assert.ok(form);
        await act(async () => {
          form.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event);
        });

        assert.deepEqual(
          calls.map((c) => ({ provider: c.provider, action: c.action })),
          [
            { provider: "antigravity-agy", action: "status" },
            { provider: "antigravity-agy", action: "start" },
            { provider: "antigravity-agy", action: "complete" },
          ],
        );

        const statusNodes = Array.from(root.querySelectorAll('[role="status"]'));
        assert.ok(statusNodes.some((n) => /new-agy@example\.com added to Antigravity AGY/.test(n.textContent ?? "")));
      } finally {
        window.open = originalWindowOpen;
      }
    } finally {
      await act(() => {
        closeAddAccount();
        render(null, root);
      });
      root.remove();
    }
  });

  it("associates /dashboard/models/antigravity-agy drawer Add account button with antigravity-agy", async () => {
    const out = await build({
      stdin: {
        contents: `
          export { render, createElement } from "preact";
          export { ProviderDetail } from "./src/web/pages/Models.tsx";
          export { addAccountModal, closeAddAccount } from "./src/web/pages/shared.ts";
        `,
        resolveDir: process.cwd(),
      },
      bundle: true,
      write: false,
      format: "esm",
      platform: "node",
      jsx: "automatic",
      jsxImportSource: "preact",
      plugins: [
        {
          name: "expose-provider-detail",
          setup(builder) {
            builder.onLoad({ filter: /[/\\]Models\.tsx$/ }, ({ path }) => ({
              contents: `${readFileSync(path, "utf8")}\nexport { ProviderDetail };`,
              loader: "tsx",
            }));
            builder.onLoad({ filter: /src\/web\/state\/(router|store|actions|prefs)\.ts$/ }, () => ({
              contents: `
                export const now = { value: Date.parse("2026-12-06T12:00:00Z") };
                export const accounts = { value: [] };
                export const masked = { value: false };
                export const masker = { value: { name: (s) => s, email: (s) => s, text: (s) => s } };
                export const overview = { value: { maxConcurrentRequestsPerAccount: 5, operatorControls: { googleKickstartEnabled: false }, routingDiagnostics: {} } };
                export const route = { value: {} };
                export const location = { value: { path: "/dashboard/models", search: "" } };
                export const query = { value: new URLSearchParams() };
                export const actions = {};
                export const confirmRequest = { value: null };
                export async function confirmAction() { return true; }
                export const toasts = { value: [] };
                export async function run(fn) { return fn(); }
                export function toast() {}
                export function dismissToast() {}
                export async function refreshSnapshot() {}
                export const BASE = "/dashboard";
                export function navigate() {}
                export function guardNavigation() { return () => {}; }
                export function effortEditorKey() { return ""; }
                export function accountPath(e) { return "/dashboard/accounts/" + encodeURIComponent(e); }
                export function providerPath(id) { return "/dashboard/models/" + encodeURIComponent(id); }
                export function effortPath(a) { return "/dashboard/models/effort/" + encodeURIComponent(a); }
                export function setQuery() {}
                export function readPref(_k, d) { return d; }
                export function writePref() {}
              `,
              loader: "js",
            }));
          },
        },
      ],
    });
    const mod = (await import(
      `data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString("base64")}`
    )) as {
      render: typeof render;
      createElement: typeof preact.createElement;
      ProviderDetail: preact.FunctionComponent<{ summary: unknown; state: unknown; onClose: () => void }>;
      addAccountModal: { value: { open: boolean; preselectedProvider: string | null } };
      closeAddAccount: () => void;
    };

    const root = document.createElement("div");
    document.body.append(root);
    try {
      mod.closeAddAccount();
      mod.render(
        mod.createElement(mod.ProviderDetail, {
          summary: {
            rank: 0,
            provider: {
              id: "antigravity-agy",
              name: "Antigravity AGY",
              enabled: true,
              credentialKind: "oauth",
            },
            state: "not-connected",
            accounts: [],
            canServe: 0,
            servedCount: 0,
            totalCount: 0,
            quotas: [],
          },
          state: {
            providers: [],
            models: [],
            accounts: [],
            effortRoutes: [],
            effortSuggestions: [],
            autoEnableNewModels: false,
            revision: 1,
          },
          onClose: () => {},
        }),
        root,
      );

      const addBtn = Array.from(root.querySelectorAll("button")).find((b) =>
        b.textContent?.includes("Add account"),
      );
      assert.ok(addBtn, "expected Add account button inside ProviderDetail");

      addBtn.click();

      assert.equal(mod.addAccountModal.value.open, true);
      assert.equal(mod.addAccountModal.value.preselectedProvider, "antigravity-agy");
    } finally {
      mod.closeAddAccount();
      mod.render(null, root);
      root.remove();
    }
  });

  it("surfaces detected OS keychain login and imports it with one click", async () => {
    const root = document.createElement("div");
    document.body.append(root);
    overview.value = null;

    const actionsCalled: string[] = [];
    api.cliLogin = (async (payload) => {
      actionsCalled.push(String(payload.action ?? ""));
      if (payload.action === "status") {
        return {
          ok: true,
          provider: "antigravity-agy",
          acpAvailable: true,
          acpSupported: true,
          keychainAvailable: true,
          uncollectedLogin: { id: "sub-kc-1", email: "kc@example.com", label: "kc@example.com" },
          ccSwitchDetected: null,
        };
      }
      if (payload.action === "import-current") {
        return {
          ok: true,
          provider: "antigravity-agy",
          email: "kc@example.com",
          isNew: true,
        };
      }
      return { ok: true };
    }) as typeof api.cliLogin;

    try {
      await act(async () => {
        render(preact.createElement(AddAccountDialog, {}), root);
        openAddAccount("antigravity-agy");
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 10));
      });

      assert.match(root.textContent ?? "", /kc@example\.com/);
      const importBtn = Array.from(root.querySelectorAll("button")).find((b) =>
        b.textContent?.includes("Import Current Antigravity Login"),
      );
      assert.ok(importBtn, "expected Import Current Antigravity Login button");

      await act(async () => {
        importBtn.click();
      });

      assert.ok(actionsCalled.includes("import-current"));
      assert.match(root.textContent ?? "", /kc@example\.com added to Antigravity AGY/);
    } finally {
      await act(() => {
        closeAddAccount();
        render(null, root);
      });
      root.remove();
    }
  });

  it("cancels a pending antigravity-agy session when the dialog is closed before completion", async () => {
    const root = document.createElement("div");
    document.body.append(root);
    overview.value = null;

    const calls: Array<{ provider: string; action?: string; session?: string }> = [];
    api.cliLogin = (async (payload) => {
      calls.push({ provider: payload.provider, action: payload.action, session: payload.session });
      if (payload.action === "status") {
        return {
          ok: true,
          provider: "antigravity-agy",
          acpAvailable: true,
          acpSupported: true,
          keychainAvailable: false,
          uncollectedLogin: null,
          ccSwitchDetected: null,
        };
      }
      if (payload.action === "start") {
        return {
          ok: true,
          provider: "antigravity-agy",
          session: "agy-pending-cancel-1",
          authUrl: "https://accounts.google.com/o/oauth2/auth?state=s-cancel",
        };
      }
      return { ok: true, provider: "antigravity-agy" };
    }) as typeof api.cliLogin;

    const originalWindowOpen = window.open;
    window.open = (() => null) as typeof window.open;
    try {
      await act(async () => {
        render(preact.createElement(AddAccountDialog, {}), root);
        openAddAccount("antigravity-agy");
      });
      const startBtn = Array.from(root.querySelectorAll("button")).find((b) =>
        b.textContent?.includes("Sign in with Google"),
      );
      assert.ok(startBtn);
      await act(async () => {
        startBtn.click();
      });

      const cancelBtn = Array.from(root.querySelectorAll("button")).find(
        (b) => b.textContent?.trim() === "Cancel",
      );
      assert.ok(cancelBtn);
      await act(async () => {
        cancelBtn.click();
      });

      assert.ok(
        calls.some(
          (c) =>
            c.provider === "antigravity-agy" &&
            c.action === "cancel" &&
            c.session === "agy-pending-cancel-1",
        ),
        `expected cancel call for pending AGY session, got: ${JSON.stringify(calls)}`,
      );
    } finally {
      window.open = originalWindowOpen;
      await act(() => {
        closeAddAccount();
        render(null, root);
      });
      root.remove();
    }
  });
});
