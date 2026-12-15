# WeChat MP Publisher Skill

把 GitHub 仓库链接交给你的 AI Agent，它就能把本地 Markdown 推文核查、排版并安全保存到微信公众号草稿箱——**只存草稿，不发表**。

<p>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="MIT License" /></a>
  <img src="https://img.shields.io/badge/Node-%3E%3D20-green.svg" alt="Node" />
  <img src="https://img.shields.io/badge/Bun-%3E%3D1.4-orange.svg" alt="Bun" />
  <img src="https://img.shields.io/badge/Protocol-Chrome%20CDP-red.svg" alt="Chrome CDP" />
  <a href="CONTRIBUTING.md"><img src="https://img.shields.io/badge/PRs-welcome-brightgreen.svg" alt="PRs Welcome" /></a>
</p>

> 面向 **ZCode / Claude Code / Codex** 等 Agent 的开源技能：无需企业认证、无需 AppID/AppSecret、无需公网 IP 白名单，直接复用本机专用浏览器的公众号登录态。

---

## 它能做什么

- **增量拉取**：从私有 GitHub 推文仓库拉取 Markdown、配图与视频到本机只读镜像，记录提交与命中/下载/移除数量，并审计命名问题。
- **核查真伪**：自动检查论文题目、DOI（Crossref / doi.org 标题比对）、arXiv、原文链接、本地图片与占位符；`WARN` / `FAIL` 逐篇跟进官网二次核验。
- **检查登录态**：`--keepalive` 在专用浏览器 Profile 中探测官方后台首页，返回 `healthy` / `needs-qr` / `unknown`，不读取也不输出 Cookie。
- **微信公众号排版**：完整的 Markdown 转公众号 HTML，零缩进、零异常空行，正文首位保留唯一完整 `<h1>`，列表外题可用 ≤15 字短标题覆写；内置 **10 个原创排版主题**，可用 `--theme` 指定。
- **图片与视频插入**：图片经 CDP 直传微信素材并做 32×32 RGBA 像素顺位校验；Markdown 独立行写 `[[VIDEO:相对路径 | 可选标题]]` 即可走编辑器原生流程上传并插入本地 `mp4/mov/m4v` 视频，保存后核对视频数量与位置。
- **只存草稿**：所有写入止于保存草稿，绝不点击发表、群发或通知关注者，也不擅自删除历史草稿。
- **8 项独立重开复验**：保存拿到 `appmsgid` 后，另开独立标签页物理重开同一草稿，逐项核对正文文字与图片顺序、零空行/无异常缩进、首位唯一 H1、文末原生名片、封面、作者、外部标题与正文图片集合；含视频的稿件追加视频保留检查。
- **单篇自动同步**：`公众号/单篇` 目录中的未导入稿件按目录时间顺序当轮自动导入并发布，不再逐篇等待人工确认（源镜像保持只读）。
- **隔离与待决清晰可查**：同论文改写稿触发身份判重暂扣；非普通长文/图片轮播与已定时草稿保留原 ID；反复无法打开的草稿（`320003`）进入隔离台账；失败明细写入 `last-verification-failure.json`。

---

## 把仓库链接交给 Agent：可直接复制的安装/启动提示词

将下面整段复制给你的 Agent，把 `<仓库 URL>` 换成实际仓库地址（如 `https://github.com/ruiduobao/wechat-mp-publisher-skill`）：

```text
请把 <仓库 URL> 克隆到本机固定目录（例如 ~/wechat-mp-publisher-skill），并把它安装为你的 Agent 技能（用户技能目录使用符号链接，不要复制代码副本）。
然后阅读仓库根目录的 SKILL.md、AGENTS.md 和 references/ 下的操作手册，严格按其中的统一启动器执行。

环境与配置：
1. 检查 Node.js ≥ 20、Bun ≥ 1.4、本机 Edge 或 Chrome。
2. 在仓库根目录运行 bun install --frozen-lockfile 安装依赖（非仓库目录先按上文克隆到固定目录）。
3. 从 .env.example 复制出 .env（如 cp .env.example .env），按配置说明填入我的源目录、私有状态目录、作者与名片账号；如使用私有 GitHub 推文仓库，再配置 GITHUB_SYNC_* 变量。任何 token、Cookie、私有正文和状态都不要写入仓库或提交到 Git。
4. 运行 node scripts/install-skill.mjs 做安装自检（先看 --help，可加 --dry-run 预演）：缺依赖时会自动执行 bun install --frozen-lockfile，然后同步主题、检查 .env 并运行 TypeScript 检查。若 Bun 不在 PATH，可用 WECHAT_BUN_PATH 或 BUN_PATH 指定 bun 可执行文件绝对路径；脚本也会自动探测 ~/.bun/bin/bun[.exe]（Windows 为 %USERPROFILE%\.bun\bin\bun.exe），配置路径无效时会报告问题并回退探测。缺少 .env、关键键或源目录不存在时自检会返回非 0 并列出待配置项，先完成第 3 步再重跑至显示“就绪”。
5. 运行 node bin/launch-publisher.mjs --help 核对可用参数。

硬性边界：
- 只保存微信公众号草稿（Drafts Only）。绝对不要发表、群发、通知关注者或删除历史草稿。
- 所有正式操作只走 node bin/launch-publisher.mjs，不要另写旁路脚本。
- 源目录只读；状态、缓存、封面、日志、截图只放私有目录。
- 正式写入前先完成核查（--check --verify），遇到 WARN/FAIL 逐篇官网核实；无法核实的稿件暂扣。
- 首次需要扫码时，只在我的专用浏览器 Profile 中由我人工扫码，不要截图或输出登录凭据。
- 保存后必须等待独立重开复验结果，未通过不得声称成功。

先运行只读预检，向我汇报当前状态与待办，再按我的指令同步。
```

**首次启动建议按顺序运行**（Agent 会代你执行）：

```bash
git clone https://github.com/ruiduobao/wechat-mp-publisher-skill.git && cd wechat-mp-publisher-skill  # 首次克隆；已克隆则跳过
bun install --frozen-lockfile                      # 安装依赖（postinstall 会同步主题）
cp .env.example .env                               # 复制配置模板（PowerShell 可用 Copy-Item .env.example .env）
# 编辑 .env：填入源目录、私有状态路径、作者与名片账号；私有推文源再填 GITHUB_SYNC_*
node scripts/install-skill.mjs --help              # 查看自检步骤与 Bun 查找顺序（--dry-run 只预演）
node scripts/install-skill.mjs                     # 安装自检：定位 Bun、缺依赖时安装、同步主题、检查 .env 与类型检查；显示“就绪”再继续
node scripts/sync-from-github.mjs                  # 如配置了私有源；拉取失败即停
node bin/launch-publisher.mjs --check --verify     # 只读预检 + 内容核查
node bin/launch-publisher.mjs --keepalive          # 需要写入时先确认登录态
node bin/launch-publisher.mjs --titles ./private-data/titles-override.json
```

若终端提示 `bun: command not found`，把 `~/.bun/bin`（Windows 为 `%USERPROFILE%\.bun\bin`）加入 PATH，或使用 `bun` 的绝对路径；`install-skill.mjs` 与统一启动器会自动探测该位置，也可用 `WECHAT_BUN_PATH`（安装自检同时兼容 `BUN_PATH`）显式指定。

自检退出状态：缺少 `.env`、`WECHAT_MUSE_ROOT` / `WECHAT_LOCAL_ROOT` / `WECHAT_HISTORY_FILE` 未显式配置、配置的源目录不存在、Bun 配置路径无效或依赖/主题/类型检查失败时返回 1，输出“未就绪”并列出需要处理的问题，不会显示“就绪”或下一步；全部通过返回 0。`--dry-run` 只展示计划（不执行命令、不写文件），同样报告待配置项：全部就绪返回 0，存在问题返回 1；缺少 `.env` 时会提示先 `cp .env.example .env` 配置后重跑。

首次真实写入会以独立脱管进程启动带调试端口的专用浏览器（隔离 Profile，不影响日常浏览器）。如探测到需要登录，请在专用窗口人工扫码后重跑；会话期限由微信平台控制。

---

## 常用一句话指令

把仓库链接按上面的提示词交给 Agent 后，日常只需要说：

| 你对 Agent 说 | 它会做什么 |
|---|---|
| “拉取最新推文，核查后把就绪的存到公众号草稿箱” | 增量拉取 → `--check --verify` → 探测登录态 → 保存草稿 → 独立重开复验 |
| “查一下本地有没有关于「关键词」的稿，最新一篇是什么状态” | `--check --search "关键词"` / `--check --latest`，只读定位 |
| “只检查一下公众号登录态” | `--keepalive`，返回 `healthy` / `needs-qr` / `unknown` |
| “这篇文章标题太长，给我起个 15 字内的短标题并更新草稿” | `bun run titles` 合并映射 → 单篇保存/更新 |
| “X 这篇更新没成功，看一下为什么” | 查 `--check --id`、重开复验与 `last-verification-failure.json`，按原因处理或暂扣 |
| “给这篇换个排版主题再存草稿” | `--theme <主题名>`（见下方 10 个主题），重建正文并复验 |
| “把这篇里的视频也插进草稿” | 识别 `[[VIDEO:相对路径 | 可选标题]]`，本地上传视频、插入并复验位置与数量 |
| “把旧草稿的作者/封面/名片修一下，不要新建” | `--repair --id <articleId>` 原地修补 |
| “用最新源文重建这篇原草稿的正文和图片” | `--refresh-content --id <articleId>`，保存回同一微信 ID |
| “写一篇/改一篇本地文章，检查后存草稿” | 先核查 `--check --verify`，再单篇 `--id` 保存并复验 |

更多参数以 `node bin/launch-publisher.mjs --help` 为准；`articleId` 形如 `muse:YYYYMMDD_HHMM:01`，`appmsgid` 为微信草稿数字 ID。

---

## 真实生产截图

以下图片由真实生产命令日志文字渲染（仅脱敏 ID、账号、token 与私有链接，未启动浏览器截图）：

### 1. 增量同步输出

![增量同步输出](docs/images/sync-output.png)

### 2. 推文/论文核查输出

![核查输出](docs/images/verify-output.png)

### 3. 独立重开复验 8 项

![独立重开复验 8 项](docs/images/reopen-8-checks.png)

---

## 排版主题（10 个内置）

除 `baoyu-md` 自带的主题外，仓库在 [`themes/`](themes/) 内置 10 个独立编写的微信排版主题（普通 CSS，由 `baoyu-md` 渲染时内联，不依赖 `<style>` 或外部资源）：

| 主题名 | 风格 | 主要特征 |
|---|---|---|
| `ocean` | 海蓝清爽 | 胶囊形 H1、蓝底左栏 H2、淡蓝细边框 |
| `vermilion` | 朱砂 editorial | 衬线正文、双线居中 H1、朱红实底 H2 |
| `jade` | 青玉轻量 | 青绿圆角标签、H3 胶囊标题、淡绿描边 |
| `amber` | 琥珀暖阳 | 暖黄胶囊 H1、琥珀左栏 H2、橙色表头 |
| `violet` | 紫罗兰柔光 | 居中胶囊 H2、双线 H3、大圆角引用 |
| `cyan` | 青蓝科技 | 左竖线 H1、上下细线 H2、虚线引用 |
| `olive` | 橄榄自然 | 衬线正文、双线居中 H1、右侧圆角 H2 |
| `ink` | 水墨报刊 | 黑白双线标题、墨色表头、方角图片 |
| `card` | 卡片现代 | 浅灰底卡片容器、靛蓝顶边 H2、柔和阴影 |
| `magazine` | 玫瑰杂志 | 衬线正文、居中玫瑰 H2、书版三线表 |

使用方式：

```bash
# 安装依赖时自动同步（postinstall），也可显式执行或校验
bun run themes:install
bun run themes:check

# 渲染或发布草稿时通过 --theme 指定主题
bun run scripts/md-to-wechat.ts article.md --theme ocean
node bin/launch-publisher.mjs --id <articleId> --theme ocean
node bin/launch-publisher.mjs --refresh-content --id <articleId> --theme ink
```

主题版式思路参考了开源项目 [doocs/md](https://github.com/doocs/md)（WTFPL License）；本仓库 10 个主题的配色与组合均为独立编写，未复制 GPL 或其他 copyleft 项目代码。

---

## 安全边界

- **只存草稿**：仅点击保存草稿；绝不发表、群发、通知关注者，也不擅自删除历史草稿。
- **会话与登录**：登录态和会话期限由微信平台控制；探测到登录页时只在专用浏览器 Profile 中由用户人工扫码，不输出 Cookie、token 或登录 URL。
- **数据隔离**：源目录对发布器只读；草稿历史、锁、缓存、封面、标题映射、日志与失败明细全部留在仓库外或已忽略的私有目录。私有正文、截图和凭据不进入公开仓库。
- **内容核查**：正式写入前默认执行论文/DOI/arXiv/链接/图片核查，`WARN` 与 `FAIL` 默认拦截；无法核实的稿件暂扣而非猜测放行。
- **视频资质**：视频上传依赖公众号平台素材权限；账号未实名等情况下平台拒绝上传时保留草稿并标记未验收，待资质可用后重跑补入。
- **特殊草稿不动**：非普通长文、图片轮播、已定时发表（`320005`）和反复无法打开的草稿（`320003`）保留原 ID 并进入待决/隔离记录，不另建替代稿。
- **专用浏览器**：只操作任务自有 Profile 和标签页，不关闭用户日常浏览器或其他标签页。

---

## 技术细节

基于 Node.js ≥ 20 + Bun ≥ 1.4 的 TypeScript 引擎，通过 Chrome/Edge DevTools Protocol 驱动隔离 Profile 的专用浏览器，使用原生复制粘贴、逐图直传、占位符原生替换、进程锁与 SHA-256 指纹状态机完成「核查 → 排版 → 保存草稿 → 独立重开复验」。

详细手册见：

- [日常操作手册](references/operations.md) · [配置说明](references/configuration.md) · [定时巡检提示词](references/cron-scheduling-prompt.md)
- [编辑器可靠性](references/editor-reliability.md) · [标题与间距规则](references/title-and-spacing-rules.md) · [架构说明](references/architecture.md)
- [独立测试与验收](references/testing.md) · [故障排查](references/troubleshooting.md) · [事故复盘](references/lessons-learned.md) · [交接说明](references/handoff-prompt.md)
- 技能定义：[SKILL.md](SKILL.md) · 仓库规范：[AGENTS.md](AGENTS.md) · 配置模板：[.env.example](.env.example)

## 开源许可与致谢

- 本项目采用 **[MIT License](LICENSE)** 开源，欢迎遵循 [CONTRIBUTING.md](CONTRIBUTING.md) 参与共建。
- CDP 通信与 Markdown 转换基础源自 [baoyu-skills](https://github.com/JimLiu/baoyu-skills)（Jim Liu，MIT License）与 [doocs/md](https://github.com/doocs/md)（Doocs，WTFPL License），详见 [NOTICE](NOTICE)。
