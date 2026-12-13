# DSH 版本兼容策略改造（0.3.0 适配 + 不再被版本门禁打死）

Status: P0 implemented in v0.5.0 · 2026-12-13 · 基线 v0.4.1（HEAD `0039eee`，`@mangoc/dsh-sub2api-sync`）

## 0. 摘要

三句话：

1. **0.3.0 没有破坏本插件**。0.3.0-rc.1 与 0.2.3-alpha.4 相比，插件用到契约的 12 个包 `src` 逐字相同（含 `dsh-credentials`、`dsh-host-webserver`、`dsh-client-locale`、`dsh-client-ui-settings`、`dsh-client-ui-slots`、`dsh-app-boot`、`dsh-package-manifest`、`dsh-web-app`、`cordis`），7 个槽名在 slot-catalog 中 diff 为 0 行。当前“不可用”的唯一原因是 `engines.dsh` 的上界 `>=0.2.0-rc.2 <0.3.0-0` 把 `0.3.0-rc.1` 判成不兼容（`0 < rc`，预发布族最小值）。
2. **版本上界不是安全网，是硬失效开关**。宿主只有一个判定点 `@deepseek-ai/dsh-app-boot/src/plugin-compatibility.ts`，`engines.dsh` 存在即单独决定准入、`peerDependencies` 全部忽略（`:57-61`）；结果只有“通过 / 整层跳过”两态，没有 warning 模式，也没有“降级加载”。插件 bundle 不兼容时宿主 stderr 打 `dsh: skipping profile bundle "dsh-sub2api-sync": …` 后**整个插件消失**（`profile.ts:801-807`），GUI 显示“未运行”。
3. **该被移到 CI 的不是版本号，而是契约回归检测**。0.4.1 的 [host-compat 决策记录](2026-11-26-host-compat-0.4.1.zh.md) 已经把“CI 宿主矩阵 + 宿主 next 哨兵”列为遗留项；本方案就是把它补上，并把 `engines.dsh` 从“上限闸门”降级为“已知最低可用线”。

落地顺序：**P0 改清单（半天，立即恢复 0.3.0-rc.1 可用）→ P1 运行时能力探测与显式降级（2–3 天）→ P2 CI 宿主矩阵 + next 哨兵 + 发布门（2–3 天）**。

**急着用、不想等发版**：现有 0.4.1 产物可以一行命令放行，已实测（§3.4 表）——`dsh plugin --profile web allow-version dsh-sub2api-sync@0.4.1 --dsh-version 0.3.0-rc.1 --accept-risk`，安装 exit 0、stderr 零行、`status` 200。这是官方豁免通道，不属于 hack。

**实施进度**：P0 已随 **v0.5.0** 发布——`engines.dsh` 与 6 条 peer 均改为 `>=0.2.0-rc.2`（无上限，覆盖 0.2.x 与整个 0.3.x，含 0.3.0-rc.1），README 双语兼容表与 `docs/development.md` 的清单规则同步更新。P1（能力探测与显式降级）与 P2（CI 宿主矩阵 + next 哨兵）尚未实施，仍按 §5 排期。

## 1. 现状与根因

### 1.1 门禁语义（唯一实现，0.3.0 未变）

| 维度 | 行为 | 位置 |
|---|---|---|
| runtime 版本来源 | `@deepseek-ai/dsh-app-boot/package.json` 的 `version`（与 `dsh --version` 同值） | `plugin-compatibility.ts:44-49` |
| 判定输入 | `engines.dsh` 存在则只它决定；`peerDependencies` 完全忽略 | `:57-61` |
| 匹配方式 | `semver.satisfies(runtime, range, { includePrerelease: true })` | `:51-53` |
| 空串/非法 range | 直接不满足（`range.trim() !== ''`） | `:51-53` |
| `workspace:` | peer 里会替换为当前 runtime；`engines.dsh` 里**不翻译** → 永久拒载 | `:70` |
| 非字符串 `engines.dsh` | throw → 归入“清单畸形”，不加载 | `:56,59` |
| 不兼容后果 | bundle 整层跳过、DSH 正常启动、插件从面板消失 | `profile.ts:801-807`、`:115-118` |
| 安装期 | 同样拒装（`nothing was installed`） | `operations.ts:364-380` |
| 豁免 | `$DSH_PROFILE_DIR/compatibility.json`，精确 `pkg@version` + 精确 DSH 版本；升级任一侧即失效 | `compatibility.json` / `dsh plugin allow-version` |

`0.3.0-rc.1` 的 `dsh-app-boot/src`、`dsh-package-manifest/src` 与 `0.2.3-alpha.4` 逐字相同：**判定语义零变化**，能拒载 0.3.0-rc.1 的只有我们自己写的那个 range。

### 1.2 预发布语义坑

- `0.3.0-rc.1` **不满足** `<0.3.0-0`：`0.3.0-0` 是 `0.3.0` 预发布族的最小值，`0 < rc`。
- `^0.3.0` **会拒** `0.3.0-rc.1`（同理 `0.3.0-rc.1 < 0.3.0`）——所以“赶紧改成 0.3.0 区间”在 rc 阶段等于换一个死法。
- `^0.3.0-rc.1` 能同时接受 `0.3.0-rc.1` 与 `0.3.0` 正式版，但会拒绝 `0.2.x`，等于主动放弃仍在跑的 `0.2.3-alpha.4`。
- 完整真值表见 [附录 A](#附录-a-enginesdsh-真值表实测)。

### 1.3 “双闸门”是假象，`optional: true` 也是假象

- `engines.dsh` 存在时，6 条 `@deepseek-ai/dsh-*` peer 上界**不参与**判定（实测：`>=0.2.0-rc.2` + 全部旧上界 peer，在 0.2.3-alpha.4 / 0.3.0-rc.1 / 0.4.0 上全 PASS）。
- 但反过来：一旦 `engines.dsh` 缺失，6 条 peer 上界会在 0.3.0-rc.1 上**全列拒载**，且 `peerDependenciesMeta.optional` 从不被读取（`:62-73`），救不了。
- profile 侧 pnpm 是 `nodeLinker: hoisted` + `autoInstallPeers: false`，peer 不匹配最多一条被抑制的警告，不会让安装失败。
- 结论：**入口只有一处**（`engines.dsh`），但两条声明必须口径一致，否则将来误删 `engines.dsh` 会立刻踩到旧上界。

### 1.4 0.4.1 为什么这么写，代价是什么

[2026-11-26 决策记录](2026-11-26-host-compat-0.4.1.zh.md) 的原始动机是“`>=0.2.0-rc.2` 对所有宿主都放行，门禁不拦 = 没有安全网”；于是加上 `<0.3.0-0` 当作安全网。这个判断在当时是对的（确实发生了 `useAnchoredPosition` 静默删除事故），但代价被低估了：**安全网拦不住“半坏”，只会把“半坏”变成“整层消失”；而整层消失对用户来说就是插件坏了**。更糟的是它把“是否兼容”的裁决权交给了一个与真实契约无关的字符串比较。

## 2. 0.3.0 实际破坏面（证据）

| 包 | diff 结论 | 对本插件 |
|---|---|---|
| `dsh-credentials` / `dsh-host-webserver` / `dsh-client-locale` / `dsh-client-ui-settings` / `dsh-client-ui-slots` / `dsh-client-modules` / `dsh-app-boot` / `dsh-package-manifest` / `dsh-client-ui-renderer` / `dsh-web-app` / `dsh-client-ui-react` / `cordis`(4.2.0) | `src` 零变更 | 无影响 |
| `dsh-settings`（+2 行）、`ui-settings-models`（ModelsSection +6 行） | 仅行号平移 | 无影响 |
| `dsh-client-ui-primitives` | 只增（`DropZone` + 10 个样式文件），无删除 | 无影响；但**样式层持续变动**，视觉回归需自测 |
| `dsh-plugin-manager` | 删除自己的一条 `settings.section` 注册 | 无影响 |
| `cordis-client-runner` slot-catalog | 新增 `conversation` / `devtools` 槽 | 无影响 |
| `@deepseek-ai/dsh-client-ui-rewind` | **整个包移除**（0.3.0 唯一破坏性变更） | 本插件未使用 |

关键契约抽查（两版一致）：7 个槽名全部在 slot-catalog 且无删除；`webServer.register` 同为 `src/index.ts:520`；`credentialRef` 同为 `dsh-credentials/src/index.ts:31`；`settings.describe/mutate/SettingsConflictError` 逐字一致；`openBundle()` 签名不变；`loader/volatile-update` 三个版本 `src` 完全相同；9 个 primitives 组件（`Button/Tag/StateDot/TextShimmer/Checkbox/Input/Modal/SegmentedControl/Switch`）导出全在，`Modal.d.ts:44` 逐字相同。

最硬的一条证据：**客户端加载器契约字节级未变**——0.3.0-rc.1 与运行版 `dsh-web-frontend/dist/assets/index-*.js` 的 sha256 相同（`fa5e7c3d…`），即 `window.__ModuleLoader__.load({ id, factory })` 的包装约定、`require` 解析、槽 key 派发逻辑全都没动。

一处值得记住的**行为变更**：`dsh-client-ui-settings-models` 的 provider-card 派发 key 由 `entry.settingsNs` 改为 `row.adapterNs`，`adapterNsOf` 把 pi-ai 行归一为 `llm-pi-ai`；插件 `mount.ts:68-72` 的 provider-card 派发 `key` 恰好等于 pi-ai 行归一后的 `adapterNs`，因此仍命中——属于“运气对齐”，P2 的 `check-host-surface.mjs` 应把这类派发 key 也纳入断言。

### 2.1 生态提醒：0.3.0 会一次性打掉一批插件

同一台机器的 profile 里，`dsh-input-history`（`^0.2.1-0`）、`dsh-master`（`<0.3.0-0`）、`dsh-magpie-connector`（`<0.3.0-0`）、`@deepseek-ai/dsh-wecom`（peer 锁旧版）在 0.3.0-rc.1 下全部会被跳过。这不是本插件的问题，但意味着：**升级 DSH 时用户会看到一整排“未运行”，插件作者越早改掉上界，用户的升级体验越好**；也说明本方案的“下限 + CI 检测”不是本插件专属，而是可复用的社区模板。

**所以 0.3.0 的正确动作是“放开 + 加检测”，不是“再钉一个上界”。**

## 3. 方案

### 3.1 清单层：只保留下限

`packages/llm/sub2api-sync/package.json`:

| 位置 | 现在 | 改为 |
|---|---|---|
| `:50` `engines.dsh` | `>=0.2.0-rc.2 <0.3.0-0` | `>=0.2.0-rc.2` |
| `:109-114` 6 条 peer | `>=0.2.0-rc.2 <0.3.0-0` | `>=0.2.0-rc.2`（口径一致，防误删 `engines.dsh` 时反噬） |
| `:108` cordis peer | `^4.0.2` | 保持不变（cordis 升级不在本方案范围） |

**写进 `docs/development.md` 的硬规则**：

1. `engines.dsh` 只表达“已知最低可用线”，**禁止写上界**；
2. 禁止 `workspace:*`、空串、非字符串（一律导致永久拒载）；
3. “与哪些宿主版本兼容”由 CI 矩阵产出（§3.3），不由 semver 表达；
4. 确认真实不兼容某个宿主时，不靠上界，而是：CI 拦截发布 + CHANGELOG 写明 + 必要时在运行时对具体能力降级。

### 3.2 运行时层：能力探测 + 显式降级

核心原则：**版本号只用于展示，不用于拦截；拦截只能来自“能力不存在”。**

宿主半（`src/index.ts`、`src/routes.ts:386-388`）：

```ts
// 1) 能力探测（不 gate 版本，只 gate 能力）
const settings = ctx.get('settings')
const credentials = ctx.get('credentials')
if (typeof settings?.describe !== 'function' || typeof settings.mutate !== 'function') {
  ctx.logger?.warn?.('[sub2api-sync] settings API 不可用，进入只读/停用模式')
  publishDegraded({ missing: ['settings'] })   // 写进 status 路由 + 面板
}
// 2) webServer 已是可选注入，补 API 形态探测（不要只判存在）
ctx.inject(['webServer'], (webCtx) => {
  if (typeof webCtx.webServer?.register !== 'function') return publishDegraded({ missing: ['webServer.register'] })
  registerRoutes(webCtx.webServer).forEach((r) => {
    try { webCtx.webServer.register(r) } catch (e) { degraded.push(r.path) }  // 单条路由失败不拖垮整体
  })
})
// 3) 任何注册/初始化异常都要收敛成“降级”，不允许冒泡成插件启动失败
```

降级矩阵：

| 缺失能力 | 面板表现 | 仍可用 |
|---|---|---|
| `credentials` | 密钥卡片隐藏，顶部提示“宿主未提供凭据服务” | 状态查看、分组同步 |
| `webServer` / `register` 形态变化 | 登录/OAuth/立即同步按钮置灰 | 只读状态、已有配置 |
| `settings.describe/mutate` 形态变化 | 进入只读模式 | 状态查看 |
| `settings` 整体缺失 | 插件不激活（硬依赖），但**只 warn 不 throw**，并写 stderr 原因 | — |

客户端半（`src/client/mount.ts:36-117` + 6 个 `tsx`）：

1. **新增 `src/client/primitives.ts` 适配层**：把 9 个组件（`Button / Tag / StateDot / TextShimmer / Checkbox / Input / Modal / SegmentedControl / Switch`）的取用集中一处，`resolve(name)` 返回组件或安全 fallback（`() => null`）。宿主删/改导出时是“少一块 UI”，不是整块 render 崩。
2. **槽注册逐个 `try/catch`**：`SlotCore.register` 对未声明槽会 `throw new Error('slot "X" is not declared …')`（`dsh-client-ui-slots/lib/index.js`），宿主改槽名时整插件会挂。策略：`settings.section` 失败即整个客户端面降级为“不可用提示”；其余 6 个槽独立 catch、记入 `degraded[]`。
3. **加载器契约自检**（`scripts/wrap-client.mjs:52-62`）：注入代码开头校验 `typeof window.__ModuleLoader__?.load === 'function'`，不满足则 `console.error` 并直接 return，**不注册 factory**（宁可没有面板，也不要 duplicate factory / fatal boot）。
4. **降级可见**：面板顶部一行 `StateDot` + 文案「当前宿主 0.3.1（探测），缺少 X，已关闭 Y」，配 `/api/sub2api-sync/status` 回报同结构 `{ dshVersion, degraded: [...] }`。
5. **版本探测只读不判**：`try { require('@deepseek-ai/dsh-app-boot/package.json').version } catch { 'unknown' }`，失败不影响任何功能。

### 3.3 流程层：CI 宿主矩阵 + next 哨兵 + 发布门

新增 `.github/workflows/compat.yml`（PR / push main / tag / 每日 03:00 定时）：

```yaml
strategy:
  fail-fast: false
  matrix:
    dsh: ['0.2.2-rc.5', '0.2.3-alpha.4', '0.3.0-rc.1', 'next']
steps:
  - 把 devDependencies + pnpm 的 minimumReleaseAgeExclude 覆盖成 ${{ matrix.dsh }}（宿主类型面用真实版本）
  - pnpm typecheck          # 抓 TS2305 类“导出被删”漂移（0.4.1 useAnchoredPosition 事故的同一模式）
  - pnpm build && pnpm test
  - node scripts/check-host-surface.mjs   # bundle 的 3 个 require 目标在宿主可解析，9 个组件导出存在
  - pnpm pack:all
  - 建 scratch DSH_HOME + profile → dsh plugin add <tgz> → 启动 →
    断言 stderr 不含 'skipping profile bundle'，断言 /api/sub2api-sync/status 返回 200
```

配套：

- **发布门**：`release.yml` 增加 `needs: compat`，矩阵不全绿不许 publish。
- **next 哨兵**：每日对 `next`（及 `latest`）跑一次矩阵；红 → 自动开 issue（标题带 host 版本 + 首个失败断言），绿 → 更新 README 的“已验证宿主版本”表。这替代掉“等用户装不上再发现”。
- **兼容声明改由 CI 产出**：README 附表 `| 插件版本 | 已验证 DSH |`，不再手写区间。
- **发布通道**：新增 `next` dist-tag 先发预发布版并跑真机冒烟，stable 只发矩阵全绿版本。

### 3.4 用户侧兜底（门禁现实不会变）

DSH 没有“警告但加载”模式，所以“装得上”必须靠清单，而不是靠用户折腾。仍要文档化的三条：

1. 诊断链：GUI 显示“未运行” → `dsh --version` → 看启动 stderr 的 `skipping profile bundle` 文案（里面有 requirements 原文）。
2. 精确豁免：`dsh plugin --profile web allow-version <pkg@ver> --dsh-version <exact> --accept-risk`（`compatibility.json`，**任一侧升级即失效**，需重做）。
3. 回落版本：`dsh plugin --profile web version-exemptions` 查看现状；装兼容版本比改 DSH 更快。

真机实测（DSH 0.3.0-rc.1，独立 `DSH_HOME`，未触碰用户 profile）：

| 门禁状态 | 注入方式 | 结果 |
|---|---|---|
| 原样 `>=0.2.0-rc.2 <0.3.0-0` | `dsh plugin add` | 拒绝并回滚 manifest/lockfile，`EXIT=1` |
| 原样 | `dsh.profile.bundles` | 跳过该 bundle（`skipping profile bundle`），web 照常启动 |
| 原样 | `cordis.patch.yml` 行插入 | 该行 `disabled`，`status` 404 |
| 放宽上界 | 行插入 | **加载**，`/plugins/dsh-sub2api-sync/status` → `200` |
| 删 `engines.dsh` | 行插入 | **加载**，同样 `200` |
| **原样 + `allow-version` 豁免** | `dsh plugin add` | **`EXIT=0`、stderr 0 行、`status` 200** |

客户端侧同批验证：0.3.0-rc.1 下发的 combo 里含 `<pkg>/client.js`，实际请求 200（3.9 MB），`__ModuleLoader__.load(` 命中 35 次，`settings.section` / `settings.models.provider-card` / `settings.models.footer` 三个槽名全部命中组合结果。（浏览器内实际渲染未验证，本机无 chromium。）

## 4. 文件级改动清单

| 文件 | 位置 | 改动 | 期 |
|---|---|---|---|
| `packages/llm/sub2api-sync/package.json` | `:50` | `engines.dsh` → `>=0.2.0-rc.2` | P0 |
| 同上 | `:109-114` | 6 条 peer 去上界 | P0 |
| `packages/llm/sub2api-sync/src/index.ts` | 入口 | 服务能力探测、降级登记、禁止顶层 throw | P1 |
| `packages/llm/sub2api-sync/src/routes.ts` | `:386-388` | `register` 形态探测 + 逐条路由 try/catch | P1 |
| `packages/llm/sub2api-sync/src/client/primitives.ts` | 新增 | 9 个组件集中取用 + fallback | P1 |
| `packages/llm/sub2api-sync/src/client/**/*.tsx`（6 个） | — | 改从适配层取组件 | P1 |
| `packages/llm/sub2api-sync/src/client/mount.ts` | `:36-117` | 槽注册逐个 catch + 降级上报 | P1 |
| `packages/llm/sub2api-sync/scripts/wrap-client.mjs` | `:52-62` | 加载器契约自检 | P1 |
| `packages/llm/sub2api-sync/scripts/check-host-surface.mjs` | 新增 | bundle require 集 ⊆ 宿主导出集 | P2 |
| `.github/workflows/compat.yml` | 新增 | 宿主矩阵 + next 哨兵 | P2 |
| `.github/workflows/release.yml` | — | `needs: compat` | P2 |
| `docs/development.md` | — | 写入 §3.1 四条硬规则 | P0 |
| `README.md` / `README.zh.md` | 兼容章节 | 改为 CI 产出的已验证版本表 + 诊断/豁免 SOP | P2 |
| `CHANGELOG.md` | — | 0.5.0 记录“解除 0.3.x 上限”与证据 | P0 |

> `scripts/pack-all.mjs` 无需改动：它只改 `name`，`engines`/`peerDependencies` 原样带入两个 tgz。

## 5. 分期与验收

| 期 | 版本 | 工作量 | 验收（可复跑） |
|---|---|---|---|
| P0 | 0.5.0 | 半天 | ① 0.2.3-alpha.4 上插件正常加载、面板可用；② 0.3.0-rc.1 上 stderr 无 `skipping profile bundle`、`/api/sub2api-sync/status` 200、面板可打开；③ 0.3.0 正式版发布后同口径复测一次 |
| P1 | 0.6.0 | 2–3 天 | 用 mock 宿主人为删一个槽、删一个 primitives 导出：插件仍激活，面板出现降级提示，无 fatal、无未捕获异常 |
| P2 | 0.7.0 | 2–3 天 | 在矩阵分支注入一次破坏性 diff（删 `Tag` 导出）→ compat 必须红；`next` 有新版本 → 哨兵 job 报出而非用户撞墙 |
| P3 | 后续 | 1 天 | 面板顶部显示 `宿主版本 / 已验证区间 / 缺失能力`；README 表由 CI 更新 |

## 6. 风险与取舍

| 风险 | 触发 | 缓解 |
|---|---|---|
| 去掉上界后，未来 0.4.x 真破坏契约 → 插件加载但半坏 | 宿主大版本重构 | §3.2 降级矩阵保证“不 fatal、可见”；§3.3 哨兵在发布前发现；必要时 patch 发版，用户感知是“某功能不可用”而非“插件消失” |
| 类型面漂移（0.4.1 已踩过一次） | 宿主删/改导出，tsdown 不做类型校验 | CI 矩阵 `pnpm typecheck` 用真实宿主 d.ts |
| 手写 `window.__ModuleLoader__` 契约（`wrap-client.mjs:52-62`，宿主未文档化） | 宿主重写加载器 | 加载器自检 + 契约测试；长期可推动宿主提供官方包装器 |
| 7 个槽是字符串 key，改样式/改槽都是静默失效 | 宿主 UI 重构 | 注册 try/catch + `check-host-surface.mjs` |
| 矩阵安装成本（每宿主一套 devDeps） | 4 个版本 × 全量 install | pnpm store 缓存 + `fail-fast: false`；夜间跑全矩阵，PR 只跑 2 个关键版本 |
| Node 门禁 | 0.3.0 要求 Node ^24.22.3 | 当前运行 Node 24.22.3 已满足；矩阵里显式记录 |

## 附录 A `engines.dsh` 真值表（实测）

PASS＝加载，BLOCK＝拒载。列＝宿主版本。

| range | 0.2.3-alpha.4 | 0.3.0-rc.1 | 0.3.0 | 0.3.1 | 0.4.0 |
|---|---|---|---|---|---|
| `>=0.2.0-rc.2 <0.3.0-0`（现状） | PASS | **BLOCK** | BLOCK | BLOCK | BLOCK |
| `^0.2.2` / `^0.2.3-alpha.4` | PASS | BLOCK | BLOCK | BLOCK | BLOCK |
| `^0.3.0-rc.1` | BLOCK | PASS | PASS | PASS | BLOCK |
| `^0.3.0` | BLOCK | **BLOCK** | PASS | PASS | BLOCK |
| `>=0.2.0-rc.2 <0.4.0-0` | PASS | PASS | PASS | PASS | BLOCK |
| **`>=0.2.0-rc.2`（本方案）** | PASS | PASS | PASS | PASS | PASS |
| `*` | PASS | PASS | PASS | PASS | PASS |
| `workspace:*` / `""` / 乱码 | BLOCK | BLOCK | BLOCK | BLOCK | BLOCK |

## 附录 B 0.3.0 证据摘要

- 安装树 vs 0.3.0-rc.1 逐包 `diff -rq`：12 个包 `src` 零变更、2 个仅行号平移、3 个仅新增；唯一删除是 `dsh-client-ui-rewind` 整包。
- 7 个槽（`settings.section`、`plugins.bundle.config`、`settings.models.provider-card`、`settings.models.footer`、`plugins.detail.badge`、`plugins.detail.section`、`plugins.bundle.activation`）：slot-catalog diff 0 行，`grep '^-.*key: '` 为空。
- `dsh-app-boot/src/plugin-compatibility.ts` 两版逐字相同；`dsh-plugin-manager` 仅 `listBundles` 增加可选 `names` 过滤。
- 准入实算（真实函数）：现状 range 在 0.2.0-rc.2 / 0.2.1 / 0.2.2-rc.5 / 0.2.3-alpha.4 为 `true`，在 0.3.0-alpha.1 / 0.3.0-rc.1 / 0.3.0 为 `false`。
- 客户端加载器：两版 `dsh-web-frontend` 入口 bundle sha256 相同（`fa5e7c3d…`）。
- 9 个 primitives 组件导出全在；`ConfigForm`/`ConfigFormSnapshot` 行号不变；`Context{slots;uiRenderer}` 不变。
- 真机冒烟：放宽后宿主 `status` 200、`groups` 400（未登录，路由已注册）、不存在的插件 404（对照）；`client.js` 请求 200 / 3.9 MB。

证据原件：`/tmp/compat/gate/REPORT.md`（门禁语义与真值表）、`/tmp/compat/api-diff/REPORT.md`（逐包 API diff）、`/tmp/compat/coupling/REPORT.md`（耦合点与风险）、`/tmp/compat/smoke/REPORT.md`（0.3.0-rc.1 真机矩阵）。

## 附录 C 常用命令

```bash
# 诊断当前拦截
dsh --version
dsh plugin --profile web version-exemptions
# 精确豁免（任一侧升级即失效）
dsh plugin --profile web allow-version dsh-sub2api-sync@0.5.0 --dsh-version 0.3.0-rc.1 --accept-risk
# 本机冒烟（0.3.0-rc.1）
pnpm check && pnpm pack:all
DSH_HOME=/tmp/dsh-smoke dsh plugin --profile web add ./dist/dsh-sub2api-sync-0.5.0.tgz
DSH_HOME=/tmp/dsh-smoke dsh web --port 13999 2>&1 | grep -i 'skipping profile bundle' || echo OK
```