# WeChat MP Publisher Skill

**把 Markdown 变成排版好的微信公众号草稿：自动拉稿、核查论文与图片、上传图片和视频，保存后独立重开逐项验收。只存草稿，不发表。**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
![Node >= 20](https://img.shields.io/badge/Node-%3E%3D20-green)
![Bun >= 1.4](https://img.shields.io/badge/Bun-%3E%3D1.4-orange)

---

## 它能做什么

- **拉取最新推文**：从你的私有 GitHub 内容仓库增量同步，报告提交、下载与命名问题。
- **发布前核查**：论文题名、DOI/arXiv、原文链接、图片完整性；有问题先拦截，不把可疑内容写进草稿箱。
- **维护登录态**：复用专用 Edge 配置目录探测公众号后台是否可用，不读、不导出 Cookie。
- **排版与素材**：Markdown → 微信排版，本地图片逐张上传，视频按 `[[VIDEO:文件]]` 标记上传插入。
- **保存并复验**：先保全草稿 ID，再另开独立标签重开同一草稿，逐项核对正文、图片顺序、零空行、标题、作者、封面与名片。
- **日常自动化**：单篇目录按时间自动导入；同论文改写稿、不可打开草稿会自动暂扣，避免重复建稿。
- **多主题排版**：内置 10 种风格主题，`--theme` 直接切换。

| 同步与核查 | 保存后独立复验 |
|---|---|
| ![同步输出](docs/images/sync-output.png) | ![复验报告](docs/images/reopen-report.png) |

![在线核查](docs/images/verify-output.png)

---

## 交给你的 Agent 安装

把这个仓库链接和下面这段话一起发给你的 Agent（ZCode / Claude Code / Codex 等）：

```text
请安装并运行这个微信公众号草稿发布技能：
https://github.com/ruiduobao/wechat-mp-publisher-skill

要求：
1) 先读 SKILL.md，按其中的配置说明检查本机依赖与 .env；
2) 只保存草稿，绝不发表、群发或通知关注者；
3) 先运行 node bin/launch-publisher.mjs --check --verify 只读核查，
   再按需保存草稿并做独立重开复验；
4) 不要打印 token、Cookie 或私有正文。
```

Agent 会自行完成：安装依赖 → 同步主题 → 检查配置 → 只读预检 → 保存草稿 → 独立复验。缺少 `.env` 或登录失效时，它会停下来告诉你需要配置什么或扫码。

---

## 常用一句话指令

对 Agent 说这些话即可：

- “拉取最新推文，核查后存草稿。”
- “把这篇更新到公众号草稿箱：`<文件路径或文章标题>`”
- “只查一下公众号登录还在不在。”
- “这篇图片换了，按原草稿 ID 重做并复验。”
- “用 ocean 主题排这篇。”

---

## 安全边界

- **仅草稿**：只点保存草稿，不发表、不群发、不通知关注者，不删除历史草稿。
- **来源只读**：同步镜像和你自己的稿件目录不被修改；修正只在内存或本地副本中生效。
- **私有状态隔离**：账号状态、标题映射、封面、日志与截图都在本机私有目录，不进入公开仓库。
- **登录只在专用窗口**：扫码续期要在专用浏览器窗口完成，其它浏览器登录同一账号可能顶掉会话。

---

## 需要什么环境

Windows + 已登录公众号后台的 Edge/Chrome + Node 20 / Bun 1.4。首次配置见 [references/configuration.md](references/configuration.md)；完整能力与限制见 [SKILL.md](SKILL.md)，常见问题见 [references/troubleshooting.md](references/troubleshooting.md)。

> 视频上传受公众号资质限制：账号未实名时微信会拒绝视频素材上传，工具会明确报错并保留草稿，不会伪造成功。

---

## License

MIT
