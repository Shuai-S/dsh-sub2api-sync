/**
 * sub2api sync plugin — host half.
 *
 * rev.4: the panel is the single source of groups. Login channels are
 * password(+2FA) / OAuth (OAuth routes deferred until the sub2api
 * side lands); configuration reads/writes ride the platform settings seam
 * (`configForms` in the browser), so the host routes carry only actions,
 * secrets, and state projection.
 *
 * The settings section needs no registration since dsh 0.1.7: the `Config`
 * export is auto-projected into the settings page, and every field arrives
 * here as a live volatile cell (`ResolvedSub2apiSyncConfig`), so the entry's
 * resolved config is the authoritative source — the loader swaps cell values
 * in place on each form write and announces them via `loader/volatile-update`.
 *
 * @module sub2api-sync
 */

import type { Context } from '@deepseek-ai/cordis'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import type {} from '@deepseek-ai/dsh-credentials'
import type {} from '@deepseek-ai/dsh-settings'
import { readConfig, validateConfig, type ResolvedSub2apiSyncConfig, type Sub2apiSyncConfig } from './config.ts'
import { Sub2apiSyncEngine, OWN_NS, PI_AI_NS, createSyncReportStore } from './engine.ts'
import { modelIndexForSync, refreshModelIndex } from './enrich.ts'
import { createInstanceProbe } from './icon.ts'
import {
  OAuthAttemptStore,
  buildAuthorizeUrl,
  callbackPageHtml,
  createPkcePair,
  discoverOAuthEndpoints,
  ensureAuthorizeAccepted,
  exchangeAuthorizationCode,
  isLoopbackRedirectUri,
  oauthScopesFor,
  resetDiscoveryCache,
  resolveCallbackOrigin,
} from './oauth.ts'
import { PanelGateway, panelPasswordRef } from './panel.ts'
import { registerDshGo } from './dshgo.ts'
import { createCallbackListener } from './callback-listener.ts'
import {
  ROUTES,
  callbackLangOf,
  describeOwnedRoutes,
  registerRoutes,
  type GroupsView,
  type LoginResponse,
  type KeysListPage,
  type PanelKeyMeta,
  type RouteDeps,
  type StatusRoute,
} from './routes.ts'
import { routeKeyRef, routeForKey, panelTokenRef, panelRefreshRef, oauthTokenRef, oauthRefreshRef, isOwnedRoute, mutateWithRetry, NATIVE_PANEL_PASSWORD_REF } from './types.ts'
import type { SettingsPathOp } from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Events {
    /**
     * Mirrors `@deepseek-ai/cordis-plugin-loader`'s declaration (not a
     * dependency here): the loader announces an in-place volatile config
     * commit for this plugin's entry with the changed field paths.
     */
    'loader/volatile-update'(paths: readonly (readonly string[])[]): void
  }
}

export { Config, validateConfig, DEFAULT_PROVIDER_NAME_TEMPLATE } from './config.ts'
// The config types ride the root export because a consumer that reads this
// plugin's resolved config needs to name it: exporting only `Config` leaves
// Parameters<typeof apply>[1] as the only handle on the resolved shape.
export type { ResolvedSub2apiSyncConfig, Sub2apiSyncConfig, LiveField, RetryPolicyOverride } from './config.ts'
export { Sub2apiSyncEngine, Sub2apiSyncError, OWN_NS, PI_AI_NS } from './engine.ts'
export { PanelClient, PanelGateway, PanelError } from './panel.ts'
export { buildProviderProfile, baseURLForProtocol, protocolForPlatform, guessPlatformFromModels, renderProviderName, SUB2API_RETRY_POLICY } from './protocols.ts'
export {
  API_PROTOCOLS,
  PLATFORMS,
  instanceKey,
  isOwnedRoute,
  routeForKey,
  routeKeyRef,
  legacyKeyRef,
  legacyKeyIdOfRoute,
  panelTokenRef,
  panelRefreshRef,
  oauthTokenRef,
  oauthRefreshRef,
  panelPasswordRef,
  parseGroupId,
} from './types.ts'
export { ROUTES, trustedRequest, callbackLangOf } from './routes.ts'
export {
  OAUTH_CALLBACK_PATH,
  OAUTH_CLIENT_ID,
  OAuthAttemptStore,
  OAuthError,
  buildAuthorizeUrl,
  callbackPageHtml,
  createPkcePair,
  discoverOAuthEndpoints,
  ensureAuthorizeAccepted,
  exchangeAuthorizationCode,
  isLoopbackRedirectUri,
  loopbackCallbackOrigin,
  oauthScopesFor,
  probeAuthorize,
  refreshAccessToken,
  resetAuthorizeProbeCache,
  revokeToken,
  type AuthorizeGuardInput,
  type AuthorizeRejection,
  type CallbackLang,
} from './oauth.ts'

export const name: string = 'sub2api-sync'
export const inject: string[] = ['settings', 'credentials']

export function apply(ctx: Context, config: ResolvedSub2apiSyncConfig): void {
  // The authoritative section source: the entry's resolved config itself.
  // Every field arrives as a live volatile cell; folding it per call always
  // reads the current values the settings page (or the profile document)
  // last wrote.
  const source = (): Sub2apiSyncConfig => readConfig(config)

  // Cross-field constraints the schema cannot express. There is no write-site
  // validate hook any more: the write persists first, the loader then commits
  // the volatile cells and announces them, and an invalid value fails loudly
  // here and at every sync instead of silently stranding the plugin.
  const judge = (): void => {
    try {
      validateConfig(source())
    } catch (error) {
      ctx.logger.error(error)
    }
  }
  judge()

  /** Conflict-retried write into the llm-pi-ai section (purge path mirrors
   * the engine's conflict policy without touching its queue). */
  const mutatePiAi = (ops: SettingsPathOp[]): Promise<void> =>
    mutateWithRetry(ctx.settings, PI_AI_NS, () => ops, {
      missingError: 'sub2api-sync: llm-pi-ai 设置条目未注册',
    })

  const credentials = {
    resolve: (ref: string) => ctx.credentials.resolve(credentialRef(ref)),
    set: (ref: string, value: string) => ctx.credentials.set(credentialRef(ref), value),
    unset: (ref: string) => ctx.credentials.unset(credentialRef(ref)),
  }

  // The last accepted sync report. Part of the visible sync state: purged
  // together with the routes/credentials, so a signed-out card never keeps
  // advertising a sync whose providers are already gone.
  const reports = createSyncReportStore()

  /**
   * Purge this plugin's sync state: every owned provider route leaves the
   * llm-pi-ai section and its relay-key credential is dropped. Logout,
   * definitive auth loss, and instance switches all funnel here.
   */
  const purgeSyncState = async (): Promise<void> => {
    reports.clear()
    const section = ctx.settings.describe().find((descriptor) => descriptor.ns === PI_AI_NS)?.value
    const routes = describeOwnedRoutes(section).map((route) => route.route)
    if (routes.length > 0) {
      await mutatePiAi(routes.map((route) => ({ op: 'unset', path: ['providers', route] }) as SettingsPathOp))
    }
    for (const route of routes) {
      await credentials.unset(routeKeyRef(route)).catch(() => undefined)
    }
    // The route → key id map describes purged routes only.
    await mutateOwn([{ op: 'unset', path: ['routeKeyIds'] } as SettingsPathOp]).catch(() => undefined)
  }

  /** Drop one instance's unreachable panel secrets (token/refresh/OAuth pair). */
  const dropInstanceSecrets = async (baseURL: string): Promise<void> => {
    for (const ref of [panelTokenRef(baseURL), panelRefreshRef(baseURL), oauthTokenRef(baseURL), oauthRefreshRef(baseURL)]) {
      await credentials.unset(ref).catch(() => undefined)
    }
  }

  // The gateway re-reads baseURL per call: the card may edit the instance
  // address between operations.
  //
  // Auth loss is NOT a reason to destroy configuration any more: the provider
  // routes are plain settings that keep working on their relay keys, and a
  // refresh hiccup (rotating tokens + concurrent callers) used to wipe every
  // synced route because one 401 went unresolved. Re-authorizing restores the
  // session; an explicit logout still purges (see deps.logout), and an
  // instance switch still purges via resetSync. The only thing dropped here is
  // the in-memory report, which describes a session that no longer exists.
  const gateway = new PanelGateway({
    baseURL: () => source().baseURL?.trim() ?? '',
    credentials,
    onAuthLost: () => {
      reports.clear()
      ctx.logger.warn('sub2api-sync: 面板授权已失效（路由与凭据保留）——重新登录/授权即可继续同步')
    },
  })
  const engine = new Sub2apiSyncEngine({
    settings: ctx.settings,
    credentials,
    gateway,
    siteName: () => instanceProbe.siteName(instance()),
    // Metadata comes from cache/snapshot; the 6.9 MB catalog refreshes off the
    // sync's critical path (see `modelIndexForSync`). Before this wiring the
    // download sat in front of every cold sync.
    loadModelIndex: (options) => modelIndexForSync(options),
  })

  // Warm the models.dev catalog the moment the instance is configured: the
  // refresh runs OFF the sync path, so the user's first sync (seconds later,
  // realistically) already reads the fresh catalog instead of the bundled
  // snapshot. Gated on a configured baseURL — an install that never syncs
  // never downloads. `refreshModelIndex` is single-flight and cache-aware, so
  // repeated calls (config writes, timer ticks) cost nothing.
  if ((source().baseURL ?? '').trim().length > 0 && source().enrichModelMeta !== false) {
    void refreshModelIndex().catch(() => undefined)
  }

  // The first login leg's typed password, held across the 2FA leg. The panel
  // only proves it correct once the FULL login completes, so persistence is
  // deferred until then — storing it up front would save a wrong guess and
  // poison every later password-less login with it.
  let pendingTypedPassword: string | undefined

  /** Conflict-retried write into this plugin's own section (best effort). */
  const mutateOwn = (ops: SettingsPathOp[]): Promise<void> =>
    mutateWithRetry(ctx.settings, OWN_NS, () => ops, {
      missingError: 'sub2api-sync: 自身 settings 命名空间未注册',
    })

  const instance = (): string => source().baseURL?.trim() ?? ''

  // Instance icon + site-name probe (cached per instance in the closure).
  const instanceProbe = createInstanceProbe()

  /** Warm the site-name cache at auth events. The first sync right after a
   * login/authorization renders `{siteName}` — a cold probe there would
   * brand the providers with the `sub2api` fallback name. Fire-and-forget:
   * the probe's own negative-TTL window bounds any retry fetching. */
  const warmProbe = (): void => {
    const base = instance()
    if (/^https?:\/\//i.test(base)) void instanceProbe.siteName(base).catch(() => undefined)
  }

  // OAuth web channel (C2): attempts live in host memory only — the PKCE
  // verifier never leaves this process, and `state` is single-use.
  const oauthAttempts = new OAuthAttemptStore()

  /**
   * The redirect lands here, not on the Host's web server.
   *
   * The Host's admission layer rejects the provider's return trip twice over:
   * a cross-site navigation is answered with a bare `forbidden` before any
   * plugin code runs, and a same-site one still needs a `SameSite=Strict`
   * session cookie (401 without). Neither gate is openable from a plugin
   * (`WebRoute` has no auth or cross-site field), so the callback is served by
   * a listener this plugin owns on 127.0.0.1 — the port is free to vary
   * because RFC 8252 §7.3 pins only the path. The Host route stays registered
   * as the fallback for a `oauthCallbackOrigin` override (reverse proxy / LAN
   * entrance), where the browser never talks to loopback.
   */
  const callbackListener = createCallbackListener({
    path: ROUTES.oauthCallback,
    handle: async (query, acceptLanguage) => {
      const answer = await deps.oauthCallback(query, callbackLangOf(acceptLanguage))
      return answer.html
    },
  })

  ctx.effect(() => () => { void callbackListener.dispose() })

  const deps: RouteDeps = {
    instance,
    authState: () => gateway.authState(source().email),
    login: async (email, password): Promise<LoginResponse> => {
      const typed = password !== undefined && password.length > 0 ? password : undefined
      // Resolution order: the typed password wins; then the per-instance ref
      // the gateway persisted on earlier proven logins; then the fixed
      // dsh-Go native slot (password set from the phone's settings page).
      let pwd =
        typed ??
        (await credentials.resolve(panelPasswordRef(instance())))?.value ??
        (await credentials.resolve(NATIVE_PANEL_PASSWORD_REF))?.value
      if (pwd === undefined || pwd.length === 0) {
        throw new Error('请输入面板密码（首次登录后密码会保存到凭据存储，之后可免输入）')
      }
      await mutateOwn([{ op: 'set', path: ['email'], value: email }]).catch(() => undefined)
      const outcome = await gateway.login(email, pwd)
      // The panel is proven reachable: warm the site-name cache while the
      // user is still on the sign-in dialog, before the first sync.
      warmProbe()
      if (outcome.kind === '2fa') {
        // First leg accepted the pair provisionally; the password persists
        // only after the second leg completes (see login2FA below).
        pendingTypedPassword = typed
        return { ok: true, kind: '2fa', requires2FA: true }
      }
      // 'ok' (and the defensive 'captcha' shape — the client throws instead):
      // the panel answered. Only now may the typed password land in the
      // credential store, so a failed attempt never leaves a wrong value behind.
      if (outcome.kind === 'ok' && typed !== undefined) {
        await credentials.set(panelPasswordRef(instance()), typed).catch(() => undefined)
      }
      pendingTypedPassword = undefined
      return { ok: true, kind: 'ok' }
    },
    login2FA: async (code) => {
      await gateway.login2FA(code)
      // The two-leg login just completed: warm the site-name cache before
      // the card's first sync.
      warmProbe()
      // The first leg's typed password is proven correct — persist it for
      // the later password-less logins.
      if (pendingTypedPassword !== undefined) {
        await credentials.set(panelPasswordRef(instance()), pendingTypedPassword).catch(() => undefined)
        pendingTypedPassword = undefined
      }
    },
    logout: async () => {
      await gateway.logout()
      // Logout policy: the site's sync state (provider routes + relay key
      // credentials) goes with the session.
      await purgeSyncState().catch(() => undefined)
    },
    listGroups: async (): Promise<GroupsView[]> => {
      const groups = await gateway.use((panel, token) => panel.listAvailableGroups(token))
      return groups.map((group) => ({
        id: group.id,
        name: group.name,
        platform: group.platform,
        status: group.status,
        rateMultiplier: group.rateMultiplier,
        isExclusive: group.isExclusive,
        claudeCodeOnly: group.claudeCodeOnly,
      }))
    },
    sync: async (keyIds?: number[], scope?: 'selection' | 'registered') => {
      const report = await engine.sync(source(), keyIds, scope ?? 'selection')
      reports.record(report)
      return report
    },
    lastReport: () => reports.report(),
    lastReportAt: () => reports.at(),
    listKeys: async (page, pageSize, search): Promise<KeysListPage> => {
      const result = await gateway.use((panel, token) => panel.listKeys(token, {
        page,
        pageSize,
        ...(search !== undefined && search.length > 0 ? { search } : {}),
      }))
      return {
        keys: result.items.map((key) => ({
          id: key.id,
          name: key.name,
          groupId: key.groupId,
          ...(key.status !== undefined ? { status: key.status } : {}),
        })),
        total: result.total,
        pages: result.pages,
      }
    },
    createKey: async (input): Promise<PanelKeyMeta> => {
      const config = source()
      const key = await gateway.use((panel, token) => panel.createKey(token, {
        name: input.name,
        groupId: input.groupId,
        ...(config.keyQuota !== undefined ? { quota: config.keyQuota } : {}),
        ...(config.keyExpiresInDays !== undefined ? { expiresinDays: config.keyExpiresInDays } : {}),
      }))
      // The create response carries the one-time plaintext: park it in the
      // credential store immediately so sync never needs the reveal round
      // trip for keys created in this session. The ref derives from the
      // route (instance + key id), matching the engine's resolve chain.
      const baseURL = config.baseURL?.trim() ?? ''
      if (key.key !== undefined && key.key.length > 0 && !key.key.includes('****') && /^https?:\/\//i.test(baseURL)) {
        await credentials.set(routeKeyRef(routeForKey(baseURL, key.id)), key.key).catch(() => undefined)
      }
      return {
        id: key.id,
        name: key.name,
        groupId: key.groupId,
        ...(key.status !== undefined ? { status: key.status } : {}),
      }
    },
    isSyncRunning: () => engine.isRunning(),
    syncProgress: () => engine.progress(),
    icon: () => instanceProbe.icon(instance()),
    siteName: () => instanceProbe.siteName(instance()),
    // The header account is cosmetic, but failures propagate: the route layer
    // catches and answers `{ok, error}` so the card's console names the cause.
    account: () => gateway.use((panel, token) => panel.getProfile(token)),
    resetSync: async (previousBaseURL?: string) => {
      await purgeSyncState()
      if (previousBaseURL !== undefined && previousBaseURL.trim().length > 0) {
        await dropInstanceSecrets(previousBaseURL)
      }
    },
    removeSyncedKey: async (keyId) => {
      const baseURL = instance()
      if (!/^https?:\/\//i.test(baseURL)) {
        throw new Error('sub2api-sync: baseURL 未配置或不是 http(s) 地址')
      }
      // The report entry is the authority on which route the engine actually
      // wrote (a pre-rev.5 legacy key still lives at its digit route); the
      // recomputed slug is only the fallback for a report-less removal.
      const entry = reports.report()?.entries.find((candidate) => candidate.keyId === keyId && candidate.invalid !== true)
      const route = entry?.route ?? routeForKey(baseURL, keyId)
      if (!isOwnedRoute(route)) {
        throw new Error(`sub2api-sync: 路由 ${route} 不在本插件的所有权边界内`)
      }
      await mutatePiAi([{ op: 'unset', path: ['providers', route] }])
      await credentials.unset(routeKeyRef(route)).catch(() => undefined)
      // The route leaves the engine's route → key id map too.
      await mutateOwn([{ op: 'unset', path: ['routeKeyIds', route] } as SettingsPathOp]).catch(() => undefined)
      // The report stops advertising the removed provider — same shape a
      // sync that dropped the key would have produced.
      const current = reports.report()
      if (current !== undefined && current.entries.some((candidate) => candidate.route === route)) {
        reports.record({
          ...current,
          entries: current.entries.filter((candidate) => candidate.route !== route),
          removed: [...current.removed, route],
          writes: current.writes + 1,
        })
      }
    },
    ownedRoutes: (): StatusRoute[] => {
      // The settings surface has no `get(ns)`: read the llm-pi-ai entry's
      // live value through describe() (same-process caller, no redaction).
      const descriptors = ctx.settings.describe()
      const routes = describeOwnedRoutes(descriptors.find((descriptor) => descriptor.ns === PI_AI_NS)?.value)
      // Annotate each route with its panel key id (engine's route → id map)
      // so the card can remove it without a panel round trip.
      const map = (descriptors.find((descriptor) => descriptor.ns === OWN_NS)?.value as { routeKeyIds?: Record<string, number> } | undefined)?.routeKeyIds ?? {}
      return routes.map((route) => (map[route.route] !== undefined ? { ...route, keyId: map[route.route] } : route))
    },
    allowRemote: () => source().allowRemoteActions === true,
    oauthProbe: async (address: string) => {
      // Host-side discovery probe for the sign-in dialog's channel
      // auto-detection (the browser cannot fetch the instance cross-origin).
      try {
        await discoverOAuthEndpoints(address)
        return true
      } catch {
        // A failed probe must not poison the 5-minute negative discovery
        // cache: the user may fix a typo on the next keystroke, and the real
        // oauthStart must retry fresh.
        resetDiscoveryCache()
        return false
      }
    },
    oauthStart: async (requestOrigin, clientOrigin, pullApp) => {
      const instanceValue = instance()
      if (!/^https?:\/\//i.test(instanceValue)) {
        throw new Error('请先填写 sub2api 实例地址，再发起网页授权')
      }
      // Layered resolution: config override > the browser's own declared
      // origin > the request's Host-derived origin (strict loopback). The
      // middle layer is what makes OAuth work through entry points the Host
      // header cannot see (rewriting reverse proxies, LAN IP access).
      const override = source().oauthCallbackOrigin
      const resolved = resolveCallbackOrigin({ requestOrigin, clientOrigin, override })
      // A loopback redirect is served by this plugin's own listener, so the
      // Host's admission layer never sees the provider's cross-site return
      // trip. The registered path is preserved: only the authority moves, which
      // is exactly what RFC 8252 allows for a loopback client. An explicit
      // oauthCallbackOrigin is a deliberate "use exactly this URL" statement
      // (it may name a provider that pins the port), so it is never rewritten;
      // a non-loopback entrance keeps the Host route as before.
      const useListener = (override === undefined || override.trim().length === 0) && isLoopbackRedirectUri(resolved)
      const redirectUri = !useListener
        ? resolved
        : await callbackListener.ensure()
          .then((origin) => `${origin}${ROUTES.oauthCallback}`)
          .catch((error: unknown) => {
            ctx.logger.warn(`sub2api-sync: 回调监听器启动失败，回退到宿主路由（可能被宿主的跨站准入拒绝）：${error instanceof Error ? error.message : String(error)}`)
            return resolved
          })
      const endpoints = await discoverOAuthEndpoints(instanceValue)
      const { verifier, challenge } = await createPkcePair()
      const scope = oauthScopesFor(source().deleteOrphanKeys)
      // The provider refuses an unregistered callback *before* its consent
      // page; catch that here so the dialog shows why instead of polling a
      // grant that can never arrive (the refusal itself has nowhere to land —
      // RFC 6749 §4.1.2.1 forbids redirecting to an untrusted redirect_uri).
      await ensureAuthorizeAccepted({ instance: instanceValue, endpoints, redirectUri, scope, challenge })
      const attempt = oauthAttempts.create({ verifier, redirectUri, scope, pullApp: pullApp === true })
      const authorizeUrl = buildAuthorizeUrl(endpoints, {
        redirectUri,
        scope: attempt.scope,
        state: attempt.state,
        challenge,
      })
      return { attemptId: attempt.id, authorizeUrl }
    },
    oauthCallback: async (query, lang = 'zh') => {
      const state = query.get('state') ?? ''
      const attempt = state.length > 0 ? oauthAttempts.takeByState(state) : undefined
      if (attempt === undefined) {
        return { html: callbackPageHtml('failure', '授权请求不存在、已过期或已被使用——请回到应用重新发起网页授权', lang) }
      }
      const providerError = query.get('error')
      if (providerError !== null && providerError.length > 0) {
        const description = query.get('error_description') ?? ''
        oauthAttempts.settle(attempt.id, 'failed', providerError)
        return { html: callbackPageHtml('failure', `授权被拒绝（${providerError}）${description.length > 0 ? `：${description}` : ''}`, lang) }
      }
      const code = query.get('code') ?? ''
      if (code.length === 0) {
        oauthAttempts.settle(attempt.id, 'failed', '回调缺少授权码')
        return { html: callbackPageHtml('failure', '授权回调缺少授权码（code）——请回到应用重新发起', lang) }
      }
      try {
        const endpoints = await discoverOAuthEndpoints(instance())
        // Final leg: verifier + exact redirect_uri ride again; the provider
        // answers a rotating access+refresh pair which never touches a URL.
        const pair = await exchangeAuthorizationCode(endpoints, {
          code,
          redirectUri: attempt.redirectUri,
          verifier: attempt.verifier,
        })
        await gateway.storeOAuthTokens(pair)
        oauthAttempts.settle(attempt.id, 'completed')
        // The web channel just proved the instance reachable: warm the
        // site-name cache before the user's first sync.
        warmProbe()
        // Success copy mirrors the official landing page verbatim; the
        // dynamic failure details stay as the provider/host produced them.
        // The desktop-channel copy mentions the app pull-back; a plain
        // browser GUI just tells the user to close the tab.
        const successMessage = attempt.pullApp
          ? (lang === 'en'
            ? 'You can close this page and return to the desktop app to continue.'
            : '你可以关闭此页面，返回桌面端继续工作。')
          : (lang === 'en'
            ? 'Authorization complete. You can close this page now.'
            : '授权成功，你可以关闭此页面。')
        return { html: callbackPageHtml('success', successMessage, lang, attempt.pullApp) }
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : String(cause)
        oauthAttempts.settle(attempt.id, 'failed', message)
        return { html: callbackPageHtml('failure', message, lang) }
      }
    },
    oauthStatus: async (attemptId) => {
      // The dialog polls while the user authorizes: each poll keeps the
      // site-name cache warm, so the post-authorization sync starts hot.
      warmProbe()
      const attempt = attemptId !== undefined ? oauthAttempts.peek(attemptId) : undefined
      const email = source().email
      return {
        ok: true,
        attempt,
        auth: await gateway.authState(email),
      }
    },
    oauthCancel: async (attemptId) => {
      oauthAttempts.cancel(attemptId)
    },
  }

  registerRoutes(ctx, deps)

  // dsh-Go native surfaces (panel + strip): inert without the bridge.
  registerDshGo(ctx, deps, { email: () => source().email })

  // Scheduled resync: armed from config, re-armed on every volatile commit.
  // The engine queue dedupes against explicit syncs (`isRunning` check).
  let timer: ReturnType<typeof setInterval> | undefined
  let armedFor: number | undefined
  const disarm = (): void => {
    if (timer !== undefined) clearInterval(timer)
    timer = undefined
    armedFor = undefined
  }
  const arm = (): void => {
    const interval = source().syncIntervalMs
    if (interval === undefined || interval < 60_000) {
      disarm()
      return
    }
    if (armedFor === interval) return
    disarm()
    timer = setInterval(() => {
      if (engine.isRunning()) return
      void engine.sync(source()).catch((error) => ctx.logger.error(error))
    }, interval)
    armedFor = interval
  }
  arm()
  ctx.on('loader/volatile-update', () => {
    judge()
    arm()
    // Turning enrichment on (or configuring the instance) late still warms the
    // catalog; the call is cache-aware and single-flight, so the common case —
    // a settings write while the cache is hot — is a resolved promise.
    if ((source().baseURL ?? '').trim().length > 0 && source().enrichModelMeta !== false) {
      void refreshModelIndex().catch(() => undefined)
    }
  })
  ctx.effect(() => () => disarm())

  /**
   * Self-heal: a host-side reload can land between a sync's commit and its
   * read-back, leaving "keys are selected but no routes exist" — the exact
   * state that used to require the user to notice and re-sync. One bounded
   * pass per activation repairs it. Only when SIGNED IN with a non-empty
   * selection: a deliberate logout or a cleared selection must never be
   * resurrected by a background write.
   */
  let healTimer: ReturnType<typeof setTimeout> | undefined
  const heal = (): void => {
    const selected = source().selectedKeys ?? []
    if (selected.length === 0 || engine.isRunning()) return
    const section = ctx.settings.describe().find((descriptor) => descriptor.ns === PI_AI_NS)?.value
    if (describeOwnedRoutes(section).length > 0) return
    void (async () => {
      const auth = await gateway.authState().catch(() => undefined)
      if (auth?.signedIn !== true) return
      ctx.logger.warn('sub2api-sync: 已勾选 key 但没有任何已同步路由——自动重新同步一次（修复宿主重载造成的丢失）')
      const report = await engine.sync(source())
      reports.record(report)
    })().catch((error: unknown) => { ctx.logger.error(error) })
  }
  healTimer = setTimeout(heal, 3_000)
  ctx.effect(() => () => { if (healTimer !== undefined) clearTimeout(healTimer) })
}
