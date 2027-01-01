// Shared validation for subscription titles. Titles are single-line plain text, trimmed to 1-120 code points.
export const MAX_SUBSCRIPTION_TITLE_CODE_POINTS = 120;
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/;

export function subscriptionTitleCodePointLength(value: string): number {
  let count = 0;
  for (const _codePoint of value) count += 1;
  return count;
}

export function normalizeSubscriptionTitle(value: unknown, operation: string): string {
  if (typeof value !== "string") {
    throw new TypeError(`event-center: ${operation} title must be a string`);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new TypeError(`event-center: ${operation} title must not be empty`);
  }
  if (CONTROL_CHARACTER.test(trimmed)) {
    throw new TypeError(`event-center: ${operation} title must not contain control characters`);
  }
  if (subscriptionTitleCodePointLength(trimmed) > MAX_SUBSCRIPTION_TITLE_CODE_POINTS) {
    throw new TypeError(
      `event-center: ${operation} title must be at most ${MAX_SUBSCRIPTION_TITLE_CODE_POINTS} Unicode code points`,
    );
  }
  return trimmed;
}
