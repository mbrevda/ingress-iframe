import assert from 'node:assert/strict'
import {type TestContext, describe, it} from 'node:test'
import {
  cleanTarget,
  extractAddonSlug,
  isMixedContentUrl,
  isSafeFrameUrl,
  isTemplate,
  isWithinPath,
  parseAspectRatio,
  resolveIngressPath,
  safeCssValue,
  stripOrigin,
} from '#src/urlResolver.ts'

void describe('urlResolver', () => {
  void describe('isTemplate', () => {
    void it('detects Jinja expression braces', () => {
      assert.equal(isTemplate("{{ states('sensor.test') }}"), true)
      assert.equal(isTemplate('prefix {{ val }} suffix'), true)
    })

    void it('detects Jinja statement braces', () => {
      assert.equal(isTemplate('{% if true %} addon {% endif %}'), true)
    })

    void it('returns false for non-templates', () => {
      assert.equal(isTemplate('/a0d7b954_nodered'), false)
      assert.equal(isTemplate('https://google.com'), false)
      assert.equal(isTemplate(null), false)
      assert.equal(isTemplate(undefined), false)
    })
  })

  void describe('cleanTarget', () => {
    void it('trims whitespace', () => {
      assert.equal(cleanTarget('  /test  '), '/test')
      assert.equal(cleanTarget(''), '')
      assert.equal(cleanTarget(null), '')
    })
  })

  void describe('parseAspectRatio', () => {
    void it('converts standard ratio notation to percentage', () => {
      assert.equal(parseAspectRatio('16:9'), '56.25%')
      assert.equal(parseAspectRatio('16 / 9'), '56.25%')
      assert.equal(parseAspectRatio('4:3'), '75%')
      assert.equal(parseAspectRatio('1:1'), '100%')
      assert.equal(parseAspectRatio('21:9'), '42.86%')
    })

    void it('preserves direct percentage notation', () => {
      assert.equal(parseAspectRatio('50%'), '50%')
      assert.equal(parseAspectRatio('56.25%'), '56.25%')
    })

    void it('handles null, empty, and non-ratio values gracefully', () => {
      assert.equal(parseAspectRatio(null), null)
      assert.equal(parseAspectRatio(''), null)
      assert.equal(parseAspectRatio('auto'), 'auto')
    })
  })

  void describe('stripOrigin', () => {
    void it('leaves relative URLs intact', () => {
      assert.equal(stripOrigin('/a0d7b954_nodered'), '/a0d7b954_nodered')
      assert.equal(stripOrigin('core_ssh'), 'core_ssh')
    })

    void it('leaves external URLs intact when location is not defined', () => {
      assert.equal(stripOrigin('https://google.com'), 'https://google.com')
    })
  })

  void describe('stripOrigin on a Home Assistant page', () => {
    function onPage(t: TestContext, href: string): void {
      Object.assign(globalThis, {location: new URL(href)})
      t.after(() => {
        Reflect.deleteProperty(globalThis, 'location')
      })
    }

    void it('strips the current host only', (t) => {
      onPage(t, 'https://ha.example/lovelace')
      assert.equal(
        stripOrigin('https://ha.example/core_ssh?a#b'),
        '/core_ssh?a#b',
      )
      for (const url of [
        'https://ha.example:8443/app',
        'https://ha.example.attacker.example/app',
        'https://ha.example@attacker.example/app',
      ]) {
        assert.equal(stripOrigin(url), url)
      }
    })

    void it('never turns a path into a reference to another host', (t) => {
      onPage(t, 'https://ha.example/lovelace')
      for (const url of [
        'https://ha.example//attacker.example/path',
        String.raw`https://ha.example/\attacker.example/path`,
        'https://ha.example/..//attacker.example/path',
      ]) {
        assert.equal(stripOrigin(url), url)
        assert.equal(extractAddonSlug(url), null)
      }
    })
  })

  void describe('isWithinPath', () => {
    const base = '/api/hassio_ingress/abc/'

    void it('accepts paths under the base', () => {
      for (const suffix of ['', 'ui', '?a=/../x', '#/../x', 'a/../b']) {
        assert.equal(isWithinPath(`${base}${suffix}`, base), true)
      }
    })

    void it('rejects paths that leave the base', () => {
      for (const suffix of [
        '../other/',
        '%2e%2e/other/',
        '.%2E/other/',
        String.raw`..\other/`,
        '.\t./other/',
      ]) {
        assert.equal(isWithinPath(`${base}${suffix}`, base), false)
      }
    })
  })

  void describe('extractAddonSlug', () => {
    void it('identifies direct addon slugs with hashes and core prefixes', () => {
      assert.deepEqual(extractAddonSlug('a0d7b954_nodered'), {
        addonSlug: 'a0d7b954_nodered',
        subpath: '',
      })

      assert.deepEqual(extractAddonSlug('core_ssh'), {
        addonSlug: 'core_ssh',
        subpath: '',
      })

      assert.deepEqual(extractAddonSlug('5c53de3b_esphome'), {
        addonSlug: '5c53de3b_esphome',
        subpath: '',
      })
    })

    void it('identifies direct addon slugs with leading slashes and subpaths', () => {
      const match = extractAddonSlug('/a0d7b954_nodered/ui/dashboard')
      assert.deepEqual(match, {
        addonSlug: 'a0d7b954_nodered',
        subpath: '/ui/dashboard',
      })
    })

    void it('resolves panel names and titles from Home Assistant panels mapping', () => {
      const panels = {
        custom_music: {
          component_name: 'hassio',
          title: 'Music Assistant',
          url_path: 'd5369777_music_assistant',
        },
        esphome: {config: {addon: '5c53de3b_esphome'}},
        nodered: {config: {addon: 'a0d7b954_nodered'}},
        zigbee2mqtt: {config: {addon: '7be23e32_zigbee2mqtt'}},
      }

      assert.deepEqual(extractAddonSlug('/nodered', panels), {
        addonSlug: 'a0d7b954_nodered',
        subpath: '',
      })

      assert.deepEqual(extractAddonSlug('/esphome/devices', panels), {
        addonSlug: '5c53de3b_esphome',
        subpath: '/devices',
      })

      assert.deepEqual(extractAddonSlug('/zigbee2mqtt/#/map', panels), {
        addonSlug: '7be23e32_zigbee2mqtt',
        subpath: '/#/map',
      })

      assert.deepEqual(extractAddonSlug('/custom_music', panels), {
        addonSlug: 'd5369777_music_assistant',
        subpath: '',
      })

      assert.deepEqual(extractAddonSlug('/Music Assistant', panels), {
        addonSlug: 'd5369777_music_assistant',
        subpath: '',
      })
    })

    void it('identifies direct addon slugs with query strings or fragments', () => {
      assert.deepEqual(extractAddonSlug('a0d7b954_nodered?theme=dark'), {
        addonSlug: 'a0d7b954_nodered',
        subpath: '?theme=dark',
      })
      assert.deepEqual(extractAddonSlug('/5c53de3b_esphome#logs'), {
        addonSlug: '5c53de3b_esphome',
        subpath: '#logs',
      })
    })

    void it('returns null for direct ingress paths (handled separately)', () => {
      assert.equal(
        extractAddonSlug('/api/hassio_ingress/abc123xyz_token/'),
        null,
      )
    })

    void it('returns null for external URLs and non-addon paths without panels', () => {
      assert.equal(extractAddonSlug('https://example.com'), null)
      assert.equal(extractAddonSlug('http://192.168.1.50:8080'), null)
      assert.equal(extractAddonSlug('//cdn.example.com/app'), null)
      assert.equal(extractAddonSlug('/lovelace/overview'), null)
    })
  })

  void describe('isSafeFrameUrl', () => {
    void it('allows http, https, and relative URLs', () => {
      assert.equal(isSafeFrameUrl('https://example.com/app'), true)
      assert.equal(isSafeFrameUrl('http://example.com'), true)
      assert.equal(isSafeFrameUrl('/api/hassio_ingress/abc/'), true)
      assert.equal(isSafeFrameUrl('//cdn.example.com/app'), true)
    })

    void it('rejects script-capable and other schemes', () => {
      // Built at runtime so the no-script-url lint rule does not flag the test
      const scriptScheme = ['java', 'script:'].join('')
      assert.equal(isSafeFrameUrl(`${scriptScheme}alert(1)`), false)
      assert.equal(isSafeFrameUrl('  JavaScript:alert(1)'), false)
      assert.equal(isSafeFrameUrl('java\tscript:alert(1)'), false)
      assert.equal(isSafeFrameUrl('data:text/html,<script>1</script>'), false)
      assert.equal(isSafeFrameUrl('blob:https://example.com/x'), false)
    })
  })

  void describe('resolveIngressPath', () => {
    void it('normalizes same-host ingress URLs', () => {
      for (const url of [
        '/api/hassio_ingress/abc/?a=1#b',
        '/x/../api/hassio_ingress/abc/?a=1#b',
        '//localhost/api/hassio_ingress/abc/?a=1#b',
      ]) {
        assert.equal(resolveIngressPath(url), '/api/hassio_ingress/abc/?a=1#b')
      }
    })

    void it('returns null for other URLs', () => {
      assert.equal(resolveIngressPath('/5c53de3b_esphome'), null)
      assert.equal(resolveIngressPath('/api/hassio_ingress/../states'), null)
      assert.equal(
        resolveIngressPath('https://example.com/api/hassio_ingress/abc/'),
        null,
      )
      assert.equal(resolveIngressPath('http://['), null)
    })
  })

  void describe('isMixedContentUrl', () => {
    void it('flags http URLs when the page is served over https', () => {
      assert.equal(
        isMixedContentUrl(
          'http://192.168.1.10:8080',
          'https://ha.example.com/lovelace',
        ),
        true,
      )
      assert.equal(
        isMixedContentUrl(
          'https://other.example.com',
          'https://ha.example.com/lovelace',
        ),
        false,
      )
      assert.equal(
        isMixedContentUrl(
          '/api/hassio_ingress/abc/',
          'https://ha.example.com/lovelace',
        ),
        false,
      )
      assert.equal(
        isMixedContentUrl(
          'http://192.168.1.10:8080',
          'http://homeassistant.local:8123/lovelace',
        ),
        false,
      )
    })
  })

  void describe('safeCssValue', () => {
    void it('keeps ordinary CSS values', () => {
      assert.equal(safeCssValue('500px', '1px'), '500px')
      assert.equal(
        safeCssValue('calc(100dvh - var(--header-height, 64px))', '1px'),
        'calc(100dvh - var(--header-height, 64px))',
      )
    })

    void it('falls back when the value could escape the declaration', () => {
      assert.equal(safeCssValue('1px; } * { color: red', '1px'), '1px')
      assert.equal(safeCssValue('</style><img src=x>', '1px'), '1px')
      assert.equal(safeCssValue('1px"', '1px'), '1px')
    })
  })
})
