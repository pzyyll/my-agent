import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { ProblemAlert } from "../src/components/ui/primitives.tsx";

describe("ProblemAlert", () => {
  test("renders nothing without an error", () => {
    expect(renderToStaticMarkup(<ProblemAlert error={null} />)).toBe("");
  });

  test("renders the error message with a manual dismiss button", () => {
    const html = renderToStaticMarkup(<ProblemAlert error={new Error("create source failed")} />);
    expect(html).toContain("create source failed");
    expect(html).toMatch(/<button[^>]*aria-label="关闭错误提示"[^>]*>/);
  });

  test("renders the dismiss button alongside a configured onDismiss handler", () => {
    const html = renderToStaticMarkup(
      <ProblemAlert error={new Error("create source failed")} onDismiss={() => {}} />,
    );
    expect(html).toContain("create source failed");
    expect(html).toMatch(/<button[^>]*aria-label="关闭错误提示"[^>]*>/);
  });
});
