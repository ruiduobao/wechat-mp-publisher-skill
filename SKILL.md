---
name: wechat-mp-publisher
description: 把 Markdown 推文核查、排版并保存为锐多宝微信公众号草稿，含图片/视频上传与保存后独立重开复验。适用于拉取最新推文、更新已有草稿、检查登录态和维护草稿同步管线。
---

# 锐多宝微信公众号草稿

把 Markdown 变成排版好的公众号草稿：自动拉稿、核查论文与素材、上传图片和视频、保存后独立重开逐项验收。**只存草稿，不发表、不群发、不通知关注者。**

权威代码库：`C:/Users/Administrator/wechat-mp-publisher-skill`。所有微信操作走统一入口 `bin/launch-publisher.mjs`，不要另写旁路脚本。首次配置见[配置说明](references/configuration.md)。

## 什么时候用

| 用户说 | 做什么 |
|---|---|
| 拉取最新推文、定时巡检 | 同步 → 探测登录 → 只读核查 → 保存就绪稿 → 逐篇复验 |
| 把某篇更新到公众号 | 定位 `articleId` → 核查 → 保存/原地更新 → 复验 |
| 只查登录 | `--keepalive`，报告三态与退出码 |
| 换图或重建已有稿 | 按指纹判断；显式重建用 `--refresh-content --id` |
| 换排版风格 | `--theme <名称>`：ink/forest/ocean/sunset/mono/sakura/amber/slate/mint/cobalt，另有 default/grace/modern/simple |

`articleId` 形如 `muse:20261215_0700:01`；微信返回的数字是 `appmsgid`。保存后用 `appmsgid` 独立重开，才算成功。

## 标准流程

```bash
node scripts/sync-from-github.mjs          # 拉取私有仓库
node bin/launch-publisher.mjs --keepalive  # 登录三态
node bin/launch-publisher.mjs --check --verify   # 只读核查
bun run titles "<articleId>=<≤15字短标题>"       # 短标题
node bin/launch-publisher.mjs --titles "<私有标题映射>"
```

- 拉取失败即停，不得当成“没有新推文”；报告拉取时间、远端提交与距今。
- 登录 `healthy` 才写；`needs-qr` 让用户在专用窗口扫码；`unknown` 停在写入前。
- 核查 `WARN/FAIL` 要去期刊、arXiv、数据机构或官方新闻室核实；核实后单篇可用 `--id <articleId> --skip-verify`。
- 单篇目录 `公众号/单篇` 与每日批次同等对待，按目录时间自动导入发布。
- 视频：Markdown 独立行写 `[[VIDEO:相对路径 | 标题]]`，发布器会走编辑器上传并插入；账号未实名会被平台拒绝，此时保留草稿并如实报告。

## 验收

保存先保全 `saved-unverified` 与 `appmsgid`，再另开独立标签重开同一草稿，核对：正文与图片顺序、零空行、零异常缩进、唯一完整首位 H1、作者、外题、封面、原生名片，以及视频数量。全部通过才推进 `appliedFingerprint`。

## 红线

- 只保存草稿；不发表、不群发、不删历史草稿。
- 源镜像与本地源只读；修正走私有 `content-corrections.json` 或本地副本。
- 不清库、不删基线、不覆盖新 ID、不用旧副本重建。
- 同论文改写稿、`320003` 不可打开稿默认暂扣；不另建替代稿。
- 不打印 token、Cookie、私有正文；私有状态不进公开仓库。

失败处理见[故障排查](references/troubleshooting.md)，完整规则见[操作手册](references/operations.md)，历史教训见[事故复盘](references/lessons-learned.md)。
