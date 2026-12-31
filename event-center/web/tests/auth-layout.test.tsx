import { describe, expect, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { AuthLayout } from "../src/routes/setup.tsx";

function renderAuthLayout(version?: string | null) {
  const qc = new QueryClient();
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <AuthLayout badge="管理员登录" version={version}>
        <div>body</div>
      </AuthLayout>
    </QueryClientProvider>,
  );
}

describe("AuthLayout", () => {
  test("displays formatted version label beneath Event Center in the header", () => {
    const html = renderAuthLayout("0.8.0");
    expect(html).toContain("Event Center");
    expect(html).toContain("管理员登录");
    expect(html).toContain("v0.8.0");
    expect(html).toContain("font-mono-code");
  });

  test("falls back to a dash when version is unavailable", () => {
    const html = renderAuthLayout(null);
    expect(html).toContain("Event Center");
    expect(html).toContain("—");
  });
});
