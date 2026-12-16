# AGENTS.md

本仓库为微信公众号（草稿箱）Markdown 排版与同步的权威代码库（`wechat-mp-publisher-skill`）。任何 AI Agent 在本仓库开发、测试或执行草稿同步时，必须遵循以下规范。

## 1. 唯一执行入口

始终通过统一启动器执行（正式写入前自动运行 `tsc --noEmit`；支持根目录 `.env` 自动加载）：

```bash
# 第一件事：先核对推文真实性（论文标题、Crossref/doi.org DOI、arXiv、原文链接与本地图片）
bun run verify
node bin/launch-publisher.mjs --check --verify

# 只读预检、关键词搜索与最新定位（不写状态、不触碰浏览器）
node bin/launch-publisher.mjs --check
node bin/launch-publisher.mjs --check --verify --strict-verify   # 只读预检也把核查 WARN 判为失败
node bin/launch-publisher.mjs --check --search "关键词"
node bin/launch-publisher.mjs --check --latest

# 安全合并 ≤15 Unicode 字符语义外题（不覆盖既有映射、坏 JSON 拒写）
bun run titles "<articleId>=<≤15字短标题>"

# 正式保存至草稿箱（仅保存草稿，绝不发表/群发）
node bin/launch-publisher.mjs --id <articleId> --title-override "<≤15字短标题>"
node bin/launch-publisher.mjs --refresh-content --id <articleId>
node bin/launch-publisher.mjs --repair --id <articleId>
node bin/launch-publisher.mjs --id <articleId> --skip-verify   # 仅官网核实后的单篇正文例外
node bin/launch-publisher.mjs --titles "<path/to/titles-override.json>"
```

- 禁止复制或另写旁路发布脚本；`scripts/sync-wechat-drafts.ts` 与 `package.json` 的 `start`/`batch` 仅转发到 `bin/launch-publisher.mjs`。
- 只使用 `node bin/launch-publisher.mjs --help` 实际提供的参数。

## 2. 核心规则与不可逾越的红线

1. **草稿箱边界**：仅点击 `#js_submit` 保存草稿，绝不触发发表、群发或通知关注者，绝不擅自删除历史草稿。
2. **第一件事核查推文真伪**：正式 `CREATE`/`CONTENT-UPDATE` 前默认执行 `verifyArticleTruth`；遇 404 假 DOI、DOI/arXiv 标题张冠李戴、死链、0 字节图或占位符残留直接拦截阻断；正式正文写入默认拦截自动核查的 `WARN` 与 `FAIL`。遇 403/无链接警告须联网核实真伪；只有官方证据确认且仅属在线核查局限时，才对单个明确 `--id <articleId>` 使用 `--skip-verify`（不得与 `--strict-verify` 混用）。`--check --verify` 默认对 `WARN` 返回 0，`--check --verify --strict-verify` 才返回 1。
3. **双源隔离与只读保护**：外部同步源（`WECHAT_MUSE_ROOT`）与本地独立源（`WECHAT_LOCAL_ROOT`）保持独立且发布严格只读；状态、缓存、封面、原生名片模板、截图与报告留在私有目录，**绝不写入源目录或提交公开仓库**。GitHub 同步会镜像受管目录内的 Markdown、`images/` 资源及 `*.mp4`/`*.mov`/`*.m4v`（单个 ≤200MB，超限跳过并告警）。
4. **双层标题**：列表外题新文严格 ≤ 15 字符且按语义提炼；正文首元素保留唯一、完整、未截断的一级标题 `<h1>`。
5. **零缩进与零空行**：
   - `prepareMarkdownWithAbsoluteImages` 剥离非代码块正文段落与列表行首多余缩进（空格/Tab/`\u3000`/`\u00A0`），保留代码块缩进与合法行尾两空格硬换行；
   - `sanitizeWechatHtml` 归零 `<p>`、`<ul>`、`<li>` 水平边距与 `text-indent`，去除 `&nbsp;` 前导空格与空容器；
   - `injectHtmlIntoProseMirror` 展开外层 `section.container` 避免 `<h1>` 后产生隔离空段；
   - 上传图片后如锚点段落变空立即原生折叠，保存前调用 `cleanupEmptyParagraphsNatively` 通过原生 `Backspace`/`Delete` 清除 H1 后、图片前后、正文内与名片前多余空段；禁止直接调用 `el.remove()` 伪造清理。
   - 本地视频使用独立成行 `[[VIDEO: <相对路径> | <可选标题>]]`（仅 mp4/mov/m4v，文件须存在且非空，代码块示例不提取），完整正文写入在图片后按真实多标签流程插入：编辑器点 `#js_editor_insertvideo` →「选择视频」→「本地上传」打开 `videomsg_edit` 新标签页 → 上传、选推荐封面并关编辑弹窗、填标题、勾协议、点「保存」（绝不点「保存并发表」）→「继续提交」（或直接跳素材列表）→ 等素材列表「已通过」→ 关闭本次 popup → 重开编辑器对话框按标题选中素材并「确定」→ 删除锚点。`--repair` 不改正文、不插入视频。重开复验核对视频节点数量不少于期望值，且禁止残留 `WECHATVIDPH_n`/定位锚点。
   - 视频状态判断必须遵循 P36/P37：不得把「视频上传完成后可设置封面图」等占位说明误判为成功；上传成功后「保存」按钮可能因标题/封面/协议未填为 disabled，不能等它可用才开始填写；推荐封面需等真实缩略图渲染；素材列表标题需归一化 NBSP 且优先取 `.more-video__item-title span`（隐藏空 `key-tag` 不能当标题）。
6. **消息类型与已定时草稿守卫**：编辑前调用 `assertArticleEditor`；遇图片轮播（`item_show_type=8`）、隐藏长文镜像或已设置定时发表（`ret=320005`）的草稿，调用 `recordUnsupportedDraft` 保留原 ID 并记忆跳过（显式 `--id` 仍可单篇检查），绝不强行改 CSS、隐藏 type 或另建副本。
7. **原生事务与独立重开复验**：
   - 正文通过任务自有空白标签原生复制 HTML + 粘贴（轮询等待规范化新正文真正替换旧正文）；
   - 图片占位符通过原生选区重试 + `Input.insertText` 替换并校验全篇文本精确差值；
   - 保存取得 `appmsgid` 后先持久化 `saved-unverified`，再新建独立任务标签物理重开同一 ID，校验文本、图片数量/加载/URL或 32×32 RGBA 像素交叉 MAE、视频节点数量、零空行、零异常缩进、唯一首位 H1、作者、外题、封面及文末真 `<mp-common-profile>` 名片全部通过后，才可推进 `appliedFingerprint`。
8. **专用浏览器复用**：按专用 Profile 查找端口并用真实 `/json/version` WebSocket；未运行时以独立脱管进程安全拉起，绝不杀其它 Edge、不关用户标签、不自动弹二维码图片。

## 3. 修改代码后的必检命令

```bash
node scripts/install-skill.mjs --dry-run   # 安装自检预演（--help 查看说明；缺 .env/关键键/源目录等会报待配置并返回 1；Bun 不在 PATH 时自动探测 ~/.bun/bin 或设 WECHAT_BUN_PATH/BUN_PATH）
bun run typecheck
bun run test   # 离线回归（含 GitHub 推送回退 node:test；可用 bun run test:push 单独运行）
```

修改编辑或状态逻辑后须通过全部类型检查与离线回归测试，并在真实已授权草稿上完成保存与独立重开复验，确认无新增私有文件或凭据进入 Git 暂存区后再提交推送。详情见 [SKILL.md](SKILL.md) 与 `references/` 下对应手册。

## 4. 防复发开发纪律（2026-12-16 复盘）

完整事件与 R17–R24 / P35–P45 见 [references/lessons-learned.md](references/lessons-learned.md)。以下为开发与交付时的强制检查：

1. **证据分层**：mock/离线测试只能证明已知分支；第三方 UI、微信平台、GitHub 同步、代理与环境能力必须以真实路径证据验收（真实 DOM 交互记录、独立重开复验、CDP 应答、真实接口返回、远端 tree）。禁止拿通用弹窗文案/进程列表/mock 绿灯/子 agent 报告直接下结论。
2. **先录真实契约再改代码**：修改编辑器/平台交互前先记录目标页面可见 DOM、父子层级、target 切换与状态迁移；状态机每阶段验证前置/后置条件并输出阶段名与失败现场；只读作用域内可见节点，归一化 NBSP，排除隐藏模板和占位说明。
3. **破坏性操作**：删除素材/覆盖草稿/清理文件前先列引用与回滚；被草稿引用的视频素材不得删除；清理后重开受影响草稿复验。共享 Profile 中重复测试用唯一名称、只清理本次创建物。
4. **幂等与环境契约**：重试前先确认上次是否生效；上传复用已通过的合规资源；大文件下载按大小/实测吞吐设置超时并用分片+size/SHA 校验，临时 token 刷新且异常脱敏；同步锁/临时目录仅回收确认失效的 PID/TTL 项；外部能力探测失败不得做破坏性清理。
5. **并行合并与推送收口**：并行分支按文件所有权拆分；合并后主线运行 `bun run typecheck`、`bun run test`、安装自检/文档命令与截图一致性、`package.json` 重复键检查、tree 一致性检查；推送后核对远端两分支 SHA 与 tree，REST 回退产生的不同 SHA 需对齐。
6. **返工与自动化**：子 agent/自动化交付必须带源码 SHA、命令、退出码、逐项证据、真机/离线边界与未决项；空报告/无证据/乱码直接退回。每个真机 bug 修复至少留一条回归测试、离线检查或诊断命令；同类问题第二次出现必须升级为自动规则或门禁。
