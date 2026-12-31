import { describe, expect, test } from "bun:test";
import { formatTime, formatVersionLabel, runBatchReplay, splitCSV } from "../src/lib/format.ts";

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

  test("formatVersionLabel prefixes semver versions and keeps other labels or a dash", () => {
    expect(formatVersionLabel("0.8.0")).toBe("v0.8.0");
    expect(formatVersionLabel(" 1.2.3-rc.1 ")).toBe("v1.2.3-rc.1");
    expect(formatVersionLabel("v0.8.0")).toBe("v0.8.0");
    expect(formatVersionLabel("dev")).toBe("dev");
    expect(formatVersionLabel(undefined)).toBe("—");
    expect(formatVersionLabel(null)).toBe("—");
    expect(formatVersionLabel("  ")).toBe("—");
  });
});
