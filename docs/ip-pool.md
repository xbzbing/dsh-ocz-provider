# oc2dsh IP 池与出口路由 — 架构设计

> 状态：v1 草案（2026-09-04）。实现前定稿；上游锚点在编写时逐一核实。
> **2026-10-29：免费代理来源已移除**（公开清单抓取、refill 调度、四态状态机、粗筛暴力并发），池子只剩手填和订阅两个来源，见 §3.5。下文 §0/§1 里「三来源同池」的说法是当初的需求记录。
> 关联：`docs/design.md`（总体架构，特别是 §9.2 多出口收缩）。当前实现是 TS adapter（仓库根 `src/adapter/`）。
> 参考项目（两个均在本地临时目录读过源码）：
> - [isboyjc/GoProxy](https://github.com/isboyjc/GoProxy)（智能代理池：免费源抓取 + Clash/V2ray 订阅导入 + 探活 + 对外 HTTP/SOCKS5）
> - [superfish058/dsh-llm-proxy](https://github.com/superfish058/dsh-llm-proxy)（DSH 生态插件：undici 全局 dispatcher 按 host 分流 + 设置页卡片 + 连接测试）

## 0. 动机与合规定调（先说清楚）

opencode Zen 匿名通道按**出口 IP** 限流（design.md §3）。当前 adapter 版单出口直连，一个 IP 的匿名配额用尽（401/403/429）就整卡不可用，只能干等窗口恢复。

用户诉求：**IP 池（免费源抓取 + 手填节点 + 机场订阅，三来源同池）→ 批量探活（哪个 IP 对哪个模型可用）→ 自动路由（这个 IP 打到限额/被地区拦 → 自动换下一个可用的 IP；有专线则固定主力、其余作备胎）→ 设置页管理**。

「自动路由」的用户语义（验收口径）：一次对话请求选中模型 M 后——
1. 出口 E₁ 发出，上游 429（配额到顶）→ **自动换** E₂ 重发（E₁ 进入冷却）；
2. 出口 E₂ 对模型 M 返回 403（地区封锁，如我们实测过的 muse region-blocked）→ **自动换** E₃ 重发（E₂×M 记封禁，但 E₂ 服务其他模型不受影响）；
3. E₃ 成功 → 流交付。全程对用户透明，只有最终全败才报错。

design.md §9.2 曾把「多出口」定为灰色能力并默认关闭（当时的形态是：自配 proxies URL 列表、npm 包不携带）。本设计**修订而非推翻**该立场：

1. **形态升级**：不再是「用户手填代理 URL 的隐藏开关」，而是对接一个现成的代理池服务（GoProxy）+ 插件内探活路由层。用户场景是「我已经有 Clash 订阅/免费代理池，想让免费模型的可用性更好」——与 dsh-llm-proxy「境外 API 走代理」是同一类正当需求，甚至目标 host 都是同一个匿名通道。
2. **默认仍关闭**：`routing.mode = "off"`，行为与现状完全一致（直连）。开启需要用户在设置页显式操作。
3. **不做激进绕过**：探活是低频、小流量探测；路由层不做「429 即换 IP 无限重试轰炸」，换 IP 有冷却与尝试上限（§4.6）。README 与设置页文案照旧诚实标注「匿名配额受上游限流」。
4. **合约定性**：本项目以官方客户端同款请求头使用官方开放的匿名通道（design.md §9.3 口径不变）；多出口改变的是「从哪台机器出口」，不伪造凭证、不破解。免费公共代理的合法性与风险由 GoProxy 的免责声明覆盖；设置页提示用户优先使用自有订阅节点。

> 历史备注：Go sidecar 代码（`legacy/`）本就移植了 opencode2api 的 `anonymousPool`（按 IP 指数冷却），`agent-config.json` 也有 `proxies` 字段。本设计把它上移到 TS adapter 进程内，且语义从「静态代理列表轮换」升级为「池服务对接 + per-exit 健康表 + 主动探活」。

## 1. 总体架构

```
┌─────────────────────────── DSH 主进程 (Node.js) ───────────────────────────┐
│                                                                             │
│  dsh-llm (官方) ──dispatch──► oc2dsh adapter (现 zen-adapter.ts)       │
│                                    │                                        │
│                     pi-ai wire 层 (openai-completions, OpenAI SDK)           │
│                                    │                                        │
│                     Node 内置 fetch（全局 undici dispatcher）                │
│                                    │                                        │
│              ┌─────────────────────┼──────────────────────────────┐         │
│              │  PoolRoutingDispatcher（本设计新增，setGlobalDispatcher）      │  │
│              │  · 按 host 分流：opencode.ai → 出口池；其余 → direct        │  │
│              │  · 出口选择：健康+冷却+封禁过滤（§3.2/§3.3）              │  │
│              │  · 失败换出口重试：429→冷却换IP，403/401→记封禁换IP（§3.4） │  │
│              └─────────┬───────────────────────────────┬─────────┘         │
│                        │ pick/write                    │ probe             │
│              ┌─────────▼─────────────────────┐  ┌──────▼─────────────┐    │
│              │ ExitPool（出口池 + 状态机 §3.5） │  │ Prober（探活引擎）   │    │
│              │ · 出口表（free/manual/sub） │  │ · 准入探测（§4.5）  │    │
│              │ · 两层健康（§3.2）              │◄─│ · 按需探测（手动）   │    │
│              │ · per-IP 冷却·模型封禁           │  │ · 两级调度（§4.1）  │    │
│              │ · 四态 refill 调度               │  └────────────────────┘    │
│              └───┬───────────────┬────────────┘                             │
│                  │ 拉取免费源清单   │ 枚举（可选）                            │
│       ┌──────────▼─────────┐  ┌───▼──────────────────────────┐              │
│       │ 免费源（26 个公开清单）│  │ 机场订阅（URL 拉取+解析）   │              │
│       │ raw.githubusercontent │  │ GET /api/proxies（readOnly） │              │
│       │ /jsdelivr 文本清单     │  │ 订阅/sing-box 在它那边        │              │
│       └────────────────────┘  └──────────────────────────────┘              │
└──────────────────────────────────────────────────────────────────────────────┘
（手动添加的明文代理不经网络拉取，直接进出口表，设置页 §5）
```

要点：

- **零外部服务**：池子（抓取/验证/状态机/探活/订阅解析）全部跑在插件本体内。唯一按需外挂的是 sing-box 单文件（加密订阅节点的转换核心，§1.2.2）——spawn 用户自装的二进制 ≠ 分发二进制。
- **注入点唯一且被验证过**：pi-ai 的 wire 层是 `new OpenAI({apiKey, baseURL, defaultHeaders})`（已实读 pi-ai 0.82.1 `dist/api/openai-completions.js:505`），不暴露 fetch/dispatcher 注入点；Node 内置 fetch 走全局 undici dispatcher。dsh-llm-proxy 已在同一宿主上验证 `setGlobalDispatcher` 对 LLM 流量生效（其 README 明言「位于 LLM 适配器之下、供应商之上」）。我们复用同一手法。
- **命名空间**：设置命名空间 `ip-pool`（kebab-case，跟随 dsh-llm-proxy 的 `llm-proxy` 惯例）。

### 1.1 复用策略：从两个参考项目各取什么（吸取有用部分，能直接抄就抄）

| 来源 | 直接拿来的 | 形态 |
| --- | --- | --- |
| dsh-llm-proxy | `RoutingDispatcher` 骨架（150 行，改选择逻辑）、ProxyAgent keep-alive 坑的修法（`clientFactory + pipelining: 0`）、installer 的装卸/热更（makeInstaller）、settings bridge 护栏（loopback guard + `{ok, code, message}` 信封）、tsdown 客户端构建配置、CSS Modules 内联方案 | **抄代码**：同宿主同机制，MIT，全部在真实 DSH 上验证过 |
| GoProxy | 源清单（fast/slow 两档 ~26 个免费源 URL）、验证链（连通→出口 IP/地理→延迟→HTTPS CONNECT 隧道）、池状态机（healthy/warning/critical/emergency 四态 + 按态选抓取模式）、断路器（源级连续失败熔断 + 冷却恢复）、准入-替换-健康检查-优化轮换的控制循环 | **抄设计**：TS 重写进插件本体（免费源全是 HTTP 文本清单，Node 拉取解析毫无障碍；Go 代码不直接移植） |
| GoProxy（运行实例，可选） | `GET /api/proxies`（readOnly 免登录，含 exit_ip） | **抄协议**：作为可选出口来源之一（§1.2），不作为必选依赖 |

### 1.2 架构定案：池子内建，GoProxy 不接（2026-09-05 摘牌）

**池子（抓取/验证/状态机）跑在插件本体里**（TS，进程内），出口来源有三类：

1. **免费源抓取**（内建）：用户开启即用，不依赖任何外部服务。免费代理质量烂，所以配套内建验证与准入（§4.5）。
2. **手动添加的明文 HTTP/SOCKS5 代理**（内建，设置页手填）：几个自备节点直填，undici 原生就拨。其中可标记 **pinned 固定出口**（专线/本机 Clash 场景，§3.6）。
3. **订阅**（内建，机场/自建 Clash·V2ray 订阅，设置页填 URL）：解析层纯 TS 内建（§1.2.1）；拨号按协议分层——明文节点（http/socks5）直拨，加密节点（vmess/vless/trojan/ss/hysteria2/anytls）需要外部核心转换（§1.2.2）。

**GoProxy 实例对接（原第 4 来源，2026-09-05 摘牌）**：设计之初它是「必选依赖」→ IP-2/3 内建了免费源抓取与订阅解析后降为「四来源之一」→ **IP-3 交付后其残余价值归零**：三个用户画像里（已有 Clash → pinned 覆盖；已有 GoProxy → 这类用户装 sing-box 单文件零负担，IP-4 覆盖；全新用户 → 它的安装门槛 Go1.25+CGO/Docker 比 sing-box 还高）没有一个需要它。维护成本（API 变动跟随、它与我们不一致的出口质量标准、多一个来源的文档面）> 残余价值。**IP-5 从分期删除**；触发条件记录进 §8 backlog（真实用户反馈「已在跑 GoProxy 且不想装 sing-box」时再补，那是一个 30 行的 API client）。

三类来源在出口表里统一为 `source: 'free' | 'manual' | 'subscription'`，下游（健康、选择、路由）不区分来源（pinned 标记除外，§3.6）。

#### 1.2.1 订阅解析层：纯 TS 内建（抄 GoProxy parser）

抄 `custom/parser.go` 的三格式自动识别（无需用户选格式）：

| 格式 | 识别方式 | 解析 |
| --- | --- | --- |
| Clash YAML | looksLikeYAML + proxies 键 | 逐节点取 name/type/server/port + 原始字段 |
| 协议链接 | vmess://、vless://、trojan://、ss:// 等前缀 | 逐行解析 URI（vmess 是 base64 JSON，其余是 URI 参数） |
| Base64 | 整体 base64 解码后再按协议链接解析 | 两跳解码 |

解析产物统一为 `ParsedNode { name, type, server, port, raw }`（GoProxy 同构），分两路：`type ∈ {http, socks5}` → 直接进出口表走**测速准入**（`admitBySpeed`，只打 ip-api，§4.5）；其余 → 待转换清单（§1.2.2）。订阅刷新（默认 30min + 手动）只重拉 URL 重跑解析。**订阅链路永不主动探测 OpenCode**（2026-10-24 决定：添加订阅后，不对 OpenCode 进行任何主动探测，只显示测速的延迟）——models 列表与 1-token 冒烟只属于设置页的手动探活动作（§4.5）。

拉取请求的 **User-Agent 是设置项**（`subscription.userAgent`，默认 `clash-verge/v2.4.2`）：机场普遍按 UA 做白名单，不在名单里的 UA 拿回来的是错误页而不是订阅体（实测同一机场对 `clash-verge/1.6.0` 返回 502 Bad Gateway；`clash-verge/v2.0` 长期正常，2026-10-13 起被抬高的下限挡成 `403 PLEASE UPGRADE CLIENT`）。**这个默认值会随时间过期**，设置页改掉即可（立即生效）。UA 还可能决定**返回哪种格式**——Clash 形状的 UA 给 `proxies:` YAML，v2ray 形状的给 base64 链接，后者会让所有节点都需要 sing-box 转换。所以换 UA 后要顺带确认解析出的 `detected` 格式与节点数。

#### 1.2.2 订阅拨号层：明文直拨，加密节点需要外部核心

技术边界（2026-09-04 实测 npm 生态）：

- **明文 http/socks5 节点**：undici 原生拨，进程内闭环，零依赖。
- **加密协议（vmess/vless/trojan/hysteria2/anytls，机场订阅的主体）**：Node 生态**没有可用的纯 JS/wasm 栈**——npm 上的 `sing-box` 包是 211 字节占位符；vmess/vless/trojan 客户端只有 React Native 的 Xray binding（react-native-nitro-xray-core，宿主不符）；shadowsocks-js 停更多年。自写协议栈 = 每协议数百行密码学+传输实现 + 持续跟进协议演进，明确不做。

所以加密节点走「外部核心转换成本地 SOCKS5，再按明文处理」的路线，与 GoProxy 的 sing-box 用法完全同构。转换核心二选一，设置页自动探测（有哪个用哪个，都无则明文照常、加密节点标「待转换」灰显）：

1. **sing-box standalone**（官方二进制，用户自装，`sing-box` 在 PATH）：我们生成最小 config（每节点一个本地 SOCKS5 入站，端口 30000+ 递增——GoProxy singbox.go 同构），spawn 为子进程，按需重载。**这是本插件唯一会 spawn 的外部进程**：用户显式配置订阅加密节点才拉起；「spawn 外部已有二进制」与「打包原生二进制进 npm 包」是两回事，后者才是被淘汰的分发问题（§1.4）。生成的 config 里 `hysteria2`/`tuic`/`anytls` 必须**强制 TLS**、`trojan` 不必——sing-box 1.14.3 会以 `initialize outbound[N]: TLS required` 把缺 TLS 的整份配置拒掉（`test/singbox.test.ts` 钉住）。
2. ~~**GoProxy 实例**~~（原选项 2，2026-09-05 摘牌）：内建能力覆盖后残余价值归零（§1.2）；外部核心只剩 sing-box standalone 一条路。

**「我们历史上外挂过 Go（legacy/ sidecar），是不是自己写个 Go 端更好做？」——不。要外挂的是 sing-box 这个进程，不是「我们的 Go」**

这个推论很诱人（legacy/ 里确实有完整的 Go sidecar 工程经验：spawn/看护/READY 握手/崩溃熔断全套现成），但中间加一层自己的 Go，两头都是亏的：

| 维度 | 直用 sing-box（TS 直接生成 config + spawn） | 自写 Go 端再包 sing-box |
| --- | --- | --- |
| 我们要写的代码 | 生成 JSON config + spawn 看护（~200 行 TS，看护直接复用 agent-process.ts 的成熟模式） | 同样要写 config 生成与看护（Go 侧），**外加**：IPC 协议、版本对齐、双语言调试、CI 双矩阵 |
| 协议跟进 | sing-box 升级换二进制即得（用户自己换，我们无感） | 新协议/协议变更 → 改我们的 Go 代码 → 发版 npm → 全用户升级链路 |
| 生态对标 | GoProxy 自己都不内嵌 sing-box 库，而是**托管 sing-box 二进制进程**（custom/singbox.go）——专职项目都做了这个取舍 | — |
| 已有资产复用 | ✅ legacy/ 的 spawn/看护模式平移到 TS 直接用（agent-process.ts 就是它） | 名义上复用，实际引入「Go 进程 ↔ Node 进程」一层新边界问题 |

中间层的唯一理论收益是「不用管 sing-box 的 config 格式」——但 config 本来就是我们生成的（数据流单向：TS 解析订阅 → 生成 JSON → sing-box 读），没有反向同步问题。**结论：外挂进程 = sing-box 官方二进制，由 TS 直接托管；「我们的 Go」不复活。** 历史经验真正值钱的部分（进程看护、READY 握手、崩溃熔断——agent-process.ts 已经是 TS 版）全部复用。

**为什么轮换必须自己托管 sing-box、不能借道用户的 Clash（深层理由：可寻址性，不只是协议拨号）**

「每节点一个本地端口」买的不是「能拨加密协议」这一件事，而是**轮换引擎的全部语义前提**：

| 轮换语义 | 经自托管 sing-box（每节点一端口） | 经 Clash 混合端口（7897） |
| --- | --- | --- |
| 指定「这次请求走节点 X」 | ✅ 请求 → X 的专属端口 | ❌ 单端点，节点选择权在 Clash 手里 |
| 出口 IP 可知且稳定 | ✅ 探活拿到 X 的真实 exitIP，路由键成立 | ❌ Clash 自动切换/负载均衡后 exitIP 随时变，健康表无法按 IP 维度积累 |
| 429 → 冷却这个节点 | ✅ 冷却 X 的端口，pick 跳过它 | ❌ 只能冷却整个 Clash 端口 = 冷却用户全部流量 |
| 403 → 该节点×模型封禁 | ✅ 精确到 (X, M) | ❌ 同上，粒度不存在 |
| 「换下一个 IP 重发」 | ✅ §3.4 循环照常 | ❌ 无「下一个」可言 |

借道 Clash API（external-controller 换 select 组节点）同样否决：换组节点会**影响用户经 Clash 的全部流量**（侵入用户的 Clash 全局状态），且无法按请求粒度指定。mihomo 的 `listeners` 配置理论上支持「每个 inbound 绑定一个节点」，但要求用户手改自己的 Clash 配置、且订阅刷新后节点改名全部失效——不产品化，仅作脚注。

结论：**Clash 端口的唯一正确位置是 pinned（§3.6，把节点选择权整体委托给 Clash）；一旦要「轮换机场 IP」，必须走自托管 sing-box（本节）**。两条路线按需分流，互不替代。

订阅 URL 与解析出的节点清单持久化在 settings（脱敏：URL 不回显明文）；转换映射（节点→本地端口）落在 `~/.dsh/oc2dsh/singbox/ports.json`，重启/重载后按节点身份复用（§4.7）。

### 1.3 从 GoProxy 吸取什么：抄「设计」，不接「实例」（对接已于 2026-09-05 摘牌）

两问分开答：

**（对接已于 2026-09-05 摘牌——见 §1.2；下表是当初的吸取审计，仍然成立）**

**内建免费池与订阅需要从它吸取的**（免费源部分此前已定为「抄设计」，订阅部分本轮修订新增）：

| GoProxy 组件 | 我们的对应物 | 抄什么 |
| --- | --- | --- |
| `fetcher/` 26 个源 URL + 断路器 | `src/pool/sources.ts` | 源清单照搬；断路器语义（连续 N 失败禁源 + 冷却恢复）照抄，SQLite 换内存 Map |
| `validator/`（连通→ip-api.com 出口 IP→地理过滤→HTTPS CONNECT） | Prober 准入探测（§4.5） | 验证链路照抄：出口 IP 必须拿到（它同时是路由键）、HTTPS 隧道必须通（上游是 HTTPS）、地理黑名单可配 |
| `pool/manager.go` 四态状态机 | `ExitPool` 的 refill 调度（§3.5） | determineState/NeedsFetch 的阈值思想照抄（emergency 全源强抓 / refill 快源补充 / healthy 不抓），双协议槽位简化为单池 |
| `checker/` + `optimizer/` 定期巡检 | ~~周期探活（§4.3）~~ 2026-10-23 起不抄：存活由真实请求判定，无定时探测 | GoProxy 巡检烧自己的验证配额；我们的被动信号（§4.2 同一张规则表）零成本覆盖同一件事 |
| `custom/parser.go` 三格式订阅解析 | `src/pool/subscription.ts` 解析层（§1.2.1） | Parse/parseAutoDetect/parseClash/parseBase64/parsePlain 的结构与识别启发式照抄为 TS（纯文本处理，无 Go 依赖） |
| `custom/singbox.go` 外部核心托管 | `src/pool/singbox.ts`（§1.2.2） | 「每节点一个本地 SOCKS5 入站、端口递增、按需重载」的托管模式照抄；子进程健康检查与软删除同构 |
| `storage/` SQLite | 不抄 | 内存态（§3.2）；重启重抓可接受（免费源分钟级更新；订阅清单持久化在 settings） |

**明确不抄的**：它的 WebUI/管理面与 SQLite。加密协议**栈本身**（vmess 密码学、TLS 指纹等）不自写——由 sing-box standalone 承担（§1.2.2）。

### 1.4 「要代理池就得挂个 Go 端吗？」——分层答案：核心纯 TS，加密订阅按需外挂

**一句话：插件本体 100% 纯 TS 原生（零原生依赖、零常驻子进程、零外部服务），五分之四的功能路径完全不碰任何 Go 端**：

| 功能路径 | 需要什么 | 纯 TS？ |
| --- | --- | --- |
| 免费源抓取 + 准入 + 池状态机 | Node 拉文本清单、undici 拨明文代理 | ✅ 进程内闭环 |
| 手填明文代理 / **pinned Clash 端口** | undici 原生 HTTP 代理支持 | ✅ 进程内闭环（Clash 用户注意：Clash 本身就是你已有的「端」，我们只连它的 7897 端口，不感知它的存在形态——本质与手填专线无异） |
| 订阅解析（三格式）+ 订阅里的明文节点 | 纯文本解析（§1.2.1） | ✅ 进程内闭环 |
| 探活 / 两层健康 / 自动路由 / 设置页 | 全部本设计的新增层 | ✅ 进程内闭环 |
| **订阅里的加密节点**（vmess/vless/trojan/hysteria2/anytls） | 协议拨号栈，Node 生态没有（§1.2.2 实测） | ❌ 唯一例外，两条外部路径按需选一 |

加密节点的两条外部路径（按用户画像自然分流）：

1. **本机已有 Clash/mihomo 等代理客户端**（国内用户最常见）：直接填它的混合端口做 pinned（§3.6）或订阅在 Clash 里导入——加密协议由它拨，我们只见本地明文端口。**对这类用户，答案就是「纯 TS，什么都不用装」**。
2. **装一个 sing-box standalone**（官方单文件下载，无编译无 Docker）：仅当用户想把机场订阅喂给我们的池子做轮换时需要；我们生成配置、spawn 子进程托管（这是**插件唯一会拉起的子进程**，且只在订阅含加密节点时）。注意「spawn 用户自装的二进制」≠「npm 包分发原生二进制」——后者才是当年淘汰 Go sidecar 的分发问题，前者与 DSH spawn 它自己的子进程无异。

为什么加密协议不自写（即使理论上 vmess/trojan 的密码学原语 Node 都有）：每个协议数百行传输+密码学实现 × 六种协议 × 持续跟进上游协议演进（vless reality、anytls 都是近两年新出的），这是一个专职开源项目（sing-box/Xray）的维护量级，塞进插件等于养第二个代理核心。边界清晰：**协议拨号外包，调度与智能全归我们**。

### 1.5 评审必问：「既然 GoProxy 的功能我们都要，为什么不直接用它（必选）？」

三个事实把这笔账算清：

**事实一：即使必选 GoProxy，我们 ~80% 的代码照写。** 我们的增量价值——按出口建 ProxyAgent 的路由层、两层健康（出口冷却 + 模型封禁）、探活引擎、换 IP 重试、设置页——GoProxy 一个都没有。而且它的对外端口（7777/7776）是轮换黑盒：同一请求 429 后它可能再轮回同一出口 IP，从外面根本做不了「IP×模型」粒度的冷却与封禁（必须读 `/api/proxies` 拿到每个出口的独立地址、自己按出口建 agent——§2）。所以「直接用」与「可选对接」在我们这层的工作量**完全一样**，差别只在出口清单从哪来。

**事实二：「功能我们都要」不成立——要抄的只是它的极小子集。** 账目：

| GoProxy 功能 | 内建版（抄设计） | 直接用它（必选） |
| --- | --- | --- |
| 免费源抓取（26 源清单） | ~250 行 TS | 0 行 |
| 验证链 + 源断路器 + 四态状态机 | ~350 行 TS | 0 行 |
| 订阅解析（三格式自动识别） | ~400 行 TS | 0 行 |
| 加密节点拨号（sing-box 托管） | ~200 行 TS（托管外部核心，不自写协议栈，§1.2.2） | 0 行 |
| WebUI / SQLite 持久化 / 对外 4 端口 / 代理认证 / 优化器 | **不做** | 0 行 |
| 探活·健康·路由·设置页（真正的增量） | ~2000 行（两边都一样） | ~2000 行（一样跑不掉） |

内建池 = 抄它约 **1200 行**，换「免费源 + 订阅明文节点零部署；加密节点装一个单文件 sing-box」——三个角色全部内建后，GoProxy 实例对接已无残余价值（摘牌记录见 §1.2），它不再是「功能的获取方式」而是纯粹的参考实现。

**事实三：部署门槛恰恰挡住目标用户。** GoProxy 本地运行要 Go 1.25 + CGO（go-sqlite3 编译）或 Docker（其 README 明示；无预编译 Windows 二进制）。Windows 无 Docker 的用户基本装不动。而「免费模型可用性」主张吸引的恰恰是**不想折腾服务的普通用户**；重度的极客用户由 sing-box 单文件路线覆盖（GoProxy 对接已摘牌）。

**结论**：直接用（必选）省 1200 行代码，代价是把全部用户挡在部署门槛外，且核心层一行都省不下。当前定案（内建免费源 + 订阅 + GoProxy 可选对接）是「大众零门槛、极客全功能」的分层覆盖。**反向决策路径也记录在案**：若产品定位收窄为「面向已有代理池/订阅的极客」，砍掉内建池、GoProxy 升为必选，可省 ~30% 工作量——这是定位决策而非技术决策，届时由 README 的目标用户画像触发重审。

## 2. 路由层设计（PoolRoutingDispatcher）

仿 dsh-llm-proxy `RoutingDispatcher`（150 行）的**形态**，但选择逻辑从「host 是否命中静态集合」改为「host 命中 + 当前选哪个出口」：

```
dispatch(opts, handler) {
  host = normalizeHost(opts.origin)
  if (!enabled || host !== 'opencode.ai') return direct.dispatch(opts, handler)
  exit = pool.pick(session(opts), currentModel())  // §3.3；session 从入站头解析，model 从 AsyncLocalStorage 读（不上行）
  if (exit === null) return localFallback                      // 池空/全冷却：兜底开→直连，关→请求失败（§3.3）
  return exitAgents[exit.id].dispatch(opts, handler)
}
```

与 dsh-llm-proxy 的差异（都是需求差异倒逼的）：

1. **出口多实例**：dsh-llm-proxy 只有一个 `ProxyAgent`（单一 Clash 端点）；我们要按出口建 `ProxyAgent`（undici `ProxyAgent` 支持每个实例独立 uri），并带 LRU 淘汰（池子可达百级节点，连接是惰性建立的，LRU 上限默认 16 个活跃 agent）。
2. **失败要能「换出口重试」**：undici 官方 `RetryAgent` 只会重放给同一 agent；换出口重试在我们这层做（§3.4），**不叠 RetryAgent**——匿名通道重试语义本来就该我们管（401/403/429 不是网络错误，是限额信号）。
3. **连接池参数**：抄 dsh-llm-proxy 实测出的坑——ProxyAgent 内部池默认 keep-alive，Clash 类代理会静默关闭空闲 CONNECT 隧道导致请求挂死；用 `clientFactory: (origin, opts) => new Pool(origin, {...opts, pipelining: 0})` 禁用代理侧复用（其 routing-dispatcher.js:76-79 的注释与数据 2/10 → 10/10）。
4. **拨号 URI 跟当前协议走**：`exitProxyUri` 用行的 host:port 加**当前** `protocol` 重建 URI，不沿用 id 里手写的 scheme——行被纠正协议（AGENTS.md 出口行卫生）后下一次请求就按新协议拨；`socks4://` 也按 socks5 拨，不再被 undici 当成 HTTP 代理；只有 https 写法且协议仍为 http 时保留 `https://`。per-exit agent 缓存（`pool/agent-cache.ts`）按 URI 校验，URI 变了就换新 agent；被换下或被 LRU 挤出的 agent 用 `close()` 退役（在途请求跑完），不 `destroy()`。本机出口协议族切换同理。
5. **每个请求只给 handler 一个终止回调**（`pool/observer.ts`）：真实的 `onResponseError` 原样转发一次；只有静默哨兵触发时才合成 `exit response silence` 错误并 abort，随后 undici 因 abort 回来的错误被丢弃。之前真实传输错误会先被合成一个「silence」错误再转发真错误，handler 收到两个终止回调且原因是错的。传输/状态码的判定表（`pool/outcome.ts`）由 dispatcher 与 relay settle 共用。

### 2.1 SOCKS5 出口

undici `ProxyAgent` 只说 HTTP(S) 代理。GoProxy 的 SOCKS5 端口（7780/7779）需要自定义 dispatcher：实现 undici Dispatcher 接口的 `dispatch/close/destroy/isMockActive` 子集，内部用 `socks-proxy-agent` 风格的 CONNECT 隧道——或者更省事：**走 GoProxy 的 HTTP 端口（7776/7777）即可**，它同样能转发到全部节点（GoProxy 的四个对外端口共享同一个 SQLite 池，`proxy/server.go` selectProxy 无协议隔离）。MVP 只做 HTTP 端口对接，SOCKS5 直连节点列为 backlog（§8）。

### 2.2 与 retry 的关系

现状 adapter 把 `maxRetries: 0` 传给 pi-ai（zen-adapter.ts:141），重试语义完全自管。保持该决策：路由层的「换出口重试」就是匿名链路唯一的重试，见 §3.4。

## 3. 出口池状态机（ExitPool）

### 3.1 数据模型

```ts
type ExitSource = 'free' | 'manual' | 'subscription'  // goproxy 类型保留仅为兼容既有 ExitSource 联合（来源已摘牌，§1.2），新代码不再产生

interface ExitNode {          // 出口表条目；来源决定怎么进来（§1.2），下游一律同质
  id: string                  // address（host:port，池内唯一）
  protocol: 'http' | 'socks5'
  source: ExitSource
  pinned: boolean             // §3.6：固定出口标记（专线/手填主力节点）
  exitIP: string              // 准入探测（§4.5）必填：它既是展示信息，也是「换 IP」的路由键
  exitLocation: string        // "国家代码 城市"（ip-api.com）
  latencyMs: number
  quality: 'S' | 'A' | 'B' | 'C'   // GoProxy 分级照搬：S≤500 / A≤1000 / B≤2000 / C>2000ms
  addedAt: number             // 准入时间；免费节点按「入池时长」参与淘汰
}
```

**为什么 exitIP 必填**（与 GoProxy 同判）：匿名配额按出口 IP 计（design.md §3）。两个不同代理地址若中转同一出口 IP，对上游是同一个配额桶——路由与冷却必须按 exitIP 维度做，所以准入探测拿不到出口 IP 的节点直接不收（也天然去重）。pinned 节点同样要过准入拿 exitIP（去重与展示不能豁免；但专线在准入第 1-3 步失败时**警告而非拒收**——用户明说「我的专线就是通的」，可能是 ip-api.com 被专线屏蔽，此时 exitIP 允许为空、路由键退化为 address）。

### 3.2 两层健康：出口冷却 + 模型封禁（ExitHealth / ModelBan）

配额的两种「坏」要分开记（判定规则见 §4.2）：

```ts
// 第一层：per-exit（出口状态）。key: exitId
interface ExitHealth {
  state: 'unknown' | 'ok' | 'dead'          // 出口链路通不通（探测成功/连接失败/超时）
  lastProbedAt: number
  consecutiveLimited: number
  cooldownUntil: number                     // 429（出口级）指数退避截止
  inflight: boolean                          // §4.1：同出口探测串行的锁位
}

// 第二层：per-(exit × model) 封禁（只记「这个模型在这个出口被拒绝」）。
// key: `${exitId}\u0000${modelId}`
interface ModelBan {
  state: 'ok' | 'banned' | 'suspect'        // banned=403/401 已确认；suspect=首次异常待复核
  bannedAt: number
  consecutiveFailures: number               // suspect → banned 的确认阈值（§4.2）
}
```

- **第一层（429/传输失败）按出口记**：429 = 匿名配额按出口 IP 计（design.md §3），整出口冷却，请求换出口——这正是「限额后自动换 IP」。dead（连接失败/超时）= 代理本身烂了。
- **第二层（401/403）按出口×模型记**：403/401 多是模型级拒绝——区域封锁（如我们实测过 `muse-spark-1.2-contributor-free` 从本机 403 region-blocked）或下架（`hy3-free` 401 not supported，均见 catalog.ts 注释）。这类失败**不冷却整个出口**（同出口其他模型照常用），只把该 (exit, model) 标 banned，pick 时跳过。
- **第三种 403：IP 信誉（`note: 'abusive'`，2026-10-19）**。匿名车道有两条 403，措辞不同、含义不同，必须分开读：

  | 原文 | 含义 | 处置 |
  | --- | --- | --- |
  | `…can only be used from within OpenCode…` | 请求**形状**不对（指纹/世代不自洽） | 与出口无关；改配方，别动池子 |
  | `…we've detected abusive traffic from this IP address… If you're on a VPN or proxy, turn it off…` | 出口 **IP 信誉**被封（上游按地址打标） | 该出口长冷却 3h（`markAbusive`），行上标「IP 被判滥用」 |

  实测（2026-10-19 15:05，单变量回放真适配器报文）：10 个订阅出口里 6 个拿到 IP 信誉 403，横跨 HK/JP/FR/IN；同一天 15:45 复核，同样的出口在 `/inference` 仍 403、`/zen` 却放行——所以这条判定只在**两个 origin 同一次请求里都拒绝**时才成立，判定的粒度是「这个出口此刻能不能服务车道」，不是「这个 IP 永久死了」。冷却窗口（3h）比 429 退避长得多，因为上游的标记以小时计；探测仍可提前证明它恢复（`markOk` 会清掉 note）。
- **`markUnverified` 不是复活**：可信来源（订阅）准入失败时保留节点但撤掉 `ok`，但它**不会**把已判 dead 的出口降回 `unknown`（`unknown` 仍然可用，于是就成了「每次重新准入又把尸体领回来」）。实况 2026-10-19：一个已被 sing-box 退役的本地端口连续吃下 48 次连接失败，每轮都是「strike dead → trusted 重新准入 → unknown → 再被选中」。
- **退役端口会被清掉（`Onboarder#pruneVanished`）**：sing-box 的本地端口跟着**节点身份**走（见 §4.7「端口跟节点身份走」），订阅刷新删掉节点就会退役它的端口；池子按上一轮转换出的地址集合与新集合做差，把不再有监听的行删掉（`pool.remove` 同时解除指向它的固定）。手工添加的代理不在 onboarder 的地址集合里，永远不动。每轮订阅刷新都会新建一个 onboarder，所以上一轮的地址集合由 `subscription-fetcher` 交给新一轮（`run(exits, inherited)`）；没有这一步，差集的「上一轮」永远是空的，清理从不触发。实况 2026-10-30：一次刷新退役了 `127.0.0.1:30042`，行留在池里，宿主 10 次重试全部 `ECONNREFUSED` 在同一个死端口上。
- **换节点的端口只重置、不删行（`ExitPool#reset`）**：端口还在、背后的节点换了时监听并没有消失，删行等于为「一个节点变脸」付「整张表少一行」的代价。行留在表里，但它的事实（exitIP/位置/延迟/等级）、健康、冷却、按模型封禁、会话粘性全部清空归零——旧节点的状态不会被新节点继承（`#dropReassigned` 调 `reset` 而非 `remove`）。实况 2026-11-08：刷新把端口重新编号，`remove` 版本让池子逐轮掉行（10/10 → 2/2 → 1/1），最后只剩本机出口。
- **测速失败不是判决**：单轮测速只测到一部分时，已在池中的行不参与本轮的 `select()` 收缩——否则它们的监听被重建关掉，下一轮 `pruneVanished` 把行删掉，池子便随着「哪轮测到的少」逐级下滑。只有**判决型**拒绝（geo-blocked、延迟超限、agent 建不起来）才让在线行退役；echo 非 200、超时、socket 报错只算「这轮没测到」。
- 两层都不持久化（内存态，重启重建；探活成本低）。backlog 同 §8。

### 3.3 出口选择（pick）

每次上游请求前同步调用，必须无 IO。输入 `(session, model)`，过滤条件叠加两层健康：

1. **pinned 优先**：存在健康可用（非 dead、非冷却、该模型未 banned）的 pinned 出口 → 直接选它，跳过轮换池。专线/Clash 端口场景的本质是「我的出口比任何免费 IP 都好」，轮换反而是劣化。pinned `strict: true` 时**甚至不进入 §3.4 的失败换出口循环**——失败直接透传（§3.6 行为契约）。
2. 过滤：第一层非 `dead`、不在冷却期；**该 model 在该出口无 banned 封禁**（第二层）。全部被 ban → 当作该出口对该请求不可用，继续看别的出口。
3. 排序优先级：健康 `ok` 优先 → `consecutiveLimited` 升序（先用没怎么被限的）→ `latencyMs` 升序 → 随机扰动（同优先级打散，避免雷群）。
4. **会话粘性**：同一 DSH 会话（x-opencode-session 同值）优先复用上次出口——匿名通道对 session id 有亲和（x-session-affinity 头），频繁换出口可能被视为异常流量。粘性失效条件：该出口进入冷却/dead/对该请求的模型 banned。
5. 全部不可用 → 返回 null → 由**本地出口兜底**开关决定（2026-10-18 新增，默认关）：开 = 直连（旧的 fail-open 行为，池子是增强不是依赖）；**关 = 该请求直接失败**（错误 `NO_EXIT_MESSAGE`，不落到本机、不计入直连桶）——池子的意义就是本机 IP 不上行，池子办不到时静默改用本机 IP 等于把兜底变成泄露。同一个判定也管「出口在表里但 ProxyAgent 建不起来」这条分支；**显式固定本机（`local` 哨兵，§3.6）不受开关限制**：那是用户主动要求走本机，不是系统的兜底。strict 模式仍然连失败换出口循环都不进（§3.6）。

**空池同样是「无可用出口」**：`enabled` 为真时 dispatcher 一律安装（2026-10-18 起不再等池子非空），否则「启动时池子还没探活出任何 IP」这个窗口里流量会直接走本机——正好是兜底开关要防的场景。所以兜底关着时，刚启用池子的前几分钟请求会失败，直到第一个出口入池；兜底开着则退回直连。装配期日志会写出当前是哪种语义。

「当前请求的 model」从 AsyncLocalStorage 读（stream 入口 set，dispatch 时 get，不上行到 pi-ai）：pi-ai 的请求体构造与 HTTP dispatch 分属两层，没有现成的「这次 fetch 是哪个模型」通路，ALS 是唯一干净的 per-request 上下文 seam。

### 3.4 失败换出口重试（「自动路由」的核心，限额/被拦后自动换 IP）

这是用户可见语义的直接实现（§0 的三条链路）。发生在**流开始前**的失败（fetch reject / 非 2xx 响应头阶段）：

```
if (pinned?.strict) → 一次 upstream(pinned)，任何失败原样透传，不进循环（§3.6）
attempts = 0
loop:
  exit = pick(session, model)               // 已被冷却/封禁过滤的出口不会再被选中
  if exit == null: 尝试 direct 一次，仍失败 → 返回原始错误（透传上游状态码，design.md §6.2 不变量）
  try upstream(exit) → 2xx：markOk(exit[, model]); 返回流
  catch/非2xx:
    if 429   → markExitLimited(exit); continue   // 「这个 IP 对该模型到限额了」→ 冷却 E，下一个 IP 顶上
    if 401/403 → markModelSignal(exit, model); continue  // 「这个 IP 被(地区/白名单)拦」→ E×M 记嫌疑，换下一个 IP
    if 传输错误/5xx → markDeadStrike(exit); continue     // 代理本身烂 → 淘汰路径，换下一个 IP
    if attempts >= maxRotateAttempts (默认 3) → 透传最后错误
```

对用户的三种「不可用」分别落到三个机制上，互不混淆：**限额（429）→ 出口冷却**（同一 IP 其他模型不受影响，因为配额按 IP 计但 429 不标记具体模型）；**地区/白名单拦截（401/403）→ 出口×模型封禁**（该 IP 服务其他模型不受影响）；**代理故障 → 出口 dead**（与上游无关）。三条链全部走「标记 + 换下一个可用 IP 重发」，用户只看到对话正常继续。

**已开始流的 SSE 中途失败不重试**（body 已部分交付，重放会重复输出）。此时按 §4.2 规则表记信号（429 → 出口冷却；401/403 → 模型嫌疑；传输断 → dead），让下一次请求换路——诚实报错优于重复输出。

**不做**「流中断后自动从断点续写」：匿名通道无幂等语义，做不到安全重放。

### 3.5 ~~池状态机与 refill 调度~~（2026-10-29 随免费源一并移除）

免费源（`sources.ts` 的 40 多个公开代理清单）、refill 调度（`refill.ts`，固定 10min 节拍）和四态状态机（healthy/warning/critical/emergency，以免费池目标容量 `free.targetSize` 为分母）已删除。移除原因：

- 没有产出：2026-10-29 重启后的一轮补池，粗筛通过 791 个候选，细筛全部被拒；可用的 10 个出口全部来自订阅和手填。
- 代价不小：每轮拉约 33.5 万个候选、300 并发探测，宿主身上常年挂着几百条到野生代理的连接（§4.5 末条）。
- 状态误导：卡片拿到的 `emergency` 只反映免费池（0/20），真正承载流量的整池是健康的。

保留下来的规则：手填与订阅节点不参与淘汰替换，dead 只禁用不删除（手动探测成功或真实请求 2xx 即回池）；pinned 叠加同款豁免（§3.6）。整池容量由 `poolSize` 约束（§4.7）。`/status` 不再带 `state`/`stateBasis`/`availableFree`/`targetSize`/`refill`，`/probe` 不再接受 `scope: 'refill'`；旧 profile 里残留的 `ipPool.free` 键被忽略。

### 3.6 固定出口（pinned）：专线/主力节点，两种固定强度

**用户场景**：「我有专线（或一个稳定的付费代理/本机跑着的 Clash），根本不需要滚免费 IP——但也想保留免费池当备胎。」pinned 把选择权交还用户：**标记一个出口为主力，其余全部退化为兜底**。

**pinned 的三种来源形态**（设置页同一入口，都归一化为一个本地代理地址）：

| 形态 | 用户填什么 | 内部表示 |
| --- | --- | --- |
| 直接代理地址 | `http://1.2.3.4:8080` 或 `socks5://h:p` | 原样入表（manual 来源） |
| **Clash/mihomo 端口**（最常见：用户本机已经跑着 Clash，混合端口 7897/7890） | `http://127.0.0.1:7897` | 同上——**对路由层而言它就是一个本地明文代理**，Clash 在后面怎么选节点是 Clash 的事；我们的探活照常穿透它测「这个出口对匿名通道可用吗」，出口 IP 反映 Clash 当前命中的节点。Clash 换节点时出口 IP 变了，真实请求的被动信号自动刷新（§4.3 被动；手动探测兜底）。**这是 pinned 最推荐的形态**：零订阅解析、零 sing-box，还白得 Clash 自己的故障切换/规则分流。**适用边界（§1.2.2）**：Clash 端口只配 pinned——它无法按节点寻址，自动路由/轮换机场 IP 用不了它，轮换需求走自托管 sing-box |
| 订阅/GoProxy 里的某个节点 | 出口列表行内「固定为主力」 | 该节点转 pinned（§3.6 来源标记不变） |
| **本机（直连）** | 统计弹窗本机行的「固定」按钮，或设置页直接填 `local` | `pinnedExitId: 'local'` —— 一个**哨兵**，不是地址（2026-10-14 新增） |

**两种固定强度**（`pinnedStrict`，设置页单选）：

行为契约：

| 场景 | `strict: false`（默认，主力+备胎） | `strict: true`（绝对固定） |
| --- | --- | --- |
| pinned 健康 | 全部流量走 pinned；其余来源闲置待命（低频巡检保持备胎可用，pinned 探测频率减半） | 同左，且轮换池完全不探测（连备胎巡检都省了，用户明说了不需要） |
| pinned 429（到限额） | pinned 冷却 → 自动落轮换池，到期自动回主力 | **不换**。透传 429 给 DSH 显示「匿名配额受限」——用户明确选择「宁可失败也不走别的出口」（比如只信任专线出口的合规/安全要求） |
| pinned 对模型 401/403（地区拦） | 该模型走轮换池，其他模型仍走 pinned | **不换**。透传错误（这类失败换出口也没意义——用户既然绝对固定，就要诚实看到失败） |
| pinned dead（断线/挂） | 轮换池顶上；恢复自动回主力 | **不换不直连**。透传传输错误——绝对固定下直连也是「未经用户授权的出口」，同样禁止 |
| 重试 | §3.4 换出口链路照常 | **maxRotateAttempts 无效**（没有第二个出口可换），传输错误不做自动重试 |

要点：

- pinned 是 **ExitNode 上的标记**而非独立来源：manual 手填的专线/Clash 端口、订阅里的稳定节点、GoProxy 里的节点都可以 pin。
- **Clash 端口形态的诚实边界**：出口 IP 由 Clash 决定且随时可能变（它有自己的负载均衡/自动切换），所以该形态下「按 exitIP 冷却」语义退化为「按本地端口冷却」——Clash 换了节点后 429 可能已不成立，冷却到期自然重试即可，不需要我们去感知 Clash 内部状态。文档与设置页说明这一点。
- **strict 的存在理由**：不是所有限流规避都该自动兜底——有的用户出口选择是**安全/合规要求**（公司专线、只信任特定司法区出口），静默换到免费公共代理反而违背用户意图。strict 把「换不换」的决定权还给用户，代价是失败可见（这是 feature 不是 bug：诚实报错优于静默走未授权出口）。
- **固定本机（`local` 哨兵）**：`pinnedExitId: 'local'` 表示「所有流量都从本机出口走」，一个出口都不用。`pick()` 见到哨兵直接返回 `null`（§3.3 的直连路径），**不**回落到轮换池——否则用户点下「固定」却看到流量照旧走出口，等于这个按钮没接上。它不与任何真实出口 id 冲突：出口 id 是 `host:port` 或 `scheme://host:port`，`local` 两者都不是；`syncManualExits()` 因此必须在 manual 解析**之前**识别它（`parseManualProxy('local')` 会拒绝，静默退化成「没有固定」）。语义上它是「绝对固定」的极端形态（不换、不兜底），设置页填 `local` 与弹窗点按钮等价。
- **只 pin 一个**（MVP）：多 pinned 策略是 backlog（见 §8）。
- pinned 节点**永不淘汰**（§3.5 豁免）。
- 语义 honesty：`strict: false` 不是「绕过限流」——专线 429 一样冷却换路。文案：「固定主力出口，其余来源作为备胎」/「绝对固定：失败也不切换出口」。

### 3.7 本机出口协议族（localIpFamily，2026-10-18）

**问题**：2026-10-18 凌晨 dsh 会话又一次报「API 密钥无效」。真实原因是上游 403 `FreeTierError`（宿主把它归类成 AUTH 才显示成密钥无效），而那次重试阶梯换了 4 次出口都没换**出口 IP**——profile 里 `pinnedExitId: local`（固定本机），4 次全从本机发出。

**为什么本机出口会失败而 App 正常**：同一分钟、同一份字节的对照实验给出唯一变量——**协议族**。IPv6 出口（`240e:305:18ac:3c00:…`）200 + 真实流式补全（log-id `e35e9c5f`），强制 IPv4 出口（`106.39.151.112`）403 FreeTierError（log-id `bfcbbe9c`）；把 2.0.32 App 抓到的 v2 形状原样重放（4 个会话头 + `read`/`shell` 工具 + `b3`/`traceparent`）在两种协议族上得到同样结论，所以**请求形状不是变量**。官方客户端（Chromium/Bun）连的是 `opencode.ai` 的 AAAA（`2606:4700:78::90:0:14x`，`lsof` 可见活动 socket），而 Node 对同一个域名**先返回 A 记录**，undici 于是走 IPv4——App 正常、插件 403，差别就在这里。

**设计**：`ipPool.localIpFamily`，三档：

| 位置 | 行为 |
| --- | --- |
| `auto`（默认） | 本机有可路由 IPv6（排除 `fe80::/10` 链路本地；`fd00::/8` ULA 算数，本机 App 就是从 ULA 源地址出网的）→ 解析结果 **AAAA 排前**，并保留 Node 的 `autoSelectFamily`（250ms happy-eyeballs）回退 IPv4；没有 IPv6 → 完全不发表意见，即改这项之前的老行为 |
| `ipv4` | `connect.family = 4`，强制（= 2026-10-18 之前的行为） |
| `ipv6` | `connect.family = 6`，强制、不回退 |

为什么是「排前」而不是「只查 AAAA」：`autoSelectFamily` 只在**连接失败**时才试下一个地址，而免费车道的拒绝是一颗健康的 IPv4 socket 上返回的 HTTP 403——从 IPv4 起步的 happy-eyeballs 永远到不了 IPv6。反过来，把答案**全部保留**才保住回退：没有 IPv6 的网络、被黑洞的 IPv6 路由都能在 250ms 后落到 IPv4。

**作用域（刻意收窄）**：只换**本机出口 Agent**（`PoolRoutingDispatcher.#localEgress`，承接固定本机与本地出口兜底两条路径）。出口池流量不经过它；`#direct`（loopback、非池主机、非本插件车道）也不动——那是别的插件与网桥的流量，把它整体换族不是「本机使用 IPv4 还是 IPv6」的承诺范围。设置即时生效：换族意味着**换 Agent**（旧 socket 池是按旧族拨的），同一档位重复保存不重建、不抖动连接池。

**边界**：上游对 IPv4/IPv6 的差别是观察事实、不是协议保证——IPv6 有路由但没有出网能力、或哪天 IPv6 也被拒，就把下拉切到「仅 IPv4」回到今天的行为；这也是把三档而不是布尔开关放进设置页的原因。

**极性会翻（2026-10-31）**：同一台机器、同一分钟、官方客户端自己那份 12 工具报文（`docs/local/capture-214/tls/bodies/01-completions.json`）原样重放，`direct;family=4` → 200，`direct;family=6` → 429 `FreeUsageLimitError`（retry-after 指向下一个 00:00Z），`prefer6` 亦然；而同一分钟官方桌面版 2.2.5 用 `mimo-v2.6-flash-free` 连续 3 条成功（`session_message` 里 `cost=0`）。也就是说**和 10-18 完全相反**：这次是 IPv4 有额度、IPv6 被拒。硬钉任一族都是单程票——`auto` 默认走 IPv6，于是插件每条请求都撞在 429 上，而官方客户端走 IPv4 一切正常。

因此 relay 侧补了**协议族 429 兜底**（`relay/family-fallback.mjs` + `relay/oc2dsh-relay.mjs`）：直连请求拿到 429 时，换另一族重试一次（这一次不受超时信号约束——8s 的超时会在健康长流刚开始回字时把它掐断），成功则把这次拒绝记 30 分钟，后续请求直接起始于能用的那一族（`FAMILY-FIX` / `FAMILY-MEMO` 写在 relay 日志里）。`prefer6` 原有的回退只在**连接失败**时触发，而车道的拒绝是一颗健康 socket 上的 HTTP 429，所以那条回退永远看不到它——这是补丁存在的理由。memo 只记 30 分钟而不是 `retry-after` 的 12 小时：后者会把回退钉死一整天，无法察觉真的恢复。

## 4. 探活引擎（Prober）

探活回答一个问题：**这个出口现在能不能把请求送到匿名通道、能送哪些模型**。结论写进两级健康表（§3.2），路由层据此选出口。

### 4.1 探活的并发与模型范围（定案 2026-09-04；2026-09-05 修订约束 2 的适用范围）

硬约束，实现时不要「优化」掉：

1. **同一出口（IP）串行**：同一出口的探测任务（哪怕测不同模型）排队执行，上一发返回（或超时）才发下一发。同一个 IP 的配额是共享桶，并发打它就是自己挤兑自己。
2. **不同出口并发，但有全局上限**：不同出口 IP 的配额各自独立，可以并发；`maxConcurrentProbes`（默认 **3**）封顶。此约束保护的是「碰 Zen 匿名通道的请求」（探活步骤 3/4）。**订阅/机场节点永不参与暴力并发**（用户付费账号资源，封号风险），它们只以受控方式探活。（免费源时代的粗筛暴力并发 `admissionFanout` 已于 2026-10-29 移除，§3.5。）
3. **探活模型是小集合，默认 1 个**：`probeModels` 默认取 S3 静态清单第一个（`catalog.ts:staticFreeModels[0]`，当前 `big-pickle`）。用户可以加（比如主用 muse，就把 `muse-spark-1.2-contributor-free` 填进去）——多个探活模型在**同一出口内仍串行**（约束 1 覆盖）。不做全模型 × 全出口扫描（50×100=5000 请求 = 配额自杀）；想验证别的模型就发一条真实消息，被动信号会记进健康表。

实现要点：Prober 是一个**两级调度队列**——外层 `maxConcurrentProbes` 个工位，内层 per-exit FIFO（出口在飞探测数 ≤ 1，由 §3.2 `inflight` 锁位表达）。探测顺序：同一出口的多个模型连续探完（省得反复抢同一出口的锁），不同出口交错推进。设置页点「批量探活」看到的是队列进度（x/y），点单出口「探测」是该出口的一次插队（仍遵守串行与全局上限）。

### 4.2 探测请求与判定规则

```
POST {zen}/v1/chat/completions
{ "model": <probeModels 中的下一个>,
  "messages": [{"role":"user","content": <probeContents 中随机一条，默认 "hello">}],
  "max_tokens": 1, "stream": true, "stream_options": {"include_usage": true},
  "tools": [bash, read], "tool_choice": "none" }
```

- **探测文案**（live 2026-10-14 用户口径）：`probeContents` 是文案池，**每个出口每次探测随机取一条**——该出口本轮的所有模型（`probeModels` 多个时）共用同一条，出口之间各不相同；留空 = 默认 `hello`（原先写死的 `ping`）。它只影响那句话本身——判定看的是请求**形状**（流式 + gate tools + canonical `ses_*` 头，§4.5 步骤 4），所以多条文案只是让探测流量不像同一条固定合成请求，探测语义完全不变。
- 1 token、**流式**（免费泳道自 2026-10-09 起要求流式 + gate tools，见 §4.5 步骤 4）、timeout 8s。**明确不算「绕过付费」**：消耗的是匿名通道自己的免费配额，与正常使用同性质，只是被我们主动花掉一点点用于探测。
- 探测**必须在宿主侧**跑（走全局 dispatcher，与真实流量同路径），设置页按钮经 bridge（§5.3）触发。

按响应分层判定（与 §3.4 被动信号同一张规则表）：

| 探测结果 | 写入 | 语义 |
| --- | --- | --- |
| 2xx | ExitHealth.ok + ModelBan(entry).ok | 链路通、该模型可用 |
| **429** | ExitHealth.cooldownUntil += 指数退避（§4.6） | **出口级**：配额按 IP 计，整出口冷却 |
| **401 / 403** | ModelBan(entry, model)：首次 suspect → 连续 2 次 banned | **模型级**：区域封锁/下架/白名单不含该模型。不冷却出口——同出口换别的模型照常探 |
| 5xx / 传输错误 / 超时 | ExitHealth.state = dead | 出口链路问题（代理烂），与限额无关。2026-10-23 起 dead 不再有周期复探：free 连续 N 次出池、subscription 换储备、手动/订阅靠手动探测回池 |

- suspect（首次 401/403）期间照常可用（可能是瞬时抖动），banned 才被 pick 跳过。
- **5xx 只有探测会判死，被动信号不判**：探测链失败（5xx / 超时 / 传输错误）直接 strike dead（`ip-pool.ts` `probeOne` → `markDeadStrike`）；被动侧 `pool.recordPassive` 对 5xx **只计入 dead 桶、不判死**——500 常是模型侧故障（muse 没有 contributor 权限时每个出口都回 500），判死会把单出口池清空、`pick()` 返回空，于是全部流量静默走直连而池子看上去还开着。被动的出口存活判定权在传输层（`pool/transport.ts` → `recordPassiveTransport`）与适配器轮换循环（5xx 在它的换出口集合里）。
- 被动信号（真实请求成败）与探测共用这张规则表与两级健康结构。**2026-10-23 起探测只由人或准入触发，不再有定时器**：真实请求已经给出的结论不再被复核，存活判定的唯一周期来源就是流量本身。
- `GET /v1/models`（目录刷新）不影响出口结论。

### 4.3 触发时机

> **2026-10-23 运维决策：取消周期探测（原 30min 节拍 + 2min dead 复试），存活由真实请求判定。**
> 理由：被动信号（§4.2 同一张规则表）在每次真实请求上零成本地给出与探测相同的结论，定时探测只是在烧匿名配额复核流量已经回答过的问题。代价（有意接受）：
> ① dead 行不再自愈——subscription 靠 onDead 换储备，手动/pinned 靠卡片「探测」按钮；
> ② banned 的 (出口, 模型) 配对只由真实 2xx 或手动探测解除；
> ③ 新入池后从未走过流量的行在表里保持「未知」，直到被 pick 到或手动探测。

| 触发 | 内容 | 频率 |
| --- | --- | --- |
| 启动/启用后首轮 | 全出口 × probeModels（两级调度，§4.1） | 一次性 |
| 按需 | 设置页单出口「探测」/「批量探活」按钮 | 用户点击 |
| 被动 | 真实请求的成败写入两级健康（免费的探活） | 每次请求 |

### 4.5 准入探测（admission probe）

出口经准入探测验证后才算 verified ExitNode。抄 GoProxy validator/validator.go 的验证链，压缩为我们需要的最小序列（每步失败即弃，不浪费后续步骤）：

| # | 步骤 | 打的是谁 | 拿什么 | 弃用条件 |
| --- | --- | --- | --- | --- |
| 1 | 连通 + 延迟 | **候选出口 + 公共 IP 服务** | 经候选代理 GET ip-api.com（一石二鸟） | 连不上 / 超过 maxResponseMs（3000） |
| 2 | 出口 IP + 地理 | 同上 | 同一响应体（query=IP + countryCode/city） | 拿不到 exitIP（§3.1 必填）；地理黑名单命中（固定 `['CN']`） |
| 3 | HTTPS 隧道 | **Zen 匿名通道（碰配额）** | 经代理 GET `{zen}/v1/models` | 隧道建立失败 |
| 4 | 匿名通道冒烟 | **Zen 匿名通道（烧 1 token）** | §4.2 的 1-token chat | 4xx/5xx |

> **订阅链路不走步骤 3+4**（2026-10-24）：添加订阅/刷新/换人一律只跑步骤 1-2
> （`admitBySpeed` 的测速），测试与延迟表展示的就是这一步的结果；步骤 3+4 只属于
> 设置页的「探测/批量探活」手动动作。
> 出口 IP 是否被 OpenCode 接受，交由真实请求的被动判定（`recordPassive`）。

**并发**：所有碰 Zen 的探测（步骤 3+4）走 Prober 两级调度（同出口串行 + 全局 `maxConcurrentProbes` 上限，§4.1）。免费源时代的粗筛暴力并发（`admissionFanout` 300）随免费源一起移除（2026-10-29，§3.5）；订阅/机场节点是用户付费的账号资源，从来不走暴力并发。

- **manual/subscription 来源**：（2026-10-24 起分两条路）**订阅的添加/刷新/换人**只跑步骤 1-2 测速（`admitBySpeed`），不碰 OpenCode——测速失败不拒收（只标 unverified，§4.5 安全网）；**设置页的「探测/批量探活」**是用户显式动作，仍走 `admitTrusted` 的冒烟；失败不禁用（可能是暂时的），只标 suspect。**pinned 节点例外**：准入失败也收（exitIP 留空、路由键退化为 address，§3.1），只在冒烟失败时警告——专线场景用户判断优先。
- **429 入池即冷却（2026-09-05 实测定案）**：冒烟 429 的候选是「好代理、Zen 隧道已验证、只是匿名配额此刻被别处消耗」（出口常被多人共用）。这类候选**入池并立即 markLimited**：占池位、冷却到期后由真实请求重判（2xx 即 markOk 回满血，2026-10-23 起无周期探活复核）——别人的配额消耗是波动的，冷却后大概率恢复。产出效果：可用出口产量约翻倍。
- 准入通过的节点写 ExitNode + ExitHealth.ok，立即可被 pick。
- **探测连接随判定一起销毁（2026-10-29 实测定案）**：每个候选的 ProxyAgent 在判定出来后 `destroy()`，不用 `close()`。探测只读状态码、从不读完响应体，代理也可能永不回包；`close()` 要等在途请求和响应体结束，于是 socket 一直挂着。实测一个跑了约 40 分钟的宿主（当时免费源还在）：粗筛一轮扫完后仍留着 49 条 ESTABLISHED、16 条 CLOSED 的野生代理连接，其中到 `:8443` 的两条从排查开始一直没断。这些连接会让 `lsof -ti tcp:<端口>` 这类按端口找进程的命令把宿主自己也列出来（当天一次 `… | xargs kill -9` 因此杀掉了宿主）。`test/admission.test.ts` 用真实 undici 和本地假代理覆盖「永不回包」和「响应体没读」两种情形。
- **冒烟经 relay 时不走候选代理**：Bun relay 在本机回环上，冒烟请求到 relay 这一跳用普通 Agent（不带代理）；要用哪个出口由 `x-oc2dsh-egress` 头告诉 relay。之前这一跳也挂着候选的 ProxyAgent，等于让出口去它那一侧连 `127.0.0.1:<relay>`，冒烟必败，relay 在线时探测会把健康的订阅出口降级/换掉。`relayBaseUrl()` 原样当前缀用（可能带路径），不从 host:port 重建。

- **测速结论落盘（2026-11-09）**：一次插件重装会重建池子并重跑 45 个候选的测速，约 25 秒，每次都一样。所以每个节点的结论按 `nodeKey` 写进 `~/.dsh/oc2dsh/singbox/onboarding.json`，带各自的测量时间；重装落在 TTL（20 分钟，刻意短于 30 分钟的订阅刷新周期）内就复用结论，只测新出现的节点。**只有判定型拒绝才缓存**（`geo-blocked` / `latency … > 3000ms` / `agent-build`）：超时、echo 非 200 是「这次没测到」，缓存它会把一次探测抖动冻结成 20 分钟的封杀。整轮零测得的轮次不写缓存，避免把一次断网固化下来。

### 4.6 参数（默认值）

| 参数 | 值 | 说明 |
| --- | --- | --- |
| probeModels | `[S3 首个]`（当前 `['big-pickle']`） | 探活模型集合；可加主用模型，同出口内多模型仍串行 |
| probeContents | `['hello']` | 冒烟探测的**用户那句话**的候选池：每个出口每次探测随机取一条（同出口多模型共用）；留空 = `hello`（§4.2） |
| maxConcurrentProbes | **3** | 细筛/探活全局并发上限（碰 Zen 的请求，§4.1） |
| poolSize | **10** | **整池容量**（任何来源合计同时在线数，§4.7）。它同时是本地监听数的上限：上线时先全量转换测速，取最快的前 N 个后重建配置只保留它们 |
| probeTimeoutMs | 8000 | 单探测超时 |
| maxResponseMs | 3000 | 准入延迟门槛 |
| ~~probeIntervalMs~~ | ~~30min~~ | **已移除（2026-10-23）**：周期探测取消，存活由真实请求判定（§4.3） |
| limitedCooldownBase | 60s | 首次 429 冷却 |
| limitedCooldownMax | 30min | 指数退避上限 |
| ~~deadRetryMs~~ | ~~2min~~ | **已移除（2026-10-23）**：dead 出口不再定时重探；出池/换储备/手动探测见 §4.3 决策注记 |
| modelBanConfirmations | 2 | suspect → banned 确认次数（防瞬时抖动误杀） |
| maxRotateAttempts | 3 | 单请求换出口上限（§3.4） |
| blockedCountries | `['CN']` | 准入地理黑名单（固定值；2026-10-29 起不再是设置项） |
| subscriptionRefreshMs | 30min | 订阅刷新间隔（拉 URL 重跑解析） |
| subscription.userAgent | `clash-verge/v2.4.2` | 订阅拉取的 User-Agent。机场普遍按 UA 做白名单：不在名单里会返回错误页。**这个值会过期**（它是客户端版本号，panel 会抬高下限）：实测同一机场 `clash-verge/1.6.0` → 502、`clash-verge/v2.0` 长期 200，2026-10-13 起 `v2.0` → `403 PLEASE UPGRADE CLIENT`，而 `clash-verge/v2.4.2` / `mihomo/1.19.8` / `clash.meta/1.19.8` 均 200。默认留在 Clash-Verge 家族：**家族决定返回格式**，换家族会静默改变其它机场拿到的体形状。部分机场按 UA 决定返回格式（Clash 形状给 `proxies:` YAML，v2ray 形状给 base64 链接）。空值回落默认值，设置页可改（立即生效，不用重启）。 |
| pinnedStrict | false | 绝对固定模式（§3.6）：true 时 pinned 失败透传、不换出口不直连 |
| localFallback | **false** | **本地出口兜底**（§3.3，2026-10-18）：池里没有可用出口时，true = 退回本机直连（暴露本机 IP），false = 请求失败。显式固定本机不受它限制 |
| localIpFamily | **auto** | **本机出口协议族**（§3.7，2026-10-18）：本机出口（固定本机 / 本地兜底）用哪个协议族。`auto` = 本机有可路由 IPv6 时优先 IPv6、失败回退 IPv4（与官方客户端一致）；`ipv4` / `ipv6` 为强制指定、不回退。只影响本机出口，出口池流量不受影响 |

全部进 settings namespace，设置页可调（maxConcurrentProbes 也开放：有些用户宁可慢也不并发）。

### 4.7 池子上线（bounded onboarding，2026-10-13）

**目标**：池子有明确容量（`poolSize`，默认 20），且**本地连接数有界**——容量就是本地监听数的上限。

**为什么必须先全量转换再收缩**：加密节点只有经 sing-box 才能拨通，而本机实测的机场（`*.edge.0443.me.uk`）把多个不同节点挂在**同一个 edge 主机:端口**上，靠 TLS SNI（anytls `server_name`）区分——裸 TCP 握手对它们完全一样，**只有走隧道内的请求才能测速排名**。所以上线是两相：

1. **测速（粗筛）**：全量转换后，对每个候选走它自己的本地端口做粗筛（延迟 + 出口 IP + 地理，§4.5 步骤 1+2），按延迟升序排名。走 Prober（同出口串行 + `maxConcurrentProbes` 全局上限）——订阅节点是付费资源，永不参与暴力并发。
2. **选前 N**：取最快的前 `poolSize` 个。
3. **收缩**：用选中槽位重建 sing-box 配置（**只保留这 N 个 inbound**）。端口跟**节点身份**走（下面「端口跟节点身份走」），所以收缩或后续补人时，留下来的出口端口不变——池里的出口 id、健康、被动计数、会话粘性都不会被重指到别的节点上。
4. **入池（不再探测 OpenCode）**：选中的出口直接按第 1 步的测速事实入池（延迟/等级/出口 IP 就是表格里显示的那些），health 记 `ok`——2026-10-24 起订阅链路不发任何 OpenCode 请求（添加订阅后，不对 OpenCode 进行任何主动探测，只显示测速的延迟）。后续换人（§下）也一律用候补的**缓存测速事实**，同样零探测。

**换人怎么办**（出口随后被真实请求判定不可用：被动 401/403、传输判死、操作者点「轮换」；2026-10-24 起上线期不再产生任何"被拒"——没有探测就没有拒绝）：

- 判定：来自真实流量的被动信号（`recordPassive` 401/403、`onDead` 传输跃迁）或操作者主动轮换，**不是**任何主动探测。
- 有候补：从候补队列（按速度排名）补下一个进来——用它的**缓存测速事实**直接入池（重建配置，槽位稳定，零探测），被换的移出池子。
- 没有候补：**保留但降到池尾**（`demoteToTail`）——`pick()` 把它排在最后（其它都不可用时仍可用），`markOk()` 在后续探活验证通过时清除降级，表格状态显示「已降级」。池子维持 `poolSize` 个，不因一次拒绝掉到 0。
- 运行期同样生效：手动/启用探活对订阅出口返回 refused/unverified 时，回落到 `SubscriptionFetcher.replaceExit()` 走同一套换人/降级逻辑；真实请求判死（dead 跃迁）经 `onDead()` 走同一入口（2026-10-23 起无周期探活）。

**dead 出口（2026-10-14 追加）**：出口因传输失败转为 `dead` 时（`markDeadStrike` 的状态跃迁，每次跃迁一次）：① **自动轮换** —— 运行时通过 `ExitPool.onDead()` 回调把该出口交给订阅层的 `replaceExit(id, {defer: true})`，用下一个候补补位（没有候补则降级到池尾）；仅订阅来源参与轮换（手填/pinned 是用户显式配置）。**重建锁被占时（`#replacing`，一次只允许一个换人/裁剪）这次换人排队而不是丢弃**——锁一释放就补跑并写日志 `rebuild lock freed; running the deferred swap of <id>`，否则行会一直 dead 而没有任何东西再试它；**手动「轮换」按钮不排队**，锁占用时照旧回 false，bridge 因此显示「轮换进行中」（§5.3）。② **沉到列表末尾** —— 池内顺序 = `Map` 插入顺序，`#moveToTail()` 用「删除+重插」把它移到末尾，表格里 dead 出口因此排在最后；探活验证通过后 `markOk()` 清除降级标记，但它不会自动回到原位（顺序只影响展示与降级排序，`pick()` 本来就按健康度重排）。

**容量下调要收敛（2026-10-14 追加）**：`poolSize` 是**当前在线数**的上限，不只是下次上线的准入额度。运行时在每次实时重配置末尾检查「池内总数 > poolSize」，超了就调 `Onboarder.trim()`：按 `evictWorst()`（质量→延迟→最旧）淘汰最差的几个到容量为止，并用剩下的槽位重建配置——**连同它们的本地监听一起关掉**。否则把容量从 20 改成 10 只约束了下一轮上线，池子照旧服务 16 个、16 个端口照旧开着（实测 2026-10-14：设置卡改成 10，池内仍是 16）。

**端口与选择集必须严格一致**：换人时传给重建的选择集是「删掉被拒槽位 + 加入候补」之后的**新集合**，绝不能是「旧集合 + 候补」——后者会让被拒槽位的 inbound 留在配置里，池子丢了这个出口但 sing-box 还在监听它的端口（2026-10-14 实测：16 个池内出口对应 21 个本地监听，5 个孤儿端口）。

**派发不得打进没有监听的端口（2026-11-21 追加）**：上面那条守的是「监听比池子多」，反向同样致命——**池子比监听多**。行是按地址（`127.0.0.1:<port>`）记账的，而监听是按**节点选择集**生成的：一次重建把某个节点挤出选择集，它的端口就永久关闭，行却还留在表里照旧被 `pick()` 交出去。这类连接的失败是确定性的 `ECONNREFUSED`（Bun 侧报文 `ECONNREFUSED: Unable to connect.`，relay 包成 `502 {"type":"relay_error"}`），它既不是阶梯的裁决也不是出口的健康事实，却会被 `pool/transport.ts` 记成一次 transport cut 并判死，于是「判死→换人→重建→更多行悬空」自激。两道守卫：

- **派发前问监听**：`ExitPool.setLocalPortGuard()` 由运行时装成 `SingBoxSupervisor.serves()`，`pick()` 对 `127.0.0.1:<port>` 形态的行先问「这个端口此刻有人听吗」，没有就跳过（固定出口被跳过时照旧走 `onPinnedSkip` 大声报）。非回环地址的行（机场直连行、手填代理）永远不问——那不是本插件的 socket，判定权在 `pool/transport.ts`。
- **重建前问同一性**：机场每次拉订阅都会重掷 TLS 指纹，生成的文件必然不同，但出口没变。`SingBoxSupervisor` 因此先用 `screeningKey`（去指纹）+ 端口表整表比对，一致就直接复用**在跑的**子进程，不再 stop→spawn；只有选择集真的变了（换人、裁剪、新节点）才重启——「更窄的选择集」必须重启，否则被挤掉的监听不会关闭。这与插件重载的 lease 认领是同一条判据（`pool/singbox-lease.ts` `matchesLease`），只是收在了一代之内。

**重载要带走整张表（2026-11-21 追加）**：别的插件装/卸会重挂整个 profile，我们在同一进程里被 HMR 重挂一次。新一代的池子是从**配置**重建的（`buildPoolFromConfig`），配置里只有手填行与固定出口——运行期被准入的订阅行没有出处，于是重挂后表只剩手填那一行，面板读起来就是「出口全没了」，而 sing-box 其实还在监听每一条端口。所以 dispose 时把**表**和子进程一起交出去：`pool/rows-lease.ts` 按 state dir 存放上一代的订阅行（带 exitIP/延迟/质量这些测速事实）。新一代在健康库播种**之前**认领，行连同它当时的事实在回来（日志 `pool kept N exit(s) across the plugin reload`），`pool-health.json` 随后把冷却与判定贴回同一行上。这份 offer 60 秒无人认领就自己丢掉——真卸载、或插件被关掉后宿主继续跑，都不该留着一张指向空端口的表；而认领回来的行若监听已不在，派发守卫会跳过它（见上一条），代价是一次跳过而不是一次 `ECONNREFUSED`。只交订阅行：手填行由配置负责，别让两条路各写一遍。

实况 2026-11-21 22:58：一次重建后池内 19 个 sing-box 行里有 8 行（`30005/30008/30023/30027/30035/30036/30038/30047`）指向已经关闭的端口，连续 60 秒采样 119 次全断；直接用 relay 打其中两个端口，1–51ms 就返回了上面那句 502，而打一个在听的端口立刻 200。窗口内每一次重试都撞在这批行上，于是「轮换 3 次后放弃」。

**容量是双向的（2026-10-14 追加）**：容量既不能被超过，也不能被绕过。两条守卫：

- **探测回写不得复活已离场出口**：一次探测持有的是探测前的 `entry` 快照，而它跑的这段时间里出口可能已经离开表（dead 轮换、被拒换人、操作者点「轮换」）。`ExitPool.add()` 是 upsert，把快照写回去就会把已删除的行**复活**——复活的行没有本地监听，却仍会被 `pick()` 当兜底交出去。因此探测回写改走 `ExitPool.refresh()`（只更新探测可测的字段，行不在表里就返回 false 并丢弃结论）。实测 2026-10-14：池内 11 行、监听 10 个，多出来那行 demoted、unknown、无监听。
- **迟到的换人请求不得加槽**：同一个出口可能被两个调用者同时要求换人（dead 轮换 + 当时在飞的探测）。第一次换人已经把该行**和它的槽位**一起拿掉；第二次再算 `selected − 槽位 + 新槽位` 时槽位已不在集合里，结果会比选择集**多一个槽位**——即多一个本地监听。`Onboarder.replace()` 因此先判断「表里没有它、选择集里也没有它的槽位」＝迟到的重复请求，直接返回 false。行已不在表里、但它的槽位还在选择集里（刚被轮换/删除的中间态）时不算迟到重复，仍必须正常换人。

**安全网**：若测速**一个都没测出来**（echo 端点被专线屏蔽、瞬时网络故障），不按「44 个全死」处理——候选按订阅顺序保持未排名，池子仍占满容量并把它们放在池尾，避免测量失败把付费线路清空。

**容量口径**：`poolSize` 是**整池**上限（订阅+手填合计）。上线需要槽位时淘汰最差的可淘汰出口（`evictWorst`：按质量等级→延迟→最旧），**pinned 与手填行是用户显式配置，永不淘汰**（`evictWorst` 跳过 `source === 'manual'` 与 pinned）。订阅里的**明文节点**（http/socks5，不经 sing-box）走同一条容量规则：池满时只在最差的可淘汰行排名低于它时才替换（`evictWorst(than)`，未测出速度的节点不替换任何行）；某轮所有订阅 URL 都拉取成功、而某个明文节点已不在列表里，它的行就被删掉——有一个 URL 拉取失败的那一轮不删，机场抖一下不等于订阅清空。

**端口跟节点身份走**：`SingBoxSupervisor` 用节点的 outbound 配置（`nodeKey`，不含 tag）作身份，跨刷新维护「身份 → 端口」映射：同一个节点刷新、重排后仍拿原端口，新节点取最小的空闲端口，消失节点的端口可以被新节点复用。复用时 onboarder 比对「地址 → 身份」（`ConvertedExit.key`，经 `identities` 交给下一轮 onboarder），发现同一端口换了节点就把该行就地重置（`ExitPool#reset`：保留行，清空旧节点的事实/健康/粘性/封禁），旧节点什么都不留给新节点。

**重置后的第一份事实就恢复「测速级」结论**：`reset` 把状态打回 `unknown`，而重置它的那一轮紧接着就用测速量了这个新节点（`#refreshFacts`）——那不是一次新的信任断言，而是准入本来就信的那份证据（§4.5 订阅行直接按测速入池并 `markOk`）。所以行在「入轮时没有事实、本轮测到了出口 IP」时由 `markMeasured` 回到 `ok`：只把 `unknown` 推到 `ok`，冷却里的行、池尾的 `已降级` 行、已判 `dead` 的行一律不动（测速只证明隧道与出口，不证明车道，不能推翻真实流量给的判决）。少了这一步，行拿着新的出口 IP 和延迟却排在所有 `ok` 行之后，只有「别的都没得用」时才接得到流量，于是永远等不到那个能把它拉回 `ok` 的 2xx——2026-11-12 实测每轮约 12/20 行卡在这个状态。

「身份 → 端口」还落到 `~/.dsh/oc2dsh/singbox/ports.json`（原子写，2000 条上限）：映射只在内存里时，任何新的 `SingBoxSupervisor`（宿主重启、插件重载、重新 apply）都会从 30001 按列表顺序重新编号，池里每一行都指到别的节点或没人监听的端口上，onboarding 只好把整张表重置——2026-11-08 的塌缩就是这样发生的。文件落地后，重启与重排都不再改端口；读不出来（首次运行/文件损坏）只退化成重新编号，不会让转换失败。按索引分端口的旧做法在订阅重排时会让一个端口改服务另一个节点并继承这些状态。仍在线的行每轮用新测速事实刷新延迟/等级/位置（`exitIP` 已被别的行占用时不改）；测速出的出口 IP 已被池里别的行占用的候选不选入（同一 IP 是同一个配额桶，§3.1），排到候补队尾。

**无效节点不拖垮整份配置**：一个坏节点（端口越界、server 为空、缺 uuid/password、ss 缺 method、ws headers 不是字符串映射）会让 `sing-box check` 拒绝**整份**配置，于是整个订阅都转换失败。`buildOutbound` 对这类节点返回 null（不分端口、不出 inbound），转换时记一条跳过计数；ws headers 只保留字符串值。链接解析也逐行容错：`#倍率100%` 这类不合法的百分号编码按原文保留（`safeDecode`），单行抛错只跳过那一行。

**sing-box 进程监管**：`reload()` 与 `stop()` 在同一把异步锁里串行，两次并发刷新不会留下一个占着同样端口的孤儿进程；`stop()` 会让在它之前请求、尚未执行到 spawn 的 reload 放弃（报错而不是在 stop 之后启动进程），之后新请求的 reload 照常可用（同一个 supervisor 被关停再启用的订阅层复用）。判断子进程已退出看 `exitCode` **或** `signalCode`（被信号杀掉时 `exitCode` 为 null），`exit` 监听在发信号之前挂上，SIGKILL 之后的等待有上限；非 stop 引起的退出记一条 warning。

**订阅层随开关与 URL 停止**：订阅 URL 清空或池子被关闭时，运行时停止拉取（定时器、sing-box 一并停掉）并把订阅来源的行移出出口表——它们的本地监听已经没了；重新填 URL 或重新启用会新建拉取器重新上线。代价：关闭再打开会丢掉订阅行的健康与粘性，刷新后由测速重新填满。

## 5. 设置页（DSH 设置 → 插件 → oc2dsh 详情）

**版本下限 0.2.2**（`engines.dsh`）：0.1.x 的宿主形状、`settingsScope` 与 list-entry 插件页兼容分支连同测试已删除；下面的 0.1.7 修订记录是历史决策，不再描述受支持的形状。

复刻 dsh-llm-proxy 验证过的三层结构，但按本机宿主实测裁剪（2026-09-05 基于 `@deepseek-ai/dsh@0.1.1-rc.2`；**0.1.7 修订**：入口从旧的「可配置插件」tab 移到插件详情页的 `plugins.item` 槽位，namespace 变成 Loader entry id `oc2dsh`，可编辑字段是各顶层 volatile 节点）。

- **settings 读写走官方通道，不建兜底**：宿主 `settings.describe/mutate` 对**所有已注册 namespace** 服务（源码核实无 allowlist；rc.6 才有硬编码清单），所以 dsh-llm-proxy 那套「官方 scope 不可用时切自建 bridge」的 compat 层我们**不做**。**2026-09-19 修订**：`ctx.settingsScope` 服务已被 DSH 移除，0.1.7 起改由 `@deepseek-ai/dsh-client-ui-settings` 提供的 `configForms` 服务承担；注入令牌必须同步改成 `configForms`，否则客户端停在 `pending (waiting for service: settingsScope)`、插件整体不激活。**0.1.7 终版修订**：卡片不再自己 `ctx.configForms.get(...)`，改用插件页交给 `view:'page'` 的 `ConfigPageForm`（`{ state, mutate }`），写路径 `form.mutate(ops, state.revision)`（字段级 path op，revision fencing 由 ConfigFormController 负责）；页面挂载门控用 `ctx.configForms.whileServed(['oc2dsh'], …)`，宿主不提供该 entry 设置时整张卡片不出现。
- **可编辑字段是顶层 volatile 节点**（`ipPool`、`zenClientVersion`、`modelContextWindows`）：宿主 `volatileForm(schema)` 只保留**最近一个 volatile 祖先**下的字段（`packages/settings/settings/src/schema.ts`），所以被服务的表单值是这些节点组成的对象而非 namespace 本身——IP 池每条写路径都带 `ipPool` 前缀（`['ipPool', field]`），Zen 客户端版本与模型上下文各用自己的根路径。namespace 也是 Loader entry id（`oc2dsh`），不再是单独的 `ip-pool` id。
- **bridge 只补官方通道做不到的两件事**：池运行时没有 settings 对应物的读（`/status`：可用/容量、出口表、封禁表、Prober 进度 x/y）与动作（`/probe`：批量探活/单出口探活/订阅重拉）。**探测与状态必须宿主侧跑**：要走真实 undici/凭据路径。
- 平台 seeds 实测（web-frontend dist 内核表）：`react`、`react/jsx-runtime`、`react-dom`、`react-dom/client`、`@deepseek-ai/cordis`、`@deepseek-ai/dsh-client-ui-slots`、`@deepseek-ai/dsh-client-ui-primitives`。`@deepseek-ai/dsh-client-runtime/client` 在 0.1.7 宿主上已不在 seed 表内，客户端半也不再引用它（Context 类型直接取自 `@deepseek-ai/cordis`），故 externals 收敛为上表七项。

```
浏览器侧 React 页面（plugins.item slot，id = 'oc2dsh'，lib/client.js 经 __ModuleLoader__ 注入）
   │ 配置读写：官方 configForms（apiproxy settings.describe/mutate RPC，路径 ['ipPool', field]）
   │ 状态/动作：same-origin fetch
   ▼
宿主侧 bridge（webServer.register，/api/oc2dsh/ip-pool/{status,probe}，loopback-only）
   │ 读 ExitPool/Prober/SubscriptionFetcher 活对象；动作入 Prober 两级调度队列
   ▼
settings namespace `ip-pool`（applies: live，保存即热更新：换 pinned/改订阅列表/改并发上限均不重启）

### 5.1 配置 schema（schemastery）

```ts
Config = Schema.object({
  enabled: Schema.boolean().default(false),
  probeModels: Schema.array(Schema.string()).default([]),  // 空 = [S3 首个]；可填主用模型（如 muse-…-free）
  probeContents: Schema.array(Schema.string()).default([]),  // 探测文案池；空 = ['hello']，每个出口每次探测随机取一条（§4.2）
  maxConcurrentProbes: Schema.number().min(1).max(8).default(3),  // 跨出口并发上限（探活+准入共享）
  manual: Schema.array(Schema.string()).default([]),  // 手填明文代理（§1.2 来源 2），'http://h:p' 或 'socks5://h:p'
  subscription: Schema.object({                   // 机场/自建订阅（§1.2 来源 3）
    urls: Schema.array(Schema.string()).default([]),   // 订阅 URL（回显脱敏）
    refreshMs: Schema.number().default(30 * 60 * 1000),
    userAgent: Schema.string().default('clash-verge/v2.4.2'),  // 拉取 UA（机场白名单，§4.6；空值回落默认）
  }),
  singbox: Schema.object({                        // 加密节点转换核心（§1.2.2）
    path: Schema.string().default('sing-box'),    // sing-box 二进制路径（PATH 或绝对路径）
  }),
  pinnedExitId: Schema.string().default(''),       // 固定主力出口（§3.6；出口列表行内设置或此处直填地址）
  pinnedStrict: Schema.boolean().default(false), // true = 绝对固定：失败也不换出口、不直连（§3.6 行为契约）
  proxyHosts: Schema.array(Schema.string()).default([]),   // 池子代持哪些主机（§3.3 路由键）；空 = 解析成默认 `opencode.ai`
  proxyPathPrefixes: Schema.array(Schema.string()).default([]), // 这些主机上代持哪些路径前缀；空 = 解析成默认 `/inference/v1`，`/` 才是「全路径」
  localFallback: Schema.boolean().default(false), // 本地出口兜底（§3.3）：false = 池内无可用出口时请求失败，不用本机 IP
  localIpFamily: Schema.string().default('auto'), // 本机出口协议族（§3.7）：'auto' 有 IPv6 走 IPv6，'ipv4'/'ipv6' 强制；字符串而非 union，手改 patch 也读得回来
  cooldown: Schema.object({ /* §4.6 参数 */ }),
  maxRotateAttempts: Schema.number().default(3),
  usageScope: Schema.string().default('total'),  // 用量口径：'total' = 持久台账（§5.6），'run' = 本次重启；其它值一律按 total
})
```

订阅 URL 的脱敏边界（2026-09-05 定稿，§4.1 纪律延伸）：官方 `settings.describe` 必须回显完整值——表单要能编辑它，redact 会把字段变成只写。所以**脱敏发生在卡片渲染层**（显示 `前12字…后6字`），宿主 bridge 的 `/status` 不回显订阅 URL，日志沿用 `#redact`。明文只存 settings 文档（本机文件，用户自己的磁盘）。

### 5.2 卡片内容（React + CSS Modules）

| 区块 | 内容 |
| --- | --- |
| 总开关 | enabled 开关；「池状态」概览条（可用/容量 + 来源计数 manual/subscription + pinned 主力徽章） |
| 出口来源 | 两个来源子区块（免费源已于 2026-10-29 移除）：手填代理（textarea，增删）；订阅（URL 列表脱敏回显 + 刷新间隔 + 「立即刷新」+ 转换核心状态：sing-box 检测结果/待转换节点数） |
| 固定主力出口 | 直填地址框（placeholder：`http://127.0.0.1:7897`（Clash 混合端口）/ `http://专线:端口`，即填即 pin 为 manual 来源节点；填 `local` = 固定本机直连，§3.6）+ 当前 pinned 展示（地址/出口 IP/状态；本机固定显示「固定本机（直连）」徽章）+ strict 单选（「主力+备胎（429/断线自动切换，恢复回归）」/「绝对固定（失败也不换出口、不直连）」）+ 解除固定按钮 |
| 探活模型 | 多选：当前免费目录（catalog.list()）+ S3 清单，默认选 S3 首个；说明文案「探测结论按出口计，建议加主用模型；同一出口内多模型串行探测」 |
| 探测文案 | 字符串列表（增删），placeholder「例如：hello」；说明文案「冒烟探测发给上游的那句话：每个出口每次探测随机挑一条（同一出口本轮多模型共用）；留空 = 默认 hello」（§4.2） |
| 并发上限 | maxConcurrentProbes 数字框（1-8，默认 3）+ 说明「不同出口并发，同一出口串行」 |
| 池子容量 | poolSize 数字框（1-50，默认 20）+ 说明「同时在线的出口数：上线先测速取最快的前 N 个，并把 sing-box 本地监听收缩到它们，其余留作候补」（§4.7） |
| 用量统计（持久记录） | 口径切换（分段控件：「总览（累计）」/「本次重启」，**即点即生效**，不走保存按钮）+ 该口径下的请求/token/tok-s/会话数/活跃天数 + 说明。它决定**出口列表里的用量数字**看哪个口径；左下角入口的请求与 token 都固定显示当天用量（§5.5/§5.6） |
| 本地出口兜底 | 开关（**主开关下方的独立行**）。开：池里没有可用 IP 时退回本机直连（暴露本机 IP）；关（**默认**）：请求直接失败，不用本机 IP。判定覆盖「池空 / 全冷却 / 出口的 ProxyAgent 建不起来」三种情况；弹窗里手动固定「本机」仍然生效 |
| 本机出口协议族 | 下拉（**本地出口兜底下方**）：「自动（优先 IPv6）」/「仅 IPv4」/「仅 IPv6」。管的是本机出口（固定「本机」或本地兜底）用哪个协议族；默认自动 = 本机有可用 IPv6 就优先 IPv6、连不上回退 IPv4。改完立即生效（换 Agent，不重启） |
| 出口列表 | 每行：地址、来源、延迟、质量级、出口 IP（悬停显示位置）、状态徽章（ok/冷却中/dead/已降级）、真实流量计数、单出口「探测」按钮 + 🔒「固定为主力」/⟳「轮换」组成的按钮组；顶部「批量探活」按钮（两级调度跑，显示队列进度 x/y） |
| 模型封禁列表 | 折叠区：被 banned 的 (出口, 模型) 对及原因（403 region-blocked 等），供用户理解为什么某出口不服务某模型 |
| 探活参数 | §4.6 表格的可调项 |
| 文案 | 「匿名配额受上游限流；多出口不绕过配额，只在出口间调度。固定/订阅节点优先；公共免费代理有安全与合规风险。」 |

### 5.3 bridge（相比 dsh-llm-proxy 的裁剪）

dsh-llm-proxy 的 bridge 有四个面（describe/mutate/models/test），前两个是 rc.6 allowlist 逼出来的 settings 兜底。rc.2 宿主无 allowlist，我们只保留后两类面的思路：

- `POST /status`：池快照——可用/容量 + 来源计数（manual/subscription/goproxy）+ 两级健康（出口表：地址/来源/位置/延迟/质量/出口 IP/状态/冷却到期时刻 + 封禁表：(出口, 模型, bannedAt)）+ Prober 队列进度（enqueued/completed/inFlight/queued）+ 订阅层状态（pendingConversion 数、convertedAdmitted、lastFetch、lastError——**不含 URL 明文**）+ **装配诊断**：`enabled`（运行态）与 `settingsEnabled`（已保存的开关，两者一起才能区分「没开」与「开了但没装」）、`deferredReason`（让位给谁）、`composedUnder`（挂在哪个 composer 之下）、`assemblyError`/`assemblyFailedAt`（异步装配失败的原因与时刻；`wiringError` 只覆盖同步装配抛出，此时根本没有 controller）。返回结构化 JSON，卡片 3s 轮询（探活进行中 1s）。
- `POST /exit`：`{action: 'pin'|'pin-local'|'unpin'|'rotate', exitId?}` —— 两张出口表的行内动作（2026-10-14 新增）。`pin` 把 `pinnedExitId` 写进本插件的设置命名空间（`ctx.settings.mutate('oc2dsh', [{op:'set', path:['ipPool','pinnedExitId'], value}])`，与卡片自己的写路径同形；空值走 `unset`，让 schema 默认值生效）并即时 `pool.pin()`；`pin-local` 是弹窗本机行的按钮——**哨兵值由宿主侧拼**，前端只表达意图（`pin-local`），这样浏览器半永远不需要拼写 `local`；`unpin` 清空。只读配置下写失败不阻断：点击仍然即时生效（live pin），响应里 `persisted: false`，弹窗据此显示「已生效，但未写入配置（重启后失效）」。`rotate` = 用户主动轮换一行（动作名原为 `remove`，2026-10-14 按语义更正：什么都没被删除）：交给订阅层的候选表 `replaceExit()`——有候补就补位（`promoted: true`），候补用尽就把该出口沉到池尾（§4.7），没有 onboarder（本进程还没跑过订阅轮）时退化为 `demoteToTail()`；若正好有上线/裁剪轮占着重建互斥量，`replaceExit()` 会在**没查候补**的情况下返回 false，这时回 `busy: true` 而**不**沉底（弹窗提示「轮换进行中，请稍后重试」）——否则「先补位、无候补才沉底」的约定会在这一窗口被违反；若被删的正是当前 pinned，先解除固定再删（否则下一次提交会把一个已不在池里的 id 重新 pin 回来，而订阅出口 id `127.0.0.1:30001` 恰好能通过 manual 地址解析，会被当成手填节点重新入池）。
- `POST /probe`：`{scope: 'all'|'unproven'|'exit'|'subscription', exitId?}`。`all`：对全池出口 × probeModels 各探测一次（入 Prober 队列，返回队列长度，前端看 /status 进度）；`unproven`：只探测「待验证」的行（弹窗的「立即验证」，判据是同一条 `needsVerification`，已通过/冷却中/dead/degraded/从未测到过的行都不碰）；`exit`：单出口插队探测；`subscription`：手动重拉订阅 URL（§5.2「立即刷新」，刷新定时器之外唯一的重拉入口）。探测在宿主侧跑：走 Prober 两级调度（同出口串行 + 全局上限），不碰浏览器。
- `POST /usage`：`{action: 'reset'}` —— 台账的**清空按钮**（2026-10-14 新增：「总量统计保留 90 天，自然过期，增加一个清空的功能按钮」）。它**不需要池子在跑**：台账在池子关闭时也照记（每个请求落进本机桶，§5.6），所以清空也不能依赖运行中的池子。清空同时抹掉持久台账与「本次重启」两套桶（只清一半会让两个口径对不上，读起来像 bug），并且**把空文档写进磁盘**——否则重启会把数字带回来（`UsageStore.clear()`，先 `load()` 再重置再 flush，避免 flush 内部的 load 把旧文档合并回来）。响应 `{cleared: true}`，弹窗随后重读 `/status`，chips、每天柱状图与左下角入口一起归零。
- 路由护栏照抄 dsh-llm-proxy settings.js：loopback socket + 规范 Host + same-origin 三重校验、JSON body 上限、`{ok, code, message}` 信封。**不做 settings 代理面**（官方通道在）。
- 页面注册进 `plugins.item`（`@deepseek-ai/dsh-client-ui-plugin-manager` 拥有的 list slot，`id: 'oc2dsh'`）；插件页拥有卡片外框、标题、one-liner 与保存按钮，`view:'summary'` 返回描述、`view:'page'` 返回表单，保存走共享 `SettingsForm` 外框。挂载门控 `ctx.configForms.whileServed(['oc2dsh'], …)`，官方 form ready 之前不渲染。0.1.7 之前的 keyed `settings.plugin.item` 与双形态兼容分支都已删除。

### 5.4 客户端构建

照搬 dsh-llm-proxy 的 tsdown 配置（tsdown.config.ts 全文可抄，但平台 externals 按本机 seeds 核实）：`format: 'cjs'`、`platform: 'browser'`、`window.__ModuleLoader__.load({id, factory})` banner/footer、纯度门插件（非 seed 的 `@deepseek-ai/*` 值导入报错）、lightningcss 内联 CSS Modules。externals = 上文实测的平台 seeds 七项。包的 `dsh` 字段加：

```json
"dsh": {
  "bundle": { "patch": "./cordis.patch.yml" },
  "client": {
    "inject": [
      "@deepseek-ai/dsh-client-locale",
      "@deepseek-ai/dsh-client-ui-settings",
      "@deepseek-ai/dsh-client-ui-plugin-manager"
    ],
    "platform": "web"
  }
}
```

> **`dsh.client.inject` 装的是包行（package row），不是服务名**（0.1.7 修订）：client-modules 把每一项当 row id 解析，用这些边等 factory 到达与插件组合；服务名不是 row，边解析不到东西，bundle 就会在它需要的服务之前加载。服务清单放在 client entry 自己的 `inject` 导出里。`test/client-build.test.ts` 断言 manifest 每一项都以 `@deepseek-ai/` 开头。

（`remote` 不需要：没有跨 fiber 的 settings/document-updated 监听需求，官方 mirror 自己处理失效。）

> **注入令牌与代码必须同步**：manifest 里的 `dsh.client.inject` 与 `src/client/index.ts` 导出的 `inject` 都会被宿主当作 fiber 依赖，多一个（或少一个）不存在的服务名，客户端就停在 `pending (waiting for service: X)`，整个插件不激活。`test/client-build.test.ts` 里有一条断言专门锁住两者一致。

构建链随版本走：tsdown 0.15（仓库现有 devDep）+ lightningcss 1.32（dsh-llm-proxy 同版）+ client devDependencies 钉在 `0.1.7-rc.2`：`dsh-client-{locale,ui-slots,ui-primitives,ui-settings,ui-plugin-manager,ui-renderer}` + `@deepseek-ai/cordis ~4.0.4`（跟随 cordis-peer 一并对齐，`pnpm peers check` 干净）。`@deepseek-ai/dsh-client-runtime`、`dsh-credentials`、`cordis-plugin-{include,loader}` 这些已无引用的 0.1.x 遗留 devDependency 在 0.2.2 下限时一并删除（Context 类型直接取自 `@deepseek-ai/cordis`）。旧的 `dsh-client-ui-settings-plugins` 已删除——0.1.7 用 plugin-manager 的 `plugins.item` 取代了它。类型与构建期 externals 对齐宿主；运行时由宿主 seeds 提供，不进生产依赖。`build:client` 独立 script，`build`（宿主半）+ `build:client` 都进 `prepack`。

> **版本注意**：`ConfigForm` / `ConfigFormSnapshot` 从 0.1.7-alpha.1 才出现，0.1.1-rc.2 那版导出的是被移除的 `settingsScope`。但 `ConfigForm` 在 0.1.7 仍然保留，所以卡片只是**换了承载面**（`plugins.item` + 页给我们的 `ConfigPageForm`），内部 `ConfigFormModel`/`SettingsFormModel` 那套通用表单层不必引入——复杂的探活/出口表控件继续自己写，保存与丢弃交给共享 `SettingsForm` 外框。

### 5.5 左下角出口统计入口（sidebar.footer.action）

设置页之外的第二张客户端面：侧边栏页脚的「◈ n/m 出口」按钮 + 点击后的「数据统计」弹窗（`src/client/ExitStatsEntry.tsx`；2026-10-14 由「出口 IP 统计」改名——弹窗里还有流量 tab，出口 IP 只是其中一面）。它挂在 `sidebar.footer.action` 座位（与 `kenz1117/dsh-ui-usage-billing` 同一座位），**不依赖设置页是否挂载**，数据走同一个 `/status` bridge（打开时 2s 轮询、关闭 10s）。

行内操作的结果提示是**弹窗右下角的 toast**（2026-10-14）：固定/轮换/清空的成功与失败文案浮在弹窗自己的右下角（绝对定位锚在 Modal 卡片上），约 3s 后自己淡出卸载——此前它是表格上方一行绿色「操作成功」，不会自动消失，读起来像卡死了。固定生效后，该行的图钉按钮保持填充高亮（`.rowActionActive`），从按钮本身就能看出「已固定」。

页脚那行数字不随设置页的口径切换而变，必须与弹窗上次停在哪个口径无关。口径分三段：**请求**与**token** 都是**当天用量**（同一份台账日桶，视图一次读出 `todayRequests`/`todayTokens`，无台账时回退进程累计；2026-11-10 用户口径：请求也从总量改成当天——此前 2026-10-14 起请求是持久台账的全时段累计，而 token 自 2026-10-18 起是当天，一格一总量一格一天读起来像 bug）；**tok/s** 是最近 3 分钟窗口（§5.6）。三个变体（宽副行、挤压两行、rail 单行）都渲染 `overview.tokens`，永远不互相打架。

弹窗尺寸固定（`width: min(1040px, 100%)` + `height: min(640px, 100%)`，2026-10-14 追加）：高度曾经由内容决定，切 tab 时弹窗会跟着变高变矮（鼠标停在的位置也跟着跑）；现在两个 tab 共用一个固定盒子，内容区自己滚动。滚动的是**正文层**而不是整条内容列：primitives 的 Modal 把「标题行 + 描述 + 正文」一起塞进 `contentClassName` 那一列，此前正是它在滚，出口表一长标题就跟着滚出卡片（2026-10-18 用户口径：固定 title 位置）。现在 `.statsContent` 只负责撑高，滚动落在它内部的正文层（`div:last-child`——内容列的子节点依次是 header `div`、可选的 description `p`、body `div`，所以按结构取而不依赖哈希类名），标题与关闭按钮固定在卡片顶部。

弹窗分两个 tab（2026-10-14 引入，2026-10-18 重做）：tab 栏是宿主平台的 `SegmentedTabs`（等宽两段 + 滑动指示条 + 方向键切换 + 单 tab stop 的 roving tabindex，chrome 本身是模块作用域，我们只接 placement 类 `.statsTabs`）。**tab 栏在滚动区之外**——它曾是手写的两个 button，长得像按钮，而且落在滚动容器内部，于是内容一高它就跟着滚出卡片、切换 tab 时滚动位置被继承，表现成「点了流量，出口 tab 就不见了」（2026-10-18 live）。现在标题、描述、tab 栏固定在卡片顶部，唯一滚动区是 tab 栏下方的 pane（`.statsPane`），切换 tab 时 `scrollTop` 复位；弹窗描述也跟着当前 tab 切换（出口 tab 讲进程内累计、流量 tab 讲持久台账），不再一句出口表的话挂两个 tab 头上：

| Tab | 内容 |
| --- | --- |
| 出口 | 下表（每出口一行）+ 汇总 chips |
| 流量 | 持久台账视图（`src/client/UsagePanel.tsx`）：口径 chip（总览/本次重启）+ 请求/Token/tok-s/会话数/活跃天数；**每天**（最多 30 天的**柱状图**：柱高按窗口内最重的一天归一；窗口是日历轴，不是「台账里有数据的那几天」——台账没写过的日子补零列，停摆空档因此仍占自己的位置；开头的连续空白日在这台机器还没有任何流量，不占图宽，直接裁掉，中间的空白天照画，全部为空则整段走空态（`src/client/usage-window.ts` `chartDays`，有单测）；30 列下日期按 ~10 个刻度抽取（`labelStep`，必含今天），因为每列都写日期会在 25px 列宽里折行；每列都写 token 同样放不下，所以两个数字都收进悬停浮层（日期 + token 用 K/M 紧凑写法 + 精确请求数，与 chips 同一套单位；`aria-label` 同步一份给读屏），浮层按 hovered 柱自身高度定位、首尾三列向内收，不会撑出滚动条。每列都有等高的日期槽（未标注的填 `\u00A0`，`.dayLabel` 固定 `line-height`），否则空槽塌成 0 高、底对齐的图表会把那些柱子顶上浮一截（2026-11-01 live：底部没对齐）；2026-10-18 由横向条形列表改版，纯 CSS 实现不引图表库——客户端 bundle 的 externals 只允许宿主平台 seeds，与 `icons.tsx` 手绘 SVG 同一条纪律）；**Top 会话**（按 token 降序，**会话名 = 宿主会话标题**（`ctx.sessionQuery.readTitleSnapshots` 读时 join，带 TTL 缓存，2026-10-14 修复「显示的是部分提示词」），宿主无法标题的会话回退到台账记录的首轮消息截断；悬停显示完整 id，带项目列与最后使用）；**项目**（按项目汇总的会话数/token/请求数）；底部脚注说明台账规模与保留天数 |

出口 tab 的列：

| 列 | 内容 |
| --- | --- |
| 出口 IP | 出口 IP；未验证的出口显示 `— 127.0.0.1:30xxx`（本地端点，弱化）；悬停显示完整位置（`HK Central`）；已固定的行带「主力」标记 |
| 地区 | 国家/地区代码：由 `exitLocation` 的**首个 token**（ip-api 的 `countryCode`，admission.ts 拼的就是 `${countryCode} ${city}`）映射而来。口径以用户给的两个例子为锚：香港 → `HK`、新加坡 → `SGP`；大中华区保持两字母（`HK`/`TW`/`MO`），其余用三字母（`JPN`/`KOR`/`USA`/`DEU`…），未收录的国家回落成它自己的两字母代码而不是留空（新机场位置当天也能读）。映射表在 `src/client/region.ts`，有单测 |
| 状态 | 可用（绿）/ 冷却中 / 已降级 / dead（红）/ 待验证 / 未验证。后两者由 `src/pool/row-state.ts` 的同一个判定分出（卡片、弹窗与宿主侧的「立即验证」共用，有单测）：**待验证** = 有健康之外的事实（`exitIP` 非空：端口换了节点被 reset、或车道探活失败）却还没有健康结论，悬停说明「已测速但没对车道证明过」；**未验证** = 连事实都没有（从没测到过出口 IP）。 |
| 请求数·输入·输出·缓存·延迟 | 按出口的进程内累计；输出列附带 `N tok/s`——最近 3 分钟窗口的 Σ输出 token ÷ Σ解码窗口（首个 output delta → usage 块），窗口内不足 200 token 不显示（一次标题生成或两行回复的解码窗口太短，那个比值是交付方式而不是速度）；表头可点排序 |
| 最后使用 | 该出口最近一次派发时刻；在途请求带徽章 |
| 操作 | 三个**图标**按钮组成的**按钮组**（2026-10-14 新增，走 `/exit` bridge；按钮之间无间隙：共用一条 1px 边框，只有外侧两角保留圆角；文字进 tooltip/aria-label）：🔒「固定」/「取消固定」= 后续流量固定走该出口；⟳「轮换」= 把这一行交给候选表——有候补就补位，没有候补就移到列表末尾（§4.7 的降级语义），两种结果文案不同；📈「探活」（心跳图标，走 `/probe` 的 `scope: 'exit'`，与卡片行内「探测」同一入口）= 对这一行跑一次完整准入（本地监听 → 出口 IP → Zen 模型列表 → 免费车道冒烟），POST 在探针跑完才回答，随后重读 `/status`，结论落在状态列——这是订阅行唯一不靠真实流量就能拿到车道结论的路。**「轮换」一度叫「删除」，语义是错的**：没有任何东西被删除，行只是被轮换出去（有候补时总数不变） |
| 本机行 | 本机出口（`direct` + `local` 两个桶合并）：状态绿点 + 「直连」，同样带 🔒 图标 = 固定本机（`local` 哨兵，§3.6）。兜底关闭时这一行仍可固定，它是用户的显式选择（§3.3） |

**立即验证（2026-11-22 新增）**：出口 tab 汇总区里「立即刷新」旁边的一颗按钮，只对「待验证」的行跑一次探活（`/probe` `scope: 'unproven'`）。已通过、冷却中、dead、已降级与从未测到过出口的行都不碰——判据就是表格着色用的那条 `needsVerification`（`src/pool/row-state.ts`），所以按钮承诺的集合永远等于它旁边表格显示成「待验证」的那些行，浏览器半不需要自己挑行。返回排队条数并由 toast 报告；0 条时明确说「没有待验证的节点」，与「点了没反应」区分开。

**行序（2026-11-22 新增）**：两张表都按状态分组，判据是同一条状态判定的排序投影 `exitRowStateRank`（`src/pool/row-state.ts`）：`usable` → `unproven` → `unknown` → `demoted` → `dead` → **`cooling`（冷却中，最后）**，读出来就是 可用 → 待验证 → 未验证/未探活 → 已降级 → dead → 冷却中。冷却放最后而不是放前面，因为它是唯一会自己到期的状态，而轮换频繁时它一次能占到半张表——按请求数排序会把一行正在歇的出口插到两个正在扛流量的出口中间。排序在宿主侧做（`/status` 的 `exits` 就按这个序），卡片原样渲染；弹窗点表头只改**组内**顺序（默认仍是请求数降序），不会把某个状态的组拆开。同一组内保持池子自己的顺序（`sort` 稳定）。

要点：**弹窗没有 settings 表单**（它不在设置页的插槽里），所以固定/轮换不能像卡片那样走 `ConfigForm.mutate`，而是走 bridge 的 `/exit`（§5.3）——写设置的那一半由宿主侧完成，浏览器半只发意图。

### 5.6 用量台账（持久记录，90 天）

**动机**（2026-10-14 用户口径）：「目前流量是重启后丢失，增加改为持久记录，最长 90 天」，并按会话/项目记录，弹窗加一个展示每天数据与 Top 会话的 tab。

`src/pool/usage-store.ts`（`UsageStore`）是唯一写入方与读取方，落盘 `~/.dsh/oc2dsh/usage.json`（单文档，原子写：临时文件 + rename；写操作去抖 10s，进程退出时 flush）：

| 字段 | 内容 | 保留策略 |
| --- | --- | --- |
| `totals` | 全时段累计 | **永不清零**——弹窗「总览」口径与「流量」tab 必须跨越保留窗口仍然诚实（页脚那行改用当天桶，见 §5.5） |
| `days` | 每个本地日历日一个桶（`YYYY-MM-DD`，按宿主时区） | 保留 90 天，过期在 load/prune 时丢弃 |
| `sessions` | 按会话 id：可读 label（首轮用户消息截断 64 字；**仅为回退**——展示时优先读时 join 的宿主会话标题，见 §5.5）、首末时刻、token 桶 | 上限 500，按最后活动淘汰 |
| `exits` | 按出口 id：token 桶 + 最后记录时刻 | 上限 200，按最后活动淘汰 |

**两个口径**（`usageScope` 设置，默认 `total`）：`run` = 本进程（store 内部持有的 `UsageTracker`），`total` = 持久台账。**写路径只有一条**：`attributeUsage()` 写「当前 recorder」，插件在 `apply()` 时用 `setUsageRecorder(usageStore)` 把它换成台账（usage.ts 因此不必 import 台账，避免循环依赖与 node:fs 泄漏进适配器图）。台账在 `record()` 里同时更新 run 与 total 两套桶，所以两个口径永远来自同一次记录。

**会话/项目归属**：适配器把**宿主 session id**（`GenerateOptions.sessionId`，DSH 0.2 起提供；缺失时回落自己的 digest id）与 label 写进 `RoutingContext.usageSession/usageLabel`——注意它与路由粘性用的 `session` 是**两个字段**，后者不变以免影响路由行为。**项目不是记录时得到的**：LLM 请求里没有工作区信息（DSH 自己的提示词就写明 cwd 不可推断），所以项目是**读取时 join**——bridge 通过 `ctx.inject(['workspaceRegistry'])` 拿到宿主的工作区注册表，用 `list()` 的 `sessionIds` 反查会话属于哪个工作区（`title`/`path`）。注册表不可用时项目列显示 `—`，绝不编造。

**保留与清空**：`days` 按天自然过期（90 天），`totals` 是「累计到手动清空为止」——弹窗流量 tab 的**清空统计**按钮（两步确认：先进入「确认清空？」，再点确认）调 `/usage`，把两套桶一起归零并把空文档写盘。按钮放在流量 tab 而不是设置卡片：它删的就是眼前这些数字，且卡片那边只管口径切换。

**为什么落盘而不是每次请求写**：一次响应只有几百字节的账目，按 token 重写文档是荒唐的；崩溃最多丢最近一个去抖窗口的数据。文件损坏（手改坏、写一半断电）或版本号不认识时，先把原文件改名为 `usage.json.corrupt-<毫秒时间戳>` 留作排查，再按「重新开始」处理，不抛异常、不影响请求。

**多进程共用一个状态根**：临时文件名带 pid 和随机后缀，两个宿主不会写同一个 `.tmp`。每次 flush 先重读磁盘上的台账，再把**本进程自上次 flush 以来的增量**加上去写回，所以别的进程已写入的计数不会被覆盖；只有落在「本进程读取」与「本进程 rename」之间的那次外部写入仍会丢（那一瞬间是 last-writer-wins，没有跨进程文件锁）。「清空统计」是例外：它直接写空文档，不合并磁盘内容。

**状态根与 `OC2DSH_HOME`**（`src/paths.ts` 的 `stateDir()`）：台账、`adapter-status.json`、models.dev 目录缓存、sing-box 运行目录全部落在 `~/.dsh/oc2dsh`；`OC2DSH_HOME` 可整体重定向（与 `DSH_HOME` 同一套路，惰性读环境，import 之后再设也生效）。这条缝是**测试的硬要求**：`apply()` 是生产入口，会安装真实台账，而 `test/watchdog-config.test.ts` 的三个看门狗场景就是拿真实入口发一次真实请求（label `hi`、无宿主 session id、无路由 → `local`、看门狗 TIMEOUT 的零用量仍记 1 次请求，`Date` 被 mock 成 0 时铸出的 id 前缀正好是 `fffffffffffe`）——修之前每跑一次 `pnpm test` 就往用户自己的流量统计里加 3 行，线上表现就是弹窗里那条「hi / 36 次 / 0 token」的幽灵会话（2026-10-14 用户提问）。现在这两个测试文件把状态根指到临时目录，并在断言里钉住「写进 scratch 台账」这件事；`test/state-root.test.ts` 再把它变成规则：任何 **runtime import** 插件入口（`../src/index.ts`）的测试文件都必须设 `OC2DSH_HOME`，否则直接红（删掉一处重定向即验证有效），并带一条「扫描必须匹配到 ≥2 个文件」的防空转断言。

### 5.7 插件重载时的交接（路由层 / 池子健康 / sing-box 子进程）

**现象与根因**（2026-11-21 实测）：在 dsh-git-panel 里 `remove_bundle` / `install_bundle` 一个和本插件毫无关系的包，`oc2dsh.log` 里会成对出现 `exit routing disabled … requests fall through` → `adapter registered`：

| 时刻（本地） | 宿主动作 | 我们这边的表现 |
| --- | --- | --- |
| 19:54:37 remove | 19:54:38.461 关层 → 19:54:39.369 重新挂上 | 0.91 s 内请求全部走本机/直连 |
| 19:54:54 install | 19:55:00.457 关层 → 19:55:01.170 挂上 → 19:55:01.357 engaged | 0.90 s 空窗 + 重拉订阅 56 节点 + 重跑 onboarding |
| 20:09:37 / 20:09:46 | 20:09:40.356 与 20:09:47.913 两代连着死 | sing-box 20:10:06 换了新进程（新 pid） |

宿主侧链路是 `plugin_manager.reload()` → `hmr.reconcileProfile()` → 全量 recompose；HMR 按模块文件身份（`inode:size:mtime`）判断「模块变了」就停掉重装，而 `file:` 依赖在 profile 里是拷贝，pnpm 每次 add/remove 都会重写 `package.json` / lock / `node_modules`。所以**没被改动的插件也会被重新 apply**。这条改不了，能做的是让「重启一代」变便宜。

三段交接（都挂在 `globalThis[Symbol.for(...)]` 上，因为 HMR 会把本插件的模块整体换掉）：

| 东西 | 文件 | 交接语义 | 没人认领时 |
| --- | --- | --- | --- |
| 路由层（undici 槽） | `src/pool/slot-lease.ts` | dispose 只 offer、不 `disable()`；新代用 `installer.retarget(pool)` 把池子换到仍然挂着的那层下面，in-flight 请求在退休的 router 上跑完（退休用 `close()` 而不是 `destroy()`），composer 分片按同一路径重新 chain | 60 s 宽限后 `disable()`，等于正常卸载 |
| 池子健康 | `src/pool/pool-health.ts` | 有变化时（最长 15 s 一次）原子写 `~/.dsh/oc2dsh/pool-health.json`；启动时 `seedHealth` 播种：表里已有的行立刻吃记录，**之后才落地的行**（订阅出口晚一轮 refresh）在 `add()` 时吃 | 文件过期、损坏、版本不认识 = 冷池子，绝不阻塞启动 |
| sing-box 子进程 | `src/pool/singbox-lease.ts` | `handOff()` 把活着的子进程交出去；新代只有在「同二进制、同 config 路径、同**语义**节点集（`screeningKey`，去掉机场每次重 roll 的 `fingerprint`）、同端口表、端口仍能连」时才接管，否则退回杀-重开 | 60 s 宽限后 SIGINT（5 s 后 SIGKILL） |

**健康记忆的 TTL**（每个 claim 从自己的时钟起算，不是从文件写入时刻）：

| 事实 | TTL | 过期后 |
| --- | --- | --- |
| `ok`（探活通过或真实 2xx） | 10 min（`PROVEN_TTL_MS`） | 降为 `unknown`，测量事实仍在 → 卡片显示「待验证」 |
| `dead`（strike） | 15 min（`DEAD_TTL_MS`） | 降为 `unknown`，给这行一次新机会 |
| `cooldownUntil` | 绝对时间 | 已过期就丢 |
| `bans`（出口×模型） | 6 h（`BAN_TTL_MS`），且只存 `banned` | 丢 |
| `note: 'abusive'` | 3 h（`ABUSIVE_TTL_MS`） | 丢 |
| 测量事实（exitIP / location / latency / quality） | 6 h（`FACTS_TTL_MS`） | 不恢复 |
| 被动计数、最后使用 | 永久（诊断） | — |

**不变量**：① 一个数据目录同时只有一层路由 / 一个 live 子进程，offer 会先关掉上一份；② 交接失败（槽被别人拿走、`retarget` 返回 false、节点集变了、端口不通）一律退回老路——杀旧、重建，绝不「半接管」；③ 进程退出时两个租约自己收尾，真正卸载不会留下常驻子进程，也不会留下捕获全局 fetch 的层。

**没进交接范围的**：本进程用量环（`usageTracker` 的 3 分钟 tok/s 窗口）随实例重建。它只影响显示，不影响路由。

## 6. 文件落点（增量，不动现有结构）

```
仓库根（lib/、src/）
├── src/
│   ├── pool/                          # 已交付（IP-0..4）
│   │   ├── dispatcher.ts              # PoolRoutingDispatcher（undici Dispatcher 子集）
│   │   ├── installer.ts               # setGlobalDispatcher 装卸/热更新（仿 makeInstaller）
│   │   ├── pool.ts                     # ExitPool（出口表+两层健康+pinned）
│   │   ├── prober.ts                   # 探活引擎（两级调度）
│   │   ├── admission.ts                # 准入探测（§4.5）
│   │   ├── subscription.ts             # 订阅解析（Clash/链接/Base64 三格式，抄 GoProxy parser §1.2.1）
│   │   ├── subscription-fetcher.ts     # 订阅拉取+节点分路+受控探活
│   │   └── singbox.ts                 # sing-box 子进程托管（配置生成/端口映射/重载，§1.2.2）
│   ├── ip-pool-settings/              # IP-5 宿主半
│   │   ├── apply.ts                   # volatile 引导 + loader/volatile-update 热更新
│   │   ├── namespace.ts               # 导出 IpPoolConfigSchema（ipPool 节点）+ VolatileRef 读
│   │   └── bridge.ts                  # webServer 路由（/status /probe，loopback-only）
│   └── client/                        # IP-5 浏览器半边（新）
│       ├── index.ts                   # configForms.whileServed + slots.inject('plugins.item', id: 'oc2dsh')
│       ├── IpPoolCard.tsx             # 页给的 ConfigPageForm；写路径 ['ipPool', field]
│       ├── form-model.ts              # 草稿/已存值对比、跟随与冲突、校验（纯函数）
│       ├── bridge-client.ts           # postBridge / exitAction（pin 只走 bridge）
│       ├── usePoolStatus.ts           # 共享 /status 轮询（单请求、隐藏页暂停）
│       ├── fields/ groups/            # 表单控件与分组
│       ├── locales.ts                 # zh/en
│       ├── *.module.css               # shared / form / exit-table / stats-modal / usage-panel / footer
│       └── css-modules.d.ts           # 类型 shim
├── test/
│   ├── …（已交付 16 个套件）
│   ├── ip-pool-settings.test.ts       # namespace 注册/热更新/bridge 信封与护栏
│   └── client-build.test.ts           # lib/client.js 构建产物形态
└── tsdown.client.config.ts            # 从 dsh-llm-proxy 抄改（rc.2 seeds 对齐）
```

zen-adapter.ts 改动极小：`stream()` 里把 pi-ai 的 `maxRetries: 0` 保持，失败语义交给 dispatcher 层；可选地把「当前请求命中哪个出口」通过事件暴露给设置页运行统计（`probe` 之外的被动数据）。

## 7. 分期（已全部落地）

**零外部依赖即可用**：免费源 + 手填代理 + 订阅明文节点进程内闭环。加密订阅节点需要 sing-box standalone（单文件，设置页给下载指引）或已有 GoProxy——二选一，都没有时加密节点灰显「待转换」，明文节点照常。GoProxy 对接（可选来源）需要用户实例在跑；未部署跳过即可。

| 阶段 | 内容 | 验收 |
| --- | --- | --- |
| IP-0 | dispatcher + pool（两层健康 + 四态状态机 + pinned）+ prober（两级调度 + 准入探测）+ sources（拉取/解析/断路器）纯逻辑单测（不装全局 dispatcher） | node --test 全绿；调度断言「同一出口在飞 ≤ 1」「全局在飞 ≤ maxConcurrentProbes」；状态机断言四态迁移与 refill 触发；pinned 优先与回退链断言 |
| IP-1 | installer + adapter 接线（enabled 时才装全局 dispatcher）+ 手填代理来源 + **pinned（两种强度）** | 手填一个可用代理并 pin：全部流量走它；默认强度下模拟 429 后自动落轮换/直连、冷却到期自动回 pinned；strict 下模拟 429/断线，错误原样透传、绝不换出口也绝不直连 |
| IP-2 | 免费源抓取 + 准入探测 + 池状态机接入真实网络 | 开启免费源后池子自动填充到目标容量；批量探活两级调度正确；kill 一个代理节点，巡检后出池、refill 自动补位 |
| IP-3 | 订阅：解析层 + 明文节点直拨 | 填一个机场订阅 URL，明文节点入池可用，加密节点正确灰显「待转换」 |
| IP-4 | 订阅：sing-box 托管（加密节点转换） | 装了 sing-box 的机器上，加密节点自动转本地 SOCKS5 入池；kill sing-box 子进程自动重启、节点恢复 |
| IP-5 | settings namespace + bridge + React 卡片（三来源管理 + pinned + 出口列表 + 探活进度 + 封禁列表） | 设置页改任何项保存即生效无需重启 |
| IP-6 | ~~运行统计（被动信号展示）+ README「IP 池」章节 + 合规文案~~（2026-09-05 交付：dispatcher 层被动信号按 §4.2 规则表写入两级健康并计数，/status 与卡片出口表展示；README 中英双章节含合规/R1 共存） | 文档过目 |

依赖关系：IP-1（含 pinned）最简，先证明路由/换 IP/固定三条链；IP-2 免费池主战场；IP-3/IP-4 订阅两步走（解析先行，转换独立）；IP-5 独立于 IP-2-4 可并行。（原 IP-5 GoProxy 对接已于 2026-09-05 摘牌，见 §1.2 与 §8。）

## 8. backlog 与后续计划

### 8.1 已立项待做：IP-7 adapter 层调度（R1 冲突的根治，2026-09-05 立项）

**背景**：R1 退避（dd8d0b1）只是让位——dsh-llm-proxy 占着全局 dispatcher 时，我们的多出口调度/pinned/被动信号三样停摆。真机用户同时装两个 dispatcher 插件是现实场景，根治 = 把调度从全局 dispatcher 上提到 adapter 层，全局槽位我们根本不去抢。

**方案（§3.4 的原设计位置回归）**：

1. `zen-adapter.stream()` 发请求前 `pool.pick()` 选定出口；请求经**每请求注入的独立 client**（per-request dispatcher）发出，不走全局槽位。
2. 失败按 §3.4 规则表换出口重试（429→markLimited 换；401/403→markModelSignal 换；传输错→markDeadStrike 换；上限 maxRotateAttempts，池空→本地出口兜底（§3.3：开=直连一次，关=失败），pinnedStrict→透传不进循环）。
3. per-exit ProxyAgent LRU 池从 dispatcher 搬进 adapter（`#agentFor` 照搬，连接保持热复用，延迟代价≈0）。
4. 被动信号挂点随迁（handler 包装器挂在 adapter 持有的 agent 上，逻辑照搬）。
5. 双路径自适应：检测到全局槽位被占 → adapter 调度路径；槽位空闲 → 维持 dispatcher 路径（单插件场景零改动）。两套挂点共享 pool/健康表核心。

**风险与代价（已评估）**：
- **唯一真不确定**：pi-ai 是否留有干净的 per-request client 注入点（当初选 dispatcher 入口就是因为 `new OpenAI({apiKey, baseURL})` 没暴露 fetch）。绕法两个：events 层自持客户端实例池（每出口一个 OpenAI client）、或 `#eventsFor` 层包 fetch。需要一次真机实验定案，是 IP-7 的第一个任务。
- 双路径 = 两套挂点各测一遍，测试面翻倍（pool/健康核心共享，翻的只是挂点）。
- 性能：ProxyAgent LRU 搬家后连接池照旧，预期额外延迟≈0；若注入点实验失败被迫每请求新建 client，则多 50-150ms 握手（不可接受，届时回退双路径维持退避现状）。
- 边界小损失：非 LLM 的 opencode.ai 请求（若有）不再被我们直连兜底——实际该 host 只有本插件打，影响≈0，记录在案。

**验收**：双插件 profile（dsh-llm-proxy + 本插件）下——它的 Clash 模型代理生效，我们的多出口调度/pinned/被动信号同时生效，互不感知；单插件 profile 行为与 IP-1..6 一致（回归）。

### 8.2 明确不做

- **不接 GoProxy 实例**（2026-09-05 摘牌，§1.2）：内建能力覆盖其全部角色后的决策。**触发重审条件**：真实用户反馈「已在跑 GoProxy 且不想装 sing-box」——届时补一个 30 行的 `/api/proxies` 只读 client 即可。
- **不自写加密协议栈**（vmess/vless/trojan/ss/hysteria2/anytls 的拨号实现）：解析进插件（§1.2.1），拨号一律委托 sing-box standalone（§1.2.2）。npm 生态无可用的纯 Node 栈（sing-box 包为占位符、Xray binding 仅 React Native、shadowsocks-js 停更），自写 = 每协议数百行密码学 + 持续跟进演进，明确不做。
- **不做多 pinned 策略**（轮询/按模型/按延迟选主力）：MVP 只 pin 一个（§3.6）；真实需求出现时作为 §3.3 排序键扩展。
- **不做 SOCKS5 出口直连**（MVP）：免费源里的 socks5 候选暂不收（准入只走 http 候选）；订阅的 socks5 节点经本地转换端口后实际是 http 可拨的本地地址，不受影响。undici SOCKS5 dispatcher 列 backlog。
- **不做两级健康持久化**：内存态，重启重建（免费源分钟级更新；手填/订阅清单本来就在 settings 里持久化）。
- **不做全模型 × 全出口矩阵扫描**：probeModels 是小集合（定案 §4.1）。仅当实测确认需要更细粒度的模型级配额地图才重新评估。
- **不做流中断重放/断点续传**：匿名通道无幂等性。
- **不做「按模型路由到不同出口」的策略配置**：两层健康（出口冷却 + 模型封禁）已经覆盖「这个出口不服务这个模型」的客观情况；用户主观的模型→出口偏好映射不做。
- **不复活 Go sidecar**：agent 形态与 `legacy/` 目录已移除（留存于 git 历史），proxies 语义由 TS 出口池承接，不投入新开发。

## 9. 风险

| # | 风险 | 处置 |
| --- | --- | --- |
| R1 | 全局 dispatcher 与其它装 dispatcher 的插件（dsh-llm-proxy、dsh-http-proxy、dsh-privacy-gateway）共存 | **谁后装谁生效**对双方都是灾难（对方把我们的路由层整个短路）。按对方的语义分三层处置（2026-10-31）：① **角色合成式**（dsh-privacy-gateway 的 `MaskingDispatcher`，ADR-0012：下游按 role 排序，`route` 在 `proxy` 之上、同 role 内新挂的在前；提供 `chainTo(d,{role})` / `below(d)` / `release(d)` / `downstreams()`）→ 我们以 `route` 挂进去，槽位留给它，脱敏先、选路后；用 `downstream()` 校验是否真被采纳，没采纳就照旧让位。池子不承运的流量按 `below(router)` **每请求**解析后交给真正的下层，所以后来才被 adopt 的代理层也收得到。离开时先 `release()`；若我们是最后一层（它拒绝清空）或没有 `release`，必须先塞一个活的 `proxy` 层——“全部关闭”会让 composer 回退到**最后一层**，那正是我们的尸体，全进程请求会一起失败（含脱敏）。② **替换式**（dsh-http-proxy / dsh-llm-proxy 同款：直接 `setGlobalDispatcher` 并在卸载时还原）→ 让位，`deferredReason` 上报，等它卸载。③ **脱敏不是必需**：没有 composer 时走原路径（自占槽位或让位），功能不依赖它。installer 只在**槽仍属于自己**时还原，准入时用 `routingInForce()` 复核一次，被顶掉会重装或如实退避。槽里若是已 **closed/destroyed** 的层（composer 的 `handback()` 可能把安装时捕获、随后被关闭的旧 router 装回，2026-11-27 本机事故即此链），按空闲槽位处理并直接覆盖：死层不承运任何请求，覆盖它不会短路任何活策略；反过来把它当 foreign 让位，就是全进程 fetch 报 `routing dispatcher closed` 直到重启。④ **自家残层**（2026-12-01 本机事故）：HMR 会在同一进程里重装本插件，上一代装进槽的层还活着、租约却还没挂出——`dispose()` 的 `offerSlot` 排在 `await healthWriter.flush()` 之后，而新世代只在组建时问一次槽位，于是这一层被判成 foreign，插件向**自己**让位（`deferred: … owned by "PoolRoutingDispatcher"`）并一直直连，直到下一次 install 恰好运行。现行规则：①路由层构造时打自有品牌（`pool/layer-brand.ts`——HMR 会重导入模块，`instanceof` 跨代失效，故用对象属性而非类身份；顺带把「它顶掉的 dispatcher」记在层上，顶替后才还得出原来那个）；②活的自家层**直接顶替**不是让位（新 router 进槽、旧层 `close()` 让在飞请求跑完；`install()` 与 `retarget()` 都要把「被顶掉的原 dispatcher」写到层上，否则下一次顶替再卸载就只剩一个裸 `Agent`）；③`dispose()` 必须在任何 await 之前 `offerSlot`，把竞态窗口压到零；④`#restoreFetch()` 只在「fetch 仍是自己换上的那个」且「槽里已无自家层」时还原，否则旧世代收尾会把新世代换上的 fetch 打掉。已知限制：dsh-http-proxy 装的是 `new Agent({factory})`，与普通 Agent 无法区分，现行判定会把它当空闲槽位（与本次改动无关，未修）。另有一个窄口子未修：上一代 runtime 若在自己 dispose 之后还有 in-flight admission（`engageRouting` 会 `install()`），它会把新世代的层当自家残层**偷回**槽位，60s 租约到点再还原成它记录的原 dispatcher，中间无人重装——现行靠交接时序而不是代次戳记。长期仍靠 DSH 官方提供 per-request dispatcher 注入点。 |
| R2 | ~~免费公共代理的安全风险（中间人、注入）~~ | 免费源已移除（2026-10-29）。手填/订阅出口同理：上游是 HTTPS，出口代理只能看到 CONNECT 隧道目标域名，不能读内容。 |
| R3 | 上游把「多 IP + 同 session id」识别为滥用 | 会话粘性（§3.3）+ 探活低频 + 诚实文案；若被封禁，退路是关掉本功能（enabled off 回直连）。 |
| R4 | ~~GoProxy API 变动~~（来源已摘牌，风险随之下线；重审时再评估） | — |
| R5 | 探活消耗配额反噬正常使用 | 同出口串行（同一配额桶不自己挤兑自己）；跨出口并发默认仅 3 且可调回 1（准入共享该上限）；被动信号优先；probeModels 小集合 + 池目标容量 20 封顶巡检面；冷却期不重探。稳态单轮消耗 ≈ 池容量 × probeModels 数 × 1 token。 |
| R6 | undici 8.x ProxyAgent keep-alive 坑 | 已由 dsh-llm-proxy 踩平并给出修法（clientFactory + pipelining:0），照抄。 |
| R7 | ~~免费源 URL 腐烂~~（免费源已移除，2026-10-29）（GitHub raw 限流/仓库跑路） | 26 源分散在 fast/slow 两档 + 源断路器自动跳死源；清单做成常量表随版本更新（抄 GoProxy 的清单维护方式）；全部源挂掉时状态机 emergency 暴力重试有上限，最终回直连不挂死。 |
| R8 | 免费代理把我们的请求代理到恶意中转（DNS 污染、假 200） | 准入第 3/4 步直探 Zen 真实端点（非通用测试站），假 200 过不了 chat 冒烟；HTTPS 证书校验不开（undici 默认校验 CONNECT 隧道内 TLS，代理无法伪造上游证书）。 |
| R9 | sing-box 子进程稳定性（崩溃/挂死/端口泄漏） | spawn 看护复用 agent-process.ts 的成熟模式（指数退避重启 + 连续崩溃熔断）；转换映射内存态，子进程重启后整表重建（本地端口重新分配，出口 agent 惰性重建）；插件 dispose 时整树回收。 |
| R10 | 订阅 URL 是用户敏感信息（机场账号凭证通常编码在 URL） | 只存 settings 文档（DSH 用户目录）；bridge describe 回显脱敏（仅尾段）；日志永不打印完整 URL；不回传任何远端。 |
| R11 | pinned 单点：主力出口故障期间用户未感知 | 默认强度：切换轮换池时设置页置顶提示（「主力出口冷却中，已临时切换」），恢复回归也提示一次。strict：故障本身就是用户要看到的信号（失败透传、绝不静默换路），设置页在 strict 生效时显示常驻「绝对固定已开启：失败不会自动切换」状态条，防止用户忘了自己开过 strict 而误以为插件坏了。 |
