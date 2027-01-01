export const MAX_SUBSCRIPTION_TITLE_CODE_POINTS = 120;
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/;

export function subscriptionTitleCodePointLength(value: string): number {
  let count = 0;
  for (const _codePoint of value) count += 1;
  return count;
}

export function normalizeSubscriptionTitleDraft(
  value: unknown,
): { ok: true; title: string } | { ok: false; error: string } {
  if (typeof value !== "string") return { ok: false, error: "订阅标题必须是文本" };
  const title = value.trim();
  if (title.length === 0) return { ok: false, error: "订阅标题不能为空" };
  if (CONTROL_CHARACTER.test(title)) return { ok: false, error: "订阅标题不能包含控制字符或换行" };
  if (subscriptionTitleCodePointLength(title) > MAX_SUBSCRIPTION_TITLE_CODE_POINTS) {
    return { ok: false, error: `订阅标题最多 ${MAX_SUBSCRIPTION_TITLE_CODE_POINTS} 个字符` };
  }
  return { ok: true, title };
}
