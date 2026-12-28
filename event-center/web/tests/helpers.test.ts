import { describe, expect, test } from "bun:test";
import { formatTime, runBatchReplay, splitCSV } from "../src/lib/format.ts";

describe("web helpers", () => {
  test("splitCSV trims whitespace and drops empty segments", () => {
    expect(splitCSV(" github.issue.opened, , github.pull_request.opened ,")).toEqual([
      "github.issue.opened",
      "github.pull_request.opened",
    ]);
    expect(splitCSV("  ")).toEqual([]);
  });

  test("runBatchReplay records successes and partial failures independently", async () => {
    const res = await runBatchReplay(["a", "b", "c"], async (id) => {
      if (id === "b") throw new Error("409 leased");
    });
    expect(res.succeeded).toEqual(["a", "c"]);
    expect(res.failed).toEqual([{ id: "b", error: "409 leased" }]);
  });

  test("formatTime handles null, invalid and ISO timestamps", () => {
    expect(formatTime(null)).toBe("—");
    expect(formatTime("2026-12-29T00:56:14Z")).toBe("2026-12-29 00:56:14 UTC");
    expect(formatTime("not-a-date")).toBe("not-a-date");
  });
});
