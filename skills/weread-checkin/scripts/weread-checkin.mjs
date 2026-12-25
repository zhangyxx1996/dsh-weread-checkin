#!/usr/bin/env node
/**
 * weread-checkin — 可移植的微信读书每日打卡脚本（零 npm 依赖，Node.js >= 20）。
 *
 * 与 DSH 插件 dsh-weread-checkin 共用同一套上报/签名/验签逻辑：
 *   每 30 秒向 https://weread.qq.com/web/book/read 上报一次阅读时长；
 *   用官方 API Key 读取 /readdata/detail（mode=weekly）的今日秒数做前后比对。
 *
 * 默认凭据位置：~/.weread-checkin/credentials.json
 * 也兼容读取已配置过的 DSH 插件凭据：~/.dsh/weread-credentials.json
 *
 * 本文件不依赖 DSH、不依赖任何第三方包；可被任何能执行 Node.js 的 Agent 调用。
 */
import { createHash, randomInt } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const SKILL_SCRIPT_VERSION = '1.0.0';
export const SKILL_API_VERSION = '1.0.3';

export const READ_URL = 'https://weread.qq.com/web/book/read';
export const RENEW_URL = 'https://weread.qq.com/web/login/renewal';
export const FIX_SYNCKEY_URL = 'https://weread.qq.com/web/book/chapterInfos';
export const GATEWAY = 'https://i.weread.qq.com/api/agent/gateway';
export const KEY = '3c5c8717f3daf09iop3423zafeqoi';

/** 内置上报模板（与 DSH 插件一致；普通用户无需抓包）。 */
export const DEFAULT_BASE = Object.freeze({
  appId: 'wb182564874603h266381671',
  b: 'ce032b305a9bc1ce0b0dd2a',
  c: '7f632b502707f6ffaa6bf2e',
  ci: 27,
  co: 389,
  sm: '19聚会《三体》网友的聚会地点是一处僻静',
  pr: 74,
  ps: '4ee326507a65a465g015fae',
  pc: 'aab32e207a65a466g010615',
});

const AUTH_ERROR_CODES = new Set([-2012, -2013]);
const SYNCKEY_REPAIR_LIMIT = 3;
const SYNCKEY_REPAIR_DELAY_MS = 5000;
const REQUEST_TIMEOUT_MS = 30000;
const RENEW_TIMEOUT_MS = 20000;
const RENEW_BODY = Object.freeze({ rq: '%2Fweb%2Fbook%2Fread', ql: true });
const RENEW_FALLBACK_BODY = Object.freeze({ rq: '%2Fweb%2Fbook%2Fread' });
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0';

const REPORT_INTERVAL_MS = 30000;
const REPORT_SECONDS = 30;
const DEFAULTS = Object.freeze({ goalMinutes: 10, perRunMinutes: 10 });

export class UsageError extends Error {}

// ───────────────────────── 签名与上报协议（与插件 weread-api.js 等价） ─────────────────────────

function shiftLeft32(value, bits) {
  return (value * 2 ** bits) >>> 0;
}

function quoteStrict(value) {
  return encodeURIComponent(String(value)).replace(
    /[!'()*]/g,
    (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase(),
  );
}

export function encodeData(data) {
  return Object.keys(data)
    .sort()
    .map((k) => `${k}=${quoteStrict(data[k])}`)
    .join('&');
}

export function calHash(input) {
  let a = 0x15051505;
  let b = 0x15051505;
  const len = input.length;
  let i = len - 1;
  while (i > 0) {
    a = 0x7fffffff & (a ^ shiftLeft32(input.charCodeAt(i), (len - i) % 30));
    b = 0x7fffffff & (b ^ shiftLeft32(input.charCodeAt(i - 1), i % 30));
    i -= 2;
  }
  return (a + b).toString(16).toLowerCase();
}

export function buildReadData(base, lastTimeSec, nowSec = Math.floor(Date.now() / 1000)) {
  const d = { ...base };
  delete d.s;
  d.ct = nowSec;
  d.rt = Math.max(1, nowSec - lastTimeSec);
  d.ts = nowSec * 1000 + randomInt(0, 1000);
  d.rn = randomInt(0, 1000);
  d.sg = createHash('sha256').update(`${d.ts}${d.rn}${KEY}`).digest('hex');
  d.s = calHash(encodeData(d));
  return d;
}

function cookieHeader(cookies) {
  return Object.entries(cookies)
    .filter(([, value]) => value !== undefined && value !== null && value !== '')
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
}

function extractSkey(setCookies = []) {
  for (const line of setCookies) {
    const m = /wr_skey=([^;]+)/.exec(String(line));
    if (m && m[1]) return m[1].slice(0, 8);
  }
  return null;
}

/**
 * POST JSON。返回 { status, json, text, setCookies }。
 * fetchImpl 可注入（测试用）；signal 可中断。
 */
export async function fetchJson(url, body, headers, timeoutMs, { signal, fetchImpl = fetch } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onAbort = () => controller.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const text = await res.text();
    let json = null;
    if (text) {
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }
    }
    let setCookies = [];
    try {
      if (typeof res.headers?.getSetCookie === 'function') {
        setCookies = res.headers.getSetCookie();
      } else {
        const raw = typeof res.headers?.get === 'function' ? res.headers.get('set-cookie') : null;
        if (raw) setCookies = [raw];
      }
    } catch {
      setCookies = [];
    }
    return { status: res.status, json, text: text ?? '', setCookies };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

function postJson(url, body, cookies, timeoutMs, opts = {}) {
  return fetchJson(
    url,
    body,
    {
      'content-type': 'application/json;charset=UTF-8',
      accept: 'application/json, text/plain, */*',
      origin: 'https://weread.qq.com',
      referer: 'https://weread.qq.com/web/reader/',
      'user-agent': UA,
      cookie: cookieHeader(cookies),
    },
    timeoutMs,
    opts,
  );
}

async function refreshSkey(jar, fetchImpl = fetch, signal) {
  for (const body of [RENEW_BODY, RENEW_FALLBACK_BODY]) {
    try {
      const res = await postJson(RENEW_URL, body, jar, RENEW_TIMEOUT_MS, { signal, fetchImpl });
      const skey = extractSkey(res.setCookies);
      if (skey) return skey;
    } catch {
      // 尝试下一个续期请求体
    }
  }
  return null;
}

async function fixSynckey(jar, fetchImpl = fetch, signal) {
  return postJson(FIX_SYNCKEY_URL, { bookIds: ['3300060341'] }, jar, REQUEST_TIMEOUT_MS, {
    signal,
    fetchImpl,
  });
}

/** 可被 AbortSignal 中断的 sleep。 */
export function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(Object.assign(new Error('已中断'), { name: 'AbortError' }));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(Object.assign(new Error('已中断'), { name: 'AbortError' }));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * 上报阅读时长循环（等价于插件 runReading）。
 * @param {object} args
 * @param {object} args.base 请求体模板
 * @param {object} args.cookies Cookie 键值对（至少含 wr_skey）
 * @param {number} args.times 上报次数
 * @param {number} [args.intervalMs=30000] 每次成功上报后的间隔
 * @param {(skey:string)=>void} [args.onSkey] 自动续期后的写回回调
 * @param {(done:number,total:number)=>void} [args.onProgress]
 * @param {AbortSignal} [args.signal]
 * @param {typeof fetch} [args.fetchImpl]
 */
export async function runReading({
  base,
  cookies,
  times,
  intervalMs = REPORT_INTERVAL_MS,
  repairDelayMs = SYNCKEY_REPAIR_DELAY_MS,
  onSkey,
  onProgress,
  signal,
  fetchImpl = fetch,
}) {
  const jar = { ...cookies };
  let lastTime = Math.floor(Date.now() / 1000) - 30;
  let done = 0;
  let repairs = 0;
  let skeyRefreshes = 0;
  const errors = [];

  for (let index = 1; index <= times; index++) {
    if (signal?.aborted) break;
    const nowSec = Math.floor(Date.now() / 1000);
    let res;
    try {
      res = await postJson(READ_URL, buildReadData(base, lastTime, nowSec), jar, REQUEST_TIMEOUT_MS, {
        signal,
        fetchImpl,
      });
    } catch (err) {
      if (signal?.aborted) break;
      errors.push(`第 ${index} 次请求失败：${err.message}`);
      break;
    }
    const body = res.json;
    if (body && body.succ !== undefined) {
      if (body.synckey !== null && body.synckey !== undefined) {
        repairs = 0;
        lastTime = Math.floor(Date.now() / 1000);
        done = index;
        onProgress?.(done, times);
        if (index < times) {
          try {
            await sleep(intervalMs, signal);
          } catch {
            break;
          }
        }
      } else {
        repairs++;
        if (repairs > SYNCKEY_REPAIR_LIMIT) {
          errors.push(`连续 ${SYNCKEY_REPAIR_LIMIT} 次未恢复 synckey，已中止`);
          break;
        }
        try {
          await fixSynckey(jar, fetchImpl, signal);
        } catch {
          // 修复失败交给下一次重试处理
        }
        try {
          await sleep(repairDelayMs, signal);
        } catch {
          break;
        }
        index--;
      }
    } else {
      const code = body?.errCode;
      if (res.status === 401 || AUTH_ERROR_CODES.has(code)) {
        const skey = await refreshSkey(jar, fetchImpl, signal);
        if (skey) {
          jar.wr_skey = skey;
          skeyRefreshes++;
          onSkey?.(skey);
          index--;
          continue;
        }
        if (signal?.aborted) break;
        errors.push(`Cookie 已失效（errCode=${code ?? '无'}），需要重新抓取`);
        break;
      }
      const message = body?.errMsg || body?.errmsg || res.text || '';
      errors.push(`第 ${index} 次被拒绝：errCode=${code ?? '无'} ${message}`.trim());
      break;
    }
  }

  return {
    done,
    requested: times,
    minutes: Math.round(((done * REPORT_SECONDS) / 60) * 10) / 10,
    skeyRefreshes,
    errors,
    skey: jar.wr_skey,
  };
}

// ───────────────────────── 官方统计（等价于插件 weread-verify.js readSnapshot） ─────────────────────────

export function ymdLocal(d = new Date()) {
  return { year: d.getFullYear(), month: d.getMonth() + 1, day: d.getDate() };
}

/** 本地当天 0 点的 epoch 秒字符串（必须用本地时区，不能用 toISOString 的 UTC 日期）。 */
export function todayKey(now = new Date()) {
  const { year, month, day } = ymdLocal(now);
  return String(Math.floor(new Date(year, month - 1, day, 0, 0, 0, 0).getTime() / 1000));
}

async function callGateway(apiKey, body, signal, fetchImpl = fetch) {
  return fetchJson(
    GATEWAY,
    { ...body, skill_version: SKILL_API_VERSION },
    { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
    REQUEST_TIMEOUT_MS,
    { signal, fetchImpl },
  );
}

/**
 * 读取官方当日阅读统计。
 * 成功返回 { ok:true, todaySec, readDays, totalReadTime, upgradeHint }；
 * 失败返回 { ok:false, reason }。
 */
export async function readSnapshot(apiKey, signal, fetchImpl = fetch) {
  const key = typeof apiKey === 'string' ? apiKey.trim() : '';
  if (!key) return { ok: false, reason: '未配置 WEREAD_API_KEY，无法验证' };
  let r;
  try {
    r = await callGateway(
      key,
      { api_name: '/readdata/detail', mode: 'weekly' },
      signal,
      fetchImpl,
    );
  } catch (err) {
    return { ok: false, reason: signal?.aborted ? '已中断' : `读取官方统计失败：${err.message}` };
  }
  const j = r.json;
  if (!j || (j.errcode !== undefined && j.errcode !== 0)) {
    return { ok: false, reason: j?.errmsg || `HTTP ${r.status}` };
  }
  const bucket = j.readTimes ?? {};
  const k = todayKey();
  return {
    ok: true,
    todaySec: bucket[k] === undefined ? 0 : bucket[k],
    readDays: j.readDays ?? null,
    totalReadTime: j.totalReadTime ?? null,
    upgradeHint: j.upgrade_info?.latest_version ?? null,
  };
}

// ───────────────────────── Cookie / cURL / 凭据解析 ─────────────────────────

export function parseCookie(raw) {
  const out = {};
  for (const part of String(raw).split(';')) {
    const i = part.indexOf('=');
    if (i === -1) continue;
    const k = part.slice(0, i).trim();
    if (k) out[k] = part.slice(i + 1).trim();
  }
  return out;
}

function parseLooseData(raw) {
  // 只接受 JSON 对象作为请求体模板；解析失败返回 null（回退到内置模板）。
  for (const m of [
    /--data-raw\s+'([^']+)'/,
    /--data-raw\s+"([^"]+)"/,
    /(?:-d|--data(?:-binary)?)\s+'([^']+)'/,
    /(?:-d|--data(?:-binary)?)\s+"([^"]+)"/,
  ]) {
    const hit = m.exec(raw);
    if (!hit) continue;
    try {
      const parsed = JSON.parse(hit[1]);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch {
      // 尝试下一个匹配
    }
  }
  return null;
}

/** 解析浏览器 "Copy as cURL (bash)" 文本，返回 { cookies, base }。 */
export function parseCurl(raw) {
  const text = String(raw);
  const patterns = [
    /-H\s+'[Cc]ookie:\s*([^']+)'/,
    /-H\s+"[Cc]ookie:\s*([^"]+)"/,
    /-b\s+'([^']+)'/,
    /-b\s+"([^"]+)"/,
  ];
  let cookieRaw = null;
  for (const re of patterns) {
    const m = re.exec(text);
    if (m) {
      cookieRaw = m[1];
      break;
    }
  }
  const cookies = cookieRaw ? parseCookie(cookieRaw) : {};
  const base = parseLooseData(text);
  return { cookies, base };
}

function looksLikeCurl(raw) {
  return /(?:^|\s)curl(?:\.exe)?\s/i.test(raw) || /--data-raw/i.test(raw) || /-H\s/i.test(raw);
}

function readJsonFile(file) {
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (err) {
    throw new UsageError(`无法读取凭据文件：${file}（${err.message}）`);
  }
  try {
    return JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch (err) {
    throw new UsageError(`凭据文件不是合法 JSON：${file}（${err.message}）`);
  }
}

/** 列出凭据候选文件及来源（按优先级排序）。 */
export function credentialCandidates({ env = process.env, home = homedir() } = {}) {
  const list = [];
  const appDir = env.WEREAD_CHECKIN_HOME || path.join(home, '.weread-checkin');
  list.push({ file: path.join(appDir, 'credentials.json'), source: 'portable' });

  const dshHome = env.DSH_HOME || path.join(home, '.dsh');
  if (env.DSH_PROFILE_DIR) {
    list.push({ file: path.join(env.DSH_PROFILE_DIR, 'weread-credentials.json'), source: 'dsh-profile' });
  }
  list.push({ file: path.join(dshHome, 'weread-credentials.json'), source: 'dsh-home' });

  const profilesDir = path.join(dshHome, 'profiles');
  try {
    const found = [];
    for (const entry of readdirSync(profilesDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const file = path.join(profilesDir, entry.name, 'weread-credentials.json');
      try {
        if (existsSync(file)) found.push({ file, mtime: statSync(file).mtimeMs });
      } catch {
        // 忽略不可读的目录
      }
    }
    found.sort((a, b) => b.mtime - a.mtime);
    for (const item of found) list.push({ file: item.file, source: 'dsh-profile' });
  } catch {
    // 没有 DSH profiles 目录时忽略
  }

  const seen = new Set();
  return list.filter((item) => {
    const key = path.resolve(item.file);
    const dedupeKey = process.platform === 'win32' ? key.toLowerCase() : key;
    if (seen.has(dedupeKey)) return false;
    seen.add(dedupeKey);
    return true;
  });
}

export function parseArgs(argv) {
  const opts = {
    force: false,
    status: false,
    dryRun: false,
    json: false,
    help: false,
    version: false,
    minutes: null,
    goalMinutes: null,
    credentials: null,
  };
  const takeNumber = (value, flag, { min, max }) => {
    const n = Number(String(value).trim());
    if (!Number.isFinite(n) || n < min || n > max) {
      throw new UsageError(`${flag} 需要 ${min} 到 ${max} 之间的数字，收到：${value}`);
    }
    return n;
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    let flag = arg;
    let inline = null;
    if (arg.startsWith('--') && arg.includes('=')) {
      flag = arg.slice(0, arg.indexOf('='));
      inline = arg.slice(arg.indexOf('=') + 1);
    }
    const takeValue = () => {
      if (inline !== null) return inline;
      const v = argv[++i];
      if (v === undefined) throw new UsageError(`选项 ${flag} 需要一个值`);
      return v;
    };
    switch (flag) {
      case '--minutes':
        opts.minutes = takeNumber(takeValue(), '--minutes', { min: 0.5, max: 1440 });
        break;
      case '--goal':
        opts.goalMinutes = takeNumber(takeValue(), '--goal', { min: 1, max: 1440 });
        break;
      case '--force':
        opts.force = true;
        break;
      case '--status':
        opts.status = true;
        break;
      case '--dry-run':
        opts.dryRun = true;
        break;
      case '--json':
        opts.json = true;
        break;
      case '--credentials':
        opts.credentials = takeValue();
        break;
      case '--help':
      case '-h':
        opts.help = true;
        break;
      case '--version':
      case '-V':
        opts.version = true;
        break;
      default:
        throw new UsageError(`未知选项：${arg}`);
    }
  }
  return opts;
}

function envNumber(env, name) {
  const raw = env[name];
  if (raw === undefined || String(raw).trim() === '') return null;
  const n = Number(String(raw).trim());
  if (!Number.isFinite(n)) throw new UsageError(`环境变量 ${name} 不是数字：${raw}`);
  return n;
}

/**
 * 读取并合并凭据/配置。优先级：
 *   --credentials > WEREAD_CREDENTIALS > ~/.weread-checkin/credentials.json > DSH 凭据文件；
 *   同名字段：文件优先，环境变量（WEREAD_COOKIE / WEREAD_API_KEY）兜底；
 *   CLI 的 --goal / --minutes（显式时长）优先于配置。
 */
export function loadConfiguration({ opts, env = process.env, home = homedir() }) {
  const appDir = env.WEREAD_CHECKIN_HOME || path.join(home, '.weread-checkin');
  const stateFile = path.join(appDir, 'state.json');

  let chosen = null;
  const explicit = opts.credentials || env.WEREAD_CREDENTIALS || null;
  if (explicit) {
    const file = path.resolve(explicit);
    if (!existsSync(file)) throw new UsageError(`找不到凭据文件：${file}`);
    chosen = { file, source: 'explicit' };
  } else {
    chosen = credentialCandidates({ env, home }).find((item) => existsSync(item.file)) || null;
  }

  let stored = {};
  if (chosen) {
    stored = readJsonFile(chosen.file);
    if (!stored || typeof stored !== 'object' || Array.isArray(stored)) {
      throw new UsageError(`凭据文件格式不正确（应为 JSON 对象）：${chosen.file}`);
    }
  }

  const rawCookie =
    (typeof stored.cookie === 'string' && stored.cookie.trim()) ||
    (env.WEREAD_COOKIE && String(env.WEREAD_COOKIE).trim()) ||
    '';
  if (!rawCookie) {
    throw new UsageError(
      [
        '未找到微信读书凭据。请任选一种方式：',
        '1) 新建 ~/.weread-checkin/credentials.json，写入 {"cookie":"<完整 Cookie 或 Copy as cURL (bash) 的整段内容>","apiKey":"wrk-..."}（apiKey 可选）；',
        '2) 已配置 DSH 插件的话可直接复用其凭据文件（脚本会自动查找）；',
        '3) 仅本次使用可设置环境变量 WEREAD_COOKIE（以及可选的 WEREAD_API_KEY）。',
        '注意：Cookie 与 API Key 都是本机私密凭据，不要发到聊天、日志或仓库里。',
      ].join('\n'),
    );
  }

  let jar;
  let base = null;
  if (looksLikeCurl(rawCookie)) {
    const parsed = parseCurl(rawCookie);
    jar = parsed.cookies;
    base = parsed.base;
  } else {
    jar = parseCookie(rawCookie);
  }
  if (!jar.wr_skey) {
    throw new UsageError(
      'Cookie 中缺少 wr_skey。请确认粘贴的是已登录微信读书网页版的完整 Cookie（或整段 Copy as cURL (bash)）。',
    );
  }

  const storedBase =
    stored.base && typeof stored.base === 'object' && !Array.isArray(stored.base) && Object.keys(stored.base).length > 0
      ? stored.base
      : null;
  const effectiveBase = storedBase || base || { ...DEFAULT_BASE };

  let apiKey =
    (typeof stored.apiKey === 'string' && stored.apiKey.trim()) ||
    (env.WEREAD_API_KEY && String(env.WEREAD_API_KEY).trim()) ||
    null;
  if (apiKey && !/^wrk-/.test(apiKey)) {
    throw new UsageError('API Key 格式不正确：应以 wrk- 开头（如不需要验证/查询状态，请从凭据文件或环境变量中移除该项）。');
  }

  let goalMinutes = opts.goalMinutes;
  if (goalMinutes === null) {
    goalMinutes =
      envNumber(env, 'WEREAD_GOAL_MINUTES') ??
      (Number.isFinite(Number(stored.goalMinutes)) && stored.goalMinutes !== undefined && stored.goalMinutes !== null
        ? Number(stored.goalMinutes)
        : DEFAULTS.goalMinutes);
  }
  if (!(goalMinutes >= 1 && goalMinutes <= 1440)) {
    throw new UsageError(`每日目标 goalMinutes 需在 1 到 1440 分钟之间，当前为：${goalMinutes}`);
  }

  let perRunMinutes =
    envNumber(env, 'WEREAD_MINUTES') ??
    (Number.isFinite(Number(stored.minutes)) && stored.minutes !== undefined && stored.minutes !== null
      ? Number(stored.minutes)
      : DEFAULTS.perRunMinutes);
  if (!(perRunMinutes >= 0.5 && perRunMinutes <= 1440)) {
    throw new UsageError(`单次上报上限 minutes 需在 0.5 到 1440 分钟之间，当前为：${perRunMinutes}`);
  }

  return {
    opts,
    appDir,
    stateFile,
    credentialFile: chosen?.file ?? null,
    credentialSource: chosen?.source ?? 'env',
    cfg: {
      jar,
      base: effectiveBase,
      apiKey,
      goalMinutes,
      perRunMinutes,
    },
  };
}

// ───────────────────────── 状态与打卡编排 ─────────────────────────

export function loadState(file) {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    if (parsed && typeof parsed === 'object' && typeof parsed.skey === 'string' && parsed.skey) {
      return { skey: parsed.skey };
    }
  } catch {
    // 没有状态文件或损坏时从空白状态开始
  }
  return {};
}

export function saveState(file, state) {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  const clean = typeof state?.skey === 'string' && state.skey ? { skey: state.skey } : {};
  writeFileSync(tmp, `${JSON.stringify(clean, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  renameSync(tmp, file);
}

/**
 * 计算本轮计划分钟数（等价于插件 checkin 的差额策略）：
 *  - 显式 --minutes：直接使用该分钟数，忽略每日目标；
 *  - --force：忽略今日已达标，跑一轮 perRunMinutes；
 *  - 默认：有官方统计时只补差额（向上取整到 0.5 分钟，封顶 perRunMinutes），已达标则跳过；
 *  - 没有官方统计时按 perRunMinutes 上报。
 */
export function planMinutes({ explicitMinutes = null, force = false, goalSec, beforeOk, todayBeforeSec, perRunMinutes }) {
  if (explicitMinutes !== null && explicitMinutes !== undefined) {
    return { mode: 'explicit', targetMinutes: explicitMinutes };
  }
  if (force) return { mode: 'force', targetMinutes: perRunMinutes };
  if (beforeOk && todayBeforeSec >= goalSec) {
    return { mode: 'already', targetMinutes: 0 };
  }
  if (beforeOk) {
    const remainSec = goalSec - todayBeforeSec;
    const remainMin = Math.ceil((remainSec / 60) * 2) / 2;
    return { mode: 'topup', targetMinutes: Math.max(0.5, Math.min(perRunMinutes, remainMin)) };
  }
  return { mode: 'default', targetMinutes: perRunMinutes };
}

function minutesToTimes(minutes) {
  return Math.max(1, Math.round((minutes * 60) / REPORT_SECONDS));
}

/**
 * 核心打卡流程。所有网络访问可通过 fetchImpl 注入。
 * @param {object} args
 * @param {object} args.jar
 * @param {object} args.base
 * @param {string|null} [args.apiKey]
 * @param {number} [args.goalMinutes=10]
 * @param {number} [args.perRunMinutes=10]
 * @param {number|null} [args.explicitMinutes]
 * @param {boolean} [args.force]
 * @param {boolean} [args.dryRun]
 * @param {object} [args.state]
 * @param {(state:object)=>void} [args.saveState]
 * @param {AbortSignal} [args.signal]
 * @param {typeof fetch} [args.fetchImpl]
 * @param {number} [args.intervalMs] 仅测试用：覆盖 30 秒上报间隔
 * @param {number} [args.verifyDelayMs] 仅测试用：覆盖 5 秒验证重试间隔
 * @param {number} [args.verifyAttempts] 仅测试用：覆盖 4 次验证尝试
 */
export async function runCheckin({
  jar,
  base,
  apiKey = null,
  goalMinutes = DEFAULTS.goalMinutes,
  perRunMinutes = DEFAULTS.perRunMinutes,
  explicitMinutes = null,
  force = false,
  dryRun = false,
  state = {},
  saveState: persistState = null,
  signal,
  fetchImpl = fetch,
  intervalMs = REPORT_INTERVAL_MS,
  verifyDelayMs = 5000,
  verifyAttempts = 4,
  onProgress,
}) {
  const goalSec = Math.round(goalMinutes * 60);
  const apiKeyUsable = typeof apiKey === 'string' && apiKey.trim().length > 0;
  const before = apiKeyUsable
    ? await readSnapshot(apiKey, signal, fetchImpl).catch((err) => ({ ok: false, reason: err.message }))
    : null;
  const beforeOk = !!before?.ok;
  const todayBeforeSec = beforeOk ? before.todaySec : 0;
  const plan = planMinutes({ explicitMinutes, force, goalSec, beforeOk, todayBeforeSec, perRunMinutes });
  const warnings = [];
  if (!apiKeyUsable) warnings.push('未配置官方 API Key：无法读取今日进度，也无法在完成后验证时长是否计入。');
  else if (!beforeOk) warnings.push(`读取官方统计失败：${before?.reason || '未知原因'}`);

  if (plan.mode === 'already' || dryRun) {
    const already = plan.mode === 'already';
    const targetMinutes = already ? 0 : plan.targetMinutes;
    return {
      ok: true,
      mode: dryRun ? 'dry-run' : 'already',
      dryRun,
      alreadyDone: already,
      done: 0,
      plannedReports: already ? 0 : minutesToTimes(targetMinutes),
      minutes: 0,
      targetMinutes,
      beforeSec: beforeOk ? todayBeforeSec : null,
      todaySec: beforeOk ? todayBeforeSec : null,
      dToday: already ? 0 : null,
      goalMinutes,
      goalReached: beforeOk ? todayBeforeSec >= goalSec : null,
      readDays: beforeOk ? (before.readDays ?? null) : null,
      verified: already,
      skeyRefreshes: 0,
      stopped: false,
      warnings,
      errors: [],
      reason: already
        ? `今日已读 ${Math.floor(todayBeforeSec / 60)} 分钟，已达目标 ${goalMinutes} 分钟，无需再补`
        : undefined,
    };
  }

  const times = minutesToTimes(plan.targetMinutes);
  const stateSaveWarnings = [];
  const result = await runReading({
    base,
    cookies: jar,
    times,
    intervalMs,
    onSkey: (skey) => {
      if (!state || typeof state !== 'object') return;
      state.skey = skey;
      if (persistState) {
        try {
          persistState(state);
        } catch (err) {
          stateSaveWarnings.push(`自动续期后的 skey 未能写入状态文件：${err.message}`);
        }
      }
    },
    onProgress,
    signal,
    fetchImpl,
  });
  warnings.push(...stateSaveWarnings);
  const stopped = !!signal?.aborted;

  let after = null;
  let dToday = null;
  if (beforeOk) {
    for (let i = 0; i < verifyAttempts; i++) {
      if (signal?.aborted) break;
      if (i > 0) {
        try {
          await sleep(verifyDelayMs, signal);
        } catch {
          break;
        }
      }
      if (signal?.aborted) break;
      after = await readSnapshot(apiKey, signal, fetchImpl).catch((err) => ({ ok: false, reason: err.message }));
      if (after?.ok) break;
    }
    if (after?.ok) dToday = after.todaySec - before.todaySec;
    else if (!signal?.aborted) {
      warnings.push(`上报后读取官方统计失败：${after?.reason || '未知原因'}，无法验证时长是否计入`);
    }
  }

  const ok =
    dToday !== null ? dToday > 0 : result.errors.length === 0 && result.done > 0;
  const verified = dToday !== null;
  const todaySec = after?.ok ? after.todaySec : null;
  const goalReached = todaySec !== null ? todaySec >= goalSec : null;

  let reason = null;
  if (ok && !verified) {
    reason = apiKeyUsable ? '未取到官方统计，无法验证' : '未配置 WEREAD_API_KEY，未验证时长是否计入';
  } else if (!ok) {
    if (result.errors.length > 0) {
      reason = result.errors[0];
    } else if (dToday !== null && dToday <= 0 && result.done > 0) {
      reason = `打卡未见效：本次 ${result.done} 次上报被接受，但今日阅读时长没有增加（${dToday} 秒）`;
    } else if (stopped) {
      reason = `已中断：完成 ${result.done}/${result.requested} 次上报，未验证是否计入`;
    } else {
      reason = '没有完成任何上报';
    }
  }

  return {
    ok,
    mode: plan.mode,
    dryRun: false,
    alreadyDone: false,
    done: result.done,
    plannedReports: result.requested,
    minutes: result.minutes,
    targetMinutes: plan.targetMinutes,
    beforeSec: beforeOk ? todayBeforeSec : null,
    todaySec,
    dToday,
    goalMinutes,
    goalReached,
    readDays: after?.ok ? (after.readDays ?? null) : null,
    verified,
    skeyRefreshes: result.skeyRefreshes,
    stopped,
    warnings,
    errors: result.errors,
    reason: reason ?? undefined,
  };
}

// ───────────────────────── CLI 输出 ─────────────────────────

export function formatDuration(sec) {
  const total = Math.max(0, Math.round(Number(sec) || 0));
  const m = Math.floor(total / 60);
  const s = total % 60;
  if (m > 0 && s > 0) return `${m} 分 ${s} 秒`;
  if (m > 0) return `${m} 分钟`;
  return `${s} 秒`;
}

function formatGoalStatus(result) {
  if (result.todaySec === null || result.todaySec === undefined) return '今日进度未知（未配置或未取到官方 API Key）';
  const status = result.goalReached ? '已达标' : '未达标';
  return `今日有效阅读 ${formatDuration(result.todaySec)} / 目标 ${result.goalMinutes} 分钟（${status}）`;
}

export function formatResult(result) {
  const lines = [];
  if (result.mode === 'dry-run') {
    lines.push('微信读书打卡 · 预演（只读，不会上报阅读时长）');
    if (result.beforeSec !== null && result.beforeSec !== undefined) {
      lines.push(`当前今日有效阅读：${formatDuration(result.beforeSec)} / 目标 ${result.goalMinutes} 分钟`);
    }
    if (result.alreadyDone) {
      lines.push(`今日已达标，实际运行时会直接跳过，无需再补。`);
    } else {
      lines.push(
        `如实际运行：计划上报 ${result.plannedReports} 次（约 ${result.targetMinutes} 分钟，每 30 秒一次）`,
      );
    }
    lines.push(...result.warnings.map((w) => `提示：${w}`));
    return lines.join('\n');
  }
  if (result.alreadyDone) {
    lines.push(`今日已达标（目标 ${result.goalMinutes} 分钟），无需再补。`);
    lines.push(`今日有效阅读：${formatDuration(result.todaySec)}。`);
    return lines.join('\n');
  }
  if (result.ok && result.verified) {
    lines.push(
      `微信读书打卡成功：今日阅读时长 +${result.dToday} 秒（累计 ${formatDuration(result.todaySec)}），已用官方接口核对。`,
    );
  } else if (result.ok && !result.verified) {
    lines.push(
      `已上报 ${result.done} 次（约 ${result.minutes} 分钟），但未验证时长是否计入：${result.reason || '缺少官方统计'}。`,
    );
  } else if (result.dToday !== null && result.dToday <= 0 && result.done > 0) {
    lines.push(
      `打卡未见效：本次 ${result.done} 次上报被接受，但今日阅读时长没有增加（${result.dToday} 秒）。`,
    );
  } else {
    lines.push(`打卡失败：${result.reason || '未知错误'}`);
  }
  lines.push(`本轮上报 ${result.done}/${result.plannedReports} 次（约 ${result.minutes} 分钟）。`);
  if (result.goalMinutes) lines.push(formatGoalStatus(result));
  if (result.readDays !== null && result.readDays !== undefined) lines.push(`阅读天数：${result.readDays} 天`);
  if (result.stopped) lines.push('注意：运行被中断（stopped=true）。');
  if (result.skeyRefreshes > 0) lines.push(`Cookie 自动续期 ${result.skeyRefreshes} 次。`);
  for (const w of result.warnings) lines.push(`提示：${w}`);
  if (result.errors.length > 0 && !(result.ok && result.verified)) {
    for (const e of result.errors) lines.push(`错误：${e}`);
  }
  return lines.join('\n');
}

export const HELP = `weread-checkin ${SKILL_SCRIPT_VERSION} — 微信读书每日打卡（便携技能脚本，零第三方依赖，Node.js >= 20）

用法：
  node scripts/weread-checkin.mjs [选项]

选项：
  （无参数）        智能打卡：读取官方今日时长 → 只补到每日目标（默认 10 分钟）→ 完成后验证
  --minutes <N>     显式上报 N 分钟（忽略每日目标和差额；0.5–1440）
  --force           忽略“今日已达标”，强制再跑一轮默认时长
  --goal <N>        本次每日目标分钟数（默认读配置，否则 10）
  --status          只读查询官方今日阅读时长 / 阅读天数（需要官方 API Key）
  --dry-run         预演：只校验凭据并显示将上报多少次，不实际上报
  --json            以机器可读 JSON 输出（Agent 建议使用）
  --credentials <路径>  使用指定的凭据 JSON 文件
  -h, --help        显示本帮助
  -V, --version     显示版本号

凭据（不要提交到仓库或发到聊天）：
  默认读取 ~/.weread-checkin/credentials.json：
    {"cookie":"wr_skey=...; wr_vid=...; wr_rt=...; ...","apiKey":"wrk-..."}
  cookie 可以是完整 Cookie 字符串，也可以整段粘贴浏览器 Copy as cURL (bash)。
  apiKey 可选但强烈建议：没有它无法读取今日进度（按默认单次时长上报）、无法验证是否计入。
  也可以设置 WEREAD_COOKIE / WEREAD_API_KEY 作为兜底，或用 WEREAD_CHECKIN_HOME 改变数据目录。
  已配置 DSH 插件时，脚本会自动复用其 ~/.dsh 下的 weread-credentials.json。

示例：
  node scripts/weread-checkin.mjs --status --json
  node scripts/weread-checkin.mjs --json
  node scripts/weread-checkin.mjs --minutes 5 --json
  node scripts/weread-checkin.mjs --force --goal 15 --json

退出码：
  0  成功：已达标无需补 / 上报完成（是否验证生效请看 JSON 的 verified 与 dToday）/ 预演或状态读取成功
  1  打卡失败或官方统计读取失败
  2  参数、凭据配置错误

注意：默认一轮 10 分钟需要约 10 分钟才能跑完。Agent 调用时请把命令超时设为
至少 目标分钟数×60 秒 + 120 秒（默认建议 900000 毫秒），或放到后台任务里等待。
`;

function emitFailure(json, stdout, stderr, reason, code) {
  if (json) {
    stdout.write(`${JSON.stringify({ ok: false, reason, errors: [reason] })}\n`);
  } else {
    stderr.write(`微信读书打卡：${reason}\n`);
  }
  return code;
}

export async function runCli({
  argv = process.argv.slice(2),
  env = process.env,
  home = homedir(),
  stdout = process.stdout,
  stderr = process.stderr,
  signal,
  fetchImpl = fetch,
  onProgress,
} = {}) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    return emitFailure(argv.includes('--json'), stdout, stderr, err.message, 2);
  }
  if (opts.help) {
    stdout.write(HELP);
    return 0;
  }
  if (opts.version) {
    stdout.write(`weread-checkin ${SKILL_SCRIPT_VERSION}\n`);
    return 0;
  }

  let loaded;
  try {
    loaded = loadConfiguration({ opts, env, home });
  } catch (err) {
    if (err instanceof UsageError) return emitFailure(opts.json, stdout, stderr, err.message, 2);
    throw err;
  }
  const { cfg, stateFile } = loaded;

  if (opts.status) {
    if (!cfg.apiKey) {
      return emitFailure(
        opts.json,
        stdout,
        stderr,
        '未配置官方 API Key（wrk- 开头，可在微信读书官方 skills 处获取），无法读取阅读统计。',
        2,
      );
    }
    const snap = await readSnapshot(cfg.apiKey, signal, fetchImpl);
    if (!snap.ok) {
      return emitFailure(opts.json, stdout, stderr, `读取官方统计失败：${snap.reason}`, 1);
    }
    const goalSec = Math.round(cfg.goalMinutes * 60);
    const result = {
      ok: true,
      mode: 'status',
      todaySec: snap.todaySec,
      minutes: Math.round((snap.todaySec / 60) * 10) / 10,
      readDays: snap.readDays,
      goalMinutes: cfg.goalMinutes,
      goalReached: snap.todaySec >= goalSec,
      goalRemainingSec: Math.max(0, goalSec - snap.todaySec),
    };
    if (opts.json) {
      stdout.write(`${JSON.stringify(result)}\n`);
    } else {
      const lines = [
        '微信读书阅读状态（官方接口）',
        `今日有效阅读：${formatDuration(snap.todaySec)}（${snap.todaySec} 秒）`,
        `目标：${cfg.goalMinutes} 分钟 · ${result.goalReached ? '已达标' : `还差 ${formatDuration(result.goalRemainingSec)}`}`,
      ];
      if (snap.readDays !== null && snap.readDays !== undefined) lines.push(`阅读天数：${snap.readDays} 天`);
      stdout.write(`${lines.join('\n')}\n`);
    }
    return 0;
  }

  const state = loadState(stateFile);
  const effectiveJar = state.skey ? { ...cfg.jar, wr_skey: state.skey } : cfg.jar;
  let result;
  try {
    result = await runCheckin({
      jar: effectiveJar,
      base: cfg.base,
      apiKey: cfg.apiKey,
      goalMinutes: cfg.goalMinutes,
      perRunMinutes: cfg.perRunMinutes,
      explicitMinutes: opts.minutes,
      force: opts.force,
      dryRun: opts.dryRun,
      state,
      saveState: (s) => saveState(stateFile, s),
      signal,
      fetchImpl,
      onProgress,
    });
  } catch (err) {
    if (err?.name === 'AbortError') return 1;
    throw err;
  }

  if (opts.json) stdout.write(`${JSON.stringify(result)}\n`);
  else stdout.write(`${formatResult(result)}\n`);
  return result.ok ? 0 : 1;
}

const isEntry =
  process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === pathToFileURL(fileURLToPath(import.meta.url)).href;

if (isEntry) {
  const ac = new AbortController();
  process.on('SIGINT', () => {
    if (!ac.signal.aborted) {
      ac.abort();
      process.stderr.write('\n收到中断信号，正在停止上报…\n');
    }
  });
  process.on('SIGTERM', () => ac.abort());
  runCli({ signal: ac.signal })
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      process.stderr.write(`微信读书打卡异常：${err?.stack || err}\n`);
      process.exitCode = 1;
    });
}
