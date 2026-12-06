---
name: wechat-mp-publisher
description: 保存或更新微信公众号普通长文草稿，包含 Markdown 排版、本地图片、完整原标题 H1、作者、封面和原生公众号名片。用户说“更新公众号”“把某文章更新到公众号”“同步 Muse 推文”“存草稿”“修复封面名片”“拉取最新推文”或要求检查发布管线时使用。支持双源增量、关键词检索、最新定位和已有草稿原地更新；交付止于草稿箱。
---

# 微信公众号草稿编辑

本机权威代码库为 `C:\Users\Administrator\wechat-mp-publisher-skill`，唯一入口为 `bin/launch-publisher.mjs`。两处已安装同名技能链接到该代码库；不要复制另一套扫描器和状态库。更换设备时先读 [configuration.md](references/configuration.md) 核对本机路径和私有依赖。

**交接给全新 Agent 时，先让它完整阅读 [handoff-prompt.md](references/handoff-prompt.md)**：那里有固定流程、判断矩阵、十条硬规则、状态语义、报告模板与禁止事项。不要凭记忆或旧会话数字直接开跑。

## 先核查，再检查，后编辑

1. 读取 [operations.md](references/operations.md) 与实际 CLI 帮助。定时任务同时读 [cron-scheduling-prompt.md](references/cron-scheduling-prompt.md)。
2. **第一件事：先核查待同步推文的真实性与论文/DOI 有效性**（不要把假论文、假 DOI 或半成品写进草稿箱）：

```bash
# 方式一：独立核查待处理推文的论文题目、DOI (Crossref/doi.org)、arXiv 编号、原文链接与本地图片
bun run verify

# 方式二：带 --verify 同步执行只读预检与在线学术真实性核查
node "C:/Users/Administrator/wechat-mp-publisher-skill/bin/launch-publisher.mjs" --check --verify
```

- 正式写入前（非 `--repair` 模式）引擎也会默认并发执行在线核查；发现 **404 假 DOI、DOI/arXiv 解析标题与推文声明严重不符、死链、0 字节损坏图片或占位符残留** 时直接阻断该篇同步。
- **被拦截或告警后的官网二次核验与修复闭环**：被 `--verify` 拦截（如 `doi.org` 404）或告警（如站方 403 / 无 DOI）时，Agent 应进一步前往出版社/期刊/arXiv/Dryad 等**官方页面**直接核实：
  1. **先用标准工具复核 DOI**：`node scripts/verify-doi-official.mjs <doi> --title "<英文标题>"`（Crossref 元数据 + doi.org Handle + 标题相似度；需要代理时用 `NODE_USE_ENV_PROXY=1` 配合 `HTTPS_PROXY`，不要给脚本传 `--proxy`，避免把本地回环送进代理）。
  1. 若官网确认论文与 DOI 真实存在，仅因新发表尚未同步至 `doi.org`/Crossref 或遇到反爬 403，确认内容无误后可显式使用 `--id <articleId> --skip-verify` 放行入草稿箱；
  2. 若官网核查出推文存在可据实修正的明确笔误（如 DOI 拼写、期号或链接误写，且具备修正授权），据实修正后重新通过 `--verify` 再保存草稿；修正方式优先使用私有 `content-corrections.json` 映射（`{ articleId: [{ find, replaceWith, note }] }`，引擎在内存中逐字替换，**源文件保持只读**，每次应用均打印审计日志；坏 JSON fail-closed，路径可用 `WECHAT_CONTENT_CORRECTIONS_FILE` 注入）。登记时用 `node scripts/private-json.mjs corrections add <spec.json>`（解析→校验→原子替换；同 `find` 自动更新，不重复追加），不要用内联 `node -e` 拼 JSON；
  3. 若官网查无此文、存在无法修正的伪造/张冠李戴或关键信息无法核实，坚决拦截，不保存到草稿箱。
- `--strict-verify` 连警告也阻断，`--skip-verify` 仅在人工或官网二次核实确认无误后显式配合 `--id` 使用。

3. 执行只读预检或快捷检索（不写历史/锁/基线，不触碰浏览器）：

```bash
# 全量只读检查（遇缺短题会附内容摘要并继续列出全部候选）
node "C:/Users/Administrator/wechat-mp-publisher-skill/bin/launch-publisher.mjs" --check

# 按关键词快速定位特定文章及当前草稿状态（支持 ID/文件名/标题/正文）
node "C:/Users/Administrator/wechat-mp-publisher-skill/bin/launch-publisher.mjs" --check --search "GEM-15"

# 快速定位最新 N 篇（按批次与修改时间倒序，默认 1 篇）
node "C:/Users/Administrator/wechat-mp-publisher-skill/bin/launch-publisher.mjs" --check --latest
```

`--check` 等价于 `--dry-run`。列出 `needs-title` 时先补短题，不把它当成正文损坏。没有可执行任务就报告退出，仅能说明 PC 当前索引。

3. 为新文（或源内容大幅改写需要换外题的稿件）按核心语义生成 15 字以内外题，使用内置命令原子合并进私有 `titles-override.json`（自动按 Unicode 字符精确计字，英文/数字/连字符计入；坏 JSON 拒写，不覆盖既有映射）：

```bash
bun run titles "<articleId>=<≤15字短标题>"
```

完整原题始终在正文首位 H1 保留。现有外题默认不改，确认文章替换或科学表述有误才显式指定。

4. 核对正文图片完整性与独立封面。无正文图合法，缺封面可准备独立 PNG/JPEG；本机私有 `generate-covers.py` 可用，但不随公开仓库分发。不能为选封面往正文塞图。
5. 执行明确范围，保存后独立重开验收。

## 复盘硬规则（2026-11-22 沉淀）

最近两周的 Bug、返工与回滚已归因到五个共同根因（代理信号代替真实路径、单次观测写成长期承诺、字符串/DOM 边界假设、环境与生命周期未纳入契约、修复未回写成检测）。完整账本与证据见 [lessons-learned.md](references/lessons-learned.md)。日常必须遵守：

- **真实路径优先**：登录看真实导航后的页面状态；保存看独立重开；论文看官方元数据；不要把 Cookie 存在、HTTP 200、fetch 成功、`saved-unverified` 当最终结论。
- **三态输出**：`healthy / needs-qr / unknown` 分别对应继续 / 人工扫码 / 可重试；不确定时不写草稿，也不误报扫码。
- **不承诺平台期限**：只写“由平台控制”，需要时给实测值和时间，不写“一次管一个月/96 小时”。
- **登录只在专用 Profile**：其它浏览器/设备登录同一账号可能顶掉自动化会话。
- **本地回环永不走代理**：启动器已强制 `NO_PROXY=127.0.0.1,localhost,::1`；CDP 先轮询就绪，卡死只重启专用 Profile。
- **标识符按边界匹配**：占位符、DOI、URL、标题长度按语法边界与码点处理，禁止全局前缀猜测。
- **派生状态只经工具改**：短标题用 `bun run titles`，内容修正用 `node scripts/private-json.mjs corrections add <spec.json>`；禁止内联 `node -e`/heredoc 拼 JSON。
- **写入前一次性 preflight**：全部新文外题、真实性、图片完整性、锁与队列一次校验，不合格在写第一笔前停止。
- **资源预检**：启动器检查仓库盘与临时盘空间（默认 300MB 安全线），不足直接退出；浏览器缓存用 `WECHAT_BROWSER_CACHE_DIR` 外置，TEMP 可指向 `D:\Temp\zcode`。
- **瞬时错误自动重试**：封面/CDN/页面加载超时重试一次；内容、标题、核查错误不重试。
- **平台 TTL 只测不猜**：`node scripts/session-expiry.mjs` 报告会话剩余小时（实测固定 96h、访问不顺延）；不承诺天数、不自动续期。
- **一修一测一诊断**：每个修复配回归测试或可重复诊断命令；排障先看 `node scripts/keepalive-report.mjs 7` 的时间线。

## 命令选择

`articleId` 是 `source:batch:prefix`；微信数字 `appmsgid` 是远端草稿 ID，两者不同。

```bash
# 指定单篇处理（自动按指纹选择新建、原地更新或跳过；找不到 ID 报错退出码 1）
node bin/launch-publisher.mjs --id muse:20261113_1105:01 --title-override "GEM-15全球15米高程模型"

# 直接处理最新 1 篇
node bin/launch-publisher.mjs --latest 1 --title-override "<≤15字短标题>"

# 仅修补 H1、作者、外题、封面、名片，保留正文与原图
node bin/launch-publisher.mjs --repair --id <articleId>

# 明确从干净源文重建已有普通长文，仍使用原草稿 ID
node bin/launch-publisher.mjs --refresh-content --id <articleId>

# 批量任务
node bin/launch-publisher.mjs --titles "C:/Users/Administrator/.agents/skills/wechat-md-pipeline/data/titles-override.json"

# 轻量登录态探测（单独使用；仅访问官方后台首页检测当前登录态，不扫描/不改写草稿）
# 平台负责会话期限，不保证续期天数/月数；仅明确登录页才提示人工扫码续期。
# 输出 keepalive-status=healthy|needs-qr|unknown（退出码 0/3/4），unknown 不代表需要扫码。
# 专用浏览器端口无响应时会自动只重启专用 Profile；如要禁用自动重启：WECHAT_NO_BROWSER_AUTORESTART=1
# 历史时间线：node scripts/keepalive-report.mjs 7
# 登录态剩余时间（只读、不输出 Cookie 值）：node scripts/session-expiry.mjs
# 实测 Cookie Max-Age=96h，打开官方根路径会刷新为“当前+96h”；服务端仍可随时撤销会话
node bin/launch-publisher.mjs --keepalive
```

只使用 `--help` 实际提供的参数；没有 `--covers` 参数。`--title-override` 仅限单篇模式（未配合 `--id`/`--latest 1`/`--search` 时被门禁拦截退出码 2）。正式写入前启动器自动执行 TypeScript 检查，失败即停止。

已有映射原地更新；旧基线无映射先核对真实正文、论文与图片，不清历史、删基线或另建替代。

## 编辑器与来源约束

- 普通长文正文必须是可见可编辑的 `.rich_media_content .ProseMirror`。标题/摘要可能也有 ProseMirror，图片轮播消息还会保留隐藏长文镜像；“从这里开始写正文”不代表真实空稿。遇到 `unsupported-message-type` 保留原稿并持久化标记，后续全量同步自动跳过不再浪费超时时间（显式 `--id` 仍可单独检测），不改 CSS 或隐藏类型。
- 复用宝玉 browser 路线专用 Profile 和主页，按 Profile 查端口，使用实际 WebSocket。若专用 Profile 尚未运行，统一引擎会以独立脱管进程安全拉起专用实例并保持常驻（不杀其它普通 Edge）。仅关闭本任务标签，不关闭用户标签、不反复开窗或弹二维码图片。公众号登录过期报告 `needs-attention`，与模型服务鉴权分开报告。
- Muse 来源 `F:\同步文件夹\公众号\每日推文` 与本地独立来源 `Z:\自媒体\公众号\每日推文` 保持分离且发布只读。缓存、状态、封面、模板、日志与截图留在私有目录。
- **GitHub 同步通道（可选）**：当远端经私有仓库（如 `ruiduobao/zimeiti-sync`）分发时，先执行 `node scripts/sync-from-github.mjs`（或 `bun run sync:github`）把 `*_本地版.md` 与 `images/**` 增量拉到本地镜像目录，再把 `WECHAT_MUSE_ROOT` 指向该镜像。脚本读取仓库根私有 `.env` 中的 `GITHUB_SYNC_TOKEN/REPO/DEST`，以 blob sha 做增量与删除同步；跳过体积巨大的 `_网页版.html` 与原始大 Markdown。每次输出拉取时间、远端提交时间与距今，并审计“在仓库但发布器扫不到”的命名（缺 `_本地版`/缺 `NN_` 前缀），不让文件被静默过滤。镜像与历史源路径不同时，用 `WECHAT_FP_PATH_FROM`/`WECHAT_FP_PATH_TO` 归一化图片指纹路径，避免误判整批内容变更。
- 完整正文通过原生 HTML 复制粘贴交给微信编辑器，复制页仅包含本次内容，复制后关闭；这会覆盖系统剪贴板，不读取原剪贴板。粘贴后轮询等待整篇规范化文本真正变为新内容，防止读取旧正文快照误判丢占位符。
- 逐图通过原生选区（带抖动短重试）替换唯一文字占位符，核对全篇文本精确差值并上传。残留占位符或选区不稳时停止，不直接改 `textContent` 或 `innerHTML` 假装修复。
- **零缩进与零空行铁律**：渲染预处理自动剥离非代码块正文段落与列表行首多余缩进（空格/Tab/全角 `\u3000`/`&nbsp;`）、归零 `<p>`/`<ul>`/`<ol>`/`<li>` 的左右 `margin`/`padding`/`text-indent`（避免相对 H1 莫名右缩进），展开外层 `section.container` 并清除标签间空白节点；上传图片及插入名片后，通过原生 `Backspace`/`Delete` 按键清除正文内部、H1 后、图片前后及名片前的所有残余空段落。
- **文末页脚统一（2026-11-28 起）**：渲染前由 `normalizeArticleFooterMarkdown`（`scripts/article-content.ts`）在内存中规范化文末页脚，源文件只读。仅当文末 12 行内存在「本文素材来源：<期刊>，由 Muse 翻译整理，锐多宝审核。」才改写（期刊名逐字保留），推广行统一为「更多数据、教程与工具，使用[www.ruiduobao.com](http://www.ruiduobao.com)（网站谐音为"锐多宝"，50个遥感地信工具箱打开即用）。」（必须写成显式 Markdown 链接：裸 URL 后紧跟中文括号时自动链接会把整段中文吞进 href，生成失效链接并额外产出"引用链接"脚注块），并在名片前注入私有工具箱推广图（默认 `C:\Users\Administrator\.agents\skills\wechat-md-pipeline\data\toolbox-footer.png`，可用 `WECHAT_TOOLBOX_FOOTER_IMAGE` 覆盖）；推广图缺失时降级为纯文字页脚并打印警告，不阻断发布。无该页脚的文章不做任何改写。
- **发布前审计与隔离（2026-12-05 起）**：`--check` 与正式写入前会做纯文本审计——正文出现「核查说明」「（不发，只留底）」「内部留底」等标记时直接拦截，必须先用 `private-json.mjs` 登记 corrections；页脚“来源+推广同行 / 超出文末 12 行 / 缺推广行”会告警，因为这些写法统一页脚修不了。服务端返回 `系统错误(320003)` 的草稿记为 `draft-unopenable`，连续 2 次写入私有 `draft-quarantine.json` 并默认跳过：不要每批重试、不要另建替代稿；人工后台处理后用 `--id` 显式重试或 `--retry-quarantined` 全量重试。
- **身份级判重（2026-12-06 起）**：同一论文的改写稿内容指纹不同，预检会按 `- DOI：` 行与 arXiv 编号与已确立文章比对；命中打印「同论文重复风险」并默认暂扣，不自动新建。确认要发用 `--id` 显式放行；更新旧稿用 `--refresh-content --id <旧ID>`。
- 发现多个 H1 或 H1 包含实质正文时，报告 `needs-content-refresh`，按源文原 ID 重建。原生名片必须是真正 `mp-common-profile`，身份正确并居尾；可视 div 不能替代。

现场规则见 [editor-reliability.md](references/editor-reliability.md)，按错误恢复见 [troubleshooting.md](references/troubleshooting.md)。

## 成功判定与报告

保存取得 ID 后先保全 `saved-unverified`，再从独立新标签读取同一 ID（条件轮询等待正文、图片、封面及名片真实解码就绪）：

- 首位唯一完整原标题 H1，作者和外题正确。
- 正文文字与保存前一致，没有占位符、定位标记或本地图片路径；独立重开校验确认**正文零空行且零异常段落缩进**（`emptyParagraphCount === 0` 且 `indentedParagraphCount === 0`）。
- 图片数量准确且全部加载；首先比较合法 qpic `/0`/`/640` 规范化 URL，若微信保存时对同一素材去重或重签名导致 URL 变化，则以 32×32 RGBA 内存像素交叉 MAE 验证各位置内容与顺序完全匹配。不放宽错图或乱序。
- 封面实际非空，末尾正确原生名片仍存在。

自动保存、按钮、toast、编辑态 DOM、回包均不能单独算完成。失败时先持久化自动保存候选 ID，再独立核对；身份核对失败保留候选并阻止重复新建。完整写入未验收保留 `pendingContentUpdate`，重跑继续原 ID 全量更新，不能降级为元数据修补后跳过。元数据修补只推进特性修复记录；完整正文和图片真实保存并复验通过后才能推进 `appliedFingerprint`。

汇报本次唯一新增成功、已有稿更新、原有已验证跳过、待核对、缺图、特殊类型与未验收。新文先失败后修补成功仍只算一篇新增；不要把有 ID 等同于完整源内容已应用，也不要沿用历史固定篇数。

只保存草稿，不发表、群发或通知关注者。源文、映射、名片模板、截图与凭据不进入公开仓库。

## 更新技能后的独立验证

先执行类型检查和回归，再按 [testing.md](references/testing.md) 核验测试矩阵；真实测试选已有映射的普通长文，分别覆盖多图与零图稿，原 ID 保存并独立重开。

```bash
bun run typecheck
bun run test
```

明确报告实测覆盖和未覆盖能力。子 agent 启动失败或工具阻塞不能算独立测试通过；离线通过不能代替网站实测。登录过期或平台变化时明确停止，不承诺永久免登或无条件成功。
