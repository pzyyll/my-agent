import { client } from "@event-center/sdk/generated/client";
import type { Problem } from "@event-center/sdk/generated";

client.setConfig({
  baseUrl: "/",
  credentials: "include",
  headers: {
    "X-Requested-With": "fetch",
  },
});

export class ApiProblemError extends Error {
  readonly status: number;
  readonly problem: Partial<Problem>;

  constructor(status: number, problem: Partial<Problem>) {
    super(problem.detail ?? problem.title ?? `HTTP ${status}`);
    this.status = status;
    this.problem = problem;
  }
}

export function unwrap<T>(result: { data?: T; error?: unknown; response?: Response }): T {
  if (result.response?.ok) {
    if (result.response.status === 204) return undefined as T;
    return result.data as T;
  }
  const status = result.response?.status ?? 0;
  const problem =
    typeof result.error === "object" && result.error !== null
      ? (result.error as Partial<Problem>)
      : { title: "Request failed", detail: String(result.error ?? "network error"), status };
  throw new ApiProblemError(status, problem);
}

export function errorMessage(err: unknown): string {
  if (err instanceof ApiProblemError) {
    return err.problem.detail || err.problem.title || `HTTP ${err.status}`;
  }
  if (err instanceof Error) return err.message;
  return "请求失败";
}

export { client };
