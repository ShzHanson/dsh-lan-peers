// dsh-lan-peers · 完整面板的「嵌入模式」（iframe）+ 跟随主题的配色 + 设置页的面板形态。
//
// 三件事在这里兜住：
//   1) 面板脚本读到 window.__dshLanPeersEmbedded 时走嵌入分支：不挂启动器、常开、
//      position:static/relative + 撑满、不拖动、不恢复位置、没有关闭键；
//   2) 配色只剩 4 个语义色（其余全部跟随宿主主题）；
//   3) 设置页有「面板形态」两颗按钮，点击只 POST { panelMode } 这一格，失败有可见提示。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { PANEL_SCRIPT } from './admin.mjs';
import { PANEL_EMBED_HTML, servePanelEmbed } from './index.js';
import { t } from './i18n.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ADMIN_SOURCE = fs.readFileSync(path.join(HERE, 'admin.mjs'), 'utf8');

function makeElement(tag) {
  const cache = new Map();
  const el = {
    tagName: String(tag).toUpperCase(),
    id: '', className: '', textContent: '', value: '', placeholder: '', maxLength: 0,
    style: {}, disabled: false, children: [], listeners: new Map(),
    offsetWidth: 96, offsetHeight: 36, onclick: null,
    appendChild(child) { this.children.push(child); return child; },
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    },
    removeEventListener() {},
    setPointerCapture() {},
    releasePointerCapture() {},
    getBoundingClientRect() { return { left: 0, top: 0, width: this.offsetWidth, height: this.offsetHeight }; },
    querySelector(selector) {
      const id = String(selector).replace(/^#/, '');
      if (!cache.has(id)) cache.set(id, makeElement('div'));
      return cache.get(id);
    },
    setAttribute() {},
  };
  let html = '';
  Object.defineProperty(el, 'innerHTML', {
    get: () => html,
    set: (value) => { html = value; if (value === '') el.children.length = 0; },
  });
  return el;
}

/** 跑一份面板脚本；opts.embedded 决定是否立窗口上的嵌入开关。 */
function runPanel(opts) {
  const options = opts || {};
  const calls = [];
  const created = [];
  const document = {
    head: makeElement('head'),
    body: makeElement('body'),
    hidden: false,
    createElement: (tag) => { const el = makeElement(tag); created.push(el); return el; },
  };
  const json = (body) => ({ ok: true, status: 200, json: async () => body });
  const fetchStub = async (url, init) => {
    const apiPath = String(url).replace('/api/lan-peers/', '');
    const body = init && init.body ? JSON.parse(init.body) : null;
    const method = (init && init.method) || 'GET';
    calls.push({ path: apiPath, method, body });
    if (apiPath === 'panel-ui' && method === 'POST') {
      if (options.modePostFails) {
        return { ok: false, status: 500, json: async () => ({ error: 'panel-ui-write-failed' }) };
      }
      return json({ ok: true, scale: 1, fontPx: 16, panelMode: body && body.panelMode });
    }
    if (apiPath === 'panel-ui') return json({ scale: 1, fontPx: 16, panelMode: options.panelMode || 'sidebar' });
    if (apiPath === 'state') return json({ name: 'me', instanceId: 'me-id', peers: [], pairing: null });
    if (apiPath === 'dispatch/pending') return json({ items: [] });
    if (apiPath === 'lang') return json({ lang: 'zh', effective: 'zh' });
    return json({});
  };
  const window = {
    innerWidth: 1000, innerHeight: 800, addEventListener() {}, confirm: () => true,
    localStorage: { getItem: () => null, setItem: () => {} },
  };
  if (options.embedded) window.__dshLanPeersEmbedded = true;
  const sandbox = {
    window, document, localStorage: window.localStorage, fetch: fetchStub,
    setInterval: () => 0, clearInterval: () => {},
    setTimeout: (fn) => { void fn; return 0; }, clearTimeout: () => {},
    JSON, Math, Promise, console,
  };
  vm.runInNewContext(PANEL_SCRIPT, sandbox);
  return {
    document,
    calls,
    panel: document.body.children.find((el) => el.id === 'dshLpPanel'),
    btn: document.body.children.find((el) => el.id === 'dshLpBtn'),
    styleText: document.head.children.length > 0 ? document.head.children[0].textContent : '',
    byId: (id) => created.find((el) => el.id === id),
  };
}

const settle = async (rounds) => {
  for (let i = 0; i < (rounds || 30); i += 1) await new Promise((resolve) => setTimeout(resolve, 1));
};

// ---------------------------------------------------------------------------
// ① 嵌入模式：同一份代码，不挂启动器、常开、撑满、不拖、不可关
// ---------------------------------------------------------------------------
test('嵌入模式：不创建启动器，面板常开、isEmbedded、撑满且不浮动', () => {
  const app = runPanel({ embedded: true });
  assert.equal(app.btn, undefined, '嵌入模式不许有 #dshLpBtn');
  assert.ok(app.panel, '面板本体还是那一个 #dshLpPanel');
  assert.equal(app.panel.className, 'isEmbedded', '嵌入标记落在同一个面板节点上');
  assert.equal(app.panel.style.display, 'flex', '嵌入模式装上就是打开的（不用点）');
  assert.equal(app.panel.id, 'dshLpPanel', '普通模式与嵌入模式共用同一个面板骨架');
});

test('嵌入模式的样式：static/relative + 100% 宽高 + 隐藏标题栏，脚本里没有第二份骨架', () => {
  const app = runPanel({ embedded: true });
  const css = app.styleText;
  assert.match(css, /#dshLpPanel.isEmbedded{position:relative;/, '嵌入模式不许再 fixed 浮在上面');
  assert.match(css, /width:100%/);
  assert.match(css, /height:100%/);
  assert.match(css, /#dshLpPanel.isEmbedded #dshLpPanelHead{display:none}/, '标题栏（含 × 关闭键）隐藏');
  // 同一份骨架：整份脚本里 #dshLpPanel 的 innerHTML 模板只出现一次。
  const skeletonMarks = PANEL_SCRIPT.split('<div id="dshLpPanelHead">').length - 1;
  assert.equal(skeletonMarks, 1, '面板骨架只有一份（嵌入/普通共用）');
});

test('嵌入模式的功能面不打折：照样取 token、照样拉 state / 待批准 / 文件', async () => {
  const app = runPanel({ embedded: true });
  await settle();
  const paths = app.calls.map((call) => call.path);
  assert.ok(paths.includes('state'), '嵌入模式也要拉首屏 state');
  assert.ok(paths.includes('dispatch/pending'), '待批准那条也不许少');
  assert.ok(paths.includes('files'), '文件那条也不许少');
  assert.ok(app.calls.every((call) => call.method !== 'POST' || call.path !== 'panel-ui'), '打开时不该写设置');
});

test('普通模式仍然创建启动器 #dshLpBtn，且初始是关着的（既有行为不变）', () => {
  const app = runPanel({ embedded: false });
  assert.ok(app.btn, '普通模式必须有启动器');
  assert.notEqual(app.panel.style.display, 'block', '普通模式不能自己打开');
  assert.notEqual(app.panel.style.display, 'flex', '普通模式不能自己打开');
  assert.notEqual(app.panel.className, 'isEmbedded');
});

// ---------------------------------------------------------------------------
// ② 配色：只剩 4 个语义色
// ---------------------------------------------------------------------------
test('配色跟随主题：admin.mjs 里只剩 4 个语义色，其余全是 currentColor / 宿主变量', () => {
  const hexes = ADMIN_SOURCE.match(/#[0-9a-fA-F]{6}/g) || [];
  const unique = Array.from(new Set(hexes)).sort();
  assert.deepEqual(unique, ['#1a7f37', '#9a6700', '#bc4c00', '#cf222e'], '中性色必须全部换成主题表达式');
  // 语义色有意保留，并且是浅色主题下可读的那一档 + 与 currentColor 混合（深色主题自动提亮）。
  for (const value of unique) {
    assert.match(ADMIN_SOURCE, new RegExp('color-mix\\(in srgb, ' + value + ' 75%, currentColor\\)'), value + ' 必须与 currentColor 混合');
  }
});

// ---------------------------------------------------------------------------
// ③ 设置页的「面板形态」
// ---------------------------------------------------------------------------
test('设置页有「面板形态」两颗按钮：当前值来自 GET panel-ui，点击只 POST panelMode 一格', async () => {
  const app = runPanel({ embedded: true, panelMode: 'floating' });
  await settle();
  // 当前值只在「进设置页」时才问（打开面板那条路上不许额外发请求）。
  app.panel.querySelector('#dshLpTabSettings').onclick();
  await settle();
  const sidebarBtn = app.byId('dshLpSetModeSidebar');
  const floatingBtn = app.byId('dshLpSetModeFloating');
  assert.ok(sidebarBtn && floatingBtn, '两颗按钮都要在设置页里');
  assert.equal(sidebarBtn.textContent, t('zh', 'panel.mode.sidebar'));
  assert.equal(floatingBtn.textContent, t('zh', 'panel.mode.floating'));
  assert.equal(floatingBtn.style.fontWeight, '600', '当前值来自 GET panel-ui（这里是 floating）');
  assert.equal(sidebarBtn.style.fontWeight, '400');

  sidebarBtn.onclick();
  await settle();
  const posts = app.calls.filter((call) => call.path === 'panel-ui' && call.method === 'POST');
  assert.equal(posts.length, 1, '点一次只发一次');
  assert.deepEqual(Object.keys(posts[0].body), ['panelMode'], '只发 panelMode 这一格');
  assert.equal(posts[0].body.panelMode, 'sidebar');
  const hint = app.byId('dshLpSetModeHint');
  assert.equal(hint.textContent, t('zh', 'panel.mode.saved'), '成功提示：切换后刷新页面生效');
  assert.equal(sidebarBtn.style.fontWeight, '600', '选中态跟着落定值走');
});

test('面板形态写入失败不许静默：原因写进提示行', async () => {
  const app = runPanel({ embedded: true, modePostFails: true });
  await settle();
  app.byId('dshLpSetModeFloating').onclick();
  await settle();
  const hint = app.byId('dshLpSetModeHint');
  assert.match(hint.textContent, /panel-ui-write-failed/, '失败原因必须可见');
});

// ---------------------------------------------------------------------------
// ④ 路由：GET /api/lan-peers/panel（iframe 壳）
// ---------------------------------------------------------------------------
test('GET /api/lan-peers/panel：200 + text/html + no-store + 两个 script，且不含 token', () => {
  const out = { status: 0, headers: null, body: '' };
  servePanelEmbed({}, { writeHead: (status, headers) => { out.status = status; out.headers = headers; }, end: (body) => { out.body = body; } });
  assert.equal(out.status, 200);
  assert.equal(out.headers['Content-Type'], 'text/html; charset=utf-8');
  assert.equal(out.headers['Cache-Control'], 'no-store');
  assert.ok(out.body.includes('window.__dshLanPeersEmbedded=true'), '先立嵌入开关');
  assert.ok(out.body.includes('<script src="/api/lan-peers/panel.js"></script>'), '再装同一份面板脚本');
  assert.ok(out.body.includes('background:transparent'), '底色透明：主题交给面板脚本继承');
  assert.equal(/[0-9a-f]{32}|__lanPeersToken/.test(out.body), false, '壳里不许出现任何凭据');
  assert.equal(out.body, PANEL_EMBED_HTML, '响应体就是那个冻结的模板');
});
