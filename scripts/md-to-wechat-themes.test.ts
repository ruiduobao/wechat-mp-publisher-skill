import { afterAll, beforeAll, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { convertMarkdown } from "./md-to-wechat.ts";
import { renderArticleContent, sanitizeWechatHtml } from "./article-content.ts";
import { parseBatchArgs, SUPPORTED_MARKDOWN_THEMES } from "./batch-fast-wechat.ts";
import { EXPECTED_THEME_NAMES, installThemes } from "./install-themes.mjs";

const THEME_EXPECTED_H2_STYLE: Record<string, string> = {
  ocean: "background: #eef6ff",
  vermilion: "background: #b3261e",
  jade: "background: #e8f6f0",
  amber: "background: #fff8ec",
  violet: "color: #5b21b6",
  cyan: "color: #155e75",
  olive: "background: #f1f4e4",
  ink: "color: #111111",
  card: "border-top: 4px solid #4f46e5",
  magazine: "border-bottom: 2px solid #fbcfe8",
};

const SAMPLE_MARKDOWN = `---
title: 主题测试文章
author: 测试作者
description: 用于离线验证本地排版主题
---

# 主题测试标题

## 一级小标题

这是一段包含 **重点** 和 \`inline code\` 的正文。

### 二级小标题

> 这是一段引用文字，应当呈现主题特色。

- 列表项一
- 列表项二

1. 有序项一
2. 有序项二

\`\`\`ts
const answer = 42;
\`\`\`

| 列 A | 列 B |
| --- | --- |
| 1 | 2 |
`;

let tempDir = "";
let markdownPath = "";

function removeTempHtml(htmlPath: string): void {
  const dir = path.dirname(htmlPath);
  if (path.basename(dir).startsWith("wechat-article-images-")) {
    fs.rmSync(dir, { recursive: true, force: true });
  } else if (fs.existsSync(htmlPath)) {
    fs.unlinkSync(htmlPath);
  }
}

beforeAll(() => {
  // 依赖安装流程（postinstall 或显式 bun run themes:install）已把主题复制到 dist/themes。
  // 这里只做只读校验，避免测试运行时改写 node_modules。
  installThemes({ quiet: true, check: true });
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "wechat-themes-test-"));
  markdownPath = path.join(tempDir, "theme-sample.md");
  fs.writeFileSync(markdownPath, SAMPLE_MARKDOWN, "utf-8");
});

afterAll(() => {
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
});

test("主题清单完整且安装校验通过", () => {
  expect(EXPECTED_THEME_NAMES).toHaveLength(10);
  expect(Object.keys(THEME_EXPECTED_H2_STYLE).sort()).toEqual([...EXPECTED_THEME_NAMES].sort());
  const result = installThemes({ quiet: true, check: true });
  expect([...result.themeNames].sort()).toEqual([...EXPECTED_THEME_NAMES].sort());
});

test("10 个新主题渲染结果互不相同、内联样式生效且无外部资源", async () => {
  const rawOutputs = new Map<string, string>();
  const sanitizedOutputs = new Map<string, string>();

  for (const theme of EXPECTED_THEME_NAMES) {
    const parsed = await convertMarkdown(markdownPath, { theme, citeStatus: false });
    try {
      const html = fs.readFileSync(parsed.htmlPath, "utf-8");
      const h2Style = html.match(/<h2\b[^>]*style="([^"]*)"/i)?.[1] ?? "";
      expect(h2Style.toLowerCase()).toContain(THEME_EXPECTED_H2_STYLE[theme]!.toLowerCase());
      expect(html).toMatch(/<blockquote\b[^>]*style="[^"]*(?:background|border)/i);
      expect(html).toMatch(/<p\b[^>]*style="[^"]*line-height/i);
      expect(html).toMatch(/<pre\b[^>]*style="[^"]*background/i);
      expect(html).toMatch(/<th\b[^>]*style="[^"]*background/i);

      // 微信会过滤 <style> 标签，因此必须已内联到元素且不依赖外部资源
      expect(html).not.toMatch(/<style\b/i);
      expect(html).not.toMatch(/<link\b/i);
      expect(html).not.toMatch(/<script\b/i);
      expect(html).not.toMatch(/@import\b/i);
      expect(html).not.toMatch(/url\(\s*['"]?https?:/i);
      expect(html).not.toMatch(/<(?:img|iframe|source|video|audio)\b[^>]*(?:src|href)=["']https?:/i);

      rawOutputs.set(theme, html);
      sanitizedOutputs.set(theme, sanitizeWechatHtml(html));
    } finally {
      removeTempHtml(parsed.htmlPath);
    }
  }

  expect(rawOutputs.size).toBe(10);
  expect(new Set(rawOutputs.values()).size).toBe(10);
  expect(new Set(sanitizedOutputs.values()).size).toBe(10);
});

test("批量 CLI --theme 接受内置与本地主题并透传到正文渲染", async () => {
  expect(SUPPORTED_MARKDOWN_THEMES).toEqual([
    "default",
    "grace",
    "simple",
    "modern",
    ...EXPECTED_THEME_NAMES,
  ]);
  for (const theme of SUPPORTED_MARKDOWN_THEMES) {
    expect(parseBatchArgs(["--dry-run", "--theme", theme]).theme).toBe(theme);
  }

  // 通过统一启动器 --help 确认 --theme 已暴露
  const launcher = fileURLToPath(new URL("../bin/launch-publisher.mjs", import.meta.url));
  const help = spawnSync("node", [launcher, "--help"], { encoding: "utf-8" });
  expect(help.status).toBe(0);
  expect(help.stdout).toContain("--theme <name>");

  const cacheRoot = path.join(tempDir, "batch-render-cache");
  const rendered = new Map<string, string>();
  for (const theme of ["ocean", "ink"]) {
    const result = await renderArticleContent(markdownPath, { theme, cacheRoot });
    try {
      rendered.set(theme, result.html);
    } finally {
      result.cleanup();
    }
  }
  expect(rendered.get("ocean")).not.toBe(rendered.get("ink"));
  expect(rendered.get("ocean")).toContain("background: #f0f7fe");
  expect(rendered.get("ink")).toContain("background: #f7f7f7");
});
