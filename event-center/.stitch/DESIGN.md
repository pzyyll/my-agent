---
version: alpha
name: Event Center Web Admin
description: Dual-theme operational admin console design system using DaisyUI bumblebee (light) and sunset (dark) OKLCH palettes, flat bordered surfaces, tabular metrics, and high-signal status indicators.
colors:
  light:
    base-100: "#FFFFFF"
    base-200: "#F5F5F5"
    base-300: "#E4E4E4"
    base-content: "#161616"
    primary: "#FDC700"
    primary-content: "#733E0A"
    secondary: "#FF8904"
    secondary-content: "#7C2808"
    accent: "#000000"
    accent-content: "#FFFFFF"
    neutral: "#433F3A"
    neutral-content: "#E6E4E3"
    info: "#00BAFE"
    info-content: "#014A70"
    success: "#00D390"
    success-content: "#004C39"
    warning: "#FCB700"
    warning-content: "#793205"
    error: "#FF6266"
    error-content: "#801518"
    muted: "#575757"
    border: "#DEDEDE"
    border-strong: "#C4C4C4"
    surface-hover: "#EFEFEF"
    code-bg: "#3C3733"
    code-fg: "#EAE7E5"
  dark:
    base-100: "#121C22"
    base-200: "#0E171E"
    base-300: "#091319"
    base-content: "#9FB9D0"
    primary: "#FF865B"
    primary-content: "#160603"
    secondary: "#FD6F9C"
    secondary-content: "#160409"
    accent: "#B387FA"
    accent-content: "#0C0615"
    neutral: "#1B262C"
    neutral-content: "#94A0A9"
    info: "#89E0EB"
    info-content: "#071213"
    success: "#ADDFAD"
    success-content: "#0B120B"
    warning: "#F1C892"
    warning-content: "#140F08"
    error: "#FFBBBD"
    error-content: "#160D0D"
    muted: "#6E8293"
    border: "#273239"
    border-strong: "#3D4A52"
    surface-hover: "#19242B"
    code-bg: "#060E14"
    code-fg: "#BDD1E2"
typography:
  kpi-metric:
    fontFamily: "-apple-system, BlinkMacSystemFont, \"Segoe UI\", \"Inter\", \"PingFang SC\", \"Hiragino Sans GB\", \"Microsoft YaHei\", sans-serif"
    fontSize: 30px
    fontWeight: 800
    lineHeight: 1.15
  page-title-auth:
    fontFamily: "-apple-system, BlinkMacSystemFont, \"Segoe UI\", \"Inter\", \"PingFang SC\", \"Hiragino Sans GB\", \"Microsoft YaHei\", sans-serif"
    fontSize: 20px
    fontWeight: 800
    lineHeight: 1.25
  section-title:
    fontFamily: "-apple-system, BlinkMacSystemFont, \"Segoe UI\", \"Inter\", \"PingFang SC\", \"Hiragino Sans GB\", \"Microsoft YaHei\", sans-serif"
    fontSize: 18px
    fontWeight: 800
    lineHeight: 1.25
  header-title:
    fontFamily: "-apple-system, BlinkMacSystemFont, \"Segoe UI\", \"Inter\", \"PingFang SC\", \"Hiragino Sans GB\", \"Microsoft YaHei\", sans-serif"
    fontSize: 16px
    fontWeight: 800
    lineHeight: 1.25
  modal-title:
    fontFamily: "-apple-system, BlinkMacSystemFont, \"Segoe UI\", \"Inter\", \"PingFang SC\", \"Hiragino Sans GB\", \"Microsoft YaHei\", sans-serif"
    fontSize: 16px
    fontWeight: 700
    lineHeight: 1.25
  body-md:
    fontFamily: "-apple-system, BlinkMacSystemFont, \"Segoe UI\", \"Inter\", \"PingFang SC\", \"Hiragino Sans GB\", \"Microsoft YaHei\", sans-serif"
    fontSize: 14px
    fontWeight: 400
    lineHeight: 1.5
  nav-item:
    fontFamily: "-apple-system, BlinkMacSystemFont, \"Segoe UI\", \"Inter\", \"PingFang SC\", \"Hiragino Sans GB\", \"Microsoft YaHei\", sans-serif"
    fontSize: 14px
    fontWeight: 500
    lineHeight: 1.25
  button-md:
    fontFamily: "-apple-system, BlinkMacSystemFont, \"Segoe UI\", \"Inter\", \"PingFang SC\", \"Hiragino Sans GB\", \"Microsoft YaHei\", sans-serif"
    fontSize: 14px
    fontWeight: 600
    lineHeight: 1
  table-cell:
    fontFamily: "-apple-system, BlinkMacSystemFont, \"Segoe UI\", \"Inter\", \"PingFang SC\", \"Hiragino Sans GB\", \"Microsoft YaHei\", sans-serif"
    fontSize: 13.6px
    fontWeight: 400
    lineHeight: 1.45
  tab-label:
    fontFamily: "-apple-system, BlinkMacSystemFont, \"Segoe UI\", \"Inter\", \"PingFang SC\", \"Hiragino Sans GB\", \"Microsoft YaHei\", sans-serif"
    fontSize: 13.6px
    fontWeight: 600
    lineHeight: 1.25
  alert-body:
    fontFamily: "-apple-system, BlinkMacSystemFont, \"Segoe UI\", \"Inter\", \"PingFang SC\", \"Hiragino Sans GB\", \"Microsoft YaHei\", sans-serif"
    fontSize: 13.6px
    fontWeight: 400
    lineHeight: 1.45
  label-sm:
    fontFamily: "-apple-system, BlinkMacSystemFont, \"Segoe UI\", \"Inter\", \"PingFang SC\", \"Hiragino Sans GB\", \"Microsoft YaHei\", sans-serif"
    fontSize: 12px
    fontWeight: 600
    lineHeight: 1.25
  badge:
    fontFamily: "-apple-system, BlinkMacSystemFont, \"Segoe UI\", \"Inter\", \"PingFang SC\", \"Hiragino Sans GB\", \"Microsoft YaHei\", sans-serif"
    fontSize: 12px
    fontWeight: 600
    lineHeight: 1
  table-header:
    fontFamily: "-apple-system, BlinkMacSystemFont, \"Segoe UI\", \"Inter\", \"PingFang SC\", \"Hiragino Sans GB\", \"Microsoft YaHei\", sans-serif"
    fontSize: 12px
    fontWeight: 700
    lineHeight: 1.25
    letterSpacing: 0.03em
  nav-group-label:
    fontFamily: "-apple-system, BlinkMacSystemFont, \"Segoe UI\", \"Inter\", \"PingFang SC\", \"Hiragino Sans GB\", \"Microsoft YaHei\", sans-serif"
    fontSize: 12px
    fontWeight: 700
    lineHeight: 1.25
    letterSpacing: 0.05em
  code-sm:
    fontFamily: "ui-monospace, SFMono-Regular, \"JetBrains Mono\", Menlo, Monaco, Consolas, monospace"
    fontSize: 12px
    fontWeight: 400
    lineHeight: 1.5
rounded:
  field: 0.5rem
  box: 1rem
  selector: 1rem
  full: 9999px
spacing:
  base: 4px
  xs: 4px
  sm: 8px
  md: 16px
  lg: 24px
  xl: 32px
  header-height: 64px
  sidebar-width: 240px
  sidebar-collapsed: 64px
  drawer-width: 256px
  auth-max-width: 448px
  modal-width: 544px
  modal-wide-width: 704px
  table-cell-x: 20px
  table-cell-y: 12.8px
  control-min-height: 36px
  control-sm-height: 30px
  badge-min-height: 24px
motion:
  nav-hover:
    duration: 120ms
    timingFunction: ease
  tooltip-fade:
    duration: 120ms
    timingFunction: ease
  button-state:
    duration: 140ms
    timingFunction: ease
  button-press:
    duration: 70ms
    timingFunction: "cubic-bezier(0.22, 1, 0.36, 1)"
  switch-thumb:
    duration: 150ms
    timingFunction: "cubic-bezier(0.22, 1, 0.36, 1)"
  sidebar-collapse:
    duration: 200ms
    timingFunction: ease-out
components:
  button-default:
    backgroundColor: "{colors.light.base-100}"
    textColor: "{colors.light.base-content}"
    typography: "{typography.button-md}"
    rounded: "{rounded.field}"
    height: "{spacing.control-min-height}"
    padding: 6.4px 14.4px
  button-default-hover:
    backgroundColor: "{colors.light.surface-hover}"
  button-default-dark:
    backgroundColor: "{colors.dark.base-100}"
    textColor: "{colors.dark.base-content}"
    typography: "{typography.button-md}"
    rounded: "{rounded.field}"
    height: "{spacing.control-min-height}"
    padding: 6.4px 14.4px
  button-default-dark-hover:
    backgroundColor: "{colors.dark.surface-hover}"
  button-primary:
    backgroundColor: "{colors.light.primary}"
    textColor: "{colors.light.primary-content}"
    typography: "{typography.button-md}"
    rounded: "{rounded.field}"
    height: "{spacing.control-min-height}"
    padding: 6.4px 14.4px
  button-primary-dark:
    backgroundColor: "{colors.dark.primary}"
    textColor: "{colors.dark.primary-content}"
    typography: "{typography.button-md}"
    rounded: "{rounded.field}"
    height: "{spacing.control-min-height}"
    padding: 6.4px 14.4px
  button-accent:
    backgroundColor: "{colors.light.accent}"
    textColor: "{colors.light.accent-content}"
    typography: "{typography.button-md}"
    rounded: "{rounded.field}"
    height: "{spacing.control-min-height}"
    padding: 6.4px 14.4px
  button-accent-dark:
    backgroundColor: "{colors.dark.accent}"
    textColor: "{colors.dark.accent-content}"
    typography: "{typography.button-md}"
    rounded: "{rounded.field}"
    height: "{spacing.control-min-height}"
    padding: 6.4px 14.4px
  button-neutral:
    backgroundColor: "{colors.light.neutral}"
    textColor: "{colors.light.neutral-content}"
    typography: "{typography.button-md}"
    rounded: "{rounded.field}"
    height: "{spacing.control-min-height}"
    padding: 6.4px 14.4px
  button-neutral-dark:
    backgroundColor: "{colors.dark.neutral}"
    textColor: "{colors.dark.neutral-content}"
    typography: "{typography.button-md}"
    rounded: "{rounded.field}"
    height: "{spacing.control-min-height}"
    padding: 6.4px 14.4px
  button-error:
    backgroundColor: "{colors.light.error}"
    textColor: "{colors.light.error-content}"
    typography: "{typography.button-md}"
    rounded: "{rounded.field}"
    height: "{spacing.control-min-height}"
    padding: 6.4px 14.4px
  button-error-dark:
    backgroundColor: "{colors.dark.error}"
    textColor: "{colors.dark.error-content}"
    typography: "{typography.button-md}"
    rounded: "{rounded.field}"
    height: "{spacing.control-min-height}"
    padding: 6.4px 14.4px
  button-ghost:
    backgroundColor: transparent
    textColor: "{colors.light.base-content}"
    typography: "{typography.button-md}"
    rounded: "{rounded.field}"
    height: "{spacing.control-min-height}"
    padding: 6.4px 14.4px
  button-sm:
    backgroundColor: "{colors.light.base-100}"
    textColor: "{colors.light.base-content}"
    typography: "{typography.label-sm}"
    rounded: "{rounded.field}"
    height: "{spacing.control-sm-height}"
    padding: 4px 10.4px
  card:
    backgroundColor: "{colors.light.base-100}"
    textColor: "{colors.light.base-content}"
    rounded: "{rounded.box}"
    padding: "{spacing.md}"
  card-dark:
    backgroundColor: "{colors.dark.base-100}"
    textColor: "{colors.dark.base-content}"
    rounded: "{rounded.box}"
    padding: "{spacing.md}"
  card-soft:
    backgroundColor: "{colors.light.base-200}"
    textColor: "{colors.light.base-content}"
    rounded: "{rounded.box}"
    padding: 12px
  card-soft-dark:
    backgroundColor: "{colors.dark.base-200}"
    textColor: "{colors.dark.base-content}"
    rounded: "{rounded.box}"
    padding: 12px
  code-block:
    backgroundColor: "{colors.light.code-bg}"
    textColor: "{colors.light.code-fg}"
    typography: "{typography.code-sm}"
    rounded: "{rounded.box}"
    padding: 14px
  code-block-dark:
    backgroundColor: "{colors.dark.code-bg}"
    textColor: "{colors.dark.code-fg}"
    typography: "{typography.code-sm}"
    rounded: "{rounded.box}"
    padding: 14px
  input-field:
    backgroundColor: "{colors.light.base-100}"
    textColor: "{colors.light.base-content}"
    typography: "{typography.body-md}"
    rounded: "{rounded.field}"
    height: "{spacing.control-min-height}"
    padding: 6.4px 11.2px
  input-field-dark:
    backgroundColor: "{colors.dark.base-100}"
    textColor: "{colors.dark.base-content}"
    typography: "{typography.body-md}"
    rounded: "{rounded.field}"
    height: "{spacing.control-min-height}"
    padding: 6.4px 11.2px
  badge-primary:
    backgroundColor: "{colors.light.primary}"
    textColor: "{colors.light.primary-content}"
    typography: "{typography.badge}"
    rounded: "{rounded.selector}"
    height: "{spacing.badge-min-height}"
    padding: 0px 10px
  badge-secondary:
    backgroundColor: "{colors.light.secondary}"
    textColor: "{colors.light.secondary-content}"
    typography: "{typography.badge}"
    rounded: "{rounded.selector}"
    height: "{spacing.badge-min-height}"
    padding: 0px 10px
  badge-secondary-dark:
    backgroundColor: "{colors.dark.secondary}"
    textColor: "{colors.dark.secondary-content}"
    typography: "{typography.badge}"
    rounded: "{rounded.selector}"
    height: "{spacing.badge-min-height}"
    padding: 0px 10px
  badge-info:
    backgroundColor: "{colors.light.info}"
    textColor: "{colors.light.info-content}"
    typography: "{typography.badge}"
    rounded: "{rounded.selector}"
    height: "{spacing.badge-min-height}"
    padding: 0px 10px
  badge-info-dark:
    backgroundColor: "{colors.dark.info}"
    textColor: "{colors.dark.info-content}"
    typography: "{typography.badge}"
    rounded: "{rounded.selector}"
    height: "{spacing.badge-min-height}"
    padding: 0px 10px
  badge-success:
    backgroundColor: "{colors.light.success}"
    textColor: "{colors.light.success-content}"
    typography: "{typography.badge}"
    rounded: "{rounded.selector}"
    height: "{spacing.badge-min-height}"
    padding: 0px 10px
  badge-success-dark:
    backgroundColor: "{colors.dark.success}"
    textColor: "{colors.dark.success-content}"
    typography: "{typography.badge}"
    rounded: "{rounded.selector}"
    height: "{spacing.badge-min-height}"
    padding: 0px 10px
  badge-warning:
    backgroundColor: "{colors.light.warning}"
    textColor: "{colors.light.warning-content}"
    typography: "{typography.badge}"
    rounded: "{rounded.selector}"
    height: "{spacing.badge-min-height}"
    padding: 0px 10px
  badge-warning-dark:
    backgroundColor: "{colors.dark.warning}"
    textColor: "{colors.dark.warning-content}"
    typography: "{typography.badge}"
    rounded: "{rounded.selector}"
    height: "{spacing.badge-min-height}"
    padding: 0px 10px
  badge-error:
    backgroundColor: "{colors.light.error}"
    textColor: "{colors.light.error-content}"
    typography: "{typography.badge}"
    rounded: "{rounded.selector}"
    height: "{spacing.badge-min-height}"
    padding: 0px 10px
  badge-error-dark:
    backgroundColor: "{colors.dark.error}"
    textColor: "{colors.dark.error-content}"
    typography: "{typography.badge}"
    rounded: "{rounded.selector}"
    height: "{spacing.badge-min-height}"
    padding: 0px 10px
  badge-soft:
    backgroundColor: "{colors.light.base-200}"
    textColor: "{colors.light.base-content}"
    typography: "{typography.badge}"
    rounded: "{rounded.selector}"
    height: "{spacing.badge-min-height}"
    padding: 0px 10px
  nav-item:
    backgroundColor: transparent
    textColor: "{colors.light.base-content}"
    typography: "{typography.nav-item}"
    rounded: "{rounded.field}"
    padding: 7.7px 11.5px
  nav-item-active:
    backgroundColor: "{colors.light.primary}"
    textColor: "{colors.light.primary-content}"
    typography: "{typography.nav-item}"
    rounded: "{rounded.field}"
    padding: 7.7px 11.5px
  nav-item-active-dark:
    backgroundColor: "{colors.dark.primary}"
    textColor: "{colors.dark.primary-content}"
    typography: "{typography.nav-item}"
    rounded: "{rounded.field}"
    padding: 7.7px 11.5px
  tooltip:
    backgroundColor: "{colors.light.code-bg}"
    textColor: "{colors.light.code-fg}"
    typography: "{typography.label-sm}"
    rounded: "{rounded.field}"
    padding: 5.6px 9.6px
  modal:
    backgroundColor: "{colors.light.base-100}"
    textColor: "{colors.light.base-content}"
    rounded: "{rounded.box}"
    width: "{spacing.modal-width}"
    padding: 20px
  modal-dark:
    backgroundColor: "{colors.dark.base-100}"
    textColor: "{colors.dark.base-content}"
    rounded: "{rounded.box}"
    width: "{spacing.modal-width}"
    padding: 20px
  switch-track:
    backgroundColor: "{colors.light.base-200}"
    rounded: "{rounded.selector}"
    width: 40px
    height: 22.4px
  switch-track-checked:
    backgroundColor: "{colors.light.primary}"
    rounded: "{rounded.selector}"
    width: 40px
    height: 22.4px
  table-header-cell:
    backgroundColor: "{colors.light.base-200}"
    textColor: "{colors.light.muted}"
    typography: "{typography.table-header}"
    padding: 12px 20px
  table-header-cell-dark:
    backgroundColor: "{colors.dark.base-200}"
    textColor: "{colors.dark.muted}"
    typography: "{typography.table-header}"
    padding: 12px 20px
---

# Event Center Web Admin

## Overview

Event Center Web Admin is a self-hosted operational control plane for managing event sources (GitHub/Generic webhooks and release watchers), consumers, subscriptions, standardized CloudEvents 1.0 streams, delivery leases, dead letters, API keys, audit logs, and admin security (TOTP, Passkeys, recovery codes, and sessions).

The visual identity balances high-signal operational clarity with restrained geometric warmth:

- **Audience:** Engineers and operators running self-hosted Event Center instances on desktop and mobile viewports.
- **Tone:** Direct, calm, and utilitarian. Avoid decorative clutter.
- **Dual-theme baseline:** Light mode uses DaisyUI `bumblebee` (crisp white cards, light gray canvas, warm yellow primary, pure black accent). Dark mode uses DaisyUI `sunset` (deep slate surfaces, warm coral primary, soft violet accent).
- **Surface philosophy:** Flat by default (`--depth: 0`) with clean `1px` borders and tonal steps (`base-100`, `base-200`, `base-300`). Optional depth (`[data-depth="1"]`) adds subtle inset highlights and drop shadows.
- **Information density:** Compact operational density anchored by `14px` body copy, `12px` minimum metadata labels, tabular numerals for counters, and monospace styling for IDs, routes, timestamps, and JSON payloads.

## Colors

The stylesheet (`event-center/web/src/styles/app.css`) defines adaptive theme tokens with CSS `light-dark()` backed by `<meta name="color-scheme" content="light dark">`. A synchronous inline script in `index.html` restores `localStorage["ec-color-scheme"]` (`"light"` or `"dark"`) before paint to prevent theme flashing.

Derived neutral mixes (`muted` and `surface-hover`) use `color-mix(in oklab, ...)` rather than `in oklch` to avoid the Chromium neutral powerless-hue magenta rendering bug.

YAML tokens store exact sRGB `#RRGGBB` conversions for tooling compatibility. The normative CSS source tokens are listed below:

| Token | Light (`bumblebee`) OKLCH / CSS | Light Hex | Dark (`sunset`) OKLCH / CSS | Dark Hex | Semantic Role |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `base-100` | `oklch(100% 0 0)` | `#FFFFFF` | `oklch(22% 0.019 237.69)` | `#121C22` | Primary surface for cards, sidebar, header, inputs, modals |
| `base-200` | `oklch(97% 0 0)` | `#F5F5F5` | `oklch(20% 0.019 237.69)` | `#0E171E` | Page canvas background, soft cards, table headers, footer bars |
| `base-300` | `oklch(92% 0 0)` | `#E4E4E4` | `oklch(18% 0.019 237.69)` | `#091319` | Recessed tracks (for example, KPI progress ring track) |
| `base-content` | `oklch(20% 0 0)` | `#161616` | `oklch(77.383% 0.043 245.096)` | `#9FB9D0` | Primary body text, headings, focus ring |
| `primary` | `oklch(85% 0.199 91.936)` | `#FDC700` | `oklch(74.703% 0.158 39.947)` | `#FF865B` | Primary CTAs, active nav item, checked switch, active tab underline, brand icon |
| `primary-content` | `oklch(42% 0.095 57.708)` | `#733E0A` | `oklch(14.94% 0.031 39.947)` | `#160603` | Text and icons on `primary` surfaces |
| `secondary` | `oklch(75% 0.183 55.934)` | `#FF8904` | `oklch(72.537% 0.177 2.72)` | `#FD6F9C` | Secondary semantic accent (used for `retry` delivery status badges) |
| `secondary-content` | `oklch(40% 0.123 38.172)` | `#7C2808` | `oklch(14.507% 0.035 2.72)` | `#160409` | Text and icons on `secondary` surfaces |
| `accent` | `oklch(0% 0 0)` | `#000000` | `oklch(71.294% 0.166 299.844)` | `#B387FA` | High-emphasis secondary action (Passkey login, secret confirmation button) |
| `accent-content` | `oklch(100% 0 0)` | `#FFFFFF` | `oklch(14.258% 0.033 299.844)` | `#0C0615` | Text and icons on `accent` surfaces |
| `neutral` | `oklch(37% 0.01 67.558)` | `#433F3A` | `oklch(26% 0.019 237.69)` | `#1B262C` | Avatars, neutral buttons, count badges inside active nav items |
| `neutral-content` | `oklch(92% 0.003 48.717)` | `#E6E4E3` | `oklch(70% 0.019 237.69)` | `#94A0A9` | Text and icons on `neutral` surfaces |
| `info` | `oklch(74% 0.16 232.661)` | `#00BAFE` | `oklch(85.559% 0.085 206.015)` | `#89E0EB` | Informational alerts and `leased` status |
| `info-content` | `oklch(39% 0.09 240.876)` | `#014A70` | `oklch(17.111% 0.017 206.015)` | `#071213` | Text and icons on `info` surfaces |
| `success` | `oklch(76% 0.177 163.223)` | `#00D390` | `oklch(85.56% 0.085 144.778)` | `#ADDFAD` | Ready status, `active` and `acknowledged` states |
| `success-content` | `oklch(37% 0.077 168.94)` | `#004C39` | `oklch(17.112% 0.017 144.778)` | `#0B120B` | Text and icons on `success` surfaces |
| `warning` | `oklch(82% 0.189 84.429)` | `#FCB700` | `oklch(85.569% 0.084 74.427)` | `#F1C892` | `paused` and `pending` states, watcher and secret warnings |
| `warning-content` | `oklch(41% 0.112 45.904)` | `#793205` | `oklch(17.113% 0.016 74.427)` | `#140F08` | Text and icons on `warning` surfaces |
| `error` | `oklch(70% 0.191 22.216)` | `#FF6266` | `oklch(85.511% 0.078 16.886)` | `#FFBBBD` | Destructive actions, `revoked` and `dead_letter` states, problem alerts |
| `error-content` | `oklch(39% 0.141 25.723)` | `#801518` | `oklch(17.102% 0.015 16.886)` | `#160D0D` | Text and icons on `error` surfaces |
| `muted` | `color-mix(in oklab, base-content 68%, base-100)` | `#575757` | `color-mix(in oklab, base-content 68%, base-100)` | `#6E8293` | Subtitles, metadata, placeholders, table headers, inactive tabs |
| `border` | `oklch(90% 0 0)` | `#DEDEDE` | `oklch(31% 0.02 237.69)` | `#273239` | Default `1px` card, divider, header, sidebar, and row borders |
| `border-strong` | `oklch(82% 0 0)` | `#C4C4C4` | `oklch(40% 0.022 237.69)` | `#3D4A52` | Controls, inputs, selects, modal frames, toast emphasis, mobile drawer |
| `surface-hover` | `color-mix(in oklab, base-content 6%, base-100)` | `#EFEFEF` | `color-mix(in oklab, base-content 6%, base-100)` | `#19242B` | Row, button, and inactive nav hover tint |
| `code-bg` | `oklch(34% 0.01 67.558)` | `#3C3733` | `oklch(16% 0.018 237.69)` | `#060E14` | Code blocks, JSON payload reveals, sidebar tooltips |
| `code-fg` | `oklch(93% 0.004 48.717)` | `#EAE7E5` | `oklch(85% 0.032 245.096)` | `#BDD1E2` | Foreground text inside code blocks and tooltips |

Outline badges and soft alerts derive translucent fills by mixing semantic hues at `10%–16%` into `base-100` in `oklab` space. Foreground text switches via `light-dark(<semantic>-content, <semantic>)` for legibility in both themes.

## Typography

The system relies on native OS sans-serif stacks with CJK fallbacks for instant rendering and clean Chinese/English mixed layout, paired with a monospace stack for technical identifiers:

- **UI Sans:** `-apple-system, BlinkMacSystemFont, "Segoe UI", "Inter", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif`
- **Monospace (`.font-mono-code`):** `ui-monospace, SFMono-Regular, "JetBrains Mono", Menlo, Monaco, Consolas, monospace`

Minimum font size across the interface is `12px` (`0.75rem`).

| Role | Size | Weight | Line Height | Usage |
| :--- | :--- | :--- | :--- | :--- |
| `kpi-metric` | `30px` (`text-3xl`) | `800` | `1.15` | Dashboard summary counters (`tabular-nums`) |
| `page-title-auth` | `20px` (`text-xl`) | `800` | `1.25` | Headings on `/setup`, `/login`, `/login/mfa` cards |
| `section-title` | `18px` (`text-lg`) | `800` | `1.25` | Entity titles on detail views (for example, Source Detail) |
| `header-title` | `16px` (`text-base`) | `800` | `1.25` | Sticky app header page title |
| `modal-title` | `16px` (`text-base`) | `700` | `1.25` | Modal and confirmation dialog titles |
| `body-md` | `14px` | `400` | `1.5` | Default document body, inputs, form controls |
| `nav-item` | `14px` (`0.875rem`) | `500` (`700` active) | `1.25` | Sidebar navigation items |
| `button-md` | `14px` (`0.875rem`) | `600` | `1` | Standard action buttons (`ec-btn`) |
| `table-cell` | `13.6px` (`0.85rem`) | `400` | `1.45` | Data table body rows |
| `tab-label` | `13.6px` (`0.85rem`) | `600` | `1.25` | Underline tab triggers (`ec-tab`) |
| `alert-body` | `13.6px` (`0.85rem`) | `400` | `1.45` | Alert banner prose |
| `label-sm` | `12px` (`text-xs`) | `600`–`700` | `1.25` | Form labels, subtitles, small buttons, toast copy |
| `badge` | `12px` (`0.75rem`) | `600` | `1` | Status chips and route badges (uses `text-box: trim-both cap alphabetic` when supported) |
| `table-header` | `12px` (`0.75rem`) | `700` | `1.25` | Uppercase table column headers (`letter-spacing: 0.03em`) |
| `nav-group-label` | `12px` (`text-xs`) | `700` | `1.25` | Uppercase sidebar group headers (`letter-spacing: 0.05em`) |
| `code-sm` | `12px` (`text-xs`) | `400` | `1.5` | Monospace event IDs, route pills, JSON payloads, secrets, TOTP digits |

For numeric displays (KPI counts, badge counts, attempt counters, TOTP input), apply `tabular-nums` so values stay vertically aligned during updates.

## Layout

Event Center uses a two-column persistent shell on desktop (`lg` and above) and a single-column stacked shell with a slide-over navigation drawer on smaller screens.

- **Base spacing unit:** `4px` (`--size-selector: 0.25rem`, `--size-field: 0.25rem`).
- **Top header (`.ec-header`):** Sticky, `64px` (`4rem`) tall, translucent `base-100` (`94%`) with `8px` backdrop blur and a `1px` bottom border. Displays menu toggle (mobile), page title, route path pill (`sm+`), subtitle (`sm+`), server readiness badge (`md+`), and quick Light/Dark toggle.
- **Desktop sidebar (`aside`):** Sticky full viewport height (`h-screen`), `240px` (`w-60`) expanded or `64px` (`w-16`) collapsed (persisted in `localStorage["ec-sidebar-collapsed"]`). Shows 4 navigation groups: Overview, Event Flow (`Sources`, `Consumers`, `Subscriptions`), Observation & Delivery (`Events`, `Deliveries`, `Dead Letters`), and System Settings (`API Keys`, `Audit Logs`, Security & 2FA, `Settings`). Collapsed mode hides group labels, shows centered `40px × 40px` icon triggers with right-side tooltips, and renders a `8px` error dot on `Dead Letters` when counts exceed zero.
- **Mobile navigation drawer:** `256px` (`w-64`, max `85vw`) fixed panel over a `black/40` scrim.
- **Main content area:** Full fluid width (`flex-1 min-w-0`), padded `16px` (`p-4`) on mobile and `24px` (`lg:p-6`) on desktop. Sections stack vertically with `16px` (`space-y-4`) gaps.
- **Grids:** Dashboard KPI row uses `1` column (mobile), `2` columns (`sm`), `4` columns (`xl`) with `16px` gap. Dashboard lower row uses a `12`-column grid on `xl` (`7` cols recent events table, `5` cols delivery status distribution).
- **Centered auth layout (`AuthLayout`):** Full-height flex column with `64px` header and centered card capped at `448px` (`max-w-md`).
- **Modals:** Centered viewport dialogs with `min(94vw, 544px)` standard width (`34rem`) and `min(95vw, 704px)` wide variant (`44rem`), capped at `88vh` height with internal scroll.

## Elevation & Depth

Hierarchy is flat by default (`--depth: 0`):

- **Default (`--depth: 0`):** `--shadow-card`, `--shadow-btn`, and `--shadow-control-inset` all resolve to `none`. Separation relies exclusively on `1px` borders (`--color-border`, `--color-border-strong`) and background tonal shifts (`base-200` canvas → `base-100` card → `base-200` inset box or `code-bg` payload panel).
- **Opt-in depth (`[data-depth="1"]`):** Toggled via `/settings` (`localStorage["ec-depth"]`). Adds hairline top highlights and crisp low-spread shadows:
  - Card: light `0 1px 0 0 rgba(255,255,255,0.9) inset, 0 2px 6px -2px rgba(0,0,0,0.05)`; dark `0 1px 0 0 rgba(255,255,255,0.05) inset, 0 4px 12px -4px rgba(0,0,0,0.35)`.
  - Button / active nav: light `0 1px 0 0 rgba(255,255,255,0.45) inset, 0 2px 0 0 rgba(0,0,0,0.08)`; dark `0 1px 0 0 rgba(255,255,255,0.14) inset, 0 2px 0 0 rgba(0,0,0,0.35)`.
  - Form control inset: light `0 1px 2px 0 rgba(0,0,0,0.04) inset`; dark `0 1px 2px 0 rgba(0,0,0,0.28) inset`.
- **Overlays:** Modals and alert dialogs always render above a `rgba(12, 16, 22, 0.48)` backdrop with `3px` blur and cast `0 24px 60px -16px rgba(0, 0, 0, 0.35)`.
- **Sticky header:** Translucent `color-mix(in oklab, base-100 94%, transparent)` with `backdrop-filter: blur(8px)`.

## Shapes

All corners derive from three semantic radius tokens plus circular utilities, paired with a uniform `1px` border (`--border: 1px`):

- **`--radius-field` (`0.5rem` / `8px`):** Buttons, inputs, selects, textareas, navigation items, tooltips, inner queue-status rows, stacked mobile table row cards, and the brand icon badge.
- **`--radius-box` (`1rem` / `16px`):** Cards (`.ec-card`, `.ec-card-soft`), code blocks, alerts, modal popups, theme selector tiles, and auth icon container.
- **`--radius-selector` (`1rem` / `16px`):** Pill badges (`.ec-badge`) and toggle switch tracks (`.ec-switch`).
- **`full` (`9999px`):** User avatars, toggle switch thumbs, live status dots, and collapsed sidebar dead-letter indicator dots.
- **Underline tabs:** Active tab indicator is a `3px` bottom bar in `primary` with `3px 3px 0 0` top rounding.

## Motion & Micro-interaction

Motion is brief, purposeful, and disabled when `prefers-reduced-motion: reduce` is active:

- **Navigation & tooltips:** `120ms ease` for background/border/opacity transitions. Tooltips enter and exit with a subtle `translateX(-4px)` shift and `opacity: 0` fade (transform disabled under reduced motion). Tooltip provider uses `delay: 180ms`, `closeDelay: 0ms`, `timeout: 400ms`.
- **Buttons:** `140ms ease` for color and opacity changes (`opacity: 0.86` hover, `0.78` active on solid semantic buttons; `surface-hover` tint on outline/ghost buttons). When motion is allowed, pressing scales buttons to `0.96` over `70ms cubic-bezier(0.22, 1, 0.36, 1)`.
- **Switches:** Track background shifts in `150ms ease`; circular thumb glides `translateX(1.08rem)` in `150ms cubic-bezier(0.22, 1, 0.36, 1)`.
- **Sidebar collapse:** Width animates between `240px` and `64px` over `200ms ease-out` (`motion-reduce:transition-none`).
- **Toasts:** Auto-dismiss after `3200ms` in the bottom-right live region (`aria-live="polite"`).

## Voice & Content Strategy

The shipped interface uses concise **Simplified Chinese** UI copy paired with established English technical terms and domain enums:

- **Keep domain nouns and enum literals in English:** `Dashboard`, `Sources`, `Consumers`, `Subscriptions`, `Events`, `Deliveries`, `Dead Letters`, `API Keys`, `Audit Logs`, `Settings`, `CloudEvent 1.0`, `Passkey`, `Authenticator`, `Watcher`, `Replay`, `active`, `paused`, `archived`, `disabled`, `revoked`, `acknowledged`, `pending`, `leased`, `retry`, `dead_letter`, `webhook`, `watcher`.
- **Use crisp operational phrasing:** State exact counts, UTC timestamps, truncated UUIDs (`id.slice(0, 8)…`), HTTP status rules (for example, `409` on repeat `/setup`), and clear action confirmations.
- **Safety and irreversibility:** Explicitly warn operators before rotating secrets, regenerating recovery codes, disabling 2FA, or revealing one-time plaintext credentials (state that plaintext clears from browser memory on close).
- **Empty and loading states:** Use brief factual labels (`加载中…`, `暂无事件记录`, `死信队列已清空`).

## Components

Shared primitives live in `event-center/web/src/styles/app.css` and `event-center/web/src/components/ui/primitives.tsx` (built on `@base-ui/react` and `lucide-react`):

- **Buttons (`.ec-btn`):** Minimum height `36px` (`30px` for `.ec-btn-sm`), `1px` border on default variant, transparent border on solid semantic variants (`primary`, `accent`, `neutral`, `error`) and `.ec-btn-ghost`. Disabled buttons drop to `0.48` opacity with `cursor: not-allowed`.
- **Cards (`.ec-card`, `.ec-card-soft`):** `base-100` (primary) or `base-200` (nested soft inset) with `1px` `--color-border` and `16px` radius. KPI cards pair a `12px` muted label, `28px × 28px` icon badge, `30px` tabular count, optional `64px × 64px` SVG ring gauge, and bottom metadata line.
- **Code Blocks (`.ec-code-block`):** High-contrast dark surface (`code-bg` / `code-fg`) in both themes with subtle `10%` mixed border, `12px` monospace selectable text, and inline copy button.
- **Form Controls (`.ec-input`, `.ec-select`, `.ec-textarea`, `.ec-check`):** Full-width `36px` minimum height, `1px` `--color-border-strong`, `8px` radius. Custom CSS chevron on `.ec-select` (`appearance: none`, `36px` right padding). Native checkboxes use `accent-color: var(--color-primary)`.
- **Badges & `StatusBadge` (`.ec-badge`):** Minimum height `24px`, pill shape (`16px` radius), `12px` semibold. Always pair **icon + text + color**:
  - `active`, `acknowledged` → `success` + `CheckCircle2`
  - `paused`, `disabled` → `warning` (`paused`) / `soft` (`disabled`) + `Pause`
  - `archived` → `soft` + `Archive`
  - `revoked`, `dead_letter` → `error` + `XCircle`
  - `pending` → `warning` + `Clock`
  - `leased` → `info` + `Activity`
  - `retry` → `secondary` + `RotateCw`
  - Fallback → `soft` + `Info`
  - Outline variants (`.ec-badge-outline-{info,success,warning,error}`) render tinted fills for header readiness indicators and KPI states.
- **Alerts (`.ec-alert`):** Flex row with `16px` leading icon and `16px` radius. Four variants:
  - `warning-dashed`: `1px dashed` warning border for watcher errors and one-time secret warnings.
  - `error-soft`: soft tinted error container for `ProblemAlert` (dismissible RFC 9457 error banner) and active dead-letter counts.
  - `success-outline`: solid `success` border for clear dead-letter queue status.
  - `info-solid`: solid `info` fill with `info-content` text for prominent informational notices.
- **Toggle Switch (`ToggleSwitch`):** Base UI `Switch`, `40px × 22.4px` track, `16px` white/base-100 thumb with subtle border, `primary` background when checked.
- **Navigation (`AppShell`):** `.ec-nav-item` uses `primary` fill and `700` weight when `[data-active="true"]`, paired with right-aligned tabular count badges (`error` for dead letters, `neutral`/`soft` for active sources). Collapsed rail items attach Base UI `Tooltip`.
- **Tabs (`.ec-tablist`, `.ec-tab`):** Horizontally scrollable strip with `1px` bottom border and `3px` `primary` bottom bar on the active tab (used for 2FA method selection and Source Detail panels).
- **Data Tables (`.ec-table-region`, `.ec-table.ec-stack`):** Sticky `base-200` header row with uppercase `12px` labels, `12.8px 20px` cell padding, and `surface-hover` row highlight. Uses CSS container queries (`@container (width < 600px)`) to reflow rows into bordered vertical cards using `td[data-label]` labels on narrow containers.
- **Modals & Dialogs (`Modal`, `ConfirmDialog`, `SecretRevealModal`):** Built on Base UI `Dialog` and `AlertDialog`. Header has bottom border and close button; `ConfirmDialog` adds a `base-200` action footer with Cancel and semantic confirm button; `SecretRevealModal` adds a `warning-dashed` alert, dark code block with copy button, and clears plaintext from React state on close.
- **Toast (`ToastProvider`):** Bottom-right fixed stack (`max-w-[min(92vw,24rem)]`), `ec-card` with `--color-border-strong`, `role="status"` live region, semantic icon badge on the left, dismisses after `3.2s`.
- **Keyboard Focus:** Global `:focus-visible` ring is `2px solid var(--color-base-content)` with `2px` offset. `@media (forced-colors: active)` applies explicit `1px solid CanvasText` borders to cards, buttons, badges, and active nav items.

## Do's and Don'ts

- **Do** use semantic icon + text + color together for every status badge and alert so state never relies on color alone.
- **Do** preserve `light-dark()` duality when designing new screens; validate both Light (`bumblebee`) and Dark (`sunset`) surfaces rather than hardcoding white or black backgrounds.
- **Do** keep tabular numerals (`tabular-nums`) on KPI figures, retry counters, badge counts, and 6-digit TOTP codes, and monospace (`.font-mono-code`) on IDs, routes, timestamps, and JSON payloads.
- **Do** respect the `12px` minimum font size and `4px` base spacing rhythm.
- **Do** wrap wide tables in `.ec-table-region` with `data-label` attributes on each `<td>` so mobile container stacking works cleanly.
- **Do** clear one-time secrets (`webhook_secret`, API keys, recovery codes) from client memory immediately when `SecretRevealModal` closes.
- **Don't** mix `in oklch` inside `color-mix()` for neutral tones; always use `color-mix(in oklab, ...)` to avoid Chromium's neutral powerless-hue magenta bug.
- **Don't** add heavy drop shadows by default; keep `--depth: 0` flat bordered styling unless the user explicitly enables `[data-depth="1"]`.
- **Don't** rely solely on raw text or small-size `secondary`, `info`, or `error` solid fills in Light mode without awareness of the known WCAG contrast caveat below.
- **Known WCAG AA Contrast Caveat (Shipped Values Preserved Verbatim):**
  - Dark mode (`sunset`): all measured semantic foreground/background pairs score `7.37:1` – `12.62:1` (passes WCAG AA and AAA).
  - Light mode (`bumblebee`): `base-content` (`18.10:1`), `primary` (`5.53:1`), `success` (`5.09:1`), and `warning` (`5.24:1`) pass WCAG AA (`4.5:1`). However, three shipped pairs fall **below** `4.5:1` for small normal text: `secondary-content` on `secondary` (`4.09:1`), `info-content` on `info` (`4.27:1`), and `error-content` on `error` (`3.54:1`). This document records the exact shipped tokens verbatim; avoid placing tiny body copy on those three solid Light fills without pairing bold labels, icons, or outline badge variants (or adjusting those three tokens in a future design pass).
