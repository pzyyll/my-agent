// Shared validation for per-subscription instructions. Never include instruction text in validation messages.
export const MAX_INSTRUCTIONS_CODE_POINTS = 16000;

export function instructionCodePointLength(value: string): number {
  let count = 0;
  for (const _codePoint of value) count += 1;
  return count;
}

export function assertValidInstructions(value: unknown, operation: string): asserts value is string {
  if (typeof value !== "string") {
    throw new TypeError(`event-center: ${operation} instructions must be a string`);
  }
  if (value.includes("\u0000")) {
    throw new TypeError(`event-center: ${operation} instructions must not contain NUL`);
  }
  if (instructionCodePointLength(value) > MAX_INSTRUCTIONS_CODE_POINTS) {
    throw new TypeError(
      `event-center: ${operation} instructions must be at most ${MAX_INSTRUCTIONS_CODE_POINTS} Unicode code points`,
    );
  }
}

export function assertValidExpectedRevision(value: unknown, operation: string): asserts value is number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`event-center: ${operation} expected_revision must be a non-negative integer`);
  }
}

export function hasOwn(value: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

export function assertValidInstructionsPatch(body: Record<string, unknown>, operation: string): void {
  const hasInstructions = hasOwn(body, "instructions");
  const hasRevision = hasOwn(body, "expected_revision");
  if (!hasInstructions && !hasRevision) return;
  if (!hasInstructions) {
    throw new TypeError(`event-center: ${operation} expected_revision requires instructions`);
  }
  assertValidInstructions(body.instructions, operation);
  if (!hasRevision) {
    throw new TypeError(`event-center: ${operation} instructions requires expected_revision`);
  }
  assertValidExpectedRevision(body.expected_revision, operation);
}
