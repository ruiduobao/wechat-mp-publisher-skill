# 运行环境与配置

统一入口需要 Node.js（包声明 ≥ 20）、Bun 和 Edge 或 Chrome。本机技能目录链接到同一代码库。启动器先采用调用进程已有的变量，再用仓库根目录 `.env` 补缺。Bun 查找顺序：安装自检按 `WECHAT_BUN_PATH`/`BUN_PATH`、PATH、`~/.bun/bin/bun[.exe]` 与常见 Unix 路径依次探测；启动器优先 `WECHAT_BUN_PATH`，其次 `~/.bun/bin/bun[.exe]`，再回退 PATH。相对路径建议在仓库根目录使用，分开保存来源与私有状态。新设备从 [`.env.example`](../.env.example) 复制配置并替换示例路径。

## 镜像与本地来源

| 用途 | 本机有效配置 |
|---|---|
| 远端外部源 | `ruiduobao/zimeiti-sync`，默认分支 `main` |
| `GITHUB_SYNC_DEST` | `C:\Users\Administrator\zimeiti-sync`，拉取脚本维护该镜像中的受管文件及清单 |
| `WECHAT_MUSE_ROOT` | `C:\Users\Administrator\zimeiti-sync\公众号\每日推文`，发布器只读，生成 `muse:*` ID |
| `WECHAT_LOCAL_ROOT` | `Z:\自媒体\公众号\每日推文`，独立来源，发布器只读，生成 `local:*` ID |
| F 盘历史归档 | `F:\同步文件夹\公众号\每日推文`，严格只读，也是代码未设置 `WECHAT_MUSE_ROOT` 时的回退路径 |

本机以 `WECHAT_FP_PATH_FROM=C:\Users\Administrator\zimeiti-sync`、`WECHAT_FP_PATH_TO=F:\同步文件夹` 兼容历史图片指纹。它们只归一化指纹中的路径。实际读取由 `WECHAT_MUSE_ROOT`、`WECHAT_LOCAL_ROOT` 或记录中的历史源路径决定。迁移时保留 `source:batch:prefix` 和私有映射。

拉取脚本使用仓库根私有 `.env` 或现有环境中的 `GITHUB_SYNC_TOKEN`，可通过 `GITHUB_SYNC_REPO`、`GITHUB_SYNC_REF`、`GITHUB_SYNC_DEST`、`GITHUB_SYNC_SUBDIR` 和 `GITHUB_SYNC_PROXY` 配置。主目录默认是 `公众号/每日推文`，同步 `*_本地版.md`、`*_本地版.markdown`、图片目录以及受管目录内的 `*.mp4`/`*.mov`/`*.m4v`（单个视频 ≤200MB，超限跳过并告警）。`GITHUB_SYNC_EXTRA_SUBDIRS` 默认含 `公众号/单篇`，同步额外目录的 Markdown 和图片供巡检按约定导入本地源批次（发布器不直接扫描额外目录）；`GITHUB_SYNC_KNOWN_ISSUES` 可用逗号分隔的子串折叠已知命名审计例外。发布器仅扫描配置的两个根目录下的 `YYYYMMDD_HHMM` 批次，对文件要求 `NN_` 前缀、`.md` 后缀并排除 `00_`。Muse 来源还排除名称含 `纯文本` 的文件，同一前缀优先选名称含 `本地版` 的文件。公开日志只需汇总命名问题，源文件交由生产或独立导入流程处理。

## 私有路径

默认私有 data 目录为 `C:\Users\Administrator\.agents\skills\wechat-md-pipeline\data`。迁移时保留现有映射和基线，来源目录内不放状态、缓存、封面或报告。

| 变量 | 用途和默认文件 |
|---|---|
| `WECHAT_HISTORY_FILE`、`WECHAT_BASELINE_FILE`、`WECHAT_LOCK_FILE` | data 下的 `wechat-draft-history.json`、`wechat-legacy-baseline.json`、`wechat-publisher.lock`。`draft-quarantine.json` 与历史库同目录 |
| `WECHAT_STATE_CACHE_DIR` | 默认同级的 `cache` 目录 |
| `WECHAT_TITLES_FILE` | `bun run titles` 默认读取和写入 `titles-override.json`。发布器用 `--titles <文件>` 载入 |
| `WECHAT_COVER_OVERRIDES_FILE` | 默认 `cover-overrides.json`，以 `articleId` 映射独立封面的绝对路径 |
| `WECHAT_CONTENT_CORRECTIONS_FILE` | 发布器读取的修正映射，默认 `content-corrections.json`。`private-json.mjs` 用 `WECHAT_CONTENT_CORRECTIONS` 指定自定义目标，两个路径应指向同一文件 |
| `WECHAT_TOOLBOX_FOOTER_IMAGE` | 满足页脚触发条件时使用的私有图，默认 `toolbox-footer.png` |
| `WECHAT_KEEPALIVE_LOG` | 首页探针的日志路径，默认 `keepalive-history.jsonl` |
| `WECHAT_AUTHOR`、`WECHAT_PROFILE_NAME`、`WECHAT_PROFILE_DATA_ID`、`WECHAT_PROFILE_DESC_KEYWORD`、`WECHAT_PROFILE_EXCLUDED` | 作者与原生名片身份，用账号自己的值 |
| `WECHAT_PROFILE_TEMPLATE_FILE`、`WECHAT_SKIP_PROFILE_CARD` | 默认模板 `native-card-template.html`。设 `1` 或 `true` 可跳过名片插入及核验，新账号须据此标明验收覆盖；锐多宝巡检要求验证真实名片 |
| `WECHAT_VIDEO_UPLOAD_TIMEOUT_MS`、`WECHAT_DEBUG_VIDEO`、`WECHAT_VIDEO_SCREENSHOT` | 本地视频上传/转码单次等待上限（默认 600000 毫秒）及诊断输出/私有截图路径 |
| `WECHAT_CITE_STATUS` | 设为 `1` 启用文末引用脚注（默认关闭） |

仅在确认全新账号、独立测试路径且无既有映射时，才可初始化配置中 `WECHAT_BASELINE_FILE` 为 `[]`。否则保留原基线。基线缺失时预检会把本次发现的文章视作旧基线候选，正式运行才持久化基线。

## 浏览器、磁盘与诊断

- 专用 Profile 由 `BAOYU_CHROME_PROFILE_DIR` 或 `WECHAT_BROWSER_PROFILE_DIR` 指定，默认 `%APPDATA%\baoyu-skills\chrome-profile`。可用 `WECHAT_BROWSER_CHROME_PATH` 指定浏览器。运行时通过 `/json/version` 获取实际 WebSocket，启动器将本地回环加入 `NO_PROXY`。Windows 自动重启只处理 `user-data-dir` 精确匹配且已复核的专用进程，设 `WECHAT_NO_BROWSER_AUTORESTART=1` 可禁用。
- `session-expiry.mjs` 单独运行，只在 Windows 查找 `msedge.exe`，使用调用环境里的 `WECHAT_BROWSER_PROFILE_DIR` 或脚本默认路径。它不会自动载入发布器 `.env`。使用不同 Profile 时显式传入同一路径。Node 运行时需提供全局 `WebSocket`，例如 Node 22 或更新版本。
- `WECHAT_BROWSER_CACHE_DIR` 可在新启动浏览器时外置磁盘缓存。设置 `TEMP` 或 `TMP` 指向有空间的目录。`WECHAT_MIN_FREE_MB` 默认 300，非帮助、非独立保活的启动器命令在成功测得仓库盘或临时盘低于阈值时退出。启动器可能追加私有磁盘遥测，[退出码与探测范围](operations.md) 见操作手册。
- 正文的原生 HTML 复制会覆盖系统剪贴板。临时复制页只放本次文章，复制后关闭。
