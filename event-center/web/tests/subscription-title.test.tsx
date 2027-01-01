import { afterEach, describe, expect, test } from "bun:test";
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import type { Consumer, Source } from "@event-center/sdk/generated";
import { SubscriptionForm, type SaveSubscriptionPayload } from "../src/components/subscriptions/subscription-form.tsx";
import { ApiProblemError } from "../src/lib/api.ts";
import {
  MAX_SUBSCRIPTION_TITLE_CODE_POINTS,
  normalizeSubscriptionTitleDraft,
  subscriptionTitleCodePointLength,
} from "../src/lib/subscription-title.ts";
import { submitSubscriptionSave, type SubscriptionRouteDeps } from "../src/routes/subscriptions.tsx";

const consumer: Consumer = {
  id: "con-1",
  name: "Agent Inbox",
  status: "active",
  online: false,
  created_at: "2027-01-01T00:00:00Z",
  updated_at: "2027-01-01T00:00:00Z",
};

const genericSource: Source = {
  id: "src-1",
  name: "Generic Source",
  kind: "webhook",
  provider: "generic",
  status: "active",
  created_at: "2027-01-01T00:00:00Z",
  updated_at: "2027-01-01T00:00:00Z",
};

const githubSource: Source = {
  id: "src-gh",
  name: "GitHub Source",
  kind: "webhook",
  provider: "github",
  status: "active",
  created_at: "2027-01-01T00:00:00Z",
  updated_at: "2027-01-01T00:00:00Z",
};

function subscriptionFixture(overrides: Record<string, unknown> = {}) {
  return {
    id: "sub-1",
    consumer_id: "con-1",
    source_id: "src-1",
    title: "Ops alerts",
    enabled: true,
    scope_mode: "current" as const,
    filter: { types: ["github.issue.opened"] },
    created_at: "2027-01-01T00:00:00Z",
    updated_at: "2027-01-01T00:00:00Z",
    instructions: "old instructions",
    instructions_revision: 3,
    instructions_updated_at: "2027-01-01T12:34:56Z",
    instructions_updated_by: "management",
    ...overrides,
  };
}

let mounted: { root: Root; container: HTMLDivElement } | null = null;

async function render(node: ReactElement) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  mounted = { root, container };
  await act(async () => {
    root.render(node);
  });
  return { container };
}

async function flush(ms = 0) {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

async function waitFor<T>(probe: () => T | null | undefined | false, label = "condition", timeoutMs = 3000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}; html=${document.body.innerHTML.slice(-2500)}`);
    await flush(10);
  }
}

async function setTextInput(el: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
  if (!setter) throw new Error("input value setter missing");
  await act(async () => {
    setter.call(el, value);
    el.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
}

async function setTextarea(el: HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")?.set;
  if (!setter) throw new Error("textarea value setter missing");
  await act(async () => {
    setter.call(el, value);
    el.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
}

async function submitForm(form: HTMLFormElement) {
  await act(async () => {
    form.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
  });
}

afterEach(async () => {
  if (mounted) {
    await act(async () => {
      mounted?.root.unmount();
    });
    mounted.container.remove();
    mounted = null;
  }
  document.body.innerHTML = "";
});

describe("subscription title validation", () => {
  test("trims and accepts 1-120 Unicode code points", () => {
    expect(MAX_SUBSCRIPTION_TITLE_CODE_POINTS).toBe(120);
    expect(subscriptionTitleCodePointLength("a😀中")).toBe(3);
    expect(normalizeSubscriptionTitleDraft("  Release alerts  ")).toEqual({ ok: true, title: "Release alerts" });
    expect(normalizeSubscriptionTitleDraft("a")).toEqual({ ok: true, title: "a" });
    const emoji = "😀".repeat(120);
    expect(normalizeSubscriptionTitleDraft(`  ${emoji}  `)).toEqual({ ok: true, title: emoji });
  });

  test("rejects blank, control-character, multiline and overlong titles", () => {
    const invalid: unknown[] = [
      "",
      "   ",
      "\t\n",
      null,
      42,
      "line one\nline two",
      "tab\tinside",
      "nul\u0000inside",
      "del\u007finside",
      "x".repeat(121),
      "😀".repeat(121),
    ];
    for (const value of invalid) {
      const result = normalizeSubscriptionTitleDraft(value);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.length).toBeGreaterThan(0);
    }
  });
});

describe("subscription title form UI", () => {
  test("renders a required single-line title input in create mode", () => {
    const html = renderToStaticMarkup(
      createElement(SubscriptionForm, {
        mode: "create",
        consumers: [consumer],
        sources: [genericSource],
        initialConsumerId: "con-1",
        initialSourceId: "src-1",
        onCancel: () => {},
        onSave: async () => {},
      }),
    );
    expect(html).toContain('id="sub-title"');
    expect(html).toContain('data-testid="subscription-title"');
    expect(html).toMatch(/<input[^>]*id="sub-title"[^>]*type="text"/);
    expect(html).toMatch(/<input[^>]*id="sub-title"[^>]*required|required[^>]*id="sub-title"/);
    expect(html).toContain("标题");
  });

  test("create requires a non-blank title and rejects control characters and overlong input without saving", async () => {
    const saves: SaveSubscriptionPayload[] = [];
    const { container } = await render(
      createElement(SubscriptionForm, {
        mode: "create",
        consumers: [consumer],
        sources: [githubSource],
        initialConsumerId: "con-1",
        initialSourceId: "src-gh",
        onCancel: () => {},
        onSave: async (payload) => {
          saves.push(payload);
        },
      }),
    );
    const titleInput = await waitFor(
      () => container.querySelector<HTMLInputElement>('[data-testid="subscription-title"]'),
      "title input",
    );
    expect(titleInput.value).toBe("");
    const form = container.querySelector("form")!;
    for (const value of ["", "   ", "bad\u0000line", "bad\u0001line", "bad\u007fline", "x".repeat(121), "😀".repeat(121)]) {
      await setTextInput(titleInput, value);
      await submitForm(form);
    }
    expect(saves).toHaveLength(0);
    expect(container.textContent).toContain("标题");
    expect(container.querySelector('[role="alert"]')?.textContent?.length ?? 0).toBeGreaterThan(0);
  });

  test("create submits the trimmed title alongside the filter", async () => {
    const saves: SaveSubscriptionPayload[] = [];
    const { container } = await render(
      createElement(SubscriptionForm, {
        mode: "create",
        consumers: [consumer],
        sources: [githubSource],
        initialConsumerId: "con-1",
        initialSourceId: "src-gh",
        onCancel: () => {},
        onSave: async (payload) => {
          saves.push(payload);
        },
      }),
    );
    const titleInput = await waitFor(
      () => container.querySelector<HTMLInputElement>('[data-testid="subscription-title"]'),
      "title input",
    );
    await setTextInput(titleInput, "  Release alerts  ");
    await submitForm(container.querySelector("form")!);
    await waitFor(() => saves.length === 1, "create save");
    expect(saves[0]).toMatchObject({
      kind: "create",
      body: { consumer_id: "con-1", source_id: "src-gh", title: "Release alerts", enabled: true },
    });
    if (saves[0]!.kind === "create") {
      expect(saves[0]!.body.filter).toMatchObject({ rules: [{ type: "github.issue.opened" }, { type: "github.pull_request.*" }] });
    }

    const emoji = "😀".repeat(120);
    await setTextInput(titleInput, ` ${emoji} `);
    await submitForm(container.querySelector("form")!);
    await waitFor(() => saves.length === 2, "emoji title save");
    if (saves[1]!.kind === "create") expect(saves[1]!.body.title).toBe(emoji);
  });

  test("edit prefills the title and sends a trimmed title-only PATCH without filter or instructions fields", async () => {
    const saves: SaveSubscriptionPayload[] = [];
    const { container } = await render(
      createElement(SubscriptionForm, {
        mode: "edit",
        consumers: [consumer],
        sources: [genericSource],
        editSource: genericSource,
        subscription: subscriptionFixture() as never,
        onCancel: () => {},
        onSave: async (payload) => {
          saves.push(payload);
        },
      }),
    );
    const titleInput = await waitFor(
      () => container.querySelector<HTMLInputElement>('[data-testid="subscription-title"]'),
      "edit title input",
    );
    expect(titleInput.value).toBe("Ops alerts");
    await setTextInput(titleInput, "  Renamed alerts  ");
    await submitForm(container.querySelector("form")!);
    await waitFor(() => saves.length === 1, "title-only save");
    expect(saves[0]).toEqual({ kind: "patch", id: "sub-1", body: { title: "Renamed alerts" } });
  });

  test("edit combines a changed title with filter changes", async () => {
    const saves: SaveSubscriptionPayload[] = [];
    const { container } = await render(
      createElement(SubscriptionForm, {
        mode: "edit",
        consumers: [consumer],
        sources: [genericSource],
        editSource: genericSource,
        subscription: subscriptionFixture() as never,
        onCancel: () => {},
        onSave: async (payload) => {
          saves.push(payload);
        },
      }),
    );
    const titleInput = await waitFor(
      () => container.querySelector<HTMLInputElement>('[data-testid="subscription-title"]'),
      "edit title input",
    );
    const exclude = await waitFor(() => container.querySelector<HTMLInputElement>("#sub-ex"), "exclude input");
    await setTextInput(titleInput, "Renamed alerts");
    await setTextInput(exclude, "bot");
    await submitForm(container.querySelector("form")!);
    await waitFor(() => saves.length === 1, "title + filter save");
    expect(saves[0]).toEqual({
      kind: "patch",
      id: "sub-1",
      body: {
        title: "Renamed alerts",
        filter: { types: ["github.issue.opened"], exclude_actors: ["bot"] },
      },
    });
  });

  test("edit combines a changed title with instructions changes", async () => {
    const saves: SaveSubscriptionPayload[] = [];
    const { container } = await render(
      createElement(SubscriptionForm, {
        mode: "edit",
        consumers: [consumer],
        sources: [genericSource],
        editSource: genericSource,
        subscription: subscriptionFixture() as never,
        onCancel: () => {},
        onSave: async (payload) => {
          saves.push(payload);
        },
      }),
    );
    const titleInput = await waitFor(
      () => container.querySelector<HTMLInputElement>('[data-testid="subscription-title"]'),
      "edit title input",
    );
    const textarea = await waitFor(
      () => container.querySelector<HTMLTextAreaElement>('[data-testid="subscription-instructions"]'),
      "instructions textarea",
    );
    await setTextInput(titleInput, "Renamed again");
    await setTextarea(textarea, "new instructions");
    await submitForm(container.querySelector("form")!);
    await waitFor(() => saves.length === 1, "title + instructions save");
    expect(saves[0]).toEqual({
      kind: "patch",
      id: "sub-1",
      body: {
        title: "Renamed again",
        instructions: "new instructions",
        expected_revision: 3,
      },
    });
  });

  test("title draft survives an instructions conflict and retries with the refreshed revision", async () => {
    const saves: SaveSubscriptionPayload[] = [];
    const fresh = subscriptionFixture({
      title: "Remote title",
      instructions: "server updated",
      instructions_revision: 4,
    });
    const { container } = await render(
      createElement(SubscriptionForm, {
        mode: "edit",
        consumers: [consumer],
        sources: [genericSource],
        editSource: genericSource,
        subscription: subscriptionFixture() as never,
        onCancel: () => {},
        onRefreshSubscription: async () => fresh as never,
        onSave: async (payload) => {
          saves.push(payload);
          if (saves.length === 1) {
            throw new ApiProblemError(409, {
              type: "about:blank#instructions_conflict",
              title: "Instructions conflict",
              status: 409,
            });
          }
        },
      }),
    );
    const titleInput = await waitFor(
      () => container.querySelector<HTMLInputElement>('[data-testid="subscription-title"]'),
      "edit title input",
    );
    const textarea = await waitFor(
      () => container.querySelector<HTMLTextAreaElement>('[data-testid="subscription-instructions"]'),
      "instructions textarea",
    );
    await setTextInput(titleInput, "  My title draft  ");
    await setTextarea(textarea, "my instructions draft");
    await submitForm(container.querySelector("form")!);
    await waitFor(
      () => container.querySelector('[data-testid="instructions-conflict"]'),
      "conflict notice",
    );
    expect(saves).toHaveLength(1);
    expect(saves[0]).toEqual({
      kind: "patch",
      id: "sub-1",
      body: {
        title: "My title draft",
        instructions: "my instructions draft",
        expected_revision: 3,
      },
    });
    expect(titleInput.value).toBe("  My title draft  ");
    expect(textarea.value).toBe("my instructions draft");

    await submitForm(container.querySelector("form")!);
    await waitFor(() => saves.length === 2, "retry save");
    expect(saves[1]).toEqual({
      kind: "patch",
      id: "sub-1",
      body: {
        title: "My title draft",
        instructions: "my instructions draft",
        expected_revision: 4,
      },
    });
  });
});

describe("subscription title route save helper", () => {
  test("title-only patch skips rules health and sends only the title", async () => {
    const calls = { health: 0, patch: [] as unknown[], create: [] as unknown[] };
    const deps: SubscriptionRouteDeps = {
      fetchHealthz: async () => {
        calls.health += 1;
        throw new Error("must not fetch health");
      },
      patchSubscription: async (input) => {
        calls.patch.push(input);
        return { data: { id: "sub-1" }, response: new Response(null, { status: 200 }) };
      },
      createSubscription: async (input) => {
        calls.create.push(input);
        return { data: { id: "sub-2" }, response: new Response(null, { status: 201 }) };
      },
    };
    await submitSubscriptionSave({ kind: "patch", id: "sub-1", body: { title: "Renamed" } }, deps);
    expect(calls.health).toBe(0);
    expect(calls.patch).toEqual([{ path: { id: "sub-1" }, body: { title: "Renamed" } }]);
    expect(calls.create).toEqual([]);
  });
});
