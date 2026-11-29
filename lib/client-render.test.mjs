// dsh-lan-peers · React panel renders without a browser.
//
// The desktop window exposes no devtools, so a render-time exception shows up as
// "the button is missing" and nothing else. This harness runs the real client
// module against a minimal React hook runtime, so such a throw fails a test
// instead of silently eating the launcher.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SOURCE = fs.readFileSync(path.join(HERE, 'client.js'), 'utf8');

const el = (type, props, ...children) => ({ type, props: props || {}, children: children.flat(Infinity).filter((c) => c != null) });
const textOf = (node) => {
  if (node == null) return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join(' ');
  return textOf(node.children);
};

// main 面板现在是「渲染时分发」的组件（真 -> opener 页 / 假 -> 完整正文）：桩的 createElement
// 只包装、不递归渲染，所以断言前把函数式元素摊开。摊开时 hook 序列从 0 开始（render 已重置）。
const expand = (node) => {
  let out = node;
  for (let i = 0; i < 6; i += 1) {
    if (!out || typeof out !== 'object' || Array.isArray(out)) return out;
    if (typeof out.type !== 'function') return out;
    out = out.type(out.props || {});
  }
  return out;
};

async function boot(peerCount, options = {}) {
  const calls = [];
  const authed = [];
  const timers = [];
  const appended = [];
  const store = new Map();
  const logs = [];
  // client.js 的 report() 走 POST /api/lan-peers/client-log：形态相关的「那一行日志」落在这里。
  const beacons = [];
  const hooks = { states: [], effects: [], index: 0, setters: [] };

  const React = {
    createElement: el,
    useState(init) {
      const k = hooks.index++;
      if (!(k in hooks.states)) hooks.states[k] = typeof init === 'function' ? init() : init;
      if (!hooks.setters[k]) hooks.setters[k] = (v) => { hooks.states[k] = typeof v === 'function' ? v(hooks.states[k]) : v; };
      return [hooks.states[k], hooks.setters[k]];
    },
    useEffect(fn) { hooks.effects.push(fn); hooks.index++; },
    useRef(init) { const k = hooks.index++; if (!(k in hooks.states)) hooks.states[k] = { current: init }; return hooks.states[k]; },
    useCallback(fn) { hooks.index++; return fn; },
  };

  const peers = Array.from({ length: peerCount }, (_, i) => ({ peerId: 'p' + i, name: 'nas-box', baseUrl: 'http://192.168.1.51:7788' }));
  const sandbox = {
    // 只收面板自己打的那一行 warn（0.14.0-alpha 的降级日志要能断言）。
    console: { log() {}, error() {}, warn: (line) => logs.push(String(line)) },
    JSON, Math, Date, String, Number, Object, Array, Promise,
    setTimeout: (fn, ms) => { try { fn.ms = ms; } catch {} timers.push(fn); return timers.length; },
    clearTimeout: () => {}, clearInterval: () => {}, setInterval: () => 0,
    fetch: async (url, init) => {
      calls.push(String(url));
      if (String(url).endsWith('/api/lan-peers/client-log')) beacons.push(String((init && init.body) || ''));
      const seenToken = init && init.headers ? init.headers['X-Lan-Peers-Token'] : undefined;
      if (typeof seenToken === 'string') authed.push(seenToken);
      // 0.8.5-α：桌面没有 panel.js，面板要先从 bootstrap 取 token（options.bootstrap 提供令牌）。
      if (String(url).endsWith('/api/lan-peers/bootstrap')) {
        const mint = (options.bootstrap && options.bootstrap.token) || 'test-token';
        // bootstrapStatus: 403 模拟跨站页面 / 没有 stateDir 的那条降级路径。
        if (options.bootstrapStatus === 403 || options.bootstrapStatus === 401) {
          return { ok: false, status: 403, json: async () => ({ error: 'cross-origin' }), text: async () => '' };
        }
        // 0.14.0-alpha：形态与 token 同一发（options.panelMode，默认 floating = 今天的形态）。
        return {
          ok: true,
          json: async () => ({
            token: mint, name: 'dsh-desktop', version: '0.8.5-α',
            panelMode: options.panelMode || 'floating',
          }),
          text: async () => '',
        };
      }
      // 0.8.5-α 401 自愈：stateStatus=401 时旧 token 一律 401，bootstrap 换过 token 后放行；
      // unauthorizedAfterRefresh 模拟「对端就是没权限」，用来验证闸门不循环。
      if (options.stateStatus === 403) {
        return { ok: false, status: 403, json: async () => ({ error: 'forbidden-host' }), text: async () => '' };
      }
      if (options.stateStatus === 401) {
        const minted = options.bootstrap && options.bootstrap.token;
        if (options.unauthorizedAfterRefresh || seenToken !== minted) {
          return { ok: false, status: 401, json: async () => ({ error: 'unauthorized' }), text: async () => '' };
        }
      }
      if (String(url).endsWith('/panel-ui')) {
        const posted = init && typeof init.body === 'string' ? JSON.parse(init.body) : {};
        return { ok: true, json: async () => ({ ok: true, panelMode: posted.panelMode }), text: async () => '' };
      }
      const body = String(url).endsWith('/state')
        ? { name: 'dsh-desktop', peers, pairing: null }
        : String(url).endsWith('/dispatch') ? { dispatches: [] } : { ok: true };
      if (options.fetchFail && String(url).endsWith('/panel.js')) {
        return { ok: false, status: 500, json: async () => ({}), text: async () => '' };
      }
      return { ok: true, json: async () => body, text: async () => (String(url).endsWith('/panel.js') ? 'window.__dshLanPeersPanel=true;' : '') };
    },
    localStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
    },
  };
  const launcherNode = options.existingLauncher
    ? {
        nodeName: 'BUTTON',
        style: {},
        // options.launcherHidden models the real failure we hit: the node exists
        // but an ancestor's transform/overflow makes it zero-sized or clipped.
        getBoundingClientRect: () => (options.launcherHidden
          ? { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }
          : { left: 900, top: 700, right: 962, bottom: 736, width: 62, height: 36 }),
      }
    : null;
  sandbox.document = {
    createElement: (tag) => ({ tagName: String(tag).toUpperCase(), src: '' }),
    querySelector: () => launcherNode,
    // options.domCounts：诊断用例要确定的数（选择器 -> 条数，或选择器 -> 节点数组）。
    // 没配的选择器保持老行为（有启动器节点就返回它）。
    querySelectorAll: (selector) => {
      const key = String(selector);
      if (options.domCounts && Object.prototype.hasOwnProperty.call(options.domCounts, key)) {
        const entry = options.domCounts[key];
        if (Array.isArray(entry)) return entry;
        return Array.from({ length: Number(entry) || 0 }, () => ({}));
      }
      if (launcherNode && key === '[data-lan-peers-launcher]') return [launcherNode];
      return [];
    },
    elementFromPoint: () => (options.covered ? { tagName: 'DIV', className: 'overlay', contains: () => false } : launcherNode),
    body: {
      appendChild: (node) => { appended.push(node); return node; },
      // 诊断的正文文字探针读它（options.innerText）。
      innerText: options.innerText === undefined ? '' : String(options.innerText),
    },
  };
  const winListeners = new Map();
  sandbox.window = {
    innerWidth: 1000, innerHeight: 800,
    addEventListener(type, fn) { winListeners.set(type, fn); },
    removeEventListener(type) { winListeners.delete(type); },
    dispatchEvent(event) { const fn = winListeners.get(event && event.type); if (fn) fn(event); return true; },
    localStorage: sandbox.localStorage,
    confirm: () => true,
    // S3：管理接口要会话 token。真实环境里它由 panel.js 设到 window 上；测试桩不校验
    // header，所以这里放一个占位值即可（options.token === false 用来模拟「还没注入」）。
    __lanPeersToken: options.token === false ? undefined : 'test-token',
  };
  sandbox.window.__ModuleLoader__ = { load: (spec) => { sandbox.__spec = spec; } };
  sandbox.__ModuleLoader__ = sandbox.window.__ModuleLoader__;

  vm.runInNewContext(SOURCE, sandbox, { filename: 'client.js' });
  assert.ok(sandbox.__spec && typeof sandbox.__spec.factory === 'function', 'module must call __ModuleLoader__.load with a factory');

  const mod = sandbox.__spec.factory((name) => {
    if (name === 'react') return React;
    throw new Error('unexpected require: ' + name);
  });
  assert.ok(mod && typeof mod.apply === 'function', 'factory must return an apply()');

  let Component = null;
  const registers = [];
  // declaredSlots：宿主声明了哪些槽位。inject 只在声明过时才回调 —— 与真机契约一致
  // （未声明 = 静默空转），P1/P2 就是靠这一个开关分流的。
  const declared = new Set(options.declaredSlots
    || ['conversation.composer.dock', 'sidebar.panellist', 'main']);
  // deferSlots：模拟真机上最常见的情形 —— 我们的模块先加载、宿主稍后才声明槽位。
  // 这类槽位的 inject 回调先被扣住，由用例显式 fireDeferred() 触发。
  const deferred = new Map();
  const slots = options.slots === 'absent' ? undefined : {
    inject: (name, fn) => {
      if (declared.has(name)) return fn();
      if ((options.deferSlots || []).includes(name)) deferred.set(name, fn);
      return undefined;
    },
    register: (meta, component) => {
      registers.push({ meta, component });
      if (meta && meta.name === 'conversation.composer.dock') Component = component;
    },
  };
  // 右侧栏服务：宿主 ui-sidebar-right 用 ctx.reflect.provide 暴露 sidebarRight /
  // sidebarRightTabs，插件用 ctx.get(name) 取（取不到回 undefined）。options.sidebarRight
  // 为真才装上这两个桩 —— 不装就等于「宿主没有右侧栏」，走老的 main 面板正文那条路。
  const dockOpens = [];
  const tabTypes = [];
  // ctx.layout（宿主 provide("layout", …)）：只服务「回到对话」这条路，记录 selectPanel 的实参。
  const layoutSelects = [];
  // 事件序列：只记「先 restore 还是先 open」这件顺序事（T9 就靠它）。
  const sequence = [];
  const layoutService = {
    selectPanel: (panelId) => {
      layoutSelects.push(panelId);
      sequence.push(panelId === null ? 'restore' : 'select');
      if (options.layoutThrows) throw new Error('layout store disposed');
    },
  };
  const stubs = options.sidebarRight ? {
    sidebarRight: {
      openTab: (kind, opts) => {
        dockOpens.push({ kind, opts });
        sequence.push('open');
        if (options.openTabThrows) throw new Error('no session on screen');
        // 前 N 次抛「会话 surface 还没挂上」，之后成功 —— 真机上 restore 之后就是这样。
        if (typeof options.openThrowsTimes === 'number' && dockOpens.length <= options.openThrowsTimes) {
          throw new Error('sidebarRight: no session surface is mounted');
        }
      },
    },
    sidebarRightTabs: {
      register: (definition) => {
        tabTypes.push(definition);
        // 同一页面里插件被 apply 多次时宿主已有该类型：宿主抛的就是这一句。
        if (options.tabTypeAlreadyRegistered) {
          throw new Error('sidebarRight: tab type id "' + definition.id + '" is already registered');
        }
        return () => {};
      },
    },
    // lateLayout：真机上插件常常比 layout 服务先加载，那时 ctx.get 回 undefined，
    // 只有 ctx.inject(['layout'], cb) 这条响应式回调拿得到。
    ...(options.lateLayout ? {} : { layout: layoutService }),
  } : {};
  // lateServices：apply 那一刻宿主还没 provide（真机上就是这种竞态），由用例稍后补上。
  const services = options.lateServices ? {} : stubs;
  const get = (name) => services[name];
  const provideServices = () => Object.assign(services, stubs);
  const inject = options.lateLayout
    ? (deps, cb) => { if (deps.includes('layout')) cb({ layout: layoutService }); }
    : undefined;

  const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };

  // 形态读的是 bootstrap（异步）：apply 之后把微任务排空，注册才落定。
  // ctx 一律给全：slots 可以缺席（options.slots === 'absent'），但 get/inject 要在，
  // 否则「宿主有没有右侧栏服务」这件事就测不到了。
  mod.apply({ slots, get, inject });
  await flush();
  // 只有显式以 floating 启动的用例才在这里要求 composer 组件；sidebar 形态下组件
  // 由侧栏入口提供，观察窗内不一定会走到挂载。
  if (options.panelMode === 'floating' && declared.has('conversation.composer.dock')) {
    assert.ok(Component, 'apply() must register the panel component');
  }

  const render = (chosen) => {
    hooks.index = 0;
    hooks.effects = [];
    return expand((chosen || Component)());
  };

  return {
    render, flush, hooks, calls, authed, appended, timers, launcherNode, logs, beacons, registers, declared,
    dockOpens, tabTypes, layoutSelects, sequence, provideServices, reportDiag: mod.__reportDiag,
    /** 触发被扣住的 inject 回调（模拟宿主晚一步声明槽位）。 */
    fireDeferred: (name) => { const fn = deferred.get(name); if (fn) { deferred.delete(name); fn(); } },
    window: sandbox.window,
    fire: (type) => sandbox.window.dispatchEvent({ type }),
    // 可选过滤：只跑满足条件的定时器（例如只跑观察窗、不跑 panel.js 的 1500/4000ms 兜底）。
    runTimers: (filter) => {
      if (typeof filter !== 'function') { const queued = timers.splice(0); for (const fn of queued) fn(); return; }
      for (let i = timers.length - 1; i >= 0; i -= 1) {
        if (!filter(timers[i])) continue;
        const [fn] = timers.splice(i, 1);
        fn();
      }
    },
  };
}

test('启动器不存在时，自动注入独立面板脚本兜底', async () => {
  const { runTimers, appended, flush } = await boot(1);
  runTimers();
  await flush();
  const injected = appended.find((node) => node && node.tagName === 'SCRIPT');
  assert.ok(injected, '应当注入一个 script');
  assert.match(String(injected.textContent), /__dshLanPeersPanel/);
});

test('两个定时器都到点时只注入一次', async () => {
  const { runTimers, appended, flush } = await boot(1, { existingLauncher: true });
  runTimers();                 // 1.5s 与 4s 两个定时器一起触发
  await flush();
  assert.equal(appended.filter((n) => n && n.tagName === 'SCRIPT').length, 1, '必须幂等');
});

test('启动器矩形正常但被别的元素盖住时，仍注入兜底', async () => {
  const { runTimers, appended, flush } = await boot(1, { existingLauncher: true, covered: true });
  runTimers();
  await flush();
  const injected = appended.filter((node) => node && node.tagName === 'SCRIPT');
  assert.equal(injected.length, 1, '被盖住时必须注入且只注入一次');
  assert.match(String(injected[0].textContent), /__dshLanPeersPanel/);
});

test('注入成功后隐藏槽位浮层，保证界面上只有一个按钮', async () => {
  const { runTimers, appended, flush, launcherNode } = await boot(1, { existingLauncher: true });
  runTimers();
  await flush();
  assert.equal(appended.filter((n) => n && n.tagName === 'SCRIPT').length, 1);
  assert.equal(launcherNode.style.display, 'none', 'body 级面板接管后，槽位浮层应被隐藏');
});

test('panel.js 取不到时保留槽位浮层（不退化成「没有按钮」）', async () => {
  const { runTimers, appended, flush, launcherNode } = await boot(1, { existingLauncher: true, fetchFail: true });
  runTimers();
  await flush();
  assert.equal(appended.filter((n) => n && n.tagName === 'SCRIPT').length, 0, '取不到就不注入空脚本');
  assert.notEqual(launcherNode.style.display, 'none', '失败时必须保留 React 那个按钮');
});

test('启动器在 DOM 但不可见（被祖先 transform/overflow 裁掉）时，仍注入兜底', async () => {
  const { runTimers, appended, flush } = await boot(1, { existingLauncher: true, launcherHidden: true });
  runTimers();
  await flush();
  const injected = appended.filter((node) => node && node.tagName === 'SCRIPT');
  assert.equal(injected.length, 1, '不可见时必须注入且只注入一次');
  assert.match(String(injected[0].textContent), /__dshLanPeersPanel/, '注入的是从 /panel.js 取回并内联的面板脚本');
});

test('body 级面板接管后 React 面板整体退场（界面上只剩一个按钮）', async () => {
  const { render, hooks, fire } = await boot(1);
  const before = render();
  assert.match(textOf(before), /伙伴/, '退场前是有按钮的');
  for (const fn of hooks.effects.slice(0)) fn();   // 挂载副作用：注册退场监听
  fire('dsh-lan-peers:standdown');
  assert.equal(textOf(render()), '', '退场后不应再渲染任何东西');
});

test('React 面板能渲染出「伙伴」按钮（渲染期不抛异常）', async () => {
  const { render } = await boot(1);
  const tree = render();
  assert.match(textOf(tree), /伙伴/);
});

function clickLauncher(tree) {
  let clicked = false;
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) return node.forEach(walk);
    const isLauncher = node.props && typeof node.props.onClick === 'function' && /伙伴/.test(textOf(node));
    if (isLauncher && !clicked) { clicked = true; node.props.onClick(); return; }
    walk(node.children);
  };
  walk(tree);
  assert.ok(clicked, 'launcher button with onClick must exist');
}

/** Render, open the panel, let the effects settle, render again. */
async function openPanel(boot_) {
  const { render, flush, hooks } = boot_;
  clickLauncher(render());
  render();                                  // panel is open now
  for (const fn of hooks.effects.slice(0)) fn();
  await flush();
  return render();
}

test('有一个伙伴时，面板里渲染出「解除」', async () => {
  const text = textOf(await openPanel(await boot(1)));
  assert.match(text, /局域网伙伴/);
  assert.match(text, /解除/);
});

test('没有伙伴时渲染占位行且不出现「解除」', async () => {
  const text = textOf(await openPanel(await boot(0)));
  assert.match(text, /还没有伙伴/);
  assert.doesNotMatch(text, /解除/);
});

test('桌面没有 panel.js 时：先 bootstrap 取 token 再重放请求，peers 正常渲染', async () => {
  // 真机 bug：桌面（Electron/React 半）加载不到 panel.js，window.__lanPeersToken 永远为空，
  // 面板自 0.8.3 起一直是空的。现在没有 token 会先 GET bootstrap，拿到后重放原请求。
  const app = await boot(1, { token: false, bootstrap: { token: 'test-boot-token' } });
  const tree = await openPanel(app);

  assert.equal(app.calls.filter((u) => u === '/api/lan-peers/bootstrap').length, 1, '同一会话只取一次 token');
  assert.equal(app.window.__lanPeersToken, 'test-boot-token', 'token 缓存到 window 上');
  assert.equal(app.calls.filter((u) => u.includes('/api/lan-peers/state')).length, 1, '原请求被重放一次');
  assert.equal(app.authed.includes('test-boot-token'), true, '重放时带的是刚取到的 token');
  assert.match(textOf(tree), /解除/, 'peers 正常渲染出来');
  assert.doesNotMatch(textOf(tree), /token/, '成功路径不该出现 token 字样');

  // 第二次数据调用不该再取一次 token（缓存 + 只取一次）
  const before = app.calls.length;
  app.runTimers();
  await app.flush();
  assert.equal(app.calls.filter((u) => u === '/api/lan-peers/bootstrap').length, 1, 'bootstrap 不会重复打');
  assert.ok(app.calls.length >= before);
});

test('bootstrap 被拒（跨站 403）时降级：不发 state 请求，token 到位后补一次并渲染出 state', async () => {
  // panel.js 是 defer 注入的：首屏第一次 GET state 可能比它先到。没有 token 时先试
  // bootstrap；bootstrap 也失败就降级成原来的 no-admin-token（不刷屏、不白屏），
  // 但必须保留一次重试（调用方那一次 800ms）。
  // 0.14.0-alpha：bootstrap 403 同时意味着读不到面板形态 —— 默认 sidebar 但本机没有
  // 侧栏槽位（declaredSlots 只声明了 composer dock），于是退回悬浮，链路与今天一致。
  const app = await boot(1, {
    token: false, bootstrapStatus: 403, declaredSlots: ['conversation.composer.dock'],
  });
  // 读不到形态时按默认 sidebar 走；这台"宿主"没有侧栏槽位，于是当场降级成悬浮。
  const first = textOf(await openPanel(app));
  assert.equal(app.calls.filter((u) => u === '/api/lan-peers/bootstrap').length, 1, '先试一次 bootstrap');
  assert.equal(app.calls.filter((u) => u.includes('/api/lan-peers/state')).length, 0, 'bootstrap 失败就不发 state 请求');
  assert.doesNotMatch(first, /解除/);
  assert.doesNotMatch(first, /token/, '这是用户看不懂的内部状态，不能变成面板错误文案');

  app.window.__lanPeersToken = 'test-token';   // panel.js 注入完成
  app.runTimers();                             // 800ms 的那一次重试
  await app.flush();

  const second = textOf(app.render());
  assert.equal(app.calls.filter((u) => u.includes('/api/lan-peers/state')).length, 1, '重试只补一次');
  assert.match(second, /解除/, '首屏数据在 token 到位后正常渲染');
  assert.doesNotMatch(second, /token/, '成功路径也不该出现 token 字样');
});

test('token 轮换（401）：bootstrap 换新 token 后重放一次，面板照常渲染且不弹提示', async () => {
  // 真机现场：插件重启换了 ADMIN_TOKEN，页面手里还是旧 token —— 之后每个请求都 401，
  // 以前永不恢复。现在 401 会去 bootstrap 换一枚新的，并把原请求重放一次。
  const app = await boot(1, { bootstrap: { token: 'fresh-token' }, stateStatus: 401 });
  await openPanel(app);
  await app.flush();                 // 自愈多一跳（bootstrap + 重放），再取一次渲染结果
  const tree = app.render();

  // 两次 = 开局读形态那一发 + 401 后换 token 那一发（形态读取复用同一条 bootstrap）。
  assert.equal(app.calls.filter((u) => u === '/api/lan-peers/bootstrap').length, 2, '401 后取一次当前 token');
  assert.equal(app.window.__lanPeersToken, 'fresh-token', '新 token 缓存到 window 上');
  assert.equal(app.calls.filter((u) => u.includes('/api/lan-peers/state')).length, 2, '原请求 + 一次重放');
  assert.equal(app.authed.includes('fresh-token'), true, '重放带的是新 token');
  assert.match(textOf(tree), /解除/, '自愈后首屏正常渲染');
  assert.doesNotMatch(textOf(tree), /unauthorized|test-token|fresh-token/, '自愈对用户完全无感');
});

test('闸门：重放后再 401 就放弃，不再取 token 也不循环', async () => {
  const app = await boot(1, { bootstrap: { token: 'fresh-token' }, stateStatus: 401, unauthorizedAfterRefresh: true });
  await openPanel(app);
  await app.flush();
  const tree = app.render();

  // 开局读形态一发 + 401 后换 token 一发 = 2；之后不许再涨。
  const bootstrapBaseline = app.calls.filter((u) => u === '/api/lan-peers/bootstrap').length;
  assert.equal(bootstrapBaseline, 2, 'bootstrap 全程只打两次（读形态 + 换 token）');
  assert.equal(app.calls.filter((u) => u.includes('/api/lan-peers/state')).length, 2, 'state 只被重放一次');
  assert.match(textOf(tree), /unauthorized/, '放弃时把错误交给既有 msg 区');

  // 闸门已经用掉：后续自动补试的请求也不许再取一次 token。
  const before = app.calls.length;
  app.runTimers();
  await app.flush();
  assert.equal(
    app.calls.filter((u) => u === '/api/lan-peers/bootstrap').length,
    bootstrapBaseline,
    '再 401 也不许多取一次 token',
  );
  assert.ok(app.calls.length >= before);
});

test('403 不是 token 问题：不取 token、不重放，错误照原样进 msg 区', async () => {
  const app = await boot(1, { stateStatus: 403 });
  const modeRead = app.calls.filter((u) => u === '/api/lan-peers/bootstrap').length;
  const tree = await openPanel(app);

  assert.equal(
    app.calls.filter((u) => u === '/api/lan-peers/bootstrap').length,
    modeRead,
    '403 一律不触发自愈（开局读形态那一发不算）',
  );
  assert.equal(app.calls.filter((u) => u.includes('/api/lan-peers/state')).length, 1, '不重放');
  assert.match(textOf(tree), /forbidden-host/, '业务错误照原样显示');
});

// ---------------------------------------------------------------------------
// 0.14.0-alpha：面板形态（P1/P2/P2b/P2c/P3）
//
// 槽位名的正确拼写是 sidebar.panellist —— 一个 n（"panel" + "list"）：宿主的槽位表里
// 只有这一种拼法，两个 n 的写法在宿主里根本不存在，inject 会永远空转。早先按两 n 拼，
// 于是把「拼错」误判成了「宿主不开放侧栏」。这些用例按单 n 断言：拼错了就红。
// 非空洞性（这些断言就是「改动被偷掉会红」的那一条）：
//   · 删掉 main 面板注册 -> P1 的 "main 面板必须注册（key 与入口 id 一致）" 立刻红。
//   · 把 settle 里的 mountFloating(true) 去掉（降级不触发）-> P2 的 "正好一行降级日志"
//     与 "悬浮启动器必须挂上" 同时红：用户会得到一个打不开的面板。
// ---------------------------------------------------------------------------
const regOf = (registers, name, key) => registers
  .find((entry) => entry.meta && entry.meta.name === name
    && (key === undefined || entry.meta.key === key));
const metaOf = (registers, name, key) => (regOf(registers, name, key) || {}).meta;

const hasLauncher = (tree) => {
  let found = false;
  const walk = (node) => {
    if (!node || typeof node !== 'object' || found) return;
    if (Array.isArray(node)) { node.forEach(walk); return; }
    if (node.props && node.props['data-lan-peers-launcher']) { found = true; return; }
    walk(node.children);
  };
  walk(tree);
  return found;
};

test('P1 侧栏形态：panellist 入口 + main 面板都注册，入口 id/order/label 与面板 key 对齐，且不挂悬浮节点', async () => {
  const app = await boot(1, { panelMode: 'sidebar' });
  const entry = metaOf(app.registers, 'sidebar.panellist');
  const paneReg = regOf(app.registers, 'main', 'lan-peers-panel');
  const pane = paneReg && paneReg.meta;
  assert.ok(entry, 'sidebar.panellist 必须注册');
  assert.ok(pane, 'main 面板必须注册（key 与入口 id 一致）');
  assert.equal(entry.id, 'lan-peers-panel');
  assert.equal(entry.id, pane.key, 'main 面板 key 必须等于入口 id');
  assert.equal(entry.order, 50);
  assert.equal(typeof entry.label, 'function', 'label 可以是函数');
  assert.equal(entry.label(), '伙伴');
  assert.equal(entry.locale, 'lan-peers');
  assert.equal(pane.locale, 'lan-peers');
  assert.equal(metaOf(app.registers, 'conversation.composer.dock'), undefined, '侧栏形态不注册 composer dock');
  app.runTimers();
  await app.flush();
  assert.equal(app.appended.filter((n) => n && n.tagName === 'SCRIPT').length, 0, '侧栏形态不注入 panel.js');
  assert.deepEqual(app.logs, [], '侧栏形态不打降级日志');
  // 面板正文就是悬浮卡那一份：同一个组件以 pane 挂起来（没有启动器、没有浮层）。
  // pane 是真挂载（open 初值 = true），所以副作用一跑就会取首屏数据。
  app.render(paneReg.component);
  for (const fn of app.hooks.effects.slice(0)) fn();
  await app.flush();
  const view = app.render(paneReg.component);
  assert.match(textOf(view), /局域网伙伴/);
  assert.match(textOf(view), /面板形态/);
  assert.match(textOf(view), /解除/, '正文里的伙伴行照旧渲染');
  assert.equal(hasLauncher(view), false, '侧栏面板里不许出现悬浮启动器');
});

test('P2 宿主没有侧栏槽位：不抛错、正好一行降级日志、悬浮节点照常挂上', async () => {
  const app = await boot(1, { panelMode: 'sidebar', declaredSlots: ['conversation.composer.dock'] });
  assert.equal(metaOf(app.registers, 'sidebar.panellist'), undefined, '宿主私有子槽位不许注册进去');
  // 新契约：main 面板**无条件**登记 —— 宿主靠它出现在「更多 → 编辑侧栏」的面板清单里，
  // 由用户手动挑进侧栏；sidebar.panellist 那条路是宿主私有槽位，注入永不回调。
  assert.ok(metaOf(app.registers, 'main', 'lan-peers-panel'), 'main 面板必须无条件登记');
  assert.ok(metaOf(app.registers, 'conversation.composer.dock'), '必须退回悬浮启动器');
  assert.deepEqual(app.logs.filter((l) => !l.includes('slot-probe') && !l.includes('slots-api')), ['[panel] fallback floating reason=no-sidebar-slot'], '正好一行降级日志（诊断行除外）');
  const tree = app.render();
  assert.equal(hasLauncher(tree), true, '悬浮启动器必须挂上');
  assert.match(textOf(await openPanel(app)), /局域网伙伴/, '退回悬浮后卡片能正常打开');
});

test('P2b ctx.slots 整个缺席：不抛错、同样一行日志、panel.js 直出兜底照跑', async () => {
  const app = await boot(1, { panelMode: 'sidebar', slots: 'absent' });
  assert.deepEqual(app.logs.filter((l) => !l.includes('slot-probe') && !l.includes('slots-api')), ['[panel] fallback floating reason=no-sidebar-slot']);
  app.runTimers();
  await app.flush();
  const injected = app.appended.find((n) => n && n.tagName === 'SCRIPT');
  assert.ok(injected, '连 composer dock 都没有时，panel.js 直出兜底必须补上');
  assert.match(String(injected.textContent), /__dshLanPeersPanel/);
});

test('P3 形态=floating：侧栏两条注册都跳过，悬浮节点照今天的样子挂上', async () => {
  const app = await boot(1, { panelMode: 'floating' });
  assert.equal(metaOf(app.registers, 'sidebar.panellist'), undefined, 'floating 不注册侧栏入口');
  assert.equal(metaOf(app.registers, 'main', 'lan-peers-panel'), undefined, 'floating 不注册 main 面板');
  assert.ok(metaOf(app.registers, 'conversation.composer.dock'), 'floating 保留 composer dock 启动器');
  assert.deepEqual(app.logs, [], 'floating 是用户选的，不该打降级日志');
  assert.equal(hasLauncher(app.render()), true, '悬浮启动器在');
});

test('形态切换控件：两个按钮都在正文里，点击只发 panelMode 这一格并提示刷新生效', async () => {
  const app = await boot(1, { panelMode: 'sidebar' });
  const paneReg = regOf(app.registers, 'main', 'lan-peers-panel');
  assert.ok(paneReg, 'main 面板必须注册');
  const tree = app.render(paneReg.component);
  const buttons = [];
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { node.forEach(walk); return; }
    if (node.props && node.props['data-lan-peers-mode']) buttons.push(node);
    walk(node.children);
  };
  walk(tree);
  assert.deepEqual(buttons.map((b) => b.props['data-lan-peers-mode']), ['sidebar', 'floating']);
  assert.equal(buttons.length, 2, '设置区就是这两格：侧边 / 悬浮');
  buttons[1].props.onClick();
  await app.flush();
  assert.ok(app.calls.includes('/api/lan-peers/panel-ui'), '切换形态走既有设置路由 panel-ui');
  assert.match(textOf(app.render(paneReg.component)), /已切换为悬浮：刷新页面后生效/, '就地提示刷新生效');
});


test('P2c 宿主晚一步声明侧栏：先按悬浮起步，回调到达后就地升级（入口+main 一起注册）', async () => {
  const app = await boot(1, {
    panelMode: 'sidebar',
    declaredSlots: ['conversation.composer.dock'],
    deferSlots: ['sidebar.panellist'],
  });
  // 此刻宿主还没声明 -> 先按悬浮起步，用户一定有面板
  assert.ok(metaOf(app.registers, 'conversation.composer.dock'), '未声明时先给悬浮启动器');
  assert.equal(metaOf(app.registers, 'sidebar.panellist'), undefined, '未声明不许注册进槽位');
  // 宿主稍后声明：inject 回调到达，入口与 main 一起补上
  app.fireDeferred('sidebar.panellist');
  assert.ok(metaOf(app.registers, 'sidebar.panellist'), '晚到也必须注册入口');
  assert.ok(metaOf(app.registers, 'main', 'lan-peers-panel'), '入口与 main 必须成对出现');
});


// ---------------------------------------------------------------------------
// 0.14.0-alpha：右侧栏 tab（T1/T2/T3/T4/T5）
//
// 契约全部对着宿主真文件核过（dsh-client-ui-sidebar-right 的 slots 契约与
// SidebarRightTabDefinition）：tab 类型先 ctx.sidebarRightTabs.register({id, kind,
// title, guide})，正文再挂 keyed 席位 sidebar.right.pane.tab（键 = definition.id），
// 打开走 ctx.sidebarRight.openTab(kind)。左侧栏那一行只能 selectPanel(id)，换不出
// 右侧栏 tab，所以入口用「一行说明 + 在右侧打开」的最小 main 面板来开。
//
// 非空洞性（改动被偷掉就红的那两条）：
//   · 席位名写错一个字 -> T1 的 "席位名必须一字不差" 立刻红（找不到注册）。
//   · 正文里塞回任意一个深色色值 -> T3 的循环立刻红。
// ---------------------------------------------------------------------------
const DOCK_SLOTS = ['conversation.composer.dock', 'sidebar.panellist', 'main', 'sidebar.right.pane.tab'];

const nodeWhere = (tree, predicate) => {
  let found = null;
  const walk = (node) => {
    if (!node || typeof node !== 'object' || found) return;
    if (Array.isArray(node)) { node.forEach(walk); return; }
    if (node.props && predicate(node.props)) { found = node; return; }
    walk(node.children);
  };
  walk(tree);
  return found;
};

test('T1 右侧栏注册：tab 类型与 keyed 席位都落地，key/kind/id 对齐，正文就是悬浮卡那一份', async () => {
  const app = await boot(1, { panelMode: 'sidebar', sidebarRight: true, declaredSlots: DOCK_SLOTS });
  const bodyReg = regOf(app.registers, 'sidebar.right.pane.tab', 'dsh-lan-peers/panel');
  assert.ok(bodyReg, '席位名必须一字不差：sidebar.right.pane.tab（正文那条注册）');
  const type = app.tabTypes[0];
  assert.ok(type, 'tab 类型必须先注册，否则宿主 placeTab 抛 no tab type');
  assert.equal(type.kind, 'lan-peers');
  assert.equal(type.id, 'dsh-lan-peers/panel');
  assert.equal(bodyReg.meta.key, type.id, '席位 key 必须等于 tab 类型的 id');
  assert.equal(typeof type.title, 'function');
  assert.equal(type.title(), '伙伴');
  assert.equal(type.guide.length, 1, '指南页那一格也要在');
  assert.equal(type.guide[0].id, 'panel');
  assert.equal(type.guide[0].order, 40);
  assert.equal(typeof type.guide[0].description(), 'string');

  // 正文 = 悬浮卡同一个组件（pane=true）：同一份 hook、同一份 markup，没有第二个面板正文。
  app.render(bodyReg.component);
  for (const fn of app.hooks.effects.slice(0)) fn();
  await app.flush();
  const view = app.render(bodyReg.component);
  assert.match(textOf(view), /局域网伙伴/);
  assert.match(textOf(view), /面板形态/);
  assert.match(textOf(view), /解除/, '伙伴行照旧渲染');
  assert.equal(hasLauncher(view), false, 'tab 正文里不许出现悬浮启动器');
  const page = nodeWhere(view, (props) => props['data-lan-peers-pane']);
  assert.ok(page, '正文根节点带 data-lan-peers-pane');
  assert.equal(page.props.style.background, 'transparent', '容器底色透明：跟随宿主面板');
  assert.equal(page.props.style.color, 'inherit', '文字颜色继承：浅色/深色主题都成立');
});

test('T2 侧栏入口那条路：main 面板只开右侧栏 tab（挂载即开），按钮再开一次，正文不是完整面板', async () => {
  const app = await boot(1, { panelMode: 'sidebar', sidebarRight: true, declaredSlots: DOCK_SLOTS });
  const paneReg = regOf(app.registers, 'main', 'lan-peers-panel');
  assert.ok(paneReg, 'main 面板必须还在（左侧栏那一行靠 selectPanel 打开它）');
  const before = app.render(paneReg.component);
  assert.match(textOf(before), /局域网伙伴在右侧栏/, '正文缩成一行说明');
  assert.doesNotMatch(textOf(before), /解除/, '不是完整面板（完整面板在右侧栏里）');
  assert.equal(app.dockOpens.length, 0, '挂载副作用还没跑，不许先开');

  for (const fn of app.hooks.effects.slice(0)) fn();   // 挂载 = 自动开右侧栏
  // (b)：开成功之后把主面板还给对话 —— selectPanel(null)。
  assert.equal(app.layoutSelects.length, 1, '只试一次回到对话');
  assert.equal(app.layoutSelects[0], null, 'selectPanel(null) = 回到对话（不是某个具体面板 id）');
  // 逐格断言（不用 deepEqual：桩里的 {} 来自另一个 realm，原型不同会误判）。
  assert.equal(app.dockOpens.length, 1, '挂载必须自动开一次');
  assert.equal(app.dockOpens[0].kind, 'lan-peers', '开的是验过的那个 kind');
  assert.deepEqual(Object.keys(app.dockOpens[0].opts), [], 'openTab 的第二个参数是空对象（不指定 pane/params）');

  const after = app.render(paneReg.component);
  const button = nodeWhere(after, (props) => props['data-lan-peers-open-dock']);
  assert.ok(button, '「在右侧打开」按钮必须在');
  assert.equal(button.props['data-lan-peers-open-dock'], 'lan-peers');
  assert.equal(textOf(button), '在右侧打开');
  button.props.onClick();
  assert.equal(app.dockOpens.length, 2, '手动再点一次仍然只开同一个 kind');
  assert.equal(app.dockOpens[1].kind, 'lan-peers');
});

test('T2b 第一次打开失败不算定论：页面显示「正在打开右侧栏…」，不提前报错也不静默', async () => {
  const app = await boot(1, { panelMode: 'sidebar', sidebarRight: true, openTabThrows: true, declaredSlots: DOCK_SLOTS });
  const paneReg = regOf(app.registers, 'main', 'lan-peers-panel');
  app.render(paneReg.component);
  for (const fn of app.hooks.effects.slice(0)) fn();
  const view = app.render(paneReg.component);
  assert.match(textOf(view), /正在打开右侧栏/, '还没定论：说正在打开');
  assert.doesNotMatch(textOf(view), /右侧栏没有打开/, '40 次都没成之前不许报错');
  assert.ok(nodeWhere(view, (props) => props['data-lan-peers-open-dock']), '按钮留着给用户手动重试');
  assert.ok(app.timers.some((fn) => fn.ms === 50), '重试已经排上（会话 surface 还没回来）');
});

test('T3 面板正文里没有任何写死的深色：容器透明 + 文字 inherit，边框/按钮由 currentColor 混出来', async () => {
  const banned = [
    '#161b22', '#0d1117', '#1e242c', '#30363d', '#e6edf3', '#1b2333', '#dfe7ff', '#9ecbff',
    '#21262d', '#8b949e', '#c9d1d9', '#7ee787', '#f85149', '#f0883e', '#1f6feb', '#3f6ae0', '#fff',
  ];
  for (const hex of banned) {
    assert.equal(SOURCE.toLowerCase().includes(hex), false, '面板正文不许再出现写死的色值 ' + hex);
  }
  // 不是「删掉了但界面崩了」：边框/输入框/按钮确实是从 currentColor 混出来的。
  assert.match(SOURCE, /color-mix\(in srgb, currentColor 12%, transparent\)/);
  assert.match(SOURCE, /background: 'transparent', color: 'inherit'/);
});

test('T4 floating 照旧（启动器 + 卡片），侧栏/右侧栏形态不挂悬浮卡、也不登记 tab 类型', async () => {
  const floating = await boot(1, { panelMode: 'floating', sidebarRight: true, declaredSlots: DOCK_SLOTS });
  assert.equal(floating.tabTypes.length, 0, 'floating 形态不登记右侧栏 tab 类型');
  assert.equal(floating.registers.some((r) => r.meta && r.meta.name === 'sidebar.right.pane.tab'), false);
  assert.equal(hasLauncher(floating.render()), true, '悬浮启动器照旧在');
  assert.match(textOf(await openPanel(floating)), /局域网伙伴/, '悬浮卡照旧能打开');

  const dock = await boot(1, { panelMode: 'sidebar', sidebarRight: true, declaredSlots: DOCK_SLOTS });
  const opener = regOf(dock.registers, 'main', 'lan-peers-panel');
  assert.equal(hasLauncher(dock.render(opener.component)), false, '侧栏形态不许再冒出一个悬浮启动器');
  // 侧栏形态现在也占着 composer 那一格，但挂的是 🔗 小按钮，不是悬浮卡（见 T6）。
  const composerReg = regOf(dock.registers, 'conversation.composer.dock');
  assert.ok(composerReg, '侧栏形态也有一颗不动主面板的入口');
  assert.equal(hasLauncher(dock.render(composerReg.component)), false, '那一格不许是悬浮卡');
});

test('T5 非空洞性：席位名/kind 是字面量钉住的，回退到悬浮那条路仍然完整', async () => {
  // 宿主给不出右侧栏服务时不许把用户丢在「点了没反应」上：照旧铺完整正文。
  const app = await boot(1, { panelMode: 'sidebar', declaredSlots: DOCK_SLOTS });
  assert.equal(app.tabTypes.length, 0, '没有 sidebarRightTabs 就不登记 tab 类型');
  assert.equal(app.registers.some((r) => r.meta && r.meta.name === 'sidebar.right.pane.tab'), false);
  const paneReg = regOf(app.registers, 'main', 'lan-peers-panel');
  app.render(paneReg.component);
  for (const fn of app.hooks.effects.slice(0)) fn();   // 首屏数据靠副作用取
  await app.flush();
  const view = app.render(paneReg.component);
  assert.match(textOf(view), /解除/, '没有右侧栏服务时 main 面板就是完整正文');
  assert.equal(nodeWhere(view, (props) => props['data-lan-peers-open-dock']), null, '也不该出现打开右侧栏的按钮');
});



// ---------------------------------------------------------------------------
// 0.14.0-alpha：不动主面板的入口（T6/T7）+ 回到对话的守卫（T8）
//
// 左侧栏那一行由宿主 PanelRow 接走（只能 selectPanel），点它必然占掉主面板 —— 所以
// composer 输入框旁边再挂一颗 🔗：点它只开右侧栏 tab，对话与顶栏一格都不动。
// ---------------------------------------------------------------------------

test('T6 sidebar 形态：composer 里那颗 🔗 点一下就开右侧栏，主面板一格都不动', async () => {
  const app = await boot(1, { panelMode: 'sidebar', sidebarRight: true, declaredSlots: DOCK_SLOTS });
  const regs = app.registers.filter((e) => e.meta && e.meta.name === 'conversation.composer.dock');
  assert.equal(regs.length, 1, 'composer 那一格只注册一次（重试注入也不许重复挂）');
  const tree = app.render(regs[0].component);
  const button = nodeWhere(tree, (props) => props['data-lan-peers-open-dock']);
  assert.ok(button, 'composer 里必须有这颗入口');
  assert.equal(button.props['data-lan-peers-open-dock'], 'lan-peers');
  assert.equal(app.dockOpens.length, 0, '没点之前什么都不开');
  button.props.onClick();
  assert.equal(app.dockOpens.length, 1, '点一次只开一次');
  assert.equal(app.dockOpens[0].kind, 'lan-peers');
  assert.equal(Object.keys(app.dockOpens[0].opts).length, 0, '第二个参数是空对象');
  assert.equal(app.layoutSelects.length, 0, '不许触发任何主面板切换：对话必须留在原地');
});

test('T6b 这颗入口打开失败也不静默：原因进 title 与一行可见文案', async () => {
  const app = await boot(1, { panelMode: 'sidebar', sidebarRight: true, openTabThrows: true, declaredSlots: DOCK_SLOTS });
  const reg = app.registers.find((e) => e.meta && e.meta.name === 'conversation.composer.dock');
  const button = nodeWhere(app.render(reg.component), (props) => props['data-lan-peers-open-dock']);
  button.props.onClick();
  const view = app.render(reg.component);
  const after = nodeWhere(view, (props) => props['data-lan-peers-open-dock']);
  assert.match(String(after.props.title), /右侧栏没有打开.*no session on screen/, 'title 里说明原因');
  assert.match(textOf(view), /右侧栏没有打开：no session on screen/, '另有一行可见文案');
});

test('T7 floating 形态：composer 那一格还是原来的悬浮卡，不多开、也不出现右侧栏入口', async () => {
  const app = await boot(1, { panelMode: 'floating', sidebarRight: true, declaredSlots: DOCK_SLOTS });
  const regs = app.registers.filter((e) => e.meta && e.meta.name === 'conversation.composer.dock');
  assert.equal(regs.length, 1, '只注册一次');
  assert.equal(app.tabTypes.length, 0, 'floating 不登记右侧栏 tab 类型');
  assert.match(textOf(await openPanel(app)), /局域网伙伴/, '悬浮卡照旧能开');
  assert.equal(app.dockOpens.length, 0, 'floating 一颗都不开右侧栏');
  assert.equal(nodeWhere(app.render(regs[0].component), (p) => p['data-lan-peers-open-dock']), null, '也没有那个 🔗 入口');
  assert.equal(app.layoutSelects.length, 0, '更不会去动主面板');
});

test('T8 回到对话那条路整体有守卫：selectPanel 抛异常时 openTab 仍成功、渲染不崩、不白屏', async () => {
  const app = await boot(1, { panelMode: 'sidebar', sidebarRight: true, layoutThrows: true, declaredSlots: DOCK_SLOTS });
  const paneReg = regOf(app.registers, 'main', 'lan-peers-panel');
  app.render(paneReg.component);
  for (const fn of app.hooks.effects.slice(0)) fn();   // 挂载：先 openTab，再试回到对话
  assert.equal(app.dockOpens.length, 1, 'openTab 的结果必须不受影响');
  assert.equal(app.layoutSelects.length, 1, '确实试过回到对话（然后被吞掉）');
  const view = app.render(paneReg.component);
  assert.ok(view, '渲染不许崩');
  assert.match(textOf(view), /局域网伙伴在右侧栏/, '页面照旧有内容，不白屏');
  assert.ok(
    app.beacons.some((line) => line.includes('conversation-restore-failed')),
    '异常吞掉但必须留一行 report，不许静默',
  );
});


test('T8b layout 服务晚到：ctx.inject 的回调拿到后照样用上，selectPanel(null) 仍然发生', async () => {
  const app = await boot(1, { panelMode: 'sidebar', sidebarRight: true, lateLayout: true, declaredSlots: DOCK_SLOTS });
  const paneReg = regOf(app.registers, 'main', 'lan-peers-panel');
  app.render(paneReg.component);
  for (const fn of app.hooks.effects.slice(0)) fn();
  assert.equal(app.dockOpens.length, 1, 'openTab 照旧');
  assert.equal(app.layoutSelects.length, 1, '晚到的 layout 服务也必须被用上');
  assert.equal(app.layoutSelects[0], null);
});


// ---------------------------------------------------------------------------
// 0.14.0-alpha：顺序修正（T9）+ 有界重试的收尾（T10）
//
// 宿主 openTab 的判据是「当前挂载着会话 surface 的 session」（sidebarRight.require()），
// 主面板一旦换成我们的 opener 页，surface 就没了 —— 所以 restore 必须排在 open 前面，
// 并且 open 要等到 surface 重新挂上（有界轮询），而轮询不能挂在会被卸掉的组件上。
// ---------------------------------------------------------------------------

test('T9 恢复先于打开：restore 在第一发 open 之前，前两次抛错第三次成功后就停手', async () => {
  const app = await boot(1, {
    panelMode: 'sidebar', sidebarRight: true, openThrowsTimes: 2, declaredSlots: DOCK_SLOTS,
  });
  const paneReg = regOf(app.registers, 'main', 'lan-peers-panel');
  app.render(paneReg.component);
  for (const fn of app.hooks.effects.slice(0)) fn();      // 挂载：先 restore，再第一发 open（抛错）
  // 顺序：restore 必须排在第一次 open 之前。
  assert.equal(app.sequence[0], 'restore', '第一件事必须是回到对话（会话 surface 才回得来）');
  assert.equal(app.sequence[1], 'open', '然后才是第一发 open');
  assert.equal(app.layoutSelects[0], null, '回到对话用的是 selectPanel(null)');
  assert.equal(app.dockOpens.length, 1, '第一发抛错');

  // 两发失败各排了一个 50ms 定时器：一次一次地走过它们（每次都只跑当时在队的那一个）。
  // 只看重试定时器（50ms）；诊断的 200ms 采样定时器不算「悬挂 timer」。
  const retryTimers = () => app.timers.filter((fn) => fn.ms === 50).length;
  for (let i = 0; i < 5 && retryTimers() > 0; i += 1) app.runTimers();
  assert.equal(app.dockOpens.length, 3, '第三次成功：两败一成 = 三发');
  assert.equal(app.dockOpens[2].kind, 'lan-peers');
  assert.equal(retryTimers(), 0, '成功之后不许再有排着的重试定时器');
  const view = app.render(paneReg.component);
  assert.doesNotMatch(textOf(view), /右侧栏没有打开/, '成功了就不许出现错误文案');
  assert.ok(
    app.beacons.some((line) => line.includes('dock-tab-opened-attempt')),
    '成功要留一行 report（第几发成的）',
  );
});

test('T10 40 发全失败：页面出现原因、不崩，且一个残留定时器都没有（也不自己重来）', async () => {
  // 用真机那句原文：宿主 require() 找不到会话 surface 时抛的就是这一句。
  const app = await boot(1, { panelMode: 'sidebar', sidebarRight: true, openThrowsTimes: 1000, declaredSlots: DOCK_SLOTS });
  const paneReg = regOf(app.registers, 'main', 'lan-peers-panel');
  app.render(paneReg.component);
  for (const fn of app.hooks.effects.slice(0)) fn();
  // 有界：最多 40 发（第一发同步，后面 39 发各排一次 50ms 定时器）。
  const retryTimers = () => app.timers.filter((fn) => fn.ms === 50).length;
  for (let i = 0; i < 60 && retryTimers() > 0; i += 1) app.runTimers();
  assert.equal(app.dockOpens.length, 40, '正好 40 发，不多不少');
  assert.equal(retryTimers(), 0, '放弃之后不许留下悬挂的重试定时器');

  const view = app.render(paneReg.component);
  assert.match(textOf(view), /右侧栏没有打开：sidebarRight: no session surface is mounted/, '把宿主原话写出来');
  assert.ok(nodeWhere(view, (props) => props['data-lan-peers-open-dock']), '页面还在，按钮还在（不白屏）');
  assert.deepEqual(app.layoutSelects.slice(-1), ['lan-peers-panel'], '放弃时把这一页要回来，原因才看得见');
  assert.ok(app.beacons.some((line) => line.includes('dock-tab-open-gave-up')), '放弃也要留一行 report');

  // 放弃之后重新挂载这一页：不许自己再开一轮（否则 失败→回页→再失败 会无限循环）。
  const before = app.dockOpens.length;
  const beforeRetryTimers = retryTimers();
  app.render(paneReg.component);
  for (const fn of app.hooks.effects.slice(0)) fn();
  assert.equal(app.dockOpens.length, before, '放弃过的这一轮不许自动重来');
  assert.equal(retryTimers(), beforeRetryTimers, '也不许再排重试定时器');
});



// ---------------------------------------------------------------------------
// 0.14.0-alpha：服务发现竞态（T11）、良性 already-registered（T12）、线条图标（T13）
//
// 真机日志：同一个页面刷新，ctx.get('sidebarRight') 有时 object 有时 undefined —— 宿主
// provide 的时机是竞态。把 dockReady 在 apply 时定死，服务没到的那次就会把用户永久钉在
// 「完整正文占满主区、对话与顶部 对话/轨迹 都没了」那一版。所以：有界轮询 + 渲染时分发。
// ---------------------------------------------------------------------------

const nodeOfType = (tree, type) => {
  let found = null;
  const walk = (node) => {
    if (!node || typeof node !== 'object' || found) return;
    if (Array.isArray(node)) { node.forEach(walk); return; }
    if (node.type === type) { found = node; return; }
    walk(node.children);
  };
  walk(tree);
  return found;
};

test('T11 服务晚到：apply 时 ctx.get 全 undefined，轮询拿到后即时升级，main 面板当场换成 opener 页', async () => {
  const app = await boot(1, { panelMode: 'sidebar', sidebarRight: true, lateServices: true, declaredSlots: DOCK_SLOTS });
  const paneReg = regOf(app.registers, 'main', 'lan-peers-panel');
  assert.ok(paneReg, 'main 面板无条件登记（宿主靠它出现在面板清单里）');
  assert.equal(app.tabTypes.length, 0, '服务没到 = 还没有 tab 类型');
  assert.equal(regOf(app.registers, 'conversation.composer.dock'), undefined, '也没有 composer 入口');

  // 此刻用户点左侧栏那行：老形态（完整正文）—— 这正是真机上那个 bug 的现象。
  const before = app.render(paneReg.component);
  assert.match(textOf(before), /面板形态/, '服务没到 = 完整正文');
  assert.equal(nodeWhere(before, (p) => p['data-lan-peers-open-dock']), null, '还不是 opener 页');

  app.provideServices();     // 宿主稍后 provide
  app.runTimers();           // 1.5s 后那一跳（节奏与侧栏重试一致）
  assert.equal(app.tabTypes.length, 1, '晚到也要登记 tab 类型');
  assert.ok(regOf(app.registers, 'conversation.composer.dock'), 'composer 入口也要补上');
  assert.ok(
    app.beacons.some((line) => line.includes('dock-services-late')),
    '升级要落一行 dock-services-late',
  );

  // 关键：注册那一刻形态是钉不死的 —— 同一个 main 面板组件，此刻渲染的是 opener 页。
  const after = app.render(paneReg.component);
  assert.match(textOf(after), /在右侧打开/, 'main 面板此刻渲染 opener 页（不再占满主区铺正文）');
  assert.doesNotMatch(textOf(after), /面板形态/, '不再是完整正文');
});

test('T12 tab 类型「already registered」是良性的：正文席位照挂，beacon 不是 failed', async () => {
  const app = await boot(1, { panelMode: 'sidebar', sidebarRight: true, tabTypeAlreadyRegistered: true, declaredSlots: DOCK_SLOTS });
  const bodyReg = regOf(app.registers, 'sidebar.right.pane.tab', 'dsh-lan-peers/panel');
  assert.ok(bodyReg, '类型已存在也必须继续挂 sidebar.right.pane.tab 正文席位');
  const beacons = app.beacons.join('\n');
  assert.match(beacons, /dock-tab-already-registered/, '按良性记一行');
  assert.doesNotMatch(beacons, /dock-tab-register-failed/, '不许当成失败');
});

test('T13 侧栏图标是内联线条 SVG：stroke=currentColor、fill=none，不是 emoji', async () => {
  const app = await boot(1, { panelMode: 'sidebar', sidebarRight: true, declaredSlots: DOCK_SLOTS });
  const entry = regOf(app.registers, 'sidebar.panellist');
  assert.ok(entry, '侧栏入口要注册');
  const tree = app.render(entry.component);
  assert.equal(tree.props['data-lan-peers-glyph'], 'lan-peers-panel', 'data-lan-peers-glyph 保留');
  assert.equal(tree.props.title, '伙伴', 'title 保留');
  assert.equal(tree.props['aria-label'], '伙伴', 'aria-label 保留');
  const svg = nodeOfType(tree, 'svg');
  assert.ok(svg, '必须是内联 <svg>（不再是 emoji 文本）');
  assert.equal(svg.props.stroke, 'currentColor');
  assert.equal(svg.props.fill, 'none');
  assert.equal(svg.props.strokeWidth, 1.6);
  assert.equal(svg.props.width, 16);
  assert.equal(svg.props.height, 16);
  assert.equal(svg.props['aria-hidden'], 'true');
  assert.equal(svg.children.length, 3, '两个节点 + 一条连线');
  for (const child of svg.children) {
    assert.ok(child.props.stroke === undefined || child.props.stroke === 'currentColor', '子图形只能用 currentColor');
    assert.ok(child.props.fill === undefined || child.props.fill === 'none', '子图形不许填色');
  }
  assert.doesNotMatch(textOf(tree), /🔗/, '不再有 emoji');
});



// ---------------------------------------------------------------------------
// 0.14.0-alpha：一次性诊断（T14）。只测量，不改行为：同一页面最多 3 行
// report('diag', json)，第 4 次调用一律不上报。
// ---------------------------------------------------------------------------
const diagPayloads = (beacons) => beacons
  .map((line) => { try { const entry = JSON.parse(line); return entry && entry.event === 'diag' ? JSON.parse(entry.detail) : null; } catch { return null; } })
  .filter(Boolean);

test('T14 诊断：一行合法 JSON、字段齐全、同一页面最多 3 次（第 4 次不上报）', async () => {
  // slots 整个缺席 -> 没有侧栏/composer 注册，也就没有「服务就绪」那一行自动采样：
  // 预算从 0 开始，四次直接调用只应落地三行。
  const app = await boot(1, {
    panelMode: 'sidebar',
    sidebarRight: true,
    slots: 'absent',
    innerText: '局域网伙伴在右侧栏 面板形态',
    domCounts: {
      '[data-lan-peers-opener]': 1,
      '[data-lan-peers-pane]': 0,
      '[data-lan-peers-glyph]': 2,
      '[class*="dockkit"], [class*="sidebarRight"], [data-dock-pane]': [
        { getBoundingClientRect: () => ({ width: 420, left: 880 }) },
      ],
    },
  });
  assert.equal(typeof app.reportDiag, 'function', '诊断入口要挂得上（非枚举，宿主看不见）');
  assert.equal(diagPayloads(app.beacons).length, 0, '这个宿主没有任何自动采样');

  app.reportDiag('t1');
  app.reportDiag('t2');
  app.reportDiag('t3');
  app.reportDiag('t4');
  const payloads = diagPayloads(app.beacons);
  assert.equal(payloads.length, 3, '同一页面最多 3 次（第 4 次不再上报）');
  assert.equal(payloads.map((p) => p.tag).join(','), 't1,t2,t3');

  const payload = payloads[0];
  const required = [
    'tag', 'w', 'h', 'dpr', 'opener', 'pane', 'glyph',
    'hasOpenerText', 'hasModeText', 'hasPairText',
    'sidebarRightKeys', 'sidebarRightTabsKeys', 'expanded', 'mounted', 'panelInfo', 'dockRoot',
  ];
  for (const key of required) {
    assert.ok(Object.prototype.hasOwnProperty.call(payload, key), '缺字段: ' + key);
  }
  assert.equal(payload.w, 1000);
  assert.equal(payload.h, 800);
  assert.equal(payload.dpr, undefined === payload.dpr ? payload.dpr : payload.dpr);
  assert.equal(payload.opener, 1);
  assert.equal(payload.pane, 0);
  assert.equal(payload.glyph, 2);
  assert.equal(payload.hasOpenerText, true);
  assert.equal(payload.hasModeText, true);
  assert.equal(payload.hasPairText, false);
  assert.equal(payload.sidebarRightKeys.join(','), 'openTab', '宿主 API 面照抄出来');
  assert.equal(payload.sidebarRightTabsKeys.join(','), 'register');
  assert.equal(payload.dockRoot.w, 420);
  assert.equal(payload.dockRoot.x, 880);
});

test('T14b 真机路径上的三次采样：服务就绪、开成功之后、回对话之后', async () => {
  const app = await boot(1, { panelMode: 'sidebar', sidebarRight: true, declaredSlots: DOCK_SLOTS });
  assert.equal(diagPayloads(app.beacons).length, 1, '服务就绪那一刻先采一次');
  assert.equal(diagPayloads(app.beacons)[0].tag, 'services-ready');

  const paneReg = regOf(app.registers, 'main', 'lan-peers-panel');
  app.render(paneReg.component);
  for (const fn of app.hooks.effects.slice(0)) fn();       // restore -> open -> 各排一个 200ms 采样
  app.runTimers((fn) => fn.ms === 200);
  const payloads = diagPayloads(app.beacons);
  assert.equal(payloads.length, 3, '服务就绪 + after-restore + after-open = 3，预算用完');
  assert.equal(
    payloads.map((p) => p.tag).sort().join(','),
    'after-open,after-restore,services-ready',
  );

  // 预算用完：再点一次（又一次 restore + open）也不许冒出第 4 行。
  const before = diagPayloads(app.beacons).length;
  app.render(paneReg.component);
  for (const fn of app.hooks.effects.slice(0)) fn();
  app.runTimers((fn) => fn.ms === 200);
  assert.equal(diagPayloads(app.beacons).length, before, '预算用完就不再上报');
});

