// 0.15.0-alpha 自检用例：加载器只认 profile 的 dsh.profile.bundles 名单。
//
// 真机事实（2026-12-11）：名单里少了 dsh-lan-peers 之后，桌面重启时插件静默不加载 ——
// 端口不听、日志停更、没有任何报错。这里把四种输入固化成断言，防止自检本身走味。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  PLUGIN_PACKAGE_NAME,
  checkProfileBundles,
  describeProfileBundles,
  describeScan,
  scanProfiles,
} from '../../lib/profile-selfcheck.mjs';

function withProfile(pkg, fn) {
  const dir = mkdtempSync(join(tmpdir(), 'lp-selfcheck-'));
  try {
    if (pkg !== null) writeFileSync(join(dir, 'package.json'), typeof pkg === 'string' ? pkg : JSON.stringify(pkg), 'utf8');
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('名单里有本包 → ok:true', () => {
  withProfile({ dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', PLUGIN_PACKAGE_NAME] } } }, (dir) => {
    assert.deepEqual(checkProfileBundles(dir), { ok: true, reason: null });
    assert.equal(describeProfileBundles(checkProfileBundles(dir), 'desktop'), 'self-check: profile desktop bundles=ok');
  });
});

test('名单在但没有本包 → not-in-bundles，且文案点名补回数组', () => {
  withProfile({ dsh: { profile: { bundles: ['@deepseek-ai/dsh-base'] } } }, (dir) => {
    const check = checkProfileBundles(dir);
    assert.deepEqual(check, { ok: false, reason: 'not-in-bundles' });
    const line = describeProfileBundles(check, 'desktop');
    assert.match(line, /^self-check WARN/);
    assert.match(line, /dsh-lan-peers/);
    assert.match(line, /静默不加载/);
  });
});

test('不是 DSH 进程（没有 DSH_PROFILE_DIR）→ ok:null，且不写日志', () => {
  const check = checkProfileBundles(undefined);
  assert.deepEqual(check, { ok: null, reason: 'no-profile-dir' });
  assert.equal(describeProfileBundles(check, 'desktop'), null);
  assert.equal(describeProfileBundles(checkProfileBundles('   '), undefined), null);
});

test('profile 读不出来 / 结构不对 → 各自给稳定 reason，绝不假装 ok', () => {
  withProfile(null, (dir) => {
    assert.deepEqual(checkProfileBundles(dir), { ok: false, reason: 'unreadable-profile' });
  });
  withProfile('{ not json', (dir) => {
    assert.deepEqual(checkProfileBundles(dir), { ok: false, reason: 'unreadable-profile' });
  });
  withProfile({ dsh: {} }, (dir) => {
    assert.deepEqual(checkProfileBundles(dir), { ok: false, reason: 'no-bundles-array' });
  });
  assert.match(describeProfileBundles({ ok: false, reason: 'unreadable-profile' }, 'desktop'), /unreadable-profile/);
});

test('扫盘：只收声明了本包的 profile；声明了但名单里没有 → 报 warn', () => {
  const home = mkdtempSync(join(tmpdir(), 'lp-home-'));
  try {
    const mk = (name, pkg) => {
      const dir = join(home, 'profiles', name);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'package.json'), JSON.stringify(pkg), 'utf8');
      return dir;
    };
    mk('desktop', {
      dependencies: { [PLUGIN_PACKAGE_NAME]: 'link:D:/x' },
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', PLUGIN_PACKAGE_NAME] } },
    });
    mk('web', {
      dependencies: { [PLUGIN_PACKAGE_NAME]: 'link:D:/x' },
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-base'] } },
    });
    mk('unrelated', { dependencies: {}, dsh: { profile: { bundles: ['@deepseek-ai/dsh-base'] } } });

    const scan = scanProfiles(home);
    assert.deepEqual(
      scan.slice().sort((a, b) => a.profile.localeCompare(b.profile)),
      [
        { profile: 'desktop', ok: true, reason: null },
        { profile: 'web', ok: false, reason: 'not-in-bundles' },
      ],
    );
    const line = describeScan(scan);
    assert.match(line, /^self-check WARN/);
    assert.match(line, /profile web/);
    assert.doesNotMatch(line, /desktop/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('扫盘：没有 ~/.dsh 或没有 profile 声明本包 → 安静（返回空/ null）', () => {
  assert.deepEqual(scanProfiles(''), []);
  assert.deepEqual(scanProfiles(join(tmpdir(), 'lp-does-not-exist-xyz')), []);
  assert.equal(describeScan([]), null);
  assert.equal(describeScan(scanProfiles(join(tmpdir(), 'lp-does-not-exist-xyz'))), null);
});
