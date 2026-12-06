#!/usr/bin/env node
/**
 * 登录态到期诊断（只读）：读取专用浏览器中 weixin.qq.com 的 Cookie 名称与到期时间，
 * 绝不输出 Cookie 值。用于回答“还能撑多久、为什么又掉了”，并供每小时巡检自动提醒。
 *
 * 用法:
 *   node scripts/session-expiry.mjs [--warn-hours 24] [--json]
 *
 * 退出码:
 *   0 = 正常，剩余时间 >= 阈值
 *   3 = 即将到期（剩余 < 阈值），需要安排扫码
 *   4 = 专用浏览器未运行 / CDP 不可用（unknown，不要误报成需要扫码）
 *   5 = 未发现微信会话 Cookie（needs-qr）
 *
 * 只报告本次观察到的到期时间。服务端当前是否接受会话，以独立首页探测为准。
 */
import { execFileSync } from 'node:child_process';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

// 本地 CDP 绝不能走代理：某些环境会开启 NODE_USE_ENV_PROXY 让 fetch 读取 HTTP_PROXY。
const noProxy = new Set(String(process.env.NO_PROXY || process.env.no_proxy || '').split(',').map(v => v.trim()).filter(Boolean));
for (const host of ['127.0.0.1', 'localhost', '::1']) noProxy.add(host);
process.env.NO_PROXY = [...noProxy].join(',');
process.env.no_proxy = process.env.NO_PROXY;

const PROFILE_DIR = process.env.WECHAT_BROWSER_PROFILE_DIR
  || 'C:\\Users\\Administrator\\AppData\\Roaming\\baoyu-skills\\chrome-profile';

const args = process.argv.slice(2);
const warnIndex = args.indexOf('--warn-hours');
const warnHours = warnIndex >= 0 ? Number(args[warnIndex + 1]) : 24;
const jsonOutput = args.includes('--json');
const thresholdHours = Number.isFinite(warnHours) ? Math.max(0, warnHours) : 24;

function findDebugPort() {
  const script = [
    "$target = '" + PROFILE_DIR.replace(/'/g, "''") + "'",
    "$procs = Get-CimInstance Win32_Process -Filter \"name='msedge.exe'\"",
    'foreach ($p in $procs) {',
    '  $cmd = $p.CommandLine',
    '  if (-not $cmd) { continue }',
    `  $profile = [regex]::Escape($target.TrimEnd('\\','/'))`,
    `  if ($cmd -match ('(?:^|\\s)"?--user-data-dir(?:=|\\s+)"?' + $profile + '[\\\\/]?"?(?=\\s+--|\\s*$)')) {`,
    "    if ($cmd -match '--remote-debugging-port=(\\d+)') { Write-Output $matches[1]; break }",
    '  }',
    '}',
  ].join('\n');
  const out = execFileSync('powershell.exe', ['-NoProfile', '-Command', script], { encoding: 'utf-8', timeout: 15_000 });
  const port = Number.parseInt(out.trim(), 10);
  return Number.isFinite(port) ? port : null;
}

function emit(result) {
  if (jsonOutput) {
    console.log(JSON.stringify(result));
    return;
  }
  const { status, hours, expiresAt, rows } = result;
  for (const row of rows || []) {
    console.log(`${row.name}: ${row.session ? '会话 Cookie（关浏览器即失效）' : `剩余 ${row.hours.toFixed(1)} 小时（约 ${(row.hours / 24).toFixed(1)} 天）`}`);
  }
  console.log(`session-expiry-status=${status}${Number.isFinite(hours) ? ` hours=${hours.toFixed(1)}` : ''}`);
  if (expiresAt) console.log(`观测到的最早 Cookie 到期时间: ${expiresAt}`);
  if (status === 'expiring') console.log(`⚠️ 登录态剩余不足 ${thresholdHours} 小时，请尽快在专用 Baoyu Profile 窗口扫码。`);
  else if (status === 'ok') console.log('本次测得的到期时间高于提醒阈值。');
  else if (status === 'needs-qr') console.log('未观察到有效期限，请用 --keepalive 核对后台首页。');
  else console.log('无法确认剩余时间，请用 --keepalive 核对后台首页。');
}

export function expiryStatus(rows, threshold) {
  if (!rows.length) return { status: 'needs-qr', hours: null, code: 5 };
  const hours = Math.min(...rows.filter(r => !r.session).map(r => r.hours));
  if (!Number.isFinite(hours)) return { status: 'unknown', hours: null, code: 4 };
  if (hours <= 0) return { status: 'needs-qr', hours, code: 5 };
  if (hours < threshold) return { status: 'expiring', hours, code: 3 };
  return { status: 'ok', hours, code: 0 };
}

async function measure() {
  const port = findDebugPort();
  if (!port) throw new Error('未找到专用浏览器端口');
  const response = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(8_000) });
  if (!response.ok) throw new Error('无法读取专用浏览器版本');
  const version = await response.json();
  const endpoint = new URL(version.webSocketDebuggerUrl);
  if (endpoint.protocol !== 'ws:' || !['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname) || Number(endpoint.port) !== port) {
    throw new Error('专用浏览器返回了非本机调试地址');
  }
  const ws = new WebSocket(endpoint);
  try {
    const cookies = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('专用浏览器无响应')), 8_000);
      const fail = () => { clearTimeout(timer); reject(new Error('调试连接中断')); };
      ws.addEventListener('error', fail, { once: true });
      ws.addEventListener('close', fail, { once: true });
      ws.addEventListener('open', () => ws.send(JSON.stringify({ id: 1, method: 'Storage.getCookies' })), { once: true });
      ws.addEventListener('message', event => {
        try {
          const message = JSON.parse(event.data);
          if (message.id !== 1) return;
          if (!Array.isArray(message.result?.cookies)) return fail();
          clearTimeout(timer);
          resolve(message.result.cookies);
        } catch { fail(); }
      });
    });
    const now = Date.now() / 1000;
    const names = new Set(['slave_sid', 'data_ticket', 'bizuin', 'slave_bizuin', 'data_bizuin']);
    const rows = cookies.filter(c => /(?:^|\.)weixin\.qq\.com$/i.test(c.domain) && names.has(c.name))
      .map(c => ({ name: c.name, hours: (c.expires - now) / 3600, session: c.session }));
    const result = expiryStatus(rows, thresholdHours);
    const expiresAt = result.hours === null ? null : new Date((now + result.hours * 3600) * 1000).toISOString();
    emit({ status: result.status, hours: result.hours, expiresAt, rows });
    return result.code;
  } finally {
    ws.close();
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    process.exitCode = await measure();
  } catch {
    emit({ status: 'unknown', hours: null, expiresAt: null, rows: [] });
    process.exitCode = 4;
  }
}
