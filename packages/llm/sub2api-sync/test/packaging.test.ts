import { readFileSync, existsSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
  dependencies?: Record<string, string>
  peerDependencies?: Record<string, string>
  peerDependenciesMeta?: Record<string, { optional?: boolean }>
  engines?: { node?: string; dsh?: string }
  files?: string[]
  icon?: string
}
const credentialsPackage = '@deepseek-ai/dsh-credentials'

/**
 * The lowest host this plugin is proven to work on. Declared as a floor only:
 * DSH's admission check is all-or-nothing (an unsatisfied `engines.dsh` skips
 * the whole bundle, so the plugin disappears from the UI instead of degrading),
 * which makes a range ceiling a hard kill switch rather than a safety net.
 */
const hostFloor = '>=0.2.0-rc.2'

describe('runtime package metadata', () => {
  /**
   * The host resolves a plugin's bare @deepseek-ai/dsh-* imports through the
   * names that plugin lists as peers: dsh-app-boot's profile-resolution
   * bootstrap reads the importing package's peerDependencies and redirects
   * those names to its own installation. A dependency would instead install a
   * second, stale copy beside the host's (0.4.0 shipped 0.2.0-rc.2 that way
   * while hosts had moved on), so the helper is taken from the host as an
   * optional peer — the same shape dsh-config-manager uses.
   */
  it('takes the credential helper from the host as an optional peer', () => {
    expect(manifest.peerDependencies?.[credentialsPackage]).toBe(hostFloor)
    expect(manifest.peerDependenciesMeta?.[credentialsPackage]?.optional).toBe(true)
    expect(manifest.dependencies?.[credentialsPackage]).toBeUndefined()
  })

  /**
   * `engines.dsh` decides compatibility alone: when it is present DSH ignores
   * the peer ranges for admission (dsh-app-boot: "an own `engines.dsh` range
   * decides alone and peerDependencies are ignored"). The floor is the only
   * thing the code actually needs; anything above it is a contract question and
   * is settled by evidence (host diff + live smoke), not by semver.
   */
  it('declares a host floor and deliberately no upper bound', () => {
    expect(manifest.engines?.dsh).toBe(hostFloor)
    expect(manifest.engines?.dsh).not.toContain('<')
  })

  /**
   * The peer ranges do not take part in admission while `engines.dsh` exists,
   * but they take over the moment it is removed. Any peer that disagrees with
   * the floor would then silently become the new gate.
   */
  it('keeps every host peer range identical to the floor', () => {
    const hostPeers = Object.keys(manifest.peerDependencies ?? {}).filter((name) =>
      name.startsWith('@deepseek-ai/dsh-'),
    )
    expect(hostPeers.length).toBeGreaterThan(0)
    for (const name of hostPeers) expect(manifest.peerDependencies?.[name]).toBe(hostFloor)
  })
})

/**
 * The host reads the detail page's document through the locale `meta.detail`
 * seam: the first locale file on the language chain that declares one wins,
 * and a declared file missing from the package fails the whole read (no
 * README fallback). These guards keep the declaration, the files whitelist,
 * and the shipped bytes in lockstep.
 */
describe('detail page packaging (official bundle-detail contract)', () => {
  it('declares meta.detail in both locales and ships the named documents', () => {
    expect(manifest.files).toContain('docs')
    for (const lang of ['zh', 'en'] as const) {
      const meta = JSON.parse(readFileSync(new URL(`../locale/${lang}.json`, import.meta.url), 'utf8')).meta
      expect(meta.detail, `locale/${lang}.json meta.detail`).toMatch(/^docs\/[\w.-]+\.md$/)
      const docPath = new URL(`../${meta.detail}`, import.meta.url)
      expect(existsSync(docPath), `${meta.detail} exists`).toBe(true)
      const doc = readFileSync(docPath, 'utf8')
      const image = doc.match(/\]\(([^)]+\.svg)\)/u)?.[1]
      expect(image, 'detail doc embeds the preview SVG').toBeDefined()
      expect(existsSync(new URL(`../docs/${image}`, import.meta.url)), 'preview SVG exists').toBe(true)
    }
  })

  it('declares the package icon and ships it on the files whitelist', () => {
    expect(manifest.icon).toBe('./icon.svg')
    expect(manifest.files).toContain('icon.svg')
    expect(existsSync(new URL('../icon.svg', import.meta.url))).toBe(true)
  })
})
