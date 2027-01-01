import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as generated from "../src/generated/index.ts";

const generatedDir = join(import.meta.dir, "..", "src", "generated");
const sdkSource = readFileSync(join(generatedDir, "sdk.gen.ts"), "utf8");
const typesSource = readFileSync(join(generatedDir, "types.gen.ts"), "utf8");

const operations: Record<string, string> = {
  createConsumerConnection: "/api/v1/consumers/{id}/connections",
  listConsumerConnections: "/api/v1/consumers/{id}/connections",
  revokeConsumerConnection: "/api/v1/consumers/{id}/connections/{connection_id}",
  pairReceiver: "/api/v1/receiver/pair",
  getReceiver: "/api/v1/receiver",
  listReceiverSubscriptions: "/api/v1/receiver/subscriptions",
  getReceiverSubscription: "/api/v1/receiver/subscriptions/{id}",
  patchReceiverSubscription: "/api/v1/receiver/subscriptions/{id}",
  deleteReceiverSubscription: "/api/v1/receiver/subscriptions/{id}",
  getReceiverSource: "/api/v1/receiver/sources/{id}",
  listReceiverDeliveries: "/api/v1/receiver/deliveries",
  getReceiverEvent: "/api/v1/receiver/events/{id}",
  streamReceiver: "/api/v1/receiver/stream",
  claimReceiver: "/api/v1/receiver/claim",
  ackReceiver: "/api/v1/receiver/deliveries/{id}/ack",
  nackReceiver: "/api/v1/receiver/deliveries/{id}/nack",
};

function typeBlock(name: string): string {
  const match = typesSource.match(new RegExp(`export type ${name} = \\{[\\s\\S]*?\\n\\};`));
  if (!match) throw new Error(`generated type ${name} is missing`);
  return match[0].replace(/\/\*[\s\S]*?\*\//g, "");
}

function typeDeclaration(name: string): string {
  const start = typesSource.indexOf(`export type ${name} =`);
  if (start < 0) throw new Error(`generated type ${name} is missing`);
  const end = typesSource.indexOf("\n};", start);
  if (end < 0) throw new Error(`generated type ${name} has no object body`);
  return typesSource.slice(start, end + 3).replace(/\/\*[\s\S]*?\*\//g, "");
}

describe("generated consumer link contract", () => {
  test("exports every planned operation function with its path", () => {
    for (const [name, path] of Object.entries(operations)) {
      expect(typeof (generated as Record<string, unknown>)[name]).toBe("function");
      const start = sdkSource.indexOf(`export const ${name} =`);
      expect(start, `${name} function missing from sdk.gen.ts`).toBeGreaterThanOrEqual(0);
      const next = sdkSource.indexOf("\nexport const ", start + 1);
      const body = sdkSource.slice(start, next < 0 ? undefined : next);
      expect(body).toContain(`url: '${path}'`);
    }
  });

  test("receiver operations use receiverAuth and pair stays unauthenticated", () => {
    const receiverAuthUses = sdkSource.match(/key: 'receiverAuth'/g) ?? [];
    expect(receiverAuthUses.length).toBe(12);
    for (const name of Object.keys(operations)) {
      if (!name.endsWith("Receiver") || name === "pairReceiver") continue;
      const start = sdkSource.indexOf(`export const ${name} =`);
      const next = sdkSource.indexOf("\nexport const ", start + 1);
      const body = sdkSource.slice(start, next < 0 ? undefined : next);
      expect(body, `${name} must send the receiver bearer`).toContain("key: 'receiverAuth'");
    }
    const pairStart = sdkSource.indexOf("export const pairReceiver =");
    const pairBody = sdkSource.slice(pairStart, sdkSource.indexOf("\nexport const ", pairStart + 1));
    expect(pairBody).not.toContain("receiverAuth");
  });

  test("receiver and connection DTOs keep secrets out of list and delivery types", () => {
    const connection = typeBlock("ConsumerConnection");
    expect(connection).not.toContain("token");
    expect(connection).not.toContain("connection_url");
    expect(connection).not.toContain("code");
    const delivery = typeBlock("ReceiverDelivery");
    expect(delivery).not.toContain("last_error");
    expect(delivery).not.toContain("lease_token");
    expect(typeBlock("ReceiverPairResponse")).toContain("token: string");
    expect(typeBlock("ReceiverSourceResponse")).toContain("source: ReceiverSourceSummary");
    expect(typeBlock("ReceiverEventSummary")).toContain("subject?: string");
    expect(typeBlock("Receiver")).toContain("status: ReceiverStatus");
    expect(typesSource).toContain("export type ReceiverStatus = 'active' | 'disabled';");
  });
});

describe("generated subscription instructions contract", () => {
  test("Subscription exposes the optional persisted instructions fields", () => {
    const subscription = typeDeclaration("Subscription");
    expect(subscription).toMatch(/instructions\?: (?:string|SubscriptionInstructions);/);
    expect(subscription).toMatch(/instructions_revision\?: number;/);
    expect(subscription).toMatch(/instructions_updated_at\?: string;/);
    expect(subscription).toMatch(
      /instructions_updated_by\?: 'management' \| 'receiver' \| 'mcp' \| 'legacy';/,
    );
  });

  test("create and management patch expose optional instructions with expected_revision", () => {
    const create = typeDeclaration("CreateSubscriptionRequest");
    expect(create).toMatch(/instructions\?: (?:string|SubscriptionInstructions);/);
    expect(create).not.toContain("expected_revision");

    const patch = typeDeclaration("PatchSubscriptionRequest");
    expect(patch).toMatch(/instructions\?: (?:string|SubscriptionInstructions);/);
    expect(patch).toMatch(/expected_revision\?: number;/);
  });

  test("receiver patch and claimed delivery expose the shared optional fields", () => {
    const receiverPatch = typeDeclaration("PatchReceiverSubscriptionRequest");
    expect(receiverPatch).toMatch(/enabled\?: boolean;/);
    expect(receiverPatch).toMatch(/instructions\?: (?:string|SubscriptionInstructions);/);
    expect(receiverPatch).toMatch(/expected_revision\?: number;/);

    const claimed = typeDeclaration("ClaimedDelivery");
    expect(claimed).toMatch(/subscription_id\?: string;/);
    expect(claimed).toMatch(/instructions\?: (?:string|SubscriptionInstructions);/);
    expect(claimed).toMatch(/instructions_revision\?: number;/);
  });
});
