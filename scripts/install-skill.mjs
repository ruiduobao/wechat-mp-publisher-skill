#!/usr/bin/env node
// 用户把仓库链接交给 Agent 后的一键安装自检：检查仓库与 Bun → 安装缺失依赖 → 同步主题 → 检查 .env → TypeScript 检查 → 下一步提示。
// 幂等；失败可诊断；不打印凭据；不启动浏览器、不接触微信或草稿。--dry-run 只展示计划，不执行命令、不写入文件。
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REQUIRED_ENV_KEYS = ['WECHAT_MUSE_ROOT', 'WECHAT_LOCAL_ROOT', 'WECHAT_HISTORY_FILE'];
const CORE_DEPENDENCIES = ['baoyu-md', 'typescript'];
const SECRET_KEY = /(?:^|_)(?:TOKEN|SECRET|PASSWORD|PASSWD|COOKIE|AUTH|CREDENTIAL|KEY)(?:_|$)/i;
const SECRET_PATTERNS = [
  [/\b(?:gh[pousr]_[A-Za-z0-9]{8,}|github_pat_[A-Za-z0-9_]{8,})\b/g, '***'],
  [/([a-z][a-z0-9+.-]*:\/\/)[^/\s:@]+(?::[^/\s@]*)?@/gi, '$1***@'],
  [/((?:authorization|proxy-authorization|cookie)\s*:\s*)[^\r\n]+/gi, '$1***'],
  [/(\bBearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1***'],
  [/([?&](?:token|access_token|key|secret|password)=)[^&\s]+/gi, '$1***'],
];
export const USAGE = [
  '用法: node scripts/install-skill.mjs [--dry-run] [--help]',
  '步骤: 检查仓库与 Bun → 安装缺失依赖 → 同步主题 → 检查 .env → TypeScript 检查 → 下一步提示',
  '',
  '选项:',
  '  --dry-run   只展示将执行的命令与检查计划，不执行任何命令、不写入任何文件；存在待配置或待处理问题时返回 1',
  '  -h, --help  显示本帮助',
  '',
  'Bun 查找顺序: WECHAT_BUN_PATH / BUN_PATH → PATH → ~/.bun/bin/bun[.exe] → 常见 Unix 安装路径',
  '若 Bun 不在 PATH，可将 WECHAT_BUN_PATH 设为 bun 可执行文件绝对路径（如 %USERPROFILE%\\.bun\\bin\\bun.exe）；配置路径不存在时会报告问题并回退其他候选。',
  '配置校验: 缺少 .env、关键键或源目录不存在会列为待配置问题并返回非 0，不显示“就绪”。',
  '本脚本幂等、输出脱敏，不启动浏览器、不接触微信或草稿。',
].join('\n');

export function parseEnvFile(content) {
  const values = {};
  for (const raw of String(content ?? '').replace(/^\uFEFF/, '').split(/\r?\n/)) {
    let line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    if (/^export\s+/i.test(line)) line = line.replace(/^export\s+/i, '');
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (!key || Object.prototype.hasOwnProperty.call(values, key)) continue;
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    values[key] = value;
  }
  return values;
}

export function redact(text, secrets = []) {
  let out = String(text ?? '');
  for (const secret of [...secrets].sort((a, b) => b.length - a.length)) {
    if (secret.length >= 4) out = out.split(secret).join('***');
  }
  for (const [pattern, replacement] of SECRET_PATTERNS) out = out.replace(pattern, replacement);
  return out;
}

function collectSecrets(env, envValues) {
  const secrets = new Set();
  for (const source of [env, envValues]) {
    for (const [key, value] of Object.entries(source || {})) {
      if (SECRET_KEY.test(key) && typeof value === 'string' && value.trim().length >= 4) secrets.add(value.trim());
    }
  }
  return [...secrets];
}

function isExecutableFile(filePath, platform = process.platform) {
  try {
    if (!fs.statSync(filePath).isFile()) return false;
    if (platform !== 'win32') fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function stripQuotes(value) {
  return String(value ?? '').trim().replace(/^"(.*)"$/, '$1').replace(/^'(.*)'$/, '$1');
}

function findInPath(env, command, platform = process.platform) {
  const pathKey = Object.keys(env).find(key => key.toLowerCase() === 'path') ?? 'PATH';
  const pathDelimiter = platform === 'win32' ? ';' : ':';
  const names = [command];
  if (platform === 'win32' && !/\.exe$/i.test(command)) names.push(`${command}.exe`);
  for (const rawDir of String(env[pathKey] ?? env.PATH ?? '').split(pathDelimiter)) {
    const dir = stripQuotes(rawDir);
    if (!dir) continue;
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (isExecutableFile(candidate, platform)) return candidate;
    }
  }
  return null;
}

export function resolveBun(options = {}) {
  const {
    env = process.env,
    envValues = {},
    homedir = os.homedir(),
    platform = process.platform,
    root = process.cwd(),
  } = options;
  const pick = value => (typeof value === 'string' && value.trim() ? value.trim() : null);
  const problems = [];
  const configured = [];
  const addConfigured = (key, value) => {
    const picked = pick(value);
    if (!picked) return;
    if (configured.some(entry => entry.key === key && entry.value === picked)) return;
    configured.push({ key, value: picked });
  };
  addConfigured('WECHAT_BUN_PATH', env.WECHAT_BUN_PATH || envValues.WECHAT_BUN_PATH);
  addConfigured('BUN_PATH', env.BUN_PATH || envValues.BUN_PATH);

  const validateConfigured = (key, rawValue) => {
    const value = stripQuotes(rawValue);
    const looksLikePath = value.includes('/') || value.includes('\\') || path.isAbsolute(value) || /^~[\\/]/.test(value);
    if (looksLikePath) {
      let candidate = value;
      if (/^~[\\/]/.test(candidate)) candidate = path.join(homedir, candidate.slice(2));
      else if (!path.isAbsolute(candidate)) candidate = path.resolve(root, candidate);
      if (isExecutableFile(candidate, platform)) return { ok: true, path: candidate };
      return { ok: false, reason: `路径不存在或不是可执行文件：${candidate}` };
    }
    const found = findInPath(env, value, platform);
    if (found) return { ok: true, path: found };
    return { ok: false, reason: `未在 PATH 中找到可执行文件：${value}` };
  };

  for (const entry of configured) {
    const result = validateConfigured(entry.key, entry.value);
    if (result.ok) return { path: result.path, source: 'configured', problems };
    problems.push(`${entry.key} 配置无效：${result.reason}`);
  }

  const exe = platform === 'win32' ? 'bun.exe' : 'bun';
  const fromPath = findInPath(env, exe, platform);
  if (fromPath) return { path: fromPath, source: 'path', problems };

  const candidates = [
    path.join(homedir, '.bun', 'bin', exe),
  ];
  if (env.BUN_INSTALL) candidates.push(path.join(stripQuotes(env.BUN_INSTALL), 'bin', exe));
  if (platform !== 'win32') {
    candidates.push(
      '/usr/local/bin/bun',
      '/opt/homebrew/bin/bun',
      '/usr/bin/bun',
      path.join(homedir, '.local', 'bin', 'bun'),
    );
  }
  for (const candidate of candidates) {
    if (isExecutableFile(candidate, platform)) return { path: candidate, source: 'common', problems };
  }
  return { path: 'bun', source: 'fallback', problems };
}

export function resolveBunPath(options = {}) {
  return resolveBun(options).path;
}

function defaultRunner(command, args, options) {
  const result = spawnSync(command, args, {
    cwd: options.cwd,
    env: options.env,
    encoding: 'utf8',
    timeout: options.timeout,
    windowsHide: true,
    maxBuffer: 8 * 1024 * 1024,
  });
  if (result.error) return { status: null, stdout: '', stderr: '', error: result.error };
  return { status: result.status ?? 1, stdout: result.stdout ?? '', stderr: result.stderr ?? '', error: null };
}

function bunMissingMessage(bunPath, error) {
  const raw = error && error.message ? `：${String(error.message).slice(0, 120)}` : '';
  return [
    `未找到可用的 Bun（尝试：${bunPath}${raw}）`,
    '请安装 Bun ≥ 1.4：Windows 运行 powershell -c "irm bun.sh/install.ps1 | iex"；macOS/Linux 运行 curl -fsSL https://bun.sh/install | bash',
    '或把环境变量 WECHAT_BUN_PATH（兼容 BUN_PATH）设为 bun 可执行文件绝对路径，例如 %USERPROFILE%\\.bun\\bin\\bun.exe，或把 ~/.bun/bin 加入 PATH 后重试',
  ].join('。') + '。';
}

function resolveConfiguredPath(value, root, homedir) {
  const raw = String(value ?? '').trim();
  if (/^~[\\/]/.test(raw)) return path.join(homedir, raw.slice(2));
  return path.resolve(root, raw);
}

function listDependencies(packageJson) {
  const names = new Set(CORE_DEPENDENCIES);
  for (const field of ['dependencies', 'devDependencies', 'optionalDependencies']) {
    const table = packageJson && packageJson[field];
    if (table && typeof table === 'object') {
      for (const name of Object.keys(table)) names.add(name);
    }
  }
  return [...names];
}

function dependencyReady(root, name) {
  const base = path.join(root, 'node_modules', ...name.split('/'));
  try {
    if (!fs.statSync(base).isDirectory()) return false;
    const packagePath = path.join(base, 'package.json');
    const packageStat = fs.statSync(packagePath);
    if (!packageStat.isFile() || packageStat.size <= 0) return false;
  } catch {
    return false;
  }
  if (name === 'baoyu-md') {
    try {
      if (!fs.statSync(path.join(base, 'dist')).isDirectory()) return false;
    } catch {
      return false;
    }
  }
  if (name === 'typescript') {
    try {
      if (!fs.statSync(path.join(base, 'bin', 'tsc')).isFile()) return false;
    } catch {
      return false;
    }
  }
  return true;
}

function missingDependencies(root, names) {
  return names.filter(name => !dependencyReady(root, name));
}

export function runInstall(options = {}) {
  const {
    argv = process.argv.slice(2),
    env = process.env,
    root = DEFAULT_ROOT,
    homedir = os.homedir(),
    platform = process.platform,
    runner = defaultRunner,
    log = (...args) => console.log(...args),
    errorLog = (...args) => console.error(...args),
  } = options;

  if (argv.includes('--help') || argv.includes('-h')) {
    log(USAGE);
    return 0;
  }
  const unknownArgs = argv.filter(arg => arg !== '--dry-run');
  if (unknownArgs.length > 0) {
    errorLog(`未知参数：${unknownArgs.join(' ')}`);
    errorLog(USAGE);
    return 2;
  }
  const dryRun = argv.includes('--dry-run');
  const notes = [];
  const problems = [];
  const has = name => fs.existsSync(path.join(root, name));

  const envPath = path.join(root, '.env');
  let envRaw = null;
  let envError = null;
  try {
    if (fs.statSync(envPath).isFile()) envRaw = fs.readFileSync(envPath, 'utf8');
    else envError = new Error('不是普通文件');
  } catch (error) {
    if (error.code !== 'ENOENT') envError = error;
  }
  const envValues = envRaw === null ? {} : parseEnvFile(envRaw);
  const secrets = collectSecrets(env, envValues);
  const configValue = key => (env[key] !== undefined ? String(env[key]) : (envValues[key] !== undefined ? String(envValues[key]) : undefined));
  const safe = text => redact(text, secrets);
  const record = (label, error) => {
    const message = error && error.message ? error.message : String(error);
    problems.push(safe(`${label}：${message.slice(0, 240)}`));
  };

  function run(command, args, timeout = 120_000) {
    const line = `${command} ${args.join(' ')}`;
    if (dryRun) {
      notes.push(`[dry-run] ${line}`);
      return '';
    }
    let result;
    try {
      result = runner(command, args, { cwd: root, env, timeout }) || {};
    } catch (error) {
      result = { error };
    }
    if (!result.error && result.status === 0) return String(result.stdout ?? '');
    let detail;
    if (result.error) {
      detail = result.error.code || result.error.message || String(result.error);
    } else {
      const tail = `${result.stderr || ''}\n${result.stdout || ''}`
        .split(/\r?\n/)
        .map(item => item.trim())
        .filter(Boolean)
        .slice(-2)
        .join(' | ');
      detail = tail || `退出码 ${result.status}`;
    }
    const error = new Error(`${line}：${String(detail).slice(0, 200)}`);
    error.code = result.error && result.error.code;
    throw error;
  }

  if (dryRun) notes.push('[dry-run] 仅展示计划：不执行任何命令、不写入任何文件');

  const nodeVersion = process.versions && process.versions.node ? process.versions.node : '';
  const nodeMajor = Number(String(nodeVersion).split('.')[0]);
  if (nodeVersion && !(nodeMajor >= 20)) {
    problems.push(`Node.js ${nodeVersion} 过低，需要 >= 20（请升级 Node.js 后重试）`);
  }

  let packageJson = null;
  let packageProblem = false;
  if (!has('package.json')) {
    problems.push(`仓库根缺少 package.json：${root}（请在完整克隆的仓库根目录运行）`);
    packageProblem = true;
  } else {
    try {
      packageJson = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    } catch (error) {
      problems.push(safe(`package.json 无法解析：${error.code || error.message}`));
      packageProblem = true;
    }
  }
  const dependencies = packageJson ? listDependencies(packageJson) : [];

  const bunResolution = resolveBun({ env, envValues, homedir, platform, root });
  const bunPath = bunResolution.path;
  for (const problem of bunResolution.problems) problems.push(safe(problem));
  let bunAvailable = false;
  if (packageProblem) {
    notes.push('非有效仓库目录或 package.json 损坏：跳过 Bun 检查、依赖安装、主题同步、.env 校验与 TypeScript 检查');
  } else if (dryRun) {
    if (bunResolution.source === 'fallback') {
      problems.push(safe('未探测到 Bun 可执行文件：请安装 Bun ≥ 1.4，或设置 WECHAT_BUN_PATH/BUN_PATH 为可执行文件绝对路径'));
    } else {
      notes.push(`Bun 路径：${bunPath}`);
      if (bunResolution.problems.length > 0) notes.push(`已回退使用 Bun：${bunPath}`);
    }
  } else {
    try {
      const version = run(bunPath, ['--version'], 15_000).trim();
      bunAvailable = true;
      if (version) notes.push(`Bun ${version}`);
      if (bunResolution.problems.length > 0) notes.push(`已回退使用 Bun：${bunPath}`);
    } catch (error) {
      problems.push(safe(bunMissingMessage(bunPath, error)));
    }
  }

  if (packageProblem) {
    // 已在上面记录仓库诊断，后续步骤跳过。
  } else if (!dryRun && !bunAvailable) {
    notes.push('跳过依赖安装与 TypeScript 检查：缺少可用的 Bun');
  } else {
    const missingBefore = missingDependencies(root, dependencies);
    if (missingBefore.length === 0) {
      notes.push('依赖已就绪，跳过 bun install');
    } else {
      if (!dryRun) notes.push(`安装缺失依赖（${missingBefore.slice(0, 5).join(', ')}）：bun install --frozen-lockfile`);
      try {
        run(bunPath, ['install', '--frozen-lockfile'], 600_000);
        if (!dryRun) {
          const missingAfter = missingDependencies(root, dependencies);
          if (missingAfter.length > 0) throw new Error(`安装后仍缺少或不完整的依赖：${missingAfter.slice(0, 5).join(', ')}`);
          notes.push('依赖安装完成');
        }
      } catch (error) {
        record('依赖安装失败（请检查网络/代理与 Bun 配置后重试）', error);
      }
    }
  }

  const themesScript = path.join(root, 'scripts', 'install-themes.mjs');
  if (!fs.existsSync(themesScript)) {
    notes.push('未发现 scripts/install-themes.mjs，跳过主题同步');
  } else if (dryRun) {
    try {
      run(process.execPath, ['scripts/install-themes.mjs'], 60_000);
    } catch (error) {
      record('主题同步失败', error);
    }
  } else if (packageProblem || !dependencyReady(root, 'baoyu-md')) {
    notes.push('跳过主题同步：依赖未就绪（缺少或未完整安装 node_modules/baoyu-md）');
  } else {
    try {
      run(process.execPath, ['scripts/install-themes.mjs'], 60_000);
      notes.push('主题同步完成');
    } catch (error) {
      record('主题同步失败（请先确认依赖安装成功，再运行 node scripts/install-themes.mjs）', error);
    }
  }

  if (!packageProblem) {
    if (!fs.existsSync(envPath)) {
      problems.push('未找到 .env：请先复制 .env.example 为 .env（如 cp .env.example .env），按 references/configuration.md 填写源目录与私有状态路径后重新运行本命令');
    } else if (envError || envRaw === null) {
      problems.push(safe(`无法读取 .env：${envError ? (envError.code || envError.message) : '不是普通文件'}`));
    } else {
      notes.push('.env 已读取（不显示配置值）');
      for (const key of REQUIRED_ENV_KEYS) {
        const value = configValue(key);
        if (!value || !String(value).trim()) {
          problems.push(`${key} 未显式配置：请在 .env 或环境变量中设置（见 references/configuration.md）`);
        }
      }
      for (const key of ['WECHAT_LOCAL_ROOT', 'WECHAT_MUSE_ROOT']) {
        const value = configValue(key);
        if (!value || !String(value).trim()) continue;
        const resolved = resolveConfiguredPath(value, root, homedir);
        let stat = null;
        try {
          stat = fs.statSync(resolved);
        } catch {
          stat = null;
        }
        if (!stat) problems.push(`${key} 指向的目录不存在：${resolved}`);
        else if (!stat.isDirectory()) problems.push(`${key} 指向的路径不是目录：${resolved}`);
      }
    }
  }

  if (packageProblem) {
    // 已在上方给出仓库/package.json 诊断，跳过类型检查。
  } else if (dryRun) {
    try {
      run(bunPath, ['run', 'typecheck'], 180_000);
    } catch (error) {
      record('TypeScript 检查失败', error);
    }
  } else if (!bunAvailable) {
    notes.push('跳过 TypeScript 检查：缺少可用的 Bun');
  } else if (missingDependencies(root, dependencies).length > 0) {
    notes.push('跳过 TypeScript 检查：依赖未就绪');
  } else {
    try {
      run(bunPath, ['run', 'typecheck'], 180_000);
      notes.push('TypeScript 检查通过');
    } catch (error) {
      record('TypeScript 检查失败（请根据上方错误修复后重试）', error);
    }
  }

  if (dryRun) notes.push('（dry-run）以上仅为计划，未执行任何命令或写入文件');
  log('=== 安装自检 ===');
  for (const note of notes) log(`- ${safe(note)}`);
  if (problems.length > 0) {
    errorLog(dryRun ? '=== 预演未就绪：需要处理以下问题 ===' : '=== 未就绪：需要处理以下问题 ===');
    for (const problem of problems) errorLog(`- ${safe(problem)}`);
    return 1;
  }
  if (dryRun) {
    log('=== 预演完成（检查通过；未执行任何命令或写入文件） ===');
    log('确认后运行：node scripts/install-skill.mjs');
  } else {
    log('=== 就绪 ===');
    log('下一步：node bin/launch-publisher.mjs --keepalive && node bin/launch-publisher.mjs --check --verify');
  }
  return 0;
}

const isMain = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  try {
    process.exitCode = runInstall();
  } catch (error) {
    console.error(`[install-skill] 失败：${redact(error && error.message ? error.message : String(error), [])}`);
    process.exitCode = 1;
  }
}
