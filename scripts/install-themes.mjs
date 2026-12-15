#!/usr/bin/env node
/**
 * 把仓库内 themes/*.css 安装到 baoyu-md 的运行时主题目录。
 *
 * baoyu-md 通过读取 node_modules/baoyu-md/dist/themes 下的同名 CSS 文件
 * 发现并加载主题，因此新增主题必须在安装依赖或启动发布器时同步到该目录。
 * 本脚本同时校验主题清单完整性、CSS 无外部资源引用，以及目标文件与源文件一致。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const EXPECTED_THEME_NAMES = ['ocean', 'vermilion', 'jade'];

export const REQUIRED_THEME_SELECTORS = ['h1', 'h2', 'h3', 'p', 'blockquote', 'pre.code__pre', 'table', 'img'];

export function resolveRepoRoot() {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
}

export function resolveThemePaths(repoRoot = resolveRepoRoot()) {
  return {
    sourceDir: path.join(repoRoot, 'themes'),
    targetDir: path.join(repoRoot, 'node_modules', 'baoyu-md', 'dist', 'themes'),
  };
}

function stripCssComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

export function validateThemeCss(name, css) {
  const errors = [];
  if (!css.trim()) {
    errors.push(`${name}: CSS 为空`);
    return errors;
  }
  const code = stripCssComments(css);
  if (/@import\b/i.test(code)) errors.push(`${name}: 禁止 @import 外部样式`);
  if (/url\s*\(/i.test(code)) errors.push(`${name}: 禁止 url(...) 远端资源引用`);
  if (/<script\b/i.test(code)) errors.push(`${name}: 禁止脚本标签`);
  if (/expression\s*\(/i.test(code)) errors.push(`${name}: 禁止 CSS expression`);
  const open = (code.match(/\{/g) || []).length;
  const close = (code.match(/\}/g) || []).length;
  if (open === 0 || open !== close) errors.push(`${name}: 大括号不配对 (${open}/${close})`);
  for (const selector of REQUIRED_THEME_SELECTORS) {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (!new RegExp(`(^|[},\\s])${escaped}(?=\\s*[,{])`, 'm').test(code)) {
      errors.push(`${name}: 缺少关键选择器 ${selector}`);
    }
  }
  return errors;
}

export function installThemes(options = {}) {
  const repoRoot = options.repoRoot || resolveRepoRoot();
  const { sourceDir, targetDir } = resolveThemePaths(repoRoot);
  const checkOnly = Boolean(options.check);
  const quiet = Boolean(options.quiet);
  const errors = [];

  if (!fs.existsSync(sourceDir)) {
    throw new Error(`[install-themes] 主题源目录不存在: ${sourceDir}`);
  }
  if (!fs.existsSync(targetDir)) {
    if (checkOnly) {
      throw new Error(`[install-themes] 目标主题目录不存在: ${targetDir}（先执行 bun install）`);
    }
    fs.mkdirSync(targetDir, { recursive: true });
  }

  const actualNames = fs
    .readdirSync(sourceDir)
    .filter((file) => file.toLowerCase().endsWith('.css'))
    .map((file) => file.replace(/\.css$/i, ''))
    .sort();
  const expected = [...EXPECTED_THEME_NAMES].sort();
  if (actualNames.length !== expected.length || actualNames.some((name, index) => name !== expected[index])) {
    errors.push(
      `主题清单不一致：期望 [${expected.join(', ')}]，实际 [${actualNames.join(', ')}]`
    );
  }

  let copied = 0;
  for (const name of actualNames) {
    const sourcePath = path.join(sourceDir, `${name}.css`);
    const targetPath = path.join(targetDir, `${name}.css`);
    const css = fs.readFileSync(sourcePath, 'utf-8');
    errors.push(...validateThemeCss(name, css));

    if (checkOnly) {
      if (!fs.existsSync(targetPath)) {
        errors.push(`${name}: 未安装到 ${targetPath}`);
      } else if (fs.readFileSync(targetPath, 'utf-8') !== css) {
        errors.push(`${name}: 已安装文件与 themes/${name}.css 不一致`);
      }
    } else {
      fs.writeFileSync(targetPath, css, 'utf-8');
      copied += 1;
      if (fs.readFileSync(targetPath, 'utf-8') !== css) {
        errors.push(`${name}: 写入后回读不一致`);
      }
    }
  }

  if (errors.length > 0) {
    throw new Error(`[install-themes] 校验失败:\n- ${errors.join('\n- ')}`);
  }

  if (!quiet) {
    const action = checkOnly ? '校验通过' : `已安装 ${copied} 个主题`;
    console.log(`[install-themes] ${action} → ${targetDir}`);
  }
  return { themeNames: actualNames, targetDir, copied };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const checkOnly = process.argv.includes('--check');
    installThemes({ check: checkOnly });
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
