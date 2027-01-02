# Ingress Card for Home Assistant

[![HACS Validation](https://github.com/mbrevda/ingress-iframe/actions/workflows/ci.yml/badge.svg)](https://github.com/mbrevda/ingress-iframe/actions/workflows/ci.yml)
[![hacs_badge](https://img.shields.io/badge/HACS-Default-41BDF5.svg)](https://github.com/hacs/default)

A drop-in replacement for the official Home Assistant **Webpage / Iframe** card that adds native **Supervisor Ingress** support and companion app compatibility.

Embed any add-on interface (Node-RED, ESPHome, Zigbee2MQTT, Grafana, Music Assistant, etc.) or external website directly inside your Lovelace dashboards while keeping your top header, tabs, and menu bar intact.

<p align="center">
  <img src="preview.svg" alt="Ingress Card Preview" width="680">
</p>

---

## Table of Contents

- [Why this exists](#why-this-exists)
- [Drop-In Replacement](#drop-in-replacement)
- [Features](#features)
- [Installation](#installation)
  - [Via HACS (Recommended)](#via-hacs-recommended)
  - [Manual Installation](#manual-installation)
- [Configuration Examples](#configuration-examples)
  - [Example 1: Fullscreen Dashboard View (Panel Mode)](#example-1-fullscreen-dashboard-view-panel-mode)
  - [Example 2: Dashboard Card with Title & Aspect Ratio](#example-2-dashboard-card-with-title--aspect-ratio)
  - [Example 3: Dynamic / Templated URL](#example-3-dynamic--templated-url)
- [Configuration Reference](#configuration-reference)
- [Security](#security)
- [License](#license)

---

## Why this exists

The official Home Assistant `iframe` / `webpage` card works for standard external websites, but when pointing to Home Assistant add-on panel routes (e.g. `/a0d7b954_nodered` or `/d5369777_music_assistant`):

1. **It works on Desktop Chrome** because desktop web sessions share browser storage credentials across same-origin frames.
2. **It hangs forever on the mobile Companion App** because the mobile app authenticates through a native Android/iOS bridge (`window.externalAuth`) available only to the root window. Sandboxed iframes do not inherit this bridge, leaving nested Home Assistant sessions unauthenticated.

**Ingress Card** drops directly in place of the core `iframe` card. It detects add-on and panel routes, establishes an authenticated Ingress session via Home Assistant's WebSocket connection, and embeds the add-on's direct web stream.

---

## Drop-In Replacement

Ingress Card accepts the core Webpage card configuration options (`url`, `title`, `aspect_ratio`, `allow`, `hide_background`, `allow_open_top_navigation`, `disable_sandbox`) plus extensions for `addon`, `panel`, `height`, `grid_options`, `sandbox`, and Jinja template values:

```yaml
# Before (Standard Home Assistant Iframe Card)
type: iframe
url: /a0d7b954_nodered
aspect_ratio: 50%

# After (Drop-In Ingress Card)
type: custom:ingress-card
url: /a0d7b954_nodered
aspect_ratio: 50%
```

---

## Features

- **Visual editor**: Card options are edited in the Home Assistant UI with live preview or in YAML.
- **Webpage card compatibility**: Supports the seven core Webpage card options alongside add-on and layout extensions.
- **Mobile companion apps**: Works on the Android and iOS companion apps.
- **Header and tab preservation**: Keeps the Lovelace top navigation, tabs, and sidebar visible.
- **Add-on and URL resolution**: Accepts add-on slugs (`a0d7b954_nodered`, `core_ssh`), sidebar panel routes (`/esphome`, `/zigbee2mqtt`), subpaths (`/esphome/devices`), query strings (`a0d7b954_nodered?theme=dark`), or external URLs (`https://...`).
- **Jinja templating**: Updates embedded panels or URLs when template values change (for example, `{{ states('input_text.active_dashboard') }}`).
- **Session keep-alive and reconnect recovery**: Uses one shared 60-second heartbeat timer per user ID and connection, isolates sessions by user ID, and reloads the iframe with a refreshed session after a WebSocket reconnect or session replacement.
- **Mixed-content protection**: Displays an error card instead of a blocked iframe when an `http://` URL is configured inside an `https://` Home Assistant page.
- **Panel and grid layouts**: Fills the available height in `panel` and `grid` layouts when neither `aspect_ratio` nor `height` is set.

---

## Installation

### Via HACS (Recommended)

[![Open your Home Assistant instance and open a repository inside the Home Assistant Community Store.](https://my.home-assistant.io/badges/hacs_repository.svg)](https://my.home-assistant.io/redirect/hacs_repository/?owner=mbrevda&repository=ingress-iframe&category=plugin)

1. Click the button above or open **HACS** in your Home Assistant sidebar.
2. Go to **Frontend** → Three dots (top right) → **Custom repositories**.
3. Add `https://github.com/mbrevda/ingress-iframe` (Category: **Lovelace** / **Dashboard**).
4. Search for **Ingress Card** and click **Download**.

### Manual Installation

1. Download `ingress-card.js` from the [latest release](https://github.com/mbrevda/ingress-iframe/releases).
2. Copy `ingress-card.js` into your `/config/www/` folder.
3. In Home Assistant, go to **Settings → Dashboards → Resources** and add:
   - **URL:** `/local/ingress-card.js`
   - **Resource type:** `JavaScript Module`

---

## Configuration Examples

### Example 1: Fullscreen Dashboard View (Panel Mode)

To display an add-on full-screen while keeping your dashboard top tabs:

```yaml
title: ESPHome
path: esphome
icon: mdi:chip
type: panel
cards:
  - type: custom:ingress-card
    url: /5c53de3b_esphome
```

### Example 2: Dashboard Card with Title & Aspect Ratio

Embed an add-on inside a standard dashboard column alongside other cards:

```yaml
type: custom:ingress-card
title: Node-RED Flows
url: /a0d7b954_nodered
aspect_ratio: 56.25% # 16:9
```

### Example 3: Dynamic / Templated URL

Switch the displayed addon or web app dynamically based on an entity or input helper:

```yaml
type: custom:ingress-card
url: "{{ '5c53de3b_esphome' if is_state('input_boolean.show_esphome', 'on') else 'a0d7b954_nodered' }}"
```

---

## Configuration Reference

| Option                      | Type      | Default                                                                                                    | Description                                                                                                                             |
| --------------------------- | --------- | ---------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `url` / `addon` / `panel`   | `string`  | **Required**                                                                                               | Add-on slug (for example, `5c53de3b_esphome`), panel route (`/esphome`), Jinja template, or URL; `addon` and `panel` alias `url`        |
| `title`                     | `string`  | `undefined`                                                                                                | Optional card header title and iframe `title` attribute                                                                                 |
| `aspect_ratio`              | `string`  | `undefined`                                                                                                | Responsive ratio (for example, `16:9`, `4:3`, `1:1`, `21:9`, `56.25%`, `50%`)                                                           |
| `height`                    | `string`  | `calc(100dvh - var(--header-height, 64px))` (`100%` in `panel` and `grid` layouts)                         | Custom CSS height (for example, `600px`, `80vh`) used when `aspect_ratio` is omitted                                                    |
| `hide_background`           | `boolean` | `false`                                                                                                    | Removes the card background, border, and shadow                                                                                         |
| `grid_options`              | `object`  | `{columns: "full", rows: 8}` (`rows: "auto"` when `aspect_ratio` is set)                                   | Lovelace Sections grid layout options (`columns`, `rows`, `min_columns`, `min_rows`)                                                    |
| `allow`                     | `string`  | `fullscreen; autoplay; clipboard-write; microphone; camera`                                                | Iframe `allow` feature policy attribute (core Webpage card default is `fullscreen`)                                                     |
| `sandbox`                   | `string`  | `allow-forms allow-modals allow-popups allow-pointer-lock allow-same-origin allow-scripts allow-downloads` | Custom iframe `sandbox` attribute value (card extension; overrides `allow_open_top_navigation`; ignored if `disable_sandbox` is `true`) |
| `allow_open_top_navigation` | `boolean` | `false`                                                                                                    | Adds `allow-top-navigation-by-user-activation` to the default `sandbox` attribute                                                       |
| `disable_sandbox`           | `boolean` | `false`                                                                                                    | Omits the `sandbox` attribute from the iframe                                                                                           |

---

## Security

- An add-on is served from the Home Assistant origin and embedded with `allow-same-origin` and `allow-scripts`, so its scripts have the access of the signed-in user, as they do in the built-in add-on panel. Only trusted add-ons belong in a card.
- Home Assistant keeps one `ingress_session` cookie per browser profile. Two users who are signed in at the same time need separate profiles.
- A tab that has loaded the card drops the Ingress session on logout. The card also clears the session cookie when it loads in a tab with no stored session for the signed-in user. In all other cases, the session expires 15 minutes after its last use. When the card is loaded through [`extra_module_url`](https://www.home-assistant.io/integrations/frontend/#extra_module_url) instead of as a dashboard resource, the logout listener runs in every tab.

---

## License

MIT © Moshe Brevda
