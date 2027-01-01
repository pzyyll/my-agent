import { describe, expect, test } from "bun:test";
import { ApiProblemError } from "../src/lib/api.ts";
import {
  MAX_INSTRUCTIONS_CODE_POINTS,
  instructionCodePointLength,
  instructionsSourceLabel,
  isInstructionsConflict,
  readSubscriptionInstructions,
  validateInstructionsDraft,
} from "../src/lib/subscription-instructions.ts";
import {
  submitSubscriptionRefresh,
  submitSubscriptionSave,
  type SubscriptionRouteDeps,
} from "../src/routes/subscriptions.tsx";

describe("subscription instruction helpers", () => {
  test("counts Unicode code points and enforces the 16000 code point and NUL rules without echoing drafts", () => {
    expect(MAX_INSTRUCTIONS_CODE_POINTS).toBe(16000);
    expect(instructionCodePointLength("a😀中")).toBe(3);
    expect(instructionCodePointLength("😀".repeat(16000))).toBe(16000);
    expect(validateInstructionsDraft("")).toBeNull();
    expect(validateInstructionsDraft("line 1\nline 2")).toBeNull();
    expect(validateInstructionsDraft("😀".repeat(16000))).toBeNull();

    const sentinel = "SENSITIVE_DRAFT_SENTINEL";
    const nulError = validateInstructionsDraft(sentinel + "\u0000");
    expect(nulError).not.toBeNull();
    expect(nulError).not.toContain(sentinel);
    const longError = validateInstructionsDraft(sentinel + "😀".repeat(16000));
    expect(longError).not.toBeNull();
    expect(longError).not.toContain(sentinel);
    expect(longError).not.toContain("😀");
  });

  test("reads instruction metadata with safe defaults for old responses", () => {
    expect(
      readSubscriptionInstructions({
        instructions: "rules\n- one",
        instructions_revision: 4,
        instructions_updated_at: "2027-01-01T12:34:56Z",
        instructions_updated_by: "mcp",
      }),
    ).toEqual({
      instructions: "rules\n- one",
      instructions_revision: 4,
      instructions_updated_at: "2027-01-01T12:34:56Z",
      instructions_updated_by: "mcp",
    });
    expect(readSubscriptionInstructions({ id: "old" })).toEqual({
      instructions: "",
      instructions_revision: 0,
      instructions_updated_at: null,
      instructions_updated_by: null,
    });
    expect(
      readSubscriptionInstructions({
        instructions: null,
        instructions_revision: -1,
        instructions_updated_at: 9,
        instructions_updated_by: {},
      }),
    ).toEqual({
      instructions: "",
      instructions_revision: 0,
      instructions_updated_at: null,
      instructions_updated_by: null,
    });
  });

  test("recognizes only instructions_conflict 409 problems", () => {
    expect(isInstructionsConflict(new ApiProblemError(409, { type: "about:blank#instructions_conflict" }))).toBe(true);
    expect(isInstructionsConflict(new ApiProblemError(409, { type: "instructions_conflict" }))).toBe(true);
    expect(isInstructionsConflict(new ApiProblemError(409, { code: "instructions_conflict" }))).toBe(true);
    expect(isInstructionsConflict(new ApiProblemError(409, { type: "about:blank#lease_conflict" }))).toBe(false);
    expect(isInstructionsConflict(new ApiProblemError(400, { type: "about:blank#instructions_conflict" }))).toBe(false);
    expect(isInstructionsConflict(new Error("conflict"))).toBe(false);
  });

  test("labels instruction update sources with their stable identifiers", () => {
    expect(instructionsSourceLabel("management")).toContain("management");
    expect(instructionsSourceLabel("receiver")).toContain("receiver");
    expect(instructionsSourceLabel("mcp")).toContain("mcp");
    expect(instructionsSourceLabel("legacy")).toContain("legacy");
    expect(instructionsSourceLabel("unknown_src")).toContain("unknown_src");
    expect(instructionsSourceLabel(null)).toBe("未知");
  });
});

describe("subscriptions route save and refresh helpers", () => {
  test("submits instructions-only PATCH without touching rules health or filter", async () => {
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
    const body = { instructions: "line 1\nline 2", expected_revision: 2 };
    await submitSubscriptionSave({ kind: "patch", id: "sub-1", body }, deps);
    expect(calls.health).toBe(0);
    expect(calls.patch).toEqual([{ path: { id: "sub-1" }, body }]);
    await submitSubscriptionSave(
      {
        kind: "create",
        body: {
          consumer_id: "con-1",
          source_id: "src-1",
          title: "Created alerts",
          enabled: true,
          filter: { types: ["github.issue.opened"] },
          instructions: "created with instructions",
        },
      },
      deps,
    );
    expect(calls.health).toBe(0);
    expect(calls.create).toHaveLength(1);
    expect((calls.create[0] as { body: Record<string, unknown> }).body.instructions).toBe("created with instructions");
  });

  test("refresh fetches the latest subscription and surfaces 409 conflicts", async () => {
    const deps: SubscriptionRouteDeps = {
      getSubscription: async (input) => {
        expect(input).toEqual({ path: { id: "sub-1" } });
        return {
          data: {
            id: "sub-1",
            instructions: "server latest",
            instructions_revision: 5,
            instructions_updated_at: "2027-01-02T00:00:00Z",
            instructions_updated_by: "receiver",
          },
          response: new Response(null, { status: 200 }),
        };
      },
    };
    const fresh = await submitSubscriptionRefresh("sub-1", deps);
    expect(fresh).toMatchObject({ instructions: "server latest", instructions_revision: 5 });

    const conflictDeps: SubscriptionRouteDeps = {
      getSubscription: async () => ({
        error: { type: "about:blank#instructions_conflict", title: "Instructions conflict", status: 409 },
        response: new Response(null, { status: 409 }),
      }),
    };
    const err = await submitSubscriptionRefresh("sub-1", conflictDeps).catch((caught) => caught);
    expect(err).toBeInstanceOf(ApiProblemError);
    expect(isInstructionsConflict(err)).toBe(true);
  });
});
