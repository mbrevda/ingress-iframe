type HassPanelInfo = {
  component_name?: string;
  config?: {addon?: string; url?: string; [key: string]: unknown};
  icon?: string | null;
  title?: string | null;
  url_path?: string;
  [key: string]: unknown;
};

function isTemplate(value: unknown): boolean {
  if (typeof value !== "string") return false;
  return value.includes("{{") || value.includes("{%");
}

function cleanTarget(value: unknown): string {
  if (typeof value !== "string") return "";
  return value.trim();
}

function parseAspectRatio(value?: string | null): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;

  const ratioMatch = /^(\d+(?:\.\d+)?)\s*[:/]\s*(\d+(?:\.\d+)?)$/.exec(trimmed);
  if (ratioMatch) {
    const width = Number.parseFloat(ratioMatch[1]);
    const height = Number.parseFloat(ratioMatch[2]);
    if (width > 0 && height > 0) {
      const pct = (height / width) * 100;
      return `${pct.toFixed(2).replace(/\.?0+$/, "")}%`;
    }
  }

  return trimmed;
}

const FRAME_URL_BASE = "http://localhost/";

/**
 * Reports whether a URL may be loaded in the card's iframe. Only http and
 * https URLs, including relative paths, are allowed, so schemes such as
 * `javascript:` and `data:` cannot run in the Home Assistant origin.
 */
function isSafeFrameUrl(value: string): boolean {
  try {
    const base =
      typeof location === "undefined" ? FRAME_URL_BASE : location.href;
    const {protocol} = new URL(value, base);
    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * Returns the normalized path of a URL that the browser would load from the
 * Ingress proxy on the current host, or null for any other URL. Matching the
 * resolved URL covers spellings such as `/./api/hassio_ingress/` and
 * `//host/api/hassio_ingress/`, which also receive the Ingress cookie.
 */
function resolveIngressPath(value: string): string | null {
  try {
    const page = new URL(
      typeof location === "undefined" ? FRAME_URL_BASE : location.href,
    );
    const {hash, host, pathname, search} = new URL(value, page);
    if (host !== page.host || !pathname.startsWith("/api/hassio_ingress/")) {
      return null;
    }
    return `${pathname}${search}${hash}`;
  } catch {
    return null;
  }
}

/**
 * Reports whether loading the URL inside the current page would be blocked as
 * mixed content (an http URL inside an https page).
 */
function isMixedContentUrl(
  value: string,
  pageHref: string | undefined = typeof location === "undefined"
    ? undefined
    : location.href,
): boolean {
  if (!pageHref) return false;
  try {
    const page = new URL(pageHref);
    if (page.protocol !== "https:") return false;
    return new URL(value, page).protocol === "http:";
  } catch {
    return false;
  }
}

/**
 * Returns the value when it is safe to place inside a CSS declaration, or the
 * fallback when it contains characters that could end the declaration, the
 * rule, or the surrounding style element.
 */
function safeCssValue(value: string, fallback: string): string {
  return /^[^;{}<>"'\\]*$/.test(value) ? value : fallback;
}

function stripOrigin(target: string): string {
  if (typeof location !== "undefined" && target.startsWith(location.origin)) {
    return target.slice(location.origin.length);
  }
  try {
    if (/^https?:\/\//i.test(target)) {
      const parsed = new URL(target);
      if (typeof location !== "undefined" && parsed.host === location.host) {
        return `${parsed.pathname}${parsed.search}${parsed.hash}`;
      }
    }
  } catch {
    // Ignore URL parse error
  }
  return target;
}

function getPanelSlug(
  panel: HassPanelInfo | undefined,
  fallback: string,
): string | null {
  if (!panel) return null;
  const addon = panel.config?.addon;
  if (typeof addon === "string" && addon.length > 0) return addon;
  if (panel.component_name === "hassio") return panel.url_path ?? fallback;
  return null;
}

function findPanelAddon(
  firstPart: string,
  panels?: Record<string, HassPanelInfo>,
): string | null {
  if (!panels) return null;

  const directSlug = getPanelSlug(panels[firstPart], firstPart);
  if (directSlug) return directSlug;

  const query = firstPart.toLowerCase();
  for (const [key, panel] of Object.entries(panels)) {
    const keyMatch = key.toLowerCase() === query;
    const urlMatch = panel?.url_path?.toLowerCase() === query;
    const titleMatch = panel?.title?.toLowerCase() === query;

    if (keyMatch || urlMatch || titleMatch) {
      const slug = getPanelSlug(panel, key);
      if (slug) return slug;
    }
  }

  return null;
}

/**
 * Extracts the addon slug if the target refers to an addon or panel.
 *
 * Targets can be:
 * - Direct addon slug: "a0d7b954_nodered", "core_ssh", "5c53de3b_esphome"
 * - Panel route: "/nodered", "/esphome", "/d5369777_music_assistant"
 * - Panel route with subpath: "/nodered/ui", "/esphome/devices"
 * - Full Home Assistant origin URL: "http://homeassistant:8123/5c53de3b_esphome"
 */
function extractAddonSlug(
  target: string,
  panels?: Record<string, HassPanelInfo>,
): {addonSlug: string; subpath: string} | null {
  const localTarget = stripOrigin(target);

  if (/^https?:\/\//i.test(localTarget) || localTarget.startsWith("//")) {
    return null;
  }

  if (localTarget.startsWith("/api/hassio_ingress/")) return null;

  const normalized = localTarget.replace(/^\/+/, "");
  const [rawFirstPart, ...rest] = normalized.split("/");
  if (!rawFirstPart) return null;

  const queryOrHashIndex = rawFirstPart.search(/[?#]/);
  const firstPart =
    queryOrHashIndex === -1
      ? rawFirstPart
      : rawFirstPart.slice(0, queryOrHashIndex);
  if (!firstPart) return null;

  const firstSuffix =
    queryOrHashIndex === -1 ? "" : rawFirstPart.slice(queryOrHashIndex);
  const restPath = rest.length > 0 ? `/${rest.join("/")}` : "";
  const subpath = `${firstSuffix}${restPath}`;
  const panelAddon = findPanelAddon(firstPart, panels);
  if (panelAddon) return {addonSlug: panelAddon, subpath};

  if (/^[a-zA-Z0-9]+_[a-zA-Z0-9_-]+$/.test(firstPart)) {
    return {addonSlug: firstPart, subpath};
  }

  return null;
}

export {
  cleanTarget,
  extractAddonSlug,
  findPanelAddon,
  getPanelSlug,
  isMixedContentUrl,
  isSafeFrameUrl,
  isTemplate,
  parseAspectRatio,
  resolveIngressPath,
  safeCssValue,
  stripOrigin,
};
export type {HassPanelInfo};
