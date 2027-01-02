type HassPanelInfo = {
  component_name?: string
  config?: {addon?: string; url?: string; [key: string]: unknown}
  icon?: string | null
  title?: string | null
  url_path?: string
  [key: string]: unknown
}

function isTemplate(value: unknown): boolean {
  if (typeof value !== 'string') return false
  return value.includes('{{') || value.includes('{%')
}

function cleanTarget(value: unknown): string {
  if (typeof value !== 'string') return ''
  return value.trim()
}

function parseAspectRatio(value?: string | null): string | null {
  const trimmed = (value || '').trim(),
    ratioMatch = /^(\d+(?:\.\d+)?)\s*[:/]\s*(\d+(?:\.\d+)?)$/.exec(trimmed)
  if (!trimmed) return null

  if (ratioMatch) {
    const width = Number.parseFloat(ratioMatch[1]),
      height = Number.parseFloat(ratioMatch[2])
    if (width > 0 && height > 0) {
      const pct = (height / width) * 100
      return `${pct.toFixed(2).replace(/\.?0+$/, '')}%`
    }
  }

  return trimmed
}

const FRAME_URL_BASE = 'http://localhost/'

/**
 * Reports whether a URL may be loaded in the card's iframe. Only http and
 * https URLs, including relative paths, are allowed, so schemes such as
 * `javascript:` and `data:` cannot run in the Home Assistant origin.
 */
function isSafeFrameUrl(value: string): boolean {
  try {
    const base =
        typeof location === 'undefined' ? FRAME_URL_BASE : location.href,
      {protocol} = new URL(value, base)
    return protocol === 'http:' || protocol === 'https:'
  } catch {
    return false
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
        typeof location === 'undefined' ? FRAME_URL_BASE : location.href,
      ),
      {hash, host, pathname, search} = new URL(value, page)
    if (host !== page.host || !pathname.startsWith('/api/hassio_ingress/')) {
      return null
    }
    return `${pathname}${search}${hash}`
  } catch {
    return null
  }
}

/**
 * Reports whether loading the URL inside the current page would be blocked as
 * mixed content (an http URL inside an https page).
 */
function isMixedContentUrl(
  value: string,
  pageHref: string | undefined = typeof location === 'undefined'
    ? undefined
    : location.href,
): boolean {
  if (!pageHref) return false
  try {
    const page = new URL(pageHref)
    if (page.protocol !== 'https:') return false
    return new URL(value, page).protocol === 'http:'
  } catch {
    return false
  }
}

/**
 * Returns the value when it is safe to place inside a CSS declaration, or the
 * fallback when it contains characters that could end the declaration, the
 * rule, or the surrounding style element.
 */
function safeCssValue(value: string, fallback: string): string {
  return /^[^;{}<>"'\\]*$/.test(value) ? value : fallback
}

/**
 * Reduces a URL on the current host to its path. A path that starts with `//`
 * stays absolute, because on its own it would name another host.
 */
function stripOrigin(target: string): string {
  if (typeof location === 'undefined' || !/^https?:\/\//i.test(target)) {
    return target
  }
  try {
    const {hash, host, pathname, search} = new URL(target)
    if (host === location.host && !pathname.startsWith('//')) {
      return `${pathname}${search}${hash}`
    }
  } catch {
    // Ignore URL parse error
  }
  return target
}

/** Reports whether loading the path of an https URL would downgrade it. */
function isHttpsOnHttpPage(target: string): boolean {
  return (
    typeof location !== 'undefined' &&
    location.protocol === 'http:' &&
    /^https:\/\//i.test(target)
  )
}

/**
 * Reports whether a URL stays under a base path once the browser has resolved
 * `..` segments, in any of their spellings.
 */
function isWithinPath(value: string, basePath: string): boolean {
  try {
    const page =
        typeof location === 'undefined' ? FRAME_URL_BASE : location.href,
      base = new URL(`${basePath.replace(/\/+$/, '')}/`, page),
      url = new URL(value, page)
    return url.origin === base.origin && url.pathname.startsWith(base.pathname)
  } catch {
    return false
  }
}

function getPanelSlug(
  panel: HassPanelInfo | undefined,
  fallback: string,
): string | null {
  if (!panel) return null
  const addon = panel.config?.addon
  if (typeof addon === 'string' && addon.length > 0) return addon
  if (panel.component_name === 'hassio') return panel.url_path ?? fallback
  return null
}

function findPanelAddon(
  firstPart: string,
  panels?: Record<string, HassPanelInfo>,
): string | null {
  if (!panels) return null

  const directSlug = getPanelSlug(panels[firstPart], firstPart),
    query = firstPart.toLowerCase()
  if (directSlug) return directSlug

  for (const [key, panel] of Object.entries(panels)) {
    const keyMatch = key.toLowerCase() === query,
      urlMatch = panel?.url_path?.toLowerCase() === query,
      titleMatch = panel?.title?.toLowerCase() === query

    if (keyMatch || urlMatch || titleMatch) {
      const slug = getPanelSlug(panel, key)
      if (slug) return slug
    }
  }

  return null
}

/**
 * Splits a local target into its first path segment and everything after it,
 * including a query string or fragment that directly follows the segment.
 */
function splitTarget(localTarget: string): {
  firstPart: string
  subpath: string
} {
  const [rawFirstPart, ...rest] = localTarget.replace(/^\/+/, '').split('/'),
    queryOrHashIndex = rawFirstPart.search(/[?#]/),
    firstPart =
      queryOrHashIndex === -1
        ? rawFirstPart
        : rawFirstPart.slice(0, queryOrHashIndex),
    firstSuffix =
      queryOrHashIndex === -1 ? '' : rawFirstPart.slice(queryOrHashIndex),
    restPath = rest.length > 0 ? `/${rest.join('/')}` : ''
  return {firstPart, subpath: `${firstSuffix}${restPath}`}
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
  const localTarget = stripOrigin(target),
    {firstPart, subpath} = splitTarget(localTarget),
    panelAddon = findPanelAddon(firstPart, panels)

  if (
    !firstPart ||
    /^https?:\/\//i.test(localTarget) ||
    localTarget.startsWith('//') ||
    localTarget.startsWith('/api/hassio_ingress/')
  ) {
    return null
  }

  if (panelAddon) return {addonSlug: panelAddon, subpath}

  if (/^[a-zA-Z0-9]+_[a-zA-Z0-9_-]+$/.test(firstPart)) {
    return {addonSlug: firstPart, subpath}
  }

  return null
}

export {
  cleanTarget,
  extractAddonSlug,
  findPanelAddon,
  getPanelSlug,
  isHttpsOnHttpPage,
  isMixedContentUrl,
  isSafeFrameUrl,
  isTemplate,
  isWithinPath,
  parseAspectRatio,
  resolveIngressPath,
  safeCssValue,
  stripOrigin,
}
export type {HassPanelInfo}
