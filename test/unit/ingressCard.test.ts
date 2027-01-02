import assert from 'node:assert/strict'
import {type TestContext, beforeEach, describe, it} from 'node:test'
import {setTimeout as delay} from 'node:timers/promises'
import {
  DynamicIngressCard,
  type HomeAssistant,
  clearIngressCookie,
  formatError,
  setIngressCookie,
  watchLogout,
} from '#src/ingressCard.ts'

function createTestCard(): {
  card: DynamicIngressCard
  refreshSession: () => Promise<string | null>
  shadow: {innerHTML: string}
} {
  const card = new DynamicIngressCard(),
    refresh = Reflect.get(card, '_refreshIngressSession') as () => Promise<
      string | null
    >,
    shadow = {innerHTML: ''}
  Object.defineProperty(card, 'shadowRoot', {value: shadow, writable: true})
  return {card, refreshSession: () => refresh.call(card), shadow}
}

function createMockHass(
  handler: (params: {type: string; [key: string]: unknown}) => Promise<unknown>,
  userId: string | null = 'user-1',
): HomeAssistant {
  return {
    callWS: <T>(params: {type: string; [key: string]: unknown}): Promise<T> =>
      handler(params) as Promise<T>,
    connection: {
      subscribeMessage: (): Promise<() => void> =>
        Promise.resolve(() => {
          /* empty */
        }),
    },
    ...(userId ? {user: {id: userId}} : {}),
  }
}

void describe('DynamicIngressCard', () => {
  beforeEach(() => {
    sessionStorage.clear()
    // Forgets a logout from an earlier test
    watchLogout(new EventTarget())
  })

  void it('handles setIngressCookie safely in node environment', () => {
    assert.doesNotThrow(() => {
      setIngressCookie('test_session_token')
    })
  })

  void it('exports a valid Custom Element class', () => {
    assert.equal(typeof DynamicIngressCard, 'function')
    assert.equal(typeof DynamicIngressCard.prototype.setConfig, 'function')
    assert.equal(typeof DynamicIngressCard.prototype.getCardSize, 'function')
    assert.equal(
      typeof DynamicIngressCard.prototype.getLayoutOptions,
      'function',
    )
  })

  void it('calculates dynamic card size matching official HA iframe card', () => {
    const card = new DynamicIngressCard()
    card.setConfig({type: 'custom:ingress-card', url: '/esphome'})
    assert.equal(card.getCardSize(), 4)

    card.setConfig({
      aspect_ratio: '50%',
      type: 'custom:ingress-card',
      url: '/esphome',
    })
    // 1 + ceil(50/15) = 5
    assert.equal(card.getCardSize(), 5)

    card.setConfig({
      aspect_ratio: '16:9',
      title: 'My Addon',
      type: 'custom:ingress-card',
      url: '/esphome',
    })
    // 16:9 -> 56.25% -> 1 + ceil(56.25/15) + 1 = 6
    assert.equal(card.getCardSize(), 6)

    card.setConfig({
      height: '500px',
      type: 'custom:ingress-card',
      url: '/esphome',
    })
    // ceil(500 / 50) = 10
    assert.equal(card.getCardSize(), 10)
  })

  void it('returns layout options for Lovelace sections view', () => {
    const card = new DynamicIngressCard()
    card.setConfig({type: 'custom:ingress-card', url: '/esphome'})
    assert.deepEqual(card.getLayoutOptions(), {
      grid_min_columns: 1,
      grid_min_rows: 2,
      grid_rows: 8,
    })

    card.setConfig({
      aspect_ratio: '16:9',
      type: 'custom:ingress-card',
      url: '/esphome',
    })
    assert.deepEqual(card.getLayoutOptions(), {
      grid_min_columns: 1,
      grid_min_rows: 2,
      grid_rows: 'auto',
    })

    card.setConfig({
      grid_options: {columns: 3, rows: 5},
      type: 'custom:ingress-card',
      url: '/esphome',
    })
    assert.deepEqual(card.getLayoutOptions(), {
      grid_columns: 3,
      grid_min_columns: 1,
      grid_min_rows: 2,
      grid_rows: 5,
    })
  })

  void it('validates empty configuration', () => {
    const card = new DynamicIngressCard()
    assert.throws(() => {
      // @ts-expect-error test invalid input
      card.setConfig(null)
    }, /Invalid configuration/)
  })

  void it('formats Error instances and Home Assistant WS error objects', () => {
    assert.equal(formatError(new Error('boom')), 'boom')
    assert.equal(
      formatError({code: 'unauthorized', message: 'Unauthorized'}),
      'Unauthorized',
    )
    assert.equal(formatError('plain string'), 'plain string')
  })

  void it('uses dedicated supervisor/ingress commands without calling supervisor/api', async () => {
    const calls: Record<string, unknown>[] = [],
      {card, refreshSession, shadow} = createTestCard()

    card.setConfig({type: 'custom:ingress-card', url: '/5c53de3b_esphome'})
    card.hass = createMockHass((params) => {
      calls.push(params)
      if (params.type === 'supervisor/ingress/info') {
        return Promise.resolve({
          ingress_url: '/api/hassio_ingress/abc123/',
          slug: '5c53de3b_esphome',
        })
      }
      if (params.type === 'supervisor/ingress/session') {
        return Promise.resolve({session: 'tok-1'})
      }
      if (params.type === 'supervisor/ingress/validate_session') {
        return Promise.resolve(null)
      }
      return Promise.reject(new Error(`Unexpected WS call: ${params.type}`))
    })
    await delay(0)

    assert.deepEqual(calls, [
      {slug: '5c53de3b_esphome', type: 'supervisor/ingress/info'},
      {slug: '5c53de3b_esphome', type: 'supervisor/ingress/session'},
    ])
    assert.ok(shadow.innerHTML.includes('/api/hassio_ingress/abc123/'))

    await refreshSession()
    assert.deepEqual(calls[2], {
      session: 'tok-1',
      type: 'supervisor/ingress/validate_session',
    })
    card.disconnectedCallback()
  })

  void it('re-creates session when validate_session fails', async () => {
    let sessionCount = 0
    const calls: Record<string, unknown>[] = [],
      {card, refreshSession} = createTestCard()

    card.setConfig({type: 'custom:ingress-card', url: '/5c53de3b_esphome'})
    card.hass = createMockHass((params) => {
      calls.push(params)
      if (params.type === 'supervisor/ingress/info') {
        return Promise.resolve({
          ingress_url: '/api/hassio_ingress/abc123/',
          slug: '5c53de3b_esphome',
        })
      }
      if (params.type === 'supervisor/ingress/session') {
        sessionCount += 1
        return Promise.resolve({session: `tok-${sessionCount}`})
      }
      if (params.type === 'supervisor/ingress/validate_session') {
        return Promise.reject(new Error('Invalid session'))
      }
      return Promise.reject(new Error(`Unexpected WS call: ${params.type}`))
    })
    await delay(0)

    assert.equal(await refreshSession(), 'tok-2')
    assert.deepEqual(calls.slice(2), [
      {session: 'tok-1', type: 'supervisor/ingress/validate_session'},
      {slug: '5c53de3b_esphome', type: 'supervisor/ingress/session'},
    ])
    card.disconnectedCallback()
  })

  void it('does not fall back to supervisor/api on unauthorized errors', async () => {
    const calls: Record<string, unknown>[] = [],
      {card, shadow} = createTestCard()

    card.setConfig({type: 'custom:ingress-card', url: '/a0d7b954_admin_only'})
    card.hass = createMockHass((params) => {
      calls.push(params)
      return Promise.reject({code: 'unauthorized', message: 'Unauthorized'})
    })
    await delay(0)

    assert.deepEqual(calls, [
      {slug: 'a0d7b954_admin_only', type: 'supervisor/ingress/info'},
    ])
    assert.ok(shadow.innerHTML.includes('Unauthorized'))
    assert.ok(!shadow.innerHTML.includes('[object Object]'))
    card.disconnectedCallback()
  })

  void it('falls back to supervisor/api only on unknown_command', async () => {
    const calls: Record<string, unknown>[] = [],
      {card, shadow} = createTestCard()

    card.setConfig({type: 'custom:ingress-card', url: '/5c53de3b_esphome'})
    card.hass = createMockHass((params) => {
      calls.push(params)
      if (
        params.type === 'supervisor/ingress/info' ||
        params.type === 'supervisor/ingress/session'
      ) {
        return Promise.reject({
          code: 'unknown_command',
          message: 'Unknown command',
        })
      }
      if (
        params.type === 'supervisor/api' &&
        params.endpoint === '/addons/5c53de3b_esphome/info'
      ) {
        return Promise.resolve({
          ingress_url: '/api/hassio_ingress/legacy123/',
          slug: '5c53de3b_esphome',
        })
      }
      if (
        params.type === 'supervisor/api' &&
        params.endpoint === '/ingress/session'
      ) {
        return Promise.resolve({session: 'legacy-tok'})
      }
      return Promise.reject(new Error(`Unexpected WS call: ${params.type}`))
    })
    await delay(0)

    assert.deepEqual(calls, [
      {slug: '5c53de3b_esphome', type: 'supervisor/ingress/info'},
      {
        endpoint: '/addons/5c53de3b_esphome/info',
        method: 'get',
        type: 'supervisor/api',
      },
      {slug: '5c53de3b_esphome', type: 'supervisor/ingress/session'},
      {endpoint: '/ingress/session', method: 'post', type: 'supervisor/api'},
    ])
    assert.ok(shadow.innerHTML.includes('/api/hassio_ingress/legacy123/'))
    card.disconnectedCallback()
  })

  void it('handles direct ingress URLs and recovers after transient errors', async () => {
    const calls: Record<string, unknown>[] = [],
      {card, shadow} = createTestCard()

    card.setConfig({
      type: 'custom:ingress-card',
      url: '/api/hassio_ingress/direct123',
    })
    card.hass = createMockHass((params) => {
      calls.push(params)
      return Promise.resolve({session: 'direct-tok'})
    })
    await delay(0)
    assert.ok(shadow.innerHTML.includes('/api/hassio_ingress/direct123/'))

    // Render addon456 first, then fail and recover the exact same URL
    let shouldFail = false
    card.hass = createMockHass((params) => {
      calls.push(params)
      if (shouldFail) {
        return Promise.reject({
          code: 'unknown_error',
          message: '<img src=x onerror=alert(1)>',
        })
      }
      if (params.type === 'supervisor/ingress/info') {
        return Promise.resolve({
          ingress_url: '/api/hassio_ingress/addon456/',
          slug: '5c53de3b_esphome',
        })
      }
      if (params.type === 'supervisor/ingress/validate_session') {
        return Promise.resolve(null)
      }
      return Promise.resolve({session: 'addon-tok'})
    })

    card.setConfig({type: 'custom:ingress-card', url: '/5c53de3b_esphome'})
    await delay(0)
    assert.ok(shadow.innerHTML.includes('/api/hassio_ingress/addon456/'))

    shouldFail = true
    card.setConfig({type: 'custom:ingress-card', url: '/5c53de3b_esphome'})
    await delay(0)
    assert.ok(shadow.innerHTML.includes('&lt;img src=x onerror=alert(1)&gt;'))
    assert.ok(!shadow.innerHTML.includes('<img'))

    shouldFail = false
    card.setConfig({type: 'custom:ingress-card', url: '/5c53de3b_esphome'})
    await delay(0)
    assert.ok(shadow.innerHTML.includes('/api/hassio_ingress/addon456/'))
    card.disconnectedCallback()
  })

  void it('does not reuse cached session across different Home Assistant users', async () => {
    const callsUserA: Record<string, unknown>[] = [],
      callsUserB: Record<string, unknown>[] = [],
      cardA = createTestCard(),
      cardB = createTestCard(),
      hassA = createMockHass((params) => {
        callsUserA.push(params)
        if (params.type === 'supervisor/ingress/info') {
          return Promise.resolve({
            ingress_url: '/api/hassio_ingress/abc/',
            slug: '5c53de3b_esphome',
          })
        }
        return Promise.resolve({session: 'session-user-a'})
      }),
      hassB = createMockHass((params) => {
        callsUserB.push(params)
        if (params.type === 'supervisor/ingress/info') {
          return Promise.resolve({
            ingress_url: '/api/hassio_ingress/abc/',
            slug: '5c53de3b_esphome',
          })
        }
        return Promise.resolve({session: 'session-user-b'})
      })
    cardA.card.setConfig({
      type: 'custom:ingress-card',
      url: '/5c53de3b_esphome',
    })
    hassA.user = {id: 'user-a'}
    cardA.card.hass = hassA
    await delay(0)
    cardA.card.disconnectedCallback()

    cardB.card.setConfig({
      type: 'custom:ingress-card',
      url: '/5c53de3b_esphome',
    })
    hassB.user = {id: 'user-b'}
    cardB.card.hass = hassB
    await delay(0)
    cardB.card.disconnectedCallback()

    assert.deepEqual(callsUserB, [
      {slug: '5c53de3b_esphome', type: 'supervisor/ingress/info'},
      {slug: '5c53de3b_esphome', type: 'supervisor/ingress/session'},
    ])
  })

  void it('does not reuse cached session when hass.user.id is missing', async () => {
    const calls: Record<string, unknown>[] = [],
      {card, refreshSession} = createTestCard()
    card.setConfig({type: 'custom:ingress-card', url: '/5c53de3b_esphome'})
    card.hass = createMockHass((params) => {
      calls.push(params)
      if (params.type === 'supervisor/ingress/info') {
        return Promise.resolve({
          ingress_url: '/api/hassio_ingress/abc/',
          slug: '5c53de3b_esphome',
        })
      }
      return Promise.resolve({session: 'anon-tok'})
    }, null)
    await delay(0)

    await refreshSession()
    assert.deepEqual(calls, [
      {slug: '5c53de3b_esphome', type: 'supervisor/ingress/info'},
      {slug: '5c53de3b_esphome', type: 'supervisor/ingress/session'},
      {slug: '5c53de3b_esphome', type: 'supervisor/ingress/session'},
    ])
    card.disconnectedCallback()
  })

  void it('handles clearIngressCookie safely in node environment', () => {
    assert.doesNotThrow(() => {
      clearIngressCookie()
    })
  })

  void it('ignores pending validate_session if hass switches users mid-flight', async () => {
    const {promise: gate, resolve: releaseValidation} =
        Promise.withResolvers<undefined>(),
      {card, refreshSession} = createTestCard(),
      // Starts a refresh for user-a, then switches hass to user-b before validation resolves
      switchUserDuringRefresh = (): Promise<string | null> => {
        const pendingRefresh = refreshSession()
        card.hass = createMockHass((params) => {
          if (params.type === 'supervisor/ingress/info') {
            return Promise.resolve({
              ingress_url: '/api/hassio_ingress/abc/',
              slug: '5c53de3b_esphome',
            })
          }
          return Promise.resolve({session: 'session-user-b'})
        }, 'user-b')

        releaseValidation(undefined)
        return pendingRefresh
      }
    card.setConfig({type: 'custom:ingress-card', url: '/5c53de3b_esphome'})

    card.hass = createMockHass((params) => {
      if (params.type === 'supervisor/ingress/info') {
        return Promise.resolve({
          ingress_url: '/api/hassio_ingress/abc/',
          slug: '5c53de3b_esphome',
        })
      }
      if (params.type === 'supervisor/ingress/validate_session') {
        return gate.then(() => null)
      }
      return Promise.resolve({session: 'session-user-a'})
    }, 'user-a')
    await delay(0)

    assert.equal(await switchUserDuringRefresh(), null)
    await delay(0)

    assert.deepEqual(
      JSON.parse(sessionStorage.getItem('ingress_session') ?? 'null'),
      {session: 'session-user-b', userId: 'user-b'},
    )
    card.disconnectedCallback()
  })

  void it('does not reuse session across account switch on direct ingress URLs', async () => {
    const callsUserB: Record<string, unknown>[] = [],
      cardA = createTestCard(),
      cardB = createTestCard()
    cardA.card.setConfig({
      type: 'custom:ingress-card',
      url: '/api/hassio_ingress/direct123',
    })
    cardA.card.hass = createMockHass(
      () => Promise.resolve({session: 'direct-user-a'}),
      'user-a',
    )
    await delay(0)
    cardA.card.disconnectedCallback()

    cardB.card.setConfig({
      type: 'custom:ingress-card',
      url: '/api/hassio_ingress/direct123',
    })
    cardB.card.hass = createMockHass((params) => {
      callsUserB.push(params)
      return Promise.resolve({session: 'direct-user-b'})
    }, 'user-b')
    await delay(0)
    cardB.card.disconnectedCallback()

    assert.deepEqual(callsUserB, [
      {endpoint: '/ingress/session', method: 'post', type: 'supervisor/api'},
    ])
  })

  void it('ignores pending create_session if hass.user.id mutates in-place', async () => {
    const {promise: gate, resolve: releaseCreate} =
        Promise.withResolvers<undefined>(),
      {card} = createTestCard(),
      createSession = Reflect.get(card, '_createIngressSession') as (
        slug: string,
        hass: HomeAssistant,
      ) => Promise<string | null>,
      sharedHass = createMockHass(
        () => gate.then(() => ({session: 'session-user-a'})),
        'user-a',
      ),
      switchUserDuringCreate = (): Promise<string | null> => {
        const pendingCreate = createSession.call(
          card,
          '5c53de3b_esphome',
          sharedHass,
        )
        sharedHass.user = {id: 'user-b'}
        releaseCreate(undefined)
        return pendingCreate
      }
    card.setConfig({type: 'custom:ingress-card', url: '/5c53de3b_esphome'})
    card.hass = sharedHass

    assert.equal(await switchUserDuringCreate(), null)
    assert.equal(sessionStorage.getItem('ingress_session'), null)
    card.disconnectedCallback()
  })

  void describe('add-on session negotiation', () => {
    const slug = '5c53de3b_esphome',
      ingressUrl = '/api/hassio_ingress/test-addon/',
      storageKey = 'ingress_session',
      infoRequest = {slug, type: 'supervisor/ingress/info'},
      createRequest = {slug, type: 'supervisor/ingress/session'},
      validateRequest = {
        session: 'saved-token',
        type: 'supervisor/ingress/validate_session',
      }

    for (const {name, stored, validates, replaces} of [
      {
        name: 'valid',
        replaces: false,
        stored: '{"session":"saved-token","userId":"user-1"}',
        validates: true,
      },
      {
        name: 'expired',
        replaces: true,
        stored: '{"session":"saved-token","userId":"user-1"}',
        validates: true,
      },
      {
        name: 'empty',
        replaces: true,
        stored: '{"session":"","userId":"user-1"}',
        validates: false,
      },
      {name: 'malformed', replaces: true, stored: '{', validates: false},
    ]) {
      void it(`handles a stored session on a fresh card (${name})`, async (t) => {
        const calls: Record<string, unknown>[] = [],
          {card, shadow} = createTestCard()
        t.after(() => card.disconnectedCallback())
        sessionStorage.setItem(storageKey, stored)
        card.setConfig({type: 'custom:ingress-card', url: `/${slug}`})
        card.hass = createMockHass((params) => {
          calls.push(params)
          switch (params.type) {
            case 'supervisor/ingress/info':
              return Promise.resolve({ingress_url: ingressUrl})
            case 'supervisor/ingress/validate_session':
              return replaces
                ? Promise.reject(new Error('Session expired'))
                : Promise.resolve(null)
            case 'supervisor/ingress/session':
              return Promise.resolve({session: 'replacement-token'})
            default:
              return Promise.reject(
                new Error(`Unexpected WS call: ${params.type}`),
              )
          }
        })
        await delay(0)

        assert.deepEqual(calls, [
          infoRequest,
          ...(validates ? [validateRequest] : []),
          ...(replaces ? [createRequest] : []),
        ])
        assert.deepEqual(
          JSON.parse(sessionStorage.getItem(storageKey) ?? 'null'),
          {
            session: replaces ? 'replacement-token' : 'saved-token',
            userId: 'user-1',
          },
        )
        assert.ok(shadow.innerHTML.includes(`src="${ingressUrl}"`))
      })
    }

    void it('stops before creating a session when the add-on has no ingress URL', async (t) => {
      const calls: Record<string, unknown>[] = [],
        {card, shadow} = createTestCard()
      t.after(() => card.disconnectedCallback())
      card.setConfig({type: 'custom:ingress-card', url: `/${slug}`})
      card.hass = createMockHass((params) => {
        calls.push(params)
        return Promise.resolve({slug})
      })
      await delay(0)

      assert.deepEqual(calls, [infoRequest])
      assert.ok(shadow.innerHTML.includes(slug))
      assert.ok(shadow.innerHTML.includes('Ingress Card Error:'))
      assert.ok(!shadow.innerHTML.includes('<iframe'))
      assert.equal(sessionStorage.getItem(storageKey), null)
    })

    void it('does not fall back when session creation is denied after a successful lookup', async (t) => {
      const calls: Record<string, unknown>[] = [],
        {card, shadow} = createTestCard()
      t.after(() => card.disconnectedCallback())
      card.setConfig({type: 'custom:ingress-card', url: `/${slug}`})
      card.hass = createMockHass((params) => {
        calls.push(params)
        if (params.type === 'supervisor/ingress/info') {
          return Promise.resolve({ingress_url: ingressUrl, slug})
        }
        return Promise.reject({code: 'unauthorized', message: 'Session denied'})
      })
      await delay(0)

      assert.deepEqual(calls, [infoRequest, createRequest])
      assert.ok(
        shadow.innerHTML.includes(
          'Failed to establish Ingress session: Session denied',
        ),
      )
      assert.ok(!shadow.innerHTML.includes('<iframe'))
      assert.equal(sessionStorage.getItem(storageKey), null)
    })

    void it('resolves a legacy add-on name to its canonical slug and preserves the subpath', async (t) => {
      const calls: Record<string, unknown>[] = [],
        {card, shadow} = createTestCard()
      t.after(() => card.disconnectedCallback())
      card.setConfig({
        type: 'custom:ingress-card',
        url: '/local_dashboard/devices?view=list#top',
      })
      card.hass = createMockHass((params) => {
        calls.push(params)
        if (params.type === 'supervisor/ingress/info') {
          return Promise.reject({code: 'unknown_command'})
        }
        if (params.type === 'supervisor/ingress/session') {
          return Promise.resolve({session: 'canonical-token'})
        }
        switch (params.endpoint) {
          case '/addons/local_dashboard/info':
            return Promise.reject(new Error('Add-on not found'))
          case '/addons':
            return Promise.resolve({
              addons: [
                {name: 'Other', slug: 'local_other'},
                {name: 'Local_Dashboard', slug},
              ],
            })
          case `/addons/${slug}/info`:
            return Promise.resolve({ingress_url: ingressUrl, slug})
          default:
            return Promise.reject(
              new Error(`Unexpected endpoint: ${String(params.endpoint)}`),
            )
        }
      })
      await delay(0)

      assert.deepEqual(calls, [
        {slug: 'local_dashboard', type: 'supervisor/ingress/info'},
        {
          endpoint: '/addons/local_dashboard/info',
          method: 'get',
          type: 'supervisor/api',
        },
        {endpoint: '/addons', method: 'get', type: 'supervisor/api'},
        {
          endpoint: `/addons/${slug}/info`,
          method: 'get',
          type: 'supervisor/api',
        },
        createRequest,
      ])
      assert.ok(
        shadow.innerHTML.includes(`src="${ingressUrl}devices?view=list#top"`),
      )
    })

    for (const rejectOldLookup of [false, true]) {
      const outcome = rejectOldLookup ? 'failure' : 'success'
      void it(`ignores a stale add-on lookup ${outcome} after the target changes`, async (t) => {
        const {card, shadow} = createTestCard(),
          lookup = Promise.withResolvers<{ingress_url: string; slug: string}>(),
          calls: Record<string, unknown>[] = [],
          newUrl = 'https://example.com/dashboard'
        t.after(() => card.disconnectedCallback())
        card.setConfig({type: 'custom:ingress-card', url: `/${slug}`})
        card.hass = createMockHass((params) => {
          calls.push(params)
          return params.type === 'supervisor/ingress/info'
            ? lookup.promise
            : Promise.resolve({session: 'stale-token'})
        })
        assert.deepEqual(calls, [infoRequest])
        card.setConfig({type: 'custom:ingress-card', url: newUrl})

        if (rejectOldLookup) {
          lookup.reject(new Error('Old add-on is unavailable'))
        } else {
          lookup.resolve({ingress_url: ingressUrl, slug})
        }
        await delay(0)

        assert.deepEqual(calls, [infoRequest])
        assert.ok(shadow.innerHTML.includes(`src="${newUrl}"`))
        assert.ok(!shadow.innerHTML.includes('Ingress Card Error:'))
        assert.equal(sessionStorage.getItem(storageKey), null)
      })
    }
  })

  void it('shows a template subscription error as text without requesting ingress', async (t) => {
    const {card, shadow} = createTestCard(),
      callWS = t.mock.fn(() => Promise.reject(new Error('Unexpected WS call'))),
      hass = createMockHass(callWS)
    t.after(() => card.disconnectedCallback())
    hass.connection.subscribeMessage = (): Promise<() => void> =>
      Promise.reject({
        code: 'template_error',
        message: 'Invalid <filter> & expression',
      })
    card.setConfig({
      type: 'custom:ingress-card',
      url: "{{ states('sensor.url') }}",
    })
    card.hass = hass
    await delay(0)

    assert.equal(callWS.mock.callCount(), 0)
    assert.ok(
      shadow.innerHTML.includes(
        'Template render error: Invalid &lt;filter&gt; &amp; expression',
      ),
    )
    assert.ok(!shadow.innerHTML.includes('<iframe'))
  })

  void it('preserves pending session when hass updates for the same user and connection', async () => {
    const {promise: gate, resolve: releaseCreate} =
        Promise.withResolvers<undefined>(),
      {card, shadow} = createTestCard(),
      sharedConnection = {
        subscribeMessage: (): Promise<() => void> =>
          Promise.resolve(() => {
            /* empty */
          }),
      },
      hass1: HomeAssistant = {
        callWS: <T>(params: {
          type: string
          [key: string]: unknown
        }): Promise<T> => {
          if (params.type === 'supervisor/ingress/info') {
            return Promise.resolve({
              ingress_url: '/api/hassio_ingress/state123/',
              slug: '5c53de3b_esphome',
            } as T)
          }
          return gate.then(() => ({session: 'same-user-tok'}) as T)
        },
        connection: sharedConnection,
        user: {id: 'user-1'},
      }

    card.setConfig({type: 'custom:ingress-card', url: '/5c53de3b_esphome'})
    card.hass = hass1
    await delay(0)

    // Simulate Lovelace entity state snapshot update for the same user & connection
    card.hass = {...hass1}
    releaseCreate(undefined)
    await delay(0)

    assert.ok(shadow.innerHTML.includes('/api/hassio_ingress/state123/'))
    assert.deepEqual(
      JSON.parse(sessionStorage.getItem('ingress_session') ?? 'null'),
      {session: 'same-user-tok', userId: 'user-1'},
    )
    card.disconnectedCallback()
  })

  void it('unmounts existing iframe on user switch and skips keep-alive for external URLs', async () => {
    const {card, refreshSession, shadow} = createTestCard(),
      {promise: gate, resolve: release} = Promise.withResolvers<undefined>()
    card.setConfig({type: 'custom:ingress-card', url: 'https://example.com'})
    card.hass = createMockHass(
      () => Promise.reject(new Error('Should not callWS for external URL')),
      'user-a',
    )
    await delay(0)
    assert.ok(shadow.innerHTML.includes('src="https://example.com"'))
    assert.equal(await refreshSession(), null)

    // Switch to an async add-on card and verify user switch unmounts the iframe immediately
    card.setConfig({type: 'custom:ingress-card', url: '/5c53de3b_esphome'})
    card.hass = createMockHass((params) => {
      if (params.type === 'supervisor/ingress/info') {
        return gate.then(() => ({
          ingress_url: '/api/hassio_ingress/newtok/',
          slug: '5c53de3b_esphome',
        }))
      }
      return Promise.resolve({session: 'tok-b'})
    }, 'user-b')
    assert.equal(shadow.innerHTML, '')
    release(undefined)
    await delay(0)
    assert.ok(shadow.innerHTML.includes('/api/hassio_ingress/newtok/'))
    card.disconnectedCallback()
  })

  void describe('pending work and logout', () => {
    const slug = '5c53de3b_esphome',
      ingressUrl = '/api/hassio_ingress/pending/'

    function recordCookies(t: TestContext): string[] {
      const writes: string[] = []
      function FakeDocument(): void {
        /* stands in for the DOM Document constructor */
      }
      Object.defineProperty(FakeDocument.prototype, 'cookie', {
        set: (value: string) => {
          writes.push(value)
        },
      })
      Object.assign(globalThis, {Document: FakeDocument, document: {}})
      t.after(() => {
        Reflect.deleteProperty(globalThis, 'Document')
        Reflect.deleteProperty(globalThis, 'document')
      })
      return writes
    }

    void it('ignores template updates after the URL is cleared', async (t) => {
      const {card, shadow} = createTestCard(),
        unsubscribe = t.mock.fn(),
        hass = createMockHass(() =>
          Promise.reject(new Error('Unexpected WS call')),
        )
      let update: (url: string) => void = () => {
        /* replaced on subscribe */
      }
      hass.connection.subscribeMessage = <T>(
        callback: (result: T) => void,
      ): Promise<() => void> => {
        update = callback as (url: string) => void
        return Promise.resolve(unsubscribe)
      }
      card.setConfig({type: 'custom:ingress-card', url: "{{ 'x' }}"})
      card.hass = hass
      await delay(0)

      card.setConfig({type: 'custom:ingress-card', url: ''})
      update('https://example.com')
      await delay(0)

      assert.equal(unsubscribe.mock.callCount(), 1)
      assert.ok(!shadow.innerHTML.includes('<iframe'))
    })

    void it('ignores an add-on lookup that finishes after the URL is cleared', async () => {
      const {card, shadow} = createTestCard(),
        lookup = Promise.withResolvers<{ingress_url: string}>()
      card.setConfig({type: 'custom:ingress-card', url: `/${slug}`})
      card.hass = createMockHass(() => lookup.promise)

      card.setConfig({type: 'custom:ingress-card', url: ''})
      lookup.resolve({ingress_url: ingressUrl})
      await delay(0)

      assert.ok(!shadow.innerHTML.includes('<iframe'))
    })

    for (const stored of [false, true]) {
      const request = stored ? 'validation' : 'creation'
      void it(`discards a session ${request} that finishes after the card is removed`, async (t) => {
        const cookies = recordCookies(t),
          {card} = createTestCard(),
          gate = Promise.withResolvers<{session: string}>(),
          saved = '{"session":"saved-token","userId":"user-1"}'
        if (stored) sessionStorage.setItem('ingress_session', saved)
        card.setConfig({type: 'custom:ingress-card', url: `/${slug}`})
        card.hass = createMockHass((params) =>
          params.type === 'supervisor/ingress/info'
            ? Promise.resolve({ingress_url: ingressUrl})
            : gate.promise,
        )
        await delay(0)

        card.disconnectedCallback()
        gate.resolve({session: 'late-token'})
        await delay(0)

        assert.ok(cookies.every((cookie) => cookie.includes('Max-Age=0')))
        assert.equal(
          sessionStorage.getItem('ingress_session'),
          stored ? saved : null,
        )
      })
    }

    void it('finishes loading after the card is moved in the DOM', async (t) => {
      const {card, shadow} = createTestCard(),
        lookup = Promise.withResolvers<{ingress_url: string}>()
      t.after(() => card.disconnectedCallback())
      card.setConfig({type: 'custom:ingress-card', url: `/${slug}`})
      card.hass = createMockHass((params) =>
        params.type === 'supervisor/ingress/info'
          ? lookup.promise
          : Promise.resolve({session: 'moved-token'}),
      )

      card.disconnectedCallback()
      card.connectedCallback()
      lookup.resolve({ingress_url: ingressUrl})
      await delay(0)

      assert.ok(shadow.innerHTML.includes(`src="${ingressUrl}"`))
    })

    void it('replaces the session when the same hass object changes user', async (t) => {
      const cookies = recordCookies(t),
        {card} = createTestCard()
      let sessions = 0
      const hass = createMockHass((params) => {
        if (params.type === 'supervisor/ingress/info') {
          return Promise.resolve({ingress_url: ingressUrl})
        }
        sessions += 1
        return Promise.resolve({session: `tok-${sessions}`})
      }, 'user-a')
      t.after(() => card.disconnectedCallback())
      card.setConfig({type: 'custom:ingress-card', url: `/${slug}`})
      card.hass = hass
      await delay(0)

      hass.user = {id: 'user-b'}
      card.hass = hass
      await delay(0)

      const names = cookies.map((cookie) => cookie.split(';')[0])
      const first = names.indexOf('ingress_session=tok-1')
      assert.ok(first !== -1)
      assert.equal(names[first + 1], 'ingress_session=')
      assert.equal(names.at(-1), 'ingress_session=tok-2')
    })

    for (const denied of [
      'supervisor/ingress/info',
      'supervisor/ingress/session',
    ]) {
      void it(`drops an unattributed cookie when ${denied} is denied`, async (t) => {
        const cookies = recordCookies(t),
          {card} = createTestCard()
        t.after(() => card.disconnectedCallback())
        card.setConfig({type: 'custom:ingress-card', url: `/${slug}`})
        card.hass = createMockHass((params) =>
          params.type === denied
            ? Promise.reject({code: 'unauthorized', message: 'Unauthorized'})
            : Promise.resolve({ingress_url: ingressUrl}),
        )
        await delay(0)

        assert.ok(cookies.length > 0)
        assert.ok(cookies.every((cookie) => cookie.includes('Max-Age=0')))
      })
    }

    void it('refuses an add-on subpath that leads to another add-on', async (t) => {
      const {card, shadow} = createTestCard(),
        calls: string[] = []
      t.after(() => card.disconnectedCallback())
      card.setConfig({
        type: 'custom:ingress-card',
        url: `${slug}/../other-addon/`,
      })
      card.hass = createMockHass((params) => {
        calls.push(params.type)
        return Promise.resolve({ingress_url: ingressUrl})
      })
      await delay(0)

      assert.deepEqual(calls, ['supervisor/ingress/info'])
      assert.ok(shadow.innerHTML.includes('leads outside the addon'))
      assert.ok(!shadow.innerHTML.includes('<iframe'))
    })

    void it('keeps https for a URL on the host of an http page', async (t) => {
      const {card, shadow} = createTestCard(),
        url = 'https://ha.example/app?token=a'
      Object.assign(globalThis, {
        location: new URL('http://ha.example/lovelace'),
      })
      t.after(() => {
        card.disconnectedCallback()
        Reflect.deleteProperty(globalThis, 'location')
      })
      card.setConfig({type: 'custom:ingress-card', url})
      card.hass = createMockHass(() =>
        Promise.reject(new Error('Unexpected WS call')),
      )
      await delay(0)

      assert.ok(shadow.innerHTML.includes(`src="${url}"`))
    })

    void it('does not write a session back after logout', async (t) => {
      const cookies = recordCookies(t),
        {card, refreshSession} = createTestCard(),
        gate = Promise.withResolvers<{session: string}>(),
        target = new EventTarget()
      t.after(() => card.disconnectedCallback())
      watchLogout(target)
      card.setConfig({type: 'custom:ingress-card', url: `/${slug}`})
      card.hass = createMockHass((params) =>
        params.type === 'supervisor/ingress/info'
          ? Promise.resolve({ingress_url: ingressUrl})
          : gate.promise,
      )
      await delay(0)

      target.dispatchEvent(new Event('hass-logout'))
      gate.resolve({session: 'former-user-token'})
      await delay(0)
      assert.equal(await refreshSession(), null)

      assert.ok(cookies.every((cookie) => cookie.includes('Max-Age=0')))
      assert.equal(sessionStorage.getItem('ingress_session'), null)
    })

    void it('drops the session on logout', (t) => {
      const cookies = recordCookies(t),
        target = new EventTarget()
      sessionStorage.setItem('ingress_session', '{"session":"a","userId":"b"}')
      watchLogout(target)

      target.dispatchEvent(new Event('hass-logout'))

      assert.ok(cookies[0]?.startsWith('ingress_session=;'))
      assert.ok(cookies[0]?.includes('Max-Age=0'))
      assert.equal(sessionStorage.getItem('ingress_session'), null)
    })
  })

  void describe('untrusted values in rendered HTML', () => {
    const payload = '"><img src=x onerror=alert(1)>'

    void it('escapes the title in the placeholder and the iframe header', async () => {
      const {card, shadow} = createTestCard()
      card.setConfig({title: payload, type: 'custom:ingress-card'})
      assert.ok(shadow.innerHTML.includes('&lt;img src=x onerror=alert(1)&gt;'))
      assert.ok(!shadow.innerHTML.includes('<img'))

      card.setConfig({
        title: payload,
        type: 'custom:ingress-card',
        url: 'https://example.com',
      })
      card.hass = createMockHass(() => Promise.reject(new Error('unused')))
      await delay(0)
      assert.ok(shadow.innerHTML.includes('<h1 class="card-header">&quot;'))
      assert.ok(!shadow.innerHTML.includes('<img'))
      card.disconnectedCallback()
    })

    void it('escapes the iframe src, allow, and sandbox attributes', async () => {
      const {card, shadow} = createTestCard()
      card.setConfig({
        allow: payload,
        sandbox: payload,
        type: 'custom:ingress-card',
        url: `https://example.com/${payload}`,
      })
      card.hass = createMockHass(() => Promise.reject(new Error('unused')))
      await delay(0)
      assert.ok(shadow.innerHTML.includes('<iframe'))
      assert.ok(!shadow.innerHTML.includes('<img'))
      assert.ok(!shadow.innerHTML.includes('"><'))
      card.disconnectedCallback()
    })

    void it('ignores height values that could break out of the style block', async () => {
      const {card, shadow} = createTestCard()
      card.setConfig({
        height: '1px}</style><img src=x onerror=alert(1)>',
        type: 'custom:ingress-card',
      })
      assert.ok(shadow.innerHTML.includes('min-height: 240px;'))
      assert.ok(!shadow.innerHTML.includes('<img'))

      card.setConfig({
        aspect_ratio: '1%;}</style><img src=x>',
        height: '1px;}</style><img src=x>',
        type: 'custom:ingress-card',
        url: 'https://example.com',
      })
      card.hass = createMockHass(() => Promise.reject(new Error('unused')))
      await delay(0)
      assert.ok(shadow.innerHTML.includes('<iframe'))
      assert.ok(!shadow.innerHTML.includes('<img'))
      card.disconnectedCallback()
    })

    void it('refuses to embed javascript: URLs from templates', async () => {
      // Built at runtime so the no-script-url lint rule does not flag the test
      const scriptScheme = ['java', 'script:'].join(''),
        {card, shadow} = createTestCard(),
        hass = createMockHass(() => Promise.reject(new Error('unused')))
      card.setConfig({type: 'custom:ingress-card', url: "{{ states('x') }}"})
      hass.connection.subscribeMessage = <T>(
        callback: (result: T) => void,
      ): Promise<() => void> => {
        callback(`${scriptScheme}alert(document.domain)` as T)
        return Promise.resolve(() => {
          /* empty */
        })
      }
      card.hass = hass
      await delay(0)
      assert.ok(shadow.innerHTML.includes('Ingress Card Error:'))
      assert.ok(!shadow.innerHTML.includes('<iframe'))
      assert.ok(!shadow.innerHTML.includes(scriptScheme))
      card.disconnectedCallback()
    })
  })

  for (const url of [
    '/api/hassio_ingress/direct123',
    '/./api/hassio_ingress/direct123',
    '/x/../api/hassio_ingress/direct123',
    '//localhost/api/hassio_ingress/direct123',
    String.raw`\api\hassio_ingress\direct123`,
  ]) {
    void it(`does not load ${url} when no session can be created`, async () => {
      const {card, shadow} = createTestCard()
      card.setConfig({type: 'custom:ingress-card', url})
      card.hass = createMockHass(() =>
        Promise.reject({code: 'unauthorized', message: 'Unauthorized'}),
      )
      await delay(0)
      assert.ok(shadow.innerHTML.includes('Ingress Card Error:'))
      assert.ok(!shadow.innerHTML.includes('<iframe'))
      card.disconnectedCallback()
    })
  }

  void it('rebuilds the iframe when sandbox or allow changes for the same URL', async () => {
    const {card, shadow} = createTestCard()
    card.setConfig({
      allow: 'camera; microphone',
      type: 'custom:ingress-card',
      url: 'https://example.com',
    })
    card.hass = createMockHass(() => Promise.reject(new Error('unused')))
    await delay(0)
    assert.ok(shadow.innerHTML.includes('allow="camera; microphone"'))

    card.setConfig({
      allow: 'fullscreen',
      sandbox: 'allow-scripts',
      type: 'custom:ingress-card',
      url: 'https://example.com',
    })
    await delay(0)
    assert.ok(shadow.innerHTML.includes('allow="fullscreen"'))
    assert.ok(shadow.innerHTML.includes('sandbox="allow-scripts"'))
    card.disconnectedCallback()
  })

  void it('removes the iframe at once when its permissions change', async () => {
    const {card, shadow} = createTestCard(),
      config = {
        allow: 'camera; microphone',
        type: 'custom:ingress-card',
        url: '/5c53de3b_esphome',
      }
    let holdLookup = false
    card.setConfig(config)
    card.hass = createMockHass((params) => {
      if (params.type === 'supervisor/ingress/info') {
        if (holdLookup) return Promise.withResolvers<unknown>().promise
        return Promise.resolve({ingress_url: '/api/hassio_ingress/abc123/'})
      }
      return Promise.resolve({session: 'tok-1'})
    })
    await delay(0)
    assert.ok(shadow.innerHTML.includes('allow="camera; microphone"'))

    holdLookup = true
    card.setConfig({...config, allow: 'fullscreen'})
    await delay(0)
    assert.ok(!shadow.innerHTML.includes('<iframe'))
    card.disconnectedCallback()
  })

  void it('supports hide_background, allow_open_top_navigation, disable_sandbox, and iframe title', async () => {
    const {card, shadow} = createTestCard()
    card.setConfig({
      allow_open_top_navigation: true,
      hide_background: true,
      title: 'Panel "A"',
      type: 'custom:ingress-card',
      url: 'https://example.com',
    })
    card.hass = createMockHass(() => Promise.reject(new Error('unused')))
    await delay(0)
    assert.ok(shadow.innerHTML.includes('<ha-card class="hide-background">'))
    assert.ok(shadow.innerHTML.includes('title="Panel &quot;A&quot;"'))
    assert.ok(
      shadow.innerHTML.includes('allow-top-navigation-by-user-activation'),
    )

    card.setConfig({
      disable_sandbox: true,
      hide_background: false,
      type: 'custom:ingress-card',
      url: 'https://example.com',
    })
    await delay(0)
    assert.ok(shadow.innerHTML.includes('<ha-card>'))
    assert.ok(!shadow.innerHTML.includes('sandbox='))
    card.disconnectedCallback()
  })

  void it('returns grid options for Lovelace sections view', () => {
    const card = new DynamicIngressCard()
    card.setConfig({type: 'custom:ingress-card', url: '/esphome'})
    assert.deepEqual(card.getGridOptions(), {
      columns: 'full',
      min_columns: 1,
      min_rows: 2,
      rows: 8,
    })

    card.setConfig({
      aspect_ratio: '16:9',
      type: 'custom:ingress-card',
      url: '/esphome',
    })
    assert.deepEqual(card.getGridOptions(), {
      columns: 'full',
      min_columns: 1,
      min_rows: 2,
      rows: 'auto',
    })

    card.setConfig({
      grid_options: {columns: 6, min_columns: 2, min_rows: 3, rows: 5},
      type: 'custom:ingress-card',
      url: '/esphome',
    })
    assert.deepEqual(card.getGridOptions(), {
      columns: 6,
      min_columns: 2,
      min_rows: 3,
      rows: 5,
    })
  })

  void it('fills available height in panel and grid layouts unless height is set', async () => {
    const {card, shadow} = createTestCard()
    card.layout = 'panel'
    card.setConfig({type: 'custom:ingress-card', url: 'https://example.com'})
    card.hass = createMockHass(() => Promise.reject(new Error('unused')))
    await delay(0)
    assert.ok(shadow.innerHTML.includes('height: 100%;'))

    card.layout = 'grid'
    assert.ok(shadow.innerHTML.includes('height: 100%;'))

    card.setConfig({
      height: '420px',
      type: 'custom:ingress-card',
      url: 'https://example.com',
    })
    await delay(0)
    assert.ok(shadow.innerHTML.includes('height: 420px;'))
    card.disconnectedCallback()
  })

  void it('preserves slash before query string or fragment on bare add-on slugs', async () => {
    const {card, shadow} = createTestCard()
    card.setConfig({
      type: 'custom:ingress-card',
      url: '5c53de3b_esphome?theme=dark',
    })
    card.hass = createMockHass((params) => {
      if (params.type === 'supervisor/ingress/info') {
        return Promise.resolve({
          ingress_url: '/api/hassio_ingress/q123/',
          slug: '5c53de3b_esphome',
        })
      }
      return Promise.resolve({session: 'tok-q'})
    })
    await delay(0)
    assert.ok(
      shadow.innerHTML.includes('src="/api/hassio_ingress/q123/?theme=dark"'),
    )
    card.disconnectedCallback()
  })

  void it('refreshes session and reloads the iframe on WebSocket reconnect', async () => {
    let validateCalls = 0,
      reloadedSrc: string | null = null
    const handlers: (() => void)[] = [],
      card = new DynamicIngressCard(),
      shadow = {
        innerHTML: '',
        querySelector: (selector: string): {src: string} | null =>
          selector === 'iframe'
            ? {
                set src(value: string) {
                  reloadedSrc = value
                },
              }
            : null,
      },
      hass = createMockHass((params) => {
        if (params.type === 'supervisor/ingress/info') {
          return Promise.resolve({
            ingress_url: '/api/hassio_ingress/reconnect123/',
            slug: '5c53de3b_esphome',
          })
        }
        if (params.type === 'supervisor/ingress/validate_session') {
          validateCalls += 1
          return Promise.resolve(null)
        }
        return Promise.resolve({session: 'tok-reconnect'})
      })
    Object.defineProperty(card, 'shadowRoot', {value: shadow, writable: true})

    hass.connection.addEventListener = (
      event: 'ready',
      callback: () => void,
    ): void => {
      if (event === 'ready') handlers.push(callback)
    }
    hass.connection.removeEventListener = (
      event: 'ready',
      callback: () => void,
    ): void => {
      if (event !== 'ready') return
      const idx = handlers.indexOf(callback)
      if (idx !== -1) handlers.splice(idx, 1)
    }

    card.setConfig({type: 'custom:ingress-card', url: '/5c53de3b_esphome'})
    card.hass = hass
    await delay(0)
    assert.equal(handlers.length, 1)

    handlers[0]()
    await delay(0)
    assert.equal(validateCalls, 1)
    assert.equal(reloadedSrc, '/api/hassio_ingress/reconnect123/')

    card.disconnectedCallback()
    assert.equal(handlers.length, 0)
  })

  void it('reports session replacement in keepAliveTick when validation fails', async () => {
    const {card} = createTestCard()
    let sessions = 0
    card.setConfig({type: 'custom:ingress-card', url: '/5c53de3b_esphome'})
    card.hass = createMockHass((params) => {
      if (params.type === 'supervisor/ingress/info') {
        return Promise.resolve({
          ingress_url: '/api/hassio_ingress/keep123/',
          slug: '5c53de3b_esphome',
        })
      }
      if (params.type === 'supervisor/ingress/validate_session') {
        return Promise.reject(new Error('Expired'))
      }
      sessions += 1
      return Promise.resolve({session: `tok-${sessions}`})
    })
    await delay(0)

    assert.equal(await card.keepAliveTick(), true)
    card.disconnectedCallback()
  })

  void it('blocks insecure http URLs when Home Assistant is served over https', async () => {
    const originalLocation = Object.getOwnPropertyDescriptor(
      globalThis,
      'location',
    )
    Object.defineProperty(globalThis, 'location', {
      configurable: true,
      value: {
        host: 'ha.example.com',
        href: 'https://ha.example.com/lovelace/0',
        origin: 'https://ha.example.com',
        protocol: 'https:',
      },
    })
    try {
      const {card, shadow} = createTestCard()
      card.setConfig({
        type: 'custom:ingress-card',
        url: 'http://192.168.1.50:8080',
      })
      card.hass = createMockHass(() => Promise.reject(new Error('unused')))
      await delay(0)
      assert.ok(shadow.innerHTML.includes('insecure http:// URL'))
      assert.ok(!shadow.innerHTML.includes('<iframe'))
      card.disconnectedCallback()
    } finally {
      if (originalLocation) {
        Object.defineProperty(globalThis, 'location', originalLocation)
      } else {
        Reflect.deleteProperty(globalThis, 'location')
      }
    }
  })

  void it('shares one keep-alive interval across cards and reloads peers on replacement', async (t) => {
    t.mock.timers.enable({apis: ['setInterval']})
    let validateCalls = 0,
      sessionCalls = 0
    const reloads: (string | null)[] = [null, null],
      makeCardWithReloadSpy = (index: number): DynamicIngressCard => {
        const card = new DynamicIngressCard(),
          shadow = {
            innerHTML: '',
            querySelector: (selector: string): {src: string} | null =>
              selector === 'iframe'
                ? {
                    set src(value: string) {
                      reloads[index] = value
                    },
                  }
                : null,
          }
        Object.defineProperty(card, 'shadowRoot', {
          value: shadow,
          writable: true,
        })
        return card
      },
      card1 = makeCardWithReloadSpy(0),
      card2 = makeCardWithReloadSpy(1),
      sharedHass = createMockHass((params) => {
        if (params.type === 'supervisor/ingress/info') {
          return Promise.resolve({
            ingress_url: '/api/hassio_ingress/shared123/',
            slug: '5c53de3b_esphome',
          })
        }
        if (params.type === 'supervisor/ingress/validate_session') {
          validateCalls += 1
          return validateCalls === 1
            ? Promise.resolve(null)
            : Promise.reject(new Error('Expired'))
        }
        sessionCalls += 1
        return Promise.resolve({session: `shared-tok-${sessionCalls}`})
      }, 'user-shared')
    t.after(() => {
      card1.disconnectedCallback()
      card2.disconnectedCallback()
    })

    card1.setConfig({type: 'custom:ingress-card', url: '/5c53de3b_esphome'})
    card2.setConfig({type: 'custom:ingress-card', url: '/5c53de3b_esphome'})
    card1.hass = sharedHass
    await delay(0)
    card2.hass = sharedHass
    await delay(0)

    // One initial session create; card2 reuses cached session after validation
    assert.equal(sessionCalls, 1)
    assert.equal(validateCalls, 1)

    // One 60s tick triggers only ONE validate_session across both cards and reloads both
    t.mock.timers.tick(60_000)
    await delay(10)
    assert.equal(validateCalls, 2)
    assert.equal(sessionCalls, 2)
    assert.deepEqual(reloads, [
      '/api/hassio_ingress/shared123/',
      '/api/hassio_ingress/shared123/',
    ])
  })
})
