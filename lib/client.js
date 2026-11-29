// dsh-lan-peers · browser/desktop client half.
//
// Loaded through the app's client module loader (works for both the HTTP web UI
// and the Electron window, which runs on the `dsh-app://` scheme). One panel body,
// one live shape (panelMode in <stateDir>/config.json, read once from bootstrap):
//   floating (the only working shape) — the "伙伴" button/card, plus the panel.js
//                       stand-alone overlay as the fallback of last resort;
//   sidebar           — a left-sidebar row (sidebar.panellist) whose main panel opens
//                       the 伙伴 tab in the host's RIGHT dock (sidebar.right.pane.tab),
//                       so the conversation and its top bar stay put. Host without the
//                       right-dock service degrades to the floating shape.
// Every call goes to the host routes under /api/lan-peers/*.
window.__ModuleLoader__.load({
  id: 'dsh-lan-peers',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useCallback, useEffect, useRef, useState } = React;

    // Floating launcher: draggable and remembers where you left it. The default
    // is the bottom-right corner so it never covers the app's own settings entry.
    const POS_KEY = 'dsh-lan-peers:launcher:v1';
    const EDGE = 8;
    const clampTo = (v, lo, hi) => Math.min(Math.max(v, lo), Math.max(lo, hi));
    const readPos = () => {
      try {
        const saved = JSON.parse(window.localStorage.getItem(POS_KEY) || 'null');
        if (saved && typeof saved.x === 'number' && typeof saved.y === 'number') return saved;
      } catch {}
      return null;
    };
    const writePos = (p) => { try { window.localStorage.setItem(POS_KEY, JSON.stringify(p)); } catch {} };
    const fitPos = (x, y, w, h) => ({
      x: clampTo(x, EDGE, window.innerWidth - w - EDGE),
      y: clampTo(y, EDGE, window.innerHeight - h - EDGE),
    });

    // Diagnostics beacon: proves whether this module loaded, whether the slot
    // registration ran, and whether the component actually mounted.
    const report = (event, detail) => {
      try {
        fetch('/api/lan-peers/client-log', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          // 2000 而不是 400：一次性诊断（reportDiag）那一行要能装下完整的 JSON。
          // 其它事件本来都远短于 400，行为不变。
          body: JSON.stringify({ event, detail: detail == null ? null : String(detail).slice(0, 2000) }),
        }).catch(() => {});
      } catch {}
    };
    report('module-loaded');

    // ---- 一次性诊断（只测量，不改行为）-----------------------------------------
    // 宿主右侧栏/布局对象的只读镜像；apply 里随服务发现更新，reportDiag 只读它。
    const hostDock = { right: null, tabs: null, layout: null };
    // 同一页面最多 3 行，每个 tag 只发一次（第 4 次调用一律不再上报）。
    const DIAG_MAX = 3;
    const diagTags = {};
    let diagCount = 0;
    const diagPlain = (read) => {
      try {
        const value = read();
        if (value === undefined || value === null) return null;
        const type = typeof value;
        if (type === 'string' || type === 'number' || type === 'boolean') return value;
        if (type === 'function') return '[function]';
        return String(value).slice(0, 160);
      } catch { return null; }
    };
    // 采一行现场事实：我们自己三块在不在、正文是哪一版、宿主右侧栏 API 面与几何。
    // 整段 try/catch：诊断永远不许影响既有逻辑。
    function reportDiag(tag) {
      try {
        if (diagCount >= DIAG_MAX) return;
        if (Object.prototype.hasOwnProperty.call(diagTags, tag)) return;
        diagTags[tag] = true;
        diagCount += 1;
        const countOf = (selector) => {
          try {
            if (typeof document.querySelectorAll !== 'function') return null;
            return document.querySelectorAll(selector).length;
          } catch { return null; }
        };
        const innerText = (() => {
          try { return String((document.body && document.body.innerText) || ''); } catch { return ''; }
        })();
        const keysOf = (value) => {
          try { return value && typeof value === 'object' ? Object.keys(value).sort() : null; } catch { return null; }
        };
        const dockRoot = (() => {
          try {
            const nodes = document.querySelectorAll('[class*="dockkit"], [class*="sidebarRight"], [data-dock-pane]');
            const first = nodes && nodes[0];
            if (!first) return null;
            const rect = typeof first.getBoundingClientRect === 'function' ? first.getBoundingClientRect() : null;
            if (!rect) return null;
            return { w: Math.round(rect.width), x: Math.round(rect.left) };
          } catch { return null; }
        })();
        report('diag', JSON.stringify({
          tag,
          w: diagPlain(() => window.innerWidth),
          h: diagPlain(() => window.innerHeight),
          dpr: diagPlain(() => window.devicePixelRatio),
          opener: countOf('[data-lan-peers-opener]'),
          pane: countOf('[data-lan-peers-pane]'),
          glyph: countOf('[data-lan-peers-glyph]'),
          hasOpenerText: innerText.indexOf('局域网伙伴在右侧栏') !== -1,
          hasModeText: innerText.indexOf('面板形态') !== -1,
          hasPairText: innerText.indexOf('建立伙伴关系') !== -1,
          sidebarRightKeys: keysOf(hostDock.right),
          sidebarRightTabsKeys: keysOf(hostDock.tabs),
          expanded: diagPlain(() => hostDock.right.expanded),
          mounted: diagPlain(() => {
            const value = hostDock.right.mounted;
            return value && typeof value.get === 'function' ? value.get() : value;
          }),
          panelInfo: diagPlain(() => {
            const info = hostDock.layout && hostDock.layout.panelInfo;
            return info && typeof info.get === 'function' ? info.get() : info;
          }),
          dockRoot,
        }));
      } catch (error) {
        try { report('diag-failed', error && (error.message || error)); } catch {}
      }
    }
    try {
      window.addEventListener('error', (e) => report('window-error', (e && (e.message || e.error)) || 'unknown'));
      window.addEventListener('unhandledrejection', (e) => report('unhandled-rejection', (e && e.reason) || 'unknown'));
    } catch {}

    // S3：管理接口要会话 token。panel.js（本机回环 host 直出的脚本）加载时会把它设到
    // window.__lanPeersToken；但**桌面（Electron/React 半）根本不加载 panel.js**，于是自
    // 0.8.3 起面板一直是空的（0.8.5-α 真机 bug）。所以这里补一条凭据获取路径：
    // 没有 token 时先 GET /api/lan-peers/bootstrap（服务端只认回环 Host + 同源页面），
    // 拿到后缓存进 window 并**重放**原请求；同一会话只取一次。bootstrap 也失败才降级成
    // 原来的 no-admin-token（调用方按既有 800ms 单次重试口径处理，不刷屏、不白屏）。
    const adminToken = () => (typeof window.__lanPeersToken === 'string' ? window.__lanPeersToken : '');
    // 0.14.0-alpha：bootstrap 现在多带一格 panelMode（只读）。开局这一发同时拿 token 与
    // 面板形态 —— 不另开配置请求，也不在客户端建第二份配置。
    let bootstrapPromise = null;
    const bootstrapBody = () => {
      if (!bootstrapPromise) {
        bootstrapPromise = fetch('/api/lan-peers/bootstrap', { method: 'GET' })
          .then((res) => (res.ok ? res.json() : null))
          .catch((error) => {
            // 失败不缓存：调用方那一次补试还能再取一遍。
            bootstrapPromise = null;
            throw error;
          });
      }
      return bootstrapPromise;
    };
    const bootstrapToken = () => bootstrapBody().then((body) => {
      const token = body && typeof body.token === 'string' ? body.token : '';
      // 没有 token = 这次 bootstrap 不算数：作废缓存，让下一次补试真的重取。
      if (token === '') {
        bootstrapPromise = null;
        throw new Error('bootstrap returned no token');
      }
      window.__lanPeersToken = token;
      return token;
    });
    // 401 自愈必须**真的重取**：bootstrapPromise 里可能缓存着插件重启前那枚旧 token，
    // 直接复用等于拿旧 token 再撞一次 401。
    const refreshToken = () => { bootstrapPromise = null; return bootstrapToken(); };
    const sendApi = (path, init, token) => {
      const options = Object.assign({}, init);
      const headers = Object.assign({}, options.headers);
      headers['X-Lan-Peers-Token'] = token;
      const verb = String(options.method || 'GET').toUpperCase();
      // 写操作服务端只收 JSON（text/plain 这类简单请求一律 415）。
      if (verb !== 'GET' && verb !== 'HEAD' && !headers['Content-Type']) headers['Content-Type'] = 'application/json';
      options.headers = headers;
      return fetch('/api/lan-peers/' + path, options).then(async (res) => {
        const body = await res.json().catch(() => ({}));
        if (!res.ok) {
          // status 挂在 Error 上：401 自愈要认它（msg 文案仍是原来的 error 字符串）。
          const error = new Error(body.error || 'HTTP ' + res.status);
          error.status = res.status;
          error.body = body;
          throw error;
        }
        // 一次成功就把 burst 闸门复位：之后那一段 401 属于新故障，值得再救一次
        // （每会话 3 次的硬上限不变，所以复位不会变成死循环）。tokenBurstHealed 声明在
        // 下面，调用点都在声明之后，所以这里读它安全。
        tokenBurstHealed = false;
        return body;
      });
    };
    // 0.8.5-α 规格调整：闸门从「每会话一次」改成「每次连续 401 失败最多自愈一次（成功后
    // 重置）+ 每会话上限 3 次」。开发期频繁热重启，只救第一次等于没救；有上限所以不会打成
    // 死循环 —— 连续失败期间 burst 不复位，只有一次成功之后才有下一次机会。
    let tokenBurstHealed = false;
    let tokenHealCount = 0;
    const TOKEN_HEAL_MAX = 3;
    const api = (path, init) => {
      const token = adminToken();
      if (token !== '') {
        return sendApi(path, init, token).catch((error) => {
          // 只有 401 可能是 token 轮换（插件每次重启都换）。403/415/409 是有意义的
          // 业务答复，重试没有意义，原样上抛。
          if (!error || error.status !== 401) throw error;
          // 连续失败段里最多救一次；每会话累计 3 次封顶。
          if (tokenBurstHealed || tokenHealCount >= TOKEN_HEAL_MAX) throw error;
          tokenBurstHealed = true;
          tokenHealCount += 1;
          return refreshToken().then((fresh) => sendApi(path, init, fresh).then(
            // 自愈对用户完全无感：不弹提示，只在既有 client-log 里留一条。
            (body) => { report('token-refreshed'); return body; },
          ));
        });
      }
      // 没有 token：先取一次再重放（桌面这条路径是唯一的生路）。
      return bootstrapToken().then(
        (fresh) => sendApi(path, init, fresh),
        () => {
          // 由调用方识别 code（首屏据此安排一次重试），message 不面向用户展示。
          const error = new Error('管理接口未就绪（拿不到本机 token）');
          error.code = 'no-admin-token';
          throw error;
        },
      );
    };

    // ---- 0.14.0-alpha：面板形态（sidebar 默认 / floating 保留）------------------
    // sidebar：DSH 侧栏一个入口（sidebar.panellist —— 宿主槽位名只有一个 n："panel" + "list"）
    //          + 它点开的 main 面板；floating：今天的悬浮按钮/悬浮卡 + panel.js 直出兜底。
    // 形态存 <stateDir>/config.json 的 panelMode，客户端只从 bootstrap 读一次，
    // 注册完就定下来（切换 = 刷新页面生效）。
    const PANEL_ID = 'lan-peers-panel';
    const SIDEBAR_SLOT = 'sidebar.panellist';
    // 右侧栏（宿主 ui-sidebar-right）：一个 tab 类型 + 一个 keyed 席位。
    //   TAB_KIND  openTab/openTabIn 认的那个 kind（不能和宿主自带 kind 撞：browser/files/…）
    //   TAB_ID    tab 类型的身份，也是 'sidebar.right.pane.tab' 席位的 key（席位按 id 分发）
    //   TAB_SLOT  正文席位名，一字不差（确认于 dsh-client-ui-sidebar-right 的 slots 契约）
    const TAB_KIND = 'lan-peers';
    const TAB_ID = 'dsh-lan-peers/panel';
    const TAB_SLOT = 'sidebar.right.pane.tab';
    const COMPOSER_SLOT = 'conversation.composer.dock';
    const NS = 'lan-peers';
    const SIDEBAR_ORDER = 50;
    const MODE_SIDEBAR = 'sidebar';
    const MODE_FLOATING = 'floating';
    // 宿主没回话也不能没有面板：到点按默认形态继续（读不到 = sidebar）。
    const MODE_SETTLE_MS = 2000;
    // 槽位的声明时机不固定：先按悬浮起步，再按 8 次 × 1.5 秒（≈ 12 秒）有界重试注入。
    const SIDEBAR_RETRY_MS = 1500;
    // 右侧栏打开轮到「会话 surface 还没挂上」时的有界重试：50ms × 40 ≈ 2 秒。
    const DOCK_RETRY_MS = 50;
    const DOCK_RETRY_MAX = 40;
    const SIDEBAR_MAX_ATTEMPTS = 8;
    // 侧栏入口是否真的注册成功（inject 回调跑过）、是否已经退回悬浮。
    let sidebarFired = false;
    let fellBack = false;
    // 右侧栏服务是否就绪：**活变量**，可能在 apply 之后才变真（宿主 provide 的时机是竞态）。
    // main 面板的正文按渲染时的这个值分发，绝不在注册那一刻把形态钉死。
    let dockReady = false;
    // opener 页组件（apply 里填）：dockReady 为真时 main 面板就渲染它。
    let openerPage = null;
    // main 面板是否已经进宿主的面板登记表（决定"编辑侧栏"里能不能挑到它）。
    let mainRegistered = false;
    // 面向宿主的一格文案（侧栏入口标签）与设置区的两格：面板正文是中文直写，这里同款。
    const T = {
      panel: '伙伴',
      'panel.mode': '面板形态',
      'panel.mode.sidebar': '侧边',
      'panel.mode.floating': '悬浮',
      'panel.mode.hint': '切换后刷新页面生效',
      'panel.guide': '配对伙伴、派单、文件互传',
      'panel.openDock': '在右侧打开',
    };
    const t = (key) => (Object.prototype.hasOwnProperty.call(T, key) ? T[key] : key);
    const normalizeMode = (raw) => (typeof raw === 'string' && raw.trim().toLowerCase() === MODE_FLOATING
      ? MODE_FLOATING
      : MODE_SIDEBAR);
    let panelMode = MODE_SIDEBAR;
    const readPanelMode = () => bootstrapBody()
      .then((body) => normalizeMode(body && body.panelMode))
      // 跨站 403 / 没有 stateDir：读不到就按默认形态，绝不卡住注册。
      .catch(() => MODE_SIDEBAR);

    // 配色全部跟随宿主主题：容器透明、文字 inherit，边框/输入框/按钮一律由 currentColor
    // 混出来 —— 同一个值在浅色和深色两套主题下都成立，不写死任何一种底色。
    // --dsw-alias-* 是宿主自己的设计变量（确认于 dsh-client-ui-sidebar-right 的 CSS），
    // 拿得到就用它的层级/标签色，拿不到（老宿主）就退回 currentColor。
    const LINE = 'color-mix(in srgb, currentColor 12%, transparent)';
    const LINE_STRONG = 'color-mix(in srgb, currentColor 22%, transparent)';
    const WASH = 'color-mix(in srgb, currentColor 6%, transparent)';
    const WASH_STRONG = 'color-mix(in srgb, currentColor 12%, transparent)';
    const DIM = 'var(--dsw-alias-label-secondary, currentColor)';
    const S = {
      btn: {
        position: 'fixed', left: 16, bottom: 16, zIndex: 2147483000,
        border: '1px solid ' + LINE_STRONG,
        // 悬浮按钮压在任何页面内容上：宿主的悬浮按钮底色说了算，取不到才用 currentColor 薄薄一层。
        background: 'var(--dsw-alias-button-elevated-fill, ' + WASH_STRONG + ')',
        color: 'inherit',
        borderRadius: 999, padding: '8px 14px', fontSize: 13, cursor: 'grab',
        boxShadow: '0 6px 20px rgba(0,0,0,.18)',
        // Draggable launcher: pointer events only (no native scroll / text select).
        touchAction: 'none', userSelect: 'none', whiteSpace: 'nowrap',
      },
      panel: {
        position: 'fixed', left: 16, bottom: 64, width: 320, zIndex: 2147483000,
        background: 'var(--dsw-alias-bg-layer-1, ' + WASH_STRONG + ')',
        color: 'inherit', border: '1px solid ' + LINE,
        borderRadius: 12, padding: 14, fontSize: 13, lineHeight: 1.5,
        boxShadow: '0 12px 40px rgba(0,0,0,.28)',
        maxHeight: '70vh', overflowY: 'auto', boxSizing: 'border-box',
      },
      label: { display: 'block', margin: '8px 0 4px', color: DIM, fontSize: 12 },
      input: {
        width: '100%', boxSizing: 'border-box', background: WASH,
        border: '1px solid ' + LINE_STRONG, color: 'inherit', borderRadius: 6,
        padding: '6px 8px', fontSize: 12,
      },
      ghost: {
        marginTop: 8, background: WASH, border: '1px solid ' + LINE,
        color: 'inherit', borderRadius: 6, padding: '6px 10px', fontSize: 12, cursor: 'pointer',
      },
      primary: {
        marginTop: 8, background: WASH_STRONG, border: '1px solid ' + LINE_STRONG,
        color: 'inherit', fontWeight: 600, borderRadius: 6, padding: '6px 10px', fontSize: 12, cursor: 'pointer',
      },
      code: {
        fontSize: 20, letterSpacing: 2, color: 'inherit', fontWeight: 700, marginTop: 6,
        fontFamily: 'ui-monospace, monospace',
      },
      hint: { color: DIM, fontSize: 11, marginTop: 4 },
      peer: { borderTop: '1px solid ' + LINE, padding: '6px 0', fontSize: 12, color: 'inherit' },
      msg: { marginTop: 8, fontSize: 12, minHeight: 16, color: 'inherit', opacity: .85 },
      // 右侧栏 tab / main 面板的容器：底色透明、颜色继承 —— 宿主那块面板是什么色，
      // 正文就是什么色；滚动留给自己。
      page: {
        boxSizing: 'border-box', height: '100%', overflowY: 'auto', padding: '14px 16px',
        background: 'transparent', color: 'inherit', fontSize: 13, lineHeight: 1.5,
      },
      modeRow: { display: 'flex', gap: 6, marginTop: 2 },
      modeOn: { marginTop: 0, borderColor: 'currentColor', fontWeight: 600 },
      modeOff: { marginTop: 0, opacity: .7 },
    };

    // 一个组件两种挂法：pane=true 是侧栏 main 面板（常驻、无启动器），
    // 否则是今天的悬浮启动器 + 悬浮卡。正文 markup 只有一份（下面的 body）。
    function LanPeersPanel(props) {
      const pane = !!(props && props.pane);
      // 侧栏面板一直「打开」：首屏数据与 1s 派单轮询照今天的打开态走。
      const [open, setOpen] = useState(pane);
      const [mode, setMode] = useState(panelMode);
      const [state, setState] = useState({ name: '', peers: [], pairing: null });
      const [name, setName] = useState('');
      const [code, setCode] = useState(null);
      const [url, setUrl] = useState('');
      const [peerName, setPeerName] = useState('');
      const [pairCode, setPairCode] = useState('');
      const [msg, setMsg] = useState('');
      const [left, setLeft] = useState(0);
      const [jobs, setJobs] = useState([]);
      const [unpairing, setUnpairing] = useState('');
      const timer = useRef(null);
      // S3：panel.js 是 defer 注入的，首屏第一次 GET state 可能比它先到。token 缺失
      // 时只安排一次重试（不轮询），拿到 token 就正常加载首屏。
      const tokenRetryRef = useRef(null);
      // One UI only. The body-level panel (panel.js) is immune to the slot
      // subtree's clipping/stacking problems, so when it takes over this
      // component stands down completely instead of leaving a second button.
      const [standDown, setStandDown] = useState(false);
      useEffect(() => {
        report('component-mounted');
        if (window.__dshLanPeersPanel) setStandDown(true);
        const onStandDown = () => setStandDown(true);
        try { window.addEventListener('dsh-lan-peers:standdown', onStandDown); } catch {}
        return () => { try { window.removeEventListener('dsh-lan-peers:standdown', onStandDown); } catch {} };
      }, []);
      const btnRef = useRef(null);
      const dragRef = useRef(null);
      const skipClickRef = useRef(false);
      const [pos, setPos] = useState(null);

      const btnSize = () => {
        const el = btnRef.current;
        return { w: el ? el.offsetWidth : 96, h: el ? el.offsetHeight : 36 };
      };
      const defaultPos = () => {
        const { w, h } = btnSize();
        return fitPos(window.innerWidth - w - 16, window.innerHeight - h - 16, w, h);
      };

      // A saved position can be off-screen if the window got smaller since the
      // drag (or the drag ended near an edge) — clamp it on load, not only on
      // resize, otherwise the launcher is invisible and looks "missing".
      useEffect(() => {
        const { w, h } = btnSize();
        const saved = readPos();
        setPos(saved ? fitPos(saved.x, saved.y, w, h) : defaultPos());
      }, []);
      useEffect(() => {
        const onResize = () => setPos((current) => {
          const { w, h } = btnSize();
          const base = current || defaultPos();
          return fitPos(base.x, base.y, w, h);
        });
        window.addEventListener('resize', onResize);
        return () => window.removeEventListener('resize', onResize);
      }, []);

      const onPointerDown = (event) => {
        if (event.button !== 0) return;
        // A drag that ends off-button may never emit click; never leave the
        // swallow flag armed, or the next real click would be ignored.
        skipClickRef.current = false;
        const el = btnRef.current;
        if (!el) return;
        const rect = el.getBoundingClientRect();
        dragRef.current = {
          pointerId: event.pointerId,
          dx: event.clientX - rect.left, dy: event.clientY - rect.top,
          startX: event.clientX, startY: event.clientY,
          w: rect.width, h: rect.height, moved: false,
        };
        if (el.setPointerCapture) el.setPointerCapture(event.pointerId);
      };
      const onPointerMove = (event) => {
        const drag = dragRef.current;
        if (!drag || drag.pointerId !== event.pointerId) return;
        // 4px threshold: below it this is still a click/tap, not a drag.
        if (!drag.moved && Math.abs(event.clientX - drag.startX) + Math.abs(event.clientY - drag.startY) < 4) return;
        drag.moved = true;
        if (btnRef.current) btnRef.current.style.cursor = 'grabbing';
        setPos(fitPos(event.clientX - drag.dx, event.clientY - drag.dy, drag.w, drag.h));
      };
      const endDrag = (event) => {
        const drag = dragRef.current;
        if (!drag || drag.pointerId !== event.pointerId) return;
        dragRef.current = null;
        const el = btnRef.current;
        if (el) {
          el.style.cursor = 'grab';
          if (el.releasePointerCapture) el.releasePointerCapture(event.pointerId);
        }
        if (!drag.moved) return;               // plain click falls through to onClick
        skipClickRef.current = true;
        setPos((current) => { if (current) writePos(current); return current; });
      };
      const onKeyDown = (event) => {
        const step = event.shiftKey ? 24 : 8;
        const delta = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }[event.key];
        if (!delta) return;
        event.preventDefault();
        const { w, h } = btnSize();
        setPos((current) => {
          const base = current || defaultPos();
          const next = fitPos(base.x + delta[0], base.y + delta[1], w, h);
          writePos(next);
          return next;
        });
      };
      const panelPlacement = () => {
        const { h } = btnSize();
        const base = pos || defaultPos();
        const width = Math.min(320, window.innerWidth - 2 * EDGE);
        const left = clampTo(base.x, EDGE, window.innerWidth - width - EDGE);
        return base.y + h / 2 > window.innerHeight / 2
          ? { ...S.panel, left, width, bottom: Math.max(EDGE, window.innerHeight - base.y + 8) }
          : { ...S.panel, left, width, top: base.y + h + 8, bottom: 'auto' };
      };

      const refresh = useCallback(async () => {
        try {
          const st = await api('state');
          setState(st);
          setName((current) => current || st.name);
          // M6：state 不再回显配对码，只给 active / expiresInSec。刷新后码拿不回来，
          // 只剩倒计时 —— 码本身只在「生成配对码」那一次的响应里出现过。
          if (st.pairing && st.pairing.active) {
            const secs = Number(st.pairing.expiresInSec);
            setCode((current) => (current && current.code && current.expiresAt > Date.now()
              ? current
              : { code: '', expiresAt: Date.now() + (Number.isFinite(secs) && secs > 0 ? secs * 1000 : 0) }));
          }
        } catch (error) {
          // token 还没到（panel.js 尚未注入）：只安排一次 800ms 重试 —— 打开面板时
          // panel.js 也已经 defer 起来了，一次足够；始终拿不到就静默保持，不报错刷屏。
          if (error && error.code === 'no-admin-token') {
            if (!tokenRetryRef.current) {
              tokenRetryRef.current = setTimeout(() => {
                tokenRetryRef.current = null;
                refresh();
              }, 800);
            }
            return;
          }
          setMsg(String(error.message || error));
        }
      }, []);

      const pollJobs = useCallback(async () => {
        try {
          const out = await api('dispatch');
          setJobs(out.dispatches || []);
        } catch {
          // A missing dispatch feed is not worth an error banner.
        }
      }, []);

      useEffect(() => {
        if (!open) return;
        refresh();
        pollJobs();
        const handle = setInterval(pollJobs, 1000);
        return () => {
          clearInterval(handle);
          // 收起面板就不要再补一次首屏请求（重试只有一次，未触发就作废）。
          if (tokenRetryRef.current) {
            clearTimeout(tokenRetryRef.current);
            tokenRetryRef.current = null;
          }
        };
      }, [open, refresh, pollJobs]);

      useEffect(() => {
        if (!code || !code.expiresAt) return;
        clearInterval(timer.current);
        const tick = () => setLeft(Math.max(0, Math.floor((code.expiresAt - Date.now()) / 1000)));
        tick();
        timer.current = setInterval(tick, 1000);
        return () => clearInterval(timer.current);
      }, [code]);

      const saveName = async () => {
        setMsg('');
        try {
          const out = await api('name', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name }),
          });
          setMsg('名称已保存：' + out.name);
          refresh();
        } catch (error) {
          setMsg(String(error.message || error));
        }
      };

      const makeCode = async () => {
        setMsg('');
        try {
          const out = await api('code', { method: 'POST' });
          setCode({ code: out.code, expiresAt: out.expiresAt });
        } catch (error) {
          setMsg(String(error.message || error));
        }
      };

      const pair = async () => {
        setMsg('配对中…');
        try {
          const out = await api('pair', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ url, peerName, code: pairCode }),
          });
          setMsg('已与 ' + out.peer.name + ' 建立伙伴关系');
          setUrl('');
          setPeerName('');
          setPairCode('');
          refresh();
        } catch (error) {
          setMsg(String(error.message || error));
        }
      };

      const unpair = async (peer) => {
        const label = peer.name || peer.peerId;
        if (!window.confirm('解除与 ' + label + ' 的配对？对端在线时会同步删除。')) return;
        setMsg('解除中…');
        setUnpairing(peer.peerId);
        try {
          const out = await api('unpair', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ peerId: peer.peerId }),
          });
          const synced = !!(out.remote && out.remote.notified);
          setMsg('已解除与 ' + ((out.peer && out.peer.name) || label) + ' 的配对'
            + (synced ? '（对端已同步删除）' : '（仅本地）'));
          await refresh();
        } catch (error) {
          setMsg(String(error.message || error));
        } finally {
          setUnpairing('');
        }
      };

      // 形态切换只发这一格（既有设置路由 panel-ui），服务端回的是盘上生效值。
      // 注册发生在 apply 里，所以换了形态要刷新页面才会重跑 —— 面板上直说这一点。
      const saveMode = async (next) => {
        setMsg('');
        try {
          const out = await api('panel-ui', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ panelMode: next }),
          });
          const saved = normalizeMode(out && out.panelMode);
          setMode(saved);
          setMsg('已切换为' + (saved === MODE_FLOATING ? t('panel.mode.floating') : t('panel.mode.sidebar'))
            + '：刷新页面后生效');
        } catch (error) {
          setMsg(String(error.message || error));
        }
      };

      // 侧栏面板不理会 panel.js 的退场信号：那是悬浮形态内部的「只留一个按钮」约定。
      if (!pane && standDown) return null;

      const mm = String(Math.floor(left / 60)).padStart(2, '0');
      const ss = String(left % 60).padStart(2, '0');

      // 0.14.0-alpha：正文只有这一份 —— 悬浮卡把它塞进浮层，侧栏面板塞进主面板容器。
      const body = [
            h('div', { style: { fontWeight: 600, color: 'inherit' } }, '局域网伙伴'),
            h('label', { style: S.label }, '设备名称'),
            h('input', { style: S.input, value: name, maxLength: 64, onChange: (e) => setName(e.target.value) }),
            h('button', { style: S.ghost, onClick: saveName }, '保存名称'),
            h('label', { style: S.label }, '临时配对码'),
            h('button', { style: S.ghost, onClick: makeCode }, '生成配对码'),
            h('div', { style: S.code }, code && code.code ? code.code : (code ? '已生成' : '------')),
            h('div', { style: S.hint }, code
              ? (left > 0
                ? '已生成，剩余 ' + left + ' 秒（' + mm + ':' + ss + '）· 码只显示这一次，请现在抄下'
                : '已过期，请重新生成')
              : '生成后只显示一次，请立刻抄下（10 分钟内有效）'),
            h('label', { style: S.label }, '添加伙伴（对方地址 + 配对码）'),
            h('input', { style: S.input, placeholder: '192.168.1.10:7788', value: url, onChange: (e) => setUrl(e.target.value) }),
            h('input', { style: { ...S.input, marginTop: 6 }, placeholder: '对方名称（可选）', value: peerName, onChange: (e) => setPeerName(e.target.value) }),
            h('input', { style: { ...S.input, marginTop: 6 }, placeholder: '六位配对码', value: pairCode, onChange: (e) => setPairCode(e.target.value) }),
            h('button', { style: S.primary, onClick: pair }, '建立伙伴关系'),
            h('div', { style: { marginTop: 8 } },
              (state.peers.length ? state.peers : [{ peerId: 'x', name: '还没有伙伴', baseUrl: '' }]).map((p) =>
                h('div', {
                  key: p.peerId,
                  style: { ...S.peer, display: 'flex', gap: 6, alignItems: 'center', justifyContent: 'space-between' },
                },
                h('span', { style: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, p.name + (p.baseUrl ? ' · ' + p.baseUrl : '')),
                // Unpair is offered only for real peers, never for the placeholder row.
                state.peers.length
                  ? h('button', {
                      style: {
                        ...S.ghost, marginTop: 0, padding: '2px 8px', fontSize: 11, whiteSpace: 'nowrap', flexShrink: 0,
                        opacity: unpairing === p.peerId ? 0.5 : 1,
                        cursor: unpairing === p.peerId ? 'default' : 'pointer',
                      },
                      disabled: unpairing === p.peerId,
                      onClick: () => unpair(p),
                    }, '解除')
                  : null))),
            h('label', { style: S.label }, '派单实时状态'),
            h('div', null,
              (jobs.length ? jobs : [{ id: 'x', peer: '暂无派单记录', status: '', elapsedMs: 0, transport: '' }]).map((job) =>
                h('div', { key: job.id, style: { ...S.peer, display: 'flex', gap: 6, justifyContent: 'space-between' } },
                  h('span', null, job.peer + (job.status
                    ? ' · ' + job.status + ' · ' + Math.round((job.elapsedMs || 0) / 1000) + 's'
                    : '')),
                  // 状态不复用任何写死的红黄绿：颜色跟随主题，状态本身就在左边那行
                  // 文案里（status 是 done/error/timeout 原文），这里只用浓淡做提示。
                  h('span', {
                    style: {
                      whiteSpace: 'nowrap',
                      color: 'inherit',
                      opacity: job.status === 'done' ? 1 : .75,
                    },
                  }, job.transport || '')))),
            h('label', { style: S.label }, t('panel.mode')),
            h('div', { style: S.modeRow },
              h('button', {
                style: { ...S.ghost, ...(mode === MODE_SIDEBAR ? S.modeOn : S.modeOff) },
                'data-lan-peers-mode': MODE_SIDEBAR,
                onClick: () => saveMode(MODE_SIDEBAR),
              }, t('panel.mode.sidebar')),
              h('button', {
                style: { ...S.ghost, ...(mode === MODE_FLOATING ? S.modeOn : S.modeOff) },
                'data-lan-peers-mode': MODE_FLOATING,
                onClick: () => saveMode(MODE_FLOATING),
              }, t('panel.mode.floating'))),
            h('div', { style: S.hint }, '当前：'
              + (mode === MODE_FLOATING ? t('panel.mode.floating') : t('panel.mode.sidebar'))
              + ' · ' + t('panel.mode.hint')),
            h('div', { style: S.msg }, msg),
      ];
      const panel = open ? h('div', { style: panelPlacement() }, ...body) : null;

      if (pane) return h('div', { 'data-lan-peers-pane': PANEL_ID, style: S.page }, ...body);

      return h('div', null,
        h('button', {
          ref: btnRef,
          'data-lan-peers-launcher': '1',
          // left/top are authoritative once measured; bottom is neutralised so the
          // default rule cannot fight the drag position.
          style: pos ? { ...S.btn, left: pos.x, top: pos.y, bottom: 'auto' } : S.btn,
          title: '拖动可移动 · 方向键微调 · 点击打开',
          onPointerDown,
          onPointerMove,
          onPointerUp: endDrag,
          onPointerCancel: endDrag,
          onKeyDown,
          onClick: () => {
            if (skipClickRef.current) { skipClickRef.current = false; return; }
            setOpen((v) => !v);
          },
        }, '🔗 伙伴'),
        panel);
    }

    // 侧栏入口的图标：宿主给 {id,size,active,renderSlot}，glyph 由组件自己画。
    // 标签文案走 label()（宿主只读 id/order/label），与正文同一套中文口径。
    // 图标是内联线条图标：两个相连的节点（= 伙伴关系），stroke/fill 只用 currentColor/none
    // —— 侧栏那一条的单色线条风格靠它对齐，明暗主题都跟着宿主走。
    function LanPeersSidebarIcon(props) {
      const active = !!(props && props.active);
      const size = props && typeof props.size === 'number' ? props.size : 16;
      return h('span', {
        'data-lan-peers-glyph': PANEL_ID,
        title: t('panel'),
        'aria-label': t('panel'),
        style: {
          display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
          lineHeight: 1, opacity: active ? 1 : 0.75,
        },
      }, h('svg', {
        width: size, height: size, viewBox: '0 0 16 16',
        fill: 'none', stroke: 'currentColor', strokeWidth: 1.6,
        strokeLinecap: 'round', strokeLinejoin: 'round',
        'aria-hidden': 'true', focusable: 'false',
      },
      h('circle', { cx: 4.6, cy: 11.4, r: 2.4, stroke: 'currentColor', fill: 'none' }),
      h('circle', { cx: 11.4, cy: 4.6, r: 2.4, stroke: 'currentColor', fill: 'none' }),
      h('path', { d: 'M6.3 9.7 L9.7 6.3', stroke: 'currentColor', fill: 'none' })));
    }

    // 正文：直接嵌服务端直出的**完整面板**（群聊 / 私聊 / 设置 / 文件全套，带顶部标签页）。
    // 不重写：那份面板是既有实现，web 端用的就是它，重写等于抄一遍。iframe 同源，
    // token 由面板脚本自带（/api/lan-peers/panel 与 panel.js 同为免 token 路由）。
    const PANEL_PAGE_URL = '/api/lan-peers/panel';
    function LanPeersFrame() {
      return h('iframe', {
        src: PANEL_PAGE_URL,
        title: t('panel'),
        'data-lan-peers-frame': PANEL_ID,
        style: {
          display: 'block', width: '100%', height: '100%',
          border: 0, background: 'transparent',
        },
      });
    }

    // 右侧栏 tab 的正文：完整面板那一份。
    function LanPeersTabBody() {
      return h(LanPeersFrame);
    }

    // 入口点开的 main 面板（宿主没有右侧栏服务时的老形态）：正文同样嵌完整面板。
    function LanPeersPage() {
      return h(LanPeersFrame);
    }

    // 侧栏入口点开的 main 面板：**渲染时**才决定正文。宿主 provide 右侧栏服务的时刻是竞态
    // （同一个页面刷新，ctx.get 有时拿到有时拿不到），所以不能把形态钉死在注册那一刻 ——
    // 否则服务晚到一次，用户点左侧栏那行就永远是完整正文，把对话和顶部「对话 / 轨迹」占掉。
    function LanPeersPane() {
      if (dockReady && openerPage !== null) return h(openerPage);
      return h(LanPeersPage);
    }

    // 入口点开的 main 面板（有右侧栏服务时）：宿主左侧栏那一行只会 selectPanel(id)
    // —— ui-sidebar 的 PanelRow onClick 就是 ctx.layout.selectPanel，它只能换主面板，
    // 不能直接开右侧栏 tab。所以这一栏只负责「开 tab」，正文缩到一行说明 + 一个按钮，
    // 用户不会得到一次死点击。
    // 顺序是核心：宿主 openTab 拿的是「当前挂载着会话 surface 的 session」（mounted），
    // 主面板一旦换成我们这一页，会话 surface 就卸载了，openTab 必抛
    // "sidebarRight: no session surface is mounted"。所以先 restore() 把对话要回来，
    // 等 surface 重新挂上，再有界轮询 open()。
    // 轮询活在插件作用域（apply 里），不在组件里：restore() 会立刻把这一页自己卸掉，
    // 组件内的定时器会跟着死。
    const makeOpenerPage = (open, restore, state) => function LanPeersOpenerPage() {
      const [note, setNote] = useState(() => state().text);
      const attempt = () => {
        setNote('正在打开右侧栏…');
        restore();     // 先要回对话（拿不到 layout 服务也照常往下走）
        open();        // 再（有界重试地）打开右侧栏
      };
      useEffect(() => {
        // 上一轮已经放弃过：不许自己再来一次，否则 失败→回页→再失败 会无限循环。
        if (state().failed) return;
        attempt();
      }, []);
      const shown = state().text || note;
      return h('div', { 'data-lan-peers-opener': PANEL_ID, style: S.page },
        h('div', { style: { fontWeight: 600 } }, '局域网伙伴在右侧栏'),
        h('div', { style: S.hint }, '这一栏只负责把它打开：面板本身是右侧栏的一个标签页，对话与顶栏都不动。'),
        h('button', { style: S.primary, 'data-lan-peers-open-dock': TAB_KIND, onClick: attempt }, t('panel.openDock')),
        h('div', { style: S.msg }, shown));
    };

    // composer 输入框旁边那颗 🔗（侧栏形态专用）：点它只开右侧栏 tab，主面板一格都不动
    // —— 对话与顶栏都留在原处，这才是「侧栏入口」该有的手感。
    const makeDockButton = (open) => function LanPeersDockButton() {
      const [note, setNote] = useState('');
      const onOpen = () => setNote(open());
      return h('span', {
        'data-lan-peers-dock-entry': TAB_KIND,
        style: { display: 'inline-flex', alignItems: 'center', gap: 6 },
      },
      h('button', {
        type: 'button',
        'data-lan-peers-open-dock': TAB_KIND,
        title: note === '' ? '伙伴 · 在右侧栏打开' : '伙伴：右侧栏没有打开（' + note + '）',
        style: { ...S.ghost, marginTop: 0, padding: '2px 8px', fontSize: 12, whiteSpace: 'nowrap' },
        onClick: onOpen,
      }, '🔗'),
      // 失败不许静默：一行可见文案 + title 属性都写上原因。
      note === '' ? null : h('span', { style: S.hint }, '右侧栏没有打开：' + note));
    };

    const plugin = {
      inject: ['slots'],
      apply(ctx) {
        const slots = ctx && ctx.slots ? ctx.slots : null;
        const hasSlots = !!(slots && typeof slots.inject === 'function'
          && typeof slots.register === 'function');
        report('slots', 'inject=' + typeof (slots && slots.inject) + ' register=' + typeof (slots && slots.register));

        // 右侧栏两件服务（宿主 ui-sidebar-right 提供：ctx.reflect.provide('sidebarRight'|'sidebarRightTabs')）。
        // 取法是 ctx.get(name)：inject 里没声明就直接读 ctx.sidebarRight 会被宿主挡成
        // "cannot get property ... without inject"，而 ctx.get 是宿主自己到处用的写法
        // （ui-sidebar: ctx.get('productAnalytics')?.track(...)），服务不在就回 undefined。
        const serviceOf = (name) => {
          try { return ctx && typeof ctx.get === 'function' ? ctx.get(name) : undefined; } catch { return undefined; }
        };
        let sidebarRight = serviceOf('sidebarRight');
        let sidebarRightTabs = serviceOf('sidebarRightTabs');
        const hasDockServices = () => !!(hasSlots
          && sidebarRight && typeof sidebarRight.openTab === 'function'
          && sidebarRightTabs && typeof sidebarRightTabs.register === 'function');
        // 只是「此刻」的结论：宿主 provide 的时机是竞态（同一个刷新两种结果），所以下面还有
        // 一段有界轮询；dockReady 是模块作用域的活变量，main 面板按渲染时的值分发。
        dockReady = hasDockServices();
        hostDock.right = sidebarRight;
        hostDock.tabs = sidebarRightTabs;
        report('dock', 'ready=' + dockReady
          + ' sidebarRight=' + typeof sidebarRight + ' tabs=' + typeof sidebarRightTabs);

        // 打开右侧栏那个 tab。openTab 挂在「屏幕上那个会话」上（宿主内部 require()），
        // 没有会话可挂时它会抛 —— 不吞掉，交给入口那一栏写在说明行里。
        const openDockTab = () => {
          if (!dockReady) return '宿主没有右侧栏服务';
          try {
            sidebarRight.openTab(TAB_KIND, {});
            report('dock-tab-opened');
            return '';
          } catch (error) {
            const why = String((error && error.message) || error);
            report('dock-tab-open-failed', why);
            return why;
          }
        };
        // 回到对话：ctx.layout.selectPanel(null)。实证：…dsh-client-ui-layout/lib/types/client/
        // service.d.ts:33 的 @param 明写 "null to show the Conversation"，宿主自己也这么用
        // （…dsh-client-ui-workspace/lib/client.js:1659 与 :1683）。整段包在守卫 + try/catch 里：
        // 服务拿不到或它抛异常都只留一行 report，绝不改变 openTab 的结果、也不让页面白屏。
        let layoutService = serviceOf('layout');
        hostDock.layout = layoutService;
        const restoreConversation = () => {
          try {
            if (!layoutService || typeof layoutService.selectPanel !== 'function') return false;
            layoutService.selectPanel(null);
            report('conversation-restored');
            return true;
          } catch (error) {
            report('conversation-restore-failed', error && (error.message || error));
            return false;
          }
        };
        // 插件可能比 layout 服务先加载（ctx.get 此刻回 undefined，之后也不会自己变）：宿主给的
        // 正规接法是 ctx.inject(['layout'], cb)，服务就绪时回调，拿到就换上。失败只留一行 report。
        try {
          if (typeof ctx.inject === 'function') {
            ctx.inject(['layout'], (layoutCtx) => {
              if (layoutCtx && layoutCtx.layout) { layoutService = layoutCtx.layout; hostDock.layout = layoutService; }
              return undefined;
            });
          }
        } catch (error) {
          report('layout-inject-failed', error && (error.message || error));
        }

        // 右侧栏打开的有界重试（第一发立刻打，之后 50ms 一次，最多 DOCK_RETRY_MAX 次）。
        // 定时器活在插件作用域：opener 页会被 restore() 立刻卸掉，组件内的 timer 会跟着死。
        // 只有三种结局 —— 成功、放弃、插件 dispose，每种都清定时器，绝不留下悬挂 timer。
        let dockRetryTimer = null;
        let dockOpened = false;
        let dockFailure = '';
        const stopDockRetry = () => {
          if (dockRetryTimer !== null) {
            try { clearTimeout(dockRetryTimer); } catch {}
            dockRetryTimer = null;
          }
        };
        const openerState = () => ({
          failed: dockFailure !== '',
          text: dockFailure !== ''
            ? '右侧栏没有打开：' + dockFailure
            : (dockOpened ? '' : '正在打开右侧栏…'),
        });
        const openDockTabWhenReady = () => {
          stopDockRetry();
          dockOpened = false;
          dockFailure = '';
          const tick = (attemptNo) => {
            dockRetryTimer = null;
            const failure = openDockTab();
            if (failure === '') {
              dockOpened = true;
              report('dock-tab-opened-attempt', attemptNo + 1);
              return;
            }
            if (attemptNo + 1 >= DOCK_RETRY_MAX) {
              dockFailure = failure;
              report('dock-tab-open-gave-up', failure);
              // 放弃时把这一页要回来：失败原因得写在用户看得见的地方（守卫 + try/catch）。
              try {
                if (layoutService && typeof layoutService.selectPanel === 'function') layoutService.selectPanel(PANEL_ID);
              } catch (error) {
                report('opener-page-restore-failed', error && (error.message || error));
              }
              return;
            }
            try {
              dockRetryTimer = setTimeout(() => tick(attemptNo + 1), DOCK_RETRY_MS);
            } catch (error) {
              report('dock-retry-schedule-failed', error && (error.message || error));
            }
          };
          tick(0);
        };
        // 诊断包装：被包函数的返回值原样透出、行为不变，只在成功之后 200ms 采一次样。
        const instrumentOpen = (fn) => () => {
          const failure = fn();
          // '' = 开成功；undefined = 有界重试版（它没有同步返回值）已发起这一轮。
          if (failure == null || failure === '') {
            try { setTimeout(() => reportDiag('after-open'), 200); } catch {}
          }
          return failure;
        };
        const instrumentRestore = (fn) => () => {
          const restored = fn();
          if (restored) { try { setTimeout(() => reportDiag('after-restore'), 200); } catch {} }
          return restored;
        };
        // opener 页组件：main 面板在 dockReady 为真时渲染它。
        openerPage = makeOpenerPage(
          instrumentOpen(openDockTabWhenReady),
          instrumentRestore(restoreConversation),
          openerState,
        );
        try {
          if (typeof ctx.effect === 'function') ctx.effect(() => () => stopDockRetry(), 'dsh-lan-peers: dock retry');
        } catch (error) {
          report('dock-retry-effect-failed', error && (error.message || error));
        }

        // 服务发现的有界轮询：节奏与侧栏那一组一致（SIDEBAR_RETRY_MS × SIDEBAR_MAX_ATTEMPTS
        // ≈ 1.5s × 8 ≈ 12s）。拿到就即时升级（dockReady=true + 两条注册），拿不到就停手，
        // 绝不无限轮询；插件 dispose 清定时器。
        let discoverTimer = null;
        const stopDiscover = () => {
          if (discoverTimer !== null) {
            try { clearTimeout(discoverTimer); } catch {}
            discoverTimer = null;
          }
        };
        const discoverDockServices = (attempt) => {
          discoverTimer = null;
          if (dockReady) return;
          sidebarRight = serviceOf('sidebarRight');
          sidebarRightTabs = serviceOf('sidebarRightTabs');
          hostDock.right = sidebarRight;
          hostDock.tabs = sidebarRightTabs;
          if (hasDockServices()) {
            dockReady = true;
            report('dock-services-late', 'attempt=' + (attempt + 1));
            reportDiag('services-ready');
            // main 面板的正文是渲染时分发的，不需要重注册；要补的是 tab 类型与 composer 入口。
            registerDockTab();
            registerDockEntry();
            return;
          }
          if (attempt + 1 >= SIDEBAR_MAX_ATTEMPTS) {
            report('dock-services-unavailable', 'attempts=' + (attempt + 1));
            return;
          }
          scheduleDockDiscovery(attempt + 1);
        };
        const scheduleDockDiscovery = (attempt) => {
          try { discoverTimer = setTimeout(() => discoverDockServices(attempt), SIDEBAR_RETRY_MS); }
          catch (error) { report('dock-discover-schedule-failed', error && (error.message || error)); }
        };
        if (!dockReady) scheduleDockDiscovery(0);
        try {
          if (typeof ctx.effect === 'function') ctx.effect(() => () => stopDiscover(), 'dsh-lan-peers: dock services');
        } catch (error) {
          report('dock-discover-effect-failed', error && (error.message || error));
        }

        // tab 类型必须先于任何 openTab 落地：宿主 placeTab 找不到 kind 会直接抛
        // "no tab type is registered as …"，那时右侧栏什么都不会出现。
        let tabsRegistered = false;
        const registerDockTab = () => {
          if (tabsRegistered || !dockReady) return tabsRegistered;
          tabsRegistered = true;
          try {
            sidebarRightTabs.register({
              id: TAB_ID,
              kind: TAB_KIND,
              title: () => t('panel'),
              // 指南页那一格：右侧栏空着时用户看得见、点得到（点它 = openTab(kind)）。
              guide: [{ id: 'panel', order: 40, title: () => t('panel'), description: () => t('panel.guide') }],
            });
            report('dock-tab-registered');
          } catch (error) {
            const message = String((error && error.message) || error);
            // 同一页面里插件被 apply 多次时，宿主已经有这个 tab 类型了 —— 这是良性（正是我们
            // 要的效果），不是失败；而且绝不能因此跳过下面正文席位的注册。
            if (message.indexOf('already registered') !== -1) report('dock-tab-already-registered');
            else report('dock-tab-register-failed', message);
          }
          try {
            // 正文挂在 keyed 席位 sidebar.right.pane.tab 上，键是上面那个 id
            // （席位按 definition.id 分发；席位名或键错一个字 = 永远不渲染）。
            slots.inject(TAB_SLOT, () => slots.register(
              { name: TAB_SLOT, key: TAB_ID, locale: NS }, LanPeersTabBody,
            ));
          } catch (error) {
            report('dock-body-register-failed', error && (error.message || error));
          }
          return tabsRegistered;
        };

        // composer 那一格：侧栏形态下也要有入口 —— 点它 = 开右侧栏 tab，主面板一格不动
        // （左侧栏那一行会占掉主面板，这一颗不会；两颗都在，用户挑顺手的那个）。
        let dockEntryRegistered = false;
        const registerDockEntry = () => {
          if (dockEntryRegistered || !dockReady) return false;
          dockEntryRegistered = true;
          try {
            slots.inject(COMPOSER_SLOT, () => slots.register(
              { name: COMPOSER_SLOT, id: 'lan-peers-dock', order: 5 }, makeDockButton(openDockTab),
            ));
            report('dock-entry-registered');
          } catch (error) {
            report('dock-entry-register-failed', error && (error.message || error));
          }
          return dockEntryRegistered;
        };

        // 形态只定一次：谁先到（bootstrap 回来 / 2s 兜底）谁说了算。
        let settled = false;

        // Self-healing: the composer dock may not be mounted yet (or at all) in
        // a given window, and then the slot never renders and the launcher is
        // simply absent. Fall back to the standalone injected panel, which is
        // the same UI the web client uses and guards itself against double load.
        // The launcher can be *in the DOM and still invisible*: an ancestor with
        // transform/filter turns position:fixed into container-relative, and any
        // overflow:hidden above it then clips the button away. So the fallback
        // tests real visibility, not mere existence, and reports the rect.
        const launcherVisible = () => {
          const node = document.querySelector('[data-lan-peers-launcher]');
          if (!node) { report('launcher-missing'); return false; }
          let rect;
          try { rect = node.getBoundingClientRect(); } catch { rect = null; }
          if (!rect) { report('launcher-no-rect'); return false; }
          report('launcher-rect', JSON.stringify({
            x: Math.round(rect.left), y: Math.round(rect.top),
            w: Math.round(rect.width), h: Math.round(rect.height),
            vw: window.innerWidth, vh: window.innerHeight,
          }));
          if (!rect.width || !rect.height) return false;
          const inViewport = rect.bottom > 0 && rect.right > 0 && rect.top < window.innerHeight && rect.left < window.innerWidth;
          if (!inViewport) return false;
          // A big z-index only wins inside its own stacking context: when an
          // ancestor (transform/filter) sits below a sibling, the button is
          // painted underneath and is invisible even though the rect looks
          // perfect. Hit-test the centre pixel to find out.
          try {
            const cx = rect.left + rect.width / 2;
            const cy = rect.top + rect.height / 2;
            const top = document.elementFromPoint(cx, cy);
            const reachable = !!top && (top === node || (node.contains && node.contains(top)));
            if (!reachable) {
              report('launcher-covered', JSON.stringify({
                by: top ? (top.tagName || '') + (top.className ? '.' + String(top.className).slice(0, 60) : '') : 'nobody',
                x: Math.round(cx), y: Math.round(cy),
              }));
              return false;
            }
          } catch (error) {
            report('launcher-hit-test-failed', error && (error.message || error));
          }
          return true;
        };
        let fallbackMounted = false;
        const describeAncestors = (node) => {
          const out = [];
          let current = node;
          for (let depth = 0; current && current !== document.body && depth < 10; depth++) {
            let style = {};
            try { style = window.getComputedStyle(current) || {}; } catch {}
            out.push([
              current.tagName || '?',
              String(current.className || '').slice(0, 40),
              'pos=' + (style.position || '-'),
              'ov=' + (style.overflow || '-'),
              'tr=' + (style.transform && style.transform !== 'none' ? 'yes' : 'no'),
              'op=' + (style.opacity || '-'),
              'vis=' + (style.visibility || '-'),
              'z=' + (style.zIndex || '-'),
            ].join(' '));
            current = current.parentElement;
          }
          return out.join(' <- ');
        };
        const mountFallback = (why) => {
          try {
            if (fallbackMounted || window.__dshLanPeersPanel) return;
            // The slot-rendered launcher lives inside the app's own subtree, so an
            // ancestor's transform/stacking context can clip or bury it — the rect
            // can even look perfect while nothing is painted. The standalone panel
            // is body-level and immune to that, so it is the primary UI here; the
            // React launcher stays as the fallback for when this fetch fails.
            launcherVisible();
            try {
              const probe = document.querySelector('[data-lan-peers-launcher]');
              if (probe) report('launcher-ancestors', describeAncestors(probe));
            } catch {}
            report('fallback-panel-inject', why);
            fallbackMounted = true;
            // Fetch the standalone panel and inline it: a relative /api fetch is
            // bridged through the app's IPC, while a <script src> under the
            // dsh-app:// scheme is not guaranteed to be served at all.
            fetch('/api/lan-peers/panel.js')
              .then((res) => {
                if (!res.ok) throw new Error('HTTP ' + res.status);
                return res.text();
              })
              .then((code) => {
                const inline = document.createElement('script');
                inline.textContent = code;
                document.body.appendChild(inline);
                // Only now drop the slot-rendered launcher: there must be exactly
                // one button, and if the fetch above had failed we keep the React
                // one visible.
                try {
                  for (const node of document.querySelectorAll('[data-lan-peers-launcher]')) node.style.display = 'none';
                  window.dispatchEvent(new Event('dsh-lan-peers:standdown'));
                } catch {}
                report('fallback-panel-injected', 'inline ' + code.length + 'B');
              })
              .catch((error) => {
                fallbackMounted = false;
                report('fallback-panel-inject-failed', error && (error.message || error));
              });
          } catch (error) {
            report('fallback-panel-failed', error && (error.message || error));
          }
        };

        // 侧栏注册必须整段包在 inject 里：槽位没声明时 inject 是**静默空转**，裸 register
        // 要到渲染才炸 SlotOwnershipError。inject 又是「槽位被声明时才回调」的响应式注册：
        // 我们的模块往往先加载、宿主稍后才声明 sidebar.panellist（一个 n，别写两个），
        // 所以回调有没有同步跑过来只是参考，不是「宿主有没有侧栏」的判据 —— 判据是时间：
        // 先按悬浮起步，再在 SIDEBAR_MAX_ATTEMPTS 次重试内等回调。
        // 两条登记各做一次：main 面板看 mainRegistered，侧栏入口看 sidebarFired，
        // 重试只重复 inject，绝不会撞 "already registered" 刷日志。
        const registerMain = () => {
          if (mainRegistered) return true;
          try {
            // 宿主对 meta.store 有硬校验：'cannot get property "store" without inject' ——
            // store 只能经 inject() 提供，直接写在 meta 上会被拒。我们的页面不依赖宿主 store
            // （数据都走 /api/lan-peers/*），所以这里只给一个空 inject，meta 上不写 store。
            slots.register(
              { name: 'main', key: PANEL_ID, locale: NS, inject: () => ({}), children: {} },
              // 正文按渲染时的 dockReady 分发：服务晚到也不会把用户永久钉在完整正文那一版。
              LanPeersPane,
            );
            mainRegistered = true;
            report('main-registered');
          } catch (error) {
            report('pane-register-failed', error && (error.message || error));
          }
          return mainRegistered;
        };

        // 侧栏入口那一条：注册必须发生在 sidebar.panellist 的 inject 回调里。
        const injectSidebarEntry = () => {
          try {
            slots.inject(SIDEBAR_SLOT, () => {
              // 重试注入时可能被多次回调：注册只做一次，绝不重复挂入口
              if (sidebarFired) return undefined;
              sidebarFired = true;
              // 侧栏入口真的到位了才登记 tab 类型：形态是 floating 时这里根本不跑，
              // 右侧栏不会多出一个我们打不开的 chip。composer 那颗入口跟着一起登记。
              registerDockTab();
              registerDockEntry();
              if (dockReady) reportDiag('services-ready');
              const entry = slots.register(
                { name: SIDEBAR_SLOT, id: PANEL_ID, order: SIDEBAR_ORDER, label: () => t('panel'), locale: NS },
                LanPeersSidebarIcon,
              );
              // 已经退回悬浮之后槽位才声明：升级回侧栏，并把浮层收掉（只留一个面板）。
              if (fellBack) {
                suppressFloating();
                report('sidebar-late-upgrade');
              }
              return entry;
            });
          } catch (error) {
            report('sidebar-register-failed', error && (error.message || error));
            return false;
          }
          return sidebarFired;
        };

        const registerSidebar = () => {
          if (!hasSlots) return false;
          registerMain();
          return injectSidebarEntry();
        };

        // 悬浮形态 = 今天的全部行为：composer dock 启动器 + panel.js 直出兜底。
        const mountFloating = (fallback) => {
          if (fallback) {
            // 一行日志说清为什么退回悬浮：打不开的面板比多一个悬浮按钮糟得多。
            try { console.warn('[panel] fallback floating reason=no-sidebar-slot'); } catch {}
            report('fallback-floating', 'no-sidebar-slot');
          }
          try {
            slots.inject(COMPOSER_SLOT, () =>
              slots.register({ name: COMPOSER_SLOT, id: 'lan-peers-dock', order: 5 }, LanPeersPanel));
            report('slot-registered');
          } catch (error) {
            report('slot-registration-failed', error && (error.message || error));
            try { console.error('dsh-lan-peers: slot registration failed', error); } catch {}
          }
          try {
            setTimeout(() => mountFallback('after-1500ms'), 1500);
            setTimeout(() => mountFallback('after-4000ms'), 4000);
          } catch {}
        };

        // 侧栏形态下宿主仍会把 panel.js 注入页面（lib/index.js 的 tapIndex），而它就是悬浮浮层。
        // 侧栏形态不该同时冒出一个悬浮按钮：先立它的幂等旗标（panel.js 第一行就是 
        // 「if (window.__dshLanPeersPanel) return」），再把已经抢跑的节点摘掉。
        const suppressFloating = () => {
          try { window.__dshLanPeersPanel = true; } catch {}
          try {
            const nodes = typeof document.querySelectorAll === 'function'
              ? Array.prototype.slice.call(document.querySelectorAll('#dshLpBtn,#dshLpPanel') || [])
              : [];
            for (const node of nodes) {
              if (node && node.parentNode && typeof node.parentNode.removeChild === 'function') {
                node.parentNode.removeChild(node);
              }
            }
          } catch {}
        };

        const settle = (mode) => {
          if (settled) return;
          settled = true;
          panelMode = normalizeMode(mode);
          if (panelMode === MODE_FLOATING) { mountFloating(false); return; }
          // 侧栏形态：main 面板 + sidebar.panellist 入口一起登记，浮层收掉（只留一个面板）。
          // 槽位没声明（或宿主根本没有 slots）时 registerSidebar() 返回 false —— 那也不许
          // 让用户没有面板：打诊断行、按悬浮起步、再有界重试等槽位声明。
          if (registerSidebar()) { suppressFloating(); report('sidebar-registered'); return; }
          try {
            report('slots-api', Object.keys(slots || {}).join(','));
            for (const name of ['sidebar', SIDEBAR_SLOT, 'sidebar.panel.icon', COMPOSER_SLOT, 'main']) {
              let state = 'missing';
              try {
                if (typeof slots.entriesOfSlot === 'function') {
                  const list = slots.entriesOfSlot(name);
                  state = Array.isArray(list) ? 'n=' + list.length : String(typeof list);
                } else {
                  state = 'no-entriesOfSlot';
                }
              } catch (err) {
                state = 'err';
              }
              report('slot-probe', name + ' -> ' + state);
            }
          } catch {}
          fellBack = true;
          mountFloating(true);
          // 宿主可能晚一步才声明槽位：观察窗过完先按悬浮起步，继续有界重试注入；
          // 一旦声明，回调里就地升级（suppressFloating + sidebar-late-upgrade）。
          const retry = (attempt) => {
            if (sidebarFired || attempt >= SIDEBAR_MAX_ATTEMPTS) return;
            try {
              setTimeout(() => {
                if (sidebarFired) return;
                if (injectSidebarEntry()) { suppressFloating(); report('sidebar-registered'); return; }
                retry(attempt + 1);
              }, SIDEBAR_RETRY_MS);
            } catch {}
          };
          retry(0);
        };

        // 形态读不到（跨站 403、或慢到 2s 还没回）也必须有个面板：按默认形态继续。
        try { setTimeout(() => settle(MODE_SIDEBAR), MODE_SETTLE_MS); } catch {}
        readPanelMode().then(settle, () => settle(MODE_SIDEBAR));
      },
    };
    // 一次性诊断的唯一入口：非枚举属性，宿主（cordis 只读 inject/apply）看不见它，
    // 只有本轮测量用例能直接打到，用来验证「同一页面最多 3 次」这条预算。
    try {
      Object.defineProperty(plugin, '__reportDiag', { value: reportDiag, enumerable: false });
    } catch {}
    return plugin;
  },
});
