import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import {
  Select,
  matchesSelectQuery,
  resolveSelectedOption,
  selectOptionSearchLabel,
  type SelectOption,
} from "../src/components/ui/select.tsx";

const sampleOptions: SelectOption<string>[] = [
  { value: "", label: "全部 Consumer" },
  { value: "con-1", label: "ci-dispatcher", meta: "disabled" },
  { value: "src-gh", label: "Repo Events", meta: "GitHub", keywords: "owner/repo webhook" },
];

describe("Select helpers", () => {
  test("resolveSelectedOption matches normal values, empty-string values, and returns undefined when missing", () => {
    expect(resolveSelectedOption(sampleOptions, "con-1")).toEqual(sampleOptions[1]);
    expect(resolveSelectedOption(sampleOptions, "")).toEqual(sampleOptions[0]);
    expect(resolveSelectedOption(sampleOptions, "unknown")).toBeUndefined();
  });

  test("selectOptionSearchLabel combines label, meta, and keywords", () => {
    expect(selectOptionSearchLabel({ value: "a", label: "Alpha" })).toBe("Alpha");
    expect(selectOptionSearchLabel({ value: "b", label: "Beta", meta: "GitHub" })).toBe("Beta GitHub");
    expect(
      selectOptionSearchLabel({ value: "c", label: "Gamma", meta: "webhook", keywords: "owner/repo" }),
    ).toBe("Gamma webhook owner/repo");
  });

  test("matchesSelectQuery trims whitespace, ignores case, and matches empty queries", () => {
    const label = selectOptionSearchLabel(sampleOptions[2]!);
    expect(matchesSelectQuery(label, "")).toBe(true);
    expect(matchesSelectQuery(label, "   ")).toBe(true);
    expect(matchesSelectQuery(label, "repo events")).toBe(true);
    expect(matchesSelectQuery(label, "  GITHUB ")).toBe(true);
    expect(matchesSelectQuery(label, "OWNER/REPO")).toBe(true);
    expect(matchesSelectQuery(label, "gitlab")).toBe(false);
  });
});

describe("Select component SSR", () => {
  test("renders selected option label and monospace meta inside a combobox trigger with id, aria-label, and disabled", () => {
    const html = renderToStaticMarkup(
      <Select
        id="sub-src"
        ariaLabel="选择 Source"
        value="src-gh"
        onValueChange={() => {}}
        options={sampleOptions}
        disabled
      />,
    );
    expect(html).toContain('role="combobox"');
    expect(html).toContain('aria-haspopup="listbox"');
    expect(html).toContain('id="sub-src"');
    expect(html).toContain('aria-label="选择 Source"');
    expect(html).toContain('disabled=""');
    expect(html).toContain("Repo Events");
    expect(html).toContain("GitHub");
    expect(html).toContain("font-mono-code");
  });

  test("renders the real label for empty-string option value instead of placeholder", () => {
    const html = renderToStaticMarkup(
      <Select
        ariaLabel="按 Consumer 筛选"
        value=""
        onValueChange={() => {}}
        options={sampleOptions}
        placeholder="请选择 Consumer"
      />,
    );
    expect(html).toContain("全部 Consumer");
    expect(html).not.toContain("请选择 Consumer");
  });

  test("renders placeholder when value matches no option", () => {
    const html = renderToStaticMarkup(
      <Select
        ariaLabel="选择 Source"
        value="missing"
        onValueChange={() => {}}
        options={sampleOptions}
        placeholder="请选择…"
      />,
    );
    expect(html).toContain("请选择…");
  });

  test("renders cleanly with searchable disabled and enabled", () => {
    const plain = renderToStaticMarkup(
      <Select
        value="src-gh"
        onValueChange={() => {}}
        options={sampleOptions}
        searchable={false}
      />,
    );
    const searchable = renderToStaticMarkup(
      <Select
        value="src-gh"
        onValueChange={() => {}}
        options={sampleOptions}
        searchable
        searchPlaceholder="搜索 Source…"
      />,
    );
    expect(plain).toContain("Repo Events");
    expect(searchable).toContain("Repo Events");
  });
});
