import {
  type HassPanelInfo,
  cleanTarget,
  extractAddonSlug,
  isHttpsOnHttpPage,
  isMixedContentUrl,
  isSafeFrameUrl,
  isTemplate,
  isWithinPath,
  parseAspectRatio,
  resolveIngressPath,
  safeCssValue,
  stripOrigin,
} from '#src/urlResolver.ts'

type GridOptions = {
  columns?: number | 'full' | 'auto'
  rows?: number | 'auto'
  min_columns?: number
  min_rows?: number
  max_columns?: number
  max_rows?: number
  grid_columns?: number | 'full' | 'auto'
  grid_rows?: number | 'auto'
  grid_min_columns?: number
  grid_min_rows?: number
  grid_max_columns?: number
  grid_max_rows?: number
}

type IngressCardConfig = {
  type: string
  url?: string
  title?: string
  addon?: string
  panel?: string
  height?: string
  aspect_ratio?: string
  allow?: string
  sandbox?: string
  hide_background?: boolean
  allow_open_top_navigation?: boolean
  disable_sandbox?: boolean
  grid_options?: GridOptions
  layout_options?: GridOptions
}

type LovelaceGridOptions = {
  columns: number | 'full' | 'auto'
  rows: number | 'auto'
  min_columns: number
  min_rows: number
}

type AddonInfo = {
  ingress_url?: string
  ingress_entry?: string
  version?: string
  state?: string
  slug?: string
  name?: string
  [key: string]: unknown
}

type HomeAssistant = {
  panels?: Record<string, HassPanelInfo>
  user?: {id?: string}
  connection: {
    subscribeMessage: <T>(
      callback: (result: T) => void,
      params: Record<string, unknown>,
    ) => Promise<() => void>
    addEventListener?: (eventType: 'ready', callback: () => void) => void
    removeEventListener?: (eventType: 'ready', callback: () => void) => void
  }
  callWS: <T>(params: {
    type: string
    endpoint?: string
    method?: string
    slug?: string
    session?: string
    [key: string]: unknown
  }) => Promise<T>
}

const KEEP_ALIVE_INTERVAL_MS = 60 * 1000,
  DEFAULT_ALLOW = 'fullscreen; autoplay; clipboard-write; microphone; camera',
  DEFAULT_SANDBOX =
    'allow-forms allow-modals allow-popups allow-pointer-lock allow-same-origin allow-scripts allow-downloads',
  activeIngressCards = new Set<DynamicIngressCard>(),
  connectionKeys = new WeakMap<object, symbol>(),
  SESSION_STORAGE_KEY = 'ingress_session',
  BaseElement =
    typeof HTMLElement !== 'undefined'
      ? HTMLElement
      : (class {} as unknown as typeof HTMLElement)
let sharedKeepAliveInterval: ReturnType<typeof setInterval> | null = null,
  sharedKeepAliveInFlight = false,
  loggedOut = false

function getConnectionKey(connection: object): symbol {
  const key = connectionKeys.get(connection) ?? Symbol('ha-connection')
  connectionKeys.set(connection, key)
  return key
}

async function runSharedKeepAlive(): Promise<void> {
  if (sharedKeepAliveInFlight) return

  // Prefer one card with an add-on slug per auth context so a single heartbeat
  // covers all mounted cards sharing that session cookie.
  const targets = new Map<
    string | symbol,
    {card: DynamicIngressCard; connectionKey: symbol | null}
  >()
  for (const card of activeIngressCards) {
    const context = card.getKeepAliveContext(),
      existing = context && targets.get(context.key)
    if (!context) continue
    if (!existing || (!existing.card.hasAddonSlug() && card.hasAddonSlug())) {
      targets.set(context.key, {card, connectionKey: context.connectionKey})
    }
  }
  if (targets.size === 0) return

  sharedKeepAliveInFlight = true
  try {
    await Promise.all(
      [...targets.entries()].map(async ([key, entry]) => {
        const replaced = await entry.card.keepAliveTick()
        if (!replaced) return
        for (const peer of activeIngressCards) {
          const peerContext = peer.getKeepAliveContext()
          if (
            peerContext &&
            peerContext.key === key &&
            peerContext.connectionKey === entry.connectionKey
          ) {
            peer.reloadIframe()
          }
        }
      }),
    )
  } catch {
    // Individual card refreshes handle their own errors
  } finally {
    sharedKeepAliveInFlight = false
  }
}

function registerActiveIngressCard(card: DynamicIngressCard): void {
  activeIngressCards.add(card)
  if (!sharedKeepAliveInterval) {
    sharedKeepAliveInterval = setInterval(() => {
      void runSharedKeepAlive()
    }, KEEP_ALIVE_INTERVAL_MS)
  }
}

function unregisterActiveIngressCard(card: DynamicIngressCard): void {
  activeIngressCards.delete(card)
  if (activeIngressCards.size === 0 && sharedKeepAliveInterval) {
    clearInterval(sharedKeepAliveInterval)
    sharedKeepAliveInterval = null
  }
}

function resolveSandboxAttribute(config?: IngressCardConfig): string | null {
  if (config?.disable_sandbox) return null
  if (config?.sandbox !== undefined) return config.sandbox
  if (config?.allow_open_top_navigation) {
    return `allow-top-navigation-by-user-activation ${DEFAULT_SANDBOX}`
  }
  return DEFAULT_SANDBOX
}

function joinIngressUrl(ingressUrl: string, subpath: string): string {
  const baseIngress = ingressUrl.replace(/\/+$/, '')
  if (!subpath) return `${baseIngress}/`
  if (subpath.startsWith('?') || subpath.startsWith('#')) {
    return `${baseIngress}/${subpath}`
  }
  return `${baseIngress}${subpath}`
}

function formatError(err: unknown): string {
  if (err instanceof Error) return err.message
  if (
    typeof err === 'object' &&
    err !== null &&
    'message' in err &&
    typeof (err as {message: unknown}).message === 'string'
  ) {
    return (err as {message: string}).message
  }
  return String(err)
}

function isUnknownCommandError(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    (err as {code: unknown}).code === 'unknown_command'
  )
}

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

function writeCookie(cookieStr: string): void {
  if (typeof document === 'undefined') return
  const desc = Object.getOwnPropertyDescriptor(Document.prototype, 'cookie')
  if (desc?.set) {
    desc.set.call(document, cookieStr)
  } else {
    Reflect.set(document, 'cookie', cookieStr)
  }
}

function setIngressCookie(session: string): void {
  const isHttps =
    typeof location !== 'undefined' && location.protocol === 'https:'
  writeCookie(
    `ingress_session=${session};path=/api/hassio_ingress/;SameSite=Strict${
      isHttps ? ';Secure' : ''
    }`,
  )
}

function clearIngressCookie(): void {
  const isHttps =
    typeof location !== 'undefined' && location.protocol === 'https:'
  writeCookie(
    `ingress_session=;path=/api/hassio_ingress/;Max-Age=0;SameSite=Strict${
      isHttps ? ';Secure' : ''
    }`,
  )
}

function getStoredSession(ownerId: string | null): string | null {
  if (!ownerId) return null
  try {
    if (typeof sessionStorage === 'undefined') return null
    const raw = sessionStorage.getItem(SESSION_STORAGE_KEY),
      parsed: unknown = JSON.parse(raw ?? 'null')
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      'session' in parsed &&
      'userId' in parsed &&
      typeof (parsed as {session: unknown}).session === 'string' &&
      (parsed as {session: string}).session.length > 0 &&
      (parsed as {userId: unknown}).userId === ownerId
    ) {
      return (parsed as {session: string}).session
    }
    // The cookie is shared by every tab and outlives them, so one that this tab
    // cannot attribute to the user may belong to somebody else
    clearIngressCookie()
    sessionStorage.removeItem(SESSION_STORAGE_KEY)
    return null
  } catch {
    return null
  }
}

function storeSession(session: string, ownerId: string | null): void {
  try {
    if (typeof sessionStorage === 'undefined') return
    if (!ownerId) {
      sessionStorage.removeItem(SESSION_STORAGE_KEY)
      return
    }
    sessionStorage.setItem(
      SESSION_STORAGE_KEY,
      JSON.stringify({session, userId: ownerId}),
    )
  } catch {
    // Ignore storage errors in restricted contexts
  }
}

function clearIngressSession(): void {
  clearIngressCookie()
  try {
    if (typeof sessionStorage === 'undefined') return
    sessionStorage.removeItem(SESSION_STORAGE_KEY)
  } catch {
    // Ignore storage errors in restricted contexts
  }
}

/**
 * Drops the Ingress session on logout, and stops pending and later requests from
 * writing it back before the page reloads. The listener outlives the cards,
 * because logout happens on the profile page.
 */
function watchLogout(target: Pick<EventTarget, 'addEventListener'>): void {
  loggedOut = false
  target.addEventListener('hass-logout', () => {
    loggedOut = true
    clearIngressSession()
  })
}

function numberOr<T>(value: unknown, fallback: T): number | T {
  return typeof value === 'number' ? value : fallback
}

function resolveGridOptions(config?: IngressCardConfig): {
  grid_columns?: number
  grid_rows: number | 'auto'
  grid_min_columns: number
  grid_min_rows: number
} {
  const isAspect = Boolean(config?.aspect_ratio),
    defaultRows = isAspect ? 'auto' : 8,
    opts = config?.grid_options || config?.layout_options,
    rawCols = opts?.grid_columns ?? opts?.columns,
    rawRows = opts?.grid_rows ?? opts?.rows,
    rawMinCols = opts?.grid_min_columns ?? opts?.min_columns,
    rawMinRows = opts?.grid_min_rows ?? opts?.min_rows
  if (!opts) {
    return {grid_min_columns: 1, grid_min_rows: 2, grid_rows: defaultRows}
  }

  return {
    grid_columns: numberOr(rawCols, undefined),
    grid_min_columns: numberOr(rawMinCols, 1),
    grid_min_rows: numberOr(rawMinRows, 2),
    grid_rows: rawRows === undefined ? defaultRows : rawRows,
  }
}

function resolveLovelaceGridOptions(
  config?: IngressCardConfig,
): LovelaceGridOptions {
  const layout = resolveGridOptions(config)
  return {
    columns: layout.grid_columns ?? 'full',
    min_columns: layout.grid_min_columns,
    min_rows: layout.grid_min_rows,
    rows: layout.grid_rows,
  }
}

async function getAddonInfo(
  slug: string,
  hass: HomeAssistant,
): Promise<AddonInfo | null> {
  try {
    return await hass.callWS<AddonInfo>({slug, type: 'supervisor/ingress/info'})
  } catch (err: unknown) {
    if (!isUnknownCommandError(err)) throw err
  }

  // Backwards-compatible fallback for Home Assistant versions before 2026.12
  try {
    return await hass.callWS<AddonInfo>({
      endpoint: `/addons/${slug}/info`,
      method: 'get',
      type: 'supervisor/api',
    })
  } catch {
    const list = await hass.callWS<{addons?: AddonInfo[]}>({
        endpoint: '/addons',
        method: 'get',
        type: 'supervisor/api',
      }),
      found = list?.addons?.find(
        (a) =>
          (typeof a.slug === 'string' &&
            a.slug.toLowerCase() === slug.toLowerCase()) ||
          (typeof a.name === 'string' &&
            a.name.toLowerCase() === slug.toLowerCase()),
      )
    if (!found?.slug) return null
    return hass.callWS<AddonInfo>({
      endpoint: `/addons/${found.slug}/info`,
      method: 'get',
      type: 'supervisor/api',
    })
  }
}

class DynamicIngressCard extends BaseElement {
  public static getConfigElement(): HTMLElement {
    return document.createElement('ingress-card-editor')
  }

  public static getStubConfig(): IngressCardConfig {
    return {aspect_ratio: '56.25%', type: 'custom:ingress-card', url: ''}
  }

  private _config?: IngressCardConfig
  private _hass?: HomeAssistant
  private _userId: string | null = null
  private _removed = false
  private _layout?: string
  private _initialized = false
  private _currentSrc: string | null = null
  private _addonSlug: string | null = null
  private _ingressSession: string | null = null
  private _ingressSessionUserId: string | null = null
  private _isIngressTarget = false
  private _initGen = 0
  private _resolveSeq = 0
  private _unsubTemplate: (() => void) | null = null
  private _watchedConnection: HomeAssistant['connection'] | null = null
  private readonly _keepAliveFallbackKey = Symbol('ingress-card')
  private readonly _onConnectionReady = (): void => {
    void this._handleReconnect()
  }

  public constructor() {
    super()
    if (typeof this.attachShadow === 'function') {
      this.attachShadow({mode: 'open'})
    }
  }

  public get layout(): string | undefined {
    return this._layout
  }

  public set layout(value: string | undefined) {
    if (this._layout === value) return
    this._layout = value
    if (this._currentSrc) this._renderIframe(this._currentSrc)
  }

  public setConfig(config: IngressCardConfig): void {
    if (!config) throw new Error('Invalid configuration for ingress-card')
    const prev = this._config,
      rawTarget = cleanTarget(config.url ?? config.addon ?? config.panel ?? '')
    this._config = {...config}
    if (
      prev &&
      (prev.allow !== config.allow ||
        prev.sandbox !== config.sandbox ||
        prev.disable_sandbox !== config.disable_sandbox ||
        prev.allow_open_top_navigation !== config.allow_open_top_navigation ||
        prev.hide_background !== config.hide_background ||
        prev.height !== config.height ||
        prev.aspect_ratio !== config.aspect_ratio)
    ) {
      // Remove the iframe now, so revoked permissions end even if the URL
      // cannot be resolved again, and rebuild it with the new settings
      this._currentSrc = null
      if (this.shadowRoot) this.shadowRoot.innerHTML = ''
    }
    if (!rawTarget) {
      this._cancelPendingLoad()
      this._isIngressTarget = false
      this._stopKeepAlive()
      this._renderPlaceholder()
    } else if (this._initialized && this._hass) {
      this._init(this._hass)
    }
  }

  public set hass(hass: HomeAssistant) {
    // The previous ID is stored rather than read from the previous object,
    // which may be the same object as the new one.
    const prevHass = this._hass,
      nextUserId = hass?.user?.id ?? null,
      userChanged = this._userId !== nextUserId
    this._hass = hass
    this._userId = nextUserId
    this._watchConnection()
    if (userChanged) {
      this._ingressSession = null
      this._ingressSessionUserId = null
      if (prevHass) {
        clearIngressCookie()
        this._currentSrc = null
        if (this.shadowRoot) this.shadowRoot.innerHTML = ''
      }
      if (this._initialized && hass && this._config) {
        this._init(hass)
        return
      }
    }
    if (!this._initialized && hass && this._config) {
      this._initialized = true
      this._init(hass)
    }
  }

  public connectedCallback(): void {
    this._removed = false
    if (!this.shadowRoot && typeof this.attachShadow === 'function') {
      this.attachShadow({mode: 'open'})
    }
    this._watchConnection()
    if (this._isIngressTarget) this._startKeepAlive()
    const rawTarget = cleanTarget(
      this._config?.url ?? this._config?.addon ?? this._config?.panel ?? '',
    )
    if (!rawTarget) this._renderPlaceholder()
  }

  public disconnectedCallback(): void {
    this._removed = true
    this._unwatchConnection()
    if (this._unsubTemplate) {
      this._unsubTemplate()
      this._unsubTemplate = null
    }
    this._stopKeepAlive()
    this._initialized = false
  }

  /**
   * Returns a key grouping cards that share the same user and connection.
   * Cards without an authenticated user id are kept isolated.
   */
  public getKeepAliveContext(): {
    key: string | symbol
    connectionKey: symbol
  } | null {
    if (!this._isIngressTarget || !this._hass) return null
    const ownerId = this._hass.user?.id ?? null,
      connectionKey = getConnectionKey(this._hass.connection)
    return {
      connectionKey,
      key: ownerId ? `user:${ownerId}` : this._keepAliveFallbackKey,
    }
  }

  public hasAddonSlug(): boolean {
    return this._addonSlug !== null
  }

  public async keepAliveTick(): Promise<boolean> {
    const previousSession = this._hass
        ? this._getCachedSession(this._hass)
        : null,
      nextSession = await this._refreshIngressSession()
    return Boolean(
      previousSession && nextSession && nextSession !== previousSession,
    )
  }

  public reloadIframe(): void {
    if (!this._currentSrc || !this.shadowRoot) return
    if (typeof this.shadowRoot.querySelector !== 'function') return
    const iframe = this.shadowRoot.querySelector('iframe')
    if (iframe && 'src' in iframe) {
      ;(iframe as {src: string}).src = this._currentSrc
    }
  }

  private _watchConnection(): void {
    const connection = this._hass?.connection ?? null
    if (connection === this._watchedConnection) return
    this._unwatchConnection()
    if (connection && typeof connection.addEventListener === 'function') {
      connection.addEventListener('ready', this._onConnectionReady)
      this._watchedConnection = connection
    }
  }

  private _unwatchConnection(): void {
    if (
      this._watchedConnection &&
      typeof this._watchedConnection.removeEventListener === 'function'
    ) {
      this._watchedConnection.removeEventListener(
        'ready',
        this._onConnectionReady,
      )
    }
    this._watchedConnection = null
  }

  private async _handleReconnect(): Promise<void> {
    if (!this._isIngressTarget || !this._hass || !this._currentSrc) return
    const hassRef = this._hass,
      ownerId = hassRef.user?.id ?? null,
      session = await this._refreshIngressSession()
    if (
      !session ||
      !this._isIngressTarget ||
      !this._isSameAuthContext(hassRef, ownerId)
    ) {
      return
    }
    this.reloadIframe()
  }

  private _startKeepAlive(): void {
    registerActiveIngressCard(this)
  }

  private _stopKeepAlive(): void {
    unregisterActiveIngressCard(this)
  }

  /** Discards template updates and URL resolutions that are still pending. */
  private _cancelPendingLoad(): void {
    this._initGen += 1
    this._resolveSeq += 1
    if (this._unsubTemplate) {
      this._unsubTemplate()
      this._unsubTemplate = null
    }
  }

  private _init(hass: HomeAssistant): void {
    this._initGen += 1
    const gen = this._initGen,
      rawTarget = cleanTarget(
        this._config?.url ?? this._config?.addon ?? this._config?.panel ?? '',
      )
    if (this._unsubTemplate) {
      this._unsubTemplate()
      this._unsubTemplate = null
    }

    if (!rawTarget) {
      this._isIngressTarget = false
      this._stopKeepAlive()
      this._renderPlaceholder()
      return
    }

    if (isTemplate(rawTarget)) {
      hass.connection
        .subscribeMessage<string>(
          (msg) => {
            if (gen !== this._initGen) return
            void this._resolveAndLoad(msg, hass)
          },
          {template: rawTarget, type: 'render_template'},
        )
        .then((unsub) => {
          if (gen !== this._initGen) {
            unsub()
            return
          }
          this._unsubTemplate = unsub
        })
        .catch((err: unknown) => {
          if (gen !== this._initGen) return
          this._showError(`Template render error: ${formatError(err)}`)
        })
    } else {
      void this._resolveAndLoad(rawTarget, hass)
    }
  }

  private async _createIngressSession(
    slug: string,
    hass: HomeAssistant,
  ): Promise<string | null> {
    const ownerId = hass.user?.id ?? null
    let resp: {session?: string} | null = null
    try {
      resp = await hass.callWS<{session?: string}>({
        slug,
        type: 'supervisor/ingress/session',
      })
    } catch (err: unknown) {
      if (!isUnknownCommandError(err)) throw err
      resp = await hass.callWS<{session?: string}>({
        endpoint: '/ingress/session',
        method: 'post',
        type: 'supervisor/api',
      })
    }

    if (resp?.session) {
      if (!this._saveSession(resp.session, hass, ownerId)) return null
      return resp.session
    }
    return null
  }

  private _getCachedSession(hass: HomeAssistant): string | null {
    const ownerId = hass.user?.id ?? null
    if (!ownerId) {
      this._ingressSession = null
      this._ingressSessionUserId = null
      return null
    }
    if (this._ingressSession && this._ingressSessionUserId === ownerId) {
      return this._ingressSession
    }
    this._ingressSession = null
    this._ingressSessionUserId = null
    return getStoredSession(ownerId)
  }

  private _isSameAuthContext(
    hassRef: HomeAssistant,
    expectedOwnerId: string | null,
  ): boolean {
    // A removed card may hold the `hass` object of a user who has since logged
    // out, so its pending requests must not write the shared cookie. A card
    // that is only moved is attached again before any response arrives.
    if (this._removed || loggedOut) return false
    if (!this._hass) return true
    const currentOwnerId = this._hass.user?.id ?? null
    return (
      this._hass.connection === hassRef.connection &&
      currentOwnerId === expectedOwnerId
    )
  }

  private _saveSession(
    session: string,
    hass: HomeAssistant,
    expectedOwnerId: string | null = hass.user?.id ?? null,
  ): boolean {
    if (!this._isSameAuthContext(hass, expectedOwnerId)) return false
    this._ingressSession = session
    this._ingressSessionUserId = expectedOwnerId
    storeSession(session, expectedOwnerId)
    setIngressCookie(session)
    return true
  }

  private async _ensureIngressSession(
    slug: string,
    hass: HomeAssistant,
  ): Promise<string | null> {
    const ownerId = hass.user?.id ?? null,
      existingSession = this._getCachedSession(hass)
    if (existingSession) {
      try {
        await hass.callWS({
          session: existingSession,
          type: 'supervisor/ingress/validate_session',
        })
        if (!this._saveSession(existingSession, hass, ownerId)) return null
        return existingSession
      } catch {
        this._ingressSession = null
        this._ingressSessionUserId = null
      }
    }
    return this._createIngressSession(slug, hass)
  }

  private _refreshIngressSession(): Promise<string | null> {
    if (!this._isIngressTarget || !this._hass) return Promise.resolve(null)
    return this._refreshSessionFor(this._hass)
  }

  private async _refreshSessionFor(
    hassRef: HomeAssistant,
  ): Promise<string | null> {
    const resolveSeqAtStart = this._resolveSeq,
      ownerId = hassRef.user?.id ?? null,
      isStaleContext = (): boolean =>
        !this._isSameAuthContext(hassRef, ownerId),
      existingSession = this._getCachedSession(hassRef)
    if (existingSession) {
      try {
        await hassRef.callWS({
          session: existingSession,
          type: 'supervisor/ingress/validate_session',
        })
        if (!this._saveSession(existingSession, hassRef, ownerId)) return null
        return existingSession
      } catch {
        this._ingressSession = null
        this._ingressSessionUserId = null
      }
    }

    if (isStaleContext()) return null

    if (this._addonSlug) {
      try {
        const session = await this._createIngressSession(
          this._addonSlug,
          hassRef,
        )
        if (session) return session
      } catch {
        // Fall through to clear stale cookie only if context and resolution are unchanged
      }
      if (!isStaleContext() && resolveSeqAtStart === this._resolveSeq) {
        clearIngressCookie()
      }
      return null
    }

    try {
      const resp = await hassRef.callWS<{session?: string}>({
        endpoint: '/ingress/session',
        method: 'post',
        type: 'supervisor/api',
      })
      if (isStaleContext()) return null
      if (resp?.session) {
        if (!this._saveSession(resp.session, hassRef, ownerId)) return null
        return resp.session
      }
    } catch {
      // Non-fatal background refresh for direct ingress URLs; do not evict shared cookies
    }
    return null
  }

  private async _resolveAndLoad(
    target: string,
    hass: HomeAssistant,
  ): Promise<void> {
    this._resolveSeq += 1
    const seq = this._resolveSeq,
      localTarget = stripOrigin(cleanTarget(target)),
      // Direct Ingress URL (/api/hassio_ingress/...)
      ingressPath = resolveIngressPath(localTarget),
      addonMatch = extractAddonSlug(localTarget, hass.panels)

    if (!target) {
      this._addonSlug = null
      this._isIngressTarget = false
      this._stopKeepAlive()
      this._renderPlaceholder()
      return
    }

    if (ingressPath) {
      this._addonSlug = null
      this._isIngressTarget = true
      this._startKeepAlive()
      const resolvedUrl = `${ingressPath.replace(/\/+$/, '')}/`,
        session = await this._refreshIngressSession()
      if (seq !== this._resolveSeq) return
      if (!session) {
        // Without a session for this user, the iframe would reuse whatever
        // ingress cookie the browser already holds, possibly another user's
        this._showError(
          'Could not create an Ingress session for this user. Use the add-on slug or panel instead of a direct Ingress URL.',
        )
        return
      }
      if (this._currentSrc !== resolvedUrl) {
        this._currentSrc = resolvedUrl
        this._renderIframe(resolvedUrl)
      }
      return
    }

    // An Ingress add-on is always loaded from the page's own origin, which
    // holds its cookie. Any other https URL keeps its scheme.
    let resolvedUrl = isHttpsOnHttpPage(cleanTarget(target))
        ? cleanTarget(target)
        : localTarget,
      resolvedSlug: string | null = null

    if (addonMatch) {
      this._isIngressTarget = true
      this._startKeepAlive()
      // Drops another user's cookie even if the lookup below is denied
      this._getCachedSession(hass)
      try {
        const info = await getAddonInfo(addonMatch.addonSlug, hass)
        if (seq !== this._resolveSeq) return

        if (!info?.ingress_url) {
          this._showError(
            `No Ingress endpoint available for addon '${addonMatch.addonSlug}'. Ensure the addon is installed and started.`,
          )
          return
        }

        resolvedUrl = joinIngressUrl(info.ingress_url, addonMatch.subpath)
        if (!isWithinPath(resolvedUrl, info.ingress_url)) {
          this._showError(
            `The path after addon '${addonMatch.addonSlug}' leads outside the addon.`,
          )
          return
        }

        resolvedSlug = info.slug ?? addonMatch.addonSlug
        if (!(await this._ensureIngressSession(resolvedSlug, hass))) return
        if (seq !== this._resolveSeq) return
      } catch (err: unknown) {
        if (seq !== this._resolveSeq) return
        this._showError(
          `Failed to establish Ingress session: ${formatError(err)}`,
        )
        return
      }
    } else {
      this._isIngressTarget = false
      this._stopKeepAlive()
    }

    if (!isSafeFrameUrl(resolvedUrl)) {
      this._addonSlug = null
      this._isIngressTarget = false
      this._stopKeepAlive()
      this._showError('Only http and https URLs can be embedded.')
      return
    }

    if (isMixedContentUrl(resolvedUrl)) {
      this._addonSlug = null
      this._isIngressTarget = false
      this._stopKeepAlive()
      this._showError(
        'Cannot embed an insecure http:// URL inside an https:// Home Assistant page.',
      )
      return
    }

    this._addonSlug = resolvedSlug
    if (this._currentSrc !== resolvedUrl) {
      this._currentSrc = resolvedUrl
      this._renderIframe(resolvedUrl)
    }
  }

  private _renderPlaceholder(): void {
    if (!this.shadowRoot) return
    this._currentSrc = null

    const title = escapeHtml(this._config?.title || 'Ingress Card'),
      aspectRatio = parseAspectRatio(this._config?.aspect_ratio),
      height = aspectRatio
        ? 'auto'
        : safeCssValue(this._config?.height ?? '240px', '240px')

    this.shadowRoot.innerHTML = `
      <style>
        :host {
          display: block;
          width: 100%;
          box-sizing: border-box;
        }
        ha-card {
          display: flex;
          flex-direction: column;
          align-items: center;
          justify-content: center;
          padding: 24px 16px 20px;
          min-height: ${height};
          box-sizing: border-box;
          background: var(--ha-card-background, var(--card-background-color, #1c1c1e));
          border-radius: var(--ha-card-border-radius, 12px);
          border: var(--ha-card-border-width, 1px) solid var(--ha-card-border-color, var(--divider-color, rgba(255, 255, 255, 0.12)));
          color: var(--primary-text-color, #ffffff);
          font-family: var(--paper-font-body1_-_font-family, inherit);
          text-align: center;
          position: relative;
          overflow: hidden;
        }
        .window-header {
          position: absolute;
          top: 0;
          left: 0;
          right: 0;
          height: 28px;
          background: rgba(127, 127, 127, 0.08);
          border-bottom: 1px solid var(--divider-color, rgba(255, 255, 255, 0.08));
          display: flex;
          align-items: center;
          padding: 0 12px;
          gap: 6px;
        }
        .dot {
          width: 7px;
          height: 7px;
          border-radius: 50%;
          opacity: 0.7;
        }
        .dot.red { background: #ff5f56; }
        .dot.yellow { background: #ffbd2e; }
        .dot.green { background: #27c93f; }
        .window-title {
          font-size: 11px;
          color: var(--secondary-text-color, #9e9e9e);
          margin-left: 6px;
          font-weight: 500;
          letter-spacing: 0.3px;
        }
        .icon-container {
          width: 44px;
          height: 44px;
          border-radius: 12px;
          background: var(--primary-color, #03a9f4);
          color: var(--text-primary-color, #ffffff);
          display: flex;
          align-items: center;
          justify-content: center;
          margin-top: 14px;
          margin-bottom: 10px;
        }
        .icon-container svg {
          width: 24px;
          height: 24px;
          fill: currentColor;
        }
        .title {
          font-size: 15px;
          font-weight: 600;
          color: var(--primary-text-color, #ffffff);
          margin: 0 0 4px 0;
        }
        .subtitle {
          font-size: 11px;
          color: var(--secondary-text-color, #9e9e9e);
          max-width: 260px;
          line-height: 1.4;
          margin: 0 0 12px 0;
        }
        .chips {
          display: flex;
          flex-wrap: wrap;
          gap: 5px;
          justify-content: center;
          max-width: 300px;
        }
        .chip {
          background: rgba(127, 127, 127, 0.12);
          border: 1px solid var(--divider-color, rgba(255, 255, 255, 0.1));
          border-radius: 10px;
          padding: 2px 7px;
          font-size: 10px;
          font-weight: 500;
          color: var(--secondary-text-color, #b0b0b0);
        }
      </style>
      <ha-card>
        <div class="window-header">
          <span class="dot red"></span>
          <span class="dot yellow"></span>
          <span class="dot green"></span>
          <span class="window-title">${title}</span>
        </div>
        <div class="icon-container">
          <svg viewBox="0 0 24 24">
            <path d="M19 3H5c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h14c1.1 0 2-.9 2-2V5c0-1.1-.9-2-2-2zm0 16H5V8h14v11zm0-13H5V5h14v1z"/>
          </svg>
        </div>
        <h2 class="title">${title}</h2>
        <p class="subtitle">Embed any Supervisor add-on or web application with Ingress session support.</p>
        <div class="chips">
          <span class="chip">ESPHome</span>
          <span class="chip">Node-RED</span>
          <span class="chip">Grafana</span>
          <span class="chip">Zigbee2MQTT</span>
        </div>
      </ha-card>
    `
  }

  private _renderIframe(src: string): void {
    if (!this.shadowRoot) return

    const title = this._config?.title,
      fillLayout = this._layout === 'panel' || this._layout === 'grid',
      defaultHeight = 'calc(100dvh - var(--header-height, 64px))',
      rawHeight = this._config?.height,
      height =
        fillLayout && !rawHeight
          ? '100%'
          : safeCssValue(rawHeight ?? defaultHeight, defaultHeight),
      rawAspect = this._config?.aspect_ratio,
      parsedAspect = parseAspectRatio(rawAspect),
      aspectRatio = parsedAspect ? safeCssValue(parsedAspect, '') : '',
      isAspect = Boolean(aspectRatio),
      paddingStyle = isAspect ? `padding-top: ${aspectRatio};` : '',
      allow = this._config?.allow ?? DEFAULT_ALLOW,
      sandbox = resolveSandboxAttribute(this._config),
      cardClass = this._config?.hide_background
        ? ' class="hide-background"'
        : '',
      iframeTitleAttr = title ? ` title="${escapeHtml(title)}"` : '',
      sandboxAttr = sandbox === null ? '' : ` sandbox="${escapeHtml(sandbox)}"`,
      headerHtml = title
        ? `<h1 class="card-header">${escapeHtml(title)}</h1>`
        : ''

    this.shadowRoot.innerHTML = `
      <style>
        :host {
          display: block;
          width: 100%;
          height: 100%;
          margin: 0;
          padding: 0;
        }
        ha-card {
          display: flex;
          flex-direction: column;
          overflow: hidden;
          height: 100%;
          width: 100%;
          box-sizing: border-box;
        }
        ha-card.hide-background {
          background: transparent;
          box-shadow: none;
          border: none;
        }
        .card-header {
          color: var(--ha-card-header-color, --primary-text-color);
          font-family: var(--ha-card-header-font-family, inherit);
          font-size: var(--ha-card-header-font-size, 24px);
          font-weight: normal;
          margin-block-start: 0;
          margin-block-end: 0;
          padding: 16px 16px 8px;
        }
        #root {
          position: relative;
          flex: ${isAspect ? 'none' : '1'};
          min-height: 0;
          width: 100%;
          height: ${isAspect ? '0' : height};
          ${paddingStyle}
        }
        iframe {
          position: absolute;
          top: 0;
          left: 0;
          width: 100%;
          height: 100%;
          border: none;
          display: block;
        }
      </style>
      <ha-card${cardClass}>
        ${headerHtml}
        <div id="root">
          <iframe
            src="${escapeHtml(src)}"${iframeTitleAttr}
            allow="${escapeHtml(allow)}"${sandboxAttr}
          ></iframe>
        </div>
      </ha-card>
    `
  }

  private _showError(message: string): void {
    this._currentSrc = null
    if (!this.shadowRoot) return
    this.shadowRoot.innerHTML = `
      <style>
        ha-card {
          padding: 16px;
          color: var(--error-color, #db4437);
          background-color: var(--card-background-color, #fff);
          border-radius: var(--ha-card-border-radius, 12px);
          border: 1px solid var(--error-color, #db4437);
          font-family: var(--primary-font-family, inherit);
          font-size: 14px;
          line-height: 1.5;
        }
      </style>
      <ha-card>
        <strong>Ingress Card Error:</strong> ${escapeHtml(message)}
      </ha-card>
    `
  }

  public getCardSize(): number {
    const rawAspect = this._config?.aspect_ratio,
      aspectRatio = parseAspectRatio(rawAspect),
      title = this._config?.title,
      height = this._config?.height
    if (aspectRatio) {
      const match = /^(\d+(?:\.\d+)?)%?$/.exec(aspectRatio.trim()),
        percent = match ? Number.parseFloat(match[1]) : 50
      return 1 + Math.ceil(percent / 15) + (title ? 1 : 0)
    }
    if (height) {
      const pxMatch = /^(\d+)px$/i.exec(height.trim())
      if (pxMatch) {
        return Math.max(1, Math.ceil(Number(pxMatch[1]) / 50)) + (title ? 1 : 0)
      }
      return 10 + (title ? 1 : 0)
    }
    return 4 + (title ? 1 : 0)
  }

  public getGridOptions(): LovelaceGridOptions {
    return resolveLovelaceGridOptions(this._config)
  }

  public getLayoutOptions(): {
    grid_columns?: number
    grid_rows: number | 'auto'
    grid_min_columns: number
    grid_min_rows: number
  } {
    return resolveGridOptions(this._config)
  }
}

export {
  DynamicIngressCard,
  clearIngressCookie,
  clearIngressSession,
  formatError,
  resolveGridOptions,
  resolveLovelaceGridOptions,
  resolveSandboxAttribute,
  setIngressCookie,
  watchLogout,
}
export type {
  AddonInfo,
  GridOptions,
  HomeAssistant,
  IngressCardConfig,
  LovelaceGridOptions,
}
