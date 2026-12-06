# 日常操作手册

本手册适用于保存和更新微信公众号普通长文草稿。执行边界是草稿箱；最终发表、群发及通知关注者不在本技能范围内。

## 1. 确认代码与运行环境

在仓库根目录执行下面的命令。Windows PowerShell 和 Git Bash 均建议给含空格的路径加引号。

```bash
node --version
bun --version
bun install --frozen-lockfile
node bin/launch-publisher.mjs --help
```

Node.js 负责统一启动器，Bun 负责 TypeScript 运行时。正式写入前，启动器使用本仓库的 TypeScript 做类型检查。Bun 找不到时可设置 `WECHAT_BUN_PATH` 为实际可执行文件路径。其它路径与本机依赖见 [configuration.md](configuration.md)。

本机 `.agents/skills/wechat-mp-publisher` 与 `.zcode/skills/wechat-mp-publisher` 链接到同一代码库。修改仓库即可更新两处入口，不要再复制一套运行时。换设备时应先核对链接目标、私有配置与实际 CLI 帮助。

## 2. 第一件事：核查推文真实性与只读预检

每次有待同步的新文件或内容更新时，**第一件事必须核查推文本身是否有问题**：论文是否真实存在、DOI 能否解析及标题是否一致、arXiv/GitHub/项目链接是否有效、本地图片是否完整无损。

若推文经 **GitHub 私有仓库**（如 `ruiduobao/zimeiti-sync`）分发，先增量拉取到本地镜像，再做预检：

```bash
# 读取私有 .env 的 GITHUB_SYNC_TOKEN/REPO/DEST，只拉 *_本地版.md 与 images/**
node "C:/Users/Administrator/wechat-mp-publisher-skill/scripts/sync-from-github.mjs"
```

镜像目录通过 `WECHAT_MUSE_ROOT` 接入；与历史源路径不同时，用 `WECHAT_FP_PATH_FROM`/`WECHAT_FP_PATH_TO` 归一化图片指纹路径，避免整批误判为内容变更。

```bash
# 1. 在线核查全部待处理文章（或用 --latest 1 / --id <articleId> / --search "<关键词>"）
bun run verify

# 2. 只读预检 + 同步核查（或仅快速预检 --check）
node bin/launch-publisher.mjs --check --verify

# 按关键词快速定位特定文章（匹配 ID、文件名、标题或正文前3000字，含已 SKIP 项）
node bin/launch-publisher.mjs --check --search "GEM-15"

# 按批次与修改时间倒序，直接查看最新 N 篇（默认 1 篇）
node bin/launch-publisher.mjs --check --latest
```

正式执行 `CREATE` 或 `CONTENT-UPDATE` 前，引擎也会默认自动并发运行该项核查；遇到 `doi.org` 404、DOI/arXiv 标题与推文声明不符、死链或残余占位符时默认拦截，绝不把未核实推文直接写入草稿箱。被拦截或遇到站方 403/无 DOI 告警时，Agent 应继续前往期刊/出版社/arXiv/Dryad **官方网站**二次核实：若官网证实 DOI/论文真实仅因新发尚未同步至 `doi.org`（或反爬 403），确认无误后可用 `--id <articleId> --skip-verify` 放行同步；若官网查出明确笔误（如 DOI 拼写误写），优先在私有 `content-corrections.json`（`{ articleId: [{ find, replaceWith, note }] }`）登记逐字修正——引擎在内存中改写后重新通过 `--verify` 再保存草稿，**源文件始终保持只读**，每次应用打印审计日志，坏 JSON fail-closed；仅对官网查无此文、属假造或无法修正核实的文章保持拦截不入草稿箱。可用 `--strict-verify` 对警告也严格阻断。

预检比较当前 PC 可见的两个来源与私有状态库。它不写历史、基线或进程锁，也不连接浏览器。未连通的 Muse 远端可能还有未到达本机的文件，因此只报告 PC 当前索引。指定不存在的 `--id` 会报错退出码 1，不再当作“0任务”跳过。已确认的非普通长文（如图片轮播消息）会被记忆标记并在默认批量同步时自动保留跳过，不再每次浪费浏览器超时时间（显式 `--id` 仍可单独检测）。

文章身份为 `source:batch:prefix`，例如 `muse:20261112_0700:01`。微信数字 `appmsgid` 是草稿 ID，两者不要混用。日常用 `articleId` 选择文章，由状态引擎找到对应草稿。

动作的含义：

| 动作 | 执行含义 |
|---|---|
| `SKIP` | 当前状态及对应指纹已验收，无需编辑 |
| `CREATE` | 基线以外且没有既有草稿映射的新文章 |
| `CONTENT-UPDATE` | 从源文更新已有普通长文正文和图片 |
| `REPAIR` | 修补 H1、作者、外题、封面、名片，保留正文和原图 |
| `NEEDS-RECONCILE` | 身份或历史映射需要核对，不允许从零建稿 |

`needs-title` 表示缺少合规短标题，并不代表源文损坏。预检继续列出其它文章；正式执行前仍须为新文补齐短标题。不能缩短源文件里的完整原题来满足外题限制。

基线文件不存在时，当前来源会生成内存中的历史基线，当前已有文章先待核对；正式运行才受控持久化基线。这是为了避免重建用户原有草稿。首次安装不能把“0可执行”误当成所有文章已经保存，也不能盲目清空真实基线。确认是全新账号、全新来源时，应先在隔离测试路径验证配置，再建立经确认的初始映射/基线。

## 3. 准备外题与封面

按论文或事件的核心含义生成15字以内外题，字数按 Unicode 字符计算，英文、数字和连字符也计入。完整原题始终在正文首位 H1 保留。现有外题默认保持，明确发现错误时才指定新题。

私有标题映射示例：

```json
{
  "muse:20261112_0700:01": "全球野火年度遥感观察",
  "muse:20261112_0700:02": "海洋光合作用参数集"
}
```

该文件是 `articleId -> 短标题` 字典，不是草稿数字 ID 字典。推荐使用内置安全工具添加或更新短标题（自动核验 15 字上限、fail-closed 保护损坏 JSON、原子合并写盘，不丢失既有项）：

```bash
bun run titles "muse:20261113_1105:01=GEM-15全球15米高程模型"
bun run titles --list
```

也可以传入自定义 `--titles` 文件预检：

```bash
node bin/launch-publisher.mjs --check --titles "C:/private/titles-override.json"
```

正文无图也可以保存文章，但仍需要封面。处理顺序是复用已有有效封面、选择正文图，或上传独立封面文件。封面映射也是私有 `articleId -> 绝对图片路径` 字典，当前没有 `--covers` 参数。

本机私有 `generate-covers.py` 可以为零正文图文章生成文字封面。它不包含在公开仓库内，换设备需要另行准备生成器，或自己提供可用 PNG/JPEG 封面。不要把独立封面插进正文来充当正文图。

### 文末页脚规范化（2026-11-28 起自动生效）

保存渲染时，引擎在内存中把文末「素材来源 + 推广」页脚统一为当前版本（源文件只读，不改写镜像/Z 盘/F 盘任何文件）：

```
本文素材来源：<期刊名，逐字保留>，由 Muse 翻译整理，锐多宝审核。
更多数据、教程与工具，使用[www.ruiduobao.com](http://www.ruiduobao.com)（网站谐音为“锐多宝”，50个遥感地信工具箱打开即用）。

![锐多宝工具集](<私有工具箱图>)
```

- 推广行必须写成显式 Markdown 链接 `[www.ruiduobao.com](http://www.ruiduobao.com)`：裸 URL 后紧跟中文括号时，Markdown 自动链接识别会把整段中文吞进 href，生成失效链接并额外产出“引用链接”脚注块。引用脚注默认关闭（`citeStatus` 默认 `false`，需要时用 `citeStatus: true` 或 `WECHAT_CITE_STATUS=1` 开启）。
- 触发条件：文末 12 行内存在「本文素材来源：…由 Muse 翻译整理，锐多宝审核。」行；无该页脚的文章原样通过，不做任何注入。
- 旧写法（如只有裸 `使用www.ruiduobao.com`、行间空行差异、行尾句号缺失）全部归一到上述文案；工具箱图固定插在页脚文字之后、原生名片之前。
- 工具箱图默认读私有资产 `C:\Users\Administrator\.agents\skills\wechat-md-pipeline\data\toolbox-footer.png`，可用环境变量 `WECHAT_TOOLBOX_FOOTER_IMAGE` 覆盖；图缺失时降级为纯文字页脚并打印 `[article-content]` 警告，不阻断发布。每次应用都会打印「已规范化文末页脚」审计行（含期刊名与是否含图）。
- 已按旧页脚入库的历史稿不会被自动重写（源指纹未变会正常 SKIP）；需要补页脚时对单篇显式 `--refresh-content --id <articleId>` 原稿重建。
- 注意：草稿已被用户设定「定时发表」后，服务端会拒绝内容保存（`ret=320005 此草稿已设置定时发表`）。此时停止该篇并如实报告，不重试、不新建替代稿；待其正式发表后再走全量更新。

## 4. 单篇编辑

优先做小范围验证，再进行批量操作。

```bash
# 按状态选择更新或跳过
node bin/launch-publisher.mjs --id muse:20261112_0700:01 --title-override "全球野火年度遥感观察"

# 只修补特性，不重建正文
node bin/launch-publisher.mjs --repair --id muse:20261112_0700:01

# 明确按干净源文在原草稿重建完整内容
node bin/launch-publisher.mjs --refresh-content --id muse:20261112_0700:01
```

`--refresh-content` 需要已有草稿映射。旧基线缺映射时先核对真实草稿的论文、正文和图片，保留候选证据；不要删历史、清基线或另建替代稿。

图片轮播消息可能保留隐藏的普通长文编辑器。“从这里开始写正文”不等于线上稿件是空白。遇到 `unsupported-message-type` 停止该篇，保留其 ID 并报告，不改 CSS 或隐藏类型。

## 5. 批量操作

```bash
node bin/launch-publisher.mjs --titles "C:/private/titles-override.json"
```

可以按实际帮助中的 `--source`、`--batch`、`--days`、`--limit` 缩小处理范围。已有验收稿会跳过，单篇失败不代表其余篇未执行；看逐篇结果和末尾汇总。

复用宝玉路线的专用浏览器 Profile 与后台主页。按 Profile 查找调试端口，并使用 `/json/version` 返回的实际 WebSocket。若专用 Profile 尚无运行中的调试实例，引擎会以独立脱管进程安全拉起专用浏览器并等待就绪（绝不关闭或杀掉用户其它普通 Edge）。只关闭本任务创建的编辑、复制和复验标签。不要关闭用户标签或反复弹扫码图片。

登录失效时报告需要续期；模型服务商拒绝子 agent 请求与公众号登录失败是两件不同的事。

微信公众号后台的会话期限由平台控制，本项目无法保证保活能顺延固定小时数、天数或月数。**实测（2026-11-25）**：平台签发的 `slave_sid`、`data_ticket`、`bizuin`、`slave_bizuin`、`data_bizuin` 的 `Max-Age` 为 **96 小时（4 天）**；打开官方根路径会重新下发这些 Cookie，把到期时间刷新为“当前时刻 + 96h”（实测单次访问后到期时间前移约 41 秒）。因此**每小时保活可以让 TTL 滑动**，但不能阻止服务端侧失效（如其它浏览器/设备登录同一账号顶掉会话、风控撤销）。一次扫码能撑多久取决于是否持续访问且会话未被撤销，不承诺固定天数。查询剩余时间用只读工具：

```bash
node scripts/session-expiry.mjs
# 输出各会话 Cookie 的剩余小时数（不输出任何 Cookie 值）与预计失效时间
# 退出码: 0 正常；3 剩余不足 24 小时（需安排扫码）；4 浏览器未运行/CDP 不可用；5 未登录
# 每小时巡检必须同时报告：keepalive-status、会话剩余小时、磁盘剩余、待处理篇数
```

`--keepalive` 路径不读取 Cookie；只有普通发布路径的会话守卫会通过 CDP 读取 Cookie 的名称/域等元数据来确认 `slave_sid` 是否存在，且不记录、不导出、不打印任何 Cookie 值。`--keepalive` 只会开一个任务自有标签正常访问一次官方后台首页，读取最终路径、是否带 token 与页面结构标记后立即关闭该标签（不扫描、不建稿、不改稿、不动用户标签）：

```bash
bun run keepalive
# 或
node bin/launch-publisher.mjs --keepalive
```

判定输出固定为 `keepalive-status=healthy|needs-qr|unknown`，分别对应退出码 0/3/4：healthy 要求页面最终落在官方 `/cgi-bin/home`、URL 含 token 且页面出现后台新建菜单；落在 `/cgi-bin/loginpage` 或 `/cgi-bin/mpqrconnect` 判定 needs-qr 并建议在专用浏览器人工扫码续期；导航失败、标签未就绪或无法识别的页面判定 unknown。unknown 仅表示未能确认当前状态，不代表登录失效，也不要据此提示扫码。每次观测会追加一行脱敏记录到私有 `wechat-md-pipeline/data/keepalive-history.jsonl`（时间、状态、原因、HTTP 码，不含 token/Cookie），用 `node scripts/keepalive-report.mjs 7` 可查看状态切换时间线。调试端口“进程在、CDP 不响应”时，引擎只终止 `user-data-dir` 精确等于专用 Profile 的 Edge 进程并重新拉起（`WECHAT_NO_BROWSER_AUTORESTART=1` 可禁用）；本地回环已在启动器强制加入 `NO_PROXY`，不受 Clash 等系统代理开关影响。扫码续期始终由人工在专用 Profile 窗口完成；请勿在其它浏览器重复登录同一账号，否则可能把自动化会话顶掉。

## 6. 保存与独立验收

每次保存都需要独立新标签从服务器打开同一草稿 ID，通过条件轮询等待标题、封面、正文图片与名片真正加载后检查：

1. 重开 ID 与保存 ID 相同。
2. 首元素为唯一完整原题 H1，作者和外题正确。
3. 正文文字与保存前一致，没有图片占位符、定位标记或本地图片路径；正文内部、H1 后、图片前后与名片前零多余空行，段落与列表项零异常水平缩进。
4. 图片素材数量、顺序与加载均正常（`complete && naturalWidth > 0` 且为合法 qpic 域名）。
5. 封面 URL 实际有效，原生名片账号正确且居于正文末尾。

微信将同一合法 qpic 素材从 `/0` 显示尺寸改成 `/640` 时优先通过规范化 URL 比较；若微信服务端落库时因去重或重签名改变素材 URL 路径，则以 32×32 RGBA 内存像素交叉 MAE 验证各位置图片内容及顺序完全匹配，不放宽错图或乱序。

保存取得 ID 后先记录 `saved-unverified`。微信也可能自动保存新稿；失败重跑前应核对并保全已分配的 ID，避免重复创建。自动保存、toast 和回包均不能单独算验收通过。

元数据修补通过只推进特性修复记录。只有完整正文和图片真正保存并复验通过，才推进 `appliedFingerprint`。完整写入未验收时持久化 `pendingContentUpdate`；再次运行优先继续原 ID 的完整更新，显式 `--repair` 会提示需要完整重建。元数据修补不能清掉该待完成标记。

新稿自动保存取得 ID 后，先以候选证据保全，再独立核对身份；核对失败或超时也不会丢候选，下一次进入待核对而非重新新建。不要把“有 ID”“verified”“完整正文已应用”当成同一个统计量。

## 7. 同步、审计与隔离（2026-12-05 起）

### 同步输出要能回答“为什么没看到”

`sync-from-github.mjs` 现在固定打印：拉取时间、远端 HEAD 与提交时间/距今、下载/移除数量。报告里必须带上这些字段；“已是最新提交”只代表拉取瞬间，不能等同于“没有新文”。

同时它会审计**在仓库但发布器扫不到**的稿件：批次目录下没有 `_本地版` 后缀、或文件名缺 `NN_` 前缀的 `.md` 会逐条列警告。处理方式：把源文件复制到本地源 `Z:\自媒体\公众号\每日推文\<批次>\01_<名>_本地版.md`（源目录保持只读），再走标题/封面/发布流程；不要把同步过滤器当成“内容不存在”。

### 发布前正文审计

`--check` 与正式写入前都会对候选正文做纯文本审计（`scripts/publish-audit.ts`）：

- **阻断**：出现「核查说明」标题、「（不发，只留底）」「内部留底/以下不发」等标记。必须先用 `private-json.mjs corrections add` 登记内存删除/改写，重跑通过后才可发布。
- **警告**：`本文素材来源` 与推广语同行、页脚不在文末 12 行内、来源后 4 行内缺推广行——这些写法统一页脚规范化修不了，需先拆行/补行或登记修正。
- 提示：会被规范化自动修复的旧文案（分成两行的旧推广句）不再重复报警，但仍以渲染结果为准。

### 同一论文改写稿的身份级判重（2026-12-06 起）

内容指纹只能识别“字节相同”的重复；同一 DOI/arXiv 的改写稿（措辞、图号、标题都变）会在预检阶段被按身份暂扣：

- 只认稿件元数据 `- DOI：` 行与 arXiv 编号（含 `10.48550/arXiv.xxxx`），数据集/参考文献 DOI 不参与；
- 命中时打印 `⏸ 同论文重复风险 [新ID]：与已确立 <旧ID> 共享 doi/arxiv`，默认不新建，也不计入就绪篇数；
- 确认要发：`--id <新ID>` 显式放行；要更新旧稿：`--refresh-content --id <旧ID>`。

### 不可打开草稿的隔离

微信服务端对个别草稿返回 `系统错误(320003)`，编辑页永远没有 `#title`。引擎现在会识别该文案并抛 `draft-unopenable`，按 articleId 记入私有 `data/draft-quarantine.json`：

- 连续 2 次即标记隔离；后续批量默认跳过并在汇总里显示「隔离跳过 N 篇」，不再计为失败、不再每批重复等 30 秒。
- 人工在后台处理/删除旧稿后，用 `--id <articleId>` 显式重试（成功后自动清除隔离），或 `--retry-quarantined` 重试全部隔离项。
- 隔离只针对“服务端拒绝打开”，普通 `#title` 加载超时仍按瞬时故障处理，不写隔离。

### git push TLS 失败的回退

本机 `git push` 常挂死或非快进被拒；统一用：

```
node scripts/push-via-github-api.mjs [--also-main]
```

它从 `git cat-file blob HEAD:<path>` 读取**已提交内容**（不能读工作区，本机 autocrlf 会把 CRLF 推上去），经 blobs→trees→commits→PATCH refs 推送，并在结束时强制比对远端 tree 与本地 `HEAD^{tree}`；不一致退出 1。推送成功后再更新本地 `origin/*` 引用（或下次 fetch）以免状态误读。

## 8. 报告与故障恢复
按本次开始时的任务集合统计：扫描来源数、唯一新增成功数、已有稿更新数、原有已验证跳过数、待核对、缺图、特殊消息类型、失败或未验收。相同新文先失败再修补通过，仍只算一篇新增成功，不能再算一篇独立更新资产。

### 现场故障速查（2026-11-22 复盘）

排障顺序固定：先看时间线，再看环境，再动代码。

1. **登录态相关**
   - 先跑 `node scripts/keepalive-report.mjs 7`：确认是“真掉线”还是“误报/环境故障”。
   - `needs-qr`：只提示在专用 Baoyu Profile 窗口扫码；其它浏览器登录会顶掉会话。
   - 扫码后发布仍报 `#title` 超时：检查浏览器是否同时存在多个不同 `token=` 的后台标签（旧会话残留）。引擎检测到多 token 会自动导航根路径刷新；若仍失败，关掉多余后台标签或重启专用 Profile 再试。
   - `unknown`：不要提示扫码。检查 `NO_PROXY` 是否包含 `127.0.0.1,localhost,::1`（启动器已强制）；检查调试端口是否“进程在、CDP 不响应”。引擎会自动只重启专用 Profile；禁用自动重启用 `WECHAT_NO_BROWSER_AUTORESTART=1`。
   - 平台会话 Cookie 实测 `Max-Age≈4 天`，任何“一个月”表述都不成立。
2. **占位符/图片相关**
   - `未定位到占位符 WECHATIMGPH_n`：先确认编辑器里该占位符是否只出现一次。必要时用 `WECHAT_DEBUG_PLACEHOLDER=1` 重跑，看 `count/strippedCount/hits`。
   - 已知陷阱：下一个块以数字开头（如图注年份 2026）时，旧逻辑会把 `WECHATIMGPH_1` 误判成 `WECHATIMGPH_10` 前缀；现已按文本节点匹配修复。
   - 图片上传失败但本地文件正常：检查是否是重复引用同一图片或占位符被粘贴阶段拆分。
3. **DOI/链接相关**
   - 自动核查 `network-error`：先用 `node scripts/verify-doi-official.mjs <doi> --title "<英文标题>"` 做 Crossref + doi.org 双重核验；仍需代理时用 `NODE_USE_ENV_PROXY=1` 配合 `HTTPS_PROXY`，不要给本地回环设代理。
   - 论文真实但代码库 404：按事实在 `content-corrections.json` 改写为“代码暂未公开”，用 `node scripts/private-json.mjs corrections add <spec.json>` 登记，禁止内联 `node -e` 拼 JSON。
   - 只有主 DOI（`- DOI：` 行）参与标题相似度；参考文献/数据集 DOI 只检查可解析。
4. **批量写入相关**
   - 写入前会一次性校验全部新文外题（≤15 码点）；缺题直接停止，不会跑半批。
   - `saved-unverified` 是“已保全 ID、尚未独立复验”的中间态；只有独立重开 8 项全过才算成功。
   - 批次中途失败后重跑同一条命令即可续传；不要手工改历史或另建替代稿。
5. **磁盘/资源相关**
   - 启动器会检查仓库盘与临时盘空间，低于 `WECHAT_MIN_FREE_MB`（默认 300）直接退出；把 `TEMP`/`TMP` 指向有空间的盘（如 `D:\Temp\zcode`）。
   - 浏览器缓存用 `WECHAT_BROWSER_CACHE_DIR` 外置；不要把浏览器缓存与临时图片都留在系统盘。
   - 磁盘写满的典型症状：同步 `ENOSPC`、重开复验 `cloneNode` 空指针、封面/CDN 超时——先看磁盘，不要改内容。
6. **瞬时故障重试**
   - 封面 8 秒超时、CDN 图片 40 秒超时、页面加载 `Execution exception` 会自动重试一次；内容/标题/核查错误不会重试。
   - 重试后仍失败，先查磁盘与网络，再考虑内容。

巡检报告固定包含四项：`keepalive-status`、会话剩余小时（`session-expiry.mjs`）、磁盘剩余、待处理篇数。

详细诊断写私有报告，公开总结只给步骤、测试类别及实际结论。不要公开文章正文、账号模板、登录参数或状态映射。故障对照见 [troubleshooting.md](troubleshooting.md)，事故根因与长期规则见 [lessons-learned.md](lessons-learned.md)，测试方法见 [testing.md](testing.md)。
