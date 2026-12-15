---
name: wechat-mp-publisher
description: 从私有 GitHub 同步 Muse 推文，核查来源、论文和图片，使用专用 Edge 保存、更新或复验锐多宝微信公众号普通长文草稿。适用于拉取最新推文、检查漏稿、修复已有草稿和维护草稿同步管线。
---

# 锐多宝微信公众号草稿

本机在 `C:/Users/Administrator/wechat-mp-publisher-skill` 运行下列命令。微信操作统一经过 `bin/launch-publisher.mjs`，交付止于草稿箱。GitHub 镜像和 Z 盘独立稿源对发布器只读，F 盘是只读归档。状态、封面、模板、修正、日志和截图都留在私有目录。首次部署见[配置说明](references/configuration.md)。

## 按请求选择入口

| 用户要做什么 | 执行方式 |
|---|---|
| 拉取最新推文、更新公众号、定时巡检 | 从下节第一步开始。每小时任务及报告格式见[定时巡检](references/cron-scheduling-prompt.md)。 |
| 查本地有没有某篇、看最新候选 | `node bin/launch-publisher.mjs --check --search "关键词"` 或 `--check --latest`。如果问的是 Muse 刚推的稿，先拉取。 |
| 只查登录 | 单独运行 `node bin/launch-publisher.mjs --keepalive`。记录程序退出码与首页状态。 |
| 原草稿换图或更新正文 | 用 `--check --id <articleId>` 定位，按正文和图片指纹处理；显式重建用 `--refresh-content --id <articleId>`，读取该 ID 自己的源稿。 |
| 只修作者、外题、封面、名片等 | `--repair --id <articleId>`。多 H1、首标题混入正文或尚有正文待验收时，走完整重建。 |
| 指定排版主题 | 在发布/重建命令追加 `--theme <名称>`（默认 `grace`；可选 `default`、`grace`、`simple`、`modern` 及本地 `ocean`、`vermilion`、`jade`、`amber`、`violet`、`cyan`、`olive`、`ink`、`card`、`magazine`，本地主题需已执行 `bun run themes:install`）。 |

`articleId` 形如 `muse:YYYYMMDD_HHMM:01`，`appmsgid` 是微信返回的数字草稿 ID。命令参数传前者，保存后用后者独立重开。同源同批次同序号会共用 `articleId`。将只读定位改为显式单篇写入前，先对上源文件、主论文和原草稿，否则暂扣。其余参数以 `node bin/launch-publisher.mjs --help` 为准。

## 拉取、核查与保存

1. **拉取**。运行 `node scripts/sync-from-github.mjs`，记录拉取时刻、远端提交与提交时间、下载/移除数和过滤告警。拉取失败即停。遇到漏稿，沿“提交中的路径 → 本地镜像 → 可扫描的批次和序号 → 草稿映射”逐段定位。`公众号/单篇` 自 2026-12-09 起与每日批次同等对待：拉取后比对单篇子目录与本机已导入批次，未导入的稿件按目录时间先后当轮导入发布，不再逐篇等确认（导入到 Z 盘批次并复制整套 images，源镜像只读）。
2. **探测会话**。单独运行 `--keepalive`。`healthy/0` 表示此刻专用 Profile 能打开已认证首页；`needs-qr/3` 提示在专用窗口扫码；`unknown/4` 可重试，仍无法确认就停在写入前。巡检另跑 `node scripts/session-expiry.mjs`，按本次测量报告剩余时间，不足 24 小时提醒。专用浏览器按 Profile 和实际 WebSocket 定位，只关闭任务标签。不要将登录地址、Cookie、会话参数或私有正文写入报告。
3. **核查内容**。运行 `node bin/launch-publisher.mjs --check --verify`，确认报告中确有目标篇及待核的链接。被隔离、缺图或已跳过的稿件可能没有在线核查结果。逐篇核对主论文题名、DOI/arXiv、关键事实、原始链接、本地图和内部留底标记。每个 WARN/FAIL 都要到期刊、出版社、arXiv、数据机构或发布方官网核对**触发告警的具体主张**。论文页可证实题名和 DOI，数据链接还需对应资源记录。可据实改正时用 `node scripts/private-json.mjs corrections add <spec.json>` 登记私有逐字替换，再复验。仍无法核实就暂扣。官网已确认、机器核查仍受阻时，可对该 `articleId` 单独使用 `--id <articleId> --skip-verify`，记录依据。
4. **准备写入**。为新文提炼 ≤15 个 Unicode 字符的外题，运行 `bun run titles "<articleId>=<短标题>"` 合并映射。保留完整原题作首个 H1。无正文图可用独立封面；缺图或映射损坏时保留 ID 和历史。遇同一论文改写稿，核对新旧源和草稿映射，默认暂扣；只有用户指定另建时才显式放行。切勿把旧 ID 的重建命令当成跨稿替换。
5. **保存**。用 `node bin/launch-publisher.mjs --titles "<私有 titles-override.json 路径>"` 或明确的单篇命令，仅保存已核实的普通长文。需要换排版时追加 `--theme <名称>`（默认 `grace`）；启动器先做类型检查。保留锁、基线、候选 ID、图片轮播和已定时稿；`320005` 保留定时安排，反复 `320003` 按隔离记录处理。失败恢复见[操作手册](references/operations.md)与[故障排查](references/troubleshooting.md)。

## 验收和报告

保存先保全 `saved-unverified` 与 `appmsgid`。自动保存的候选 ID 先核对身份，避免重复建稿。另开任务标签重开同一草稿，确认正文完整、图片数量和顺序正确且加载完成、零空行、零异常缩进、首位唯一完整 H1、作者为锐多宝、外题和封面正确、末尾为原生公众号名片。图片 URL 重签时按 32×32 RGBA 像素交叉比对。完整写入且重开通过后才推进 `appliedFingerprint`；元数据修补仅记录对应修复。

再运行 `--check`，逐篇报告已验证新增、原 ID 更新、待核对、缺图、隔离或未复验，并给出剩余候选及原因。取启动器自身的退出码，保留每篇重开结果。核查真实性与草稿保存各自记录证据。

三条长期规则：
- **自动修复优先**：页脚同行、裸 URL 等历史写法由引擎在内存自动规范化，再审计仍修不了的；同类问题第 2 次出现必须升级为自动规则或显式例外清单。
- **待决闭环**：同论文暂扣、320003 隔离每轮报告列数量与最久天数，超过 3 天升级提醒。
- **失败证据落盘**：复验未达标先读私有 `last-verification-failure.json` 的 8 项明细，不以终端过滤输出为准。

## 维护和交接

- 调整编辑器行为、占位符、名片、页脚或排版时，先查[编辑器约束](references/editor-reliability.md)和[标题与间距](references/title-and-spacing-rules.md)。
- 修改代码后从仓库运行 `bun run typecheck` 和 `bun run test`。离线回归、只读预检、已授权草稿实写分别记录；选取验证范围见[测试说明](references/testing.md)。
- 接手现有部署读[交接说明](references/handoff-prompt.md)。追查反复发生的故障读[事故复盘](references/lessons-learned.md)。
