import assert from "node:assert/strict";
import { test } from "node:test";
import { EVENT_CENTER_SWITCHES } from "../contract.ts";
import { SWITCH_LABEL_KEYS, messages } from "../messages.ts";

test("each of the fourteen Event Center tool switches shows its own operation name", () => {
  assert.equal(EVENT_CENTER_SWITCHES.length, 14);
  const catalog = (messages.translations as unknown as Array<{ locale?: string; messages?: Record<string, string> }>).find((entry) => entry.locale === "en")?.messages;
  assert.ok(catalog, "English messages catalog exists");
  const labels = EVENT_CENTER_SWITCHES.map((name) => {
    const key = SWITCH_LABEL_KEYS[name];
    assert.ok(key, "label key exists for " + name);
    const label = catalog![key];
    assert.ok(label.includes(name), "label names the operation: " + label);
    return label;
  });
  assert.equal(new Set(labels).size, EVENT_CENTER_SWITCHES.length);
  assert.equal(Object.values(catalog!).some((text) => /Owner approvals|Approve grant/.test(text)), false);
});
