import { HUB_PICKER_LOCALE_NS, en, zh } from "./locales.ts";
import { createHubSessionSource, type HubInputTriggerSource } from "./source.ts";

interface LocaleService {
  register(namespace: string, dictionaries: Record<string, Record<string, string>>): () => void;
  bind(namespace: string): (key: string, params?: Record<string, unknown>) => string;
}

interface InputTriggersService {
  registerSource(source: HubInputTriggerSource): () => void;
}

interface ClientContext {
  get(name: string): unknown;
  inject(names: readonly string[], callback: (scope: ClientContext) => void): void;
  effect(callback: () => unknown): void;
}

const dictionaries: Record<string, Record<string, string>> = { en, zh };

/** Client-half activation: requires the trigger pipeline and locale registry. */
export const inject = ["inputTriggers", "locale"];

export function apply(ctx: ClientContext): void {
  ctx.inject(["inputTriggers", "locale"], (scope) => {
    const locale = scope.get("locale") as LocaleService | undefined;
    const triggers = scope.get("inputTriggers") as InputTriggersService | undefined;
    if (!locale || !triggers) return;
    scope.effect(() => locale.register(HUB_PICKER_LOCALE_NS, dictionaries));
    const t = locale.bind(HUB_PICKER_LOCALE_NS);
    scope.effect(() =>
      triggers.registerSource(
        createHubSessionSource({
          t: (key) => t(key),
        }),
      ),
    );
  });
}
