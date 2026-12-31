import { Select as BaseSelect } from "@base-ui/react/select";
import { Check, ChevronDown, Search } from "lucide-react";

export type SelectOption<T extends string = string> = {
  value: T;
  label: string;
  meta?: string;
  keywords?: string;
  disabled?: boolean;
};

export type SelectProps<T extends string = string> = {
  id?: string;
  name?: string;
  value: T;
  onValueChange: (value: T) => void;
  options: readonly SelectOption<T>[];
  placeholder?: string;
  disabled?: boolean;
  searchable?: boolean;
  searchPlaceholder?: string;
  emptyText?: string;
  ariaLabel?: string;
  ariaLabelledBy?: string;
  className?: string;
  popupClassName?: string;
  modal?: boolean;
};

export function resolveSelectedOption<T extends string>(
  options: readonly SelectOption<T>[],
  value: string,
): SelectOption<T> | undefined {
  return options.find((opt) => opt.value === value);
}

export function selectOptionSearchLabel(option: SelectOption<string>): string {
  return [option.label, option.meta, option.keywords].filter(Boolean).join(" ");
}

export function matchesSelectQuery(text: string, query: string): boolean {
  const q = query.trim().toLowerCase();
  return q === "" || text.toLowerCase().includes(q);
}

export function Select<T extends string = string>({
  id,
  name,
  value,
  onValueChange,
  options,
  placeholder = "请选择…",
  disabled,
  searchable = false,
  searchPlaceholder = "搜索选项…",
  emptyText = "无匹配选项",
  ariaLabel,
  ariaLabelledBy,
  className = "",
  popupClassName = "",
  modal = false,
}: SelectProps<T>) {
  const items = options.map((opt) => ({ value: opt.value, label: opt.label }));

  const root = (
    <BaseSelect.Root
      id={id}
      name={name}
      value={value}
      onValueChange={(next) => {
        if (next !== null) onValueChange(next as T);
      }}
      items={items}
      disabled={disabled}
      modal={modal}
    >
      <BaseSelect.Trigger
        className={`ec-select-trigger ${className}`.trim()}
        aria-label={ariaLabel}
        aria-labelledby={ariaLabelledBy}
      >
        <BaseSelect.Value className="ec-select-value" placeholder={placeholder}>
          {(current) => {
            const selected =
              typeof current === "string" ? resolveSelectedOption(options, current) : undefined;
            if (!selected) {
              return <span className="text-[var(--color-muted)] truncate">{placeholder}</span>;
            }
            return (
              <span className="flex items-center gap-2 min-w-0">
                <span className="truncate">{selected.label}</span>
                {selected.meta && (
                  <span className="font-mono-code text-xs text-[var(--color-muted)] truncate">
                    {selected.meta}
                  </span>
                )}
              </span>
            );
          }}
        </BaseSelect.Value>
        <BaseSelect.Icon className="ec-select-chevron">
          <ChevronDown className="w-4 h-4" aria-hidden="true" />
        </BaseSelect.Icon>
      </BaseSelect.Trigger>
      <BaseSelect.Portal>
        <BaseSelect.Positioner
          className="ec-select-positioner"
          alignItemWithTrigger={false}
          sideOffset={4}
        >
          <BaseSelect.Popup className={`ec-select-popup ${popupClassName}`.trim()}>
            {searchable && (
              <>
                <div className="ec-select-search-wrap">
                  <div className="relative flex items-center">
                    <Search
                      className="w-3.5 h-3.5 text-[var(--color-muted)] absolute left-2.5 pointer-events-none"
                      aria-hidden="true"
                    />
                    <BaseSelect.Input
                      className="ec-select-search"
                      placeholder={searchPlaceholder}
                      aria-label={searchPlaceholder}
                      autoCorrect="off"
                      autoCapitalize="none"
                      spellCheck={false}
                    />
                  </div>
                </div>
                <BaseSelect.Empty className="ec-select-empty">{emptyText}</BaseSelect.Empty>
              </>
            )}
            <BaseSelect.List className="ec-select-list">
              {options.map((opt) => (
                <BaseSelect.Item
                  key={opt.value}
                  value={opt.value}
                  label={selectOptionSearchLabel(opt)}
                  disabled={opt.disabled}
                  className="ec-select-item"
                >
                  <span className="flex items-center gap-2 min-w-0">
                    <span className="w-4 h-4 shrink-0 inline-flex items-center justify-center">
                      <BaseSelect.ItemIndicator className="ec-select-check">
                        <Check className="w-4 h-4" aria-hidden="true" />
                      </BaseSelect.ItemIndicator>
                    </span>
                    <BaseSelect.ItemText className="truncate">{opt.label}</BaseSelect.ItemText>
                  </span>
                  {opt.meta && (
                    <span className="font-mono-code text-xs text-[var(--color-muted)] shrink-0">
                      {opt.meta}
                    </span>
                  )}
                </BaseSelect.Item>
              ))}
            </BaseSelect.List>
          </BaseSelect.Popup>
        </BaseSelect.Positioner>
      </BaseSelect.Portal>
    </BaseSelect.Root>
  );

  if (!searchable) {
    return root;
  }

  return (
    <BaseSelect.FilterProvider filter={matchesSelectQuery} autoHighlight>
      {root}
    </BaseSelect.FilterProvider>
  );
}
