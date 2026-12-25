// 便携技能脚本的离线回归测试：node --test tests/weread-checkin-skill.test.mjs
// 全部使用注入的假 fetch，不访问真实微信读书接口，也不会真的上报阅读时长。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as pluginApi from '../weread-api.js';
import {
  DEFAULT_BASE,
  FIX_SYNCKEY_URL,
  GATEWAY,
  KEY,
  READ_URL,
  RENEW_URL,
  SKILL_SCRIPT_VERSION,
  UsageError,
  buildReadData,
  calHash,
  encodeData,
  formatDuration,
  loadConfiguration,
  loadState,
  parseArgs,
  parseCookie,
  parseCurl,
  planMinutes,
  readSnapshot,
  runCheckin,
  runCli,
  runReading,
  saveState,
  todayKey,
} from '../skills/weread-checkin/scripts/weread-checkin.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SKILL_DIR = path.join(ROOT, 'skills', 'weread-checkin');

function makeResponse(json, { status = 200, setCookies = [] } = {}) {
  return {
    status,
    headers: {
      getSetCookie: () => setCookies,
      get: (name) => (String(name).toLowerCase() === 'set-cookie' ? setCookies.join(', ') : null),
    },
    text: async () => (typeof json === 'string' ? json : JSON.stringify(json)),
  };
}

function tempHome(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'weread-skill-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeCreds(dir, data, sub = '.weread-checkin', name = 'credentials.json') {
  const parent = path.join(dir, sub);
  mkdirSync(parent, { recursive: true });
  const file = path.join(parent, name);
  writeFileSync(file, JSON.stringify(data), 'utf8');
  return { parent, file };
}

function gatewayBody(todaySec, extra = {}) {
  return { readTimes: { [todayKey()]: todaySec }, readDays: 5, totalReadTime: 12345, ...extra };
}

const TEST_JAR = { wr_skey: 'oldkey123456', wr_vid: '1', wr_rt: 'rt' };

// ───────────────────────── 协议与插件一致性 ─────────────────────────

test('签名、哈希与 DSH 插件原有实现一致', () => {
  assert.equal(KEY, pluginApi.KEY);
  assert.equal(READ_URL, pluginApi.READ_URL);
  assert.equal(RENEW_URL, pluginApi.RENEW_URL);
  assert.equal(FIX_SYNCKEY_URL, pluginApi.FIX_SYNCKEY_URL);
  assert.deepEqual({ ...DEFAULT_BASE }, { ...pluginApi.DEFAULT_BASE });

  const sample = {
    b: 'ce032+abc/def=',
    sm: "19聚会《三体》网友's (test)*!",
    rn: 7,
    ts: 1700000000000,
    rt: 30,
    ct: 1700000030,
  };
  assert.equal(encodeData(sample), pluginApi.encodeData(sample));
  assert.equal(calHash(encodeData(sample)), pluginApi.calHash(pluginApi.encodeData(sample)));

  // 插件产出的签名应能被便携脚本的 calHash/encodeData 复算出来
  const fromPlugin = pluginApi.buildReadData(pluginApi.DEFAULT_BASE, 1700000000, 1700000030);
  const { s: pluginSig, ...pluginRest } = fromPlugin;
  assert.equal(pluginSig, calHash(encodeData(pluginRest)));
  const expectedSg = createHash('sha256').update(`${fromPlugin.ts}${fromPlugin.rn}${pluginApi.KEY}`).digest('hex');
  assert.equal(fromPlugin.sg, expectedSg);

  const ours = buildReadData(DEFAULT_BASE, 1700000000, 1700000030);
  const { s: ourSig, ...ourRest } = ours;
  assert.equal(ours.ct, 1700000030);
  assert.equal(ours.rt, 30);
  assert.equal(ourSig, calHash(encodeData(ourRest)));
  assert.equal(
    ours.sg,
    createHash('sha256').update(`${ours.ts}${ours.rn}${KEY}`).digest('hex'),
  );
  assert.match(ours.sg, /^[0-9a-f]{64}$/);
});

test('parseCookie 保留值里的等号；parseCurl 支持单行/多行 cURL 与请求体模板', () => {
  const jar = parseCookie('foo=bar; wr_skey=abc12345; wr_rt=xxx==; wr_vid=9; empty=');
  assert.equal(jar.foo, 'bar');
  assert.equal(jar.wr_skey, 'abc12345');
  assert.equal(jar.wr_rt, 'xxx==');
  assert.equal(jar.wr_vid, '9');

  const singleLine = `curl 'https://weread.qq.com/web/book/read' -H 'cookie: wr_skey=curlkey12345; wr_vid=2; wr_rt=abc' --data-raw '{"appId":"app-custom","b":"book-custom","ci":1}' --compressed`;
  const parsed1 = parseCurl(singleLine);
  assert.equal(parsed1.cookies.wr_skey, 'curlkey12345');
  assert.equal(parsed1.cookies.wr_vid, '2');
  assert.equal(parsed1.base.appId, 'app-custom');
  assert.equal(parsed1.base.b, 'book-custom');

  const multiLine = [
    "curl 'https://weread.qq.com/web/book/read' \\",
    "  -H 'accept: */*' \\",
    `  -H 'cookie: wr_skey=multikey12345; wr_vid=3' \\`,
    "  -H 'user-agent: Mozilla/5.0' \\",
    "  --data-raw '{\"appId\":\"app-multi\",\"c\":\"chapter\"}' \\",
    '  --compressed',
  ].join('\n');
  const parsed2 = parseCurl(multiLine);
  assert.equal(parsed2.cookies.wr_skey, 'multikey12345');
  assert.equal(parsed2.base.appId, 'app-multi');
  assert.equal(parsed2.base.c, 'chapter');

  const withBinary = `curl "https://weread.qq.com/web/book/read" -H "Cookie: wr_skey=quotedkey123; wr_vid=4" -b 'ignored=1' --data-binary "{\\"appId\\":\\"x\\"}"`;
  // 上面的 JSON 用了转义双引号，解析失败时应回退（base 为 null），但 cookie 必须能取到
  assert.equal(parseCurl(withBinary).cookies.wr_skey, 'quotedkey123');
});

// ───────────────────────── 参数与凭据 ─────────────────────────

test('parseArgs 解析与校验', () => {
  const opts = parseArgs(['--minutes', '5', '--goal=15', '--force', '--json', '--dry-run']);
  assert.equal(opts.minutes, 5);
  assert.equal(opts.goalMinutes, 15);
  assert.equal(opts.force, true);
  assert.equal(opts.json, true);
  assert.equal(opts.dryRun, true);
  assert.equal(parseArgs([]).minutes, null);
  assert.throws(() => parseArgs(['--minutes', 'abc']), UsageError);
  assert.throws(() => parseArgs(['--minutes', '0']), UsageError);
  assert.throws(() => parseArgs(['--goal', '0']), UsageError);
  assert.throws(() => parseArgs(['--minutes']), UsageError);
  assert.throws(() => parseArgs(['--nope']), UsageError);
});

test('凭据优先级：便携文件 > DSH profile；文件字段优先于环境变量；环境变量兜底', (t) => {
  const home = tempHome(t);
  writeCreds(home, {
    cookie: 'wr_skey=filekey12345; wr_vid=7; wr_rt=xyz',
    apiKey: 'wrk-file',
    goalMinutes: 12,
    minutes: 4,
  });
  writeCreds(home, { cookie: 'wr_skey=dshkey12345' }, path.join('.dsh', 'profiles', 'desktop'), 'weread-credentials.json');

  const env = { WEREAD_COOKIE: 'wr_skey=envkey12345; wr_vid=9', WEREAD_API_KEY: 'wrk-env' };
  const loaded = loadConfiguration({ opts: parseArgs([]), env, home });
  assert.equal(loaded.credentialSource, 'portable');
  assert.equal(loaded.cfg.jar.wr_skey, 'filekey12345');
  assert.equal(loaded.cfg.apiKey, 'wrk-file');
  assert.equal(loaded.cfg.goalMinutes, 12);
  assert.equal(loaded.cfg.perRunMinutes, 4);

  const overridden = loadConfiguration({ opts: parseArgs(['--goal', '7']), env, home });
  assert.equal(overridden.cfg.goalMinutes, 7);
  assert.equal(overridden.cfg.perRunMinutes, 4);

  const dshHome = tempHome(t);
  writeCreds(dshHome, { cookie: 'wr_skey=dshkey12345; wr_vid=1', apiKey: 'wrk-dsh' }, path.join('.dsh', 'profiles', 'desktop'), 'weread-credentials.json');
  const fromDsh = loadConfiguration({ opts: parseArgs([]), env: {}, home: dshHome });
  assert.equal(fromDsh.credentialSource, 'dsh-profile');
  assert.equal(fromDsh.cfg.jar.wr_skey, 'dshkey12345');
  assert.equal(fromDsh.cfg.apiKey, 'wrk-dsh');
  assert.ok(fromDsh.stateFile.startsWith(path.join(dshHome, '.weread-checkin')));

  const envOnlyHome = tempHome(t);
  const fromEnv = loadConfiguration({
    opts: parseArgs([]),
    env: {
      WEREAD_COOKIE: 'wr_skey=envkey12345; wr_vid=9',
      WEREAD_API_KEY: 'wrk-env',
      WEREAD_GOAL_MINUTES: '25',
      WEREAD_MINUTES: '3',
    },
    home: envOnlyHome,
  });
  assert.equal(fromEnv.credentialSource, 'env');
  assert.equal(fromEnv.credentialFile, null);
  assert.equal(fromEnv.cfg.jar.wr_skey, 'envkey12345');
  assert.equal(fromEnv.cfg.apiKey, 'wrk-env');
  assert.equal(fromEnv.cfg.goalMinutes, 25);
  assert.equal(fromEnv.cfg.perRunMinutes, 3);
});

test('凭据解析：cURL + 自定义请求体模板、显式 --credentials、错误提示', (t) => {
  const home = tempHome(t);
  const curl =
    `curl 'https://weread.qq.com/web/book/read' -H 'cookie: wr_skey=curlkey12345; wr_vid=2' --data-raw '{"appId":"app-custom","b":"book-custom"}' --compressed`;
  const { file } = writeCreds(home, { cookie: curl });
  const loaded = loadConfiguration({ opts: parseArgs(['--credentials', file]), env: {}, home });
  assert.equal(loaded.credentialSource, 'explicit');
  assert.equal(loaded.cfg.jar.wr_skey, 'curlkey12345');
  assert.equal(loaded.cfg.base.appId, 'app-custom');
  assert.equal(loaded.cfg.base.b, 'book-custom');
  assert.equal(loaded.cfg.apiKey, null);

  assert.throws(
    () => loadConfiguration({ opts: parseArgs(['--credentials', path.join(home, 'missing.json')]), env: {}, home }),
    (err) => err instanceof UsageError && /找不到凭据文件/.test(err.message),
  );
  const emptyHome = tempHome(t);
  assert.throws(
    () => loadConfiguration({ opts: parseArgs([]), env: {}, home: emptyHome }),
    (err) => err instanceof UsageError && /未找到微信读书凭据/.test(err.message),
  );
  assert.throws(
    () => loadConfiguration({ opts: parseArgs([]), env: { WEREAD_COOKIE: 'foo=bar' }, home: emptyHome }),
    (err) => err instanceof UsageError && /缺少 wr_skey/.test(err.message),
  );
  assert.throws(
    () => loadConfiguration({
      opts: parseArgs([]),
      env: { WEREAD_COOKIE: 'wr_skey=abc12345', WEREAD_API_KEY: 'not-a-wrk-key' },
      home: emptyHome,
    }),
    (err) => err instanceof UsageError && /wrk-/.test(err.message),
  );
});

test('状态文件只保存续期后的 skey，不落盘 Cookie/API Key；损坏时复位为空', (t) => {
  const dir = tempHome(t);
  const file = path.join(dir, 'nested', 'state.json');
  assert.deepEqual(loadState(file), {});
  saveState(file, { skey: 'NEWKEY12', cookie: 'wr_skey=secret', apiKey: 'wrk-secret', extra: 'x' });
  assert.deepEqual(loadState(file), { skey: 'NEWKEY12' });
  const raw = readFileSync(file, 'utf8');
  assert.ok(raw.includes('NEWKEY12'));
  assert.ok(!raw.includes('secret'));
  assert.ok(!raw.includes('extra'));
  writeFileSync(file, '{broken', 'utf8');
  assert.deepEqual(loadState(file), {});
});

// ───────────────────────── 官方统计读取 ─────────────────────────

test('readSnapshot 使用官方 gateway、Skill 版本与 Bearer 鉴权，按本地今天取桶', async () => {
  const calls = [];
  const fakeFetch = async (url, init) => {
    calls.push({ url, headers: init.headers, body: JSON.parse(init.body) });
    return makeResponse({
      readTimes: { [todayKey()]: 3697, [todayKey(new Date(Date.now() - 86400000))]: 1 },
      readDays: 5,
      totalReadTime: 99999,
    });
  };
  const snap = await readSnapshot('wrk-test', undefined, fakeFetch);
  assert.equal(snap.ok, true);
  assert.equal(snap.todaySec, 3697);
  assert.equal(snap.readDays, 5);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, GATEWAY);
  assert.equal(calls[0].headers.authorization, 'Bearer wrk-test');
  assert.equal(calls[0].body.api_name, '/readdata/detail');
  assert.equal(calls[0].body.mode, 'weekly');
  assert.equal(calls[0].body.skill_version, '1.0.3');

  let called = false;
  const noKey = await readSnapshot('', undefined, async () => {
    called = true;
    return makeResponse({});
  });
  assert.equal(noKey.ok, false);
  assert.equal(called, false);

  const apiError = await readSnapshot('wrk-test', undefined, async () =>
    makeResponse({ errcode: -1, errmsg: 'mock failed' }),
  );
  assert.deepEqual(apiError, { ok: false, reason: 'mock failed' });

  const emptyDay = await readSnapshot('wrk-test', undefined, async () => makeResponse({ readTimes: {}, readDays: 0 }));
  assert.equal(emptyDay.ok, true);
  assert.equal(emptyDay.todaySec, 0);
});

test('todayKey 用本地零点，formatDuration 输出中文时长', () => {
  const d = new Date(2026, 11, 25, 23, 30, 0);
  const expected = String(Math.floor(new Date(2026, 11, 25, 0, 0, 0, 0).getTime() / 1000));
  assert.equal(todayKey(d), expected);
  assert.equal(formatDuration(300), '5 分钟');
  assert.equal(formatDuration(3697), '61 分 37 秒');
  assert.equal(formatDuration(45), '45 秒');
});

// ───────────────────────── 上报循环 ─────────────────────────

test('runReading 连续上报 3 次：签名自洽、30 秒折算 1.5 分钟、间隔可注入', async () => {
  const readCalls = [];
  const fakeFetch = async (url, init) => {
    readCalls.push({ url, headers: init.headers, body: JSON.parse(init.body) });
    return makeResponse({ succ: 1, synckey: 'sync-1' });
  };
  const progress = [];
  const result = await runReading({
    base: DEFAULT_BASE,
    cookies: TEST_JAR,
    times: 3,
    intervalMs: 1,
    onProgress: (done, total) => progress.push([done, total]),
    fetchImpl: fakeFetch,
  });
  assert.equal(result.done, 3);
  assert.equal(result.requested, 3);
  assert.equal(result.minutes, 1.5);
  assert.deepEqual(result.errors, []);
  assert.equal(result.skeyRefreshes, 0);
  assert.deepEqual(progress, [[1, 3], [2, 3], [3, 3]]);
  assert.equal(readCalls.length, 3);
  for (const call of readCalls) {
    assert.equal(call.url, READ_URL);
    assert.equal(call.headers.cookie, 'wr_skey=oldkey123456; wr_vid=1; wr_rt=rt');
    const { s, ...rest } = call.body;
    assert.equal(s, calHash(encodeData(rest)));
  }
  assert.equal(readCalls[0].body.rt >= 1, true);
});

test('runReading 遇 -2013 自动调 renewal 续期、写回新 skey 后重试成功', async () => {
  let readCount = 0;
  const renewBodies = [];
  const fakeFetch = async (url, init) => {
    const body = JSON.parse(init.body);
    if (url === RENEW_URL) {
      renewBodies.push({ body, cookie: init.headers.cookie });
      return makeResponse({ succ: 1 }, { setCookies: ['wr_skey=NEWKEY123456789; Path=/; HttpOnly'] });
    }
    assert.equal(url, READ_URL);
    readCount++;
    if (readCount === 1) return makeResponse({ errCode: -2013 });
    assert.ok(init.headers.cookie.includes('wr_skey=NEWKEY12'));
    return makeResponse({ succ: 1, synckey: 'ok' });
  };
  const renewed = [];
  const result = await runReading({
    base: DEFAULT_BASE,
    cookies: TEST_JAR,
    times: 1,
    intervalMs: 1,
    onSkey: (skey) => renewed.push(skey),
    fetchImpl: fakeFetch,
  });
  assert.equal(result.done, 1);
  assert.deepEqual(result.errors, []);
  assert.equal(result.skeyRefreshes, 1);
  assert.equal(result.skey, 'NEWKEY12');
  assert.deepEqual(renewed, ['NEWKEY12']);
  assert.equal(renewBodies.length, 1);
  assert.deepEqual(renewBodies[0].body, { rq: '%2Fweb%2Fbook%2Fread', ql: true });
  assert.equal(readCount, 2);
});

test('runReading 续期拿不到新 skey 时报 Cookie 已失效并中止', async () => {
  let renewCalls = 0;
  const fakeFetch = async (url) => {
    if (url === RENEW_URL) {
      renewCalls++;
      return makeResponse({ succ: 0 });
    }
    return makeResponse({ errCode: -2012 });
  };
  const result = await runReading({ base: DEFAULT_BASE, cookies: TEST_JAR, times: 5, intervalMs: 1, fetchImpl: fakeFetch });
  assert.equal(result.done, 0);
  assert.equal(result.skeyRefreshes, 0);
  assert.equal(renewCalls, 2);
  assert.equal(result.errors.length, 1);
  assert.match(result.errors[0], /Cookie 已失效（errCode=-2012）/);
});

test('runReading 缺 synckey 时调 chapterInfos 修复并重试同一次', async () => {
  const calls = [];
  let readCount = 0;
  const fakeFetch = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, body });
    if (url === FIX_SYNCKEY_URL) {
      return makeResponse({ bookIds: ['3300060341'] });
    }
    assert.equal(url, READ_URL);
    readCount++;
    if (readCount === 1) return makeResponse({ succ: 1 });
    return makeResponse({ succ: 1, synckey: 'restored' });
  };
  const result = await runReading({
    base: DEFAULT_BASE,
    cookies: TEST_JAR,
    times: 1,
    intervalMs: 1,
    repairDelayMs: 1,
    fetchImpl: fakeFetch,
  });
  assert.equal(result.done, 1);
  assert.deepEqual(result.errors, []);
  assert.equal(readCount, 2);
  assert.equal(calls.filter((c) => c.url === FIX_SYNCKEY_URL).length, 1);
  assert.deepEqual(calls.find((c) => c.url === FIX_SYNCKEY_URL).body, { bookIds: ['3300060341'] });
});

test('runReading 连续 3 次修复失败后停止；非鉴权拒绝直接报 errCode', async () => {
  let readCount = 0;
  const repairFake = async (url) => {
    if (url === FIX_SYNCKEY_URL) return makeResponse({});
    readCount++;
    return makeResponse({ succ: 1 }); // 永远没有 synckey
  };
  const repaired = await runReading({
    base: DEFAULT_BASE,
    cookies: TEST_JAR,
    times: 1,
    intervalMs: 1,
    repairDelayMs: 1,
    fetchImpl: repairFake,
  });
  assert.equal(repaired.done, 0);
  assert.equal(readCount, 4);
  assert.match(repaired.errors[0], /连续 3 次未恢复 synckey/);

  const rejected = await runReading({
    base: DEFAULT_BASE,
    cookies: TEST_JAR,
    times: 1,
    intervalMs: 1,
    fetchImpl: async () => makeResponse({ errCode: -2001, errMsg: 'mock reject' }),
  });
  assert.equal(rejected.done, 0);
  assert.match(rejected.errors[0], /第 1 次被拒绝：errCode=-2001 mock reject/);
});

// ───────────────────────── 策略与打卡编排 ─────────────────────────

test('planMinutes 差额/封顶/向上取整到 0.5/显式/强制/已达标', () => {
  const base = { goalSec: 600, beforeOk: true, todayBeforeSec: 240, perRunMinutes: 10 };
  assert.deepEqual(planMinutes(base), { mode: 'topup', targetMinutes: 6 });
  assert.deepEqual(planMinutes({ ...base, todayBeforeSec: 100 }), { mode: 'topup', targetMinutes: 8.5 });
  assert.deepEqual(planMinutes({ ...base, todayBeforeSec: 590 }), { mode: 'topup', targetMinutes: 0.5 });
  assert.deepEqual(planMinutes({ ...base, todayBeforeSec: 0 }), { mode: 'topup', targetMinutes: 10 });
  assert.deepEqual(planMinutes({ ...base, todayBeforeSec: 600 }), { mode: 'already', targetMinutes: 0 });
  assert.deepEqual(planMinutes({ ...base, todayBeforeSec: 900 }), { mode: 'already', targetMinutes: 0 });
  assert.deepEqual(planMinutes({ ...base, beforeOk: false, todayBeforeSec: 0 }), { mode: 'default', targetMinutes: 10 });
  assert.deepEqual(planMinutes({ ...base, explicitMinutes: 2 }), { mode: 'explicit', targetMinutes: 2 });
  assert.deepEqual(planMinutes({ ...base, todayBeforeSec: 900, explicitMinutes: 2 }), { mode: 'explicit', targetMinutes: 2 });
  assert.deepEqual(planMinutes({ ...base, todayBeforeSec: 900, force: true }), { mode: 'force', targetMinutes: 10 });
});

test('runCheckin 默认模式：官方统计 4 分钟 → 补 6 分钟（12 次）→ 验证 +360 秒', async (t) => {
  let gatewayCalls = 0;
  let readCalls = 0;
  const fakeFetch = async (url, init) => {
    if (url === GATEWAY) {
      gatewayCalls++;
      const body = JSON.parse(init.body);
      assert.equal(body.api_name, '/readdata/detail');
      return makeResponse(gatewayBody(gatewayCalls === 1 ? 240 : 600));
    }
    assert.equal(url, READ_URL);
    readCalls++;
    return makeResponse({ succ: 1, synckey: 'ok' });
  };
  const result = await runCheckin({
    jar: TEST_JAR,
    base: DEFAULT_BASE,
    apiKey: 'wrk-test',
    goalMinutes: 10,
    perRunMinutes: 10,
    intervalMs: 1,
    verifyDelayMs: 1,
    fetchImpl: fakeFetch,
  });
  assert.equal(result.ok, true);
  assert.equal(result.mode, 'topup');
  assert.equal(result.targetMinutes, 6);
  assert.equal(result.plannedReports, 12);
  assert.equal(result.done, 12);
  assert.equal(result.minutes, 6);
  assert.equal(result.beforeSec, 240);
  assert.equal(result.todaySec, 600);
  assert.equal(result.dToday, 360);
  assert.equal(result.verified, true);
  assert.equal(result.goalReached, true);
  assert.equal(result.alreadyDone, false);
  assert.equal(result.stopped, false);
  assert.deepEqual(result.errors, []);
  assert.equal(readCalls, 12);
  assert.equal(gatewayCalls, 2);
});

test('runCheckin 已达标直接跳过（不产生任何上报），并标记 alreadyDone', async () => {
  let readCalls = 0;
  const result = await runCheckin({
    jar: TEST_JAR,
    base: DEFAULT_BASE,
    apiKey: 'wrk-test',
    goalMinutes: 10,
    perRunMinutes: 10,
    intervalMs: 1,
    fetchImpl: async (url) => {
      if (url === READ_URL) readCalls++;
      return makeResponse(gatewayBody(700));
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.mode, 'already');
  assert.equal(result.alreadyDone, true);
  assert.equal(result.done, 0);
  assert.equal(result.plannedReports, 0);
  assert.equal(result.targetMinutes, 0);
  assert.equal(result.dToday, 0);
  assert.equal(result.verified, true);
  assert.equal(result.todaySec, 700);
  assert.equal(result.goalReached, true);
  assert.equal(readCalls, 0);
  assert.match(result.reason, /今日已读 11 分钟，已达目标 10 分钟/);
});

test('runCheckin 显式 --minutes 覆盖目标差额；--force 忽略已达标', async () => {
  for (const variant of [
    { explicitMinutes: 2, force: false, mode: 'explicit' },
    { explicitMinutes: null, force: true, mode: 'force' },
  ]) {
    let gatewayCalls = 0;
    let readCalls = 0;
    const fakeFetch = async (url) => {
      if (url === GATEWAY) {
        gatewayCalls++;
        return makeResponse(gatewayBody(gatewayCalls === 1 ? 700 : 820));
      }
      readCalls++;
      return makeResponse({ succ: 1, synckey: 'ok' });
    };
    const result = await runCheckin({
      jar: TEST_JAR,
      base: DEFAULT_BASE,
      apiKey: 'wrk-test',
      goalMinutes: 10,
      perRunMinutes: 2,
      explicitMinutes: variant.explicitMinutes,
      force: variant.force,
      intervalMs: 1,
      verifyDelayMs: 1,
      fetchImpl: fakeFetch,
    });
    assert.equal(result.mode, variant.mode);
    assert.equal(result.targetMinutes, 2);
    assert.equal(result.plannedReports, 4);
    assert.equal(readCalls, 4);
    assert.equal(result.dToday, 120);
    assert.equal(result.ok, true);
    assert.equal(result.verified, true);
  }
});

test('runCheckin 无 API Key：按单次默认时长上报，成功但明确未验证', async () => {
  let readCalls = 0;
  const fakeFetch = async (url) => {
    assert.notEqual(url, GATEWAY);
    assert.equal(url, READ_URL);
    readCalls++;
    return makeResponse({ succ: 1, synckey: 'ok' });
  };
  const result = await runCheckin({
    jar: TEST_JAR,
    base: DEFAULT_BASE,
    apiKey: null,
    goalMinutes: 10,
    perRunMinutes: 1,
    intervalMs: 1,
    fetchImpl: fakeFetch,
  });
  assert.equal(result.ok, true);
  assert.equal(result.verified, false);
  assert.equal(result.dToday, null);
  assert.equal(result.beforeSec, null);
  assert.equal(result.todaySec, null);
  assert.equal(result.goalReached, null);
  assert.equal(result.done, 2);
  assert.equal(result.minutes, 1);
  assert.match(result.reason, /未配置 WEREAD_API_KEY/);
  assert.ok(result.warnings.some((w) => w.includes('未配置官方 API Key')));
  assert.equal(readCalls, 2);
});

test('runCheckin 上报被接受但官方今日时长没涨 → ok=false 且不报成功', async () => {
  let readCalls = 0;
  const fakeFetch = async (url) => {
    if (url === GATEWAY) return makeResponse(gatewayBody(100));
    readCalls++;
    return makeResponse({ succ: 1, synckey: 'ok' });
  };
  const result = await runCheckin({
    jar: TEST_JAR,
    base: DEFAULT_BASE,
    apiKey: 'wrk-test',
    goalMinutes: 10,
    perRunMinutes: 10,
    intervalMs: 1,
    verifyDelayMs: 1,
    fetchImpl: fakeFetch,
  });
  assert.equal(result.targetMinutes, 8.5);
  assert.equal(result.plannedReports, 17);
  assert.equal(readCalls, 17);
  assert.equal(result.done, 17);
  assert.equal(result.dToday, 0);
  assert.equal(result.verified, true);
  assert.equal(result.ok, false);
  assert.equal(result.goalReached, false);
  assert.match(result.reason, /打卡未见效：本次 17 次上报被接受，但今日阅读时长没有增加（0 秒）/);
});

test('runCheckin 有 API Key 但验证统计一直取不到：保留未验证成功并重试 4 次', async () => {
  let gatewayCalls = 0;
  let readCalls = 0;
  const fakeFetch = async (url) => {
    if (url === GATEWAY) {
      gatewayCalls++;
      if (gatewayCalls === 1) return makeResponse(gatewayBody(100));
      return makeResponse({ errcode: -1, errmsg: 'mock unavailable' });
    }
    readCalls++;
    return makeResponse({ succ: 1, synckey: 'ok' });
  };
  const result = await runCheckin({
    jar: TEST_JAR,
    base: DEFAULT_BASE,
    apiKey: 'wrk-test',
    goalMinutes: 10,
    perRunMinutes: 1,
    intervalMs: 1,
    verifyDelayMs: 1,
    fetchImpl: fakeFetch,
  });
  assert.equal(result.done, 2);
  assert.equal(readCalls, 2);
  assert.equal(gatewayCalls, 5); // 1 次 before + 4 次 after
  assert.equal(result.verified, false);
  assert.equal(result.dToday, null);
  assert.equal(result.ok, true);
  assert.equal(result.reason, '未取到官方统计，无法验证');
  assert.ok(result.warnings.some((w) => w.includes('读取官方统计失败')));
});

test('runCheckin 上报被拒绝 → ok=false、errors 带 errCode、不伪造成功', async () => {
  const fakeFetch = async (url) => {
    if (url === GATEWAY) return makeResponse(gatewayBody(100));
    return makeResponse({ errCode: -2001, errMsg: 'mock reject' });
  };
  const result = await runCheckin({
    jar: TEST_JAR,
    base: DEFAULT_BASE,
    apiKey: 'wrk-test',
    goalMinutes: 10,
    perRunMinutes: 1,
    intervalMs: 1,
    verifyDelayMs: 1,
    fetchImpl: fakeFetch,
  });
  assert.equal(result.ok, false);
  assert.equal(result.done, 0);
  assert.equal(result.verified, true);
  assert.equal(result.dToday, 0);
  assert.equal(result.errors.length, 1);
  assert.match(result.errors[0], /errCode=-2001 mock reject/);
  assert.match(result.reason, /第 1 次被拒绝/);
});

test('runCheckin 续期后的 skey 通过 saveState 落盘（只含 skey）', async (t) => {
  const home = tempHome(t);
  const stateFile = path.join(home, 'state.json');
  const initial = loadState(stateFile);
  let gatewayCalls = 0;
  let readCalls = 0;
  const renewBodies = [];
  const fakeFetch = async (url, init) => {
    const body = JSON.parse(init.body);
    if (url === GATEWAY) {
      gatewayCalls++;
      return makeResponse(gatewayBody(gatewayCalls === 1 ? 0 : 30));
    }
    if (url === RENEW_URL) {
      renewBodies.push(body);
      return makeResponse({ succ: 1 }, { setCookies: ['wr_skey=NEWKEY123456; Path=/'] });
    }
    assert.equal(url, READ_URL);
    readCalls++;
    if (readCalls === 1) return makeResponse({ errCode: -2013 });
    assert.ok(init.headers.cookie.includes('wr_skey=NEWKEY12'));
    return makeResponse({ succ: 1, synckey: 'ok' });
  };
  const result = await runCheckin({
    jar: TEST_JAR,
    base: DEFAULT_BASE,
    apiKey: 'wrk-test',
    goalMinutes: 10,
    perRunMinutes: 1,
    explicitMinutes: 0.5,
    state: initial,
    saveState: (s) => saveState(stateFile, s),
    intervalMs: 1,
    verifyDelayMs: 1,
    fetchImpl: fakeFetch,
  });
  assert.equal(result.ok, true);
  assert.equal(result.done, 1);
  assert.equal(result.skeyRefreshes, 1);
  assert.equal(result.dToday, 30);
  assert.equal(result.verified, true);
  assert.deepEqual(loadState(stateFile), { skey: 'NEWKEY12' });
  assert.equal(initial.skey, 'NEWKEY12');
  const rawState = readFileSync(stateFile, 'utf8');
  assert.ok(!rawState.includes('oldkey'));
  assert.ok(!rawState.includes('wrk-test'));
  assert.deepEqual(renewBodies, [{ rq: '%2Fweb%2Fbook%2Fread', ql: true }]);
});

// ───────────────────────── CLI ─────────────────────────

test('CLI 帮助/版本/参数错误/缺失凭据的退出码与 JSON 输出', async (t) => {
  const home = tempHome(t);
  const capture = () => {
    const out = { stdout: '', stderr: '' };
    return {
      out,
      stdout: { write: (s) => (out.stdout += s) },
      stderr: { write: (s) => (out.stderr += s) },
    };
  };
  let io = capture();
  assert.equal(await runCli({ argv: ['--help'], env: {}, home, ...io }), 0);
  assert.match(io.out.stdout, /微信读书每日打卡/);
  assert.ok(io.out.stdout.includes(SKILL_SCRIPT_VERSION));

  io = capture();
  assert.equal(await runCli({ argv: ['--version'], env: {}, home, ...io }), 0);
  assert.equal(io.out.stdout.trim(), `weread-checkin ${SKILL_SCRIPT_VERSION}`);

  io = capture();
  assert.equal(await runCli({ argv: ['--bogus', '--json'], env: {}, home, ...io }), 2);
  assert.equal(JSON.parse(io.out.stdout).ok, false);
  assert.match(JSON.parse(io.out.stdout).reason, /未知选项/);

  io = capture();
  assert.equal(await runCli({ argv: ['--json'], env: {}, home, ...io }), 2);
  const missing = JSON.parse(io.out.stdout);
  assert.equal(missing.ok, false);
  assert.match(missing.reason, /未找到微信读书凭据/);
  assert.ok(!missing.reason.includes('WRK'));
});

test('CLI --dry-run 无 API Key：不调用网络，按默认单次时长给出预演并警告未验证', async (t) => {
  const home = tempHome(t);
  const out = { stdout: '', stderr: '' };
  let network = 0;
  const code = await runCli({
    argv: ['--dry-run', '--json'],
    env: { WEREAD_COOKIE: 'wr_skey=abc12345; wr_vid=1', WEREAD_MINUTES: '5' },
    home,
    stdout: { write: (s) => (out.stdout += s) },
    stderr: { write: (s) => (out.stderr += s) },
    fetchImpl: async () => {
      network++;
      throw new Error('network should not be called');
    },
  });
  assert.equal(code, 0);
  assert.equal(network, 0);
  const result = JSON.parse(out.stdout);
  assert.equal(result.ok, true);
  assert.equal(result.mode, 'dry-run');
  assert.equal(result.targetMinutes, 5);
  assert.equal(result.plannedReports, 10);
  assert.equal(result.done, 0);
  assert.ok(result.warnings.some((w) => w.includes('未配置官方 API Key')));
  assert.equal(out.stderr, '');
});

test('CLI --status --json 与默认模式已达标跳过（使用假 gateway，端到端）', async (t) => {
  const home = tempHome(t);
  writeCreds(home, { cookie: 'wr_skey=abc12345; wr_vid=1; wr_rt=rt', apiKey: 'wrk-test' });
  let network = 0;
  const fakeFetch = async (url, init) => {
    network++;
    assert.equal(url, GATEWAY);
    assert.equal(init.headers.authorization, 'Bearer wrk-test');
    return makeResponse(gatewayBody(700, { readDays: 7 }));
  };
  const capture = () => {
    const out = { stdout: '', stderr: '' };
    return { out, stdout: { write: (s) => (out.stdout += s) }, stderr: { write: (s) => (out.stderr += s) } };
  };

  let io = capture();
  let code = await runCli({ argv: ['--status', '--json'], env: {}, home, fetchImpl: fakeFetch, ...io });
  assert.equal(code, 0);
  let result = JSON.parse(io.out.stdout);
  assert.equal(result.ok, true);
  assert.equal(result.mode, 'status');
  assert.equal(result.todaySec, 700);
  assert.equal(result.minutes, 11.7);
  assert.equal(result.readDays, 7);
  assert.equal(result.goalMinutes, 10);
  assert.equal(result.goalReached, true);
  assert.equal(result.goalRemainingSec, 0);
  assert.equal(network, 1);

  io = capture();
  code = await runCli({ argv: ['--json'], env: {}, home, fetchImpl: fakeFetch, ...io });
  assert.equal(code, 0);
  result = JSON.parse(io.out.stdout);
  assert.equal(result.ok, true);
  assert.equal(result.mode, 'already');
  assert.equal(result.alreadyDone, true);
  assert.equal(result.done, 0);
  assert.equal(result.todaySec, 700);
  assert.equal(network, 2);

  // 人类可读输出
  io = capture();
  code = await runCli({ argv: ['--status'], env: {}, home, fetchImpl: fakeFetch, ...io });
  assert.equal(code, 0);
  assert.match(io.out.stdout, /微信读书阅读状态/);
  assert.match(io.out.stdout, /今日有效阅读：11 分 40 秒/);
  assert.match(io.out.stdout, /阅读天数：7 天/);
});

test('CLI --status 缺 API Key 返回 2；官方接口错误返回 1', async (t) => {
  const home = tempHome(t);
  const capture = () => {
    const out = { stdout: '', stderr: '' };
    return { out, stdout: { write: (s) => (out.stdout += s) }, stderr: { write: (s) => (out.stderr += s) } };
  };
  let io = capture();
  let code = await runCli({
    argv: ['--status', '--json'],
    env: { WEREAD_COOKIE: 'wr_skey=abc12345' },
    home,
    ...io,
  });
  assert.equal(code, 2);
  assert.match(JSON.parse(io.out.stdout).reason, /未配置官方 API Key/);

  writeCreds(home, { cookie: 'wr_skey=abc12345', apiKey: 'wrk-test' });
  io = capture();
  code = await runCli({
    argv: ['--status', '--json'],
    env: {},
    home,
    fetchImpl: async () => makeResponse({ errcode: -1, errmsg: 'bad key' }),
    ...io,
  });
  assert.equal(code, 1);
  assert.match(JSON.parse(io.out.stdout).reason, /bad key/);
});

// ───────────────────────── 技能包结构 ─────────────────────────

test('技能包结构：SKILL.md 元数据合规、行数精简、脚本存在且无可疑外部依赖', () => {
  const skillMd = readFileSync(path.join(SKILL_DIR, 'SKILL.md'), 'utf8');
  const lines = skillMd.split(/\r?\n/);
  assert.ok(lines.length < 500, `SKILL.md 应保持精简（当前 ${lines.length} 行）`);
  assert.match(skillMd, /^---\r?\nname: weread-checkin\r?\n/);
  const fmEnd = skillMd.indexOf('\n---', 4);
  assert.ok(fmEnd > 0);
  const frontmatter = skillMd.slice(0, fmEnd);
  assert.match(frontmatter, /description:/);
  assert.ok(!/allowed-tools:\s*\[?\s*Bash\(/.test(frontmatter), '不应绑定 Claude Code 专属工具声明');

  const scriptPath = path.join(SKILL_DIR, 'scripts', 'weread-checkin.mjs');
  const script = readFileSync(scriptPath, 'utf8');
  assert.ok(statSync(scriptPath).size > 10000);
  assert.ok(!/from\s+['"](?!node:)(?!\.)/.test(script), '脚本应只使用 node: 内置模块与相对导入');
  assert.ok(!script.includes('dsh:'), '脚本不应依赖 DSH 私有 API');
  assert.ok(!script.includes('.dsh\\\\'), 'Windows 路径应通过 path.join 构造');
  assert.match(script, /^#!\/usr\/bin\/env node/);
  assert.ok(!/wrk-[A-Za-z0-9]{20,}/.test(script), '脚本不应内置真实 API Key');
  assert.ok(!/wr_skey=[A-Za-z0-9]{16,}/.test(script), '脚本不应内置真实 Cookie');
});
