# OAuth 回调改由插件自持回环监听器（根因修复）

Status: 已实施 · 2026-12-13 · 基线 v0.5.0（HEAD `7092534`）· 交付 v0.5.1

## 1. 症状

面板「网页授权」完成后，浏览器停留在回调地址并显示纯文本：

- 首次（服务商 302/脚本跳转过来）：`forbidden`
- 在该页按一次回车（同源刷新）：`unauthorized`

两种文本都不是插件写的——插件路由从未被执行。

## 2. 根因：回调被宿主的 Web 准入层挡在插件之外

驳回发生在 `@deepseek-ai/dsh-host-webserver` 把请求交给插件之前，两道门都在宿主的 `authorize` 钩子里：

1. **跨站导航**。sub2api 授权页用 `window.location.assign(result.redirect_uri)` 发起导航（`frontend/src/views/oauth/AuthorizeView.vue:116`），发起方是服务商 origin，浏览器因此给回调请求打 `Sec-Fetch-Site: cross-site`。`@deepseek-ai/dsh-client-connection/lib/index.js:248`（`isTrustedApiRequest`）对 `cross-site` 直接 `return false`，`@deepseek-ai/dsh-host-webserver/lib/index.js:501-506` 把拒绝渲染成裸文本 `forbidden`。
2. **会话 cookie**。宿主路由默认 `auth: 'required'`，会话 cookie 是 `HttpOnly; SameSite=Strict`（`dsh-host-authentication-token/lib/index.js:128`、`dsh-client-remote-connection/lib/index.js:354`）。跨站导航永远不带它，于是同源刷新变成 `unauthorized`（401）。

插件无法给自己开锁：`@deepseek-ai/dsh-host-webserver/src/index.ts:52-58` 的 `WebRoute` 只有 `kind`/`path`/`handler`，没有 auth 或跨站字段；也没有“警告模式”。这条规则在 0.2.0-rc.2 / 0.2.2-rc.5 / 0.3.0-rc.1 都在（`lib/index.js:211` / `:246` / `:248`），不是 0.3.0 引入的回归。

结论：**任何浏览器重定向形式的 OAuth 回调都不能落在宿主的 Web 服务器上**，无论路径、origin 还是 `authPolicy` 怎么配。

## 3. 修复：回调落在插件自己开的回环端口

授权重定向本来就是 RFC 8252（OAuth 2.0 for Native Apps）描述的回环重定向，而 sub2api 的回环校验恰好允许端口任意、路径必须已登记——`backend/internal/service/oauth_provider_service.go:375-405` `validRedirectURI`：`127.0.0.1`/`::1` 的 http(s) URI 只把 path 收进白名单，随后比对 `u.Path`；其自身的 live 用例就是 `http://127.0.0.1:19387/plugins/dsh-sub2api-sync/oauth/callback`（`oauth_provider_live_test.go:40`）。

因此 `oauth/start` 不再把宿主 origin 交给服务商，而是：

1. 用 `resolveCallbackOrigin` 得到本次尝试的本意 origin（仍是配置覆盖 > 浏览器 origin > 请求 Host，并保持回环守卫）；
2. 若是回环形式（`isLoopbackRedirectUri`），启动插件自持的监听器 `createCallbackListener`（`src/callback-listener.ts`），把 `http://127.0.0.1:<OS 分配端口>/plugins/dsh-sub2api-sync/oauth/callback` 作为 `redirect_uri`，端口随尝试变化、路径不变；
3. 非回环（`oauthCallbackOrigin` 覆盖、反代/LAN 入口）仍走宿主路由，保持原行为。

监听器的边界（都是刻意的）：

- 只绑 `127.0.0.1`，`listen(0)` 由内核分配端口，`unref()` 不握住宿主进程退出；
- 只接受 GET；`Host` 必须是 `127.0.0.1:<port>` 或 `localhost:<port>`，否则 403 `forbidden`（DNS rebinding 围栏）；路径不匹配 404；
- 响应带 `Cache-Control: no-store`、`X-Content-Type-Options: nosniff`、`Referrer-Policy: no-referrer`；
- 空闲 `OAUTH_ATTEMPT_TTL_MS + 60s`（11 分钟）自动关停，与尝试的存活期同量级；下一次授权再开一个新端口；插件卸载时 `ctx.effect` 负责 `dispose()`；
- 页面仍是原来的 `callbackPageHtml`：自包含、无外链，桌面通道照旧 800ms 后 iframe `dsh://open` 把客户端拉回前台。

安全性与原来等价：回调不携带任何凭据，绑定靠一次性的 `state`（`OAuthAttemptStore.takeByState` 取走即失效）+ PKCE verifier，都只在本进程内存里。

## 4. 证据（真机，DSH 0.2.3-alpha.4 + 本插件构建）

隔离 `DSH_HOME`，配一个假服务商（RFC 8414 文档 + token 端点）后：

| 观察点 | 结果 |
| --- | --- |
| `oauth/start` 返回的 `redirect_uri` | `http://127.0.0.1:43099/plugins/dsh-sub2api-sync/oauth/callback`（GUI 在 44883，端口不同） |
| 以 `Sec-Fetch-Site: cross-site` 请求该回调 | 200，`text/html`，标题 `授权成功`，`Cache-Control: no-store` |
| 同一次尝试的 `oauth/status` | `{"signedIn":true,"kind":"oauth"}` |
| 同样的跨站请求打到宿主路由 | 403（即修复前的现象） |
| `pnpm check` | 365 测试全绿（新增 8 个 listener 用例），构建 + d.ts 校验通过 |

## 5. 未覆盖与后续

- **远程浏览器（LAN/域名反代）**：浏览器不在本机时连不到 `127.0.0.1`，仍落宿主路由并被跨站规则拒绝；sub2api 对非回环 `redirect_uri` 要求逐字节登记，所以这条路只能靠“把回调地址粘回面板”的兜底（GUI 同源 fetch 完成交换），本次未做。
- 若有部署把回调登记成别的 path，监听器会 404——此时应改 `oauthCallbackOrigin` 或该登记项，而不是放宽监听器。
