// 0.15.0-alpha 自检：DSH 的加载器只认 profile 的 `dsh.profile.bundles` 名单。
//
// 2026-12-11 真机踩过：名单里少了 `dsh-lan-peers` 后，桌面重启时插件**静默不加载** ——
// 端口不听、日志停更、没有任何报错。这条自检把「静默」变成一行可诊断的 warn。
//
// 为什么扫 `~/.dsh/profiles/*` 而不是读 env：插件跑在 Electron 主进程里，
// `DSH_PROFILE_DIR` 只注入给工具的**子进程**，主进程读不到（实测：加了 env 版自检后日志里一行都没有）。
//
// 只做判断，不做修复：profile 文件属于用户，自动改它比静默更糟。
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

export const PLUGIN_PACKAGE_NAME = 'dsh-lan-peers';

function readProfile(dir) {
  try {
    const raw = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
    const bundles = raw?.dsh?.profile?.bundles;
    if (!Array.isArray(bundles)) return { ok: false, reason: 'no-bundles-array' };
    const deps = raw?.dependencies;
    const declared = Boolean(deps && typeof deps === 'object' && Object.hasOwn(deps, PLUGIN_PACKAGE_NAME));
    return { ok: true, bundles, declared };
  } catch {
    return { ok: false, reason: 'unreadable-profile' };
  }
}

/**
 * 判一个 profile 目录的名单。
 * @param {string|undefined} profileDir
 * @returns {{ ok: boolean|null, reason: string|null }} ok=null 表示目录未给出
 */
export function checkProfileBundles(profileDir) {
  if (typeof profileDir !== 'string' || profileDir.trim() === '') {
    return { ok: null, reason: 'no-profile-dir' };
  }
  const read = readProfile(profileDir);
  if (!read.ok) return { ok: false, reason: read.reason };
  return read.bundles.includes(PLUGIN_PACKAGE_NAME)
    ? { ok: true, reason: null }
    : { ok: false, reason: 'not-in-bundles' };
}

/**
 * 扫 `~/.dsh/profiles/*`，只返回**声明了本包**（依赖里有，或名单里有）的那些 profile。
 * @returns {{ profile: string, ok: boolean, reason: string|null }[]}
 */
export function scanProfiles(dshHome) {
  if (typeof dshHome !== 'string' || dshHome.trim() === '') return [];
  const root = join(dshHome, 'profiles');
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const out = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const read = readProfile(join(root, entry.name));
    if (!read.ok) continue;
    const listed = read.bundles.includes(PLUGIN_PACKAGE_NAME);
    if (!listed && !read.declared) continue;
    out.push({ profile: entry.name, ok: listed, reason: listed ? null : 'not-in-bundles' });
  }
  return out;
}

/** 单 profile 的一行结论；不在 DSH 里跑（ok=null）时返回 null。 */
export function describeProfileBundles(check, profileName) {
  if (!check || check.ok === null) return null;
  const who = typeof profileName === 'string' && profileName !== '' ? profileName : '(unknown)';
  if (check.ok === true) return `self-check: profile ${who} bundles=ok`;
  if (check.reason === 'not-in-bundles') {
    return `self-check WARN: profile ${who} 的 dsh.profile.bundles 里没有 ${PLUGIN_PACKAGE_NAME}`
      + ' —— 本次能跑不代表下次能起，重启后插件会静默不加载（把名字补回该数组即可，热重载生效）';
  }
  return `self-check WARN: ${check.reason} —— 无法确认 ${PLUGIN_PACKAGE_NAME} 是否在 profile 的 bundle 名单里`;
}

/** 扫盘结果的一行结论；没有 profile 声明本包时返回 null（不写噪音日志）。 */
export function describeScan(scan) {
  if (!Array.isArray(scan) || scan.length === 0) return null;
  const okProfiles = scan.filter((r) => r.ok).map((r) => r.profile);
  const badProfiles = scan.filter((r) => !r.ok).map((r) => r.profile);
  if (badProfiles.length === 0) return `self-check: profile ${okProfiles.join(',')} bundles=ok`;
  return `self-check WARN: profile ${badProfiles.join(',')} 的 dsh.profile.bundles 里没有 ${PLUGIN_PACKAGE_NAME}`
    + ' —— 本次能跑不代表下次能起，重启后插件会静默不加载（把名字补回该数组即可，热重载生效）';
}
