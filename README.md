# WeChat MP Publisher Skill

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="MIT License" /></a>
  <img src="https://img.shields.io/badge/Node-%3E%3D20-green.svg" alt="Node" />
  <img src="https://img.shields.io/badge/Bun-%3E%3D1.4-orange.svg" alt="Bun" />
  <img src="https://img.shields.io/badge/TypeScript-5.x-3178C6.svg" alt="TypeScript" />
  <img src="https://img.shields.io/badge/Protocol-Chrome%20CDP-red.svg" alt="Chrome CDP" />
  <a href="CONTRIBUTING.md"><img src="https://img.shields.io/badge/PRs-welcome-brightgreen.svg" alt="PRs Welcome" /></a>
</p>

一个面向 **个人自媒体创作者、科研团队及 AI Agent（ZCode / Claude Code / Codex）** 的开源微信公众号 Markdown 排版与草稿箱自动录入技能。

通过 **Chrome/Edge DevTools Protocol (CDP)** 原生驱动本地浏览器登录态：**无需企业认证、无需配置公众号 AppID/AppSecret、无需公网服务器 IP 白名单**，自动完成从本地 Markdown 到微信公众号草稿箱的全流程写入与保存后物理重开复验。

> **安全边界**：本工具**仅保存草稿（Drafts Only）**，绝不代替用户执行发表、群发或通知关注者。所有文章原文、草稿状态、Cookies 与测试截图均与源码物理隔离，不进入公开仓库。

---

## 核心特性

- **双层标题架构**：列表外显标题支持 ≤15 字语义短标题覆写（`--titles` / `bun run titles`），避免移动端被截断；正文首位始终保留完整学术/长文 `<h1>` 原标题，不截断、不重复。
- **原生 HTML 复制粘贴与选区防抖**：在任务自有临时标签准备排版 HTML 并原生触发复制粘贴，轮询等待新正文真正替换旧正文；逐张通过带选区抖动重试的 `Input.insertText` 替换占位符，严禁直接修改正文 DOM 假冒模型更新。
- **高清原图 CDP 直传与像素顺位校验**：自动转换大于 1MB 或非标准格式（如 WebP）图片，直接调用 `DOM.setFileInputFiles` 上传为微信官方 CDN 素材；保存重开后优先核对合法 qpic 域名 `/0`、`/640` 尺寸归一化，若微信去重或重签名改变 URL 路径，自动以 **32×32 RGBA 内存像素交叉 MAE** 检验内容与顺序无误。
- **封面与原生名片**。支持从正文选封面或使用独立封面，正文可以零图。启用名片时，插入并验证文末微信原生 `<mp-common-profile>`。
- **保存后独立重开复验**。保存取得 `appmsgid` 后先保全为 `saved-unverified`，再用独立新标签打开同一草稿。核对正文、布局、图片、首位唯一 H1、作者、外题、封面及启用的名片。完整写入通过复验后才推进已应用指纹。
- **正文写入前核查**。通过 `--check --verify` 预检候选，检查提取的 DOI、arXiv 编号、原文链接及本地结构和配图。正式正文写入默认暂扣 `WARN` 与 `FAIL`。官方来源二次核验及单篇在线例外见[操作手册](references/operations.md#核查与二次核验)。
- **高效本地批量同步**：正文粘贴与多图压缩预处理**并行重叠**执行，已知图片轮播草稿（`unsupported-message-type`）自动持久化记忆跳过，避免每次全量同步反复超时；配合 `--search`、`--latest` 与 `bun run titles` 一键完成日常同步。

---

## 新用户 5 分钟快速上手

本轮完整现场实测环境为 **Windows + Edge + Node.js ≥ 20 + Bun ≥ 1.4**（macOS/Linux 需保证已安装 Chrome/Edge 并自行适配测试）。

### 第 1 步：准备运行环境

1. 安装 [Node.js](https://nodejs.org/)（≥ 20）
2. 安装 [Bun](https://bun.sh/)（≥ 1.4）：
   - Windows PowerShell：`powershell -c "irm bun.sh/install.ps1 | iex"`
   - macOS / Linux：`curl -fsSL https://bun.sh/install | bash`
3. 确保本机已安装 **Microsoft Edge** 或 **Google Chrome**。

### 第 2 步：克隆仓库与安装依赖

```bash
git clone https://github.com/ruiduobao/wechat-mp-publisher-skill.git
cd wechat-mp-publisher-skill
bun install
```

验证离线环境（类型检查 + 单元测试）：

```bash
bun run typecheck
bun run test
```

### 第 3 步：创建个人 `.env` 配置（无需改动源码）

复制仓库根目录的配置模板 [`.env.example`](.env.example) 为 `.env`：

```bash
cp .env.example .env
```

打开 `.env`，按你的实际需求修改这几项即可：

```dotenv
# 1. 你的 Markdown 推文存放目录（目录内按 YYYYMMDD_HHMM 批次子文件夹存放 01_xxx.md）
WECHAT_LOCAL_ROOT=./my-articles
WECHAT_MUSE_ROOT=./my-external-articles

# 2. 状态库、锁、缓存与短标题映射保存位置（放在源码仓库外的私有目录或被 gitignore 的目录）
WECHAT_HISTORY_FILE=./private-data/wechat-draft-history.json
WECHAT_BASELINE_FILE=./private-data/wechat-legacy-baseline.json
WECHAT_LOCK_FILE=./private-data/wechat-publisher.lock
WECHAT_STATE_CACHE_DIR=./private-data/cache
WECHAT_TITLES_FILE=./private-data/titles-override.json
WECHAT_COVER_OVERRIDES_FILE=./private-data/cover-overrides.json

# 3. 配置作者和原生名片账号
WECHAT_AUTHOR=你的作者名
WECHAT_SKIP_PROFILE_CARD=0
WECHAT_PROFILE_NAME=你的公众号名称
WECHAT_PROFILE_DATA_ID=你的公众号名片data-id
```

> 准备一篇测试文章：在 `./my-articles/20261113_1200/` 下放一个 `01_测试文章.md`（开头写 `# 完整原标题`，正文带 1 张本地图片 `./fig1.png` 以便自动选作封面）。
> 仅在全新账号与隔离测试路径已确认时，可把 `WECHAT_BASELINE_FILE` 配置的文件初始化为 `[]`，以便把测试文章作为新稿处理。基线缺失时，首次扫描会把现有文章列为待核对。已有账号须保留既有基线和映射。

### 第 4 步：只读预检与设置短标题

```bash
# 1. 预检并核查候选（不写草稿状态、不启浏览器）
node bin/launch-publisher.mjs --check --verify

# 2. 按关键词检索或查看最新一篇
node bin/launch-publisher.mjs --check --latest

# 3. 为长标题文章设置 ≤15 字的列表短标题（自动检查字数并安全合并到 titles-override.json）
bun run titles "local:20261113_1200:01=我的测试短标题"
```

### 第 5 步：首次扫码登录并推送到草稿箱

```bash
# 运行单篇发布或批量同步（正式写入前自动执行 tsc --noEmit）
node bin/launch-publisher.mjs --latest 1 --titles ./private-data/titles-override.json
```

- 引擎会自动以独立脱管进程启动带调试端口的专用浏览器（使用隔离的 Profile，**不会关闭或影响你的日常浏览器**）。
- 若真实导航确认需要登录，请在专用浏览器中用微信人工扫码，随后重新运行。会话有效期由平台控制。
- 查看逐篇保存与独立重开结果，确认草稿 ID 和验收是否通过。

---

## 常用命令行速查

所有正式入口统一通过 `bin/launch-publisher.mjs`（正式写入前自动运行 TypeScript 检查）：

```bash
# 拉取后核查发布候选，使用修正映射
node bin/launch-publisher.mjs --check --verify

# 单独核查原始源文
bun run verify --latest 3

# 只读演练与定位
node bin/launch-publisher.mjs --check --search "关键词"       # 按 ID/文件名/标题/正文搜索（含已跳过项）
node bin/launch-publisher.mjs --check --latest 3              # 查看最新 3 篇状态

# 短标题管理（<= 15 Unicode 字符，自动合并写盘）
bun run titles "<articleId>=<≤15字短标题>"
bun run titles --list

# 正式写入草稿箱（仅保存草稿）
node bin/launch-publisher.mjs --id <articleId> --title-override "短标题"   # 单篇智能处理（新建/更新/跳过）
node bin/launch-publisher.mjs --repair --id <articleId>                    # 仅原地修补 H1/作者/封面/名片
node bin/launch-publisher.mjs --refresh-content --id <articleId>           # 在原草稿上按源文重建完整正文与图片
node bin/launch-publisher.mjs --titles "<path/to/titles-override.json>"    # 批量同步就绪文章

# 专用 Profile 的官方后台首页探测，结论仅覆盖首页路径
# 输出 keepalive-status=healthy|needs-qr|unknown，对应退出码 0/3/4
node bin/launch-publisher.mjs --keepalive

# 查看完整 CLI 参数
node bin/launch-publisher.mjs --help
```

---

## 排版主题

除 `baoyu-md` 自带的 `default`、`grace`、`simple`、`modern` 外，本仓库在 [`themes/`](themes/) 内置 10 个独立编写的微信排版主题（所有样式均为普通 CSS，由 `baoyu-md` 在渲染时内联到元素，不依赖 `<style>` 标签或外部资源）：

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

# 渲染时通过 --theme 指定任意新主题
bun run scripts/md-to-wechat.ts article.md --theme ocean

# 发布草稿时同样可指定主题（透传到正文渲染）
node bin/launch-publisher.mjs --id <articleId> --theme ocean
node bin/launch-publisher.mjs --refresh-content --id <articleId> --theme ink
```

`scripts/install-themes.mjs` 只把 `themes/*.css` 复制到 `node_modules/baoyu-md/dist/themes/`（`baoyu-md` 运行时实际加载目录，不写其 `src/themes`），并校验 10 个主题齐全、无 `@import`/`url(...)` 外部资源且目标文件与源文件一致。离线测试：

```bash
bun test scripts/md-to-wechat-themes.test.ts
```

主题版式思路参考了开源项目 [doocs/md](https://github.com/doocs/md)（WTFPL License）的公开内置主题；本仓库 10 个主题的配色与组合均为独立编写，未复制 GPL 或其他 copyleft 项目代码。

---

## 作为 AI Agent Skill 安装（ZCode / Claude Code）

本仓库根目录自带完整规范的 [`SKILL.md`](SKILL.md) 与 `references/` 手册，可直接安装为通用 Agent 技能：

1. 将仓库克隆到本机固定目录（例如 `~/wechat-mp-publisher-skill`）；
2. 在你的用户技能目录建立符号链接到该仓库（不要复制代码副本，确保后续 `git pull` 即刻生效）：
   - **Windows (PowerShell / CMD 管理员或开发者模式)**：
     `New-Item -ItemType SymbolicLink -Path "$env:USERPROFILE\.agents\skills\wechat-mp-publisher" -Target "<仓库绝对路径>"`
   - **macOS / Linux**：
     `ln -s /path/to/wechat-mp-publisher-skill ~/.agents/skills/wechat-mp-publisher`
3. 之后只需对 Agent 说：“更新公众号草稿”、“把某某文章更新到公众号”或“拉取最新推文存草稿”，Agent 即可按照 `SKILL.md` 规范自动完成检索、提炼短标题、推送与重开复验。

---

## 项目目录架构

| 文件 / 目录 | 说明 |
|---|---|
| [`SKILL.md`](SKILL.md) / [`AGENTS.md`](AGENTS.md) | AI Agent 技能定义、执行规范与验收标准 |
| [`bin/launch-publisher.mjs`](bin/launch-publisher.mjs) | 统一启动器（自动加载 `.env`、`--check` 映射、正式写入前执行 TypeScript 检查） |
| [`scripts/batch-fast-wechat.ts`](scripts/batch-fast-wechat.ts) | 单窗口多标签批处理引擎、原生复制粘贴调度、保存与独立重开复验 |
| [`scripts/draft-state.ts`](scripts/draft-state.ts) | 双源扫描、SHA-256 指纹、原子状态合并、进程互斥锁与候选 ID 防重 |
| [`scripts/article-content.ts`](scripts/article-content.ts) | Markdown 渲染、原生选区重试、逐图直传与 32×32 像素顺位校验 |
| [`scripts/md-to-wechat.ts`](scripts/md-to-wechat.ts) | Markdown 转微信 HTML 入口，`--theme` 支持内置与 10 个本地主题 |
| [`scripts/install-themes.mjs`](scripts/install-themes.mjs) | 将 `themes/*.css` 安装到 `baoyu-md/dist/themes` 并做完整性/离线校验 |
| [`themes/`](themes/) | 10 个本地微信排版主题 CSS（独立编写，版式思路参考 doocs/md WTFPL） |
| [`scripts/editor-input.ts`](scripts/editor-input.ts) | 任务自有空白标签原生 HTML 复制粘贴与新正文替代轮询 |
| [`scripts/editor-mode.ts`](scripts/editor-mode.ts) | 普通长文可见性/可编辑性守卫，拦截图片轮播消息隐藏镜像 |
| [`scripts/editor-features.ts`](scripts/editor-features.ts) | 完整原题 H1、2.35:1 封面裁剪选择、原生 `mp-common-profile` 名片与巡检 |
| [`scripts/verify-article.ts`](scripts/verify-article.ts) | 推文真实性、论文标题、DOI/arXiv/原文链接与图片核查（`bun run verify`） |
| [`scripts/set-titles.ts`](scripts/set-titles.ts) | 15 字短标题校验与安全合并工具（`bun run titles`） |
| [`scripts/sync-from-github.mjs`](scripts/sync-from-github.mjs) | GitHub 私有推文仓库的增量镜像。本机路径见[配置](references/configuration.md) |
| [`scripts/private-json.mjs`](scripts/private-json.mjs) | 校验并原子保存私有内容修正 |
| [`scripts/verify-doi-official.mjs`](scripts/verify-doi-official.mjs) | 检查 Crossref 元数据、doi.org 响应及标题相似度 |
| [`scripts/keepalive-report.mjs`](scripts/keepalive-report.mjs) | 读取私有首页探测时间线 |
| [`scripts/session-expiry.mjs`](scripts/session-expiry.mjs) | 只读诊断本地 Cookie 到期时间，不输出 Cookie 值 |
| [`.env.example`](.env.example) | 环境变量配置模板（复制为 `.env` 即可快速定制你的账号与目录） |
| [`references/`](references/operations.md) | 详细操作手册、故障排查、配置说明、独立测试矩阵与验证记录；事故根因见 [`lessons-learned.md`](references/lessons-learned.md) |
| [`NOTICE`](NOTICE) / [`LICENSE`](LICENSE) | MIT 开源协议及上游归属声明 |

---

## 安全边界与注意事项

- 会话期限由平台控制。报告 Cookie 到期时间时记录观测时点；需要扫码时仅在专用 Profile 人工完成。
- 草稿箱操作止于保存，禁止发表、群发或通知关注者。
- 私有资料放在仓库外或已确认被忽略的目录。提交前检查暂存区，避免包含私有正文、状态、截图或凭据。

---

## 开源许可与致谢

- 本项目采用 **[MIT License](LICENSE)** 开源，欢迎遵循 [CONTRIBUTING.md](CONTRIBUTING.md) 参与共建。
- CDP 通信与 Markdown 转换基础源自 [baoyu-skills](https://github.com/JimLiu/baoyu-skills)（Jim Liu，MIT License）与 [doocs/md](https://github.com/doocs/md)（Doocs，WTFPL License），详见 [NOTICE](NOTICE)。
