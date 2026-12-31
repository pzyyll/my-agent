import { getHealthz } from "@event-center/sdk/generated";
import { errorMessage, unwrap } from "./api.ts";

export const SUBSCRIPTION_RULE_FORMAT = "single_type_v1";

export type HealthResultLike = { data?: unknown; error?: unknown; response?: Response };
export type HealthFetcher = () => Promise<HealthResultLike>;

export class SubscriptionRulesUnsupportedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SubscriptionRulesUnsupportedError";
  }
}

export function filterCarriesRules(filter: unknown): boolean {
  return typeof filter === "object" && filter !== null && (filter as { rules?: unknown }).rules !== undefined;
}

export async function assertSubscriptionRulesSupported(
  filter: unknown,
  fetchHealthz: HealthFetcher = () => getHealthz() as unknown as Promise<HealthResultLike>,
): Promise<void> {
  if (!filterCarriesRules(filter)) return;
  let health: unknown;
  try {
    health = unwrap<unknown>(await fetchHealthz());
  } catch (err) {
    throw new SubscriptionRulesUnsupportedError(
      `无法确认服务端是否支持事件规则（subscription_rules 与 subscription_rule_format：${SUBSCRIPTION_RULE_FORMAT}），已阻止本次操作以防规则被忽略而变成全部事件订阅：${errorMessage(err)}`,
    );
  }
  const supported =
    typeof health === "object" &&
    health !== null &&
    (health as { subscription_rules?: unknown }).subscription_rules === true &&
    (health as { subscription_rule_format?: unknown }).subscription_rule_format === SUBSCRIPTION_RULE_FORMAT;
  if (!supported) {
    throw new SubscriptionRulesUnsupportedError(
      `当前服务端未声明支持事件规则（需要 subscription_rules === true 且 subscription_rule_format === "${SUBSCRIPTION_RULE_FORMAT}"），已阻止本次操作以防规则被忽略而变成全部事件订阅。请先升级服务端。`,
    );
  }
}
