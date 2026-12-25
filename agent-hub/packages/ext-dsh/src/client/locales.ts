export const HUB_PICKER_LOCALE_NS = "agent-hub";

export const en = {
  "section.harness": "Other harness sessions",
  "status.idle": "online",
  "status.busy": "busy",
} as const;

export const zh: Record<keyof typeof en, string> = {
  "section.harness": "其他 Harness 会话",
  "status.idle": "在线",
  "status.busy": "忙碌",
};

export type HubPickerLocaleKey = keyof typeof en;
