// dsh-lan-peers · browser/desktop client half.
//
// Loaded through the app's client module loader (works for both the HTTP web UI
// and the Electron window, which runs on the `dsh-app://` scheme). Two shapes,
// one panel body (panelMode in <stateDir>/config.json, read once from bootstrap):
//   sidebar (default) — a "伙伴" entry in DSH's sidebar (slots sidebar.pannellist)
//                       plus the main pane that entry opens;
//   floating          — today's floating "伙伴" button/card, plus the panel.js
//                       stand-alone overlay as the fallback of last resort.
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
          body: JSON.stringify({ event, detail: detail == null ? null : String(detail).slice(0, 400) }),
        }).catch(() => {});
      } catch {}
    };
    report('module-loaded');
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
    // sidebar：DSH 侧栏一个入口（sidebar.pannellist）+ 它点开的 main 面板；
    // floating：今天的悬浮按钮/悬浮卡 + panel.js 直出兜底。形态存 <stateDir>/config.json
    // 的 panelMode，客户端只从 bootstrap 读一次，注册完就定下来（切换 = 刷新页面生效）。
    const PANEL_ID = 'lan-peers-panel';
    const SIDEBAR_SLOT = 'sidebar.pannellist';
    const COMPOSER_SLOT = 'conversation.composer.dock';
    const NS = 'lan-peers';
    const SIDEBAR_ORDER = 50;
    const MODE_SIDEBAR = 'sidebar';
    const MODE_FLOATING = 'floating';
    // 宿主没回话也不能没有面板：到点按默认形态继续（读不到 = sidebar）。
    const MODE_SETTLE_MS = 2000;
    // inject 回调的观察窗：宿主声明槽位通常在模块加载后的同一批微任务里，给 3 秒足够宽裕。
    const SIDEBAR_PROBE_MS = 3000;
    // 侧栏槽位的声明时机不固定：退回悬浮后有界重试注入（8 次 × 1.5 秒 ≈ 12 秒）。
    const SIDEBAR_RETRY_MS = 1500;
    const SIDEBAR_MAX_ATTEMPTS = 8;
    // 侧栏入口是否真的注册成功（inject 回调跑过）、是否已经退回悬浮。
    let sidebarFired = false;
    let fellBack = false;
    // main 面板是否已经进宿主的面板登记表（决定"编辑侧栏"里能不能挑到它）。
    let mainRegistered = false;
    // 面向宿主的一格文案（侧栏入口标签）与设置区的两格：面板正文是中文直写，这里同款。
    const T = {
      panel: '伙伴',
      'panel.mode': '面板形态',
      'panel.mode.sidebar': '侧边',
      'panel.mode.floating': '悬浮',
      'panel.mode.hint': '切换后刷新页面生效',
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

    const S = {
      btn: {
        position: 'fixed', left: 16, bottom: 16, zIndex: 2147483000,
        border: '1px solid #3f6ae0', background: '#1b2333', color: '#dfe7ff',
        borderRadius: 999, padding: '8px 14px', fontSize: 13, cursor: 'grab',
        boxShadow: '0 6px 20px rgba(0,0,0,.35)',
        // Draggable launcher: pointer events only (no native scroll / text select).
        touchAction: 'none', userSelect: 'none', whiteSpace: 'nowrap',
      },
      panel: {
        position: 'fixed', left: 16, bottom: 64, width: 320, zIndex: 2147483000,
        background: '#161b22', color: '#e6edf3', border: '1px solid #30363d',
        borderRadius: 12, padding: 14, fontSize: 13, lineHeight: 1.5,
        boxShadow: '0 12px 40px rgba(0,0,0,.5)',
        maxHeight: '70vh', overflowY: 'auto', boxSizing: 'border-box',
      },
      label: { display: 'block', margin: '8px 0 4px', color: '#8b949e', fontSize: 12 },
      input: {
        width: '100%', boxSizing: 'border-box', background: '#0d1117',
        border: '1px solid #30363d', color: '#e6edf3', borderRadius: 6,
        padding: '6px 8px', fontSize: 12,
      },
      ghost: {
        marginTop: 8, background: '#21262d', border: '1px solid #30363d',
        color: '#e6edf3', borderRadius: 6, padding: '6px 10px', fontSize: 12, cursor: 'pointer',
      },
      primary: {
        marginTop: 8, background: '#1f6feb', border: 0, color: '#fff',
        borderRadius: 6, padding: '6px 10px', fontSize: 12, cursor: 'pointer',
      },
      code: { fontSize: 20, letterSpacing: 2, color: '#7ee787', marginTop: 6, fontFamily: 'ui-monospace, monospace' },
      hint: { color: '#8b949e', fontSize: 11, marginTop: 4 },
      peer: { borderTop: '1px solid #21262d', padding: '6px 0', fontSize: 12, color: '#c9d1d9' },
      msg: { marginTop: 8, fontSize: 12, minHeight: 16, color: '#f0883e' },
      // 侧栏面板的容器：主面板区自己滚动，正文与悬浮卡同一份。
      page: {
        boxSizing: 'border-box', height: '100%', overflowY: 'auto', padding: '14px 16px',
        background: '#161b22', color: '#e6edf3', fontSize: 13, lineHeight: 1.5,
      },
      modeRow: { display: 'flex', gap: 6, marginTop: 2 },
      modeOn: { marginTop: 0, borderColor: '#1f6feb', color: '#9ecbff' },
      modeOff: { marginTop: 0 },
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
            h('div', { style: { fontWeight: 600, color: '#9ecbff' } }, '局域网伙伴'),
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
                  h('span', {
                    style: {
                      whiteSpace: 'nowrap',
                      color: job.status === 'done'
                        ? '#7ee787'
                        : (job.status === 'error' || job.status === 'timeout') ? '#f85149' : '#f0883e',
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
    function LanPeersSidebarIcon(props) {
      const active = !!(props && props.active);
      return h('span', {
        'data-lan-peers-glyph': PANEL_ID,
        title: t('panel'),
        style: {
          display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
          fontSize: 16, lineHeight: 1, opacity: active ? 1 : 0.75,
        },
      }, '🔗');
    }

    // 入口点开的 main 面板：正文就是悬浮卡那一份 —— 直接调同一个组件（pane=true），
    // 于是两处共用一份 hook 序列与一份 markup，不存在第二个「面板正文」。
    function LanPeersPage() {
      return LanPeersPanel({ pane: true });
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        const slots = ctx && ctx.slots ? ctx.slots : null;
        const hasSlots = !!(slots && typeof slots.inject === 'function'
          && typeof slots.register === 'function');
        report('slots', 'inject=' + typeof (slots && slots.inject) + ' register=' + typeof (slots && slots.register));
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
        // 要到渲染才炸 SlotOwnershipError。所以「inject 有没有回调过来」就是
        // 「这家宿主到底有没有侧栏」—— 没有就退回悬浮，绝不让用户没有面板。
        // inject 是「槽位被声明时才回调」的响应式注册：我们的模块往往先加载、宿主稍后才
        // 声明 sidebar.pannellist，所以**不能**用回调有没有同步跑过来判断宿主有没有侧栏。
        // 之前那样判断的后果是：明明有侧栏也误判成没有，白白退回悬浮。
        // 现在的判据是时间：先乐观注册，等 SIDEBAR_PROBE_MS 还不回调才算没有。
        const registerSidebar = () => {
          if (!hasSlots) return false;
          // 宿主的面板机制是「先注册 main 面板，再由用户在 更多→编辑侧栏 里挑着显示」。
          // sidebar.pannellist 是宿主自家工厂的私有子槽位（运行时实测 inject 永不回调），
          // 所以入口那条不走槽位，改由这条 main 面板登记 + 用户手动挑选。
          try {
            // 宿主对 meta.store 有硬校验：'cannot get property "store" without inject' ——
            // store 只能经 inject() 提供，直接写在 meta 上会被拒。我们的页面不依赖宿主 store
            // （数据都走 /api/lan-peers/*），所以这里只给一个空 inject。
            slots.register(
              { name: 'main', key: PANEL_ID, locale: NS, inject: () => ({}), children: {} },
              LanPeersPage,
            );
            mainRegistered = true;
            report('main-registered');
          } catch (error) {
            report('pane-register-failed', error && (error.message || error));
          }
          try {
            slots.inject(SIDEBAR_SLOT, () => {
              // 重试注入时可能被多次回调：注册只做一次，绝不重复挂入口
              if (sidebarFired) return undefined;
              sidebarFired = true;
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
          // 同步判定：绝大多数宿主在模块加载的同一批微任务里已声明槽位，回调会当场跑。
          // 若宿主晚一步声明，回调仍会在之后触发 —— 那时 fellBack 已为真，就地升级回侧栏
          // 并收掉浮层（只留一个面板）。因此这里返回 false 只是"此刻先按悬浮"，不是终局。
          return sidebarFired;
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
          if (!registerSidebar()) {
            // 诊断（临时）：侧栏入口不出现时，必须知道这家宿主到底声明了哪些槽位 ——
            // 靠读压缩后的前端包考古已经产出过一条假证据，运行时自报才是可信来源。
            try {
              report('slots-api', Object.keys(slots || {}).join(','));
              // 宿主「编辑侧栏」读的是哪份清单？把 main 槽位里已登记的 key 全打出来对照。
              try {
                if (typeof slots.entriesOfSlot === 'function') {
                  const keys = slots.entriesOfSlot('main')
                    .map((item) => (item && item.options && (item.options.key || item.options.id)) || '?');
                  report('main-entries', keys.join('|'));
                }
              } catch {}
              for (const name of ['sidebar', 'sidebar.pannellist', 'sidebar.panel.icon', 'conversation.composer.dock', 'main']) {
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
            // 宿主可能晚一步才声明侧栏槽位（真机实测：同一次会话里有时先声明、有时不声明）。
            // 观察窗过完就按悬浮起步，但继续有界重试注入；一旦声明，回调里就地升级。
            const retry = (attempt) => {
              // main 已登记成功就停手：sidebar.pannellist 是宿主私有子槽位，注入永不回调，
              // 再试只会不断撞 "key "lan-peers-panel" already registered" 刷日志。
              if (sidebarFired || mainRegistered || attempt >= SIDEBAR_MAX_ATTEMPTS) return;
              try {
                setTimeout(() => {
                  if (sidebarFired) return;
                  if (registerSidebar()) { suppressFloating(); report('sidebar-registered'); return; }
                  retry(attempt + 1);
                }, SIDEBAR_RETRY_MS);
              } catch {}
            };
            retry(0);
            return;
          }
          suppressFloating();
          report('sidebar-registered');
        };

        // 形态读不到（跨站 403、或慢到 2s 还没回）也必须有个面板：按默认形态继续。
        try { setTimeout(() => settle(MODE_SIDEBAR), MODE_SETTLE_MS); } catch {}
        readPanelMode().then(settle, () => settle(MODE_SIDEBAR));
      },
    };
  },
});
