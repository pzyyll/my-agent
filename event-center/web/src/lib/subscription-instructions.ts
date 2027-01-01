import { ApiProblemError } from "./api.ts";

export const MAX_INSTRUCTIONS_CODE_POINTS = 16000;

export type SubscriptionInstructions = {
  instructions: string;
  instructions_revision: number;
  instructions_updated_at: string | null;
  instructions_updated_by: string | null;
};

export function instructionCodePointLength(value: string): number {
  let count = 0;
  for (const _codePoint of value) count += 1;
  return count;
}

export function readSubscriptionInstructions(subscription: unknown): SubscriptionInstructions {
  const record =
    subscription !== null && typeof subscription === "object" && !Array.isArray(subscription)
      ? (subscription as Record<string, unknown>)
      : {};
  const instructions = typeof record.instructions === "string" ? record.instructions : "";
  const revision =
    typeof record.instructions_revision === "number" &&
    Number.isSafeInteger(record.instructions_revision) &&
    record.instructions_revision >= 0
      ? record.instructions_revision
      : 0;
  const updatedAt =
    typeof record.instructions_updated_at === "string" && record.instructions_updated_at.length > 0
      ? record.instructions_updated_at
      : null;
  const updatedBy =
    typeof record.instructions_updated_by === "string" && record.instructions_updated_by.length > 0
      ? record.instructions_updated_by
      : null;
  return {
    instructions,
    instructions_revision: revision,
    instructions_updated_at: updatedAt,
    instructions_updated_by: updatedBy,
  };
}

export function validateInstructionsDraft(value: unknown): string | null {
  if (typeof value !== "string") return "订阅指令必须是文本";
  if (value.includes("\u0000")) return "订阅指令不能包含 NUL 字符";
  if (instructionCodePointLength(value) > MAX_INSTRUCTIONS_CODE_POINTS) {
    return `订阅指令最多 ${MAX_INSTRUCTIONS_CODE_POINTS} 个 Unicode 码点`;
  }
  return null;
}

export function isInstructionsConflict(error: unknown): boolean {
  if (!(error instanceof ApiProblemError) || error.status !== 409) return false;
  const problem = error.problem as Record<string, unknown>;
  const type = typeof problem.type === "string" ? problem.type : "";
  const code = typeof problem.code === "string" ? problem.code : "";
  return (
    type === "instructions_conflict" ||
    type.endsWith("#instructions_conflict") ||
    type.endsWith("/instructions_conflict") ||
    code === "instructions_conflict"
  );
}

export function instructionsSourceLabel(source: string | null | undefined): string {
  switch (source) {
    case "management":
      return "管理端（management）";
    case "receiver":
      return "Receiver（receiver）";
    case "mcp":
      return "MCP（mcp）";
    case "legacy":
      return "旧数据（legacy）";
    default:
      return source && source.trim() ? source : "未知";
  }
}
