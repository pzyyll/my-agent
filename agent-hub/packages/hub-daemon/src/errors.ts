import type { HubErrorCode } from "@agent-hub/core";

export class HubError extends Error {
  readonly code: HubErrorCode;
  readonly status: number;
  readonly details: Record<string, unknown> | undefined;

  constructor(
    code: HubErrorCode,
    status: number,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "HubError";
    this.code = code;
    this.status = status;
    this.details = details;
  }

  toJSON(): {
    error: { code: HubErrorCode; message: string; details?: Record<string, unknown> };
  } {
    return {
      error: {
        code: this.code,
        message: this.message,
        ...(this.details !== undefined ? { details: this.details } : {}),
      },
    };
  }
}
