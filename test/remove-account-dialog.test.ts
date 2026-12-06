import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Window } from "happy-dom";
import * as preact from "preact";
import { render } from "preact";
import { act } from "preact/test-utils";
import { removeProviderFromAccountConfig } from "../src/account-store.js";
import { normalizeAccountConfig } from "../src/config-normalize.js";
import { serveRemoveAccountApi } from "../src/dashboard.js";

const window = new Window({ url: "http://localhost/dashboard/accounts" });
Object.assign(globalThis, {
  React: preact,
  window,
  document: window.document,
  location: window.location,
  history: window.history,
  Event: window.Event,
  MouseEvent: window.MouseEvent,
  HTMLInputElement: window.HTMLInputElement,
});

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
      // ignore
    }
  };
}
if (!proto.close) {
  proto.close = function close(this: Element & { open?: boolean }) {
    this.removeAttribute("open");
    try {
      this.open = false;
    } catch {
      // ignore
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

const overlaysPath = "../src/web/components/overlays.js";
const { ConfirmHost, Menu } = (await import(overlaysPath)) as {
  ConfirmHost: preact.FunctionComponent;
  Menu: preact.FunctionComponent<{
    label: string;
    items: Array<{ label: string; onSelect: () => void }>;
  }>;
};
const { actions, confirmRequest } = await import("../src/web/state/actions.js");
const { api } = await import("../src/web/state/api.js");
const { overview } = await import("../src/web/state/store.js");
globalThis.setInterval = originalSetInterval;

describe("Multi-provider Remove account prompt and .account-card stacking", () => {
  const originalRemove = api.remove;
  const originalRefreshSnapshot = api.snapshot;

  after(() => {
    api.remove = originalRemove;
    api.snapshot = originalRefreshSnapshot;
    confirmRequest.value?.resolveChoice?.(null);
    confirmRequest.value?.resolve(false);
    confirmRequest.value = null;
  });

  it("lifts active .account-card and portals Menu outside card stacking context (while staying in dialog)", async () => {
    const css = readFileSync(join(process.cwd(), "src/web/styles/app.css"), "utf8");
    assert.match(css, /\.account-card:has\(\[aria-expanded="true"\]\)\s*\{[^}]*z-index:\s*20\s*;/);

    const host = document.createElement("div");
    const card = document.createElement("article");
    card.className = "account-card";
    host.append(card);
    document.body.append(host);
    try {
      await act(() => {
        render(
          preact.createElement(Menu, {
            label: "Actions",
            items: [{ label: "Remove account…", onSelect: () => undefined }],
          }),
          card,
        );
      });
      const trigger = card.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]');
      assert.ok(trigger);
      trigger.getBoundingClientRect = () =>
        ({ top: 10, bottom: 40, left: 10, right: 100, width: 90, height: 30 }) as DOMRect;
      await act(() => {
        trigger.click();
      });

      const menu = document.body.querySelector<HTMLElement>('[role="menu"]');
      assert.ok(menu, "menu should be rendered");
      assert.equal(menu.parentElement, document.body, "menu inside card must portal to document.body above sibling cards");
      assert.equal(card.querySelector('[role="menu"]'), null);
    } finally {
      await act(() => {
        render(null, card);
      });
      host.remove();
    }

    const dialog = document.createElement("dialog");
    document.body.append(dialog);
    try {
      await act(() => {
        render(
          preact.createElement(Menu, {
            label: "Drawer Actions",
            items: [{ label: "Remove account…", onSelect: () => undefined }],
          }),
          dialog,
        );
      });
      const trigger = dialog.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]');
      assert.ok(trigger);
      trigger.getBoundingClientRect = () =>
        ({ top: 10, bottom: 40, left: 10, right: 100, width: 90, height: 30 }) as DOMRect;
      await act(() => {
        trigger.click();
      });

      const menu = dialog.querySelector<HTMLElement>('[role="menu"]');
      assert.ok(menu, "menu opened inside dialog must stay inside dialog top layer");
    } finally {
      await act(() => {
        render(null, dialog);
      });
      dialog.remove();
    }
  });

  it("asks which provider to remove or both when the email belongs to two providers", async () => {
    const calls: Array<{ email: string; provider?: string }> = [];
    api.remove = (async (email: string, provider?: string) => {
      calls.push({ email, provider });
      return { ok: true, email };
    }) as typeof api.remove;
    api.snapshot = (async () => ({}) as never) as typeof api.snapshot;

    const root = document.createElement("div");
    document.body.append(root);
    try {
      await act(() => {
        render(preact.createElement(ConfirmHost, {}), root);
      });

      let removePromise!: Promise<unknown>;
      await act(() => {
        removePromise = actions.remove("dual@example.com", [
          "google-antigravity",
          "antigravity-agy",
        ]);
      });

      const radios = Array.from(
        root.querySelectorAll<HTMLInputElement>('input[type="radio"][name="confirm-choice"]'),
      );
      assert.deepEqual(
        radios.map((r) => r.value),
        ["google-antigravity", "antigravity-agy", "__all__"],
      );
      assert.ok(radios.every((r) => !r.checked), "operator must explicitly pick provider or both");

      const footerButtons = Array.from(root.querySelectorAll<HTMLButtonElement>(".dialog-foot button"));
      const confirmBtn = footerButtons[1];
      assert.equal(confirmBtn.disabled, true);

      const input = root.querySelector<HTMLInputElement>("input.input");
      assert.ok(input);
      await act(() => {
        input.value = "remove";
        input.dispatchEvent(new window.Event("input", { bubbles: true }) as unknown as Event);
      });
      // Still disabled until a provider or both choice is selected
      assert.equal(confirmBtn.disabled, true);

      await act(() => {
        radios[1].checked = true;
        radios[1].dispatchEvent(new window.Event("change", { bubbles: true }) as unknown as Event);
      });
      assert.equal(confirmBtn.disabled, false);
      assert.match(confirmBtn.textContent ?? "", /Remove Antigravity AGY/);

      await act(async () => {
        confirmBtn.click();
        await removePromise;
      });
      assert.deepEqual(calls, [{ email: "dual@example.com", provider: "antigravity-agy" }]);

      // Second removal picking "both" removes without a provider filter
      await act(() => {
        removePromise = actions.remove("dual@example.com", [
          "google-antigravity",
          "antigravity-agy",
        ]);
      });
      const radios2 = Array.from(
        root.querySelectorAll<HTMLInputElement>('input[type="radio"][name="confirm-choice"]'),
      );
      const input2 = root.querySelector<HTMLInputElement>("input.input");
      const confirmBtn2 = root.querySelectorAll<HTMLButtonElement>(".dialog-foot button")[1];
      await act(() => {
        input2!.value = "remove";
        input2!.dispatchEvent(new window.Event("input", { bubbles: true }) as unknown as Event);
        radios2[2].checked = true;
        radios2[2].dispatchEvent(new window.Event("change", { bubbles: true }) as unknown as Event);
      });
      assert.match(confirmBtn2.textContent ?? "", /Remove from both/);
      await act(async () => {
        confirmBtn2.click();
        await removePromise;
      });
      assert.deepEqual(calls[1], { email: "dual@example.com", provider: undefined });

      // Single-provider removal skips provider radio choices
      overview.value = null;
      await act(() => {
        removePromise = actions.remove("single@example.com", ["antigravity-agy"]);
      });
      assert.equal(
        root.querySelectorAll('input[type="radio"][name="confirm-choice"]').length,
        0,
      );
      const cancelBtn = root.querySelectorAll<HTMLButtonElement>(".dialog-foot button")[0];
      await act(async () => {
        cancelBtn.click();
        await removePromise;
      });
    } finally {
      await act(() => {
        render(null, root);
      });
      root.remove();
    }
  });

  it("forwards optional provider in serveRemoveAccountApi and strips one provider cleanly", async () => {
    let seen: { email: string; provider?: string } | null = null;
    const state = { body: "", statusCode: 200, headers: {} as Record<string, string> };
    const res = {
      writeHead(code: number, headers?: Record<string, string>) {
        state.statusCode = code;
        if (headers) state.headers = headers;
      },
      end(chunk?: string) {
        if (chunk) state.body += chunk;
      },
    };
    await serveRemoveAccountApi(
      res as never,
      {
        removeAccount(email: string, provider?: string) {
          seen = { email, provider };
          return true;
        },
      } as never,
      "dual@example.com",
      "antigravity-agy",
    );
    assert.equal(state.statusCode, 200);
    assert.deepEqual(seen, { email: "dual@example.com", provider: "antigravity-agy" });
    assert.equal(JSON.parse(state.body).provider, "antigravity-agy");

    const dual = {
      email: "dual@example.com",
      provider: "google-antigravity",
      refreshToken: "1//google-rt",
      projectId: "proj-1",
      projectSource: "google" as const,
      credentials: [
        {
          provider: "google-antigravity",
          refreshToken: "1//google-rt",
          projectId: "proj-1",
          projectSource: "google" as const,
        },
        {
          provider: "antigravity-agy",
          refreshToken: "1//agy-rt",
          providerAccountId: "sub-agy",
        },
      ],
    };

    const result = removeProviderFromAccountConfig(dual, "google-antigravity");
    assert.equal(result.changed, true);
    assert.ok(result.remaining);
    assert.equal(result.remaining.provider, "antigravity-agy");
    assert.deepEqual(
      result.remaining.credentials?.map((c) => c.provider),
      ["antigravity-agy"],
    );
    assert.equal(result.remaining.projectId, undefined);
    assert.equal(result.remaining.refreshToken, undefined);

    const reloaded = normalizeAccountConfig(result.remaining);
    assert.deepEqual(
      reloaded.credentials?.map((c) => c.provider),
      ["antigravity-agy"],
    );

    const lastRemoved = removeProviderFromAccountConfig(result.remaining, "antigravity-agy");
    assert.equal(lastRemoved.changed, true);
    assert.equal(lastRemoved.remaining, null);
  });
});
