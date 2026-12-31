import { describe, expect, test } from "bun:test";
import { withoutSource } from "../src/lib/source-list.ts";

describe("withoutSource", () => {
  test("removes only the deleted source from a list cache", () => {
    const list = {
      items: [
        { source: { id: "gone", name: "Test" } },
        { source: { id: "keep", name: "Other" } },
      ],
      next_cursor: "next",
    };
    expect(withoutSource(list, "gone")).toEqual({
      items: [{ source: { id: "keep", name: "Other" } }],
      next_cursor: "next",
    });
  });

  test("leaves a source detail cache unchanged", () => {
    const detail = { source: { id: "gone", name: "Test" }, webhook: { url: "http://hook" } };
    expect(withoutSource(detail, "gone")).toBe(detail);
  });
});
