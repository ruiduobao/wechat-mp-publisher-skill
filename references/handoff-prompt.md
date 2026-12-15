# 锐多宝公众号草稿交接

本机权威代码库为 `C:/Users/Administrator/wechat-mp-publisher-skill`。在仓库根目录运行命令。统一入口是 `node bin/launch-publisher.mjs`。只保存草稿，禁止发表、群发、通知关注者或擅自删除历史草稿。私有正文、状态、模板、截图及凭据留在私有目录。

## 接手后执行

1. 读仓库 `SKILL.md` 和[日常操作手册](operations.md)，用 `node bin/launch-publisher.mjs --help` 核对参数。定时任务另见[定时巡检](cron-scheduling-prompt.md)。
2. `node scripts/sync-from-github.mjs` 增量拉取 `ruiduobao/zimeiti-sync`。本机发布器经 `WECHAT_MUSE_ROOT` 读取 C 盘镜像，F 盘是历史归档及兜底，Z 盘是本地独立源。同步脚本维护镜像，发布流程对三处源树均只读。拉取失败时报告并停止本轮，保留上次成功时点。[配置与命名约定](configuration.md)
3. `node bin/launch-publisher.mjs --check --verify` 从当前镜像和本地源规划并核查候选文章。逐条处理 `WARN`、`FAIL`、命名审计、缺图或内部留底标记。正式正文写入默认拦截 `WARN`/`FAIL`；依据官方页面二次核实，有据可修时登记私有 corrections 后复验，官网确认仅属在线核查局限时才用单篇 `--id <articleId> --skip-verify`。结果无法核实的稿件继续暂扣。`公众号/单篇` 未导入稿件由巡检按定时说明导入本地批次（见[定时巡检](cron-scheduling-prompt.md)）。[核查与退出码](operations.md)
4. `node bin/launch-publisher.mjs --keepalive` 探测专用 Profile 的官方后台首页。`healthy` 允许进入下一步，首页证据仅覆盖本次首页导航。`needs-qr` 时请用户在专用 Profile 人工扫码，`unknown` 时检查端口、网络和时间线并暂停草稿写入。`node scripts/session-expiry.mjs` 可补充观测 Cookie 到期时间，其结果仅为本地期限信号。
5. 为新稿拟定不超过 15 个 Unicode 字符的语义外题，用 `bun run titles "<articleId>=<短标题>"` 安全合并。完整原题保留在正文首位唯一 H1。零正文图稿可使用独立封面，封面留在私有目录。
6. 通过统一入口处理已就绪范围，核查通过后立即保存。经核对的旧稿可用 `--repair --id <articleId>` 修补元数据，或用 `--refresh-content --id <旧articleId>` 按该 ID 对应的源文重建原草稿。重建前确认旧源路径、正文与配图。若目标是把另一个 ID 的改写稿用于旧草稿，先明确内容如何经授权关联到旧 ID，并复验；`--refresh-content` 不会跨 ID 选文。旧基线缺映射时先核对真实草稿身份，保留原 ID 和候选证据。
7. 按篇检查保存后独立重开结果（含视频节点数量；含 `[[VIDEO: ...]]` 的稿件走完整内容路径，`--repair` 不插入视频），最后可用 `--check` 复查待处理项。记录已验收、暂扣、缺图、缺标题、隔离和未验收项目。即使就绪数为零，也应报告其余类别的实际结果。

## 状态与报告

- `articleId` 为 `source:batch:prefix`，`appmsgid` 是微信草稿 ID。`saved-unverified` 表示 ID 已保全、仍待复验。`candidateAppmsgids` 需核对真实正文、论文、配图和消息类型后才能确立映射。
- 完整内容通过独立重开后才推进 `appliedFingerprint`。`pendingContentUpdate` 要用原 ID 完成完整内容更新。元数据修补只更新特性验收记录。已定时发表或非普通长文应保留原稿。服务端拒绝打开时查看[隔离说明](operations.md)，禁止另建替代稿。
- 报告本轮拉取时间、远端提交及其时间、文件与审计结果。逐篇记录新增、更新、已验证跳过、待核对及失败或未验收。巡检附首页判定、Cookie 剩余小时、磁盘可用空间和本轮就绪数，缺少证据的字段标为未测或未知。不要复述历史固定数量或输出凭据。

[故障排查](troubleshooting.md) · [事故复盘](lessons-learned.md) · [独立验收](testing.md)
