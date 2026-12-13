/* 演出引擎：按 Methods 指令序列实时复现游戏内剧情演出
 *
 * 时序模型（与 Unity 协程一致）：
 *   画面/文字/语音类指令「立即启动、不阻塞」，把动画 Promise 累积到 ST.pendingAll
 *   WaitMotion 才是同步点：等待本轮累积的全部动作完成
 *   Wait 是显式停顿（数据里带 Time）
 */
const INDEX = window.__INDEX || [];
const ADV = window.__ADV || [];            // 主线/活动/其他剧情清单（advindex.js）
const IMGMAP = window.__IMGMAP || { stand: {}, back: {}, cg: {} };
const SFX = window.__SFX || {};
const NAMES = window.__NAMES || {};
const CHARMETA = window.__CHARMETA || {};
/* 剧情数据分两类，结构完全同构（都有 parts[].methods），只有 key 不同：
     char_<cid>     角色个人剧情（data/char_<cid>.js，window.__CHAR）
     adv_<kind>_<no> 主线/活动/其他（data/adv_<kind>_<no>.js，window.__STORY） */
/* 剧本包在 CDN 上共 6 种：char(角色) / main / event / other / tutorial / op。
   游戏 UI 只有 4 个入口——tutorial 与 op 是流程性播放、不单独占菜单，
   归在「其他」里显示（见 ADV_MENU）。 */
const ADV_LABEL = { main: '主线剧情', event: '活动剧情', other: '其他剧情',
                    tutorial: '新手教程', op: '开场动画' };
const ADV_TAG = { main: '主', event: '活', other: '他', tutorial: '教', op: '开' };
/* 侧栏某个按钮对应的 kind 集合 */
const ADV_MENU = { char: ['char'], main: ['main'], event: ['event'],
                   other: ['other', 'tutorial', 'op'] };
const isCharKey = k => String(k || '').startsWith('char_');
const $ = s => document.querySelector(s);
/* 多语言层（web/i18n.js）。缺失时整套降级为「原文」，行为与加这层之前一致。 */
const NOOP_I18N = {
  msg: m => (m == null ? '' : (m.Message != null ? m.Message : '')),
  speaker: n => (n == null ? '' : n),
  t: (k, fb) => (fb != null ? fb : k),
  lang: () => 'ja', source: 'ja', label: () => '日本語',
  cycle: () => 'ja', applyDom: () => { }, loadStory: () => Promise.resolve(null),
  on: () => { }, bindChar: () => { }, ready: Promise.resolve(), supported: ['ja'],
};
const L10N = window.I18N || NOOP_I18N;

/* 对话框上方的发言人名字。ShowMessageWindow.Name 是日文口语称呼（トキサダ），
   译文放在全局表 _speakers.json 里，没译文就原样显示日文。 */
function spkName(m) {
  const n = m && m.Name;
  return n ? (L10N.speaker ? L10N.speaker(n) : n) : '';
}

const ST = {
  char: null, key: null, part: 0,
  methods: [], idx: 0,
  running: false, speed: 1, auto: true,
  pendingAll: [],
  stands: new Map(),
  voice: null, cache: new Map(),
  skips: [], typeSkip: false, voiceHas: false, voiceP: null,
  typeRate: 1,           // 打字速度倍率（越大越快）
  allLines: [], lineMap: {}, curLine: -1, linePage: 0,
  curName: '', curRawName: '', curAvatarId: null,
  fastForward: false, curMsgIdx: null,
  timeIdx: null,         // 每句开头的估算时间点（Float64Array，见 buildTimeIndex）
  typing: false,         // 打字机是否正在输出（决定「下一句」先补全还是翻页）
  rush: false,           // 按住 Ctrl 的快进状态
  run: 0,                // 播放循环代号：暂停/跳转/重播时自增，用来作废旧循环
  talk: ['1', '1', '1'], // TalkCharacter 的 Left/Center/Right 点亮状态（'0' = 听众变暗）
  talkExplicit: false,   // 剧本显式写过 TalkCharacter（到 ClearTalkCharacter 为止都听它的）
};
/* 告诉 i18n 层"当前是哪部剧情"，它据此去查译文表（char_<cid> / adv_<kind>_<no>） */
L10N.bindChar(() => S.key);

/* ================= 工具 ================= */
const _sjis = (() => { try { return new TextDecoder('shift_jis'); } catch (e) { return null; } })();
function decodeName(s) {
  if (!s || !_sjis) return s || '';
  return String(s).split('_').map(seg => {
    if (seg.length >= 4 && seg.length % 2 === 0 && /^[0-9A-F]+$/.test(seg)) {
      try {
        const b = new Uint8Array(seg.match(/../g).map(h => parseInt(h, 16)));
        const t = _sjis.decode(b);
        if (/^[\u3000-\u30ff\u4e00-\u9fff\uff00-\uffef]+$/.test(t)) return t;
      } catch (e) { }
    }
    return seg;
  }).join('·');
}
function num(v, d = 0) { const n = parseFloat(v); return isNaN(n) ? d : n; }

function wait(ms) {
  return new Promise(res => {
    const t = setTimeout(done, Math.max(0, ms / ST.speed));
    function done() { clearTimeout(t); ST.skips = ST.skips.filter(f => f !== done); res(); }
    ST.skips.push(done);
  });
}
function skipAll() { ST.skips.slice().forEach(f => f()); ST.skips = []; }

/* 剧本里的 Time 字段混着三样东西：
 *   1. 真秒数 —— 0.25 / 0.5（绝大多数字幕与立绘指令）；
 *   2. 演出枚举 —— '右ワイプ' / '黒画面' / '中'（数值化没有意义）；
 *   3. 哨兵值 —— 100 / 255，游戏里含义是「等玩家点击」，**不是秒数**。
 * 以前一律 num(Time) 当秒数，遇到哨兵就要等 100~255 秒：表现是剧情卡在
 * 那一句不动、点暂停再播放又回到同一句继续等（seekTo 会重放这几条指令）。
 * 这里统一归一一次，别在各个指令里各自 num()。 */
const TIME_CAP = 5;            // 超过 5 秒的一定是哨兵/枚举，不可能是演出时长
/** Time → 毫秒。非数字走 defMs；哨兵走 sentinelMs（不传时同 defMs）。 */
function timeMs(v, defMs, sentinelMs) {
  const n = num(v, NaN);
  if (!isFinite(n) || n < 0) return defMs;
  if (n > TIME_CAP) return (sentinelMs == null ? defMs : sentinelMs);
  return n * 1000;
}

/* ================= 舞台缩放 ================= */
/* 触屏（没有 hover 的精确指针）判定。不能直接用文件后面那个常量 CAN_HOVER ——
   fitStage 在启动阶段就会跑，那时它还没初始化（TDZ）。 */
function _noHover() {
  try {
    if (new URLSearchParams(location.search).has('nohover')) return true;  // 测试钩子
    return !(window.matchMedia
      && window.matchMedia('(hover: hover) and (pointer: fine)').matches);
  } catch (e) { return false; }
}
function fitStage() {
  const wrap = $('#stageWrap'), stage = $('#stage');
  if (!wrap || !stage) return;
  // 舞台与文本列表是 flex 并列，clientWidth 已是实际可用宽度
  const w = wrap.clientWidth, h = wrap.clientHeight;
  const base = Math.min(w / 1280, h / 720);
  let s;
  /* 原生全屏 / 伪全屏：无视「1x 不放大」设定，直接铺满大屏（素材已超分）。
     **网页全屏例外**：它只是把本站菜单收起来，画面尺寸仍按用户设置
     （1.0x 就是 1280×720，不许偷偷放大）——2026-11-23 用户明确要求。 */
  const webFs = document.body.classList.contains('wfs');
  /* 手机/平板没有鼠标：网页全屏时如果还按「1.0x = 1280×720」算，一台 390px
     宽的手机会得到 390×220 的小画面（上下大片黑边），等于没法看。触屏设备
     的网页全屏一律按"铺满可用区域"来算（跟原生全屏一致），桌面仍严格按设置。 */
  if (wrap.classList.contains('fs') && (!webFs || _noHover())) s = base;
  else if (SET.fit === '1x') s = Math.min(base, 1);  // 不放大，720p 素材 1:1 最清晰
  else if (SET.fit === '15') s = Math.min(base, 1.5);
  else s = base * 0.995;                              // 适应窗口
  stage.style.transform = `scale(${s})`;
  const ind = $('#dbgFit');
  if (ind) {
    ind.textContent = `${s.toFixed(2)}x` +
      (wrap.classList.contains('fs') ? ' 全屏' :
        (s > 1.001 ? ' 放大·略糊' : (s >= 0.999 ? ' 原尺寸' : ' 缩小')));
  }
}
window.addEventListener('resize', fitStage);

/* ================= 全屏 =================
 * 原生全屏只显示被请求的那个元素本身：全屏的是 #stageWrap，写在它外面的
 * #controls 整条都不可见 —— 所以以前全屏后一个按钮都没有，手机上只能靠系统
 * 返回键退出。现在的做法：
 *   · 进全屏时把 #controls 临时搬进 #stageWrap，绝对定位压在底部；
 *   · 右上角固定一个「✕ 退出全屏」，任何平台都能一键退出；
 *   · 鼠标 / 手指静止 2.6s 后两者一起淡出，动一下就回来。
 * 另外 iOS Safari 不支持 div 的 requestFullscreen，退化成 CSS 伪全屏。
 */
let _ctlHome = null;            // 控制条原来的父节点与后继兄弟
let _fsChromeTimer = null;
let _curHideTimer = null;       // 「鼠标静止 N 秒后隐藏光标」的独立计时器

function _fsActive() {
  const el = document.getElementById('stageWrap');
  return !!(document.fullscreenElement || document.webkitFullscreenElement)
    || !!(el && el.classList.contains('fsp'))
    || document.body.classList.contains('wfs');
}

/* 光标隐藏：**不能只挂在工具栏的自动隐藏上**。工具栏时长设成「不隐藏」、
   或者触屏语义（tapOnce 不是 bar）不进 showFsChrome 时，以前就永远不会有
   hidecur，鼠标停在画面上一直不消失（2026-11-23 用户反馈「按 F 全屏鼠标
   不会自动消失」）。这里独立计时：进全屏先藏，鼠标一动先露再重新计时。 */
function _armCursorHide(ms) {
  const el = document.getElementById('stageWrap');
  if (!el) return;
  clearTimeout(_curHideTimer);
  _curHideTimer = setTimeout(() => {
    _curHideTimer = null;
    if (_fsActive()) el.classList.add('hidecur');
  }, Math.max(600, Number(ms) || 2600));
}
function _wakeCursor() {
  const el = document.getElementById('stageWrap');
  if (!el) return;
  el.classList.remove('hidecur');
  if (_fsActive()) _armCursorHide(2600);
}
function _stopCursorHide() {
  clearTimeout(_curHideTimer);
  _curHideTimer = null;
  const el = document.getElementById('stageWrap');
  if (el) el.classList.remove('hidecur');
}

/* 网页全屏：只在本页把菜单收起来，不向浏览器要原生全屏。
   on=true 进、false 出、不传 = 切换。 */
function setWebFullscreen(on) {
  const el = document.getElementById('stageWrap');
  if (!el) return;
  const want = (on == null) ? !document.body.classList.contains('wfs') : !!on;
  if (want) {
    /* 已经处于原生全屏时先退出：两种全屏都开着没有意义，而且原生全屏
       会盖在网页全屏的菜单之上，观感和退出路径都会乱。 */
    if (document.fullscreenElement || document.webkitFullscreenElement) {
      const exit = document.exitFullscreen || document.webkitExitFullscreen
        || document.msExitFullscreen;
      if (exit) { try { exit.call(document); } catch (e) { /* 忽略 */ } }
    }
    document.body.classList.add('wfs');
    el.classList.add('fsp');
  } else {
    document.body.classList.remove('wfs');
    /* 原生全屏还开着时保留 fsp（它是原生全屏被拒时的兜底），别误关。 */
    if (!(document.fullscreenElement || document.webkitFullscreenElement)) {
      el.classList.remove('fsp');
    }
  }
  onFsChange();
  /* 外壳（shell.html）的常驻播放条画在 iframe 外面，网页全屏时也要收掉。
     外壳那边只认这一条消息（见 shell.html 的 ui:wfs 分支）。 */
  try {
    if (window.parent !== window) {
      window.parent.postMessage({ t: 'ui:wfs', on: want }, location.origin);
    }
  } catch (e) { /* 异源 / 无外壳：忽略 */ }
}

function toggleFullscreen() {
  const el = document.getElementById('stageWrap');
  if (!el) return;
  /* 网页全屏时按「退出」/F：直接退回到普通页面（不要再切成原生全屏，
     否则按钮写着「退出」却进得更彻底，用户只会更懵）。 */
  if (document.body.classList.contains('wfs')) { setWebFullscreen(false); return; }
  // 已在原生全屏：退出
  if (document.fullscreenElement || document.webkitFullscreenElement) {
    const exit = document.exitFullscreen || document.webkitExitFullscreen
      || document.msExitFullscreen;
    if (exit) exit.call(document);
    return;
  }
  // 已在伪全屏：退出
  if (el.classList.contains('fsp')) {
    el.classList.remove('fsp');
    onFsChange();
    return;
  }
  const req = el.requestFullscreen || el.webkitRequestFullscreen
    || el.msRequestFullscreen;
  if (req) {
    try {
      /* Android Chrome 认 navigationUI:'hide'：进入全屏后不显示它自己的导航栏/提示条，
         省得系统那条"若要退出全屏…"压住我们自己的工具栏。其它浏览器忽略这个参数。 */
      let p;
      try { p = req.call(el, { navigationUI: 'hide' }); }
      catch (e) { p = req.call(el); }
      // 被浏览器拒绝（没有用户手势等）时退化成伪全屏，别什么都不发生
      if (p && p.catch) p.catch(() => { el.classList.add('fsp'); onFsChange(); });
      return;
    } catch (e) { /* 落到下面的伪全屏 */ }
  }
  el.classList.add('fsp');
  onFsChange();
}

/* 显示控制条 + 退出按钮，并重置自动淡出计时。
   隐藏时长与「弹出时把对话框顶上去」都在设置 → 播放/手势里。 */
function showFsChrome() {
  const el = document.getElementById('stageWrap');
  if (!el || !el.classList.contains('fs')) return;
  const ctl = document.getElementById('controls');
  const ex = document.getElementById('fsExit');
  if (ctl) ctl.classList.add('show');
  if (ex) ex.classList.add('show');
  el.classList.remove('hidecur');
  // 控制条这一帧才摆到位：先量一次，下一帧再量一次（旋转屏幕/换行时高度会变）
  syncFsLift();
  requestAnimationFrame(syncFsLift);
  if (_fsChromeTimer) { clearTimeout(_fsChromeTimer); _fsChromeTimer = null; }
  const ms = Number(SET.fsBarHide);
  if (ms > 0) _fsChromeTimer = setTimeout(hideFsChrome, ms);
  /* 光标隐藏独立于工具栏：点按钮唤出工具栏后，只要鼠标不再动，光标也该隐藏
     （工具栏设成「不隐藏」时 ms=0，上面那条计时器不会跑）。 */
  _armCursorHide(ms > 0 ? ms : 2600);
}

/* 收起控制条（自动淡出 / 再点一下画面 / 退出全屏都走这里） */
function hideFsChrome() {
  if (_fsChromeTimer) { clearTimeout(_fsChromeTimer); _fsChromeTimer = null; }
  const w = document.getElementById('stageWrap');
  if (!w) return;
  const c = document.getElementById('controls');
  const e = document.getElementById('fsExit');
  if (c) c.classList.remove('show');
  if (e) e.classList.remove('show');
  if (w.classList.contains('fs')) w.classList.add('hidecur');
  // 控制条淡出了，气泡不能还悬在画面上（拖动中的除外，那是手指/鼠标正在上面）
  if (!seekDrag.on) hideSeekTip();
  syncFsLift();
}

/* 全屏工具栏：位置（上/下）与显示哪几组 —— 由设置决定，改完立刻生效 */
function syncFsBarUi() {
  const wrap = document.getElementById('stageWrap');
  const ctl = document.getElementById('controls');
  if (wrap) wrap.classList.toggle('barTop', (SET.fsBarPos || 'bottom') === 'top');
  if (!ctl) return;
  const on = String(SET.fsBarShow || 'play,prog,opt').split(',');
  ctl.classList.toggle('hidePlay', on.indexOf('play') < 0);
  ctl.classList.toggle('hideProg', on.indexOf('prog') < 0);
  ctl.classList.toggle('hideOpt', on.indexOf('opt') < 0);
  syncFsExitBtn();
}

/* 右上角那个「✕ 退出全屏」：工具栏里已经有「⛶ 退出」时就是多余的（2026-11-18 反馈），
   只在用户把「选项」那一组藏掉（工具栏里没退出按钮了）时才露出来兜底。 */
function syncFsExitBtn() {
  const ex = document.getElementById('fsExit');
  const ctl = document.getElementById('controls');
  if (!ex || !ctl) return;
  /* 网页全屏（wfs）不是系统全屏：没有系统返回键/手势可退，所以把它标出来，
     让按钮文案直接说「退出网页全屏」。显隐跟原生全屏完全一样 —— 只随工具栏
     出现/淡出（2026-11-24 用户：右上角一直挂着关闭按钮很难看）。wfs 进来时
     会先弹一次工具栏，之后按「设置 → 播放/手势」的单击/双击再唤出
     （双击默认=暂停，会顺带把工具栏弹出来）。 */
  const webFs = document.body.classList.contains('wfs');
  ex.classList.toggle('redundant', !ctl.classList.contains('hideOpt'));
  ex.textContent = webFs ? '✕ 退出网页全屏' : '✕ 退出全屏';
}

/* 工具栏弹出时把对话框顶上去，别糊住字幕。
   工具栏压在屏幕底部，对话框也贴着画面底部 —— 这里按**两者实际重叠多少**算位移，
   再换算回 1280×720 的舞台坐标（#stage 整体被 scale 过，直接给屏幕像素会顶过头）。 */
function syncFsLift() {
  const st = document.getElementById('stage');
  if (!st) return;
  const wrap = document.getElementById('stageWrap');
  const ctl = document.getElementById('controls');
  let lift = 0;
  if (wrap && ctl && wrap.classList.contains('fs')
      && ctl.classList.contains('show')
      && SET.fsBarLift !== false
      && (SET.fsBarPos || 'bottom') === 'bottom') {
    const sr = st.getBoundingClientRect();
    const cr = ctl.getBoundingClientRect();
    if (sr.height > 0 && cr.height > 0) {
      const scale = sr.width / 1280 || 1;
      /* 用实际生效的底距（长句把框顶上去时 layoutMsgChrome 会把它压小），
         否则工具栏弹出时按设置值算会多顶一截。 */
      const yEff = ST.msgYEff != null ? ST.msgYEff : (Number(SET.msgY) || 0);
      const msgBottom = sr.bottom - yEff * scale;
      const overlap = msgBottom - cr.top + 8;      // 留 8px 缝，别贴死
      if (overlap > 0) lift = overlap / scale;
      // 别把对话框顶出画面：按**实际框高**留 12px 上边距（长句比 msgH 高）
      const winEl = document.getElementById('msgWindow');
      const boxH = winEl && winEl.offsetHeight ? winEl.offsetHeight : (Number(SET.msgH) || 150);
      const maxLift = Math.max(0, 720 - boxH - 12);
      lift = Math.min(lift, maxLift);
    }
  }
  st.style.setProperty('--fsLift', (lift > 0 ? Math.round(lift) : 0) + 'px');
}

function _fsShowCursor(e) {
  /* 触屏也会合成鼠标事件（点一下 → mousemove/mousedown/click），
     以前这里无差别弹工具栏 —— 手机上"点一下画面就冒出工具栏"就是这么来的
     （2026-11-18 反馈）。只认真正的鼠标移动。 */
  if (e) {
    if (e.sourceCapabilities && e.sourceCapabilities.firesTouchEvents) return;
    if (e.mozInputSource === 1) return;          // Firefox：1 = 触摸
  }
  _wakeCursor();                                 // 鼠标动了先把光标露出来
  showFsChrome();
}

/* 控制条在「main 里」与「#stageWrap 里」之间来回搬 */
function _fsMoveControls(on) {
  const wrap = document.getElementById('stageWrap');
  const ctl = document.getElementById('controls');
  if (!wrap || !ctl) return;
  /* 进度条气泡也必须跟着进全屏子树：原生全屏只渲染 #stageWrap 本身，
     留在 main 里的 fixed 元素（哪怕 z-index 再高）根本不参与绘制 ——
     那样全屏时拖进度条就"没有句号和位置提示"，和非全屏对不上。 */
  const tip = document.getElementById('seekTip');
  if (on) {
    if (!_ctlHome) _ctlHome = { parent: ctl.parentNode, next: ctl.nextSibling };
    if (ctl.parentNode !== wrap) wrap.appendChild(ctl);
    if (tip && tip.parentNode !== wrap) wrap.appendChild(tip);
    ctl.classList.add('in-fs');
  } else {
    ctl.classList.remove('in-fs');
    ctl.classList.remove('show');
    if (tip && _ctlHome && tip.parentNode !== _ctlHome.parent) {
      _ctlHome.parent.appendChild(tip);      // fixed 定位，放回父节点哪个位置都不影响布局
    }
    if (_ctlHome && ctl.parentNode !== _ctlHome.parent) {
      // 记住的后继兄弟可能已被移除，退回 appendChild
      if (_ctlHome.next && _ctlHome.next.parentNode === _ctlHome.parent) {
        _ctlHome.parent.insertBefore(ctl, _ctlHome.next);
      } else {
        _ctlHome.parent.appendChild(ctl);
      }
    }
    _ctlHome = null;
  }
}

/* 退出按钮：只在第一次进全屏时创建一次，之后复用 */
function _ensureFsExit() {
  const wrap = document.getElementById('stageWrap');
  if (!wrap) return;
  if (!document.getElementById('fsExit')) {
    const b = document.createElement('button');
    b.id = 'fsExit';
    b.type = 'button';
    b.textContent = '✕ 退出全屏';
    b.onclick = (e) => { e.stopPropagation(); toggleFullscreen(); };
    b.addEventListener('touchstart', (e) => e.stopPropagation(), { passive: true });
    wrap.appendChild(b);
  }
  syncFsExitBtn();
}

function onFsChange() {
  const el = document.getElementById('stageWrap');
  const fs = _fsActive();
  if (el) el.classList.toggle('fs', fs);
  if (window.__fsMenuHide) window.__fsMenuHide();
  /* 全屏时尽量把屏幕转成横屏（舞台本来就是 16:9 横版），退出时解锁回到
     系统默认的竖屏。iOS / 桌面拿不到锁权限，静默失败（见 common.js 的 ESC.orient）。 */
  if (window.ESC && ESC.orient) {
    if (fs) ESC.orient.lockLandscape(); else ESC.orient.unlock();
  }
  fitStage();
  const b = document.getElementById('btnFs');
  if (b) {
    b.textContent = fs ? '⛶ 退出' : '⛶ 全屏';
    /* 全屏里只有一个动作（退出），别让读屏还念"全屏 / 网页全屏" */
    b.setAttribute('aria-label', fs ? '退出全屏' : '全屏 / 网页全屏');
  }
  _fsMoveControls(fs);
  if (fs && el) {
    _ensureFsExit();
    /* 纯触屏（手机/平板）没鼠标可动，别绑 mousemove：绑了反而会被合成的
       鼠标事件触发，一点画面就弹工具栏。这里直接查媒体查询（CAN_HOVER 定义在文件靠后）。 */
    const hasHover = !!(window.matchMedia
      && window.matchMedia('(hover: hover) and (pointer: fine)').matches);
    if (hasHover) el.addEventListener('mousemove', _fsShowCursor);
    /* 触屏**不在** touchstart / 进入全屏时自动弹工具栏：
       单击要不要弹由「设置 → 播放/手势」决定。用户把单击设成「下一句」就是
       不想被工具栏打断（2026-11-18 反馈），那进来时也别弹。
       **网页全屏例外**：它不是系统全屏，没有返回键可用，进来时必须让用户看见
       「退出」在哪儿（2026-11-24 反馈：网页全屏后没有任何选项）。 */
    const webFs = document.body.classList.contains('wfs');
    if ((SET.tapOnce || 'bar') === 'bar' || webFs) showFsChrome();
    /* 光标隐藏独立计时：不依赖工具栏是否弹出/是否配了自动隐藏。 */
    if (hasHover) _armCursorHide((SET.tapOnce || 'bar') === 'bar' ? 2600 : 1200);
  } else if (el) {
    el.removeEventListener('mousemove', _fsShowCursor);
    _stopCursorHide();
    if (_fsChromeTimer) { clearTimeout(_fsChromeTimer); _fsChromeTimer = null; }
    syncFsLift();                    // 退出全屏：对话框位置归零
  }
}
document.addEventListener('fullscreenchange', onFsChange);
document.addEventListener('webkitfullscreenchange', onFsChange);
/* 全屏按钮 = 一个按钮两种全屏，切法全在**同一个菜单**里（用户 2026-11-23）：
   · 桌面：鼠标移上去弹菜单，点哪项进哪个；
   · 触屏：点一下弹菜单（没有 hover；以前只能双击进网页全屏，而且进去以后
     没有任何可见的退出路径 —— 菜单里的「退出网页全屏」就是出口）；
   · 键位：F / Shift+F 照旧。
   按钮自己**不挂 title** —— 原生 title 气泡会和菜单叠成两个浮窗，快捷键写在
   菜单项里（全屏（F） / 网页全屏（Shift+F））。 */
(function initFsButton() {
  const btn = document.getElementById('btnFs');
  if (!btn) return;
  const canHover = () => !_noHover();

  const menu = document.createElement('div');
  menu.id = 'fsMenu';
  menu.className = 'fsMenu';
  menu.hidden = true;
  menu.innerHTML = '<button type="button" data-fs="native"></button>'
    + '<button type="button" data-fs="web"></button>';
  /* 必须挂在 #stageWrap 里：原生全屏只渲染被 requestFullscreen 的那个元素，
     挂在 body 上时全屏中根本不显示（fixed 定位不受 #stageWrap 的裁剪影响）。 */
  (document.getElementById('stageWrap') || document.body).appendChild(menu);
  let hideT = 0;
  let clickT = 0;
  /* 触屏点按会合成一串鼠标事件（pointerover→mouseenter→mousedown→click）。
     以前 mouseenter 先把菜单打开，紧接着 click 看到"已经开着"就关掉 ——
     用户必须点第二次才看得见菜单（2026-11-24 反馈）。 */
  let lastTouchAt = 0;

  function syncItems() {
    /* 这个菜单**只在没进全屏时**出现（进去以后按钮本身就是「退出」），
       所以两项永远是"进入"文案，不会再问一次"要不要退出"。 */
    const k = (typeof keyLabelsOf === 'function') ? keyLabelsOf('fullscreen') : 'F';
    const a = menu.querySelector('[data-fs="native"]');
    const b = menu.querySelector('[data-fs="web"]');
    if (a) a.textContent = '全屏（' + k + '）';
    if (b) b.textContent = '网页全屏（Shift+' + k + '）';
  }
  function show(force) {
    /* 触屏刚按下时浏览器补发的 mouseenter 不算"悬停"：否则它先把菜单打开、
       随后那次 click 又把它关掉，表现就是"要点两下"。 */
    if (!force && Date.now() - lastTouchAt < 900) return;
    clearTimeout(hideT);
    syncItems();
    menu.hidden = false;
    const r = btn.getBoundingClientRect();
    const w = menu.offsetWidth, h = menu.offsetHeight;
    const left = Math.max(6, Math.min(r.right - w, innerWidth - w - 6));
    let top = r.top - h - 8;
    if (top < 6) top = Math.min(innerHeight - h - 6, r.bottom + 8);
    menu.style.left = Math.round(left) + 'px';
    menu.style.top = Math.round(top) + 'px';
  }
  function hideNow() {
    clearTimeout(hideT);
    menu.hidden = true;
  }
  function hideSoon() {
    clearTimeout(hideT);
    hideT = setTimeout(() => { menu.hidden = true; }, 180);
  }

  btn.removeAttribute('title');
  btn.setAttribute('aria-label', '全屏 / 网页全屏');
  btn.onclick = (e) => {
    e.stopPropagation();
    /* **已经在任何全屏里 → 直接退出，不再弹切换菜单**：按钮上写的就是「退出」，
       再问一次"要全屏还是网页全屏"自相矛盾（2026-11-24 用户反馈）。 */
    if (_fsActive()) {
      clearTimeout(clickT);
      clickT = 0;
      hideNow();
      toggleFullscreen();
      return;
    }
    if (e.shiftKey) { hideNow(); setWebFullscreen(); return; }
    if (!canHover()) {
      /* 触屏（未进全屏）：点一下开/关菜单，选进哪种全屏。 */
      if (menu.hidden) show(true); else hideNow();
      return;
    }
    if (e.detail >= 2) return;        // 桌面双击不再当快捷键（会和菜单打架）
    /* 桌面单击 = 进原生全屏（延迟 230ms 是历史习惯，给菜单点击让路）。 */
    clearTimeout(clickT);
    clickT = setTimeout(() => {
      clickT = 0;
      hideNow();
      toggleFullscreen();
    }, 230);
  };
  btn.addEventListener('touchstart', (e) => e.stopPropagation(), { passive: true });
  /* 记下"这一下是手指/笔"：决定上面 show() 是否忽略合成 mouseenter */
  btn.addEventListener('pointerdown', (e) => {
    if (e.pointerType && e.pointerType !== 'mouse') lastTouchAt = Date.now();
  }, { passive: true });
  /* 悬停菜单只在真有鼠标的设备上绑 —— 触屏设备绑了只会被合成事件反复触发 */
  if (canHover()) {
    /* 全屏里悬停也不再弹菜单：那时按钮是「退出」，鼠标点一下就走 */
    btn.addEventListener('mouseenter', () => { if (!_fsActive()) show(false); });
    btn.addEventListener('mouseleave', hideSoon);
    menu.addEventListener('mouseenter', () => clearTimeout(hideT));
    menu.addEventListener('mouseleave', hideSoon);
  }
  /* 触屏点菜单以外的任何地方 → 收起（菜单是浮层，收不起来会一直挡着画面） */
  document.addEventListener('pointerdown', (e) => {
    if (menu.hidden) return;
    const t = e.target;
    if (t && (menu.contains(t) || btn.contains(t))) return;
    hideNow();
  }, true);
  menu.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    e.preventDefault();
    e.stopPropagation();
    hideNow();
    if (b.dataset.fs === 'web') setWebFullscreen();
    else toggleFullscreen();
  });
  window.addEventListener('scroll', hideNow, true);
  window.addEventListener('resize', hideNow);
  window.__fsMenuHide = hideNow;
})();

/* 在全屏工具栏上点按钮时重置自动隐藏计时：
   否则手机上"点开工具栏→看两秒→刚要点"就淡没了。 */
(function bindFsBarKeepAlive() {
  const ctl = document.getElementById('controls');
  if (!ctl) return;
  ctl.addEventListener('click', e => {
    /* togglePlay() 内部是 $('#btnPlay').click() 这种**程序化点击**：
       它也会冒泡到这里，导致"双击=暂停"刚收起的工具栏又被弹出来。
       只有真人在工具栏上点的才算"正在用工具栏"。 */
    if (!e.isTrusted) return;
    if (_fsActive()) showFsChrome();
  }, true);
})();

/* ================= 画面 ================= */
/* 背景/CG 层「台上现在是哪张图」的状态。
 *
 * 为什么需要记这个：点进度条、点台词、上一句/下一句都走 seekTo()，
 * 而 seekTo() 会从第 0 条开始重放画面指令。旧写法每次都 innerHTML=''
 * 再 new Image，于是舞台先空一帧（透出黑底）、新图再从 opacity:0 淡入
 * 0.45s——每跳一次就闪一下黑屏。
 * 现在同一张图直接复用（不拆不建不淡入），真换图就新旧叠放交叉淡入，
 * 任何时刻图层里都有图。
 * hit：本轮重建里有没有下过这类指令（没下过说明这个位置本来没图，需清空）。 */
const VIS = {
  bg: { key: null, el: null, hit: false },
  /* stale：台上这张 CG 是上一段/上一次跳转留下来的（本段没再下过 CG 指令）。
     换背景时要把这种遗留图收掉，否则它一直盖着新背景，见 dropCgForBg。 */
  cg: { key: null, el: null, hit: false, stale: false },
};

/* Unity ADV 的转场枚举 Motion。全站只用到 4 个 Wipe 方向 + None：
   ShowBackground 里 Wipe 占 23%（WipeLeft 5451+1662+310、WipeBottom/Top 各约 250），
   HideBackground 里 WipeRight 占 26%，其余 None = 交叉淡入。
   方向语义按「旧图被擦向哪一侧」定义 == 「新图的可见带从对侧扩张」：
     WipeLeft  可见带从右缘往左长（旧图从右往左被吃掉）
     WipeRight 从左缘往右 / WipeTop 从下往上 / WipeBottom 从上往下
   值就是该方向「初始/收尾」时的 clip-path（inset 顺序 = 上右下左）。 */
const WIPE = {
  WipeLeft: 'inset(0 0 0 100%)',
  WipeRight: 'inset(0 100% 0 0)',
  WipeTop: 'inset(100% 0 0 0)',
  WipeBottom: 'inset(0 0 100% 0)',
};
function clipSet(el, v) {
  el.style.clipPath = v;
  el.style.webkitClipPath = v;
}
/** 让新图按 Wipe 方向「擦」进来（起点已裁好，这里只负责跑到全开）。
 *  必须先强制一次布局：新 <img> 的初始 clip-path 是在同一次任务里设的，
 *  浏览器还没为它算过样式，直接设终值会被当成"没有起点"而瞬间跳到全开
 *  （实测就是这样：一帧就位，看起来和硬切没区别）。 */
function wipeIn(img, motion, ms) {
  void img.offsetWidth;                    // 强制 reflow，让起点生效
  img.style.transition = `clip-path ${ms}ms linear, -webkit-clip-path ${ms}ms linear`;
  clipSet(img, 'inset(0 0 0 0)');
}

/* ================= 缺画面素材（黑屏）要说出来 =================
 * 序章第1段 101–103 句那种黑屏是**剧本自己**的演出（先 HideEventCg，背景早在
 * 第26句就 HideBackground 了），属于原作画面，不用管。
 * 真正会被当成"黑屏 bug"的是另一种：这句该显示 CG / 背景，但素材没导出
 * —— 安装时图片包没下全、imgmap 里没这个键、文件被清理或杀毒删掉。这时舞台
 * 一张图都没有，只剩字幕，用户完全分不清是自己没下素材还是程序坏了
 * （2026-12-02 用户反馈「序章第1段109句黑屏只有字幕」实测就是这样：把
 *   web/media/img/cg/83438378_35303038_8BA492CA_8261_824F824F.jpg 挪走，
 *   第109句立刻变成纯黑 + 字幕，挪回来就正常）。
 * 所以只报「有指令却没有图」：一次性 toast + 落 app.log（带素材名，能直接对上
 * 是哪个文件）。剧本自己清空画面（key 为空）不报。 */
const MISS_ART = new Set();
function warnMissingArt(kind, key) {
  if (!key) return;
  const tag = kind + '|' + key;
  if (MISS_ART.has(tag)) return;
  MISS_ART.add(tag);
  const what = kind === 'cg' ? 'CG' : '背景';
  try {
    ESC.reportError('warn', `缺画面素材（${what}）: ${key}`, 'player');
  } catch (e) { /* 上报失败不能影响播放 */ }
  if (MISS_ART.size <= 3) {          // 缺很多图时别把屏幕刷满
    toast(`缺少画面素材（${what}），这里只有字幕 —— 到「剧情安装」重装这部剧可补回`);
  }
}

/** 往某个图层画一张图（背景 / CG 共用）：同图复用、换图交叉淡入或 Wipe */
function setLayerImage(kind, sel, id, fade, motion, soft) {
  const L = $(sel), st = VIS[kind];
  const key = id || '';
  const list = key ? candsOf(kind === 'bg' ? 'back' : 'cg', key) : [];
  const ms = Math.max(fade || 0, 0) * 1000;
  st.hit = true;
  if (!key || !list.length) {
    if (key) warnMissingArt(kind, key);   // 有指令、没有可用的图 → 这就是黑屏的来源
    /* 清空也要遵守剧本 Time：HideEventCg 全站 955 条里 882 条 Time=0.75，
       以前这里一帧 innerHTML=''，整屏 CG 直接消失、露出背景 —— 自动播放
       和手动逐句都一样"啪"地闪一下。跳转重放默认仍直接清（瞬时恢复现场），
       只有 soft（相邻句手动切句）才淡出，和换图走同一套交叉淡入口径。 */
    const olds = Array.from(L.children);
    st.key = null; st.el = null;
    if (!olds.length) return Promise.resolve();
    if ((ST.fastForward && !soft) || ms <= 0) {
      L.innerHTML = '';
      return Promise.resolve();
    }
    olds.forEach(i => {
      i.style.transition = `opacity ${ms}ms`;
      i.style.opacity = 0;
    });
    setTimeout(() => {
      olds.forEach(i => { if (i.parentNode === L) i.remove(); });
    }, ms + 60);
    return wait(ms);
  }
  /* instant = 跳转重放（fastForward）：不演淡入，直接就位。
     soft=true 是例外：这一次虽然也在 seek 重放里，但它是「上一句 / 下一句」
     相邻切句，换图仍要走淡入 —— 否则整屏 CG 差分是硬切，观感就是"闪一下"
     （自动播放逐条执行时是有剧本 Time 淡入的）。见 seekTo 对 lastCg 的处理。 */
  const instant = ST.fastForward && !soft;
  const wipe = !instant && !!WIPE[motion];
  if (st.key === key && st.el && st.el.parentNode === L) {
    // 同一张图：不清层、不重建、不淡入（filter 由随后的颜色乘算指令重新施加）
    st.el.style.filter = '';
    /* 镜头状态也要归零：ZoomInEventCG / StareEventCG 是往这张 img 上写的内联 transform，
       再次 ShowEventCg 同一张图时会复用同一个 <img>，不清就会带着上一幕的放大/偏移，
       看起来像"画面被挤到角落且回不来"。 */
    st.el.style.transform = '';
    st.el.style.transformOrigin = '';
    clipSet(st.el, 'inset(0 0 0 0)');
    if (instant) L.querySelectorAll('img').forEach(o => { if (o !== st.el) o.remove(); });
    return instant ? Promise.resolve() : wait(fade * 1000);
  }
  const img = applyChain(new Image(), list);
  img.style.filter = '';
  /* Wipe 模式下不提 opacity：否则会和擦除叠出「淡 + 擦」两层效果。
     硬切（instant）这次也从 0 起步：这张 <img> 带着不透明底色 #05060a
     （player.css），图还没解码就以 opacity:1 叠上去，会把旧图整块盖成黑的
     一瞬。缓存冷的时候这一下就是肉眼可见的"闪黑"，reveal 里改成能画出来
     之后再同一帧换图上屏。 */
  img.style.opacity = wipe ? 1 : 0;
  img.style.transition = instant ? 'none' : `opacity ${fade}s`;
  if (wipe) clipSet(img, WIPE[motion]);
  const olds = Array.from(L.children);
  L.appendChild(img);
  st.key = key; st.el = img;
  let done = false;
  const dropOld = () => olds.forEach(o => { if (o !== img) o.remove(); });
  const reveal = () => {
    if (done) return; done = true;
    if (instant) {
      /* 解码完成后再上屏 + 撤旧图（同一帧交换）：硬切也不能露黑底，
         图没准备好时先让旧图顶着。decode 不可用 / 失败就退回同步交换。 */
      const swap = () => { img.style.opacity = 1; dropOld(); };
      if (img.decode) img.decode().then(swap, swap);
      else swap();
      return;
    }
    if (wipe) wipeIn(img, motion, ms);
    else requestAnimationFrame(() => { img.style.opacity = 1; });
    // 等新图真的能画出来再撤旧图：中间不能有「两张都没有」的瞬间
    setTimeout(dropOld, ms + 80);
  };
  if (img.complete && img.naturalWidth) reveal();
  else {
    img.addEventListener('load', reveal, { once: true });
    /* 候选链走完仍加载不出来才算失败，避免中途误撤旧图；
       同时这也是"素材文件缺失"的最终证据（见 warnMissingArt）。 */
    img.addEventListener('error', () => {
      if ((img.dataset.chain || '').length) return;   // 还有候选：applyChain 会换下一张
      warnMissingArt(kind, key);
      reveal();
    });
    setTimeout(reveal, 2500);              // 兜底：别让旧图永远压在台上
  }
  return instant ? Promise.resolve() : wait(ms);
}

/* 版本戳只留在 window 上：控制台敲 PLAYER_BUILD 可查当前跑的是哪份代码。
   不再往页面标题里追加排查标记 —— 标题是给用户看的，不是调试输出。 */
window.PLAYER_BUILD = '2026-11-24a';

/* 粒子层渲染路径：**默认走 canvas**。
   DOM 版一层邪気/冷気 要建 480 个 500~1000px 的 `.fxp` 节点 + 480 张染色贴图
   （实测 #stage 子节点 500、创建时 67~175ms 长任务），真实 GPU 上合成/图块预算
   打爆后退化成「整层画黑」：用户看到的就是目标句那一帧闪屏，以及页面上其它
   控件跟着一起变黑（2026-11-11 录屏 char_415 第3段第36句）。
   canvas 版把每发射器画进一块 1280×720 画布（同帧只有 6 个节点、创建 2~3ms），
   混合模式仍是组级 plus-lighter，画面参数与 DOM 版逐字对应。
   `?fxdom=1` 可强制回退到 DOM 版做对照。 */
const FX_CANVAS = !/[?&]fxdom=1\b/.test(location.search);

/* ================= 跨段/跳转留下的旧 CG 必须让位给新背景 =================
 * CG 和背景是两层，CG 盖在背景上面（player.css：`#cgLayer img` 是
 * absolute + inset:0 铺满舞台、还带不透明底色 #05060a），所以台上只要还挂着
 * 一张 CG，底下背景怎么换都看不见。剧本自己的规矩是「换场景先 HideEventCg，
 * 再 ShowBackground」—— 全量 611 部剧情 / 3881 段里，"CG 亮着就改背景"只有
 * 1 例（char_317 第6段 @870），"HideEventCg 之后同段内不再 ShowBackground"
 * 是 0 例。
 *
 * 出问题的是**跨段 / 跳转 / 重播**：playPart 和 seekTo 都用
 * resetStage({keepVisual:true}) 刻意保留画面（段与段之间大多是同一场景接着演），
 * 但上一段留下的 CG 不会自己退场；而「上一段结束时 CG 还亮着、下一段第 0/1 条
 * 就是 ShowBackground」的边界有 153 处。那些地方新背景确实换上台了，却整个被
 * 旧 CG 盖住 —— 文字在走、画面不动，切句、重播都一样。
 * 2026-11-10 用户反馈的就是它：播放记录跳到「メイドハータン 第5段第47句」
 * （该段第 272 条是 ShowEventCg 全屏 CG），再点第6段 —— 第6段第 1 条
 * ShowBackground 被那张 CG 一直压着，怎么切都不变。
 *
 * 判据是 VIS.cg.stale（"这张 CG 是上一段/上一次跳转遗留的"，由 resetStage
 * 置位、由任何一次 setCg 清除）：只收遗留图，**不碰本段自己挂上的 CG**，
 * 所以段内的 CG 演出（连续切图、推近/凝视镜头）完全不受影响。 */
function dropCgForBg() {
  const L = $('#cgLayer');
  if (!L) return;
  if (!VIS.cg.stale) return;                    // 本段自己的 CG：不归这里管
  if (!VIS.cg.el && !L.childElementCount) { VIS.cg.stale = false; return; }
  L.innerHTML = '';
  VIS.cg.key = null;
  VIS.cg.el = null;
  VIS.cg.stale = false;
}

/** 显示背景：Time 是转场时长（全站默认 0.75s，Time=0 表示硬切）。
 *  soft=true 只给「相邻句手动切句」用：跳转重放本来是瞬时换图，但那样
 *  整屏场景一帧换掉，和自动播放的淡入/擦除差得太远（见 seekTo）。 */
function setBackground(id, m, soft) {
  /* 放在"同一张背景走早退分支"之前：跨段时下一段开场的背景常常和上一段
     是同一张，走早退的话那张遗留 CG 就清不掉了。 */
  dropCgForBg();
  const fade = m ? num(m.Time, 0.75) : 0.45;
  return setLayerImage('bg', '#bgLayer', id, fade, m && m.Motion, soft === true);
}

/** 隐藏背景：以前直接 innerHTML='' 瞬间消失，而数据里 HideBackground 的 Time
 *  93% 是 0.75/0.5/0.3 秒、26% 带 WipeRight —— 那是一个完整转场，不是硬切。 */
function hideBackground(m, soft) {
  const L = $('#bgLayer'), st = VIS.bg;
  st.hit = true;
  const imgs = Array.from(L.children);
  st.key = null; st.el = null;
  if (!imgs.length) return Promise.resolve();
  const ms = Math.max(num(m && m.Time, 0.75), 0) * 1000;
  const wipe = WIPE[m && m.Motion];
  /* soft：相邻句手动切句时，HideBackground 也按剧本 Time 擦/淡出去。
     跳转（拖进度条 / 点句子）仍然直接清空 —— 那是"恢复现场"。 */
  if ((ST.fastForward && !soft) || ms === 0) {
    L.innerHTML = '';
    return Promise.resolve();
  }
  imgs.forEach(i => {
    if (wipe) {
      i.style.transition = `clip-path ${ms}ms linear, -webkit-clip-path ${ms}ms linear`;
      clipSet(i, wipe);
    } else {
      i.style.transition = `opacity ${ms}ms`;
      i.style.opacity = 0;
    }
  });
  /* 只删「这次要隐藏的那几张」，不要整层 innerHTML = ''：
     按住 K 快进时 Hide 之后立刻就有新的 ShowBackground，810ms 后这条定时器
     会把刚换上的**新背景**一起清掉 —— 表现就是快进到某些节点背景突然没了，
     回上一句再下一句又正常（2026-11-09 用户反馈的正是这个）。 */
  setTimeout(() => {
    imgs.forEach(i => { if (i.parentNode === L) i.remove(); });
  }, ms + 60);
  return wait(ms);
}

function setDoubleBackground(l, r) {
  dropCgForBg();                    // 同上：换背景就代表 CG 场景结束
  const L = $('#bgLayer');
  const key = `D|${l || ''}|${r || ''}`;
  VIS.bg.hit = true;
  const instant = ST.fastForward;
  if (VIS.bg.key === key && L.childElementCount === 2) {
    return instant ? Promise.resolve() : wait(400);
  }
  VIS.bg.key = key; VIS.bg.el = null;
  const olds = Array.from(L.children);
  const made = [];
  [[l, 'left'], [r, 'right']].forEach(([id, side]) => {
    const list = id ? candsOf('back', id) : [];
    if (!list.length) return;
    const img = applyChain(new Image(), list);
    img.className = 'half';
    img.style[side] = '0';
    if (instant) img.style.opacity = 1;
    L.appendChild(img);
    made.push(img);
  });
  if (!made.length) {
    L.innerHTML = '';
    VIS.bg.key = null;
    return Promise.resolve();
  }
  let n = made.length, fired = false;
  const drop = () => {
    if (fired) return; fired = true;
    olds.forEach(o => { if (made.indexOf(o) < 0) o.remove(); });
  };
  const one = () => { if (--n <= 0) drop(); };
  made.forEach(im => {
    let used = false;
    const once = () => { if (used) return; used = true; one(); };
    if (im.complete && im.naturalWidth) { once(); return; }
    im.addEventListener('load', once, { once: true });
    im.addEventListener('error', () => { if (!(im.dataset.chain || '').length) once(); }, { once: true });
  });
  setTimeout(drop, 2500);
  return instant ? Promise.resolve() : wait(400);
}

function setCg(id, fade, soft) {
  /* 任何一条 CG 指令（含 HideEventCg 的清空）都算"这张 CG 归本段管"：
     取消 resetStage 打上的 stale 标记，setBackground 就不会来收它
     （见 dropCgForBg）。 */
  VIS.cg.stale = false;
  const f = (fade == null || !isFinite(fade)) ? 0.3 : Math.max(fade, 0);
  return setLayerImage('cg', '#cgLayer', id, f, null, soft === true);
}

/* 「上一句 / 下一句」相邻切句时 CG 换图的淡入时长（秒）。
   比剧本里的默认 0.5s 短一点：手点是主动切句，观众不想等太久，
   但也不能硬切 —— 整屏图硬切就是"闪一下"。 */
const CG_SOFT_FADE = 0.25;
/* 「上一句 / 下一句」相邻切句时背景转场的时长（秒）。剧本 ShowBackground 的
   Time 中位是 0.75s —— 自动播放是在台词出现前跑完的，手动逐句时台词已经
   在旁边了，0.75s 会显得画面在拖；取 0.35s 既不是硬切，也不和读字抢时间。 */
const BG_SOFT_FADE = 0.35;

/** 当前台上的 CG：交叉淡入期间 #cgLayer 里可能同时有新/旧两张，取状态里记的那张 */
function cgImg() { return VIS.cg.el || $('#cgLayer').querySelector('img'); }

/* ================= CG 镜头（推近 / 复位） =================
 * 这套指令在脚本里是**成对**的，不是独立特效：
 *   · `ZoomInEventCG{Rate:1.01~1.6}` 推近，随后再发一条 `ZoomInEventCG{Rate:1}` 拉回原样
 *     （全站 524 条里 Rate=1 的 205 条基本都扮演"复位"）；
 *   · `StareEventCG` 慢推 1.12（6 秒），`EndStareEventCG` 拉回（829/825 条，成对）；
 *   · `FastZoomInEventCG` 是"砸进去"的冲击镜头：**全站 45 条都带 EventImage**，
 *     语义是"先切到这张 CG，再放大到 Rate"，后面常紧跟 `Shake` 震屏。
 *     （旧实现完全忽略 EventImage，这 45 处演出都少了一次切图。）
 * `PosX/PosY` 是**放大中心**（1280×720 舞台坐标），不是位移量。 */
function camOrigin(m) {
  return `${num(m.PosX, 640) / 1280 * 100}% ${num(m.PosY, 360) / 720 * 100}%`;
}
/** instant=true 用于跳转重放：不演过渡、不等待，直接落到最终状态 */
async function zoomCg(m, instant) {
  if (m.EventImage) await setCg(m.EventImage, 0);   // FastZoom：先换图（瞬时，原作就是砸进来）
  const img = cgImg();
  if (!img) return;
  img.style.transformOrigin = camOrigin(m);
  img.style.transition = instant ? 'none' : `transform ${num(m.Time, 1)}s ease`;
  img.style.transform = `scale(${num(m.Rate, 1.3)})`;
  if (num(m.Blur, 0) > 0) img.style.filter = `blur(${num(m.Blur, 0)}px)`;
  if (!instant) await wait(num(m.Time, 1) * 1000);
}
async function stareCg(m, instant) {
  const img = cgImg();
  if (!img) return;
  const back = m.Method === 'EndStareEventCG';
  img.style.transformOrigin = '50% 50%';            // 凝视不带焦点参数，永远以画面正中推
  img.style.transition = instant ? 'none' : (back ? 'transform .5s' : 'transform 6s ease-out');
  img.style.transform = `scale(${back ? 1 : 1.12})`;
}

/* ================= 立绘 ================= */
const POS_X = { Left: '23%', Center: '50%', Right: '77%', All: '50%' };
/* ShowStand / HideStand 的 Motion：Right/Left/Up/Down 是「从该方向滑进来/滑出去」，
   全站 ShowStand 里占 7.8%（5529+3067+1129…），HideStand 里占 5.4%。
   以前只按 ±70px 平移且方向是反的（Left 从右边进），还把时长写死 0.45s；
   这里按半身位滑入 + 用剧本给的 Time。 */
const SLIDE = { Right: [230, 0], Left: [-230, 0], Up: [0, -170], Down: [0, 170] };

/* ---- 官方画布落点（与游戏一致） ----------------------------------------
 * 剧本的 ShowStand 只给 StandImage + Position，没有坐标也没有缩放；
 * 游戏里的尺寸/位置来自资源包 base_info 的 AlphaCutRect（该立绘在
 * 1280x720 画布上的落点与尺寸），本机用 server/cdn/scripts/gen_stand_box.py
 * 导成 data/stand_box.js：  { "角色id_服装hex": [L, T, W, H] }
 * 站位只是相对官方落点再平移一个锚点（1280/4 = 320，实测 Left -320 / Right +320）。
 * 没有这张表的立绘（极少数缺 base_info 的老组）回退「贴底居中 + 按人数缩小」。 */
const STANDBOX = window.__STANDBOX || {};
const POS_DX = { Left: -320, Center: 0, Right: 320, All: 0 };
const STAND_ID = /^stand_(\d+)_([0-9A-Fa-f]+)_[0-9A-Fa-f]+$/;
function standBox(id) {
  const m = STAND_ID.exec(id || '');
  return m ? STANDBOX[m[1] + '_' + m[2]] || null : null;
}
/** 按站位把立绘摆到画布上；返回是否用上了官方落点 */
function placeStand(el, pos) {
  const box = standBox(el.dataset.stId || '');
  const dx = POS_DX[pos] ?? 0;
  el.dataset.pos = pos;
  if (box) {
    el.classList.add('boxed');
    el.style.setProperty('--tx', '0px');
    el.style.left = `calc(${box[0] + dx}px + var(--standOX, 0px))`;
    el.style.top = `calc(${box[1]}px - var(--standY, 0px))`;
  } else {
    el.classList.remove('boxed');
    el.style.setProperty('--tx', '-50%');
    el.style.left = `calc(${POS_X[pos] || '50%'} + var(--standOX, 0px))`;
    el.style.top = '';
  }
  return !!box;
}
/** 图片本体宽度：官方落点模式下等于画布上的 AlphaCutRect 宽度（高按比例） */
function sizeStandImg(el) {
  const img = el.querySelector('img');
  if (!img) return;
  const box = standBox(el.dataset.stId || '');
  img.style.width = box ? box[2] + 'px' : '';
}
/** 立绘缩放：单人居中满高，同框越多缩得越小（按实际在场数量动态计算）
 *  有官方落点的立绘不参与——游戏里同一位置永远是这个尺寸，
 *  再按人数缩小就比原作小一圈（立绘缩水、贴底、伞的位置全乱）。 */
function updateStandScale() {
  const n = ST.stands.size;
  const sc = n <= 1 ? 1 : (n === 2 ? 0.86 : 0.76);
  /* 官方落点模式就是游戏里的尺寸（这条立绘在画布上占多少像素就是多少），
     不缩放也不做任何「按人数缩」的修正——多变量只会比原作更不像。
     设置页的「立绘尺寸」已删，这里固定 100%。 */
  ST.stands.forEach(el => {
    const im = el.querySelector('img');
    if (!im) return;
    im.style.setProperty('--sc', el.classList.contains('boxed') ? 1 : sc);
  });
}
const Z_VAL = { Back: 1, Middle: 3, Front: 5 };

/* 立绘按「站位」管理：每个 Position 只保留一个立绘，
 * 换形态（GroupId 变化）时直接替换图片，避免同位置叠加。
 */
function standKey(m) { return m.Position || 'Center'; }

/* 图片资源版本号。
   优先用服务端算的素材指纹（window.__MEDIA_VER，写在各页的 data/mediaindex.js 里）：
   素材增删改 → 指纹变 → URL 变，浏览器可以放心长期缓存而不会看到旧图。
   指纹拿不到时（纯静态托管 / 老包）退回下面这个常量。 */
const IMG_VER = '9';
function imgSrc(path) {
  if (!path) return path;
  const v = window.__MEDIA_VER || IMG_VER;
  return path + (path.includes('?') ? '&' : '?') + 'v=' + v;
}

/* 图片层到底有没有图可拿（侧栏横幅 / 头像 / 章节横幅都靠它决定要不要发请求）。
 *
 * 为什么必须问一句：media/ 下的东西**一个都不随程序分发**，全新环境里
 * 384 行列表 × 6 个候选 = 5000 多个 404，把启动窗口刷成一片红，用户以为坏了。
 *
 * 三态，顺序很重要：
 *   ① 还没问到服务端（首屏比 /api/state 早）→ 一律不发图，等 PACKSTATE.on 重画；
 *   ② 问到了且离线（纯静态托管、file://）→ 无从判断，照旧发（老行为）；
 *   ③ 在线 → 按"该层素材是否已下载"答。
 */
function imgLayer() {
  const PS = window.PACKSTATE;
  if (!PS || !PS.known || !PS.known()) return { banners: false, avatars: false };
  if (!PS.online) return { banners: true, avatars: true };
  return {
    banners: !!(PS.bannersReady && PS.bannersReady()),
    avatars: !!(PS.avatarsReady && PS.avatarsReady()),
  };
}

/* 图片候选链：本地超分覆盖层 → 本地转码覆盖层 → 出厂映射。
   三层都缺才是真缺图。任何一层缺失只是画质降级，不会黑图。
   （覆盖层由 server/media.py 生成：data/imgmap.x2.js / data/imgmap.base.js） */
const IMGX2 = window.__IMGX2 || {};
const IMGBASE = window.__IMGBASE || {};

function candsOf(kind, key) {
  const out = [];
  const push = p => { if (p && out.indexOf(p) < 0) out.push(p); };
  if (SET.useX2 !== false) push((IMGX2[kind] || {})[key]);
  push((IMGBASE[kind] || {})[key]);
  push((IMGMAP[kind] || {})[key]);
  return out.map(imgSrc);
}

/** 给 <img> 挂上候选链：加载失败自动换下一个，全失败就隐藏自身 */
function applyChain(img, list) {
  if (!img) return img;
  if (!list || !list.length) { img.style.visibility = 'hidden'; return img; }
  // 同一个 <img> 会被复用（如灯箱）。上一轮候选链全失败会留下 visibility:hidden，
  // 这里必须复位，否则第二轮即使图能加载也永远看不见。
  img.style.visibility = '';
  img.dataset.chain = list.slice(1).join('|');
  img.onerror = function () {
    const rest = (this.dataset.chain || '').split('|').filter(Boolean);
    if (!rest.length) { this.onerror = null; this.style.visibility = 'hidden'; return; }
    this.dataset.chain = rest.slice(1).join('|');
    this.src = rest[0];
  };
  img.src = list[0];
  return img;
}

function showStand(m, instant) {
  const id = m.StandImage || '';
  const srcs = candsOf('stand', id);
  const src = srcs[0] || '';
  const key = standKey(m);
  if (!src) return Promise.resolve();
  /* 只有「分层身体底图」(*_base.png) 才是残缺立绘（脸部是透明洞），默认隐藏。
     img/stand/*.webp 现在是 compose_stand_all.py 用「底图+表情差分」合成的
     完整立绘（落点由像素级匹配反推，与游戏一致），可以正常显示。 */
  const isPartial = /_base\.png$/i.test(src);
  if (isPartial && !SET.showPartial) return Promise.resolve();
  // 同位置已有立绘：若换了角色（GroupId 不同）先移除旧的
  let el = ST.stands.get(key);
  if (el && (el.dataset.gid || '') !== (m.GroupId || '')) {
    el.remove();
    ST.stands.delete(key);
    el = null;
  }
  /* 不跨位置清理同一 GroupId：游戏里三个站位是互相独立的对象，
     同一个 GroupId 可以同时出现在左右（例如「滅忍」「フーマン」「一般女性」这类
     龙套/分身，char_227 / 309 / 242 的第 1 句都是 Left+Right 同 GroupId 各一个，
     TalkCharacter 的 Stand1/2/3 就是分别控制它们明暗的）。
     之前按 GroupId 合并，会把先出场的那个直接删掉，画面只剩一个人。 */
  if (!el) {
    el = document.createElement('div');
    el.className = 'stand';
    el.innerHTML = '<img alt="">';
    $('#standLayer').appendChild(el);
    ST.stands.set(key, el);
  }
  el.dataset.gid = m.GroupId || '';
  el.dataset.stId = id;
  // 剧本里 TalkCharacter 常写在 ShowStand 之前（先点亮再出场），新立绘要继承当前状态
  applyTalk();
  const img = el.querySelector('img');
  if (img.getAttribute('src') !== src) applyChain(img, srcs);
  sizeStandImg(el);
  placeStand(el, key);
  updateStandScale();
  el.style.zIndex = Z_VAL[m.Z] || 3;
  el.style.opacity = 0;
  const sl = SLIDE[m.Motion] || [0, 0];
  const dx = sl[0], dy = sl[1];
  const t = Math.max(num(m.Time, 0.25), 0.05) * 1000;
  const ts = (t / 1000).toFixed(2);
  // MotionStand「移動」留下的位移（像素），入场/重建时要带上，否则角色会弹回原位
  const offx = num(el.dataset.offx, 0);
  const offy = num(el.dataset.offy, 0);
  /* 同步给 CSS 变量：动作动画（m-shake 等）的关键帧整体覆盖内联 transform，
     不带 --offx/--offy 就会在动画期间弹回原落点（见 player.css 立绘动作动画注释）。 */
  el.style.setProperty('--offx', `${offx}px`);
  el.style.setProperty('--offy', `${offy}px`);
  if (instant) {
    // 跳转重建状态：直接落到最终位置，不走动画
    el.style.transition = 'none';
    el.style.opacity = 1;
    el.style.transform = `translateX(var(--tx,-50%)) translate(${offx}px,${offy}px)`;
    return Promise.resolve();
  }
  el.style.transition = `left ${ts}s ease, top ${ts}s ease, opacity ${Math.min(t / 1000, 0.3).toFixed(2)}s ease, transform ${ts}s ease`;
  el.style.transform = `translateX(var(--tx,-50%)) translate(${dx + offx}px, ${offy + dy}px)`;
  /* 新建的 <div> 在同一次任务里设了起点又（下一帧）设终点，浏览器可能压根没算过
     起点样式 → 过渡被跳过，表现是"立绘突然出现、没有滑入"。强制一次布局定住起点。 */
  void el.offsetWidth;
  requestAnimationFrame(() => {
    el.style.opacity = 1;
    el.style.transform = `translateX(var(--tx,-50%)) translate(${offx}px,${offy}px)`;
  });
  return wait(t);
}

function hideStand(m) {
  // 数据里 92% 的 HideStand 写的是 Position:"All"（表示清空全场），
  // 不能当成站位名——否则 get('All') 恒空，一条都删不掉，立绘只增不减。
  const key = (m.Position && m.Position !== 'All') ? m.Position : null;
  const targets = key ? [key] : Array.from(ST.stands.keys());
  const t = Math.max(num(m.Time, 0.25), 0.05) * 1000;
  for (const k of targets) {
    const el = ST.stands.get(k);
    if (!el) continue;
    ST.stands.delete(k);          // 先出队，避免与随后的 ShowStand 抢同一站位
    el.style.opacity = 0;
    // 退场方向同入场：Left/Right/Up/Down 就往那个方向滑走（Down 是"沉下去"）
    // 别忘了带上 MotionStand「移動」的 offx/offy：漏掉的话退场瞬间会跳一下
    const sl = SLIDE[m.Motion] || [0, 0];
    const offx = num(el.dataset.offx, 0);
    const offy = num(el.dataset.offy, 0);
    el.style.transform = `translateX(var(--tx,-50%)) translate(${sl[0] + offx}px, ` +
      `${offy + (sl[1] || (m.Motion === 'Down' ? 60 : 0))}px)`;
    setTimeout(() => el.remove(), t + 40);
  }
  updateStandScale();
  return wait(t);
}

/** 按 Position 定位当前操作的立绘（找不到则退回最后一个） */
function currentStand(m) {
  return ST.stands.get(m.Position || 'Center') ||
    Array.from(ST.stands.values()).pop() || null;
}

/* MotionStand 的动作语义（按数据实测，24358 条）：
 *   ポップ 15943 / 移動 3193 / 横揺れ 1199 / おじぎ 1068 / 微動 986 / 左突き 254 / 右突き 215
 *   / 座る 122 / 立つ 78 / 振動 51
 * 「移動」根本不是抖动，而是**平移**：Option1 = 横向 px、Option2 = 纵向 px、
 * Option3 = 秒数（3191 条里 2998 条带 Option1、342 条带 Option2，还有只上下动的）。
 * 以前只吃 Option1，纵向位移整个丢掉；再早则一律按"上下浮动"的 m-move 播，
 * 等于把所有"走过去/后退一步"都演成了原地跳。 */
/** instant=true：切句重放用 —— 「移動 / 座る / 立つ」是**持续状态**，
 *  按原顺序静默落到最终位移，不演过渡、不等待（见 seekTo 的逐条重放）。 */
function motionStand(m, instant) {
  const el = currentStand(m);
  if (!el) return Promise.resolve();
  const name = m.Motion || '';
  if (name === '移動') {
    /* Option1 = 横向、**Option2 = 纵向**（px），Option3 = 秒。
       以前只吃了 Option1：3191 条「移動」里有 342 条带非 0 Option2
       （-50 / -100 / -150 / -200 / -500，还有 Option1=0 只上下移动的），
       漏掉后"后退半步 / 抬起来"这类位移只在横向上生效，立绘落点整体偏 ——
       头顶气泡的锚点也就跟着错（2026-11-10 用户问「气泡位置是不是漏了参数」）。

       ⚠ 纵轴方向必须取反（2026-11-24 修）：剧本 Option2 是**向上为正**
       （Unity localPosition 口径），而 CSS translate 是**向下为正**。
       以前直接把它当 CSS dy，全站 300 条纵向位移都演反了 ——
       char_416 第4段第145句「せつにゃは膝から崩れ落ちた」参数 -150，
       被演成向上飘 150px。同一批剧本可以双向对账：
         · 负值全是「倒下去」：char_106 -100 崩れ落ちる / char_211 -100 膝から崩れ落ちて
           / char_268 -100 深々と頭を下げた（-100 后紧跟 +100 抬头）；
         · 正值全是「起身」：char_249 +100 立ち上がる / char_268 +100 抬头。
       Option1 横向不取反（+ = 右，两边一致）。 */
    const dx = num(m.Option1, 0);
    const dy = -num(m.Option2, 0);
    const t = Math.max(num(m.Option3, 0.3) || 0.3, 0.1);
    const base = num(el.dataset.offx, 0) + dx;
    const baseY = num(el.dataset.offy, 0) + dy;
    el.dataset.offx = String(base);
    el.dataset.offy = String(baseY);
    el.style.setProperty('--offx', `${base}px`);   // 动画关键帧要用（见 player.css）
    el.style.setProperty('--offy', `${baseY}px`);
    el.style.transition = instant ? 'none' : `transform ${t}s ease`;
    el.style.transform = `translateX(var(--tx,-50%)) translate(${base}px, ${baseY}px)`;
    return instant ? Promise.resolve() : wait(t * 1000);
  }
  if (name === '座る' || name === '立つ') {
    /* 坐下/起身：整体下沉或抬回（不是抖动）；要叠在「移動」留下的位移上。
       **下沉量在 Option1**（全站 46 条带值，全部为负；且与立绘高度强相关：
       中位数 = 身高的 15%）。坐标系同「移動」的 Option2（Unity Y 向上为正），
       所以 -100 = 向下 100px。以前完全忽略 Option1、一律硬编码 26px，
       坐下的落差只有剧本给的一小部分（char_119 第5段「床にぺたりと
       座り込む」、adv_event_39「ついに膝を付いた」都吃这个）。
       立绘没有坐姿贴图，只能用整体下沉近似，量按剧本给；
       累计进 offy（CSS 向下为正），这样「移動」的位移不会被覆盖，
       气泡锚点（跟 head + offy 走）也不会脱节。 */
    const sitNow = num(el.dataset.sitY, 0);
    let sink = 0;
    /* ShowStandAndSit 留下的 .sit 是 26px 的近似下沉；这里有剧本给的真实量，
       撤掉 .sit 避免两份叠加（它的 !important 也会盖掉内联 transform）。 */
    el.classList.remove('sit');
    if (name === '座る') {
      const opt = num(m.Option1, NaN);
      sink = isFinite(opt) ? Math.abs(opt) : 26;   // 无参数的 76 条沿用旧观感
    }
    const delta = (name === '座る' ? sink : 0) - sitNow;
    el.dataset.sitY = String(name === '座る' ? sink : 0);
    const baseY = num(el.dataset.offy, 0) + delta;
    el.dataset.offy = String(baseY);
    el.style.setProperty('--offy', `${baseY}px`);
    el.style.transition = instant ? 'none' : 'transform .3s ease';
    el.style.transform = `translateX(var(--tx,-50%)) ` +
      `translate(${num(el.dataset.offx, 0)}px, ${baseY}px)`;
    return instant ? Promise.resolve() : wait(300);
  }
  /* 一次性动作（弹出 / 点头 / 抖动…）：切句重放时不重演 */
  if (instant) return Promise.resolve();
  const map = {
    'ポップ': 'm-pop', '横揺れ': 'm-sway',
    'おじぎ': 'm-bow', '微動': 'm-tremble', '振動': 'm-tremble',
    '右突き': 'm-thrust', '左突き': 'm-thrust-l', '左ポップ': 'm-pop',
  };
  const cls = map[name] || 'm-tremble';
  el.classList.remove(cls);
  void el.offsetWidth;
  el.classList.add(cls);
  return wait(520).then(() => el.classList.remove(cls));
}

function moveStand(m) {
  const from = m.PositionFrom || 'Center';
  const to = m.PositionTo || 'Center';
  const el = ST.stands.get(from) || currentStand(m);
  if (!el) return Promise.resolve();
  const t = Math.max(num(m.Time, 0.5), 0.1);
  el.style.transition = `left ${t}s ease, top ${t}s ease`;
  placeStand(el, to);
  updateStandScale();
  ST.stands.delete(from);
  ST.stands.set(to, el);
  return wait(t * 1000);
}

/* ShowStandAndSit（498 条）：出场的**同时坐下**，和普通 ShowStand 的区别就在这个姿态。
   数据里 Motion 是 Down/None 两种，都表示"坐下"，所以统一下沉一截（26px，
   约为立绘高度的 4%，和游戏里坐姿相对站姿的落差相当）。 */
function showStandAndSit(m) {
  const p = showStand(m);
  const el = ST.stands.get(m.Position || 'Center');
  if (el) el.classList.add('sit');
  return p;
}

function shakeStand(m) {
  const el = currentStand(m);
  if (!el) return;
  /* 参数要吃干净：9148 条 ShakeStand 几乎都带 ShakePixel（多为 20）和 Time（多为 1s），
     以前写死 7px / 0.4s，等于每次抖动都演成同一个弱动作。 */
  const px = Math.min(30, Math.max(2, num(m.ShakePixel, 7)));
  const dur = Math.max(num(m.Time, 0.4), 0.12);
  el.style.setProperty('--sk', `${px}px`);
  el.style.animationDuration = `${dur}s`;
  el.classList.remove('m-shake'); void el.offsetWidth;
  el.classList.add('m-shake');
  setTimeout(() => {
    el.classList.remove('m-shake');
    el.style.animationDuration = '';
  }, dur * 1000 + 40);
}

/* ===== R/G/B 精确乘算（MulColorBackground / MulStand）=====
 * 这两条指令的参数是 0~255 的**逐通道乘法系数**（255 = 原色，0 = 全黑），
 * 例如 {r:150,g:120,b:90} 表示把画面染成暖色暗调。
 * 以前用 brightness + hue-rotate + saturate 近似 —— 那是三个全局量，
 * 表达不了"三个通道各自乘不同系数"（CSS filter 本身没有这个能力），
 * 带色偏的场景会明显偏色。这里改用 SVG feColorMatrix：
 * 对角矩阵 r/255, g/255, b/255，就是精确的逐通道乘法。
 */
let mulSeq = 0;
function rgbMulFilter(r, g, b) {
  const host = document.getElementById('mulFilters');
  if (!host) return '';
  const id = 'fmul' + (++mulSeq);
  const NS = 'http://www.w3.org/2000/svg';
  const f = document.createElementNS(NS, 'filter');
  f.setAttribute('id', id);
  // sRGB：不加这句浏览器按 linearRGB 算，观感比原图明显偏亮
  f.setAttribute('color-interpolation-filters', 'sRGB');
  const mtx = document.createElementNS(NS, 'feColorMatrix');
  mtx.setAttribute('type', 'matrix');
  mtx.setAttribute('values',
    `${r / 255} 0 0 0 0  0 ${g / 255} 0 0 0  0 0 ${b / 255} 0 0  0 0 0 1 0`);
  f.appendChild(mtx);
  host.appendChild(f);
  return id;
}
/** 把元素上一次挂的滤镜节点回收掉（同一元素反复调色时不至于越积越多） */
function dropMulFilter(el) {
  const old = el.dataset.mulId;
  if (!old) return;
  const host = document.getElementById('mulFilters');
  const node = host && host.querySelector('#' + old);
  if (node) node.remove();
  el.dataset.mulId = '';
}
/** 按颜色缓存 feColorMatrix 节点：表情符号一共就十几种 LabelColor，
 *  每次播放都新建会白白堆积，这里复用（这些节点不回收）。 */
const MUL_CACHE = {};
function mulFilterCached(r, g, b) {
  const key = `${r},${g},${b}`;
  if (MUL_CACHE[key]) return MUL_CACHE[key];
  const id = rgbMulFilter(r, g, b);
  if (id) MUL_CACHE[key] = id;
  return id;
}
/** "#rrggbb" → 套上乘算滤镜（CPE 的 LabelColor 就是顶点色乘法） */
function tintByHex(el, hex) {
  if (!hex || hex[0] !== '#' || hex.length < 7) return;
  const r = parseInt(hex.slice(1, 3), 16);
  const g = parseInt(hex.slice(3, 5), 16);
  const b = parseInt(hex.slice(5, 7), 16);
  if (!isFinite(r) || !isFinite(g) || !isFinite(b)) return;
  const id = mulFilterCached(r, g, b);
  if (id) el.style.filter = `url(#${id})`;
}

/** 给元素套上 RGB 乘算；extra 是额外要串联的 filter（比如立绘的投影）
 *
 *  ⚠ `Time` 必须真的淡过去（2026-11-11 修）：CSS **不会**在两个 `filter:url(#f)`
 *  之间插值（url() 滤镜不可插值），所以以前 `el.style.transition='filter 1s'` 是
 *  无效代码 —— 剧本里 `MulColorBackground Time=1` 实际是**一帧跳到目标色**。
 *  录屏实测（ハロウィンミヤビ 第3段第36句 附近）：某帧 G −18.5 / B +7.2 一步到位，
 *  就是这条色彩乘算"啪"地压上来，用户看到的就是「一帧之内画面变了」的闪。
 *  现在自己按帧插值 feColorMatrix 的 values：从上一个状态线性过渡到目标值。 */
const MUL_ANIM = new WeakMap();
function applyMulColor(el, r, g, b, ms, extra) {
  const clamp = v => Math.min(255, Math.max(0, v));
  const rr = clamp(r), gg = clamp(g), bb = clamp(b);
  const tail = extra ? ' ' + extra : '';
  const prev = MUL_ANIM.get(el) || { r: 255, g: 255, b: 255, raf: 0 };
  if (prev.raf) cancelAnimationFrame(prev.raf);
  dropMulFilter(el);

  const setMtx = (id, cr, cg, cb) => {
    const node = document.getElementById(id);
    const mtx = node && node.firstChild;
    if (mtx) {
      mtx.setAttribute('values',
        `${cr / 255} 0 0 0 0  0 ${cg / 255} 0 0 0  0 0 ${cb / 255} 0 0  0 0 0 1 0`);
    }
  };
  // 全白 = 不调色（数据里 255,255,255 是"恢复"）
  const toWhite = rr > 250 && gg > 250 && bb > 250;
  /* 注意单位：剧本 Time 是**秒**（旧代码写的是 `transition: filter ${ms}s`），
     下面按帧插值要毫秒，别直接拿秒当毫秒用（那样第一帧就到终点，等于没过渡）。 */
  const dur = Math.max(0, ms) * 1000;

  if (!(dur > 0)) {
    MUL_ANIM.set(el, { r: rr, g: gg, b: bb, raf: 0 });
    el.style.transition = 'none';
    if (toWhite) { el.style.filter = extra || ''; return; }
    if (rr === 0 && gg === 0 && bb === 0) {
      el.style.filter = 'brightness(0)' + tail;
      return;
    }
    const id = rgbMulFilter(rr, gg, bb);
    if (!id) return;
    el.dataset.mulId = id;
    el.style.filter = `url(#${id})` + tail;
    return;
  }

  // 需要过渡：始终走矩阵（这样起止两端都是同一个滤镜，能逐帧改 values）
  const id = rgbMulFilter(rr, gg, bb);
  if (!id) return;
  el.dataset.mulId = id;
  el.style.transition = 'none';
  el.style.filter = `url(#${id})` + tail;
  const from = { r: prev.r, g: prev.g, b: prev.b };
  const t0 = performance.now();
  const step = () => {
    const k = Math.min(1, (performance.now() - t0) / dur);
    const cr = from.r + (rr - from.r) * k;
    const cg = from.g + (gg - from.g) * k;
    const cb = from.b + (bb - from.b) * k;
    setMtx(id, cr, cg, cb);
    MUL_ANIM.set(el, { r: cr, g: cg, b: cb, raf: k < 1 ? requestAnimationFrame(step) : 0 });
    if (k >= 1 && toWhite) {
      // 收到全白：过渡结束后彻底摘掉滤镜，避免留一层 1:1 的矩阵
      el.style.filter = extra || '';
    }
  };
  step();
}

function mulStand(m) {
  const el = currentStand(m);
  if (!el) return;
  const img = el.querySelector('img');
  if (!img) return;
  const shadow = 'drop-shadow(0 6px 26px rgba(0,0,0,.75))';
  applyMulColor(img, num(m.r, 255), num(m.g, 255), num(m.b, 255),
    num(m.Time, 0), shadow);
}

/* ================= 说话人高亮（TalkCharacter） =================
 * 剧本指令 {"Stand1":"1","Stand2":"0","Stand3":"1","Method":"TalkCharacter"}
 * 三个 0/1 依次对应 Left / Center / Right：1 = 正在说话（原色），0 = 听众（压暗）。
 * 压暗系数 0.5 是从游戏截图实测的：同一角色、同一背景位置在「说话 / 不说话」
 * 两帧里的像素 RGB 等比缩到 0.52，色相饱和度不变（不是灰度、也不是降透明度），
 * 所以用 brightness 乘法，落在容器上以避开 MulStand 写在 img 上的 filter。
 * ClearTalkCharacter = 三个位置全部恢复原色。 */
const TALK_POS = ['Left', 'Center', 'Right'];
function applyTalk() {
  const f = ST.talk || ['1', '1', '1'];
  ST.stands.forEach((el, pos) => {
    const i = TALK_POS.indexOf(pos);
    const lit = i < 0 ? true : String(f[i]) !== '0';
    el.classList.toggle('dim', !lit);
  });
}
function talkCharacter(m) {
  // 剧本显式指定了谁在说话：一直到 ClearTalkCharacter 为止都按它来，别再 autoTalk
  ST.talkExplicit = true;
  ST.talk = [m.Stand1, m.Stand2, m.Stand3].map(v => String(v ?? '1'));
  applyTalk();
}

/* 自动高亮：**大多数剧本根本不写 TalkCharacter**（全站只有 4518 条，而台词有 56 万条），
 * 客户端是靠「说话人名字 ↔ 立绘 GroupId」自己配的。比如 char_204 第 1 段第 47 句：
 *   360 {"Name":"マドカ","Method":"ShowMessageWindow"}   ← 没有任何 TalkCharacter
 * 以前只认 TalkCharacter，所以这种情况一个立绘都不暗（用户 2026-11-09 反馈）。
 * 匹配不上时（"一同"、"？？？"、旁白）**保持原样**，不要把人全暗掉。 */
let NAME_SET = null;
/** 这个名字是不是"角色名"（用于区分「マドカ在画外说话」和「一同说话」）。
 *  names.js 是 384 个角色 id → 名，一次建表后查表。 */
function isCharName(nm) {
  if (!NAME_SET) {
    NAME_SET = [];
    const N = window.__NAMES || {};
    for (const k in N) {
      const v = String(N[k] || '');
      if (v) NAME_SET.push(v);
    }
  }
  return NAME_SET.some(v => v.includes(nm) || nm.includes(v));
}

/* 最长公共子串长度：台词里的名字经常是**简称**，而立绘 GroupId 是全名 ——
 *   台词「エスカリバース」 vs GroupId「ブライドエスカレイヤー・リバース非武装」
 *   两边互相 includes 都不成立，结果被当成"说话人不在场"整片压暗
 *   （char_387 第 1 段第 6 句就是这样，2026-11-09 用户反馈）。
 * 公共子串 ≥3 就当同一角色：这里命中「リバース」。
 * 不相关名字（トキサダ vs コマンダー）公共子串为 0，不会误判。 */
function commonSub(a, b) {
  if (!a || !b) return 0;
  let best = 0;
  let prev = new Array(b.length + 1).fill(0);
  for (let i = 1; i <= a.length; i++) {
    const cur = new Array(b.length + 1).fill(0);
    for (let j = 1; j <= b.length; j++) {
      if (a[i - 1] === b[j - 1]) {
        cur[j] = prev[j - 1] + 1;
        if (cur[j] > best) best = cur[j];
      }
    }
    prev = cur;
  }
  return best;
}

function autoTalk(name) {
  const nm = String(name || '').trim();
  if (!nm || !ST.stands.size) return;
  /* 剧本显式写了 TalkCharacter（Stand1/2/3）就照它来 —— 猜得再宽也不如
     原作自己指定得准。ClearTalkCharacter 是这段显式区间的结束标记。 */
  if (ST.talkExplicit) return;
  /* 多个候选时**只让最像的那一个亮**。以前是"公共子串 ≥3 就算命中"的并集，
     一个名字很容易跟两个 GroupId 各凑出 3 个字，于是两个立绘一起亮：
     char_387 第2段「エスカリバース」同时命中
       「ブライド・エスカレイヤー」        → 公共子串「エスカ」(3)
       「ブライドエスカレイヤー・リバース」 → 公共子串「リバース」(4)
     取最高分后只剩后者，和游戏一致（用户 2026-11-09 反馈两个都亮）。 */
  let best = null, bestScore = 0;
  /* 字面对不上但编号能确认是同一人的（组名「王衣衣」/话者「イーイー」）：
     收集起来，只有唯一一张时才点亮，多张都像就维持原状。 */
  const idHits = [];
  ST.stands.forEach(el => {
    const gid = el.dataset.gid || '';
    if (!gid) return;
    let score = 0;
    if (gid === nm) score = 1000;
    else if (gid.includes(nm) || nm.includes(gid)) score = 200 + Math.min(gid.length, nm.length);
    else {
      const c = commonSub(gid, nm);
      if (c >= 3) score = c;
    }
    if (!score && avIdIsName(avStandNum(el), nm)) idHits.push(el);
    if (score > bestScore) { bestScore = score; best = el; }
  });
  if (best) {
    ST.stands.forEach(el => el.classList.toggle('dim', el !== best));
    return;
  }
  if (idHits.length === 1) {
    ST.stands.forEach(el => el.classList.toggle('dim', el !== idHits[0]));
    return;
  }
  /* 说话人**不在场**（画外音，或者台词名是别的角色）：在场的一个都不是说话者，
     应当全部压暗 —— char_204 第 1 段第 47 句就是这个情况（マドカ 说话、
     场上只有沙由香），游戏里沙由香是暗的，我们以前完全没处理。
     但如果名字不是角色名（"一同"、"？？？"、"隊員Ａ"），就保持原样，
     否则"全员一起喊"的场面会被整片压暗。 */
  if (isCharName(nm)) {
    ST.stands.forEach(el => el.classList.add('dim'));
  }
}

/* ================= 特效 ================= */
function screenFlash(m) {
  const L = $('#flashLayer');
  const col = `rgb(${num(m.ColorR, 255)},${num(m.ColorG, 255)},${num(m.ColorB, 255)})`;
  const it = num(m.InTime, 0.15), ot = num(m.OutTime, 0.25);
  L.style.background = col;
  L.style.transition = `opacity ${it}s`;
  L.style.opacity = 1;
  return wait(it * 1000).then(() => {
    L.style.transition = `opacity ${ot}s`;
    L.style.opacity = 0;
    return wait(ot * 1000);
  });
}
function flashIn(m) {
  const L = $('#flashLayer');
  L.style.background = `rgb(${num(m.ColorR, 255)},${num(m.ColorG, 255)},${num(m.ColorB, 255)})`;
  L.style.transition = `opacity ${num(m.Time, .2)}s`;
  L.style.opacity = 1;
}
function flashOut(m) {
  const L = $('#flashLayer');
  L.style.transition = `opacity ${num(m.Time, .3)}s`;
  L.style.opacity = 0;
}
function shakeScreen(m) {
  const st = $('#stage');
  const px = num(m.ShakePixel, 8);
  const dur = Math.max(num(m.Time, 0.3), 0.1) * 1000;
  const t0 = performance.now();
  function frame(t) {
    const p = (t - t0) / dur;
    if (p >= 1) { st.style.marginLeft = 0; st.style.marginTop = 0; return; }
    const d = px * (1 - p);
    st.style.marginLeft = `${(Math.random() - .5) * d * 2}px`;
    st.style.marginTop = `${(Math.random() - .5) * d * 2}px`;
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
  return wait(dur);
}
function mulColorBg(m) {
  /* r/g/b 是 0~255 的**逐通道乘法系数**（255 = 原色，0 = 全黑；数据里还有
     280/300/500 这类超范围值，按 255 截断）。用 feColorMatrix 精确乘算，
     不再用 brightness/hue-rotate 近似 —— 后者是三个全局量，做不出"R 乘 0.6、
     G 乘 0.47、B 乘 0.35"这种偏色（回忆/夕阳/室内暖光全靠它）。 */
  const ms = num(m.Time, 0.3);
  const r = num(m.r, 255), g = num(m.g, 255), b = num(m.b, 255);
  $('#bgLayer').querySelectorAll('img').forEach(i => {
    applyMulColor(i, r, g, b, ms);
  });
}
/* Sepia 的实现用 feColorMatrix，不用 CSS 的 sepia()：
   游戏里回忆/过去的色调是「去饱和后乘一层琥珀色」，实测目标 ≈
   灰度 × (1.02, 0.72, 0.43)（从游戏截图逐区域取色拟合）。
   CSS sepia()+saturate() 的固有色偏是 1 : 0.89 : 0.69，饱和度调高时
   绿通道几乎不动（实测 saturate(2) 仍是 0.81 : 0.44），怎么调都不是
   那种偏橙的琥珀色 —— 直接写成矩阵才和游戏对得上。 */
let _drawFiltersReady = false;
function ensureDrawFilters() {
  if (_drawFiltersReady) return;
  const host = document.getElementById('mulFilters');
  if (!host) return;
  _drawFiltersReady = true;
  const NS = 'http://www.w3.org/2000/svg';
  const f = document.createElementNS(NS, 'filter');
  f.setAttribute('id', 'fSepiaMode');
  f.setAttribute('color-interpolation-filters', 'sRGB');
  const cm = document.createElementNS(NS, 'feColorMatrix');
  cm.setAttribute('type', 'matrix');
  const k = [1.02, 0.72, 0.43];              // 目标色（乘在灰度上）
  const lum = [0.299, 0.587, 0.114];         // 灰度权重
  const vals = [];
  for (let i = 0; i < 3; i++) {
    vals.push(k[i] * lum[0], k[i] * lum[1], k[i] * lum[2], 0, 0);
  }
  vals.push(0, 0, 0, 1, 0);
  cm.setAttribute('values', vals.join(' '));
  f.appendChild(cm);
  host.appendChild(f);
}
function setDrawMode(mode) {
  ensureDrawFilters();
  const st = $('#stage');
  st.classList.remove('f-sepia', 'f-gray');
  if (mode === 'sepia') st.classList.add('f-sepia');
  if (mode === 'gray') st.classList.add('f-gray');
}

const SEFFECT_ICON = {
  '汗': '💧', '焦り': '💦', '怒り': '💢', '恥': '💗', '音符': '♪',
  'ビックリ': '！', 'ビックリはてな': '！？', 'はてな': '？',
  '点々': '…', '困り': '💧', '落ち込み': '⤵',
};
/* 剧本的 ShowStandEffect.Name → bundle_image_adv 里的 da_mark_* 结构名。
   剧本 12 种 Name 与包里 12 个 da_mark_* **一一对应**，一个都不能合并：
     leader      27×27 圆点、41 帧三个点依次出现 → 点々（省略号）
     troubled    90×101 乱线团                   → 困り
     exclamation 76×113 感叹号                  → ビックリ（！）
     surprise    123×117「！？」组合             → ビックリはてな
   以前把 点々→troubled、ビックリ→surprise，于是省略号显示成乱线团，
   而 leader / exclamation 两个结构完全没被使用（2026-11-10 用户反馈）。 */
const MARK_ALIAS = {
  '汗': 'sweat', '焦り': 'impatience', '怒り': 'anger',
  'ビックリ': 'exclamation', 'ビックリはてな': 'surprise', 'はてな': 'question',
  '点々': 'leader', '音符': 'notes', 'ハート': 'heart',
  '恥': 'blush', '落ち込み': 'decline',
  '困り': 'troubled',
};
/* 表情符号的美术尺度：da_mark_* 的 SizeCanvasX=320 是「这个符号自己的画布」，
   不是舞台宽度——实测游戏里符号直接按 1:1 像素贴在 1280×720 舞台上
   （气泡框 138px，占舞台 10.8%，与游戏截图一致）。舞台本身就是 1280 定宽，
   所以这里不需要再乘任何缩放。 */
const MARK_K = 1;
/* 当前正在播的表情符号：收到 ShowStandEffect{Name:""}（清除指令，全站 18817 条）
   要立刻收掉，不能再像以前那样等定时器自然消失。 */
let markFx = null;

function stopStandEffect(fade = 0) {
  if (!markFx) return;
  const h = markFx;
  markFx = null;
  if (h.raf) cancelAnimationFrame(h.raf);
  if (fade > 0) {
    h.host.style.transition = `opacity ${fade}ms`;
    h.host.style.opacity = 0;
    setTimeout(() => h.host.remove(), fade + 40);
  } else {
    h.host.remove();
  }
}

/* 用导出的逐帧数据播表情符号（server/cdn/scripts/export_adv_effects.py 生成）。
   数据形态见 web/data/advfx.js：每段动画 30fps、每帧每个部件的 [x,y,scale,opacity]
   已经在导出时算好世界坐标（父级缩放乘进去了），这里只负责"按帧摆 DOM"。
   汗滴「动四次」不是循环出来的，而是 first 那段 87 帧里本身就有 4 个折返。 */
function playStandEffect(m, def, A) {
  stopStandEffect();
  const atlas = A.atlas.mark;
  const host = document.createElement('div');
  host.className = 'mfx';
  const stage = $('#stage');
  const sr = stage.getBoundingClientRect();
  const iw = 1280;
  const ih = sr.width ? iw * (sr.height / sr.width) : 720;
  const sx = sr.width ? iw / sr.width : 1;
  const el = currentStand(m);
  let left, top;
  /* 用**官方落点表**（stand_box.js 的 AlphaCutRect）算头部位置，不要用
     getBoundingClientRect：那张 png 带透明边，rect 比人物宽一圈，
     取"66% 宽"经常落到角色外面去 —— 这是气泡位置一直对不上的原因。
     box 是立绘在 1280×720 画布上的真实矩形，头部大约在宽 60%、高 5% 处。 */
  const box = el ? standBox(el.dataset.stId || '') : null;
  /* 气泡相对锚点的包围盒，全部由 da_mark_* 的 cell + 逐帧 k 算出来：
     元素 left/top = (-pivotX,-pivotY)，transform 以 pivot 为原点缩放后
     平移 (k0,-k1)，所以左上 = (k0-px*s, -k1-py*s)、右下再加 (cw*s,ch*s)。
     以前写死的 -70/+68/-58/+80 就是这么来的，现在不再自己编。 */
  let bb = { L: -70, T: -58, R: 68, B: 80 };
  if (def && def.anims && def.anims[0]) {
    let L = Infinity, T = Infinity, R = -Infinity, B = -Infinity;
    for (const p of def.anims[0].parts) {
      if (!p.cell) continue;
      const c = p.cell, cw = c[2], ch = c[3], px = c[4], py = c[5];
      for (const k of p.k) {
        if (k[3] <= 0) continue;
        const s = Math.abs(k[2]) || 1;
        const l = k[0] - px * s, t = -k[1] - py * s;
        if (l < L) L = l;
        if (t < T) T = t;
        if (l + cw * s > R) R = l + cw * s;
        if (t + ch * s > B) B = t + ch * s;
      }
    }
    if (isFinite(L)) bb = { L, T, R, B };
  }
  let faceRight = null;                 // 有官方脸部矩形时记下来，后面用来"不许盖脸"
  if (box && box.length >= 8) {
    /* 官方脸部矩形：stand_box.js 的 ExpressionCutRect（相对 AlphaCutRect
       的局部坐标）。实测同角色不同服装相加后恒为定值，这就是客户端
       RedoAnchoPos 用的锚点。气泡左沿贴脸右缘、下沿贴脸顶 → 不遮脸也不远离。 */
    const dx = POS_DX[el.dataset.pos] ?? 0;
    faceRight = box[0] + dx + box[4] + box[6];
    const faceTop = box[1] + box[5];
    left = faceRight - bb.L;
    top = faceTop - bb.B;
  } else if (box) {
    // 旧版 stand_box.js（只有 4 项）没有脸部矩形，退回保守位置
    left = box[0] + (POS_DX[el.dataset.pos] ?? 0) + box[2] * 0.60;
    top = Math.max(box[1] + box[3] * 0.05 - bb.B, -bb.T);
  } else {
    const r = el ? el.getBoundingClientRect() : null;
    if (r && r.width > 0 && r.height > 0) {
      left = (r.left - sr.left + r.width * 0.62) * sx;
      top = (r.top - sr.top + r.height * 0.10) * sx + 40;
    } else {
      left = iw * 0.62;
      top = ih * 0.18;
    }
  }
  // OffsetX/OffsetY 是设计画布单位（剧本里的微调）
  left += num(m.OffsetX, 0) * MARK_K;
  top += num(m.OffsetY, 0) * MARK_K;
  /* MotionStand「移動」把立绘整体平移了 offx/offy 像素（剧本 Option1=横 / Option2=纵，
     常见 ±100/±200），standBox 是**原始落点表**，不含这个位移 —— 漏掉气泡就比头
     偏出整整一个身位（char_416 第1段第25句：左立绘 offx=100，气泡偏左 100 画布像素）。 */
  if (el) {
    left += num(el.dataset.offx, 0);
    top += num(el.dataset.offy, 0);
  }
  /* 剧本的 OffsetX 会很大（正月エスカレイヤー 第1段第13句 是 -130），按字面减下去
     整颗气泡就压到脸上了 —— 游戏里气泡**始终在头部右侧**、从不遮脸。
     所以把左沿钳在脸右缘：负值最多把气泡拉到"贴着右脸颊"，只有正值才能推远。
     （钳的是"气泡左沿相对脸的右缘"，所以用 faceRight - bb.L 换算回 host.left。） */
  if (faceRight != null) {
    const minLeft = faceRight - bb.L;
    if (left < minLeft) left = minLeft;
  }
  /* 钳制时用**刚算出的气泡包围盒**，保证整块都在舞台内：
     立绘顶到画面上沿时不会被 overflow:hidden 裁掉。 */
  host.style.left = `${Math.min(Math.max(left, -bb.L), iw - bb.R)}px`;
  host.style.top = `${Math.min(Math.max(top, -bb.T), ih - bb.B)}px`;
  $('#fxLayer').appendChild(host);
  /* 立绘还会动：ShakeStand（CSS 抖动）、MotionStand 的ポップ/おじぎ/突き/座る、
     MoveStand 换站位、ShowStand 滑入 —— 气泡是 #fxLayer 里的**独立元素**，
     不跟就会「人动了、脑袋上的气泡留在原地」（2026-11-10 用户实测：
     char_416 第1段 24–26 句，ShakePixel=10 的抖动）。
     游戏里角色一动就会重算头部锚点（RedoAnchoPos），这里同一个意思：
     逐帧读立绘矩形做增量，按舞台缩放折算回 1280 画布像素，累加到 host 的
     transform 上（left/top 只在创建时算一次，之后不动）。 */
  let prevL = null, prevT = null, accX = 0, accY = 0;
  const followStand = () => {
    if (!el || !el.isConnected) return;
    const r = el.getBoundingClientRect();
    const dl = prevL === null ? 0 : r.left - prevL;
    const dt = prevT === null ? 0 : r.top - prevT;
    prevL = r.left; prevT = r.top;
    if (!dl && !dt) return;                 // 静止时零写入，不留残余 transform
    const w = $('#stage').getBoundingClientRect().width;
    const k = w ? 1280 / w : sx;
    accX += dl * k;
    accY += dt * k;
    host.style.transform = `translate(${accX.toFixed(2)}px, ${accY.toFixed(2)}px)`;
  };
  followStand();

  const parts = [];
  const anims = def.anims;
  const maxParts = Math.max(...anims.map(a => a.parts.length));
  for (let i = 0; i < maxParts; i++) {
    const d = document.createElement('div');
    d.className = 'mfx-p';
    host.appendChild(d);
    parts.push(d);
  }
  const handle = { host, raf: 0 };
  markFx = handle;

  let si = 0, f = 0, acc = 0, last = 0;
  const draw = () => {
    if (markFx !== handle) return;
    const a = anims[si];
    const fa = a.parts;
    for (let i = 0; i < parts.length; i++) {
      const d = parts[i];
      const p = fa[i];
      if (!p || !p.cell) { d.style.display = 'none'; continue; }
      const [cx, cy, cw, ch, px, py] = p.cell;
      const k = p.k[f] || p.k[p.k.length - 1];
      if (d.dataset.cell !== `${cx},${cy}`) {
        d.dataset.cell = `${cx},${cy}`;
        d.style.width = `${cw * MARK_K}px`;
        d.style.height = `${ch * MARK_K}px`;
        d.style.left = `${-px * MARK_K}px`;
        /* cell 的 Pivot 是**距图左上角**的像素（不是距底部）。
           按"距底"算会让气泡框和白色底片错开整整 65px（表现是气泡下面浮着
           一个空的六边形轮廓），水滴也会被推到底部。 */
        d.style.top = `${-py * MARK_K}px`;
        d.style.transformOrigin = `${px * MARK_K}px ${py * MARK_K}px`;
        d.style.backgroundImage = `url(${atlas.src})`;
        d.style.backgroundSize = `${atlas.w * MARK_K}px ${atlas.h * MARK_K}px`;
        d.style.backgroundPosition = `${-cx * MARK_K}px ${-cy * MARK_K}px`;
        /* LabelColor 是**顶点色乘法**（CPE 的着色方式：像素色 × 顶点色），
           之前误用 background-color 铺底，矩形透明区也被染色 → 气泡变橙色方块，
           于是干脆把染色删了 —— 结果气泡丢了底色（游戏里是米色 #f7bc89，
           用户 2026-11-09 用对比图指出）。正确做法就是 feColorMatrix 乘算：
           白色底片 × #f7bc89 = 米色底，而 alpha 不变，不会出现方块。 */
        d.style.filter = '';
        /* 只有 base_*（白底 / 网格描边）按 LabelColor 染色 —— 它们的图是纯白的。
           内容部件（heart / impatience01 / blush）在 atlas 里**已经是成品颜色**
           （实测红心像素 (255,50,47)、水滴 (50,61,164) 蓝），
           再乘一次顶点色会把红心染成紫心（2026-11-09 用户反馈）。 */
        if (p.col && /^base_/.test(p.name || '')) tintByHex(d, p.col);
      }
      d.style.display = '';
      d.style.opacity = String(Math.max(0, Math.min(1, k[3])));
      /* 数据里的 y 是 Unity 坐标（**向上为正**）：气泡框在 -70、水滴在 -13 起落，
         换成屏幕坐标要取负。不取负的话水滴会跑到气泡右下方（游戏里是左上方），
         这正是 2026-11-09 用户报的"水滴位置不对"。 */
      d.style.transform = `translate(${k[0] * MARK_K}px, ${-k[1] * MARK_K}px) scale(${k[2]})`;
    }
  };
  const step = ts => {
    if (markFx !== handle) return;
    followStand();          // 每帧跟一次（抖动是 60fps 的 CSS 动画，30fps 的 draw 跟不上）
    if (!last) last = ts;
    const a = anims[si];
    acc += ts - last;
    last = ts;
    const ms = 1000 / (a.fps || 30);
    while (acc >= ms) {
      acc -= ms;
      f++;
      if (f >= a.n) {
        si++;
        f = 0;
        if (si >= anims.length) {            // 全部播完（含收尾段）自动收掉
          stopStandEffect(120);
          return;
        }
      }
    }
    draw();
    handle.raf = requestAnimationFrame(step);
  };
  draw();
  handle.raf = requestAnimationFrame(step);
}

function showStandEffect(m) {
  // Name 为空 = 清除指令（全站 18817 条），以前当没看见，符号只能等定时器自己消失
  if (!m.Name) { stopStandEffect(120); return; }
  const A = window.__ADVFX;
  const key = MARK_ALIAS[m.Name];
  const def = A && A.atlas && A.atlas.mark && key ? (A.marks || {})[key] : null;
  if (def && def.anims && def.anims.length) {
    playStandEffect(m, def, A);
    return;
  }
  // 素材没下载（旧版本用户还没装「剧情演出特效」）→ 退回 emoji，功能不中断
  showStandEffectEmoji(m);
}

function showStandEffectEmoji(m) {
  const h = markFx;
  if (h) stopStandEffect();
  const d = document.createElement('div');
  d.className = 'seffect';
  d.textContent = SEFFECT_ICON[m.Name] || m.Name;
  const stage = $('#stage');
  const sr = stage.getBoundingClientRect();
  // 舞台内部坐标系固定 1280 宽（CSS 用 transform 缩放），高度按比例推
  const iw = 1280;
  const ih = sr.width ? iw * (sr.height / sr.width) : 720;
  const sx = sr.width ? iw / sr.width : 1;
  const el = currentStand(m);
  const r = el ? el.getBoundingClientRect() : null;
  let left, top;
  if (r && r.width > 0 && r.height > 0) {
    left = (r.left - sr.left + r.width * 0.66) * sx;
    top = (r.top - sr.top + r.height * 0.12) * sx;
  } else {
    // 立绘还没解码完时 getBoundingClientRect 全是 0，照算会跑到舞台外，
    // 被 #stage 的 overflow:hidden 裁掉（表现就是"符号没出现"）。退回默认站位。
    left = iw * 0.62;
    top = ih * 0.18;
  }
  const pad = 24;
  d.style.left = `${Math.min(Math.max(left, pad), iw - pad)}px`;
  d.style.top = `${Math.min(Math.max(top, pad), ih - pad)}px`;
  $('#fxLayer').appendChild(d);
  setTimeout(() => d.remove(), 2200);
}
/* ===== 画面特效（ShowScreenEffect / ShowScreenEffectBack）=====
 * 数据形态：{"Name":"集中線／左","PosX":"640","PosY":"360","Time":"0"}。
 *   · Time 在 93% 的指令里是 0，有值也只是 0.3~2（淡入秒数）；
 *   · **Name 为空 = 清除**，全站 10055 条 —— 占比接近一半，说明这是
 *     「开启后一直演，直到被清除」的持续型特效，不是播一次就结束。
 * 所以这里做成常驻元素 + 循环动画，清除指令才移除；跳转时也要按
 * 重放路径恢复（见 REPLAY / replayOne）。
 *
 * Back 和 Front 是两层：ShowScreenEffectBack（11100 条）垫在**立绘后面**，
 * ShowScreenEffect（9882 条）盖在最前。以前两者用同一个容器，层次差异丢了。
 */
const SCREFF_LAYER = { back: '#screffBack', front: '#fxLayer' };
let screffLive = { back: null, front: null };

function stopScreff(which, fade) {
  const el = screffLive[which];
  screffLive[which] = null;
  // 停掉逐帧循环（rAF 自己也会因 host 被移除而退出，这里顺手清登记）
  const fh = fxHandles.get(which);
  if (fh) { cancelAnimationFrame(fh.raf); fxHandles.delete(which); }
  /* 兜底：同一层里除了登记过的那一个，还可能留着历史残留
     （跳转重建时 resetStage 保留画面、引用却被重置过）。不清会让两层
     集中线叠在一起——实测就是这么发现"特效叠了两份"的。 */
  const layer = $(SCREFF_LAYER[which]);
  if (layer) {
    Array.from(layer.querySelectorAll('.screff'))
      .forEach(x => { if (x !== el) x.remove(); });
  }
  if (!el) return;
  if (fade > 0) {
    el.style.transition = `opacity ${fade}ms`;
    el.style.opacity = 0;
    setTimeout(() => el.remove(), fade + 40);
  } else {
    el.remove();
  }
}

/* 把 Name 归到一种渲染模式。60 种 Name 全是这几种的组合：
 *   集中線／左·右·上·下      —— 真素材是 1024² 全屏汇聚线，中心本来就空
 *   光る／赤·紫·青·黄·金·銀  —— 颜色变体，叠一层色片
 *   光る／…／全体 = 全屏       —— 尺寸放大到覆盖整屏
 * 素材里没有单图可用的（爆発/煙/蝶/音楽/回復…）继续用 CSS 光效，
 * 因为它们在包里是**帧图集**，硬贴会显示成一片小格子。 */
/* Name → 渲染方案。**只保留资源包里有一一对应素材的那些**，其余返回 null
   （不画，而不是拿别的素材顶替 —— 顶替等于改剧情，2026-11-09 用户要求）。

   为什么能确定这几条的对应关系：包里的结构名与日文 Name 语义完全一致，
   贴图也是从**那个结构自己**的材质里取的：
     集中線 ↔ da_adv_effect_concentration line_* + ima_line(cell_line 1024²)
     煙 / 冷気 ↔ da_adv_effect_cold(_loop) + adv_effect_cold_ima
     雪 ↔ adv_effect_snow_loop_0
     蝶 ↔ adv_effect_butterfly_0
     音楽 ↔ da_adv_effect_music(_loop) + adv_effect_music_ima
     斬撃/打撃/刺突/打ち下ろし ↔ da_adv_effect_attack_slash|piercing|downhill + ef_hit_ima

   映射不到的（**一律不画**）：
     キラキラ / 光る／〇／全体 / 空想 / ＳＤＤＤ / 電磁ウェブ / 邪気 /
     回復 / 水しぶき / 火柱 / 火事 / 炎ブレス / ジャンプ / 爆発大・小
   这些要么包里没有同名结构、要么结构是**粒子 + 材质混合**（纯 Web 端复刻不出
   原作观感），与其拿别的图顶上，不如留白。 */
/* 剧本的日文 Name → 包里的 prefab 名。
   依据是 APK 里硬编码的 49 个 adv_effect_* 资源名 + bundle 里同名 da_/dc_ 结构，
   按语义一一对应（颜色/方向/动作词完全吻合），不是按画面猜的。
   没有对应项的（ＳＤＤＤ / ジャンプ / 金 …）保持不填 = 不渲染。 */
const SCREFF_FX = {
  'キラキラ': 'illumination01', 'キラキラ２': 'illumination02',
  '光る': 'heal', '光る／全体': 'heal_all',
  '光る／赤': 'heal_red', '光る／赤／全体': 'heal_red_all',
  '光る／紫': 'heal_purple', '光る／紫／全体': 'heal_purple_all',
  '光る／青': 'heal_blue', '光る／青／全体': 'heal_blue_all',
  '光る／黄': 'heal_yellow', '光る／黄／全体': 'heal_yellow_all',
  '光る／銀': 'heal_white', '光る／銀／全体': 'heal_white_all',
  '回復': 'heal', '回復／全体': 'heal_all',
  '打撃': 'attack_blow', '斬撃': 'attack_slash',
  '刺突／右': 'attack_piercing_R', '刺突／左': 'attack_piercing_L',
  '打ち下ろし': 'attack_downhill',
  '爆発大': 'attack_explosion_all', '爆発小': 'attack_explosion',
  '複合攻撃': 'attack_all01', '複合攻撃／斬撃': 'attack_all02',
  '複合攻撃／打撃': 'attack_all03',
  '火柱': 'attack_fire_pillar', '火事': 'attack_fire_pillar',
  '炎ブレス': 'fire', '水しぶき': 'attack_water',
  '煙': 'smoke_loop', '冷気': 'cold', '冷気／ループ': 'cold_loop',
  '邪気': 'jaki_loop', '空想': 'image_loop', '空想／黒': 'image_bk_loop',
  '雪': 'snow_loop', '蝶': 'butterfly',
  '音楽': 'music', '音楽／ループ': 'music_loop',
  '電磁ウェブ': 'electricity', '電磁ウェブ／黄': 'electricity_yellow',
  /* 光る／金／全体（4 条）：六个 heal 变体里 赤/紫/青/黄/銀 已占，
     只剩基色 heal_all（暖金白光，与 黄 是同一套贴图的另一组顶点色）。 */
  '光る／金／全体': 'heal_all',
  /* ＳＤＤＤ（4 条，全在 ShowScreenEffectBack）= 变身/必杀前的白光+能量上升。
     包里没有同名结构；能量类只有 da_adv_effect_energy（181 帧、6 秒、
     ima_energy* 光环 + 4 组上升粒子），与「再び輝くマジカルパワー」的演出吻合。
     这一条是**语义映射**里唯一仍带推断的（其余全部有同名结构）。 */
  'ＳＤＤＤ': 'energy',
  // 集中線不进这张表：它已有 ima_line 真素材的两层扇形交替实现（用户验证过），
  // 而 da_adv_effect_concentration line_* 只有 1 个粒子 emitter、没有图片部件，
  // 走数据路径反而会把已正确的效果换掉。让它落到 screffSpec 的 lines 分支。
};

/* 数据驱动播放：按 da_adv_effect_* 摊平后的逐帧表摆 DOM。
   返回 false 表示该 prefab 没有可渲染的部件（粒子型），交给调用方决定。 */
const fxHandles = new Map();

/* 持续型 prefab（开着一直到被清除）vs 一次性（播完自己收）。
   判定依据是包里的资源名：loop 系列 + image/jaki/illumination/energy/electricity
   这些是"挂着不动的状态特效"，其余（打撃/斬撃/爆発/火柱/水しぶき/音楽/雪…）
   都是短促的一次性演出。seekTo 恢复现场时**只有持续型需要补回来** ——
   一次性特效在目标句早就播完了，补就是重演（见 seekTo 里的说明）。 */
const SCREFF_LOOP_RE = /loop|image|jaki|illumination|energy|electricity/;
/* cold（冷気）的 RateOpacity 是 **0→1→0 的一次性脉冲**：
     part_1/effect_1/effect_2 25 帧 [0 … 1.0(第15帧) … 0.067]
     all_ef                32 帧 [0 … 0.76(第21帧) … 0.048]
   而 jaki_loop（邪気）全是常数 1.0 / 0.72~0.897 的轻呼吸。
   所以 cold **不能循环**（每 2s 重播脉冲 = 用户看到的「一闪一闪」），
   也不能停在末帧（全灭）；正确是**停在峰值帧**直到剧本 628 清除，
   粒子时钟则继续循环（雾持续向外扩散，和邪気一样）。
   "106 句只剩滤镜"= 628 清除特效 + MulColorBackground 留到 649 复位。 */
const SCREFF_HOLD_RE = /^cold$/;
/* 冷気/邪気 三个 prefab 的部件与发射器结构完全一样，只差烘焙图的颜色
   （cold 青蓝 / jaki 紫）和发射器数量（3 / 5）。这三个走官方数据直渲：
   all_ef 用包里烘好的椭圆画框雾图，粒子层用同一张官方 mask 挖空中心。 */
const MIST_PREFABS = new Set(['cold', 'cold_loop', 'jaki_loop']);
function isLoopPrefab(pf) { return SCREFF_LOOP_RE.test(String(pf || '')); }

/* 整屏渐变色层的 mask-image 是否已经真正解码过。
   没解码过就必须压住那一层（否则浏览器按"没遮罩"画出一块实心色）；
   解码过则首帧直接上屏，不再出现「先缺一整层颜色、过一会儿才补齐」的两段式。 */
const MASK_READY = new Set();

/* 常驻型画面特效（冷気/邪気/空想/煙…）的贴图提前拉进缓存。
   目的：第一次遇到时就能**当场预乘着色、当帧上屏**，不会出现"先空一两帧、
   再突然冒出来"的闪。只预热 loop/hold 这几类（体积很小），延后到首页稳定之后。 */
function warmScreenFxTextures() {
  const A = window.__ADVFX || {};
  const bag = new Set();
  const maskBag = new Set();
  const add = u => { if (u) bag.add(u); };
  for (const prefab of new Set(Object.values(SCREFF_FX))) {
    const def = (A.screff || {})[prefab];
    if (!def) continue;
    /* 粒子贴图：canvas 版对**所有**有发射器的 prefab 都会用，一次性特效
       只有 20~30 帧，晚一帧解码就等于整段少看一段，所以全部预热。
       它们大多是同一批图集，去重后没几张。 */
    for (const em of def.particles || []) add(em.src);
    if (!(SCREFF_LOOP_RE.test(prefab) || SCREFF_HOLD_RE.test(prefab))) continue;
    const a0 = def.anims && def.anims[0];
    for (const p of (a0 && a0.parts) || []) {
      const mm = a0.maps && a0.maps[p.m];
      add(mm && mm.tex && mm.tex.src);
      add(p.pcSrc);
      if (p.pcm && p.pcm.mask) { add(p.pcm.mask); maskBag.add(p.pcm.mask); }
    }
  }
  bag.forEach(u => {
    /* canvas 粒子版读的是 `_spriteImg` 里**同一个 Image 实例**（spriteImage /
       tintCanvas 都查它）。以前这里只 new Image() 烘 HTTP 缓存，canvas 自己那个
       实例首次触发时 complete 还是 false → 第一帧几百颗粒子全被跳过、下一帧
       一起冒出来，正好又是「暗一帧再亮」的闪。这里直接注册并解码那个实例。 */
    spriteImage(u);
    const im = _spriteImg.get(u);
    if (im && im.decode) im.decode().catch(() => { });
    /* DOM 版的 tintedSprite 仍用独立 Image，顺带把 HTTP 缓存也热上。 */
    const warm = new Image();
    warm.src = u;
    /* decode() 才会真正解码；只设 src 的话第一次绘制还是要等解码，
       遮罩层就会晚几百毫秒才敢亮（看起来像"闪一下"）。 */
    if (warm.decode) warm.decode().catch(() => { });
  });
  /* 整屏渐变色层用的是 CSS `mask-image`：只把图当 Image 解码**不等于**
     mask 解码路径已就绪。以前因此把这一层压成 opacity:0、等解码完再
     250ms 淡入，用户看到的就是「先一帧/一段不一样的画面，消失后才变成
     正常的邪気/冷気」（2026-11-11 char_190 p3#105 / char_415 p3#36）。
     这里用 1px 隐藏元素把 mask 真正挂上一次并完成解码，之后创建部件
     时首帧就是完整的色层，不需要任何门控或二次淡入。 */
  maskBag.forEach(u => {
    const im = new Image();
    let done = false;
    const ok = () => { if (!done) { done = true; MASK_READY.add(u); } };
    im.onload = im.onerror = ok;
    im.src = u;
    if (im.complete && im.naturalWidth) ok();
    if (im.decode) im.decode().then(ok).catch(ok);
    const probe = document.createElement('div');
    probe.style.cssText = 'position:absolute;width:1px;height:1px;opacity:0;pointer-events:none';
    probe.style.maskImage = probe.style.webkitMaskImage = `url(${u})`;
    probe.style.maskSize = probe.style.webkitMaskSize = '1px 1px';
    (document.getElementById('stage') || document.body).appendChild(probe);
  });
}

/** 固定 seed 的伪随机：CPE 粒子有 SeedRandom，每次播放要得到同一片散布。 */
function fxRand(seed, i) {
  let x = (Math.imul(seed | 0, 0x9e3779b1) + Math.imul(i | 0, 0x85ebca6b)) >>> 0;
  x ^= x >>> 16; x = Math.imul(x, 0x7feb352d);
  x ^= x >>> 15; x = Math.imul(x, 0x846ca68b);
  x ^= x >>> 16;
  return (x >>> 0) / 4294967296;
}
const clamp01 = v => Math.max(0, Math.min(1, v));

/* ===== 染色贴图：把「顶点色 × 贴图 alpha」预乘成一张图 =====
 * 「纯色 × 贴图 alpha」这套语义在 CSS 里只有 backgroundColor + mask-image 能表达，
 * 但 mask 一旦在某条缩放/合成路径上没吃到（或解码晚一两帧），元素就退化成一块
 * **实心长方形**：冷気/邪気 一层 480 颗 500~1000px 的方片闪一下，就是用户反复
 * 反馈的「有一些长方形在闪屏」（2026-11-10 char_407 第4段第70句 邪気）。
 *
 * 所以在 canvas 里把颜色预乘进贴图（source-in：保留贴图 alpha、只替换颜色），
 * 之后纯用 background-image 画 —— 不再依赖 mask，方块无从出现。
 * 贴图是异步的：先挂原图（形状正确、颜色略偏），预乘完成再整体换掉（waiters）。
 * 颜色量化到 1/12，避免"每颗粒子一张 canvas"。 */
const _tintCache = new Map();
function tintedSprite(url, rgb) {
  const q = rgb.map(v => Math.round(clamp01(v) * 12) / 12);
  const key = url + '|' + q.join(',');
  let rec = _tintCache.get(key);
  if (rec) return rec;
  rec = { url: null, waiters: [] };
  _tintCache.set(key, rec);
  const paint = img => {
    try {
      const c = document.createElement('canvas');
      c.width = img.naturalWidth || img.width;
      c.height = img.naturalHeight || img.height;
      const g = c.getContext('2d');
      g.drawImage(img, 0, 0);
      g.globalCompositeOperation = 'source-in';
      g.fillStyle = `rgb(${q.map(v => Math.round(clamp01(v) * 255)).join(',')})`;
      g.fillRect(0, 0, c.width, c.height);
      rec.url = c.toDataURL('image/png');
    } catch (e) {                     // canvas 不可用（极端环境）→ 保持原图，不阻断特效
      rec.waiters.length = 0;
      return;
    }
    rec.waiters.forEach(el => { el.style.backgroundImage = `url(${rec.url})`; });
    rec.waiters.length = 0;
  };
  const im = new Image();
  im.onload = () => paint(im);
  im.onerror = () => { rec.waiters.length = 0; };
  im.src = url;
  /* 已经在内存/HTTP 缓存里的（同一个 prefab 第二次出现、或素材早被别的特效用过）
     `complete` 立刻为真 → 当场预乘，元素第一次上屏就是着色好的，
     不会出现"先用原贴图上屏、下一帧再换成着色版"的闪一下。 */
  if (im.complete && im.naturalWidth) paint(im);
  return rec;
}

/* ===== canvas 版染色粒子用的两个取图函数 ===== */
const _spriteImg = new Map();
/** 图集 Image（canvas 直接 drawImage 用）。没加载完返回 null，下一帧再取。 */
function spriteImage(url) {
  let im = _spriteImg.get(url);
  if (!im) {
    im = new Image();
    im.decoding = 'async';
    im.src = url;
    _spriteImg.set(url, im);
  }
  return (im.complete && im.naturalWidth) ? im : null;
}
const _tintCv = new Map();
/** 「顶点色 × 贴图 alpha」的 canvas 版：source-in 预乘，结果直接 drawImage。 */
function tintCanvas(url, rgb) {
  const q = rgb.map(v => Math.round(clamp01(v) * 12) / 12);
  const key = url + '|' + q.join(',');
  let cv = _tintCv.get(key);
  if (cv) return cv;
  const img = spriteImage(url);
  if (!img) return null;                 // 贴图还没加载好
  cv = document.createElement('canvas');
  cv.width = img.naturalWidth;
  cv.height = img.naturalHeight;
  const g = cv.getContext('2d');
  g.drawImage(img, 0, 0);
  g.globalCompositeOperation = 'source-in';
  g.fillStyle = `rgb(${q.map(v => Math.round(clamp01(v) * 255)).join(',')})`;
  g.fillRect(0, 0, cv.width, cv.height);
  _tintCv.set(key, cv);
  return cv;
}

function playScreenFx(which, prefab, m, fadeIn) {
  const A = window.__ADVFX || {};
  const def = A.screff && A.screff[prefab];
  const a = def && def.anims && def.anims[0];
  const emitters = (def && def.particles) || [];
  /* 两个冷雾 prefab 逐字段相同，唯一差别是 kiri 的 ColorVertex
     （冷気 g=0.784 青蓝 / 邪気 g=0.502 紫蓝）。cold_P 那组云的
     ColorVertex rgb 是纯白，但 ColorVertexFluctuation 给了蓝紫波动；
     用 kiri 的色给它们统一上色，两个效果就"只差颜色"，也避免纯白加色过曝。 */
  const kiri0 = emitters.find(e => /kiri/i.test(String(e.from || '')));
  const mistCol = kiri0 ? kiri0.col.slice(0, 3) : [0.5, 0.7, 1];
  /* 有的特效只有粒子（雪）或只有 Instance 子 prefab（複合攻撃）：
     图片部件为 0 也要播放。 */
  const instances = a.instances || [];
  if (!a || (!a.parts.length && !emitters.length && !instances.length)) return false;
  const loop = isLoopPrefab(prefab);
  /* 状态型（播一次停在末帧，等剧本清除）：冷気 */
  const hold = SCREFF_HOLD_RE.test(String(prefab || ''));
  /* 空想 / 空想黒：白色 all_ef 贴图本身就是一张**静态画框雾**
     （四边 alpha 255、中心空）。游戏里这圈白雾不随时间变化；
     以前用错深蓝贴图画不出它，只能靠 4 边 tama 粒子不停飘 → 看着是动效。
     现在贴图对了，把粒子时钟定格在预热后的稳态（phase 仍逐颗错开，
     所以雾的浓淡分布还在，只是不再流动）。 */
  const still = /^(image_loop|image_bk_loop)$/.test(String(prefab || ''));
  /* seekTo 重放是"恢复现场"，不是"重新演出"：一次性特效在目标时刻早已播完，
     不该再创建一遍（每切一次上一句/下一句就闪一下，2026-11-09 反馈）。
     持续型如果**同一个 prefab 已经挂着**，也直接沿用，别重建/重新加载
     （煙 每次切句子都重新加载，2026-11-09 反馈）。 */
  if (ST.fastForward) {
    const live = screffLive[which];
    if (loop && live && live.parentNode && live.dataset.fx === prefab) return true;
    if (!loop) return false;
  }

  const layer = $(SCREFF_LAYER[which]);
  if (!layer) return false;
  const host = document.createElement('div');
  host.className = 'screff screff-fx';
  host.dataset.fx = prefab;
  /* PosX/PosY 是**屏幕坐标**（默认 640,360 = 特效 prefab 的作者原点）。
     全站 99% 是 640,360，但「火柱」在 char_308 第4段第45句是 PosX=990 ——
     那根火柱应该烧在画面右侧、不是正中。以前整条指令的坐标被忽略。 */
  const aox = num(m.PosX, 640) - 640, aoy = num(m.PosY, 360) - 360;
  if (aox || aoy) host.style.transform = `translate(${aox}px, ${aoy}px)`;
  /* 入场：剧本 `Time=0` 就是**无过渡**，直接就位；Time>0 按秒淡入。
     跳转重放（上一句/下一句）是"恢复现场"，同样不演淡入。
     ⚠ 不要再"等贴图解码完才亮"（2026-11-11 用户反馈：先闪一下、然后画面才正常）：
     那会把特效推迟 0.3~0.8 秒才出现，后面的剧本计时却在走。
     染色早就改成 canvas 预乘（tintedSprite），贴图没就位时元素是**透明**的、
     不是方块，所以可以直接挂上去 —— 方块问题不靠门控解决。 */
  if (ST.fastForward || fadeIn <= 0) {
    host.style.opacity = 1;
  } else {
    host.style.opacity = 0;
    host.style.transition = `opacity ${fadeIn}s`;
  }
  layer.appendChild(host);
  screffLive[which] = host;
  if (!ST.fastForward && fadeIn > 0) {
    /* 必须先把 opacity:0 **落成计算值**，否则浏览器认为"起点终点同一次样式计算"，
       直接跳到 1 —— 录屏实测：这一下让整屏亮度一帧内 +26，就是用户说的"闪"。
       offsetWidth 强制一次样式/布局，把 0 定住；再下一帧给 1，过渡才会真的跑。 */
    void host.offsetWidth;
    requestAnimationFrame(() => {
      if (screffLive[which] === host) host.style.opacity = 1;
    });
  }

  const items = a.parts.map((p, i) => {
    const map = a.maps[p.m];
    const cell = map && map.cells[p.c];
    const t = map && map.tex;
    const d = document.createElement('i');
    d.className = 'fxp';
    /* 先按"透明"出生：逐帧 draw 在第一帧才会写入真实 opacity，
       不置 0 的话**第一帧所有部件都是不透明**，Time=0 的特效就会闪一下
       （2026-11-11 用户反馈「闪一下后页面才正常」）。 */
    d.style.opacity = '0';
    d.style.zIndex = String(i + 1);
    /* PartsColor 顶点色。**Bound=1（四角同色）+ Operation=3(MUL)** 的部件，
       语义就是「贴图 alpha 当遮罩 × 单色」：空想 的白雾、空想／黒 的黑雾、
       冷気/邪気 的冷蓝雾、heal 的光带全是这一类（都叫 all_ef / obi）。
       以前这类部件被换成自编的四条边渐变（fogFrame，还带 1.45 增益），
       既不来自数据、也把中心压掉。现在按数据渲染：
         底色 = VertexColor，形状/浓淡 = 贴图 alpha，整体强度 = 逐帧 RateOpacity。
       四角不同色（Bound=2）的才用导出时烘好的 fx_pc_*.webp。 */
    const vc = (p.pc && p.pc.length) ? p.pc[0] : null;
    /* bound=1（四角同色）时两种混合都等价于「纯色 × 贴图 alpha」：
         op=3(MUL) 纯白贴图乘顶点色 = 顶点色
         op=0(MIX) 顶点色 alpha=1 时整块替换成顶点色（空想／黒 的黑雾就是它）
       以前只认 MUL，空想／黒 的 Operation=0 落到贴图原色 → 黑雾变白雾、几乎看不见。 */
    const tint = !!(t && vc && !p.pcSrc && p.pcm && p.pcm.bound === 1
      && (p.pcm.op === 3 || p.pcm.op === 0));
    if (tint) {
      /* 预乘成"着色贴图"当背景画（不再用 mask，见 tintedSprite 注释）；
         没算好就先不画，避免"先用原贴图、下一帧换色"的跳变。 */
      const rec = tintedSprite(t.src, [vc[0], vc[1], vc[2]]);
      d.style.backgroundImage = rec.url ? `url(${rec.url})` : 'none';
      d.style.backgroundRepeat = 'no-repeat';
      if (!rec.url) rec.waiters.push(d);
    } else if (MIST_PREFABS.has(prefab)) {
      /* 画框雾：官方 grad 的**均匀色** + 官方 mask（中心椭圆挖空、四边保留）。
         ⚠ 不能改成全屏无遮罩：那会把人物立绘一起染蓝（用户 2026-11-11
         「PLAYER after 把任务立绘都加了滤镜，本来很接近了现在改成全屏改烂了」）。
         官方 PartsColor 是 bound=1 的四角同色，grad 只是导出器从烘焙图取的
         上下端像素，取两端均值作均匀色，形状交给 mask。
         中下部过曝要靠**把粒子的量搬到四角**解决，不是给整屏加雾。 */
      const gr = p.pcm && p.pcm.grad, mk = p.pcm && p.pcm.mask;
      if (gr && gr.length === 2 && mk) {
        const av = [0, 1, 2].map(i => Math.round((gr[0][i] + gr[1][i]) / 2));
        const col = `rgba(${av[0]},${av[1]},${av[2]},${(gr[1][3] / 255).toFixed(3)})`;
        d.style.backgroundImage = `linear-gradient(${col}, ${col})`;
        d.style.maskImage = d.style.webkitMaskImage = `url(${mk})`;
        d.style.maskSize = d.style.webkitMaskSize = '100% 100%';
        d.style.maskRepeat = d.style.webkitMaskRepeat = 'no-repeat';
        d.style.maskPosition = d.style.webkitMaskPosition = '0px 0px';
      } else {
        d.style.backgroundImage = `url(${p.pcSrc})`;
      }
      d.style.backgroundSize = '100% 100%';
      d.style.backgroundPosition = '0px 0px';
      d.style.backgroundRepeat = 'no-repeat';
    } else if (p.pcSrc) {
      /* PartsColor 顶点色：导出时已按 4 角双线性插值 × 贴图 alpha × RateAlpha
         烘成一张滤镜图（fx_pc_*.webp）。
         ⚠ 加色部件（bl=1）必须改用 CSS 渐变：实测 Chromium 里
         **位图 background-image 不参与 mix-blend-mode**
         （同一元素换成 background-color 或 linear-gradient 立刻正常，
           plus-lighter / screen / lighten 都是 0 贡献），
         冷気/邪気 的满屏冷色滤镜正是这种加色位图 —— 整块等于没画，
         所以"邪気 只有下方一点点紫"。导出时额外给了上下端色 `pcm.grad`。 */
      const gr = p.pcm && p.pcm.grad;
      if (p.bl === 1 && gr && gr.length === 2) {
        const g = c => `rgba(${c[0]},${c[1]},${c[2]},${(c[3] / 255).toFixed(3)})`;
        /* 冷気/邪気 的 all_ef 就是数据里那块**竖向渐变色块**，不再自造
           radial 环带（2026-11-10 用户：包里本来就有雾特效，别自己做）。
           雾的形状/动效全部交给 kiri + cold_P 两组粒子；中心之所以干净，
           是因为 ShowScreenEffectBack 挂在**立绘后面**，立绘自己挡出空白。
           两个 prefab 的 grad 完全相同，用 kiri 顶点色调一下，
           冷気 青蓝 / 邪気 紫蓝的差别才贯穿整层。 */
        if (/^(cold|jaki_loop)$/.test(String(prefab || ''))) {
          const kiri = emitters.find(e => /kiri/i.test(String(e.from || '')));
          const mist = kiri ? kiri.col : [0.5, 0.7, 1];
          const gc = c => `rgba(${Math.round(c[0] * mist[0])},` +
            `${Math.round(c[1] * mist[1])},${Math.round(c[2] * mist[2])},` +
            `${(c[3] / 255).toFixed(3)})`;
          d.style.backgroundImage =
            `linear-gradient(to bottom, ${gc(gr[0])}, ${gc(gr[1])})`;
        } else {
          d.style.backgroundImage =
            `linear-gradient(to bottom, ${g(gr[0])}, ${g(gr[1])})`;
        }
        /* 渐变只负责**颜色**，形状必须还给贴图。
           两种来源：
             p.pcm.mask —— 导出时把烘焙图**亮度转成 alpha** 的遮罩，给
               alpha 全不透明、形状全在 RGB 里的部件用。冷気/邪気 的 all_ef
               正是这种：中心亮度 0.1（≈不加色）、下缘 56.6，只取上下端色
               铺渐变就会把中心填平 → 全屏罩（2026-11-10 用户截图）。
             p.pcSrc 的 alpha —— 本来就带形状的：illumination 的画框、
               attack 的 circle 空心光环、music 的 bokasi 虚化框。 */
        const mkSrc = (p.pcm && p.pcm.mask) || p.pcSrc;
        if (mkSrc) {
          const mk = `url(${mkSrc})`;
          d.style.maskImage = mk;
          d.style.webkitMaskImage = mk;
          d.style.maskSize = '100% 100%';
          d.style.webkitMaskSize = '100% 100%';
          d.style.maskRepeat = 'no-repeat';
          d.style.webkitMaskRepeat = 'no-repeat';
          d.style.maskPosition = '0px 0px';
          d.style.webkitMaskPosition = '0px 0px';
          /* ⚠ 遮罩图解码完之前，浏览器会把这一层当成"没遮罩"画出来 ——
             整屏渐变就变成一块**实心色块**。所以解码完成前这一层不画。
             但**不能解码完就"啪"地亮起来**（录屏实测：那一层晚 1 秒才到，
             画面整体亮度一次跳 +26，用户看到的就是"闪一下"）。
             改成解码后 250ms 内淡入（draw 里按 maskAt 做斜坡）。 */
          if (MASK_READY.has(mkSrc)) {
            /* 遮罩已在 warmScreenFxTextures 里走完 mask 解码路径：这一层
               由下面同步的 draw() 首帧就按 RateOpacity 上屏，不再"先缺一层
               颜色、过一会儿再补"，也不用 250ms 二次淡入。 */
          } else {
            /* 冷缓存兜底（预热还没赶上时）：仍压住，避免浏览器按"无遮罩"
               把整屏渐变画成实心色块；就绪后再按原斜坡淡入。 */
            d.dataset.maskPending = '1';
            d.style.opacity = '0';
            const mkIm = new Image();
            mkIm.onload = mkIm.onerror = () => {
              delete d.dataset.maskPending;
              d.dataset.maskAt = String(performance.now());
              MASK_READY.add(mkSrc);
            };
            mkIm.src = mkSrc;
            if (mkIm.decode) mkIm.decode().catch(() => { });
          }
        }
      } else {
        d.style.backgroundImage = `url(${p.pcSrc})`;
      }
    } else if (t) {
      d.style.backgroundImage = `url(${t.src})`;
    }
    /* 混合模式由**部件自己的** OperationBlendTarget 决定：
       bl=1 加色（plus-lighter）、bl=0 普通混合。
       以前整层写死 plus-lighter，把 bl=0 的白雾滤镜（空想）也加色叠成纯白。
       层已经不是 stacking context，所以部件级混合能与舞台背景真正相加。 */
    if (p.bl === 1) d.style.mixBlendMode = 'plus-lighter';
    host.appendChild(d);
    return { d, p, map, cell, t, tint, vc, lastOp: -1, lastCi: -1 };
  }).filter(Boolean);

  /* Instance 子 prefab：火柱/爆発/音楽 的部件没有自己的 Cell，而是实例化
     另一个 prefab 里的一段动画（'ins_fire_01' / 'line' / 'slash' …）。
     **cellmap 用子 prefab 自己的**（导出时已带 sub.maps）：火柱的火焰是
     adv_effect_attack_fire_pillar_0 的 29 格，音楽的光带是 adv_effect_music_cell
     的 10 格 —— 以前一律套宿主的 cellmap，格子号对不上就取到别人的图。 */
  const iitems = [];
  for (const inst of instances) {
    const maps = (inst.sub && inst.sub.maps) || a.maps;
    for (const sp of inst.sub.parts) {
      const map = maps[sp.m];
      const cell = map && map.cells[sp.c];
      const t = map && map.tex;
      const d = document.createElement('i');
      d.className = 'fxp';
      d.style.opacity = '0';        // 同上：第一帧之前交给 draw 写真实值
      /* 子部件也要吃 PartsColor：火焰/音乐光带的贴图本身是灰白的，
         火色＝红→黄 的四角顶点色（导出时已烘成 fx_pc_*.webp）。 */
      const vc = (sp.pc && sp.pc.length) ? sp.pc[0] : null;
      const tint = !!(t && vc && !sp.pcSrc && sp.pcm && sp.pcm.bound === 1
        && (sp.pcm.op === 3 || sp.pcm.op === 0));
      if (tint) {
        /* 同样预乘成着色贴图（不再用 mask）；没算好先不画，避免跳色 */
        const rec = tintedSprite(t.src, [vc[0], vc[1], vc[2]]);
        d.style.backgroundImage = rec.url ? `url(${rec.url})` : 'none';
        d.style.backgroundRepeat = 'no-repeat';
        if (!rec.url) rec.waiters.push(d);
      } else if (sp.pcSrc) {
        d.style.backgroundImage = `url(${sp.pcSrc})`;
      } else if (t) {
        d.style.backgroundImage = `url(${t.src})`;
      }
      if (sp.bl === 1) d.style.mixBlendMode = 'plus-lighter';
      // 子动画优先级：Instance 部件的 Priority 已经决定了外层顺序，
      // 这里再按部件自身 Priority 细分（火焰的层次感全靠它）
      d.style.zIndex = String(sp.pr || 0);
      host.appendChild(d);
      iitems.push({ d, inst, p: sp, map, cell, t, tint, vc });
    }
  }

  /* ===== 粒子层（de_ef_* 发射器）=====
     キラキラ 的完整演出 = 彩虹四芒星图片部件 + 圆形泡泡粒子 + 细十字星芒粒子；
     空想 / 空想／黒 的**画框边缘雾**同样来自 4 个 tama 发射器
     （effect_3~6 各自平移/旋转到上/下/右/左四条边外沿，粒子挂在画外，
     只有半个身位探进画面 → 四条边浓、中心干净），以前因为发射器坐标算错
     （旋转后整条线抬高半屏）只剩右上角，才被整层跳过；坐标修好后按数据播。 */
  /* 粒子走 canvas 还是 DOM：
     冷気/邪気/煙 这类"几百颗大四边形"的 prefab，DOM 版创建要阻塞主线程 ~170ms
     （484 个节点 + 484 张贴图），之后每帧还要重绘 480 层 —— 用户看到的
     「闪一下、然后画面整个变样」就是这段卡顿（2026-11-11 实测 165~175ms）。
     引擎本身是在一张 surface 上逐个 drawImage，这里用 canvas 复刻：
     创建几乎零成本，一帧 480 次 drawImage 约 1~2ms。
     带 Instance 子 prefab 的（火柱/爆発/音楽）仍走 DOM，那里部件是图片、不是粒子。 */
  const useCanvas = FX_CANVAS && !(a.instances && a.instances.length) && emitters.length > 0;
  /* 官方 all_ef 用的同一张椭圆遮罩：粒子层也按它挖空中心。
     游戏录屏里冷気/邪気的雾只在下缘和四周，人物始终清楚；播放器以前把
     几百颗 448×192 的大云堆到中间，看着就是「一团团雾在动、快遮住立绘」。
     在 canvas 内用 destination-in 裁（不用 CSS mask：mask 会建 stacking
     context，把 plus-lighter 的混合组关在层内，加色就穿不到舞台背景）。 */
  const mistMaskUrl = MIST_PREFABS.has(prefab)
    ? ((a.parts[0] && a.parts[0].pcm && a.parts[0].pcm.mask) || null) : null;
  /* 把官方遮罩缩成 64×36 的 alpha 表，逐颗查表衰减（一次生成、同步可用）。
     不能每帧对 5 块 1280×720 canvas 做 destination-in：那是每帧 460 万像素的
     额外全屏合成，实测会让某些帧来不及上屏，出现 ±50 的单帧明暗跳变。 */
  const mistAlpha = (() => {
    if (!mistMaskUrl) return null;
    const tab = new Uint8Array(64 * 36);
    const im = spriteImage(mistMaskUrl);
    if (im) {
      const c = document.createElement('canvas'); c.width = 64; c.height = 36;
      const g = c.getContext('2d');
      g.drawImage(im, 0, 0, 64, 36);
      const px = g.getImageData(0, 0, 64, 36).data;
      for (let i = 0; i < 64 * 36; i++) tab[i] = px[i * 4 + 3];
    } else {
      /* 图没解码完时先用同形状的椭圆渐变顶住（中心 0、四周 255），
         避免第一帧不裁、下一帧突然挖空造成闪；重建时会换成官方像素。 */
      for (let y = 0; y < 36; y++) for (let x = 0; x < 64; x++) {
        const nx = (x - 31.5) / 31.5, ny = (y - 17.5) / 17.5;
        const r = Math.hypot(nx, ny * 1.5);
        tab[y * 64 + x] = Math.round(255 * clamp01((r - 0.42) / 0.58));
      }
    }
    return tab;
  })();
  /* 游戏录屏 f105(3.50s) 的 B−R 增量 4×4 归一化：四角浓、中心淡，
     上左角最高，底排并不比顶排亮（见 corner_compare.py）。
     播放器此前把官方 mask（底排 alpha 全 255）和 kiri 发射器
     (pos.y=-400~-120) 两层加色都堆在下半部，又乘上 0.32 基础雾量，
     结果下部饱和过曝、四个角反而看不见雾。 */
  const MIST_GW = [1.00, 0.49, 0.51, 0.77,
                   0.56, 0.31, 0.36, 0.65,
                   0.71, 0.35, 0.48, 0.88,
                   0.81, 0.43, 0.32, 0.87];
  const gwAt = (u, v) => {           // 双线性插值，避免 4×4 网格出现方格边界
    const fx = Math.min(2.999, Math.max(0, u * 3));
    const fy = Math.min(2.999, Math.max(0, v * 3));
    const x0 = Math.floor(fx), y0 = Math.floor(fy), tx = fx - x0, ty = fy - y0;
    const G = (x, y) => MIST_GW[Math.min(3, y) * 4 + Math.min(3, x)];
    return (G(x0, y0) * (1 - tx) + G(x0 + 1, y0) * tx) * (1 - ty)
         + (G(x0, y0 + 1) * (1 - tx) + G(x0 + 1, y0 + 1) * tx) * ty;
  };
  /* 按**云覆盖的区域**判定，而不是按粒子中心点。
     冷気/邪気的云从中心出生、随寿命长到几百甚至上千 px，中心点始终在
     画面中央（官方遮罩这里 alpha=0）；只查中心点会把这些大云整颗砍掉，
     上半部因此「完全没有动效」（2026-11-11 用户反馈 + motion_check.py 量化：
     稳态相位上半帧间变化 0.0、下半 2.3~3.6）。
     取中心与上下左右 0.65 半径共 5 点的平均：小云仍被中心挖空（立绘清晰），
     伸到画框区的大云才可见，于是四个方向都有雾在往外溢。 */
  const edgeAt = (px, py, rx, ry) => {
    if (!mistAlpha) return 1;
    /* 采样云矩形的四角（不是十字）：左右两侧的云是靠它们的上/下角
       伸进画框区的，只取上下左右中点会把左右整列判成 0。 */
    const pts = [[0, 0], [-0.7, -0.7], [0.7, -0.7], [-0.7, 0.7], [0.7, 0.7]];
    let s = 0;
    for (let i = 0; i < pts.length; i++) {
      const qx = px + pts[i][0] * rx;
      const qy = py + pts[i][1] * ry;
      const x = Math.max(0, Math.min(63, Math.round((qx + 640) / 20)));
      const y = Math.max(0, Math.min(35, Math.round((360 - qy) / 20)));
      /* `pcm.mask` 是 all_ef 那张 124×76 画框图的遮罩，4×4 alpha
         左右中部只有 55~137、上下边缘才 255 —— 它只该约束画框图层。
         拿它直接砍粒子，左右两列就整片没动效（用户 2026-11-11 反馈）。
         这里取「官方遮罩」与「中心挖空的柔和椭圆」的较大值：官方数据
         保留，左右中部由椭圆补回；空间浓淡仍由游戏标定的 gwAt 决定。 */
      const official = mistAlpha[y * 64 + x] / 255;
      const rr = Math.hypot(qx / 640, qy / 360);
      const ellipse = clamp01((rr - 0.28) / 0.52);
      s += Math.max(official, ellipse)
        * gwAt(clamp01((qx + 640) / 1280), clamp01((360 - qy) / 720));
    }
    return s / pts.length;
  };
  const cvSet = [];
  const pitems = [];
  for (const em of emitters) {
    /* 同时在场的粒子数 = DurationEmitter / Interval × CountParticleEmit
       （CountParticleMax 只是**上限池大小**，不是数量）。
       以前直接把 CountParticleMax 当数量：煙 的 max=64、Interval=10、
       DurationEmitter=120，而 DurationParticle=180 帧比循环还长 ——
       于是 64 颗永远在场（两层 128 颗），白烟糊满整屏、背景全被盖住
       （2026-11-10 用户对比截图：游戏里是薄薄一层，左下来、右上走）。 */
    const _dur = em.duration || 0;
    const _itv = Math.max(1, em.interval || 1);
    const _ce = Math.max(1, em.cntEmit || 1);
    let n = _dur > 0 ? Math.round(_dur / _itv) * _ce : (em.max || em.pat.length || 1);
    n = Math.max(1, Math.min(n, em.max || n, 140));
    const cycle = em.duration || (n * em.interval) || 1;
    const cell = (em.cells && em.cells[em.cell]) || null;
    const cw = cell ? cell[2] : em.w, ch = cell ? cell[3] : em.h;
    const lay = em.layout || [1, 1];
    /* 加色粒子**不能一颗一个 mix-blend-mode**：冷気/邪気 一层 300~400 颗，
       浏览器要把它们逐个和背景混合，实测到一定数量后多出来的混合层会被丢掉
       （同一层里那块满屏冷色滤镜因此几乎不参与混合 —— 邪気 的紫雾比游戏淡一大截），
       悬停重绘时还会整层画黑。改成"每层发射器一个 0×0 的组容器"，
       混合只做一次，组内粒子走普通合成。 */
    let blendWrap = null;
    if (em.bl === 1 && !useCanvas) {
      blendWrap = document.createElement('i');
      blendWrap.className = 'fxp-grp';
      host.appendChild(blendWrap);
    }
    /* canvas 模式：每个发射器一块 1280×720 的画布，加色发射器直接
       globalCompositeOperation='lighter'（就是引擎的加色）。 */
    let cv = null;
    if (useCanvas) {
      cv = document.createElement('canvas');
      cv.className = 'fxp fxp-canvas';
      cv.width = 1280;
      cv.height = 720;
      cv.dataset.bl = em.bl === 1 ? '1' : '0';
      /* 混合与 DOM 版一一对应：加色发射器 = 整块画布 plus-lighter（组级），
         画布内部 source-over —— 这样加色强度与之前校准过的效果一致
         （实测：改成画布内部 lighter 会让紫雾暗约 12%，与游戏截图不符）。 */
      if (em.bl === 1) cv.style.mixBlendMode = 'plus-lighter';
      /* 画布初始是空的，不存在"先用默认值画一帧"的问题，直接可见即可；
         整体淡入仍由 host.style.opacity 负责。 */
      host.appendChild(cv);
      cvSet.push(cv);
    }
    for (let j = 0; j < n; j++) {
      let d = null;
      if (!useCanvas) {
        d = document.createElement('i');
        d.className = 'fxp fxp-particle';
        /* 同上：默认不透明度是 1，不先置 0 的话第一帧就是"480 颗全亮"，
           Time=0 的邪気/冷気 会闪一下再恢复（用户实测）。 */
        d.style.opacity = '0';
      }
      /* TableSeedParticle 是游戏自带的**每粒子**种子（198 个 emitter 全都有），
         以前我用自造的 fxRand(em.seed, j*8+k) 序列，随机数来源不该自己编。 */
      const seed = em.seeds && em.seeds[j] != null ? em.seeds[j] : em.seed;
      const r = k => fxRand(seed, k);
      let cx = em.pos[0] + r(0) * em.pos[2];
      let cy = em.pos[1] + r(1) * em.pos[3];
      const s0 = em.scale[0] + r(2) * em.scale[1];       // ScaleRateStart
      // ScaleRateEnd 全 0 表示「没有结束缩放」，不是缩到 0 倍
      const s1 = (em.sre[0] || em.sre[1])
        ? em.sre[0] + r(2) * em.sre[1] : s0;
      const ang = (em.angle[0] + r(3) * em.angle[1]) * Math.PI / 180;
      const spd = em.speed[0] + r(4) * em.speed[1];
      const rot = em.rot[0] + r(5) * em.rot[1];
      /* col 是 **ColorVertex{Main,Sub}**（8 个数：RGBA 基色 + RGBA 随机幅度）。
         注意 CPE 里所有 {Main,Sub} 对都是「Main + rand*Sub」这个约定 ——
         Angle{0,360}、Speed{2,3}、Rotation{-180,371} 全都能对上；
         ColorVertex 同理：**每颗粒子出生随机取一个颜色，终生不变**，
         寿命内的淡入淡出由 AlphaFadeStart/End 负责，不是颜色渐变。
         （以前当成 ColorStart→ColorEnd 逐帧插值：冷気 alpha 0→0.5 会让整团雾
         越飘越黑、空想 的黑雾又自己淡掉，两处都对不上。）
         有颜色时走「贴图当 mask + 纯色底」；纯白基色且无幅度则用原贴图。 */
      const cA = em.col, cB = [em.col[4], em.col[5], em.col[6], em.col[7]];
      const cf = em.cvf || [0, 0, 0, 0, 0, 0, 0, 0];
      /* 只要 rgb 基值/随机幅度/波动幅度里有一项不是 1，就要染色 */
      let colored = [cA[0], cA[1], cA[2], cB[0], cB[1], cB[2], cf[0], cf[1], cf[2]]
        .some(v => Math.abs(v - 1) > 0.004);
      /* 每颗粒子的固定颜色 =
           ColorVertex{Main,Sub}            ← 基值 + 0~Sub 随机（Base 的随机范围）
           ± ColorVertexFluctuation{Main,Sub} ← **波动幅度**（这个字段以前整个没导出）
         冷気/邪気 的 de_ef_cold_P：
           ColorVertex      (1, 1, 1, a=0)
           ColorVertexFluct (0, 0.251, 0.502, a=1)
         → 白里随机偏蓝、且每颗随机透明度(0~1)。只读 ColorVertex 就得到
         "纯白 + 不透明"的 180 颗大云 → 正中下方一团白色过曝（用户反复反馈的）。
         只在 **ColorVertex.Main.a == 0** 的发射器上启用（冷気/邪気 的 de_ef_cold_P：
         alpha 完全由波动给 → 0~1 随机；rgb 向下偏 → 蓝白雾）。
         其它发射器（kiri 0.5、煙 1、tama 1）的 cvf 是默认值/另有语义，
         套上去会把 kiri 的蓝打散成绿（实测 bgc 变 rgb(168,230,114)），所以不动。 */
      /* `de_ef_cold_P`（冷気/邪気）的参数：
           ColorVertex Main(1,1,1, a=0)  Sub(0,0,0, a=1)  → 每颗 alpha 0~1
           Position(0,0)+(0,0)、Angle 0~360、Speed 0.1~1、pivot(64,180)
         以前整组关掉只剩 kiri 的下缘横带 → 用户看到「只有下方有雾」。
         这组才是**往四周扩散**的雾。Main.a=0 不是"关闭"，是"基值 0，
         由 Sub 随机给透明度"；以前做成白爆是因为尺寸又乘了一次
         ScaleRateStart（448px → 1150px）且没乘 pa。 */
      const coldP = cA[3] <= 0.002;
      const cr6 = r(6);
      let pc0 = clamp01(cA[0] + cB[0] * cr6);
      let pc1 = clamp01(cA[1] + cB[1] * cr6);
      let pc2 = clamp01(cA[2] + cB[2] * cr6);
      const pa0 = clamp01(cA[3] + cB[3] * cr6);
      /* cold_P 染上本 prefab 的雾色：冷気青蓝 / 邪気紫蓝。
         纯白 + 加色 + Front 层会整屏过曝（实测纯白 13.4%）；
         染成数据里的雾色后亮度降到 ~0.7，也符合"两个只差颜色"。 */
      if (coldP) {
        colored = true;
        pc0 = mistCol[0]; pc1 = mistCol[1]; pc2 = mistCol[2];
      }
      /* 粒子可以**非等比**缩放：光柱是 cell 32×32 × size(0.2, 8.0)
         → 6.4×256 的细长条。图的缩放必须用同一个 kx/ky，
         否则宽只取到 kx 而背景用 ky 的尺寸，3px 的框里显示的是图集
         左上角一块，光柱/雾团整个看不见（2026-11-09 用户截图）。 */
      /* cold_P 的 ScaleStart(3.5,1.5)/(2.5,1.5) 已经是最终尺寸倍率，
         ScaleRateStart(2.5~3) 是**寿命内的生长倍率**（ScaleStart==ScaleEnd，
         只有 Rate 在变）。以前两者相乘 → 1150px 的云堆在一点 = 白色过曝团。
         其它发射器（煙/雪/tama 已对上游戏）保持原来的乘积读法。 */
      const kx = em.size[0] * (coldP ? 1 : s0) * lay[0];
      const ky = em.size[1] * (coldP ? 1 : s0) * lay[1];
      /* cold_P 的官方 Position 是 Main(0,64)+Sub(0,0) 的**单点**，Angle 是
         0~360 全向。游戏里「整个椭圆面都是起点、向外溢」来自单点持续发射 +
         TablePatternOffset 错开出生帧 + 边长边飘的时间叠加；typetree 里
         并没有 Ellipse/Circle/PositionLayout 这类分布字段。
         以前自编成固定半径 R0 的圆环，于是只看到「中上/中下两个起点」。
         现在用官方 TableSeedParticle 的随机种子把出生点铺满 0~R0 的
         **整个椭圆面**（sqrt 保证面积均匀、ky/kx 给出官方 size 的椭圆比），
         方向仍取官方 Angle，draw 里的 Speed×age 自然把雾往四边外推。 */
      if (coldP) {
        const rr = Math.sqrt(clamp01(r(8)));
        /* 椭圆按**舞台尺寸**铺满（1280×720 的半轴 640/360）。
           以前用官方 pivot 推出的 R0=406 只覆盖中央一圈，而舞台四角距
           中心 734px，粒子根本到不了 —— 用户反馈「左边、左上角、右上角、
           右边几乎看不到动效」。用官方 TableSeedParticle 的面积均匀随机
           铺满整个舞台椭圆，四个边框才都有起点向外溢。 */
        cx += Math.cos(ang) * 640 * rr;
        cy += -Math.sin(ang) * 360 * rr;
      }
      const w = cw * kx, h = ch * ky;
      if (d) {
        d.style.width = `${w}px`;
        d.style.height = `${h}px`;
        /* 尺寸/取格两条分支共用；染色不再用 mask（见 tintedSprite 的注释：
           mask 在某些缩放下没吃到就会画出实心方块），改成预乘好的贴图直接当背景。 */
        d.style.backgroundSize = `${em.w * kx}px ${em.h * ky}px`;
        d.style.backgroundPosition =
          `${-(cell ? cell[0] : 0) * kx}px ${-(cell ? cell[1] : 0) * ky}px`;
        if (colored) {
          const rec = tintedSprite(em.src, [pc0, pc1, pc2]);
          if (rec.url) {
            d.style.backgroundImage = `url(${rec.url})`;
          } else {
            /* 预乘还没算好（冷缓存第一次遇到）：这一颗**先不画**，等算好再挂。
               以前是"先挂原贴图、下一帧再换着色版" —— 两帧颜色差一大截，
               用户看到的就是「上一帧是这个效果、下一帧就变了」的闪（2026-11-11）。
               不画只丢一帧，不会跳色。 */
            d.style.backgroundImage = 'none';
            rec.waiters.push(d);
          }
        } else {
          d.style.backgroundImage = `url(${em.src})`;
        }
        // 旋转/缩放中心在下面按 sprite 的 pivot 写（见 pitems.push 之前）
        // 混合交给组容器（见上），这里不再逐个设 mix-blend-mode
        (blendWrap || host).appendChild(d);
      }
      /* 每颗粒子的**相位**按 TablePatternOffset 错开（`patOff` 就是 pattern
         起始帧，image_loop 是 0,2,4,…254）。
         以前让 128 颗全部同帧出生：整层每 4 秒同步淡入淡出，看起来是一大团
         白色色块在呼吸/翻涌。错开相位后总量恒定，才是原作那种**静止**白雾
         （2026-11-09 用户对比截图：游戏内是静态的画框式白雾）。
         loop 按周期取模循环；一次性特效直接当出生时刻用（attack 系的
         patOff 几乎全 0，仍是同时爆开；冷気是 0,1,2,… 逐颗进场）。 */
      const po = em.patOff && em.patOff[j] != null ? em.patOff[j] : 0;
      const phase = loop ? po % Math.max(1, cycle) : po;
      /* pivot：cell[4]/[5] 是 sprite 内锚点（源像素）。中心 pivot 时
         ox=w/2、oy=h/2 与旧的中心对齐一致；cold 大雾的 pivot=(64,180)
         超出 cell（高128）—— sprite 实际显示在发射点**下方**，
         这就是原作白光落在胸口而不是盖住头的原因。 */
      const pvx = cell ? cell[4] : cw / 2;
      const pvy = cell ? cell[5] : ch / 2;
      /* 旋转/缩放中心必须是 **sprite 的 pivot**（= 发射点所在的那一点），
         不是元素中心。cold_P 的 pivot=(64,180) 落在 cell（128×128）**下方
         52px 之外**：引擎里每颗云绕这个锚点旋转（Rotation 随机 −180~180），
         于是以锚点为圆心、半径 ≈52×缩放(2.5~3.5)=130~180px 排成一圈 ——
         这就是游戏里「中心区域清楚、周围一圈雾在转」的来历。
         以前写死 center，360 颗云全叠在锚点上 → 冷気 正中一坨白团、
         邪気 只剩屏幕下方那条 kiri。pivot 居中的（tama 16,16）行为不变。
         ox/oy 就是"发射点"在元素内的坐标，正好直接当 transform-origin。 */
      /* cold_P 的 Rotation=0、不做绕 pivot 自转，云要以**挂点**为中心，
         才能按 Angle 均匀分布在画面四周。若沿用"发射点 = pivot"的换算，
         pivot(64,180) 在 cell 下方，会让整圈云往下偏 170px，
         结果只剩下方有雾（用户看到的就是这个）。 */
      const ox = coldP ? w / 2 : pvx * kx;
      const oy = coldP ? h / 2 : (ch - pvy) * ky;
      if (d) {
        d.style.transformOrigin = coldP
          ? '50% 50%' : `${pvx * kx}px ${(ch - pvy) * ky}px`;
      }
      pitems.push({
        d, cv, cell, kx, ky, tint: colored ? [pc0, pc1, pc2] : null,
        em, cA, cB, colored, coldP, pc: [pc0, pc1, pc2], pa: pa0,
        cx, cy, w, h, s0, s1, ang, spd, rot, phase,
        ox, oy,
        birth: em.delay,
        cycle, fx: em.fx || [0, 1],
        // 挂点部件的逐帧 RateOpacity（常数或数组，见 build_particles 的 pop）
        pop: em.pop,
      });
    }
  }

  /* 常驻雾不呼吸：all_ef 的 RateOpacity 是 61 帧脉冲（jaki_loop 0.542↔0.897、
     cold_loop 同），loop 型照帧循环就会每 2 秒整层明暗一次 —— 用户说的
     「段落感 / 跳屏感」。游戏录屏里冷気是持续平滑的一层，所以 loop 型取该
     轨道的均值常驻；粒子时钟照常循环，雾仍在流动。hold 型(cold)本来就停在
     峰值帧，保持原样。 */
  const mistOp = (MIST_PREFABS.has(prefab) && isLoopPrefab(prefab)
    && a.parts.length && a.parts[0].k && a.parts[0].k.length)
    ? a.parts[0].k.reduce((s, x) => s + clamp01(x[5] || 0), 0) / a.parts[0].k.length
    : null;
  const fps = a.fps || 30;
  const frameMs = 1000 / fps;
  const totalMs = a.n * frameMs;
  /* seekTo 重放期间 ST.fastForward=true：把时间原点前移一整段，
     一次性特效直接停在末帧、持续型接着循环相位，不再从头入场。
     以前每切一次上一句/下一句都会把光效重播一遍（2026-11-09 反馈）。

     持续型还要再往前**预热一个发射周期**：游戏里冷気/邪気 一出现就是
     "已经飘了一会儿"的稠密状态（剧本里是一条 ShowScreenEffect 挂着不动），
     不是从空场淡入。以前从 0 开始演，前 1~2 秒只有零零几颗，
     看起来就是"弹出来一团"（2026-11-10 用户反馈）。 */
  /* hold 型停在**峰值帧**：从发射器挂点的 RateOpacity 数组里取最大值的帧。
     cold 是第 15 帧（pop=1.0，此时 all_ef=0.751，接近它自己的峰值 0.76）。 */
  let holdPeak = 0;
  if (hold) {
    let best = -1;
    for (const em of emitters) {
      if (!Array.isArray(em.pop)) continue;
      em.pop.forEach((v, i) => { if (v > best) { best = v; holdPeak = i; } });
    }
  }
  let prewarmMs = 0;
  /* 预热只给**粒子时钟**，不能挪动画时间原点。 */
  if (loop || hold) {
    for (const em of emitters) {
      const cyc = Math.round((em.duration || 0) * frameMs);
      if (cyc > prewarmMs) prewarmMs = cyc;
    }
    prewarmMs = Math.min(prewarmMs, 6000);
  }
  const t0 = performance.now() - (ST.fastForward ? totalMs : (loop ? prewarmMs : 0));
  const handle = { host, raf: 0 };
  fxHandles.set(which, handle);

  const draw = ts => {
    if (fxHandles.get(which) !== handle || !host.parentNode) return;
    const elapsedMs = Math.max(0, ts - t0);
    /* 一次性特效播完就撤掉整层。停在末帧是不对的：末帧 RateOpacity 不为 0，
       粒子也停在可见帧，画面会一直挂着白色羽毛/三角形（2026-11-09 用户截图）。
       **状态型（cold）例外**：它播一次后要停在末帧等剧本清除 —— 末帧上
       雾已经衰减到看不见、滤镜还留着，正好是玩家看到的"雾先散、滤镜后散"。 */
    if (!loop && !hold && elapsedMs >= totalMs) {
      fxHandles.delete(which);
      if (screffLive[which] === host) stopScreff(which, 0);
      return;
    }
    const elapsed = elapsedMs / frameMs;
    /* hold 型：部件帧固定停在峰值，不再走 0→1→0 脉冲（不闪）；
       粒子时钟在下面照样循环，所以雾持续向外扩散。 */
    const f = loop ? (Math.floor(elapsed) % a.n)
      : hold ? holdPeak
      : Math.min(Math.floor(elapsed), a.n - 1);
    for (const it of items) {
      const k = it.p.k[f];
      if (!k) continue;
      const sx = Math.abs(k[2]), sy = Math.abs(k[3]);
      const d = it.d;
      /* 逐帧 cell：电磁ウェブ的闪电部件每 2~3 帧换一格图（TableValue 有 13 项），
         以前只取第一帧，整段是一张静止闪电。ck 只在真正会变的部件上出现。 */
      const ci = it.p.ck ? it.p.ck[f] : it.p.c;
      const c = (it.map && it.map.cells[ci]) || it.cell;
      d.style.width = `${(c ? c[2] : 0) * sx}px`;
      d.style.height = `${(c ? c[3] : 0) * sy}px`;
      const t = it.t;
      if (it.tint) {
        /* 「着色贴图」也要按 cell 定位（图集里只取这一格）；不再用 mask */
        d.style.backgroundSize = `${t.w * sx}px ${t.h * sy}px`;
        d.style.backgroundPosition =
          `${-(c ? c[0] : 0) * sx}px ${-(c ? c[1] : 0) * sy}px`;
      } else if (t) {
        if (it.p.pcSrc && ci === it.p.c) {
          /* pcSrc 是导出时**按 cell 裁好**的独立小图（heal 的 obi 只有 16×10），
             直接铺满元素即可。以前用 `cell宽 × sx` 算尺寸，元素宽度和
             backgroundSize 走的是两条路径，实测会出现 2484 vs 1908 的偏差
             → 图被放大 1.3 倍、显示的是其中一块（2026-11-09 审计）。 */
          d.style.backgroundSize = '100% 100%';
          d.style.backgroundPosition = '0px 0px';
        } else {
          d.style.backgroundSize = `${t.w * sx}px ${t.h * sy}px`;
          d.style.backgroundPosition =
            `${-(c ? c[0] : 0) * sx}px ${-(c ? c[1] : 0) * sy}px`;
        }
      }
      // Unity 坐标 y 向上为正；pivot 让部件的第 (px,py) 像素落在 (x,y)
      d.style.transform =
        `translate(${k[0] - (c ? c[4] : 0) * sx}px, ` +
        `${-k[1] - (c ? c[5] : 0) * sy}px) rotate(${k[4]}deg)`;
      /* 逐帧 RateOpacity 原值 × 顶点色 alpha（MUL 部件的单色由 backgroundColor 承担，
         它的 alpha 在 p.pc[0][3] 里）。加色强度由部件级 plus-lighter 决定。 */
      const vca = it.tint && it.vc ? it.vc[3] : 1;
      /* 遮罩没解码完 → 这一帧不画；刚解码完 → 250ms 内淡入（不要一次跳到位） */
      let partOp = mistOp != null ? clamp01(mistOp * vca) : clamp01(k[5] * vca);
      if (d.dataset.maskPending) {
        partOp = 0;
      } else if (d.dataset.maskAt) {
        const a = (performance.now() - num(d.dataset.maskAt, 0)) / 250;
        if (a >= 1) delete d.dataset.maskAt; else partOp *= Math.max(0, a);
      }
      d.style.opacity = String(partOp);
    }
    for (const it of iitems) {
      const hk = it.inst.host[Math.min(f, it.inst.host.length - 1)];
      /* 子动画按 Instance.RateTime 播放（1.0 = 原速、2.0 = 双倍）。
         以前写死 f % sub.n，rate≠1 的那几条（火 00 的 1.5/2.0）节奏是错的。 */
      const rate = it.inst.rate || 1;
      const sf = Math.floor(f * rate) % it.inst.sub.n;
      const k = it.p.k[sf];
      if (!hk || !k) continue;
      const c = it.cell, t = it.t, d = it.d;
      const sx = Math.abs(k[2]) * Math.abs(hk[2]);
      const sy = Math.abs(k[3]) * Math.abs(hk[3]);
      const x = hk[0] + k[0] * hk[2];
      const y = hk[1] + k[1] * hk[3];
      d.style.width = `${(c ? c[2] : 0) * sx}px`;
      d.style.height = `${(c ? c[3] : 0) * sy}px`;
      if (it.tint) {
        d.style.backgroundSize = `${t.w * sx}px ${t.h * sy}px`;
        d.style.backgroundPosition =
          `${-(c ? c[0] : 0) * sx}px ${-(c ? c[1] : 0) * sy}px`;
      } else if (t) {
        if (it.p.pcSrc) {
          /* pcSrc 是**按 cell 裁好**的独立小图（火焰 102×113、光带 128×48）。
             用图集尺寸（t.w=512）当 backgroundSize 会把小图再放大 5 倍，
             元素里只看到左上角一小块 —— 火焰整根几乎看不见。
             这点在宿主部件里已经踩过一次，子 prefab 部件同样要按 100% 铺满。 */
          d.style.backgroundSize = '100% 100%';
          d.style.backgroundPosition = '0px 0px';
        } else {
          d.style.backgroundSize = `${t.w * sx}px ${t.h * sy}px`;
          d.style.backgroundPosition =
            `${-(c ? c[0] : 0) * sx}px ${-(c ? c[1] : 0) * sy}px`;
        }
      }
      d.style.transform =
        `translate(${x - (c ? c[4] : 0) * sx}px, ` +
        `${-y - (c ? c[5] : 0) * sy}px) rotate(${k[4] + hk[4]}deg)`;
      d.style.opacity = String(clamp01(k[5] * hk[5]
        * (it.tint && it.vc ? it.vc[3] : 1)));
    }
    /* 粒子时间轴用**累计时间**，不能用取模后的动画帧：
       image_loop 的动画只有 61 帧，粒子 DurationParticle=120，
       用 f%61 的话 age 永远停在 0~60，全卡在刚出生（alpha=0）的状态。
       `Effect.FrameStart` 的单位是**毫秒**（illumination=15、cold=120、
       image_loop=180），以前当帧用 → image_loop 要等 6 秒才开始撒粒子。 */
    /* canvas 模式：每帧先把画布清空、把原点挪到舞台中心（粒子的 px/py
       是「相对中心、y 向上为正」的坐标，与 DOM 版完全同一套数值）。 */
    for (const cvEl of cvSet) {
      const g = cvEl.getContext('2d');
      g.setTransform(1, 0, 0, 1, 0, 0);
      g.clearRect(0, 0, 1280, 720);
      g.globalCompositeOperation = 'source-over';   // 加色交给画布本身（见创建处）
      g.translate(640, 360);
    }
    for (const it of pitems) {
      const em = it.em;
      /* hold 型：粒子一出现就是"已经跑了一个周期"的稠密状态（预热），
         时钟**继续循环**，雾才会像邪気那样持续往四周扩散；
         冻结在片尾会让粒子全部 age 超限 → 整层消失（旧 bug）。 */
      const pf = still ? (prewarmMs / frameMs)
        : Math.max(0, (elapsedMs - it.fx[0]) * it.fx[1]) / frameMs
          + (hold ? prewarmMs / frameMs : 0);
      let age;
      // 持续型（循环 + hold）都按发射器周期循环粒子
      if (loop || hold) {
        age = ((pf + it.phase) % it.cycle) - it.birth;
        if (age < 0) age += it.cycle;         // 发射器按 duration 循环
      } else {
        /* 一次性：patOff 是**出生时刻**，不取模 —— 冷気 128 颗按 0,1,2,… 逐帧
           进场，以前全 0 = 全部同帧出生，整团白雾一起亮一起灭（闪屏）。 */
        age = pf + it.phase - it.birth;
      }
      if (age < 0 || age >= em.life) {
        if (it.d) it.d.style.opacity = '0';
        continue;
      }
      const t = age / em.life;
      // AlphaFadeStart / End：前段淡入、后段淡出
      const fi = em.fade[0] > 0 ? t / em.fade[0] : 1;
      const fo = em.fade[1] > 0 ? (1 - t) / em.fade[1] : 1;
      /* 挂点部件的 RateOpacity 也要乘进来（数据里有 px）：
         空想四个边线 0.5 / 空想／黒 0.2 / 冷気 是 0→1→0 的淡入淡出。
         数组按**当前动画帧**取（c.k 是逐帧的，不是粒子寿命）。 */
      const pop = Array.isArray(it.pop)
        ? clamp01(it.pop[Math.min(f, it.pop.length - 1)] ?? 1)
        : clamp01(it.pop == null ? 1 : it.pop);
      /* alpha 三件事相乘：AlphaFade 的淡入淡出 × 粒子自己的 ColorVertex.a ×
         挂点部件的 RateOpacity(pop)。**颜色恒定的粒子也必须乘 `pa`** ——
         以前只有"染色"分支乘，纯白粒子（冷気/邪気 的白云、煙 的灰云）
         把 ColorVertex.a（0~1 的随机值）整个丢掉，全部按不透明画 → 白爆。 */
      const alpha = clamp01(Math.min(1, fi, fo) * (it.pa == null ? 1 : it.pa) * pop);
      /* opacity 等 px/py 算完再写：mist 特效要按官方遮罩的椭圆 alpha 逐颗衰减。 */
      /* Speed 沿 Angle 发射 + GravityDirectional 加速（雪/烟/火星的运动全靠它）。
         Angle 的原点在 +X，但**y 轴方向是屏幕系（向下为正）**：煙 的发射器
         Angle=300 起、挂点又放在画面下缘之外，只有把 300° 当成"右上"，
         白烟才会从下方飘满整屏；按数学系(上为正)读成"右下"就全飘出画面
         （2026-11-10 用户对比：游戏是满屏白烟，我们只有左下一点点）。
         GravityDirectional 仍是 Unity 的 y 向上为正（雪 -0.02 下落、光柱 +1.5 上升）。 */
      /* 方向直接用官方 Angle：cold_P 是 0~360 全向，且出生点已按同一个
         角度铺满椭圆面，速度同向就自然是从中心往四边外溢，不需要再
         自编一个「径向」方向去覆盖数据。 */
      const dx = Math.cos(it.ang) * it.spd * age;
      const dy = -Math.sin(it.ang) * it.spd * age;
      const gx = em.grav[0], gy = em.grav[1];
      let px = it.cx + dx + 0.5 * gx * age * age;
      let py = it.cy + dy + 0.5 * gy * age * age;
      /* GravityPointPosition / Power：点重力，把粒子吸向该点。
         attack_water 的发射器 Position.y = -768（在画面下方之外），
         全靠 Power=70 把它们拉回画面中心，少了这一项水花永远看不见
         （2026-11-09 用户截图：第21句「ぱしゃっ」没有蓝白爆散）。 */
      const gpx = em.grav[2], gpy = em.grav[3], gpw = em.grav[4];
      if (gpw) {
        const vx = gpx - it.cx, vy = gpy - it.cy;
        const d = Math.hypot(vx, vy) || 1;
        const a = 0.5 * gpw * age * age;
        px += (vx / d) * a;
        py += (vy / d) * a;
      }
      // ScaleRateStart → ScaleRateEnd 随时间插值。
      // cold_P：起始尺寸已是 ScaleStart，寿命内长到 ×ScaleRateStart（2.5~3），
      // 配合 Angle 方向的位移，就是"雾团一边变大一边往屏幕外扩散"。
      const sc = it.s0 + (it.s1 - it.s0) * t;
      const ratio = it.coldP
        ? 1 + (Math.max(1, it.s0) - 1) * t
        : (it.s0 > 0 ? Math.max(0.02, sc / it.s0) : 1);
      /* 按云**实际覆盖的范围**判定可见度（ratio 是寿命内生长倍率）：
         小云仍被中心挖空、伸到画框区的大云才可见，四个方向都有动效。 */
      const vis = alpha * edgeAt(px, py, it.w * ratio / 2, it.h * ratio / 2);
      if (it.d) it.d.style.opacity = String(vis);
      /* 旋转：个体初始角（Rotation.Main + rand*Sub）恒定。
         以前这里还加了 `RotationFluctuationRateTime × t` —— 那个字段是
         「波动的时间参数」，不是角度，混进角度里等于自造旋转。 */
      if (it.cv) {
        /* canvas：pivot 落在 (px,-py)，绕它旋转/缩放后画这一格。
           与 DOM 版 transform:translate(px-ox,-py-oy) rotate() scale() 等价。 */
        const g = it.cv.getContext('2d');
        const img = it.tint ? tintCanvas(em.src, it.tint) : spriteImage(em.src);
        if (img) {
          const c = it.cell || [0, 0, it.w, it.h, 0, 0];
          g.globalAlpha = vis;
          g.save();
          g.translate(px, -py);
          g.rotate(it.rot * Math.PI / 180);
          g.scale(ratio, ratio);
          /* 与 CSS 版**逐字对应**：元素窗口 = w×h，左上角在 (-ox,-oy)；
             背景图按 em.w*kx × em.h*ky 缩放，左上角是「窗口左上角 +
             backgroundPosition(-cell*k)」，超出窗口的部分裁掉。
             以前只写 -cell*k、漏掉窗口原点 -ox/-oy，整批粒子被推到窗口右下、
             裁得只剩底部一条雾（就是用户说的"全是方块、而且向右飘"）。
             也不能改成按 cell 取源矩形：cell 是图集坐标，em.src 是 256 的裁切版。 */
          g.beginPath();
          g.rect(-it.ox, -it.oy, it.w, it.h);
          g.clip();
          g.drawImage(img,
            -it.ox - c[0] * it.kx, -it.oy - c[1] * it.ky,
            em.w * it.kx, em.h * it.ky);
          g.restore();
        }
        continue;
      }
      it.d.style.transform =
        `translate(${px - it.ox}px, ${-py - it.oy}px) ` +
        `rotate(${it.rot}deg) scale(${ratio})`;
    }
    handle.raf = requestAnimationFrame(draw);
  };
  /* 先**同步**跑一遍：把第一帧的 opacity/transform 在首次上屏之前就写好。
     只排 rAF 的话，浏览器可能先用元素默认值（opacity:1、无变换）画一帧，
     Time=0 的邪気/冷気 就会"整层全亮闪一下"再恢复（2026-11-11 用户反馈）。
     draw 末尾自己会接着排下一帧，这里只是抢在首次绘制之前。 */
  draw(performance.now());
  return true;
}

function screffSpec(name, tex) {
  const dir = /／(左|右|上|下)$/.exec(name);
  const all = /全体/.test(name);
  if (/集中線/.test(name)) {
    return { mode: 'lines', dir: dir ? dir[1] : '', all, tint: null };
  }
  /* haze 兜底全删：这些 Name 都由 SCREFF_FX 走逐帧数据。
     以前 playScreenFx 在重放时跳过一次性特效后会落到这里，画出一片
     CSS 平铺的烟 —— 表现为「切句子才出现，正常播放什么都没有」
     （2026-11-09 用户反馈）。没有可渲染部件就留白，不拿别的图顶替。 */
  /* 攻击/回复/爆発类不再走 CSS 兜底：那几张是拿 ef_hit_ima 平铺的近似，
     画面很违和（2026-11-09 用户：「这些效果看起来都很幽默」）。
     它们现在由 SCREFF_FX + playScreenFx 按自己的逐帧数据播，
     没有可渲染部件时留白，不用别的素材顶替。 */
  return null;
}

function showScreenEffect(m, isBack) {
  const which = isBack ? 'back' : 'front';
  const nm0 = String(m.Name || '');
  /* 同一层已经挂着**同一个 prefab** 就直接沿用：不管这次是重放恢复
     还是重新执行到这条指令，都不要撤掉再建一遍。
     以前 stopScreff 先把层删掉，导致每切一次上一句/下一句（__testSeek
     都会重新执行该句）烟都要重新加载、重新淡入（2026-11-09 反馈）。 */
  const p0 = SCREFF_FX[nm0];
  const live0 = screffLive[which];
  if (nm0 && p0 && live0 && live0.parentNode &&
      live0.dataset.fx === p0) return;
  const nm = nm0;
  /* Name 为空 = **清除**（全站 10055 条），这条是对的：
     char_204 第 1 段里成对出现 —— 211 开启「集中線」、219 空 Name 关掉；
     338 再开、381 再关。曾经误判成"无名特效"并给它画了速度线，
     结果所有场景都被斜线糊住（2026-11-09 用户反馈）。
     清除必须在"换层交叠"之前单独处理：否则 stopScreff 被调两次，第二次
     会把正在淡出的旧层也删掉，反而清出一帧空画面。 */
  if (!nm) { stopScreff(which, ST.fastForward ? 0 : 120); return; }
  /* `Time` 是剧本给的淡入秒数，0 = 立即就位（全站 93% 的指令都是 0）。
     以前用 Math.max(..., 0.12) 强制最小淡入，把所有 Time=0 的常驻特效
     都做成"先空一帧再淡进来"，切句时就是一次可见闪屏（2026-11-10 用户反馈）。 */
  /* 冷気/邪気这一批视觉状态在游戏里是**切句瞬间一起提交**的；播放器按各自
     Time 逐条淡入，就会在句中留下「一个淡一个浓」的台阶（用户指出 jaki415
     f70 2.80s 淡 / f72 2.88s 浓）。这三个 prefab 同帧瞬时就位，背景染色也已由
     syncBatchMul 同步到同一帧；交叠淡出仍由下面的 cross 保留。 */
  const fadeIn = MIST_PREFABS.has(SCREFF_FX[nm] || '')
    ? 0 : Math.max(num(m.Time, 0), 0);
  /* 同层换特效时旧层**不能啪地消失**：剧本 `Time` 是新层的淡入秒数，旧层
     瞬间删掉就会留出整整一段空画面 —— char_415 p3#36 的
     「光る／紫／全体」(midx 375) → 「邪気」(midx 387) 就是这样闪的。
     让旧层在新层淡入期间交叠淡出，画面始终有一层在；游戏里这两条本来
     就是同一个连续演出的渐变，不是删掉重放。 */
  const cross = ST.fastForward ? 0
    : Math.min(1200, Math.max(240, Math.round(fadeIn * 1000)));
  stopScreff(which, cross);      // 同层永远只留一个 live，旧层本体留着淡出
  const A = window.__ADVFX || {};
  const tex = A.tex || {};
  /* 优先走包里的逐帧数据（da_/dc_adv_effect_*），按帧摆部件，不做任何近似。
     没有可渲染部件的（粒子型）返回 false，落到下面的素材实现。 */
  const prefab = SCREFF_FX[nm];
  if (prefab && playScreenFx(which, prefab, m, fadeIn)) return;
  const spec = screffSpec(nm, tex);
  /* 映射不到对应素材的 Name：不画。上面 stopScreff 已经撤掉同层旧特效，
     拿别的素材顶替等于改剧情（2026-11-09 用户要求）。 */
  if (!spec) return;
  const host = document.createElement('div');
  host.className = 'screff';
  /* 同 playScreenFx：重放恢复 + 剧本 Time=0 都直接就位，不演淡入。 */
  if (ST.fastForward || fadeIn <= 0) {
    host.style.opacity = 1;
  } else {
    host.style.opacity = 0;
    host.style.transition = `opacity ${fadeIn}s`;
  }

  if (spec.mode === 'lines') {
    /* 「集中線」：**形态**是从一点向外放射的线条（光芒四射），
       但**动态**不是整体放大/爆发 —— 用户 2026-11-09 明确纠正过：
       "游戏内是来回交替隐藏一部分线条做成的动效，你现在做的是以立绘为中心
        向外不断发射光线，太违和，而且太靠近立绘"。

       看数据就明白了：`da_adv_effect_concentration line_up` 只有一段
       8 帧 @30fps 的循环，逐帧唯一变化的是 part_1 的 Scaling X：
       **2.8 ↔ -2.8**（水平镜像来回），也就是线条在**原地翻面** ——
       视觉上就是一部分线隐去、另一部分亮起。所以这里按
       "多条三角射线 + 各条错开相位的镜像翻转" 来做，整体不缩放、不位移。

       锚点用指令自带的 PosX/PosY（全站 99% 是 640,360 = 屏幕正中），
       **不是立绘位置** —— 以前跟着立绘走，光就贴在人身上了。 */
    /* 用户确认过两张"对"的效果图（18:38:43 / 19:34:49），共同点是：
       **整张 ima_line 放射细线图铺满画面**，不是拿三棱贴图拼三角锥
       （三角锥被否过两次）。所以这里回到那张图。
       动态按数据来：8 帧 @30fps 循环里线条是"一部分隐去、另一部分亮起"，
       用**两层互补扇形遮罩交替明暗**实现（同一瞬间一半扇区亮、一半暗，来回交替），
       整体不缩放、不位移，不会出现"往外发射"的违和感。
       ⚠️ 必须保留 .screff 的 mix-blend-mode:screen —— 这张图是半透明白线，
       normal 混合下会被明亮背景吃掉（这就是我上次误判"看不见"的原因）。 */
    const src = tex.lineWide;
    const cx = num(m.PosX, 640);
    const cy = num(m.PosY, 360);
    if (src) {
      for (let k = 0; k < 2; k++) {
        const layer = document.createElement('i');
        layer.className = 'sln';
        /* 同一张图**叠两层**（层间用 screen 合成），而不是继续抬 alpha：
           原图线的 alpha 从中心 5 一路升到边缘 145，中间那段本来就淡，
           游戏里是靠加色叠加让它亮起来的。叠两层后不透明度变成 1-(1-a)²，
           中间段（a≈0.2）从 20% 提到 36%，边缘接近实心，
           而**曲线的单调性不变** → "越靠中心越透明"仍然保留。
           这样就不用再动导出参数、也不用编新系数。 */
        /* 同一张图**叠三层** + 层间 screen 合成，而不是抬高图片的 alpha：
           叠加后不透明度 = 1-(1-a)^3（a=0.16 → 41%，a=0.02 → 6%），
           中间段够亮，而 a=0 仍是 0 —— 尖端保持渐隐，不会被"切平"。
           这是唯一能同时满足"看得见"和"末端渐变到透明"的做法。 */
        layer.style.backgroundImage =
          `url(${src.src}), url(${src.src}), url(${src.src})`;
        layer.style.backgroundBlendMode = 'screen';
        /* **拉伸铺满**（100% 100%），不要用 auto 等比：
           图是 1024²，等比放大到 210% 后那圈线（半径 0.7R–1.0R）在垂直方向上
           整段跑到 720 的画面外，只剩左右和四角有一点点 —— 这就是"只有外围
           能看到光线"的真正原因（不是亮度，是几何位置）。
           拉成 16:9 后，空洞变成椭圆（水平 192 / 垂直 108），线正好铺满四周。 */
        layer.style.backgroundSize = '100% 100%';
        layer.style.backgroundPosition = 'center';
        layer.style.backgroundRepeat = 'no-repeat';
        layer.style.filter = 'contrast(1.15)';
        // 两层扇形互补：k=0 亮 0–4.5°，k=1 亮 4.5–9°；相位差半周期 → 交替
        const mask = `repeating-conic-gradient(from ${k * 4.5}deg at 50% 50%,` +
          ' #000 0deg 4.5deg, transparent 4.5deg 9deg)';
        layer.style.maskImage = mask;
        layer.style.webkitMaskImage = mask;
        layer.style.animationDelay = `${-k * 0.1335}s`;
        host.appendChild(layer);
      }
      // 锚点跟 PosX/PosY（屏幕坐标，99% 是正中心）
      host.style.transform = `translate(${cx - 640}px, ${cy - 360}px)`;
    } else {
      host.style.background = 'repeating-conic-gradient(from 0deg at 50% 50%,' +
        'rgba(255,255,255,.85) 0deg .6deg, rgba(255,255,255,0) .6deg 3deg)';
      const m1 = 'radial-gradient(circle at 50% 50%, transparent 28%, #000 52%)';
      host.style.maskImage = m1;
      host.style.webkitMaskImage = m1;
    }
    /* 不覆盖 mix-blend-mode：.screff 的 screen 是这张半透明白线图能看见的前提
       （normal 时线会被明亮背景吞掉，我上次就是在这里误判"图没用"的）。 */
    // 方向变体：只留一半画面（集中線／左 就是从左侧压过来）
    const d = spec.dir;
    if (d === '左') host.style.clipPath = 'inset(0 50% 0 0)';
    else if (d === '右') host.style.clipPath = 'inset(0 0 0 50%)';
    else if (d === '上') host.style.clipPath = 'inset(0 0 50% 0)';
    else if (d === '下') host.style.clipPath = 'inset(50% 0 0 0)';
    host.classList.add('scr-lines');
  } else if (spec.mode === 'sparkle') {
    /* 撒一把柔边圆斑：位置/大小/色相/节奏都错开，才像游戏里那种"漫天光斑"。
       平铺一张圆斑会排成整齐的网格，一眼就假。 */
    const t = tex.illum1 || tex.disc;
    const n = spec.count || 12;
    /* 全屏柔光：游戏里キラキラ不是"只有几个光斑"，整个画面会同时被提亮、
       带上暖色泛光（对比用户给的截图：天空更白、沙滩更亮、整体对比度下降）。
       只画光斑不加这层，永远是"贴了几张圆片"的感觉。 */
    const wash = document.createElement('i');
    wash.className = 'spk-wash';
    host.appendChild(wash);
    for (let i = 0; i < n; i++) {
      const s = document.createElement('i');
      s.className = 'spk';
      const size = 90 + (i * 37) % 150;
      const hue = (i * 47) % 360;
      s.style.left = `${(i * 137 + 40) % 1160}px`;
      s.style.top = `${(i * 211 + 30) % 650}px`;
      s.style.width = `${size}px`;
      s.style.height = `${size}px`;
      if (t) {
        /* 贴图是**灰度**圆斑（ima_illumination_01 原图就是灰白），
           单靠 hue-rotate 是染不上的（灰度无色相）。必须再叠一层纯色渐变、
           用 screen 混合，才出得来粉/蓝/绿的彩色光斑。 */
        s.style.backgroundImage =
          `url(${t.src}), linear-gradient(hsl(${hue} 95% 72%), hsl(${hue} 95% 72%))`;
        s.style.backgroundBlendMode = 'screen';
        s.style.backgroundSize = '100% 100%, 100% 100%';
        s.style.backgroundRepeat = 'no-repeat, no-repeat';
      } else {
        s.style.background = `radial-gradient(circle, hsl(${hue} 90% 75%), transparent 70%)`;
      }
      s.style.animationDelay = `${-(i * 0.23).toFixed(2)}s`;
      s.style.animationDuration = `${(2.2 + (i % 5) * 0.45).toFixed(2)}s`;
      host.appendChild(s);
    }
  } else if (spec.mode === 'glow') {
    const t = tex[spec.tex] || tex.illum2;
    const size = spec.all ? 1500 : (spec.mode === 'sparkle' ? 260 : 900);
    /* 两层背景：上层是星芒/光斑贴图，下层是**径向渐变**的颜色层。
       以前把颜色直接刷成 backgroundColor，结果整个矩形被染满（"光る／赤／全体"
       变成一块红色蒙版），而光应该是中心浓、边缘透明的。 */
    const col = spec.tint
      || (spec.all ? 'rgba(255,252,235,.55)' : 'rgba(255,255,240,.72)');
    const img = t ? `url(${t.src})` : 'linear-gradient(transparent,transparent)';
    host.style.backgroundImage = `${img}, radial-gradient(circle at 50% 50%, ${col}, transparent ${spec.all ? 72 : 58}%)`;
    host.style.backgroundSize = `${size}px ${size}px, 100% 100%`;
    host.style.backgroundPosition = 'center, center';
    host.style.backgroundRepeat = (spec.mode === 'sparkle' ? 'repeat' : 'no-repeat') + ', no-repeat';
    host.classList.add('scr-glow');
  } else if (spec.mode === 'heal') {
    /* 回復：defo_effect 里的放射光环（ring）+ 一层绿色径向光。
       原作里治疗是"从脚下升起的光环"，所以元素底部对齐、向上漂。 */
    const t = spec.tex ? tex[spec.tex] : null;
    const col = spec.tint || 'rgba(150,255,190,.72)';
    if (t) {
      host.style.backgroundImage =
        `url(${t.src}), radial-gradient(circle at 50% 72%, ${col}, transparent 68%)`;
      host.style.backgroundSize = `auto ${spec.all ? 105 : 62}%, 100% 100%`;
      host.style.backgroundPosition = `center ${spec.all ? 50 : 78}%, center`;
      host.style.backgroundRepeat = 'no-repeat, no-repeat';
    } else {
      host.style.background = `radial-gradient(circle at 50% 78%,${col},transparent ${spec.all ? 70 : 52}%)`;
    }
    host.style.mixBlendMode = 'screen';
    host.classList.add('scr-heal');
  } else if (spec.mode === 'haze') {
    const t = spec.tex ? tex[spec.tex] : null;
    if (t && spec.tile) {
      /* 雪 / 蝶 / 音符：素材是单个小图，**平铺**才像"漫天飘"，
         配 scr-haze 的缓慢漂移动画。 */
      host.style.backgroundImage = `url(${t.src})`;
      host.style.backgroundSize = `${Math.round(t.w * 1.1)}px ${Math.round(t.h * 1.1)}px`;
      host.style.backgroundRepeat = 'repeat';
    } else if (t) {
      // 煙 / 冷気：一整团雾，居中铺开
      host.style.backgroundImage =
        `url(${t.src}), radial-gradient(circle at 50% 58%,${spec.tint || 'rgba(200,220,255,.4)'},transparent 74%)`;
      host.style.backgroundSize = 'auto 92%, 100% 100%';
      host.style.backgroundPosition = 'center, center';
      host.style.backgroundRepeat = 'no-repeat, no-repeat';
    } else {
      host.style.background = `radial-gradient(circle at 50% ${spec.all ? 50 : 62}%,${spec.tint || 'rgba(200,220,255,.45)'},transparent 72%)`;
    }
    host.classList.add('scr-haze');
  } else {
    /* 爆発 / 打撃：真素材（爆炸烟团 / 白色刀光）+ 一层径向色晕。
       贴图本身是白色的，颜色全靠下面那层渐变换。 */
    const t = spec.tex ? tex[spec.tex] : null;
    const col = spec.tint || 'rgba(255,220,150,.85)';
    if (t) {
      host.style.backgroundImage =
        `url(${t.src}), radial-gradient(circle at 50% 50%, ${col}, transparent ${spec.big ? 80 : 62}%)`;
      host.style.backgroundSize = `auto ${spec.big ? 64 : 46}%, 100% 100%`;
      host.style.backgroundPosition = 'center, center';
      host.style.backgroundRepeat = 'no-repeat, no-repeat';
      /* 爆炸的白烟团用 screen 叠加：直接盖上去会糊住角色（实测一整块白），
         叠加才能既看到爆点又不挡人。 */
      host.style.mixBlendMode = 'screen';
      // 不能改 opacity：淡入是 JS 写的内联 opacity，改这里会被覆盖
      host.style.filter = 'brightness(.85)';
      host.classList.add('scr-burst');
    } else {
      host.style.background = `radial-gradient(circle at 50% 50%,${col},transparent ${spec.big ? 78 : 58}%)`;
      host.classList.add('scr-burst');
    }
  }
  $(SCREFF_LAYER[which]).appendChild(host);
  screffLive[which] = host;
  /* 与 playScreenFx 一样：append 后先把 opacity:0 落成计算值，否则浏览器把
     "0 → 1" 当成同一次样式计算，直接跳到 1 —— 整层一帧亮起就是闪。
     下面仍用 setTimeout（后台标签页 rAF 会被节流），这里只补一次强制布局。 */
  if (!ST.fastForward && fadeIn > 0) void host.offsetWidth;
  /* 用 setTimeout 而不是 rAF 触发淡入：rAF 在后台标签页/无焦点窗口里会被节流
     甚至完全不调，元素就永远停在 opacity:0（表现为"特效没出现"）。
     fastForward（跳转重放）时上面已经直接就位，不再排队。 */
  if (!ST.fastForward) {
    setTimeout(() => { if (screffLive[which] === host) host.style.opacity = 1; }, 20);
  }
  /* 一次性特效（攻击/爆発）：播完自己收掉，不等清除指令 —— 数据里这类
     常常没有对应的空名清除，不收就会一直挂在画面中心。 */
  if (spec.once) {
    setTimeout(() => {
      if (screffLive[which] === host) stopScreff(which, 220);
    }, spec.once);
  }
}

/* ================= 文字窗口 ================= */
/* Unity/TMP 富文本：<sprite=0> 之类是「行内图标」（SpriteAsset 图集里的第 N 张）。
   网页端没有对应图集，直接剥掉，否则会把标签原文当成剧情字显示出来。
   但 <sprite=0> 现在**有素材了**：advfx.js 的 msgspr 是游戏里那个粉色心形
   （bundle_font_66_heart_03 的 glyph 0），全站 66884 处 sprite 标签全是 index 0。
   以前连它一起剥掉 → 台词里「……❤❤❤」的心就没了（2026-11-09 用户截图对比）。 */
const RICH_TAG = new RegExp('</?(?:sprite|color|size|material|font|b|i|u|s|ruby|quad|' +
  'link|mark|style|align|cspace|mspace|indent|pos|space|alpha|voffset|' +
  'lowercase|uppercase|smallcaps|nobr|page)(?:=[^<>]*)?>', 'gi');
const SPRITE_TAG = /<sprite=(\d+)>/gi;
function cleanText(s) { return String(s ?? '').replace(RICH_TAG, ''); }
/* 一句台词的最终输出：先查当前语言译文，查不到就用日文原文（i18n 的核心策略）。
   field 将来若要显示别名字段（如 Message_en）可以复用同一个出口。 */
function lineText(m, field) { return cleanText(L10N.msg(m, field)); }
/** 正文用：保留 <sprite=N>（要画成图标），其余富文本标签照旧剥掉。 */
function lineRich(m, field) { return String(L10N.msg(m, field) ?? ''); }
/** 行内图标素材地址；没装「剧情演出特效」时为 null（那就只显示文字）。 */
function spriteIconSrc() {
  const A = window.__ADVFX;
  return (A && A.msgspr && A.msgspr.src) ? A.msgspr.src : '';
}
/** 台词 → [{t:'txt',v:'…'} | {t:'spr',i:0}]，文本段已经剥掉其它富文本标签。 */
function msgParts(s) {
  const txt = String(s ?? '');
  const out = [];
  let last = 0, m;
  SPRITE_TAG.lastIndex = 0;
  while ((m = SPRITE_TAG.exec(txt))) {
    if (m.index > last) {
      const seg = cleanText(txt.slice(last, m.index));
      if (seg) out.push({ t: 'txt', v: seg });
    }
    out.push({ t: 'spr', i: +m[1] });
    last = SPRITE_TAG.lastIndex;
  }
  const tail = cleanText(txt.slice(last));
  if (tail) out.push({ t: 'txt', v: tail });
  return out;
}
function makeSpriteIcon() {
  const src = spriteIconSrc();
  if (!src) return null;
  const i = document.createElement('i');
  i.className = 'mspr';
  i.style.backgroundImage = `url(${src})`;
  return i;
}
/** 一次性把整句画进 #msgText（打字机结束、跳句、切语言都走这里）。 */
function renderMsg(el, text) {
  el.textContent = '';
  for (const p of msgParts(text)) {
    if (p.t === 'spr') {
      const ic = makeSpriteIcon();
      if (ic) el.appendChild(ic);
    } else {
      el.appendChild(document.createTextNode(p.v));
    }
  }
}

/* ================= 话者头像 =================
 * 头像素材是 web/media/img/avatar/<角色id>.png，和名条/对话框是两套坐标：
 *   名条本身可以左/中/右对齐，还有 nameX/nameY 位移，所以头像的位置只能按
 *   #msgName 的实际布局盒算（offsetLeft/offsetTop），不能写死在 CSS 里。
 * 角色名 → 头像 id 的解析顺序：
 *   1. 当前说话人的立绘：立绘图片 key 是 stand_<角色编号>_...，头像直接用这个编号
 *      （和 stand.html 的取法一致，不再依赖话者名/GroupId 映射）
 *   2. 画外音/没有立绘时，才退回本篇主卡 S.char（仍要求名字对得上）
 *   都不中 → 首字色牌（可以在设置里关掉）。
 * PNG 的底色是画在图里的，CSS 改不了；「自动抠底」用画布从边缘泛洪，
 * 把和背景同色的区域挖成透明，再垫上用户选的色调。 */
const AV_POS_LIST = ['left', 'right', 'box-tl', 'box-tr', 'box-bl', 'box-br'];
const AV_SHAPE_LIST = ['circle', 'rounded', 'square'];
const AV_RING_LIST = ['gold', 'goldwide', 'dark', 'none'];
const AV_TONE_LIST = ['dialog', 'sky', 'aurora', 'pearl', 'blush', 'jade', 'emerald', 'danxia', 'custom'];
/* 多形态角色分两类：
 * A. 有「常服 raw + 变身 padded」两套（如 36 / 036）：
 *    - 常服立绘 → daily
 *    - 变身 padded 立绘 → c-panel 170
 *    - 純愛 CG → daily
 *    - 陵辱 CG → c-panel 170
 * B. 只有「带前导 0」的服装变身组（如 078 / 0274）：
 *    - 普通立绘 → c-panel 170
 *    - 純愛 CG → battle
 *    - 陵辱 CG → c-panel 170
 * 名单由 standmap 的 padded-only 编号生成，避免以后新增形态时漏掉。
 * 优先读 regen_avatarmap() 写出的 __AVATARMAP.paddedOnly（它直接从 standmap
 * 的原始编号算，剧情自动更新后重建即可）；下面的长串只是旧数据的兜底。 */
const AV_ALWAYS_PADDED_IDS = (window.__AVATARMAP && Array.isArray(window.__AVATARMAP.paddedOnly))
  ? window.__AVATARMAP.paddedOnly.map(Number)
  : '69,72,78,80,82,93,95,96,118,119,121,122,126,127,128,131,132,134,135,137,138,139,141,142,151,163,164,167,168,169,172,174,177,178,179,183,184,185,186,187,189,192,200,201,202,204,205,207,208,213,214,215,216,217,219,220,225,226,230,232,235,237,238,239,245,247,248,249,250,251,254,255,258,259,260,261,264,266,267,268,271,272,273,274,275,278,279,280,284,285,286,287,289,290,292,295,297,298,299,300,303,304,305,309,311,312,313,314,315,316,318,319,320,321,328,329,331,332,335,336,340,341,342,345,346,349,350,351,353,355,356,358,359,361,362,366,367,368,369,374,375,376,381,382,383,384,386,387,390,391,392,405,406,407,408,409,411,412,414,415,416'.split(',').map(Number);
const AV_ALWAYS_PADDED_SET = new Set(AV_ALWAYS_PADDED_IDS);
// 385 张 c-panel 数字头像（170×170）在 imgmap 的 avatar 里是**纯数字 key**。
// 注意不能用 IMGX2 当判据：那是可选的超分覆盖层，「提高CG画质」没跑过的机器上
// 它是空的 —— 那样多形态角色（36/036 这类）会全部退回 d/b，cpanel 永远用不上
// （2026-11-17 审计）。三层映射任一登记过就算有。
const AV_CPANEL_IDS = new Set(
  [IMGMAP, IMGBASE, IMGX2]
    .reduce((keys, m) => keys.concat(Object.keys((m && m.avatar) || {})), [])
    .filter(k => /^\d+$/.test(k) && Number(k) >= 1 && Number(k) <= 416)
    .map(Number)
);
const AV_FORM_RULES = Object.create(null);
// 没有 c-panel 的 padded-only 角色（目前只有空号 364）保留旧兜底规则。
for (const id of AV_ALWAYS_PADDED_IDS) {
  AV_FORM_RULES[id] = { base: 'daily', pure: 'battle', violation: 'daily' };
}
for (const id of AV_CPANEL_IDS) {
  AV_FORM_RULES[id] = AV_ALWAYS_PADDED_SET.has(id)
    ? { base: 'cpanel', pure: 'battle', violation: 'cpanel' }
    : { base: '', pure: 'daily', violation: 'cpanel', battle: 'cpanel' };
}
/* 「背景颜色」预设 = 头像**底板**，只从头像 PNG 的透明区域透出来（官方 d/b/n/e
 * 四周约 55% 是透明留白，c-panel 只有羽化边缘透色）。所以取值必须够亮、够有
 * 区分度 —— 早先给过一组近黑色（最亮通道 42/255），跟「原图背景」的
 * rgb(10,14,22) 在 54px 上肉眼分不出来，用户反馈「只有原图和自定义能改成功」。
 *
 * 现在改成对角渐变（aurora 是三段），取色思路参照近几代手机壳厂爱用的
 * 渐变色系：冷色系（晴空/极光/湖青/翡翠）、暖色系（落日橙/樱粉）、中性（珍珠白）。
 * 名字只写颜色本身，不挂任何品牌名和机型，换机器也不用改。
 * 值 = 渐变 stop 数组，第一项同时用作单色兜底（--avTintColor / 色块初值）。 */
const AV_TONES = {
  sky:     ['#6fc3f0', '#4fc3c0'],            // 晴空：天蓝 → 青
  aurora:  ['#8b6cf0', '#4fa9e0', '#5fd6a8'], // 极光：紫 → 蓝 → 青绿
  pearl:   ['#f4ede2', '#d8cbb8'],            // 珍珠白：米白 → 香槟
  blush:   ['#f6a8c4', '#c887d8'],            // 樱粉：粉 → 淡紫
  jade:    ['#4fbfae', '#1f6f8f'],            // 湖青：青绿 → 深湖蓝
  emerald: ['#2f8f68', '#123f38'],            // 翡翠：翠绿 → 墨绿
  danxia:  ['#e8a13a', '#c0441f'],            // 落日橙：橙 → 赤
};
/** 渐变角度：左上亮 → 右下深，正好和 #msgAvatar::after 的高光同向 */
const AV_TONE_ANGLE = '160deg';
/** #rrggbb 校验，非法时用兜底色 */
function avHex(v, dflt) {
  return (typeof v === 'string' && /^#[0-9a-f]{6}$/i.test(v)) ? v.toLowerCase() : dflt;
}
const AV_ID_CACHE = new Map();
let avLoadToken = 0, avSwapTimer = 0;
ST.lastAvId = null;

function avNorm(s) {
  // 话者常写简称/平假名（はーたん），立绘 GroupId 却是全名/片假名（メイドハータン）。
  // 统一转平假名再比较，避免「はーたん」误落到别的角色（如 253 閃忍ハータン）。
  return String(s == null ? '' : s)
    .replace(/[\u30a1-\u30f6]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0x60))
    .replace(/[\s\u3000・·･\-—–_,，.。、!！?？:：;；/／「」『』（）()［］\[\]【】<>《》]/g, '')
    .toLowerCase();
}
/** 名字相似度：台词里常用简称，立绘 GroupId / 卡面名是全名，所以先看包含关系 */
function avScore(full, name) {
  if (!full || !name) return 0;
  if (full === name) return 1000;
  if (full.indexOf(name) >= 0) {
    return 520 + Math.min(name.length, full.length) * 20 - full.length;
  }
  if (name.indexOf(full) >= 0) {
    return 470 + full.length * 20 - name.length;
  }
  const c = commonSub(full, name);
  return c >= 2 ? c * 24 : 0;
}
function avValid(id) {
  id = String(id == null ? '' : id);
  // 官方头像的 key 是 d036 / b036 / n4001 / e5001；
  // 旧 cpanel 头像是纯数字 36。两种都要放行。
  if (!/^\d+$/.test(id) && !/^[dbne]\d+$/i.test(id)) return false;
  if (!window.ESC || !ESC.media || typeof ESC.media.has !== 'function') return true;
  return ESC.media.has('avatar', id) !== false;
}
/** 立绘编号是不是这位话者本人。
 *  立绘组名和话者名常常是**完全不同的写法**：中文全名「王衣衣」vs 话者「イーイー」、
 *  「閃忍カズハ」vs「和葉」，字面比不出来就直接没头像、立绘还被压暗
 *  （2026-11-20 用户反馈：活动剧情 第99话 第16段 伊伊 有立绘没头像）。
 *  这里改用**编号级证据**：__AVNAMES.gid 里属于同一个立绘编号的其它组名
 *  只要末尾就是这位话者名，就说明这个编号就是这个角色（生成表里「運命のイーイー」也是 087）。
 *  只认「组名以话者名结尾」一个方向：「アカリの母」不会被当成「アカリ」的立绘。 */
let AV_IDNAMES = null;
function avIdNames(id) {
  if (!AV_IDNAMES) {
    AV_IDNAMES = new Map();
    const gid = (window.__AVNAMES || {}).gid || {};
    for (const k in gid) {
      if (gid[k] == null) continue;
      const sid = String(Number(gid[k]));
      if (!AV_IDNAMES.has(sid)) AV_IDNAMES.set(sid, []);
      AV_IDNAMES.get(sid).push(avNorm(k));
    }
  }
  return AV_IDNAMES.get(String(Number(id))) || null;
}
const AV_NAME_ID_CACHE = new Map();
function avIdIsName(id, raw) {
  const nm = avNorm(raw);
  const sid = String(Number(id));
  if (!nm || !sid || sid === 'NaN') return false;
  const key = sid + '|' + nm;
  if (AV_NAME_ID_CACHE.has(key)) return AV_NAME_ID_CACHE.get(key);
  let hit = false;
  /* 话者名必须落在组名**末尾**：组名都是「形态前缀 + 名字」，
     放宽成任意位置会把「ビートフーマン・ツクモ」认成族名「フーマン」。 */
  for (const g of (avIdNames(sid) || [])) {
    if (!g) continue;
    const at = g.lastIndexOf(nm);
    if (at >= 0 && at + nm.length === g.length) { hit = true; break; }
  }
  AV_NAME_ID_CACHE.set(key, hit);
  return hit;
}
/** 立绘元素对应的角色编号（stand_087_xxx → 087） */
function avStandNum(el) {
  if (!el || !el.dataset) return '';
  const m = /^(?:stand|char)_(\d+)_/i.exec(String(el.dataset.stId || ''));
  return m ? m[1] : '';
}
/** 组名是不是这位话者本人（本名 / 简称 / 形态名都算）。
 *
 *  沿用旧的「互相包含」判定：斗羽 ⊂ 斗羽大洋、学生ランス ⊃ ランス、
 *  キリカ ⊂ 報生キリカ水着、双葉 ⊂ 幻ノ川双葉反転 —— 这些是同一个人的
 *  另一套衣服/形态，头像应当照常显示。
 *
 *  **只额外排除「影子 / 分身」**：名字夹在组名中间、组名又是「…影 / …分身」
 *  这类复制体时，那张立绘不是说话人本人 —— 真トキサダ 的独白顶了白トキサダ
 *  （n4079）的头像（2026-11-24 用户反馈，ビヨンドワールド・ダイビング 第2段第102句）。
 *  影子/分身说话时名字本身就是完整组名（戦部トキサダ影 / 星分身），仍能正常匹配。 */
function avGroupIsExact(gid, raw) {
  const g0 = String(gid == null ? '' : gid).trim();
  const g = avNorm(g0);
  const nm = avNorm(raw);
  if (!g || !nm) return false;
  if (!(g === nm || g.indexOf(nm) >= 0 || nm.indexOf(g) >= 0)) return false;
  if (/影|分身|コピー|複製|クローン/.test(g0)) {
    /* 影子/分身：本名要正好是组名的开头/结尾（戦部トキサダ影 不行 =
       另一个复制体），或者组名本身就是话者名的一部分
       （话者「マヤエル＆怠惰魔影」对着「怠惰魔影」的立绘 —— 同一个人在场）。 */
    return g === nm || g.startsWith(nm) || g.endsWith(nm)
      || nm.startsWith(g) || nm.endsWith(g);
  }
  return true;
}
/** 当前说话人的立绘：优先取唯一亮着的那张（autoTalk 已经把其他人压暗）；
 *  多张同时亮时，再按名字挑。 */
function avStandFor(raw) {
  const nm = avNorm(raw);
  const lit = [];
  if (ST.stands && ST.stands.size) {
    ST.stands.forEach(el => { if (!el.classList.contains('dim')) lit.push(el); });
  }
  if (lit.length === 1) {
    /* 画面只有一张立绘时，也必须是当前话者的立绘。
       例如「时贞」说话、画面上却是エスカ的立绘：立绘存在不代表
       头像属于时贞，名字对不上就返回 null，宁可不显示头像。
       组名写法不同（王衣衣 / イーイー）时走编号级确认，仍是同一个人。 */
    const el = lit[0];
    const gid = avNorm(el.dataset.gid || '');
    if (nm && gid && avGroupIsExact(el.dataset.gid, raw) && avScore(gid, nm) >= 500) return el;
    if (nm && avIdIsName(avStandNum(el), raw)) return el;
    return null;
  }
  if (nm && lit.length) {
    let best = null, bestScore = 0;
    lit.forEach(el => {
      const gid = avNorm(el.dataset.gid || '');
      if (!gid || !avGroupIsExact(el.dataset.gid, raw)) return;
      const s = avScore(gid, nm);
      if (s > bestScore) { bestScore = s; best = el; }
    });
    if (best && bestScore >= 500) return best;
    /* 字面对不上时，只接受**唯一**一张能按编号确认是这位话者的立绘：
       两张以上都能确认说明判断不可靠，宁可不显示。 */
    let uniq = null, dup = false;
    lit.forEach(el => {
      if (!avIdIsName(avStandNum(el), raw)) return;
      if (uniq) dup = true; else uniq = el;
    });
    if (uniq && !dup) return uniq;
  }
  return null;
}
/** 当前 CG 的剧情类型。官方 CG key 用 Shift-JIS hex 编了「純愛 / 陵辱」：
 *   83438378_303738_8F8388A4_... = 純愛
 *   83438378_303738_97CB904A_... = 陵辱
 * 普通对话没有 CG 时返回空串——此时一律按立绘形态取头像，不按剧情类型强制。
 */
/** 扫描到的 228 个剧情文件里，纯爱/凌辱标记主要写在本段 BGM：
 *  `純愛`=8F8388A4；`陵辱`=97CB904A；H 组还有
 *  `凌辱エロ`=97BD904A8347838D，必须按前缀 97BD904A 一并识别。
 */
function avTagOf(text) {
  const s = String(text || '').toUpperCase();
  if (s.indexOf('8F8388A4') >= 0) return 'pure';
  if (s.indexOf('97CB904A') >= 0 || s.indexOf('97BD904A') >= 0) return 'violation';
  return '';
}
function avCgTag() {
  return avTagOf((VIS.cg && VIS.cg.key) || '');
}
let AV_CG_CHAR_MAP = null;
/** 当前 CG 属于哪个角色：cgmap 的 c 就是角色 id（正数）。
 *  负数 -1/-2/-3 是主线/活动/其他剧情的非角色 CG 桶，不能强行套角色。 */
function avCgCharId() {
  if (!VIS.cg || !VIS.cg.key) return '';
  const key = String(VIS.cg.key).replace(/\.(jpg|jpeg|png|webp)$/i, '');
  if (!AV_CG_CHAR_MAP) {
    AV_CG_CHAR_MAP = Object.create(null);
    (window.__CGMAP || []).forEach(g => {
      const c = Number(g.c);
      if (!(c >= 0)) return;
      (g.f || []).forEach(f => {
        const k = String(f).replace(/\.(jpg|jpeg|png|webp)$/i, '');
        if (k && !(k in AV_CG_CHAR_MAP)) AV_CG_CHAR_MAP[k] = String(c);
        if (k && !(k.toUpperCase() in AV_CG_CHAR_MAP)) AV_CG_CHAR_MAP[k.toUpperCase()] = String(c);
      });
    });
  }
  return AV_CG_CHAR_MAP[key] || AV_CG_CHAR_MAP[key.toUpperCase()] || '';
}
/** CG 场景下返回剧情类型标签；没有 CG 时返回空串。
 *  普通立绘始终按立绘形态取，纯爱/凌辱只在 CG 上生效。
 *  当前 CG 无法判定标签时返回空串，调用方直接不显示头像。 */
function avCgSide() {
  if (!VIS.cg || !VIS.cg.key) return '';
  return avCgTag() || avPartBgmTag() || '';
}
/** 把「剧情标签 / 空」换算成该角色实际要取的 daily / battle / cpanel。
 *  没有 CG 覆盖时返回该角色的 base 规则（没有规则则走 entry.base）。
 *  cpanel = 385 张 c-panel 的 170×170 数字头像。 */
function avFormSide(id, side) {
  if (side === 'daily' || side === 'battle' || side === 'cpanel') return side;
  const rule = AV_FORM_RULES[String(Number(id))];
  if (side === 'pure') return rule ? rule.pure : 'daily';
  if (side === 'violation') return rule ? rule.violation : 'battle';
  return rule ? rule.base : '';
}
/** 立绘图片 key = stand_<角色编号>_<服装>_<表情>。
 *
 * 头像不是从立绘裁的：官方另有 user_icon 包，每个角色通常有
 * 日常（d###）和战斗/变身（b###）两张。映射表 avatarmap.js 里：
 *   - 原始编号没有前导 0（36）= 日常形态 → base=daily
 *   - 原始编号有前导 0（036）= 战斗/变身形态 → base=battle
 * 现在多形态角色改用 c-panel 170×170：
 *   - 常服/普通立绘 → daily；变身的 padded 立绘 → cpanel
 *   - 純愛 CG → daily；陵辱 CG → cpanel
 *   - 只有服装变身组的角色：普通/陵辱 → cpanel，純愛 → battle
 */
function avPickEntry(entry, side) {
  if (!entry) return null;
  if (entry.b !== 'char') return entry.avatar || null;
  const daily = entry.daily || '', battle = entry.battle || '';
  let wantSide = avFormSide(entry.id, side);
  const rule = AV_FORM_RULES[String(Number(entry.id))];
  const cpanelId = String(entry.id);
  if (!wantSide && entry.base === 'battle' && rule && rule.battle === 'cpanel') {
    wantSide = 'cpanel';
  }
  if (wantSide === 'cpanel') return avValid(cpanelId) ? cpanelId : null;
  let want;
  if (wantSide === 'daily') want = daily;
  else if (wantSide === 'battle') want = battle;
  else if (entry.base === 'battle') want = battle;
  else want = daily;
  /* 只取当前形态真正需要的那一张。要 daily 但 d### 缺失时，
     不要拿 b### 顶替 —— 那正是用户看到的“乱映射已有错误头像”。 */
  if (want && avValid(want)) return want;
  return null;
}
function avIdFromStandKey(stKey, side) {
  const st = String(stKey || '');
  const m = /^(?:stand|char)_(\d+)_([0-9A-Fa-f]+)(?:_|$)/i.exec(st);
  const raw = m ? m[1] : '';
  if (raw) {
    const map = window.__AVATARMAP;
    const gkey = m ? (raw + '_' + m[2].toUpperCase()) : '';
    const entry = map && map.forms
      ? (map.forms[raw] || (map.groups && map.forms[map.groups[gkey]]))
      : null;
    const picked = avPickEntry(entry, side);
    if (picked) return picked;
    /* 不退回旧 cpanel 数字头像：映射要的是官方 d/b/n/e，
       文件没下 / 没导出时这里必须返回 null，让调用方不显示头像，
       不能拿本机残留的旧数字图顶替。 */
  }
  return null;
}
function avStandId(el, side) {
  return el ? avIdFromStandKey(el.dataset.stId, side) : null;
}
/** ShowStand 的组名是否就是这位话者。字面对不上时（中文组名「王衣衣」
 *  ↔ 话者「イーイー」）再看立绘编号：同一个编号的其它组名包含话者名
 *  就说明是同一个人，仍然是**先认人再看图**，不会张冠李戴。 */
function avGroupIsName(group, key, raw) {
  /* 与 avStandFor 同一把尺：名字在组名末尾（形态前缀+名字），或名字后跟
     分隔符的「名字+称号」；名字夹在中间、后面还挂着别的字的不算
     （戦部トキサダ影 ≠ トキサダ，2026-11-24 用户反馈）。 */
  if (avGroupIsExact(group, raw)) return true;
  const m = /^(?:stand|char)_(\d+)_/i.exec(String(key || ''));
  return !!(m && avIdIsName(m[1], raw));
}
/** 回看剧本里这位话者最近一次登场的立绘。
 *
 *  普通对话（默认）：只认**本段此前**真正出现过的 ShowStand。话者暂时退场、
 *  只出声（画外音）时，头像要跟着剧本实际用的那一套走 —— 不能落回本篇主卡，
 *  主卡可能是同名角色的另一个形态（浴衣のシリカ 第4段第150句：シリカ 退场后
 *  说「あうっ！」，本段用的是護国院シリカ 81，主卡兜底把浴衣 248 套了上去，
 *  下一句她重新登场又变回 d081，同一段连贯对话头像来回跳）。
 *
 *  cg=true（CG 场景）：保留原来的放宽口径 —— 本段没有就往后找第一张、再退到
 *  上一段末尾。CG-only 的剪辑版整段没有 ShowStand，不放宽就完全没有头像。 */
function avLastStandId(side, opt) {
  const cg = !!(opt && opt.cg);
  const ms = ST.methods || [];
  /* seekTo 期间 curMsgIdx 可能还是上一句的旧值（实测从 3 跳到 154 时
     curMsgIdx=3），所以同时参考 ST.idx，取更靠后的位置。
     但反过来往回拖进度条时 ST.idx 还停在原来的后面，max 会**越过当前句**
     扫到"未来"的立绘；seekTo 在调 setMsgName 之前刚把 curMsgIdx 设成目标句，
     这时以它为准。 */
  const listEnd = Math.max(0, ms.length - 1);
  const end = (seeking && ST.curMsgIdx != null)
    ? Math.min(listEnd, Number(ST.curMsgIdx))
    : Math.min(
      listEnd,
      Math.max((ST.idx || 0) - 1, ST.curMsgIdx != null ? Number(ST.curMsgIdx) : 0)
    );
  const nm = String(ST.curRawName || '').trim();
  for (let i = Math.min(end, ms.length - 1); i >= 0; i--) {
    const m = ms[i];
    if (!m || (m.Method !== 'ShowStand' && m.Method !== 'ShowStandEffect')) continue;
    const key = m.StandImage || m.Stand || m.StandKey || m.Image || '';
    const group = String(m.GroupId || '').trim();
    /* CG 场景可回看 CG 之前最后一张立绘；普通对话回看的是话者退场前最后
       一次登场的立绘。两种都只认 GroupId 和当前话者**对得上**的那张，
       避免「时贞」的台词被套成尤诺头像。c=正数的 CG 已经在前面按角色 id
       处理，不需要过这一关。 */
    if (!key) continue;                       // ShowStandEffect 只有组名，没有立绘
    if (nm && group && !avGroupIsName(group, key, nm)) continue;
    /* **最近一张**命中的立绘就是 CG 前 / 退场前的那一套：它没有头像就空着，
       不要继续往前翻找同一个人更早的服装（那会拿铠甲ランス的 e5032
       套到学生ランス身上，2026-11-24 用户反馈）。 */
    return avIdFromStandKey(key, side);
  }
  /* 普通对话到此为止 —— 下面两张兜底是给 CG-only 剪辑版准备的：
     放宽到"未来/上一段"会让还没登场、或已经换成另一套衣服的场景也套上头像。 */
  if (!cg) return null;
  /* CG-only 场景：CG 前面一张 ShowStand 都没有时，允许看同段后面
     第一张 GroupId 能对上的 ShowStand。Hシーン集第6段（CG at 29，
     立绘 at 278）就是这种结构；GroupId 仍必须和当前话者匹配，所以
     「时贞」不会因为后面有ユーノ的立绘而被套头像。 */
  for (let i = Math.min(end + 1, ms.length - 1); i < ms.length; i++) {
    const m = ms[i];
    if (!m || (m.Method !== 'ShowStand' && m.Method !== 'ShowStandEffect')) continue;
    const key = m.StandImage || m.Stand || m.StandKey || m.Image || '';
    const group = String(m.GroupId || '').trim();
    if (!key || !nm || !group) continue;
    if (!avGroupIsName(group, key, nm)) continue;
    /* 同上面：CG 之后**第一张**能对上的立绘就是这一场的那一套，没有就空着 */
    return avIdFromStandKey(key, side);
  }
  /* 有些段（Hシーン集这类「从 CG 直接开始」的剪切版）本段里根本没有 ShowStand，
     但前一段末尾的立绘状态就是画面上的状态。这里**通用地**看上一段最后一个
     ShowStand，仍然要求 GroupId 和当前话者匹配 —— 名字对不上宁可不显示，
     绝不把 A 的台词套成 B 的头像。
     以前这里写死过「某部剧 第 N 段 → 某角色 stand_xxx」的对照表：剧情一更新
     就会错位，而且等于把具体角色编号写进前端代码，已经删掉（2026-11-17 审计）。 */
  const data = (typeof S !== 'undefined' && S.data) ? S.data : null;
  if (data && Array.isArray(data.parts) && ST.part > 0) {
    const prev = data.parts[ST.part - 1];
    const pm = (prev && prev.methods) || [];
    for (let i = pm.length - 1; i >= 0; i--) {
      const m = pm[i];
      if (!m || (m.Method !== 'ShowStand' && m.Method !== 'ShowStandEffect')) continue;
      const group = String(m.GroupId || '').trim();
      if (!nm || !group) continue;
      const key = m.StandImage || m.Stand || m.StandKey || m.Image || '';
      if (!key) continue;
      if (!avGroupIsName(group, key, nm)) continue;
      return avIdFromStandKey(key, side);
    }
  }
  return null;
}

/** CG key 本身没写 8F8388A4/97CB904A 时，从本段 BGM 列表补判
 *  純愛/陵辱（89B98A79_8F8388A4 / 89B98A79_97CB904A）。 */
function avPartBgmTag() {
  const data = (typeof S !== 'undefined' && S.data) ? S.data : null;
  const part = data && data.parts ? data.parts[ST.part] : null;
  const music = (part && part.music ? part.music : []).join('|').toUpperCase();
  const hasPure = music.indexOf('8F8388A4') >= 0;
  const hasViolation = music.indexOf('97CB904A') >= 0 || music.indexOf('97BD904A') >= 0;
  if (hasPure && !hasViolation) return 'pure';
  if (hasViolation && !hasPure) return 'violation';
  return '';
}
/** 没有立绘时退回本篇主卡。主卡编号可能同时有 `78`（只有日常）
 *  和 `078`（日常+战斗）两条记录；按 avFormSide 换算出的目标侧挑记录。
 *  例如聖夜純愛 CG 要 b078、陵辱 CG 要 d078，不能固定拿第一条。 */
function avMainEntry(sc, side) {
  const map = window.__AVATARMAP;
  if (!map || !map.forms) return null;
  const keys = [String(sc), String(sc).padStart(3, '0'), String(sc).padStart(4, '0')];
  const pool = keys.map(k => map.forms[k]).filter(Boolean);
  if (!pool.length) return null;
  const wantSide = avFormSide(sc, side);
  if (wantSide === 'battle') return pool.find(e => e.battle) || pool[0];
  if (wantSide === 'daily') return pool.find(e => e.daily) || pool[0];
  // 没有 CG 覆盖且没有角色规则时，优先选同时有 daily/battle 的完整形态。
  return pool.find(e => e.daily && e.battle) || pool[0];
}
/** 话者名 → 角色 id。数据由 gen_avnames.py 从所有剧情的 ShowStand
 *  GroupId + ShowMessageWindow.Name 自动生成，不再维护手工短名表。
 *  短名只在所有 GroupId 中唯一命中时才会写入 spk；像「ライカ」这种
 *  同时命中閃忍/聖夜/真夏的短名直接跳过，宁可没有头像也不乱套。 */
function avSpeakerId(raw) {
  const nm = avNorm(raw);
  if (!nm) return null;
  const data = window.__AVNAMES || null;
  if (!data) return null;
  const spk = data.spk || {};
  for (const k in spk) {
    if (avNorm(k) === nm && spk[k] != null) return String(spk[k]);
  }
  const gid = data.gid || {};
  for (const k in gid) {
    if (avNorm(k) === nm && gid[k] != null) return String(gid[k]);
  }
  return null;
}
/** 话者名是否真的指这个角色。套用「画面归属角色」的头像之前必须先过这一关：
 *  第5段这种 H 场景 CG 归 ハルカ，说话的人却可能是 トキサダ / 男Ａ / コマンダー，
 *  直接拿 cgmap 的 c 就变成「时贞的台词顶着遥的头像」（2026-11-19 用户反馈）。
 *  判定与 autoTalk 同一把尺子：官方名/立绘组名互相包含（简称），
 *  或换名同人（「エスカリバース」↔「ブライドエスカレイヤー・リバース」，公共子串 ≥3）。 */
function avNameIsId(raw, id) {
  const nm = avNorm(raw);
  const sid = String(Number(id));
  if (!nm || !sid) return false;
  const hit = full => {
    const f = avNorm(full);
    return !!f && (avScore(f, nm) >= 500 || commonSub(f, nm) >= 3);
  };
  const data = window.__AVNAMES || null;
  const spk = (data && data.spk) || {};
  for (const k in spk) {
    if (spk[k] != null && String(Number(spk[k])) === sid && avNorm(k) === nm) return true;
  }
  const gid = (data && data.gid) || {};
  for (const k in gid) {
    if (gid[k] != null && String(Number(gid[k])) === sid && hit(k)) return true;
  }
  /* 跨写法（中文组名「王衣衣」↔ 话者「イーイー」）：字面比不出来，
     但编号的其它组名能确认是同一人。 */
  if (avIdIsName(sid, raw)) return true;
  const full = (window.__NAMES || {})[sid];
  return !!full && hit(full);
}
function avResolve(raw) {
  /* 合体/双人名（マヤエル＆怠惰魔影、ランス＆ヴィーカ…）没有单人头像：
     一个头像代表不了两个人。全站 236 个带 ＆ 的话者名一律不显示
     （2026-11-25 用户反馈：第3部 終章 第5段第170句 把 怠惰魔影 的 e5179
     套给了「マヤエル＆怠惰魔影」，而 e5179 是 アル・ペオル 那一侧的图）。 */
  if (/[＆&]/.test(String(raw || ''))) return null;
  const nm = avNorm(raw);
  if (!nm) return null;
  const cgChar = avCgCharId();
  /* 当前 CG 判断不出纯爱/凌辱时不显示头像：未知场景强行套某一边
     比没有头像更容易违和。普通立绘（没有 CG）不受此限制。 */
  const side = avCgSide();
  if (VIS.cg && VIS.cg.key && !side) return null;
  const stand = avStandFor(raw);
  const standKey = stand ? (stand.dataset.stId || stand.dataset.gid || '') : '';
  /* 缓存键必须带上当前位置：话者不在台上时，头像来自 avLastStandId 回看的
     "本段最近一次登场"，同一个人前后换过形态时结果会随句变化。以前只按
     名字+段缓存，同一段里第一次退场时算出的头像会被后面所有同名人复用
     （2026-12-07 修：第150句能取对，后面的退场句却还是旧形态）。 */
  const cacheKey = String(ST.char == null ? '' : ST.char) + '|' + nm + '|' + standKey
    + '|' + String(ST.curRawName || '') + '|' + String(ST.part == null ? '' : ST.part) + '|' + String((VIS.cg && VIS.cg.key) || '')
    + '|' + String(cgChar || '') + '|' + side
    + '|' + String(ST.idx || 0) + '|' + String(ST.curMsgIdx == null ? '' : ST.curMsgIdx)
    + '|' + (seeking ? 's' : '');
  if (AV_ID_CACHE.has(cacheKey)) return AV_ID_CACHE.get(cacheKey);
  let id = null;
  /* 当前 CG 在 cgmap 里能查到正数 c（角色 id）时，优先用该角色的头像 ——
     但**只有话者本人就是这张 CG 的角色**才套。CG 上是ハルカ、说话的是トキサダ 时
     套 CG 归属角色就变成「时贞的台词顶着遥的头像」（2026-11-19 用户反馈：
     超昂閃忍ハルカ 第5段 第143句）。名字对不上就往下走话者映射，全都不中就不要头像。
     negative c 是 NPC/主线 CG 桶，不能强行套角色。 */
  if (cgChar && avNameIsId(raw, cgChar)) {
    const entry = avMainEntry(cgChar, side);
    const picked = avPickEntry(entry, side);
    if (picked) id = picked;
  }
  if (!id) id = avStandId(stand, side);
  /* 台上这张立绘已经按名字确认是话者本人时，头像**只能来自这一套**。
     它没有官方头像就保持无头像 —— 不能再用「话者名 → 角色编号」去拿同一个人
     另一套服装的头像（2026-11-24 用户反馈：学生ランス 5246 顶着铠甲ランス
     的 e5032，两套衣服完全不搭）。 */
  if (!id && stand) return null;
  /* 台上没有这位话者时（暂时退场 / 画外音），按剧本回看她本段最近一次登场的
     立绘：头像要跟着剧本实际用的那一套走，不能落回本篇主卡（主卡可能是同名
     角色的另一个形态）。CG 场景仍允许往后找 / 退到上一段（CG-only 剪辑版整段
     没有 ShowStand）：见 avLastStandId 的 opt.cg。 */
  if (!id) id = avLastStandId(side, { cg: !!(VIS.cg && VIS.cg.key) });
  /* 话者名直接映射角色 id：CG-only / 多角色交替说话时，不能只依赖
     段级 ST.char（它只代表本段一个角色），否则永远只有一个头像。 */
  if (!id) {
    const spkId = avSpeakerId(raw);
    if (spkId) {
      const entry = avMainEntry(spkId, side);
      const picked = avPickEntry(entry, side);
      if (picked) id = picked;
    }
  }
  /* n####（4xxx usericon）不是剧情头像 —— 同一编号和立绘完全对不上：
       幻ノ川双葉反転 4025 = 黑发学生装，n4025 = 绿发少女；
       四方堂リコリス拡大 4018 = 粉发白裙，n4018 = 蓝发红衣；
       エスカチーム 4001 = 四个女学生，n4001 = 黑发男人。
     4xxx 是另一套游戏头像，编号和立绘编号没有对应关系（2026-11-25 用户核对）。
     无论从立绘、CG 最后一张、话者名映射来的，一律不放进剧情。 */
  if (id && /^n\d+$/i.test(String(id))) id = null;
  /* 不再使用 othereps/part.c 做段级兜底：它只能说明本段主角色，
     不能证明当前 CG 一定属于该角色，容易把同段其他话者套错。 */
  /* 画外音/没有立绘时，才退回本篇主卡；名字对不上就不硬套主角头像。 */
  if (!id) {
    const sc = ST.char == null ? '' : String(ST.char);
    if (sc) {
      const entry = avMainEntry(sc, side);
      const official = avPickEntry(entry, side);
      if (official) {
        const full = avNorm((window.__NAMES || {})[sc] || '');
        if (full && avScore(full, nm) >= 500) id = official;
      }
    }
  }
  AV_ID_CACHE.set(cacheKey, id);
  return id;
}
function avToneColor() {
  if (SET.avTone === 'custom') {
    const a = avHex(SET.avColor, '#2f6fd0');
    const b = avHex(SET.avColor2, '#8fd3f4');
    return `linear-gradient(${AV_TONE_ANGLE},${a},${b})`;
  }
  if (SET.avTone === 'dialog') {
    const c = String(SET.msgBg || '10,14,22').split(',').map(Number);
    return `rgb(${Number.isFinite(c[0]) ? c[0] : 10},${Number.isFinite(c[1]) ? c[1] : 14},${Number.isFinite(c[2]) ? c[2] : 22})`;
  }
  const stops = AV_TONES[SET.avTone];
  if (!stops) return '#0b1220';
  return `linear-gradient(${AV_TONE_ANGLE},${stops.join(',')})`;
}
/** 单色版（染色层 --avTintColor 与色块初值用；渐变图层不能塞进 background-color） */
function avToneHex() {
  if (SET.avTone === 'custom') return avHex(SET.avColor, '#2f6fd0');
  const c = String(SET.msgBg || '10,14,22').split(',').map(Number);
  const hex = v => Math.max(0, Math.min(255, Number.isFinite(v) ? v : 0)).toString(16).padStart(2, '0');
  if (SET.avTone === 'dialog') return '#' + hex(c[0]) + hex(c[1]) + hex(c[2]);
  const stops = AV_TONES[SET.avTone];
  return stops ? stops[0] : '#0b1220';
}
/** 某个色调的首/末两色 —— 切到「自定义」时用它接着改，别让色块跳回默认蓝 */
function avToneStops(tone) {
  if (tone === 'custom') return [avHex(SET.avColor, '#2f6fd0'), avHex(SET.avColor2, '#8fd3f4')];
  if (tone === 'dialog') {
    const c = String(SET.msgBg || '10,14,22').split(',').map(Number);
    const hex = v => Math.max(0, Math.min(255, Number.isFinite(v) ? v : 0)).toString(16).padStart(2, '0');
    const h = '#' + hex(c[0]) + hex(c[1]) + hex(c[2]);
    return [h, h];
  }
  const stops = AV_TONES[tone];
  if (!stops) return ['#0b1220', '#0b1220'];
  return [stops[0], stops[stops.length - 1]];
}
/** 两个色块跟着当前色调走：选预设时显示该预设的首末色（一进「自定义」就能接着微调） */
function syncAvColorInputs() {
  const pair = avToneStops(SET.avTone);
  const a = $('#setAvColor'), b = $('#setAvColor2');
  if (a) a.value = pair[0];
  if (b) b.value = pair[1];
}
function avApplyStyle() {
  const st = $('#stage'), av = $('#msgAvatar');
  if (!st || !av) return;
  const size = Math.max(20, Math.min(140, Number(SET.avSize) || 96));
  st.style.setProperty('--avSize', size + 'px');
  st.style.setProperty('--avPlate', avToneColor());
  av.classList.remove('avShape-circle', 'avShape-rounded', 'avShape-square');
  av.classList.add('avShape-' + (AV_SHAPE_LIST.includes(SET.avShape) ? SET.avShape : 'circle'));
  av.classList.remove('avRing-gold', 'avRing-goldwide', 'avRing-dark', 'avRing-none');
  av.classList.add('avRing-' + (AV_RING_LIST.includes(SET.avRing) ? SET.avRing : 'gold'));
  /* 只显示真正拿到 id 的头像。文件缺失 / 映射对不上时 curAvatarId 为 null，
     这里直接不显示 —— 不拿首字色块占位，也不拿旧数字头像顶替。 */
  const show = SET.avShow !== false && !!ST.curRawName && ST.curAvatarId != null;
  av.classList.toggle('on', show);
}
/* ---------- 对话框 / 名条 / 头像的摆位 ----------
   舞台固定 1280×720（外层整体 transform 缩放），所以这里一律用舞台逻辑 px 算，
   跟屏幕分辨率无关。三条硬约束（2026-11-19 用户要求"不能再调到画面外"）：
     1) 框宽度 = 占舞台宽的百分比，居中或贴左/贴右，两边各留 EDGE，出不去；
     2) 框的垂直位置 = 离底边多少 px；滑块上限跟着「高度」收，这里再用
        **实测高度**夹一次 —— 长句和大字号会让框比 msgH 高，只靠 CSS 的
        min() 兜不住（min-height 只是下限）；
     3) 名条与头像的微调同样按舞台边界夹：拖到头只会贴边，不会消失。
   以前这三处都是"想给多少给多少"，滑块能一路拖到画外，所以显得不成熟。 */
const STAGE_W = 1280, STAGE_H = 720, EDGE = 4;   // EDGE = 离画面边缘的安全距离
const MSG_W_DEF = 60;                            // 宽度默认值（恢复默认也是它）
function clampPx(v, lo, hi) { return v < lo ? lo : (v > hi ? hi : v); }
const numOr = (v, d) => (Number.isFinite(+v) ? +v : d);

/** 框宽度（舞台 px）：设置里存的是「可用宽度」的百分比 40~100。
 *  按可用宽度（舞台宽减左右两个 EDGE）算，这样 100% = 铺满且两边仍留 EDGE，
 *  用户看到的百分比和实际占位一致，不会出现「100% 却还差 8px」的怪事。 */
function msgBoxWidth() {
  const pct = clampPx(numOr(SET.msgW, MSG_W_DEF), 40, 100);
  return Math.round((STAGE_W - EDGE * 2) * pct / 100);
}
/** 垂直位置滑块的上限：框贴住画面顶部（留 EDGE）时还剩多少 */
function msgYMax() {
  const h = clampPx(numOr(SET.msgH, 150), 90, 340);
  return Math.max(0, STAGE_H - h - EDGE);
}
/** 水平位置：0~100 = 在「左右可挪动的余量」里靠右多少。
 *  0 贴左边、50 居中、100 贴右边，中间任意取值（「靠右但别贴死」就取 80）。
 *  宽度 100% 时余量为 0，这个滑块会置灰。 */
function msgPosPct() {
  return clampPx(numOr(SET.msgPos, 50), 0, 100);
}
function msgBoxX(w) {
  const slack = Math.max(0, (STAGE_W - EDGE * 2) - w);
  return Math.round(EDGE + slack * msgPosPct() / 100);
}

/** 控件范围跟着实际布局收：
 *   · 垂直位置的上限由「高度」决定（框高 340 时不可能再推到画面顶外）；
 *   · 宽度铺满时「水平位置」没有可挪的余地，直接变灰（比拖了没反应诚实）。
 *  同时把越界的旧值夹回来，滑块和标签始终显示真正生效的数字。 */
function syncMsgRanges() {
  const yEl = $('#setMsgY');
  const max = msgYMax();
  const v = clampPx(numOr(SET.msgY, 0), 0, max);
  if (v !== Number(SET.msgY)) SET.msgY = v;
  if (yEl) {
    if (+yEl.max !== max) yEl.max = max;
    if (+yEl.value !== v) yEl.value = v;
  }
  const pct = Math.round(clampPx(numOr(SET.msgW, MSG_W_DEF), 40, 100));
  if (Number(SET.msgW) !== pct) SET.msgW = pct;
  const wEl = $('#setMsgW');
  if (wEl && +wEl.value !== pct) wEl.value = pct;
  const posEl = $('#setMsgPos');
  const pos = Math.round(msgPosPct());
  if (Number(SET.msgPos) !== pos) SET.msgPos = pos;
  if (posEl) {
    if (+posEl.value !== pos) posEl.value = pos;
    const off = (STAGE_W - EDGE * 2) - msgBoxWidth() < 8;
    if (posEl.disabled !== off) posEl.disabled = off;
  }
  if ($('#valMsgW')) $('#valMsgW').textContent = pct + '%';
  if ($('#valMsgPos')) $('#valMsgPos').textContent = pos + '%';
  if ($('#valMsgY')) $('#valMsgY').textContent = Math.round(SET.msgY) + 'px';
  /* 正文水平位置（--msgTX）：范围跟滑块一致，脏值夹回来，标签显示真正生效的值 */
  const tx = Math.round(clampPx(numOr(SET.msgTextX, 14), -24, 240));
  if (Number(SET.msgTextX) !== tx) SET.msgTextX = tx;
  const txEl = $('#setMsgTextX');
  if (txEl && +txEl.value !== tx) txEl.value = tx;
  if ($('#valMsgTextX')) $('#valMsgTextX').textContent = tx + 'px';
}

/* 摆位唯一入口：框 → 名条 → 头像。幂等，切句/改设置/resize 都能直接调。 */
let _chromeBusy = false;
function layoutMsgChrome() {
  const win = $('#msgWindow');
  if (!win || _chromeBusy) return;
  _chromeBusy = true;
  try {
    const w = msgBoxWidth();
    const x = msgBoxX(w);
    const want = clampPx(Number(SET.msgY) || 0, 0, msgYMax());
    if (win.style.width !== w + 'px') win.style.width = w + 'px';
    if (win.style.left !== x + 'px') win.style.left = x + 'px';
    win.style.right = 'auto';
    if (win.style.bottom !== want + 'px') win.style.bottom = want + 'px';
    /* 真实高度比 msgH 高时整框往下压，保证上沿不出画面（极端长句才会触发） */
    const h = win.offsetHeight || 0;
    const eff = Math.min(want, Math.max(0, STAGE_H - h - EDGE));
    if (eff !== want) win.style.bottom = eff + 'px';
    ST.msgYEff = eff;
    placeMsgName(win);
    avPlace();
  } finally { _chromeBusy = false; }
}

/** 名条：水平 = 对齐基准 + 微调，垂直 = 微调；两头都夹在舞台内。
 *  以前水平靠 CSS 的 left/right + transform，居中时还得在 avPlace 里反推
 *  -nw/2，量不准也夹不住；现在统一由这里写确定的 px。 */
function placeMsgName(win) {
  const nm = $('#msgName');
  if (!nm || !nm.classList.contains('on')) return;
  const bw = win.clientWidth, nw = nm.offsetWidth, nh = nm.offsetHeight;
  const al = SET.nameAlign === 'center' ? 'center'
    : (SET.nameAlign === 'right' ? 'right' : 'left');
  const base = al === 'center' ? (bw - nw) / 2 : (al === 'right' ? bw - 22 - nw : 22);
  const bx = win.offsetLeft, by = win.offsetTop;
  const loX = EDGE - bx, hiX = Math.max(loX, STAGE_W - EDGE - bx - nw);
  const loY = EDGE - by, hiY = Math.max(loY, STAGE_H - EDGE - by - nh);
  const x = clampPx(base + (Number(SET.nameX) || 0), loX, hiX);
  const y = clampPx(-15 + (Number(SET.nameY) || 0), loY, hiY);
  nm.style.left = Math.round(x) + 'px';
  nm.style.right = 'auto';
  nm.style.top = Math.round(y) + 'px';
  nm.style.transform = 'none';
}

/** 头像位置：名条会左/中/右对齐 + nameX/nameY 位移，所以按实际布局盒算 */
function avPlace() {
  const av = $('#msgAvatar'), nm = $('#msgName'), win = $('#msgWindow');
  if (!av || !nm || !win || !av.classList.contains('on') || !nm.classList.contains('on')) return;
  const size = Math.max(20, Math.min(140, Number(SET.avSize) || 96));
  const x = Number(SET.avX) || 0;
  const y = Number(SET.avY) || 0;
  const pos = AV_POS_LIST.includes(SET.avPos) ? SET.avPos : 'box-tl';
  let left = 0, top = 0;
  if (pos.indexOf('box-') === 0) {
    /* 框角：**头像的中心**正对对话框的角（2026-11-20 用户口径）。
       以前是往外探出一点（-0.18 / -0.42 个尺寸），四个角看着都偏；
       现在一律偏半个尺寸，头像被角对半切开，方/圆两种形状都是对称的。 */
    const W = win.clientWidth, H = win.clientHeight;
    left = (pos === 'box-tl' || pos === 'box-bl') ? -size / 2 : W - size / 2;
    top = (pos === 'box-tl' || pos === 'box-tr') ? -size / 2 : H - size / 2;
  } else {
    const nl = nm.offsetLeft, nt = nm.offsetTop;
    const nw = nm.offsetWidth, nh = nm.offsetHeight;
    const gap = Number(SET.avGap) || 0;
    left = pos === 'right' ? nl + nw + gap : nl - size - gap;
    top = nt + (nh - size) / 2;
  }
  /* 名条可以挪到框外，头像跟着名条走也不能出画面：按舞台坐标夹 */
  const bx = win.offsetLeft, by = win.offsetTop;
  const sx = clampPx(bx + left + x, EDGE, Math.max(EDGE, STAGE_W - EDGE - size));
  const sy = clampPx(by + top + y, EDGE, Math.max(EDGE, STAGE_H - EDGE - size));
  av.style.left = Math.round((sx - bx) * 10) / 10 + 'px';
  av.style.top = Math.round((sy - by) * 10) / 10 + 'px';
}
function avPaint() {
  const av = $('#msgAvatar');
  if (!av) return;
  const img = av.querySelector('.avImg');
  if (!img) return;
  const token = ++avLoadToken;
  img.classList.remove('ready');
  /* 官方 d/b/n/e 头像四周约有 6px 透明留白：必须外扩 1.125 才能填满画框。
     c-panel 是满幅胸像，不能跟着裁。 */
  const official = /^[dbne]\d+$/i.test(String(ST.curAvatarId || ''));
  img.classList.toggle('avOfficial', official);
  if (ST.curAvatarId == null) {
    img.removeAttribute('src');
    return;
  }
  const cands = avatarCands(ST.curAvatarId);
  if (!cands.length) {
    ST.curAvatarId = null;
    avApplyStyle();
    return;
  }
  let i = 0;
  const next = () => {
    if (token !== avLoadToken) return;
    if (i >= cands.length) {
      ST.curAvatarId = null;
      avApplyStyle();
      return;
    }
    const src = cands[i++];
    img.onload = () => {
      if (token !== avLoadToken) return;
      img.classList.add('ready');
    };
    img.onerror = next;
    img.src = src;
  };
  next();
}
function avShow(raw, display) {
  ST.curRawName = raw || '';
  if (display) ST.curName = display;
  const av = $('#msgAvatar');
  if (!av) return;
  if (!raw) {
    ST.curAvatarId = null;
    ST.lastAvId = null;
    av.classList.remove('on');
    return;
  }
  const id = avResolve(raw);
  const keyId = id == null ? 'letter' : String(id);
  const changed = ST.lastAvId !== keyId;
  ST.lastAvId = keyId;
  ST.curAvatarId = id;
  avApplyStyle();
  if (changed) avPaint();
  /* 名条刚 setMsgName 过、正文还没铺开：先按当前几何摆一次，
     真正的框高由下面的 ResizeObserver 在文字落定后再补一次。 */
  layoutMsgChrome();
  requestAnimationFrame(layoutMsgChrome);
  if (changed) {
    av.classList.remove('avSwap');
    void av.offsetWidth;
    av.classList.add('avSwap');
    clearTimeout(avSwapTimer);
    avSwapTimer = setTimeout(() => av.classList.remove('avSwap'), 420);
  }
}
function setMsgName(who, raw) {
  const n = $('#msgName');
  if (!n) return;
  ST.curName = who || '';
  if (who) { n.textContent = who; n.classList.add('on'); }
  else { n.textContent = ''; n.classList.remove('on'); }
  avShow(raw || '', who || '');
}
window.addEventListener('resize', layoutMsgChrome);
/* 框高会随句子长度/字号变（见 layoutMsgChrome 注释）：一变就重摆一次，
   名条和头像才不会停在上一句的位置上。 */
if (window.ResizeObserver) {
  try { new ResizeObserver(layoutMsgChrome).observe($('#msgWindow')); } catch (e) { }
}

function showWindow(m) {
  const w = $('#msgWindow');
  if (!SET.showWin) return Promise.resolve();
  w.style.transition = '';        // 清掉上一次擦除留下的内联过渡/位移
  w.style.transform = '';
  w.classList.add('on');
  const who = spkName(m);
  setMsgName(who, m && m.Name ? m.Name : '');
  const t = $('#msgText');
  t.classList.remove('partNotice');      // 段间提示的样式只属于提示那一行
  t.classList.toggle('narr', !who);
  return wait(winFadeMs(m));
}
/* 关窗的 Time 很多时候**不是时长而是擦除方向**（实测 145252 条里：
   右ワイプ 6860 / 中 6412 / 右 1334 / 左 1273 / 黒画面 683 / 上ワイプ 295 / 下ワイプ 231）。
   以前一律当"时长解析失败"兜底成 0.2s 淡出，方向信息全丢。
   这里按方向做位移+淡出；「黒画面」是直接切（黑场）。 */
/* ShowStandFull：全屏大立绘从画面下方升起（全站只有 3 条，都在结局段落）。
   数据 {StandFullImage:"77", PosX:"50", PosY:"-400", Move:"700"}：
   图片按 id 落在 media/img/standfull/，PosY 是最终纵向位置、Move 是上升距离。 */
function showStandFull(m, instant) {
  const id = String(m.StandFullImage || '').replace(/[^\d]/g, '');
  if (!id) return Promise.resolve();
  const wrap = document.createElement('div');
  wrap.className = 'standfull';
  const img = document.createElement('img');
  img.alt = '';
  img.onerror = () => wrap.remove();
  img.src = `media/img/standfull/${id}.png`;
  wrap.appendChild(img);
  /* PosY 同样是 Unity 口径（向上为正），CSS translateY 向下为正 → 取反。
     全站 3 条都是 PosY=-400 / Move=700：结局大立绘从画面下方升起，
     最终停在「下沉 400px」—— 这样露出的是头发/脸/上身；以前按 +(-400)
     上移，脸被顶出画面只剩腰部（2026-11-24 参数排查）。 */
  const to = -num(m.PosY, 0);
  /* instant：跳转/换段重放用。全屏立绘是**持续显示**的状态，重放只要
     落到最终位置，不能再从画面外滑 2.4 秒（会和新台词抢画面，
     而且 resetStage 已经把 #standLayer 清空过，这里必须补回来）。 */
  if (instant) {
    img.style.transform = `translateY(${to}px)`;
    $('#standLayer').appendChild(wrap);
    return Promise.resolve();
  }
  const from = to + Math.abs(num(m.Move, 700));
  img.style.transform = `translateY(${from}px)`;
  $('#standLayer').appendChild(wrap);
  requestAnimationFrame(() => {
    img.style.transition = 'transform 2.4s ease-out';
    img.style.transform = `translateY(${to}px)`;
  });
  return wait(400);
}

/* 两个立绘互换站位。它改的是**持续状态**（谁站哪）：
   跳转/换段重放时必须从头按顺序再走一遍，否则 seek 过去左右人物会反。
   以前它只在 FX_REPLAY_ONCE 里（只补目标句区间那一条），整段更早的互换
   不会被恢复 —— 全站 128 句受影响。 */
function swapStand(m) {
  const a = m.Position0 || 'Left', b = m.Position1 || 'Center';
  const ea = ST.stands.get(a), eb = ST.stands.get(b);
  if (ea) ST.stands.delete(a);
  if (eb) ST.stands.delete(b);
  if (ea) { placeStand(ea, b); ST.stands.set(b, ea); }
  if (eb) { placeStand(eb, a); ST.stands.set(a, eb); }
}

function hideWindow(m) {
  const w = $('#msgWindow');
  const raw = String(m.Time ?? '');
  const isDir = !/^[\d.]+$/.test(raw) && /ワイプ|^[中左右]$|黒画面/.test(raw);
  if (!isDir) {
    w.classList.remove('on');
    return wait(winFadeMs(m));
  }
  const dur = 0.24;
  let tf = 'scale(.92)';
  if (/右ワイプ|^右$/.test(raw)) tf = 'translateX(70px) scale(.96)';
  else if (/左ワイプ|^左$/.test(raw)) tf = 'translateX(-70px) scale(.96)';
  else if (/上ワイプ/.test(raw)) tf = 'translateY(-46px) scale(.96)';
  else if (/下ワイプ/.test(raw)) tf = 'translateY(46px) scale(.96)';
  else if (/黒画面/.test(raw)) tf = '';
  w.style.transition = tf
    ? `opacity ${dur}s ease, transform ${dur}s ease` : `opacity ${dur / 2}s`;
  if (tf) w.style.transform = tf;
  w.classList.remove('on');
  return wait(dur * 1000).then(() => {
    w.style.transition = '';
    w.style.transform = '';
  });
}
/** 对话框开关的淡入淡出时长：Time 常写成擦除方向（'右ワイプ'）或 100/255
 *  哨兵，这些都不是时长，统一按 0.2s 处理（原来会等 100 秒）。 */
function winFadeMs(m) { return Math.max(timeMs(m.Time, 200), 50); }

function typeText(text) {
  const el = $('#msgText');
  const gen = ST.run;                 // 归属哪一次播放循环
  el.textContent = '';
  ST.typeSkip = false;
  ST.typing = true;
  /* 打字机按「字」推进，但 <sprite=0> 是**一个整体图标**：
     拆成 token 后文字逐字追加、图标一次性插进来，
     否则标签会被当正文一个个字符打出来。 */
  const toks = [];
  for (const p of msgParts(text)) {
    if (p.t === 'spr') toks.push(p);
    else for (const ch of Array.from(p.v)) toks.push({ t: 'txt', v: ch });
  }
  return new Promise(res => {
    let i = 0;
    const finish = () => {
      ST.typing = false;
      if (gen === ST.run) renderMsg(el, text);      // 已被跳转取代就别覆盖新台词
      res();
    };
    const step = () => {
      if (gen !== ST.run) { ST.typing = false; res(); return; }
      if (ST.typeSkip || i >= toks.length) { finish(); return; }
      const tk = toks[i++];
      let ch = '';
      if (tk.t === 'spr') {
        const ic = makeSpriteIcon();
        if (ic) el.appendChild(ic);
      } else {
        ch = tk.v;
        el.appendChild(document.createTextNode(ch));
      }
      const base = /[、。！？…]/.test(ch) ? 85 : (/[\u3000\s]/.test(ch) ? 40 : 22);
      setTimeout(step, base / (ST.speed * ST.typeRate));
    };
    step();
  });
}

/* ================= 音频 ================= */
let bgmAudio = null, loopSe = null;

/* ---------- 声音解锁：浏览器拦截"无手势自动播放" ----------
 * 链接里带 ?autoplay=1 直接开播时页面没有用户手势，浏览器会拒绝一切**出声**的
 * play()（NotAllowedError）。以前这些异常被 `.catch(() => {})` 静默吞掉，于是
 * 整段剧情从头到尾没 BGM、没语音；等用户点一次「重播 / 上一句」（有了手势）
 * 才突然正常 —— 2026-11-09 用户反馈的正是这个。
 * 现在：被拦下的音频先记账，任何一次真实手势后立刻补播，并给一句能点的提示。 */
const blockedAudio = new Set();
let audioHint = null;

function showAudioHint() {
  if (audioHint) return;
  audioHint = document.createElement('div');
  audioHint.id = 'audioHint';
  audioHint.className = 'audio-hint';
  audioHint.textContent = '浏览器拦下了自动播放的声音 —— 点这里开启';
  audioHint.onclick = () => unlockAudio();
  document.body.appendChild(audioHint);
}
function hideAudioHint() {
  if (!audioHint) return;
  audioHint.remove();
  audioHint = null;
}
/** 有手势了：把被拦下的声音补播（BGM / 循环音效立刻回来；当前这句语音若还没播完也补上） */
function unlockAudio() {
  const list = [...blockedAudio];
  blockedAudio.clear();
  hideAudioHint();
  list.forEach(a => {
    /* 只补"当前还该响的"那一个：被拦之后剧情可能已经换了 BGM / 换了台词，
       把旧元素一起补播会变成两首曲子/两句语音叠着放。 */
    const kind = a.dataset.kind;
    if (kind === 'voice' && (a !== ST.voice || a._done)) return;
    if (kind === 'bgm' && a !== bgmAudio) return;
    if (kind === 'loop' && a !== loopSe) return;
    if (!kind) return;                 // 短音效：补播没有意义
    try { a.play().catch(() => { }); } catch (e) { }
  });
}
/** 出声的 play()：被拦就记账 + 提示。retry=false 用于短音效（补播没有意义） */
function safePlay(el, retry) {
  let p;
  try { p = el.play(); } catch (e) { return; }
  if (!p || !p.catch) return;
  p.then(() => {
    // 出声成功了、也没有别的在等解锁 → 提示条留着会让人误会，收掉
    if (!blockedAudio.size) hideAudioHint();
  }).catch(err => {
    if (!err || err.name !== 'NotAllowedError') return;
    if (retry !== false) blockedAudio.add(el);
    showAudioHint();
  });
}
/* 任意一次真实手势就解锁（用户不必去点提示条） */
['pointerdown', 'keydown', 'touchstart'].forEach(ev => {
  document.addEventListener(ev, () => {
    if (blockedAudio.size || audioHint) unlockAudio();
  }, { capture: true, passive: true });
});

function fadeTo(audio, target, ms, cb) {
  const steps = 24, dur = Math.max(ms, 40) / steps;
  const start = audio.volume, delta = (target - start) / steps;
  let i = 0;
  const t = setInterval(() => {
    i++;
    audio.volume = Math.max(0, Math.min(1, start + delta * i));
    if (i >= steps) { clearInterval(t); cb && cb(); }
  }, dur);
}

function playMusic(m) {
  const src = SFX[m.Music];
  if (!src) return;
  // 同一首还在（可能只是被暂停）：直接续上，避免重播/跳转时重复起播、音量叠加
  if (bgmAudio && bgmAudio.dataset.src === src) {
    if (bgmAudio.paused) {
      bgmAudio.volume = SET.bgmVol;
      safePlay(bgmAudio);
    }
    return;
  }
  const fade = num(m.FadeTime, 0.6);
  const old = bgmAudio;
  bgmAudio = new Audio(src);
  bgmAudio.dataset.src = src;      // 记录下来源，供去重与恢复判断
  bgmAudio.dataset.kind = 'bgm';   // 手势解锁时只补"当前这曲"（见 unlockAudio）
  bgmAudio.loop = true;
  bgmAudio.volume = 0;
  safePlay(bgmAudio);
  fadeTo(bgmAudio, SET.bgmVol, fade * 1000);
  if (old) fadeTo(old, 0, fade * 1000, () => { try { old.pause(); } catch (e) { } });
}

function stopMusic(m) {
  if (!bgmAudio) return;
  const a = bgmAudio;
  bgmAudio = null;
  fadeTo(a, 0, num(m.FadeTime, 0.6) * 1000, () => { try { a.pause(); } catch (e) { } });
}

function playSe(m) {
  const src = SFX[m.Sound];
  if (!src) return;
  const a = new Audio(src);
  a.volume = SET.seVol;
  safePlay(a, false);   // 短音效：被拦就跳过，补播没有意义
}

function playLoopSe(m) {
  const src = SFX[m.Sound];
  if (!src) return;
  if (loopSe) { try { loopSe.pause(); } catch (e) { } }
  loopSe = new Audio(src);
  loopSe.dataset.src = src;        // 记录下来源：跳转时同一段循环音效不要重启
  loopSe.dataset.kind = 'loop';    // 手势解锁时只补"当前这段循环音"
  loopSe.loop = true;
  loopSe.volume = SET.seVol;
  safePlay(loopSe);
}

function stopLoopSe() {
  if (loopSe) { try { loopSe.pause(); } catch (e) { } loopSe = null; }
}

function playVoice(id) {
  if (!id) return Promise.resolve();
  // 非角色剧情：本地没有语音文件时直接跳过，不发 audio 请求
  //（主线/活动目前拿不到语音资源，见 README；将来补上语音后 voiceRes > 0 自动生效）
  if (ST.char == null && !S.voiceRes) return Promise.resolve();
  if (ST.voice) { try { ST.voice.pause(); } catch (e) { } }
  // 角色剧情的语音目录按角色 ID 分（audio/69/…）；非角色剧情用剧情 key。
  const dir = ST.char != null ? ST.char : ST.key;
  const a = new Audio(`media/audio/${dir}/${id}.m4a`);
  a.playbackRate = Math.min(Math.max(ST.speed, 1), 3);
  a.volume = SET.voiceVol;
  a.dataset.kind = 'voice';        // 手势解锁时只补"当前这句"的语音（见 unlockAudio）
  ST.voice = a;
  return new Promise(res => {
    let done = false;
    const fin = () => { if (done) return; done = true; a._done = true; a._fin = null; res(); };
    /* 把"结束这次等待"暴露给外部：按住 K 快进时要能立刻放开，
       否则 ShowMessage 里的 await voiceP 只能等 40 秒硬兜底 ——
       表现就是"按住 K 不动、语音还卡在半路"（2026-11-09 用户反馈）。 */
    a._fin = fin;
    a.onended = fin;
    a.onerror = fin;
    setTimeout(fin, 40000);          // 硬兜底，防卡死
    /* duration 兜底：等元数据就绪后再设，且留足余量。
       注意部分 MP4 的 moov 在文件末尾，play() 刚 resolve 时 duration 还读不到，
       过早用错误值会算出偏短的等待时间（表现为"话没说完就跳下一句"）。 */
    let armed = false;
    const arm = () => {
      if (armed) return;
      armed = true;
      const d = a.duration;
      if (d && isFinite(d) && d > 0.2) {
        setTimeout(fin, d * 1000 / (a.playbackRate || 1) + 2000);
      }
    };
    a.onloadedmetadata = arm;
    a.play().then(arm).catch(err => {
      /* 被浏览器拦下（无手势）：记下来，等手势后若这句还在播就补上；
         同时按"没有语音"的节奏放行，别让剧情卡住 */
      if (err && err.name === 'NotAllowedError') {
        blockedAudio.add(a);
        showAudioHint();
      }
      arm(); setTimeout(fin, 1500 / ST.speed);
    });
  });
}

/* ================= 指令分派 =================
 * 注意：画面/文字/语音指令只「启动」并把 Promise 塞进 pendingAll，
 * 真正等待只发生在 WaitMotion / Wait 上。
 */
const P = p => { if (p && typeof p.then === 'function') ST.pendingAll.push(p); return p; };

/* 同一句「演出批」里的背景染色跟着画面特效一起上屏。
   剧本 char_190 p3#105：618 `ShowScreenEffect{冷気,Time:0}` → 622
   `MulColorBackground{r150,g150,b255,Time:1}` → 625 台词。播放器是逐条
   立即上屏，于是雾先到、滤镜晚 0.2 秒在句中「啪」地出现 —— 用户指出的
   段落感。游戏客户端是把这批视觉状态在切句瞬间一起提交的。 */
const MUL_EARLY = new Set();
function syncBatchMul(midx, fx) {
  if (midx == null || !ST.methods || !ST.methods.length) return;
  if (MUL_EARLY.size > 64) MUL_EARLY.clear();
  const t = num(fx.Time, 0);
  for (let i = midx + 1; i < ST.methods.length; i++) {
    const x = ST.methods[i];
    const M = x.Method;
    if (M === 'ShowMessage') break;            // 只提前到本句台词之前
    /* ⚠ 绝不能跨过换背景提前应用：MulColorBackground 是给「当前 #bgLayer
       里那张 <img>」上色的，换背景会替换这张 img。
       char_221 第6段第20句：150 ShowScreenEffectBack → 151 ShowBackground
       → 157 MulColorBackground{r255,g100,b100} 红光。以前在 150 就把滤镜
       挂到旧图上、又标记 157 已处理，新图永远没染色 —— 用户反馈「首次
       启动从播放记录自动播放到这句红光不生效，切句后又出来」（切句走
       seekTo，会清空标记并按「先背景后滤镜」重放，所以又正常）。 */
    if (M === 'ShowBackground' || M === 'ShowDoubleBackground'
        || M === 'ShowDoubleBackgroundOffset' || M === 'HideBackground'
        || M === 'ShowEventCg' || M === 'HideEventCg') break;
    if (M === 'MulColorBackground') {
      mulColorBg({ ...x, Time: t });            // 与画面特效同一条淡入时间线
      MUL_EARLY.add(i);
    }
  }
}

function runOne(m, midx, isSeek) {
  const M = m.Method;
  switch (M) {
    /* --- 画面：启动即返回 --- */
    case 'ShowBackground': P(setBackground(m.BackImage, m)); return;
    /* 换场把画面特效收掉：无名特效没有"关闭"指令，游戏里也是靠换场消失的
       （char_204 第 1 段：速度线 → HideBackground 转场）。 */
    case 'HideBackground':
      stopScreff('front', 150); stopScreff('back', 150);
      P(hideBackground(m)); return;
    case 'ShowDoubleBackground':
    case 'ShowDoubleBackgroundOffset':
      P(setDoubleBackground(m.LBackImage, m.RBackImage)); return;
    case 'MulColorBackground':
      if (MUL_EARLY.delete(midx)) return;   // 已随同句画面特效一起上屏
      mulColorBg(m); return;
    case 'ShowStand': P(showStand(m)); return;
    case 'ShowStandAndSit': P(showStandAndSit(m)); return;
    case 'ShowStandFull': P(showStandFull(m)); return;
    case 'HideStand': P(hideStand(m)); return;
    case 'MotionStand': P(motionStand(m)); return;
    case 'MoveStand': P(moveStand(m)); return;
    case 'ShakeStand': shakeStand(m); return;
    case 'MulStand': mulStand(m); return;
    case 'ShowEventCg': P(setCg(m.EventImage, num(m.Time, .5))); return;
    case 'HideEventCg': P(setCg('', num(m.Time, .3))); return;
    case 'StareEventCG': P(stareCg(m, false)); return;
    case 'EndStareEventCG': P(stareCg(m, false)); return;
    case 'ZoomInEventCG':
    case 'FastZoomInEventCG': P(zoomCg(m, false)); return;
    /* --- 文字 --- */
    case 'ShowMessageWindow':
      // VoiceMark: ○ 有配音 / ● 无配音（主角）
      ST.voiceHas = (m.VoiceMark === '○');
      ST.curName = spkName(m);
      autoTalk(ST.curName);       // 说话人以外的立绘压暗（不依赖 TalkCharacter）
      P(showWindow(m));
      return;
    case 'HideMessageWindow': P(hideWindow(m)); return;
    case 'ShowMessage': {
      /* 正文保留 <sprite=0>（要画成心形图标）；停顿计时仍按纯文本长度算。 */
      const text = lineRich(m);
      const plain = cleanText(text);
      const voiceP = ST.voiceP;          // 仅当本句确实有 VOICE 指令时非空
      const voiceAudio = ST.voice;       // 本句对应的音频对象
      ST.voiceP = null;
      const hasVoice = ST.voiceHas && !!voiceP;
      if (midx != null) ST.curMsgIdx = midx;   // 供“暂停后继续”定位
      // 播放进度：每显示一句记一次（内存立即更新，"播放记录"与自动续播都靠它）
      noteProgress();
      if (!isSeek && midx != null && ST.lineMap) {
        const gi = ST.lineMap[midx];
        if (gi != null) focusLine(gi);
      }
      // 快进（按住 Ctrl）：直接落字，不播语音、不停顿
      if (ST.rush) {
        renderMsg($('#msgText'), text);
        ST.typing = false;
        return;
      }
      const gen = ST.run;
      P((async () => {
        if (hasVoice) {
          /* 有配音：等待时长完全由语音长度决定
           * 打字机与语音并行，语音播完立即补齐文字，再停「语音后停顿」 */
          const typeP = SET.instantText
            ? (renderMsg($('#msgText'), text), Promise.resolve())
            : typeText(text);
          await voiceP;
          if (gen !== ST.run) return;      // 已被跳转/暂停取代

          /* 双保险：Promise 可能因 duration 误判提前 resolve，
             以音频对象的真实播放状态为准，确保这一句真的播完 */
          if (voiceAudio && !voiceAudio.paused && !voiceAudio.ended
              && voiceAudio.currentTime > 0) {
            await new Promise(res => {
              let done = false;
              const fin2 = () => { if (!done) { done = true; res(); } };
              voiceAudio.addEventListener('ended', fin2, { once: true });
              voiceAudio.addEventListener('pause', fin2, { once: true });
              setTimeout(fin2, 30000);
            });
          }
          ST.typeSkip = true;          // 强制补全剩余文字
          await typeP;
          if (gen !== ST.run) return;
          await wait(SET.pauseAfterVoice);
        } else {
          /* 无配音：打字机 + 按字符数给阅读时间 */
          if (SET.instantText) {
            renderMsg($('#msgText'), text);
            await wait(0);
          } else {
            await typeText(text);
          }
          if (gen !== ST.run) return;
          await wait(SET.pauseBase + plain.length * SET.pausePerChar);
        }
      })());
      return;
    }
    /* --- 语音 --- */
    case 'PlayVoice':          // 150 条，字段与 VOICE 完全一致，以前漏了这条别名
    case 'VOICE':
      if (ST.fastForward || ST.rush) return;   // 跳转重放 / 快进时不播语音
      if (m.Voice) {
        ST.voiceHas = true;
        ST.voiceP = playVoice(m.Voice);   // 只记录，等待交给 ShowMessage
      }
      return;
    /* --- 同步点 --- */
    case 'WaitMotion': {
      const all = ST.pendingAll.slice();
      ST.pendingAll.length = 0;
      return Promise.all(all).then(() => undefined);
    }
    /* Wait 的 Time=100（漫画/演出里 696 处）同样是「等玩家点击」哨兵：
       真等 100 秒就等于卡死，这里按 2 秒算（自动播放时的翻页节奏）。 */
    case 'Wait': return wait(timeMs(m.Time, 500, 2000));
    /* --- 音频 --- */
    case 'PlayMusic':
      if (!ST.fastForward) playMusic(m); return;
    case 'StopMusic': stopMusic(m); return;
    case 'PlaySound':
      if (!ST.fastForward) playSe(m); return;
    case 'PlayLoopSound':
      if (!ST.fastForward) playLoopSe(m); return;
    case 'StopLoopSound': stopLoopSe(); return;
    /* --- 其它特效 --- */
    case 'Shake': P(shakeScreen(m)); return;
    case 'ScreenFlash': P(screenFlash(m)); return;
    case 'ScreenFlashIn': flashIn(m); return;
    case 'ScreenFlashOut': flashOut(m); return;
    case 'SetDrawModeSepia': setDrawMode('sepia'); return;
    case 'SetDrawModeGrayscale': setDrawMode('gray'); return;
    case 'SetDrawModeDefault': setDrawMode(''); return;
    case 'ShowPlace': P(showPlace(m)); return;
    case 'ShowStandEffect': showStandEffect(m); return;
    case 'ShowScreenEffect':
      if (!isSeek) syncBatchMul(midx, m);
      showScreenEffect(m, false); return;
    case 'ShowScreenEffectBack':
      if (!isSeek) syncBatchMul(midx, m);
      showScreenEffect(m, true); return;
    case 'ToUpper': $('#msgText').style.fontSize = 'calc(var(--msgFS,21px) * 1.24)'; return;
    case 'ToLower': $('#msgText').style.fontSize = ''; return;
    case 'ZoomOutEventCG': {
      const img = cgImg();
      if (img) {
        img.style.transition = `transform ${num(m.Time, .5)}s ease`;
        img.style.transform = 'scale(1)';
        img.style.filter = '';
      }
      return;
    }
    case 'SwapStand': swapStand(m); return;
    case 'TalkCharacter': talkCharacter(m); return;
    /* ClearTalkCharacter = 显式区间的结束：从这里往后重新交给 autoTalk 猜 */
    case 'ClearTalkCharacter':
      ST.talkExplicit = false;
      ST.talk = ['1', '1', '1'];
      applyTalk();
      return;
    default: return;
  }
}

function showPlace(m) {
  const L = $('#placeLayer');
  L.querySelector('span').textContent = m.PlaceName || '';
  L.style.opacity = 1;
  return wait(1800).then(() => { L.style.opacity = 0; return wait(400); });
}

/* ================= 本段文本列表（全量 + 分页 + 跟随播放） ================= */
const esc = s => String(s || '').replace(/[&<>]/g, c =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
const PAGE_SIZE = 40;

function buildLineIndex() {
  const out = [];
  let name = '', rawName = '';
  ST.methods.forEach((m, i) => {
    if (m.Method === 'ShowMessageWindow') {
      name = spkName(m);
      /* 头像映射认的是剧本原名（日文），who 是本地化后的显示名。分享图按 who
         去 avResolve 会查不到角色 —— 所以这里把原名一并留着。 */
      rawName = m.Name || '';
    } else if (m.Method === 'ShowMessage') {
      out.push({ midx: i, who: name, raw: rawName, text: lineText(m) });
    }
  });
  ST.allLines = out;
  ST.lineMap = {};
  out.forEach((l, i) => { ST.lineMap[l.midx] = i; });
  ST.linePage = 0;
  ST.curLine = -1;
  buildTimeIndex();
  renderLineList();
}

/* ---- 时间轴（只给进度条气泡用）----
 * 逐句演出**没有客观时长**：打字机速度、语音长短、玩家点快慢都在变，所以这里不统计
 * 墙钟时间，而是按台本量静态推算一条时间轴 —— 用来回答"这段大概多长、我现在大概在
 * 几分几秒"，跟视频进度条语义一致。基础停留 0.4s + 每字 0.07s + 带语音的句子多给 1.6s。 */
const SEC_BASE = 0.4, SEC_PER_CHAR = 0.07, SEC_VOICE = 1.6;
function buildTimeIndex() {
  const lines = ST.allLines || [];
  const acc = new Float64Array(lines.length + 1);   // acc[i] = 第 i+1 句开始时的累计秒
  let t = 0;
  for (let i = 0; i < lines.length; i++) {
    const midx = lines[i].midx;
    const prev = ST.methods[midx - 1];
    const voice = !!(prev && prev.Method === 'VOICE' && prev.Voice);
    const n = String(lines[i].text || '').replace(/\s+/g, '').length;
    t += SEC_BASE + n * SEC_PER_CHAR + (voice ? SEC_VOICE : 0);
    acc[i + 1] = t;
  }
  ST.timeIdx = acc;
}
/** 第 no 句（1 基）开始时的估算毫秒；no=0 → 0 */
function timeAtLine(no) {
  const a = ST.timeIdx;
  if (!a || a.length < 2) return 0;
  const i = Math.max(0, Math.min(a.length - 1, no | 0));
  return a[i] * 1000;
}
/** 本段估算总时长（毫秒） */
function partTimeMs() {
  const a = ST.timeIdx;
  return a && a.length ? a[a.length - 1] * 1000 : 0;
}

function renderLineList() {
  const box = $('#hList');
  if (!box) return;
  const total = ST.allLines.length;
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  if (ST.linePage >= pages) ST.linePage = pages - 1;
  if (ST.linePage < 0) ST.linePage = 0;
  const start = ST.linePage * PAGE_SIZE;
  const items = ST.allLines.slice(start, start + PAGE_SIZE);
  box.innerHTML = '';
  items.forEach((l, k) => {
    const gi = start + k;
    const d = document.createElement('div');
    d.className = 'hItem' + (l.who ? '' : ' narr') + (gi === ST.curLine ? ' on' : '');
    d.dataset.gi = gi;
    d.innerHTML = `<span class="hw">${esc(l.who) || '旁白'}</span>` +
      `<span class="ht">${esc(l.text)}</span>` +
      `<span class="hcpy2" title="只复制台词">💬</span>` +
      `<span class="hcpy" title="复制这句（含定位信息）">⧉</span>`;
    d.onclick = () => seekTo(l.midx);
    d.querySelector('.hcpy2').onclick = ev => {
      ev.stopPropagation();
      copyText(l.text, '已复制台词');
    };
    d.querySelector('.hcpy').onclick = ev => {
      ev.stopPropagation();
      const head = `${storyTitle(S.key)} / 第${ST.part + 1}段 第${gi + 1}句`;
      const voice = ST.methods[l.midx - 1] && ST.methods[l.midx - 1].Method === 'VOICE'
        ? ST.methods[l.midx - 1].Voice : '';
      copyText(`${head}\n${l.who || '旁白'}：${l.text}` + (voice ? `\n[voice: ${voice}]` : ''),
        '已复制这句');
    };
    box.appendChild(d);
  });
  const pager = $('#hPager');
  pager.innerHTML = '';
  if (pages > 1) {
    pager.innerHTML =
      `<button data-p="-1" ${ST.linePage === 0 ? 'disabled' : ''}>◀</button>` +
      `<span>${ST.linePage + 1} / ${pages}</span>` +
      `<button data-p="1" ${ST.linePage >= pages - 1 ? 'disabled' : ''}>▶</button>`;
    pager.querySelectorAll('button').forEach(b => {
      b.onclick = () => { ST.linePage += +b.dataset.p; renderLineList(); };
    });
  }
  const cnt = $('#hCount');
  if (cnt) cnt.textContent = `${total} 句`;
}

function focusLine(gi) {
  if (gi == null || gi < 0 || gi >= ST.allLines.length) return;
  ST.curLine = gi;
  const page = Math.floor(gi / PAGE_SIZE);
  if (page !== ST.linePage) {
    ST.linePage = page;
    renderLineList();
  }
  const box = $('#hList');
  box.querySelectorAll('.hItem').forEach(e =>
    e.classList.toggle('on', +e.dataset.gi === gi));
  const el = box.querySelector(`.hItem[data-gi="${gi}"]`);
  if (el) el.scrollIntoView({ block: 'nearest' });
}

/* ---- 跳转：只重放「画面状态」类指令，不碰文字与音频 ---- */
/* 新指令先归类，别等用户发现再补 —— 手动切句 = 从段首重建目标句的状态，
   自动播放 = 逐条顺序执行，任何一条归错类都会变成「只有手动出问题」：
     A. 持续状态（到目标句仍然成立）→ 必须进 REPLAY 或在 seekTo 里按最终
        状态重放：背景/CG、立绘在场与站位、**MotionStand 的移動/座る/立つ**、
        染色、字号、说话人压暗、镜头缩放、全屏立绘。
     B. 一次性演出（只在那一瞬）→ FX_REPLAY_ONCE，仅补目标句区间：
        弹出/点头/抖动/闪屏/气泡/地点牌/音效。
     C. 控制流（Wait / WaitMotion / ShowMessage*）→ 两条路径各有一套。
     D. 音频状态（PlayMusic / StopMusic / Loop）→ restoreAudioAt 补最终状态；
        VOICE / PlayVoice 由目标句补播。 */
/* 镜头指令也必须重放：otherwise「上一句」回到的还是当前这一句的缩放状态，
   玩家想对比前后两句的画面就看不出差别（2026-11-08 用户反馈）。 */
const CAM_REPLAY = new Set(['ZoomInEventCG', 'FastZoomInEventCG',
  'StareEventCG', 'EndStareEventCG', 'ZoomOutEventCG']);
const REPLAY = new Set([
  'ShowBackground', 'HideBackground', 'ShowDoubleBackground',
  'ShowDoubleBackgroundOffset', 'MulColorBackground',
  'ShowStand', 'ShowStandAndSit', 'HideStand', 'MoveStand', 'MulStand',
  'ShowEventCg', 'HideEventCg',
  'SetDrawModeSepia', 'SetDrawModeGrayscale', 'SetDrawModeDefault',
  'TalkCharacter', 'ClearTalkCharacter',
  // 画面特效是「持续到被清除」的：跳转后必须按顺序重放开/关两条，
  // 否则跳过去要么一片空白、要么残留上一句的光。表情符号（ShowStandEffect）
  // 是一次性动画，故意不在这里 —— 重放会让它每次都重新冒出来。
  'ShowScreenEffect', 'ShowScreenEffectBack',
  /* 下面四条同样是**持续状态**，不是"当时那一下"：
     全屏立绘（ShowStandFull）、立绘互换站位（SwapStand）、
     台词字号放大/还原（ToUpper/ToLower）。
     `resetStage` 会清空 #standLayer、把 #msgText 的 fontSize 复位，
     只有按整段顺序重放才能还原。以前它们只挂在 FX_REPLAY_ONCE 上
     （只补目标句区间那一条），整段更早发生的就永远不恢复 ——
     全站统计 ToUpper 28551 句 / ToLower 898 / SwapStand 128 / ShowStandFull 62。
     一次性动画（Shake / ScreenFlash / ShowStandEffect / 弹出·点头…）仍留在
     FX_REPLAY_ONCE，别混进来。MotionStand 按动作拆开：移動/座る/立つ 是持续
     状态（在 seekTo 里逐条瞬时重放），其余动作才是一次性的。 */
  'ShowStandFull', 'SwapStand', 'ToUpper', 'ToLower',
  ...CAM_REPLAY,
]);
/* 背景/CG 这两类只重放「最后一条」：中间的先 Show 再 Hide 再 Show 会互相抵消，
   逐条重放等于把同一张图拆了建好几次，每一次都可能有一帧没有图（闪黑）。 */
const BG_REPLAY = new Set(['ShowBackground', 'HideBackground',
  'ShowDoubleBackground', 'ShowDoubleBackgroundOffset']);
const CG_REPLAY = new Set(['ShowEventCg', 'HideEventCg']);

/* 切上一句/下一句时，游戏会把**目标句附带的**一次性演出重新演一遍。
   REPLAY 只负责"状态恢复"（背景 / 立绘 / CG / 持续型特效的最终状态），
   下面这些是"当时那一下"的效果，重放时会整段跳过：
     气泡、画面特效入场、画面/立绘震动、闪屏、地点牌、SE、字号变化…
   所以 seekTo 单独收集目标句区间内的这些指令，等状态重建完按原顺序
   用正常入口 runOne() 再跑一次。

   不收：WaitMotion / Wait / ShowMessage* 等控制流（会阻塞或改台词），
   PlayMusic / PlayLoopSound 等持续音频（由 restoreAudioAt 恢复状态，
   重播会让音乐重新起头）。VOICE 已有专门的补播。 */
const FX_REPLAY_ONCE = new Set([
  'ShowStandEffect', 'ShowScreenEffect', 'ShowScreenEffectBack',
  'Shake', 'ShakeStand', 'MotionStand',
  'ScreenFlash', 'ScreenFlashIn', 'ScreenFlashOut',
  'ShowPlace', 'PlaySound',
  /* ToUpper/ToLower、SwapStand、ShowStandFull 已移入 REPLAY：
     它们是持续状态，按整段顺序重放才对；放这里只补目标句区间那一条，
     整段更早发生的状态就丢了（见 REPLAY 里的说明）。
     ZoomOutEventCG 也已移入 CAM_REPLAY：拉远是镜头**状态**，不是一次性演出 ——
     留在本表时 seek 只认最后一条 In/Stare，镜头已经拉远的句子会被重新推近
     （char_5 第6段第205句，2026-12-07 审计发现）。 */
]);

function hideStandInstant(m) {
  const key = (m.Position && m.Position !== 'All') ? m.Position : null;
  const targets = key ? [key] : Array.from(ST.stands.keys());
  for (const k of targets) {
    const el = ST.stands.get(k);
    if (el) { el.remove(); ST.stands.delete(k); }
  }
  updateStandScale();
}

/** 同步重建单条画面状态（不等待任何动画） */
function replayOne(m) {
  switch (m.Method) {
    case 'ShowBackground': setBackground(m.BackImage, m); break;
    case 'HideBackground': hideBackground(m); break;
    case 'ShowDoubleBackground':
    case 'ShowDoubleBackgroundOffset':
      setDoubleBackground(m.LBackImage, m.RBackImage); break;
    case 'MulColorBackground': mulColorBg(m); break;
    case 'ShowStand': showStand(m, true); break;
    case 'ShowStandAndSit': {
      showStand(m, true);
      const el = ST.stands.get(m.Position || 'Center');
      if (el) el.classList.add('sit');
      break;
    }
    case 'HideStand': hideStandInstant(m); break;
    case 'MoveStand': {
      const from = m.PositionFrom || 'Center';
      const to = m.PositionTo || 'Center';
      const el = ST.stands.get(from);
      if (el) {
        placeStand(el, to);
        ST.stands.delete(from);
        ST.stands.set(to, el);
      }
      break;
    }
    /* 恢复现场：染色直接落到目标值，不再按剧本 Time 淡入一遍（否则每切一句
       立绘都从原色渐变过去，看着就是闪） */
    case 'MulStand': mulStand({ ...m, Time: 0 }); break;
    case 'TalkCharacter': talkCharacter(m); break;
    case 'ClearTalkCharacter':
      ST.talkExplicit = false;
      ST.talk = ['1', '1', '1'];
      applyTalk();
      break;
    /* 特效：逐条重放开/关，最终状态自然正确（同层只会剩最后一个开着的）。
       Name 为空的清除指令也会被重放，所以"跳过去之后光还挂着"的问题一并解决。 */
    case 'ShowScreenEffect': showScreenEffect(m, false); break;
    case 'ShowScreenEffectBack': showScreenEffect(m, true); break;
    case 'ShowEventCg': setCg(m.EventImage, 0.01); break;
    /* Time 带上：Time=0 的 25 条仍是硬切，其余（882 条 0.75s）淡出 */
    case 'HideEventCg': setCg('', num(m.Time, 0.3)); break;
    /* 镜头：跳转重放要**瞬时**落到该句应有的状态（不演 6 秒推镜、不等待） */
    case 'ZoomInEventCG':
    case 'FastZoomInEventCG': zoomCg(m, true); break;
    case 'StareEventCG':
    case 'EndStareEventCG': stareCg(m, true); break;
    /* 拉远是**镜头状态**：跳到镜头已经拉远之后的句子时必须复位，
       不能把更早的 Stare/ZoomIn 又套回去（见 FX_REPLAY_ONCE 的说明）。 */
    case 'ZoomOutEventCG': {
      const img = cgImg();
      if (img) {
        img.style.transition = 'none';
        img.style.transform = 'scale(1)';
        img.style.filter = '';
      }
      break;
    }
    case 'SetDrawModeSepia': setDrawMode('sepia'); break;
    case 'SetDrawModeGrayscale': setDrawMode('gray'); break;
    case 'SetDrawModeDefault': setDrawMode(''); break;
    /* 持续状态：按整段顺序重放，最后一条自然生效 */
    case 'ShowStandFull': showStandFull(m, true); break;
    case 'SwapStand': swapStand(m); break;
    case 'ToUpper': $('#msgText').style.fontSize = 'calc(var(--msgFS,21px) * 1.24)'; break;
    case 'ToLower': $('#msgText').style.fontSize = ''; break;
  }
}

let seeking = false;
/* 上一次「带软转场的切句」时刻：连点/快进时据此退回硬切（见 seekTo）。 */
let _lastSoftSeekAt = 0;

/** 跳转后补"音频状态"：[0, midx) 里的 PlayMusic / StopMusic / PlayLoopSound /
 *  StopLoopSound 都被"不碰音频"的跳转跳过了，不补就会出现——
 *  从播放记录回到上次位置、拖进度条、点右侧句子跳转 → **一点 BGM 都没有**
 *  （2026-11-03 用户反馈；尤其是从列表点进来时 openStory 已经 stopAll 把音乐关掉了）。
 *
 *  只补"状态"，不补一次性音效（PlaySound）：那是"当时那一下"的效果，
 *  隔了几十句再响一次反而怪。
 *  同一首还在放时 playMusic 会直接续上（内部按 src 去重），所以逐句跳不会重起音乐。 */
function restoreAudioAt(midx, keepPaused) {
  let music = null, loop = null, sawMusic = false;
  for (let i = 0; i < midx; i++) {
    const m = ST.methods[i];
    switch (m.Method) {
      case 'PlayMusic': music = m; sawMusic = true; break;
      case 'StopMusic': music = null; sawMusic = true; break;
      case 'PlayLoopSound': loop = m; break;
      case 'StopLoopSound': loop = null; break;
    }
  }
  /* 本段前缀一条音乐指令都没有 = BGM 是上一段留下来的：playPart 只停循环音效
     和语音，**不动 BGM**，正常播放到这里时那首还在放。以前 music=null 就
     stopMusic，跳到这种句子会把 BGM 掐掉；直接从侧栏打开某一段也永远没有
     前一段的 BGM（全站 1642 个句界命中，2026-12-07 审计发现）。
     往前找最后的 PlayMusic / StopMusic；遇到 StopMusic 或从未有过 = 该静音。 */
  if (!sawMusic) {
    outer: for (let pi = ST.part - 1; pi >= 0; pi--) {
      const pm = S.data.parts[pi].methods;
      for (let i = pm.length - 1; i >= 0; i--) {
        const M = pm[i].Method;
        if (M === 'PlayMusic') { music = pm[i]; break outer; }
        if (M === 'StopMusic') { music = null; break outer; }
      }
    }
  }
  // 音乐：目标位置"应该正在放的那首"；目标位置本来就没有音乐，就把上一段留下的收掉
  if (music && SFX[music.Music]) playMusic(music);
  else if (!music && bgmAudio) stopMusic({ FadeTime: 0.25 });
  // 循环音效（雨声/机械声）：同样按最后一次状态恢复，同一段就继续放着
  if (loop && SFX[loop.Sound]) {
    const src = SFX[loop.Sound];
    if (!(loopSe && loopSe.dataset.src === src && !loopSe.paused)) playLoopSe(loop);
  } else if (loopSe) stopLoopSe();
  // 暂停状态下拖进度条：状态照建、声音先按住，等用户点播放由 resumeAudio 续上
  if (keepPaused) {
    if (bgmAudio) { try { bgmAudio.pause(); } catch (e) { } }
    if (loopSe) { try { loopSe.pause(); } catch (e) { } }
  }
}

/* 当前段开始前，台上「应该」还留着哪张 CG。
 *
 * 不能只往前找最后一条 CG 指令：normal 播放换段时 resetStage 会把遗留 CG 标成
 * stale，本段第一次 ShowBackground 会把它收掉（dropCgForBg）。所以上一段即使
 * 没有 HideEventCg，只要开场换过背景，那张继承来的 CG 其实已经不在了。
 * 这里按**从第 1 段到当前段之前**的顺序折一遍：每进一段先把上台的 CG 标 stale，
 * ShowBackground 收 stale CG，ShowEventCg/HideEventCg 改状态。
 * 返回 null = 目标段开始时不该有 CG。 */
function cgBeforePart(partIndex) {
  let cg = null, stale = false;
  for (let p = 0; p < partIndex; p++) {
    if (cg) stale = true;                 // 换段：遗留 CG 重新变成 stale
    for (const m of S.data.parts[p].methods) {
      const M = m.Method;
      if (M === 'ShowBackground' || M === 'ShowDoubleBackground'
          || M === 'ShowDoubleBackgroundOffset') {
        if (stale) { cg = null; stale = false; }
      } else if (M === 'ShowEventCg') { cg = m; stale = false; }
      else if (M === 'HideEventCg') { cg = null; stale = false; }
    }
  }
  return cg;
}

/* ===== 跳句重建状态清单（改 seekTo 前逐条对照，别只修被反馈的那一条） =====
   目标：`seekTo(midx)` 之后的画面/声音 == 自动播放到第 midx 条指令时的状态。
   每次改动都要问：这条状态"有"的时候怎么补，"没有"的时候怎么清？
     1. 背景：前缀最后一条背景指令；前缀没有 → 继承上一段**最终状态**
        （HideBackground 也算，不能再越过它去借更早的 Show）。
     2. CG：前缀最后一条 CG 指令；前缀没有 → cgBeforePart() 折出的遗留 CG
        （换段后是 stale，本段第一次换背景会收掉）；两样都没有 → 显式清空。
     3. 画面特效：每层最后一条开/关；HideBackground 清两层；
        一次性特效只补目标句批次，不按"持续状态"恢复。
     4. 背景滤镜：最后一条背景之后的 MulColorBackground；换背景即失效。
     5. 闪屏：最后一条 ScreenFlashIn / Out。
     6. 立绘：按前缀顺序重放 Show/Hide/Move/Mul/Swap/ShowStandFull 与
        移動/座る/立つ；TalkCharacter / DrawMode / 字号同理。
     7. 窗口/名条：最后一次 ShowMessageWindow / HideMessageWindow 决定开合，
        名字与配音标记取最后一条 ShowMessageWindow。
     8. 音频：BGM 取前缀最后状态；前缀没有 → 继承上一段（playPart 不动 BGM）；
        PlayLoopSound 不跨段（playPart 会显式停）。
     9. 镜头：最后一条 ZoomIn / FastZoomIn / ZoomOut / Stare / EndStare
        —— ZoomOut 也是持续状态，不能当一次性演出跳过。
    10. 反向清理：目标位置本该**没有**的背景/CG/特效，必须显式撤掉；
        resetStage({keepVisual:true}) 会把画面留着，不清就是"后来的状态"残留。
*/

/* 跳到某条台词：重建画面状态后从该句继续播 */
async function seekTo(midx, opt) {
  MUL_EARLY.clear();               // 跳转后重新按目标句重放，别留旧的"已提前"标记
  if (seeking || !ST.methods.length) return;
  if (midx == null || midx < 0 || midx >= ST.methods.length) return;
  /* opt.keepPaused：跳过去但**不自动播**（暂停时点进度条用）。
     「自动」关掉时，方向键 / 文本列表点句子都只定位到那一句、停着等下一次操作，
     否则"关了自动播放，点一下下一句又被连着播下去"（2026-11-10 反馈的延续）。
     明确要求连续播放的入口（恢复观看进度、切语言重放、自动化测试钩子）传 forceResume。 */
  const resume = !(opt && opt.keepPaused)
    && (ST.auto || !!(opt && opt.forceResume));
  seeking = true;
  try {
    haltLoop();                    // 只杀循环与语音，保留 BGM
    resumeAudio();                 // 暂停时挂起的 BGM/循环音效续上
    ST.typeSkip = true;            // 掐断还在跑的打字机
    /* 切上一句/下一句时游戏会把**目标句附带的**表情符号重新演一次。
       ShowStandEffect 故意不在 REPLAY 里（否则历史气泡会全部冒出来），
       所以先清掉旧气泡，重放结束后单独播目标句那一条。 */
    stopStandEffect(0);
    resetStage({ keepVisual: true });   // 背景/CG 先留在台上，别拆了再建（会闪黑）
    ST.fastForward = true;
    /* 记下"跳转前层上挂着的是哪一个"，后面据此判断这条特效是这次跳转新生的
       还是历史遗留 —— 新生的（目标句自带的 pendingFx）绝不能当残影清掉。 */
    const liveFrontAtStart = screffLive.front;
    const liveBackAtStart = screffLive.back;

    // 1) 同步重建画面状态（几百条指令也就几十毫秒）
    /* 背景/CG 只重放最终状态：中间的先 Show 再 Hide 再 Show 会互相抵消，
       逐条重放等于把同一张图拆了建好几次，每次都可能有一帧没图（闪黑）。
       MulColorBackground 是给当前背景上色的，只补在最后一条背景指令之后。 */
    /* 目标句区间 = 上一条 ShowMessage 之后 ~ midx。实测全站气泡指令都在
       目标句 ShowMessage 之前 3~13 条、且位于上一条之后。只取这个区间，
       既不会重播历史上所有演出，也不会把很久以前没关掉的特效重新冒出来；
       区间内的空名清除指令按原顺序一起重放，最终状态自然正确。 */
    let prevMsg = -1;
    for (let i = midx - 1; i >= 0; i--) {
      if (ST.methods[i].Method === 'ShowMessage') { prevMsg = i; break; }
    }
    const pendingFx = [];
    for (let i = prevMsg + 1; i < midx; i++) {
      const mk = ST.methods[i];
      if (!FX_REPLAY_ONCE.has(mk.Method)) continue;
      /* 移動 / 座る / 立つ 是持续状态，已在上面逐条重放里瞬时落定；
         这里再当一次性演出重播会**位移两遍**。只有弹出/点头等一次性动作才补演。 */
      if (mk.Method === 'MotionStand') {
        const mo = mk.Motion || '';
        if (mo === '移動' || mo === '座る' || mo === '立つ') continue;
      }
      pendingFx.push({ i, m: mk });
    }
    let lastBg = null, lastCg = null, lastCam = null, lastFlash = null;
    /* 这一段里到底有没有出现过背景/CG 指令。没有出现 ≠ 应该没有背景：
       很多段落是「沿用上一段的场景」，段内一条 ShowBackground 都没写
       （char_204 第 2 段第 61 句就是这样）。以前没碰到就按「该处无背景」
       把层清空，表现是快进/跳转过去突然黑屏、回上一句又有了。 */
    let sawBg = false, sawCg = false;
    const muls = [];
    /* 两层各只记**最后一条**画面特效指令（同背景/CG 的口径）。
       画面特效是「开着一直到被清除」，逐条重放会把「清除 → 再开」也演一遍，
       中间那一下就是每切一次句子空想雾闪一下的根源（2026-11-09 反馈）。
       只应用最终状态：层已经挂着同一个 prefab 时 showScreenEffect 直接复用，
       DOM 一动不动；一条都没碰过则说明目标位置本来就不该有。 */
    let lastFrontFx = null, lastBackFx = null;
    for (let i = 0; i < midx; i++) {
      const m = ST.methods[i];
      const M = m.Method;
      if (M === 'ShowScreenEffect') { lastFrontFx = m; continue; }
      if (M === 'ShowScreenEffectBack') { lastBackFx = m; continue; }
      /* 换场会停掉两层画面特效（runOne 的 HideBackground：无名特效没有关闭
         指令，游戏里也是靠换场消失的）。跳句重放必须用同样的口径清掉记录：
         否则目标句在换场之后、但之前开过的特效会被 keepFx 当成"还挂着"补回来
         —— 浴衣のシリカ 第4段第65句：第37句的「集中線」在 HideBackground 时
         已经消失，往回切一句却被恢复，白线一直停在画面上，切句/刷新都消不掉
         （2026-12-07 用户反馈）。 */
      if (M === 'HideBackground') { lastFrontFx = lastBackFx = null; }
      /* ScreenFlashIn / Out 是**跨句**的一对（In 亮起、若干句后 Out 才灭）。
         只重播目标句区间会漏掉更早的 In，或把已灭的闪屏又点亮。
         所以这里额外记全区间最后一次，重播后按它落到最终状态。 */
      if (M === 'ScreenFlashIn' || M === 'ScreenFlashOut') {
        lastFlash = { i, m };
        continue;
      }
      /* MotionStand 的「移動 / 座る / 立つ」改的是**持续状态**（立绘落点），
         不是"当时那一下"：以前只在 FX_REPLAY_ONCE 里补目标句区间那一条，
         更早发生的位移一跨句就丢 —— 坐下的人又站着、后退半步回到原位
         （全站 3238 条移動 / 122 条座る / 78 条立つ）。这里按原顺序瞬时重放；
         后面的 ShowStand 复用同一个元素时也会带着这份位移（与自动播放一致）。 */
      if (M === 'MotionStand') {
        const mo = m.Motion || '';
        if (mo === '移動' || mo === '座る' || mo === '立つ') {
          try { motionStand(m, true); } catch (e) { }
        }
        continue;
      }
      if (!REPLAY.has(M)) continue;
      if (BG_REPLAY.has(M)) { lastBg = { i, m }; sawBg = true; continue; }
      if (CG_REPLAY.has(M)) { lastCg = { i, m }; sawCg = true; continue; }
      if (CAM_REPLAY.has(M)) { lastCam = { i, m }; continue; }
      if (M === 'MulColorBackground') { muls.push({ i, m }); continue; }
      try { replayOne(m); } catch (e) { }
    }
    if (!sawBg) {
      /* 当前段（0..midx）一条背景指令都没有 = 沿用上一段的场景。直接快进/跳转
         到这种段（冷気那句 char_190 第 105 句就是）时背景黑屏 —— 因为台上
         从来就没放上过背景。向前一个段找最后一次背景状态补回来。
         ⚠ HideBackground 也算「背景状态」：上一段结束时是 Hide（黑场），
         这一段开头又没重新 Show，正常播放就是黑的。以前只往前找 Show*，
         会越过那个 Hide 把更早的背景重新铺上（全站 14 段命中，
         2026-12-07 审计发现）。 */
      outer: for (let pi = ST.part - 1; pi >= 0; pi--) {
        const pm = S.data.parts[pi].methods;
        for (let i = pm.length - 1; i >= 0; i--) {
          const M = pm[i].Method;
          if (M === 'HideBackground') { lastBg = null; break outer; }
          if (M === 'ShowBackground'
              || M === 'ShowDoubleBackground'
              || M === 'ShowDoubleBackgroundOffset') {
            /* i 属于**前一段**，不能拿来和当前段 muls 的 i 比大小：
               前段较长时会把当前段所有 MulColorBackground 判成"旧背景上的"
               而整批跳过，跳转后有 0.2~0.3 秒画面完全没染色（用户看到的
               「演出效果被清空一下」）。这里只借它的 m，索引记 -1。 */
            lastBg = { i: -1, m: pm[i] };
            break outer;
          }
        }
      }
    }
    /* CG 跨段继承：playPart 的 resetStage({keepVisual:true}) 会保留上一段
       结束时的 CG，正常播放进入这一段时它还在台上。但直接打开这一段 /
       刷新后恢复进度时台上是空的，而剧本这一段可能一条 CG 指令都没写
       （「其他」的 2 段包、角色第 6 段 CG 连续场景都是这样）。
       以前没有 CG 版的兜底，这些段一进来就是黑屏/背景，直到下一张 CG。
       只在本段**既没写过 CG、也没换过背景**时补：换过背景的话 resetStage
       的 stale 标记会让遗留 CG 退场（见 dropCgForBg），补了反而是错的。
       来源用 cgBeforePart() 折出的**真实遗留状态**，不是"最后一条 CG 指令"：
       上一段如果开场换过背景，那张继承 CG 早被收掉了，不能再补回来。 */
    if (!sawCg && !sawBg) {
      const cg = cgBeforePart(ST.part);
      if (cg) lastCg = { i: -1, m: cg };
    }
    /* 快进（按住 K / 长按）与连点时不走软转场：每 90ms 切一句，转场根本演不完，
       只会叠出一堆正在淡出的旧图（看着像闪）。快速推进要的是硬切。
       连续两次切句间隔太短（<260ms）也按硬切处理，理由相同。 */
    const softStep = !!(opt && opt.soft) && !ST.rush
      && (performance.now() - _lastSoftSeekAt > 260);
    if (softStep) _lastSoftSeekAt = performance.now();
    /* CG 必须先于背景落定：
       setBackground 会调 dropCgForBg 把 resetStage 标成 stale 的旧 CG 直接
       清掉。目标句本身还带着同一张 CG 时（CG 场景里逐句切就是这样），先放
       背景等于把台上那张 CG 删掉、再从 opacity:0 淡回来 —— 每切一句都露出
       一次背景（2026-11-24 用户反馈：ビートクイーン・リア 第6段所有切句都
       闪出背景图）。先 setCg 会清掉 stale 标记，后面的换背景就不会再抢它；
       同一张图还会走 setLayerImage 的「同图复用」分支，DOM 一动不动。 */
    if (lastCg) {
      /* i<0 是从上一段继承来的 CG：属于恢复现场，不演淡入（与背景同一口径） */
      const softCg = softStep && lastCg.i >= 0;
      const isShowCg = lastCg.m.Method === 'ShowEventCg';
      try {
        if (softCg && isShowCg) setCg(lastCg.m.EventImage, CG_SOFT_FADE, true);
        /* HideEventCg：955 条里 882 条 Time=0.75，以前重放直接清空，
           CG 一帧消失、背景硬切。Time=0 的仍按硬切。 */
        else if (softCg) setCg('', Math.min(num(lastCg.m.Time, 0.3), CG_SOFT_FADE), true);
        else replayOne(lastCg.m);
      } catch (e) { }
    } else if (!sawCg) {
      /* 本段前面一条 CG 指令都没有、上一段结束时也没有 CG = 目标位置就该没有 CG。
         但 resetStage({keepVisual:true}) 会保留台上那张图 —— 如果玩家是从**后面
         的 CG 句**往回跳，那张 CG 会一直挂着（正常播放这时早该没有了）。
         必须显式清掉，不能只靠"没有指令就不动 DOM"。 */
      try { replayOne({ Method: 'HideEventCg', Time: 0 }); } catch (e) { }
    }
    /* 相邻句切句（opt.soft）：换背景也保留转场。
       自动播放跑的是 ShowBackground 的 Time（32912 条里 21074 条 0.75s /
       6300 条 0.5s；1775 条 Time=0 是剧本自己写的硬切，保持硬切）；
       手动逐句走整段 seek 重放，被 fastForward 抹成一帧换掉，整个场景
       "闪"一下 —— 和 CG 差分是同一类问题。这里只给**本段内那一条**
       补转场（i<0 是从上一段借来的背景，属于恢复现场，照旧瞬时）。 */
    if (lastBg) {
      const bgT = num(lastBg.m.Time, 0);
      const softBg = softStep && lastBg.i >= 0 && bgT > 0;
      const bgM = softBg ? { ...lastBg.m, Time: Math.min(bgT, BG_SOFT_FADE) } : lastBg.m;
      try {
        if (softBg && lastBg.m.Method === 'ShowBackground') setBackground(bgM.BackImage, bgM, true);
        else if (softBg && lastBg.m.Method === 'HideBackground') hideBackground(bgM, true);
        else replayOne(lastBg.m);
      } catch (e) { }
    } else if (!sawBg) {
      /* 同上：本段前面没有背景指令、上一段结束时也是 Hide/从未有背景 = 目标位置
         就该是空的。从后面的场景往回跳时，台上那张背景必须撤掉（以前只"继承",
         从不"清空"，往回切会留着后来的场景）。上一段继承来的情况上面已填 lastBg。 */
      try { replayOne({ Method: 'HideBackground', Time: 0 }); } catch (e) { }
    }
    for (const x of muls) {
      if (lastBg && x.i < lastBg.i) continue;   // 旧背景上的颜色乘算已被最终背景替代
      /* 这是**恢复状态**，不是重演演出：剧本 `Time:1` 的染色淡入在跳转/切句时
         不该再跑一遍。resetStage 刚把 filter 复位成原色，若再花 1 秒慢慢染回去，
         用户看到的就是「演出效果被清空 0.x 秒，然后闪一下变成另一种效果」
         （2026-11-11 char_190 p3#105 冷気 / char_415 p3#36 邪気；游戏录屏里
         冷気是平滑淡入后一直保持，从不重建）。同一同步块里瞬间落到目标色，
         浏览器只绘制最终状态，中间那帧根本不会上屏。 */
      try { mulColorBg({ ...x.m, Time: 0 }); } catch (e) { }
    }
    /* 镜头最后应用：它写的是台上那张 <img> 的内联 transform，得等 CG 定下来才有效。
       镜头指令是绝对赋值（scale 覆盖，不是叠加），所以只取最后一条就是该句的最终画面；
       落在最后一条 CG 指令之前说明那张图早被换掉，忽略。 */
    if (lastCam && lastCam.i > (lastCg ? lastCg.i : -1)) {
      try { replayOne(lastCam.m); } catch (e) { }
    }
    ST.fastForward = false;
    /* 立绘/画面状态已重建完，这时才把目标句的一次性演出按原顺序重播一遍。
       放在 fastForward 之后：runOne 里的音频/特效才不会被"重放时跳过"，
       也不会被重放阶段的 resetStage 清掉。 */
    /* isSeek=true：这批是"重演目标句的一次性演出"，**不是**正常播放，
       不能让其中的 ShowScreenEffect 触发 syncBatchMul —— 那会把本句的
       MulColorBackground 再按剧本 Time 应用一次（上面已经用 Time:0 落定），
       于是切句时颜色重新淡入一遍。全站 32 处命中这个组合。 */
    for (const { i, m } of pendingFx) {
      try { runOne(m, i, true); } catch (e) { }
    }
    /* 画面特效：只把**最终状态**落到层上（开着的原地复用、该关的撤掉）。
       区间里一条都没碰过 = 目标位置本来就不该有，直接清掉（不留残影）。
       ⚠ 一次性特效**不能**这样"恢复"：它播完就没了，不是一个能保持的状态。
       剧本里这类指令常常没有对应的空名清除（char_278 第4段第422句的「打撃」
       一直没被清掉），以前每切一句都把那条打撃重演一遍 —— 画面正中每次都冒
       一下金色光圈（2026-11-10 用户反馈）。只有持续型才需要补。 */
    const keepFx = (m) => {
      if (!m) return null;
      const pf = SCREFF_FX[String(m.Name || '')];
      if (!pf) return m;              // 集中線/未映射：走 screffSpec，行为不变
      /* 循环型 + 状态型（cold）都需要在跳句时补回来；一次性不用 */
      return (isLoopPrefab(pf) || SCREFF_HOLD_RE.test(String(pf || ''))) ? m : null;
    };
    const kf = keepFx(lastFrontFx), kb = keepFx(lastBackFx);
    /* 目标句自己带的一次性特效（pendingFx 刚重播的那个）不能被这一步撤掉：
       只有"这一跳没在层上生出新东西"时才清理。 */
    const liveF = screffLive.front, liveB = screffLive.back;
    /* Time 归零：这是"恢复到目标句应有的状态"，不是重演淡入。全站 21385 条里
       有 1410 条 Time>0，照剧本走的话每切一句特效都重新淡入一次（看着像闪）。 */
    if (kf) { try { showScreenEffect({ ...kf, Time: 0 }, false); } catch (e) { } }
    /* 目标位置不该有特效时也不要"一帧清空"：留 220ms 淡出，和新画面接上。
       以前 stopScreff(...,0) 瞬间 remove，重建又要几十毫秒，中间那 0.1~0.2 秒
       画面上什么特效都没有 —— 用户录屏里指出的「演出效果被清空一下」。 */
    else if (liveF === liveFrontAtStart) stopScreff('front', 220);
    if (kb) { try { showScreenEffect({ ...kb, Time: 0 }, true); } catch (e) { } }
    else if (liveB === liveBackAtStart) stopScreff('back', 220);
    /* 闪屏按全区间最后一次 In/Out 落定：暂停着切句也不会留一块白屏，
       跳到「In 之后、Out 之前」的句子也能保持游戏里该有的亮度。 */
    if (lastFlash) {
      /* Time 归零：这是"把亮度恢复到目标句应有的状态"，不是重演一次淡入。
         按剧本 Time 走的话，跳到「In 之后、Out 之前」的句子会再白闪一次。 */
      const fm = { ...lastFlash.m, Time: 0 };
      try {
        if (lastFlash.m.Method === 'ScreenFlashIn') flashIn(fm);
        else flashOut(fm);
      } catch (e) { }
    }
    /* 只有「重放里确实出现过背景/CG 指令、且最终没留下图」才撤掉这一层。
       一条指令都没碰到的，说明该处背景是沿用前文的（resetStage 已经用
       keepVisual 把画面留着了），必须保留 —— 否则快进/跳会突然黑屏。 */
    if (sawBg && !VIS.bg.hit) { $('#bgLayer').innerHTML = ''; VIS.bg.key = null; VIS.bg.el = null; }
    if (sawCg && !VIS.cg.hit) { $('#cgLayer').innerHTML = ''; VIS.cg.key = null; VIS.cg.el = null; }
    /* 重放时 showStand(instant) 往内联写了 transition:none；留着会盖掉 CSS 里
       .stand 自己的过渡，回到播放态后第一条 HideStand / MoveStand 会瞬间跳变。 */
    ST.stands.forEach(el => { if (el.style.transition === 'none') el.style.transition = ''; });

    // 2) 恢复说话人与配音标记
    /* 窗口的开/关要看**最后一次** Show/Hide，而不是"最后一条 Show"：
       全站有 526 句 ShowMessage 之前一条窗口指令是 HideMessageWindow
       （隐藏字幕时重复上一句的占位行）。以前一律 classList.add('on')，
       手动跳到这些句子会把本该关着的对话框又打开。 */
    let lastWindow = null;      // 最后一次 Show（名字/配音标记从它取）
    let winOpen = false;
    for (let i = 0; i < midx; i++) {
      const WM = ST.methods[i].Method;
      if (WM === 'ShowMessageWindow') { lastWindow = ST.methods[i]; winOpen = true; }
      else if (WM === 'HideMessageWindow') winOpen = false;
    }
    const whoJump = lastWindow ? spkName(lastWindow) : '';
    ST.curName = whoJump;
    /* seekTo 还没更新 ST.idx 时，avShow 需要知道当前句的方法下标，
       否则 CG 前的 ShowStand 会从上一句的位置往回找。 */
    ST.curMsgIdx = midx;
    ST.voiceHas = !!(lastWindow && lastWindow.VoiceMark === '○');
    if (lastWindow) {
      const w = $('#msgWindow');
      /* hideWindow 的擦除是带内联 transform / transition 的（0.24s）：
         擦到一半就切句的话，恢复时要先把这层残留清掉，否则框会停在偏斜位置。 */
      w.style.transition = '';
      w.style.transform = '';
      /* 设置里关了「对话框」时，自动播放也不会开窗（showWindow 直接 return）；
         切句重放同样别把它顶回来。 */
      w.classList.toggle('on', winOpen && !!SET.showWin);
      // 先补上“谁在说话”的压暗，头像才知道该取哪张立绘的编号
      autoTalk(whoJump);
      if (winOpen && SET.showWin) {
        setMsgName(whoJump, lastWindow.Name || '');
        $('#msgText').classList.toggle('narr', !whoJump);
      }
    }

    // 3) 音频状态（BGM / 循环音效）：跳过的段落里的 PlayMusic 要补上，否则进来没声音
    /* 手动模式是"停着等切句"而不是暂停：BGM / 循环音效照放；
       只有自动模式下的暂停跳转（拖进度条）才把声音按住等点播放。 */
    restoreAudioAt(midx, !resume && ST.auto);

    // 4) 目标句的语音挂在 midx 前一条 VOICE 上，补播它
    /* PlayVoice 是 VOICE 的别名（150 条，字段完全相同）：以前只认 VOICE，
       主线/活动里用 PlayVoice 的那些句子切过去就静音。 */
    ST.voiceP = null;
    const prev = ST.methods[midx - 1];
    if (prev && (prev.Method === 'VOICE' || prev.Method === 'PlayVoice') && prev.Voice) {
      ST.voiceP = playVoice(prev.Voice);
    }

    ST.idx = midx;
    ST.curMsgIdx = midx;          // 立刻更新：连按方向键才不会被当成「还在原句」
    ST.running = resume;
    setPlayBtn(resume);
    if (ST.lineMap && ST.lineMap[midx] != null) focusLine(ST.lineMap[midx]);
    updateProgress();
    if (!resume) {
      // 暂停着点进度条：把那一句的文本贴上去，画面停在这儿等人点播放
      const m = ST.methods[midx];
      if (m && m.Method === 'ShowMessage') {
        $('#msgText').classList.remove('partNotice');
        renderMsg($('#msgText'), lineRich(m));
      }
      /* 关掉自动播放后逐句点「下一句」走的就是这条分支：以前只渲染文字、
         不记进度，整部剧情手动看完「播放记录」里还是空的（2026-11-25
         用户反馈）。语义与自动播放每显示一句时一致。 */
      noteProgress();
      seeking = false;
      return;
    }
    await wait(50);
    continueLoop();
  } finally {
    seeking = false;
  }
}

/* ================= 播放控制 ================= */
/** 播放某一段。
 *  opt.noResume：忽略播放进度、从这一段开头播（重播 / 下一段 / 自动续播下一段用）。
 *  默认行为是从**上次看到的那一句**接着播 —— 侧栏点进来就能马上定位。 */
async function playPart(partIdx, opt) {
  if (!S || !S.data || !Array.isArray(S.data.parts) || !S.data.parts[partIdx]) return;
  MUL_EARLY.clear();               // 换段后 midx 重新从 0 开始
  // 只换播放循环，不销毁 BGM：重播/切段后音乐还能续上（脚本里的 PlayMusic 会自然换曲）
  haltLoop();
  /* 切段＝上一段的演出到此结束。ShowScreenEffect / ShowScreenEffectBack
     和表情符号都是"开着直到清除"的常驻层，而下面的
     resetStage({keepVisual:true}) 为了让 seekTo 不重复加载会**刻意保留
     .screff**，也完全不碰 #screffBack。不在这里显式停掉，切到新段后
     旧特效会继续挂在画面上、rAF 也还在跑（2026-11-10 用户反馈：
     "切到另外的段了演出还在"）。
     stopScreff 会 cancelAnimationFrame + 清 fxHandles + 移除该层残留；
     同段内跳句走 seekTo，不经过这里，持续特效仍按原逻辑沿用。 */
  stopScreff('front', 0);
  stopScreff('back', 0);
  stopStandEffect(0);
  stopLoopSe();
  resumeAudio();
  await wait(0);
  ST.part = partIdx;
  // 段变了要更新侧栏选中态：合集包里同一个 key 有多条"话"，靠 data-part 区分
  if (typeof refreshSelection === 'function') refreshSelection();
  ST.methods = S.data.parts[partIdx].methods;
  ST.idx = 0;
  /* 「自动」关掉 = galgame 的手动模式：这一段停在第一句，不启动自动循环，
     之后只靠「下一句 / 上一句 / 点台词 / 拖进度条」逐句切（见 setAutoPlay）。 */
  ST.running = ST.auto;
  ST.curMsgIdx = null;
  ST.typing = false;
  /* 换段保留背景/CG：段与段之间绝大多数是同一场景继续，新段开头往往不重发
     ShowBackground。以前这里无脑清空，快进到下一段就黑屏（2026-11-09 反馈）。
     **但换剧情（opt.fresh）必须彻底清空** —— 否则从侧栏切到另一个角色时，
     台上还挂着上一部剧情的背景，而且怎么跳转都不变（2026-11-09 用户反馈）。 */
  resetStage(opt && opt.fresh ? undefined : { keepVisual: true });
  buildLineIndex();
  ST.curName = '';
  renderTabs();
  updateInfo();
  setPlayBtn(ST.running);
  /* 接着上次看：只有"这一段确实留了进度、而且没看到最后一句"才跳，
     否则从开头播（已经看完的段再点进来应该重看，不是停在最后一句话上）。
     手动模式跳过去也照样停住，不会借着"继续上次"又自己播起来。 */
  const rec = (opt && opt.noResume) ? null : (UD ? UD.prog(ST.key) : null);
  if (rec && rec.p === partIdx && rec.mi > 0 && rec.mi < ST.methods.length
      && (rec.n ? rec.l < rec.n - 1 : true)) {
    toast(`继续上次：第 ${partIdx + 1} 段 第 ${UD.lineNo(rec)}/${rec.n} 句`
      + `（${UD.progPct(rec)}%）· 点「⏮ 重播」从头看`);
    seekTo(rec.mi, ST.auto ? { forceResume: true } : undefined);
    return;
  }
  if (!ST.auto) {
    const first = (ST.allLines && ST.allLines.length) ? ST.allLines[0].midx : 0;
    seekTo(first);                 // 停在第一句，等玩家切句
    return;
  }
  continueLoop();
}

async function continueLoop() {
  const gen = ST.run;          // 记下本次循环的代号
  while (ST.running && gen === ST.run && ST.idx < ST.methods.length) {
    const m = ST.methods[ST.idx];
    const cur = ST.idx;
    ST.idx++;
    updateProgress();
    try { await runOne(m, cur); }
    catch (e) { console.warn('指令失败', m.Method, e); }
  }
  // 已经被暂停/跳转/重播取代：直接退出，别和新循环抢指令、也别改按钮状态
  if (gen !== ST.run) return;
  if (ST.running && ST.idx >= ST.methods.length) await partBoundary(gen);
}

/* ================= 段间衔接 =================
 * 一段播完后**画面保持不动**，只在台词框里贴一行提示：
 *   第 N 段播放完毕 · 3 秒后自动播放第 N+1 段
 * 3 秒是真实时间（不乘倍速）；按暂停 / 切段 / 点「下一句」/ 关掉「自动」
 * 都会立即打断。三种情况只提示、不自动续播：
 *   1. 角色剧情播完**倒数第二段**（最后一段不自动进，要玩家手动切）；
 *   2. 控制条的「自动」被关掉（含倒数途中现关，见 setAutoPlay）；
 *   3. 已经是最后一段。 */
const PART_GAP_MS = 3000;

/** 固定时长停留（不受倍速影响），可被 skipAll（暂停/跳转/快进）立刻打断。
 *  返回 true = 等满了；false = 被打断（调用方就此收手，别再往下播）。 */
function gapWait(ms) {
  return new Promise(res => {
    let done = false;
    const finish = ok => {
      if (done) return;
      done = true;
      clearTimeout(t);
      ST.skips = ST.skips.filter(f => f !== cancel);
      res(ok);
    };
    const cancel = () => finish(false);
    const t = setTimeout(() => finish(true), Math.max(0, ms));
    ST.skips.push(cancel);
  });
}

/** 把提示写进对话框：不动背景/立绘、不动进度、也不进右侧文本列表。
 *  玩家把对话框关掉了（控制条「对话框」按钮）就退化成顶部 toast，绝不强行弹框。 */
function showPartNotice(text) {
  const w = $('#msgWindow'), t = $('#msgText');
  if (!w || !t) return;
  if (!SET.showWin) { toast(text); return; }
  w.classList.add('on');
  setMsgName('', '');
  t.classList.remove('narr');
  t.classList.add('partNotice');
  t.textContent = text;
}

/** 角色剧情播完倒数第二段（一般是第 5 段）时是否要停住。
 *  默认停：最后一段是成人场景，要玩家自己点「下一段」才进去；
 *  设置页「播完第 5 段暂停」取消勾选后，自动模式就一路连播到第 6 段。 */
const holdBeforeLastPart = (cur, total) =>
  SET.holdLastPart !== false && isCharKey(S.key) && cur === total - 2;

/** 段尾该显示的提示文案（自动续播时带剩余秒数）。切换语言时也用它重画。 */
function partNoticeText(secs) {
  const total = (S.data && S.data.parts) ? S.data.parts.length : 1;
  const cur = ST.part;                 // 刚播完的段（0 基）
  const n = cur + 1;                   // 界面口径（1 基）
  if (n >= total) {
    return L10N.t('part.endLast', `第 ${n} 段播放完毕 · 已是最后一段`, { n });
  }
  const nextNo = n + 1;
  if (!ST.auto) {
    return L10N.t('part.endNoAuto',
      `第 ${n} 段播放完毕 · 手动模式已停在本段末尾，点「下一句」进第 ${nextNo} 段`,
      { n, m: nextNo });
  }
  // 角色剧情：最后一段不自动进，停在倒数第二段播完处（可在设置里关掉）
  if (holdBeforeLastPart(cur, total)) {
    return L10N.t('part.endHold',
      `第 ${n} 段播放完毕 · 已暂停，要播放第 ${nextNo} 段请手动切换`, { n, m: nextNo });
  }
  const s = secs == null ? Math.round(PART_GAP_MS / 1000) : secs;
  return L10N.t('part.endAuto',
    `第 ${n} 段播放完毕 · ${s} 秒后自动播放第 ${nextNo} 段`, { n, s, m: nextNo });
}

/** 一段播完的收尾：提示 + 决定续播还是停下。gen 用来确认这期间没被暂停/切段。 */
async function partBoundary(gen) {
  const total = (S.data && S.data.parts) ? S.data.parts.length : 1;
  const cur = ST.part;
  const stopHere = () => {
    showPartNotice(partNoticeText());
    ST.running = false; setPlayBtn(false);
  };
  const willPlay = cur + 1 < total && ST.auto
    && !holdBeforeLastPart(cur, total);
  if (!willPlay) { stopHere(); return; }
  const next = cur + 1;
  for (let s = Math.round(PART_GAP_MS / 1000); s >= 1; s--) {
    // 倒数途中把「自动」关掉也要立刻停（setAutoPlay 会先打断 gapWait，这里是双保险）
    if (!ST.auto) { stopHere(); return; }
    showPartNotice(partNoticeText(s));
    const ok = await gapWait(1000);
    if (gen !== ST.run || !ST.running) return;      // 被暂停/切段接管
    if (!ST.auto) { stopHere(); return; }
    // 按住 K 快进时不等：直接把下一段接上，别把快进卡在段界上
    if (!ok) { if (ST.rush) playPart(next, { noResume: true }); return; }
  }
  if (!ST.auto) { stopHere(); return; }
  // noResume：自动播下一段就是"接着往下看"，别又跳回下一段自己的旧进度
  playPart(next, { noResume: true });
}

/* opt.keepVisual：跳转重建时保留背景/CG（见 seekTo），避免黑屏闪烁 */
function resetStage(opt) {
  const keepVisual = !!(opt && opt.keepVisual);
  if (keepVisual) {
    /* 保留 `.screff` 层：seekTo 每次都走这里，以前 `innerHTML=''` 把
       持续型特效整个删掉，重放时又从头创建/加载一遍（煙 每次切句子
       都重复加载，2026-11-09 反馈）。同层是否该换由重放里的
       ShowScreenEffect 指令决定，stopScreff 会清掉不同名的层。 */
    Array.from($('#fxLayer').children).forEach(ch => {
      if (!ch.classList.contains('screff')) ch.remove();
    });
    VIS.bg.hit = false; VIS.cg.hit = false;
    /* 台上这张 CG 是**上一段/上一次跳转留下的**：标记成 stale，等下一段
       第一条 ShowBackground 来的时候让它退场（否则它一直盖在新背景上面）。
       本段自己 setCg 时会立刻清掉这个标记，段内 CG 演出不受影响。
       详见 dropCgForBg。 */
    VIS.cg.stale = true;
    // 颜色乘算 / 缩放等一次性效果由重放重新施加，先复位成原始画面
    ['#bgLayer', '#cgLayer'].forEach(s => {
      $(s).querySelectorAll('img').forEach(i => {
        i.style.transition = 'none';
        i.style.filter = '';
        i.style.transform = '';
        i.style.opacity = 1;
        dropMulFilter(i);        // 顺手回收 feColorMatrix 节点，避免跳转多了越积越多
      });
    });
    $('#standLayer').innerHTML = '';
  } else {
    // #screffBack 也要清：它不在 #fxLayer 里，漏掉会让上一段/上一次跳转的
    // 常驻画面特效残留下来，叠在新特效上（实测出现两层集中线）
    ['#bgLayer', '#cgLayer', '#fxLayer', '#standLayer', '#screffBack']
      .forEach(s => { $(s).innerHTML = ''; });
    VIS.bg.key = null; VIS.bg.el = null;
    VIS.cg.key = null; VIS.cg.el = null;
    VIS.cg.stale = false;        // 层已清空：没有遗留 CG 要收
  }
  $('#flashLayer').style.opacity = 0;
  $('#placeLayer').style.opacity = 0;
  $('#msgWindow').classList.remove('on');
  $('#msgText').style.fontSize = '';
  /* 段间提示（「第 N 段播放完毕…」）不是台词：切段时连文字一起清掉，
     否则下一段 ShowMessageWindow 把框打开的一瞬间会闪一下上一段的提示。 */
  const mtEl = $('#msgText');
  if (mtEl.classList.contains('partNotice')) { mtEl.textContent = ''; mtEl.classList.remove('partNotice'); }
  setDrawMode('');
  ST.stands.clear();
  ST.talk = ['1', '1', '1'];
  /* 显式 TalkCharacter 的区间要跟着重放路径重新算：跳转/换段后如果不清掉，
     上一段留下的 talkExplicit=true 会让 autoTalk 永远早退，
     表现为"两个立绘都亮"（用户 2026-11-09 反馈的场景之一）。 */
  ST.talkExplicit = false;
  // keepVisual 时特效层 DOM 还在，引用要留着才能"沿用"；只有彻底清空才重置
  if (!keepVisual) screffLive = { back: null, front: null };
  ST.pendingAll.length = 0;
  ST.voiceHas = false;
  ST.voiceP = null;
  if (ST.voice) { try { ST.voice.pause(); } catch (e) { } }
}

function setPlayBtn(on) {
  const el = $('#btnPlay');
  if (!el) return;
  /* 手动模式没有"暂停/播放"这一对状态：主按钮直接变成「下一句」，
     点它、点画面、按空格都走切句（galgame 的点击推进）。 */
  if (!ST.auto) {
    el.textContent = L10N.t('ctrl.nextLine', '▶ 下一句');
    el.title = L10N.t('ctrl.nextLineTip', '自动播放已关闭：点一下走到下一句');
    return;
  }
  el.removeAttribute('title');
  el.textContent = on ? L10N.t('ctrl.pause', '⏸ 暂停')
    : L10N.t('ctrl.play', '▶ 播放');
}
function stopAll() {
  ST.running = false;
  ST.run++;                       // 作废正在跑的播放循环
  skipAll();
  ST.pendingAll.length = 0;
  if (ST.voice) { try { ST.voice.pause(); } catch (e) { } }
  if (bgmAudio) { try { bgmAudio.pause(); } catch (e) { } bgmAudio = null; }
  if (loopSe) { try { loopSe.pause(); } catch (e) { } loopSe = null; }
}

/** 只中止当前播放循环、掐断语音与等待，不动 BGM/SE（句间跳转用） */
function haltLoop() {
  ST.running = false;
  ST.run++;
  skipAll();
  ST.pendingAll.length = 0;
  if (ST.voice) { try { ST.voice.pause(); } catch (e) { } }
}

/** 暂停：停循环/语音/等待，BGM 与循环音效暂停但**保留引用**（后面能续上） */
function pausePlayback() {
  haltLoop();
  if (bgmAudio && !bgmAudio.paused) { try { bgmAudio.pause(); } catch (e) { } }
  if (loopSe && !loopSe.paused) { try { loopSe.pause(); } catch (e) { } }
}

/** 恢复播放：把暂停时挂起的 BGM / 循环音效续上 */
function resumeAudio() {
  if (bgmAudio && bgmAudio.paused) safePlay(bgmAudio);
  if (loopSe && loopSe.paused) safePlay(loopSe);
}

/* ================= 自动播放开关（控制条「自动」= galgame 的 AUTO） =================
 * 用户 2026-11-10 明确的语义：
 *   开 = 像视频一样连续自动播，段尾倒数 3 秒后接下一段；
 *   关 = 手动模式，画面停在某一句，只有「下一句 / 上一句 / 点文本列表 /
 *        拖进度条」才切句；主按钮、点画面、空格 / P 也都变成「下一句」。
 * 所有入口统一走 setAutoPlay：关时立刻停住（连段尾倒数一起打断）、把正在打的
 * 半句补完整、并记住选择；开时回到连续播放。playPart / seekTo / setPlayBtn /
 * btnPlay 都按 ST.auto 分派，别在别处另写一套，否则又会出现"关了还在自动播"。 */
const AUTO_KEY = 'escah_auto';
function autoPref() {
  try { return localStorage.getItem(AUTO_KEY) !== '0'; } catch (e) { return true; }
}
function setAutoPlay(on, opt = {}) {
  on = !!on;
  ST.auto = on;
  const el = $('#auto');
  if (el) el.checked = on;
  if (!opt.noSave) {
    try { localStorage.setItem(AUTO_KEY, on ? '1' : '0'); } catch (e) { }
  }
  setPlayBtn(ST.running);        // 主按钮文案跟着模式变（手动模式是「▶ 下一句」）
  if (opt.init) return;          // 刚载入页面：只恢复勾选，别去动还没开始的播放
  if (on) {
    if (opt.resume === false || !S.data || ST.running) return;
    if (ST.methods.length && ST.idx >= ST.methods.length
        && ST.part + 1 < S.data.parts.length) {
      playPart(ST.part + 1, { noResume: true });
    } else {
      $('#btnPlay').click();
    }
    return;
  }
  const atPartEnd = !!($('#msgText') && $('#msgText').classList.contains('partNotice'));
  pausePlayback();               // haltLoop → skipAll 打断 3 秒倒数与所有句间等待
  ST.typing = false;
  ST.typeSkip = true;
  /* 打字机被掐断会停在半句；手动模式要把当前这一句显示完整再等切句。 */
  if (!atPartEnd && ST.curMsgIdx != null) {
    const m = ST.methods[ST.curMsgIdx], t = $('#msgText');
    if (m && m.Method === 'ShowMessage' && t) {
      t.classList.remove('partNotice');
      renderMsg(t, lineRich(m));
    }
  }
  setPlayBtn(false);
  if (atPartEnd) showPartNotice(partNoticeText());
  if (!opt.silent) {
    toast(L10N.t('ctrl.autoOff',
      '已切换到手动 · 点「▶ 下一句」或按回车 / 方向键切句'));
  }
}

/* ================= 进度：条长 + 句号 =================
 * 条长用**指令下标**比例（一条立绘/背景也算一格）——这是唯一连续的进度；
 * 文字用**台词序号**（第 K/T 句）——玩家真正能对上的是这个，两者天然不等。
 * 这里**不统计墙钟时间**：逐句演出没有客观时长（打字机速度、语音长短、玩家点快慢都在变），
 * "你看了多久"对玩家毫无用处。时间只在气泡里给一个按台本量估的参考（见 timeAtLine）。 */
/** 进度条拖动状态（updateProgress 读它决定要不要让出填充宽度，所以必须提前声明） */
const seekDrag = { on: false, ratio: 0 };

/** 毫秒 → m:ss（过 1 小时自动 h:mm:ss） */
function fmtClock(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), ss = s % 60;
  const p2 = v => (v < 10 ? '0' + v : '' + v);
  return h ? `${h}:${p2(m)}:${p2(ss)}` : `${m}:${p2(ss)}`;
}

/** 当前台词是本段第几句（1 基）；还没播到台词时是 0 */
function curLineNo() {
  if (ST.curMsgIdx == null || !ST.lineMap) return 0;
  const gi = ST.lineMap[ST.curMsgIdx];
  return gi == null ? 0 : gi + 1;
}

/** 「第 N/M 段 · K/T 句」。每条指令都会调，所以文本没变就不写 DOM。 */
let _posText = '';
function updatePos() {
  const pinfo = $('#pinfo');
  if (!pinfo || !S.data) return;
  const segs = S.data.parts.length;
  const total = (ST.allLines || []).length;
  const txt = `第 ${ST.part + 1}/${segs} 段 · ${curLineNo()}/${total} 句`;
  if (txt !== _posText) {
    _posText = txt;
    const seg = $('#pseg'), line = $('#pline');
    if (seg && line) {                    // 两段分开写：窄窗口 CSS 只藏掉段号
      seg.textContent = `第 ${ST.part + 1}/${segs} 段 · `;
      line.textContent = `${curLineNo()}/${total} 句`;
    } else pinfo.textContent = txt;
  }
}

function updateProgress() {
  const p = ST.methods.length ? ST.idx / ST.methods.length * 100 : 0;
  const fill = $('#progress > i');
  // 拖动中由预览接管填充宽度，别让播放循环把它抢回来
  if (fill && !seekDrag.on) fill.style.width = p + '%';
  updatePos();
}
function updateInfo() {
  const p = S.data?.parts[ST.part];
  if (!p) return;
  // 段号与剧本内部文件名（adv_op_4 这种）塞进 title：窄窗口会藏掉段号，
  // 需要排查时悬停就能看到完整信息
  $('#pinfo').title = `第 ${ST.part + 1}/${S.data.parts.length} 段 · ${p.file}`;
  _posText = '';                 // 强制重写（段号可能没变，但句数变了）
  updatePos();
}

/* ================= 句子级跳转 / 暂停 / 快进 ================= */
/* 快捷键与鼠标点击共用这几个入口 */
function lineIdxList() {
  return (ST.allLines || []).map(l => l.midx);
}

/** dir=1 下一句，dir=-1 上一句（按 ShowMessage 的位置跳，画面状态由 seekTo 重建） */
function stepLine(dir) {
  if (!ST.methods.length || !S.data) return;
  const list = lineIdxList();
  if (!list.length) return;
  const cur = (ST.curMsgIdx != null) ? ST.curMsgIdx : Math.max(0, ST.idx - 1);
  if (dir > 0) {
    const nx = list.find(i => i > cur);
    if (nx == null) {                     // 本段已到末尾：顺延到下一段
      const n = (ST.part || 0) + 1;
      if (n < S.data.parts.length) playPart(n);
      return;
    }
    /* soft：相邻切句，CG 换图仍走淡入（硬切会"闪一下"，见 seekTo） */
    seekTo(nx, { soft: true });
  } else {
    const back = list.filter(i => i < cur);
    seekTo(back.length ? back[back.length - 1] : list[0], { soft: true });
  }
}

function nextLine() {
  // 打字机还没吐完：先补全这一句（galgame 习惯），再按一次才翻页
  if (ST.typing) { ST.typeSkip = true; skipAll(); return; }
  stepLine(1);
}

function prevLine() {
  if (ST.typing) { ST.typeSkip = true; skipAll(); }
  stepLine(-1);
}

function togglePlay() {
  if (!S.data) return;
  $('#btnPlay').click();
}

let rushTimer = null;
/** 掐断当前语音：停止播放**并立刻结束它在等的 Promise**。
 *  以前只 pause 不 resolve —— 语音停了但 await voiceP 还挂着，只能等 40 秒
 *  硬兜底，所以"在一句正在念台词的地方按住 K"完全推不动，声音还卡在半路。 */
function cutVoice() {
  const a = ST.voice;
  if (!a) return;
  try { a.pause(); } catch (e) { }
  if (a._fin) { try { a._fin(); } catch (e) { } }
}

/** 按住 K 快进：跳过所有等待、掐断打字机与语音，逐句极速推进 */
function setRush(on) {
  on = !!on;
  if (on === ST.rush) return;
  ST.rush = on;
  if (on) {
    if (!ST.auto) {
      // 手动模式没有自动循环可加速：按住 K 就连续切句（别把连续播放偷偷打开）
      rushTimer = setInterval(() => nextLine(), 90);
      return;
    }
    if (!ST.running) togglePlay();          // 暂停状态下按 K 先续播
    ST.typeSkip = true;
    cutVoice();                             // 关键：停语音 + 放开 voiceP 的等待
    rushTimer = setInterval(() => {
      ST.typeSkip = true;
      skipAll();                            // 只清等待；不再反复 pause 语音
    }, 16);
  } else if (rushTimer) {
    clearInterval(rushTimer);
    rushTimer = null;
  }
}

/* ================= 设置 ================= */
/* 立绘相关（尺寸 / 纵向位置 / 水平偏移）已全部从设置页移除：
   游戏演出里立绘就是满高 720、落在官方落点上，任何缩放或位移都只会偏离原作，
   所以这几个键不再存在，CSS 里 var(--standY,0px) / var(--standOX,0px) 兜底即可。 */
/* ---- 全屏 / 手机的操作手势 ---- */
const TAP_ONCE_VALS = ['bar', 'next', 'pause'];
const TAP_TWICE_VALS = ['pause', 'next', 'bar', 'none'];
const SWIPE_VALS = ['off', 'line'];
const HOLD_VALS = ['rush', 'off'];
const BAR_SHOW_ALL = 'play,prog,opt';
/* 键盘快捷键默认绑定。存的是 e.code 而不是 e.key：
   这样换输入法、大小写、Shift 组合都不影响，"回车"永远是 Enter。
   每个动作存成 SET 里的**一个标量字段**（kPlay / kNext…）而不是嵌套对象：
   userdata/prefs.json 只接受标量（server/prefs.py 的 _clean_value），
   放对象会整块丢掉 → 换设备/清缓存后键位就回默认了。

   一个动作可以绑**多个键**，用逗号拼在同一个字段里（如 'Enter,ArrowDown'）：
   设置页里会显示成几个并排的键位框，中间用竖线隔开 —— 它们是"任一都能用"，
   不是组合键。 */
const KEY_FIELDS = {
  play: 'kPlay', next: 'kNext', prev: 'kPrev', rush: 'kRush',
  settings: 'kSettings', fullscreen: 'kFullscreen', lang: 'kLang',
  sidebar: 'kSidebar', hist: 'kHist',
};
const DEFAULT_KEYS = {
  play: 'Space,KeyP',
  next: 'Enter,ArrowDown,ArrowRight',
  prev: 'ArrowUp,ArrowLeft',
  rush: 'KeyK',
  settings: 'KeyS',
  fullscreen: 'KeyF',
  lang: 'KeyL',
  sidebar: 'BracketLeft',
  hist: 'BracketRight',
};
const DEFAULTS = { alpha: 90, fs: 21, typeRate: 1, showWin: true,
              bgmVol: 0.5, seVol: 0.5, voiceVol: 0.5, fit: '1x',
              instantText: false, pausePerChar: 90, pauseBase: 400,
              pauseAfterVoice: 250, showPartial: false,
              holdLastPart: true,          // 角色剧情播完倒数第二段就停（默认勾选）
              // 默认按「实装日期 新→旧」：列表里最新的角色在最上面，
              // 比按 ID 排更符合"我想看看最近有什么新内容"的使用习惯
              sortBy: 'date-desc', rarSel: '', useX2: true,
              msgBg: '10,14,22', msgColor: '#f2f5fb',
              msgFont: 'sans', msgLH: 1.62, msgStroke: 1.2,
              /* 对话框：msgW = 占可用宽的百分比（40~100，默认 60），msgH = 最小高度 px，
                 msgY = 离画面底边多少 px，msgPos = 水平位置 0~100（0 贴左 / 50 居中 / 100 贴右）。
                 四个值都由 layoutMsgChrome() 夹在舞台内，滑块拖到头也不会出画面。 */
              msgW: 60, msgH: 150, msgY: 26, msgPos: 50,
              msgAlign: 'left',
              /* msgTextX = 正文离框左边的额外距离（px，加在框的 padding-left 上）。
                 负值可以贴到边框上。默认 14（正文左缘 26+14=40）—— 比名条（52）
                 再靠左一点，是用户 2026-11-20 目测定下来的量。 */
              msgTextX: 14,
              msgBox: 'box',                // 文本框外观：box / soft / bare
              /* nameX 默认 30：名条左缘 22 + 30 = 52，落在左上角头像
                 （96px，中心对准框角，右缘 48）的右边，又不至于离得太远。 */
              nameX: 30, nameY: 0, nameAlign: 'left',
              /* 角色头像：默认开、96px、钉在对话框左上角（2026-11-20 用户口径：
                 恢复默认就是「96px + 左上角 + 名条/正文让到头像右边」这套）。
                 avUserOn 才是用户真正的开关意愿，avShow 只由它推导。 */
              avShow: true, avUserOn: true, avPos: 'box-tl', avShape: 'circle',
              // avColor / avColor2 = 「自定义」渐变的两端色
              avRing: 'gold', avTone: 'dialog',
              avColor: '#2f6fd0', avColor2: '#8fd3f4',
              avSize: 96, avGap: 2, avX: 0, avY: 0,
              /* 全屏 / 手机点按与手势（桌面鼠标不受影响）。
                 默认单击「下一句」：一点就翻页，工具栏交给双击（暂停/继续时一起弹）。 */
              tapOnce: 'next', tapTwice: 'pause', holdAct: 'rush', swipeX: 'line',
              /* 全屏工具栏：位置 / 显示哪几组 / 弹出时是否顶起对话框 / 自动隐藏毫秒（0=不隐藏） */
              fsBarPos: 'bottom', fsBarShow: BAR_SHOW_ALL,
              fsBarLift: true, fsBarHide: 4000,
              /* 键盘快捷键：一个动作一个字段（标量，才能跨设备同步）；
                 一个动作多个键就用逗号拼在一起（见 DEFAULT_KEYS） */
              kPlay: 'Space,KeyP', kNext: 'Enter,ArrowDown,ArrowRight',
              kPrev: 'ArrowUp,ArrowLeft', kRush: 'KeyK',
              kSettings: 'KeyS', kFullscreen: 'KeyF', kLang: 'KeyL',
              kSidebar: 'BracketLeft', kHist: 'BracketRight' };
/* 工作副本：所有改动作用在 SET 上，恢复默认时 Object.assign(SET, DEFAULTS) 即可 */
const SET = { ...DEFAULTS };

const FONT_MAP = {
  sans: '"Microsoft YaHei","Hiragino Sans","Noto Sans JP",sans-serif',
  serif: '"Yu Mincho","Hiragino Mincho ProN","Noto Serif JP",serif',
  yu: '"Yu Gothic","Meiryo","Microsoft YaHei",sans-serif',
};
function applySettings() {
  const st = $('#stage');
  st.style.setProperty('--msgA', (SET.alpha / 100).toFixed(2));
  st.style.setProperty('--msgFS', SET.fs + 'px');
  st.style.setProperty('--msgBg', SET.msgBg || '10,14,22');
  st.style.setProperty('--msgColor', SET.msgColor || '#f2f5fb');
  st.style.setProperty('--msgLH', SET.msgLH ?? 1.62);
  /* 文本框尺寸/位置：--msgH 只作为 CSS 的 min-height（下限），
     宽/左/底、名条、头像全部由 layoutMsgChrome() 按舞台边界落成 px。 */
  st.style.setProperty('--msgH', (SET.msgH ?? 150) + 'px');
  st.style.setProperty('--msgStroke', (SET.msgStroke ?? 1.2) + 'px');
  st.style.setProperty('--msgFont', FONT_MAP[SET.msgFont] || FONT_MAP.sans);
  st.style.setProperty('--msgAlign', SET.msgAlign || 'left');
  /* 正文的水平位置：只是框内文字的左内边距（CSS 里 #msgText 的 padding-left），
     不会把文字推出框外 —— 折行宽度跟着一起收，所以再大的值也只是换个换行点。 */
  st.style.setProperty('--msgTX', Math.round(clampPx(numOr(SET.msgTextX, 14), -24, 240)) + 'px');
  const nmEl = $('#msgName');
  if (nmEl) {
    nmEl.classList.remove('align-left', 'align-center', 'align-right');
    nmEl.classList.add('align-' + (SET.nameAlign || 'left'));
  }
  /* 头像：样式/位置跟着设置走。图本身不用重画 —— 换色调只改底板渐变，
     不碰<img>，所以没有"每次拖滑块都重跑画布"的问题。 */
  avApplyStyle();
  syncAvToneRow();
  /* 「与名字间距」只对「名条左侧 / 名条右侧」有意义：框角模式头像钉在对话框的角上，
     跟名条没有关系 → 直接置灰（跟无框字幕时的背景色同一套处理），免得拖了没反应。 */
  if ($('#setAvGap')) $('#setAvGap').disabled = String(SET.avPos || '').indexOf('box-') === 0;
  layoutMsgChrome();          // 框宽/左右/垂直 + 名条 + 头像，一次摆完
  /* 文本框外观：box=有边框 / soft=无框+柔和底衬 / bare=无框+纯文字（只剩字幕）。
     用 class 而不是内联样式，CSS 那边全靠 #msgWindow.wb-* 覆盖，改动集中在一处。 */
  const wEl = $('#msgWindow');
  const wb = SET.msgBox || 'box';
  if (wEl) {
    wEl.classList.toggle('wb-soft', wb === 'soft');
    wEl.classList.toggle('wb-bare', wb === 'bare');
  }
  // 无框时背景色/不透明度不生效：控件变灰（面板上那行说明已经解释了原因），
  // 免得用户拖了没反应以为坏了
  const noBg = wb !== 'box';
  ['#setA', '#setMsgBg'].forEach(sel => {
    const el = $(sel);
    if (el) el.disabled = noBg;
  });
  /* 「立即显示整句」时打字机根本不跑，打字速度（typeRate）没有作用 → 置灰。
     注意「每字停留 / 整句基础停顿 / 语音结束后停顿」仍然有效：它们是每句
     停留多久（ShowMessage 里 pauseBase + 字数×pausePerChar），两种显示方式都走。 */
  if ($('#setType')) $('#setType').disabled = !!SET.instantText;
  // 立绘高度固定 720（舞台高）：游戏演出就是满高，缩小会顶不住画面。
  // --standY / --standOX 也彻底不再写：位置一律按官方落点，CSS 的 var 兜底就是 0。
  st.style.setProperty('--standH', '720px');
  updateStandScale();
  ST.typeRate = SET.typeRate;
  fitStage();
  $('#valA').textContent = SET.alpha + '%';
  $('#valFS').textContent = SET.fs + 'px';
  $('#valType').textContent = Math.round(ST.typeRate * 100) + '%';
  $('#valLH').textContent = (SET.msgLH ?? 1.62).toFixed(2);
  if ($('#valMsgH')) $('#valMsgH').textContent = (SET.msgH ?? 150) + 'px';
  $('#valStroke').textContent = (SET.msgStroke ?? 1.2) + 'px';
  $('#valNameX').textContent = (SET.nameX || 0) + 'px';
  $('#valNameY').textContent = (SET.nameY || 0) + 'px';
  /* 宽度/垂直位置的滑块范围与标签：以被夹过的实际值为准（会顺手把 SET 夹回范围） */
  syncMsgRanges();
  if ($('#valAvSize')) $('#valAvSize').textContent = Math.round(SET.avSize ?? 96) + 'px';
  if ($('#valAvGap')) $('#valAvGap').textContent = Math.round(SET.avGap ?? 2) + 'px';
  if ($('#valAvX')) $('#valAvX').textContent = Math.round(SET.avX || 0) + 'px';
  if ($('#valAvY')) $('#valAvY').textContent = Math.round(SET.avY || 0) + 'px';
  syncAvColorInputs();
  updateWinBtn();
  $('#valBgm').textContent = Math.round(SET.bgmVol * 100) + '%';
  $('#valSe').textContent = Math.round(SET.seVol * 100) + '%';
  $('#valVoice').textContent = Math.round(SET.voiceVol * 100) + '%';
  $('#valPpc').textContent = SET.pausePerChar + 'ms';
  $('#valPb').textContent = SET.pauseBase + 'ms';
  $('#valPav').textContent = SET.pauseAfterVoice + 'ms';
  if (bgmAudio) bgmAudio.volume = Math.min(1, SET.bgmVol);
  if (loopSe) loopSe.volume = Math.min(1, SET.seVol);
  if (ST.voice) ST.voice.volume = Math.min(1, SET.voiceVol);
  /* 全屏工具栏 / 快捷键提示：改完设置立刻反映到控制条与各处 title 上
     （「?」的悬停说明、设置/全屏按钮的括号里的键都从绑定表实时算）。 */
  syncFsBarUi();
  syncFsLift();
  syncKeyHints();
  localStorage.setItem('escah_set', JSON.stringify(SET));
  /* 同步层：SET 里哪些键变了就给哪个打时间戳，推给 userdata/prefs.json。
     换设备/换浏览器登录同一台机器时，这些设置会跟着回来（用户 2026-11-03 要求）。
     注意用 window.UD：本函数可能在 UD 这个 const 声明之前就被调用（模块初始化阶段）。 */
  if (window.UD && window.UD.syncSet) window.UD.syncSet(SET);
}
/* 把所有控件的值设为 SET 当前值（loadSettings 与恢复默认共用） */
function syncSettingControls() {
  $('#setA').value = SET.alpha;
  $('#setFS').value = SET.fs;
  $('#setType').value = Math.round(SET.typeRate * 100);
  $('#setNameX').value = SET.nameX ?? 0;
  $('#setNameY').value = SET.nameY ?? 0;
  $('#setNameAlign').value = SET.nameAlign || 'left';
  if ($('#setAvShow')) $('#setAvShow').checked = SET.avUserOn === true;
  syncAvPanel();
  if ($('#setAvPos')) $('#setAvPos').value = SET.avPos || 'box-tl';
  if ($('#setAvShape')) $('#setAvShape').value = SET.avShape || 'circle';
  if ($('#setAvRing')) $('#setAvRing').value = SET.avRing || 'gold';
  if ($('#setAvTone')) $('#setAvTone').value = SET.avTone || 'dialog';
  if ($('#setAvColor')) $('#setAvColor').value = avToneHex();
  syncAvColorInputs();
  if ($('#setAvSize')) $('#setAvSize').value = Math.round(SET.avSize ?? 96);
  if ($('#setAvGap')) $('#setAvGap').value = Math.round(SET.avGap ?? 2);
  if ($('#setAvX')) $('#setAvX').value = Math.round(SET.avX || 0);
  if ($('#setAvY')) $('#setAvY').value = Math.round(SET.avY || 0);
  $('#setBgm').value = Math.round((SET.bgmVol ?? .7) * 100);
  $('#setSe').value = Math.round((SET.seVol ?? .9) * 100);
  $('#setVoice').value = Math.round((SET.voiceVol ?? 1) * 100);
  $('#setFit').value = SET.fit || '1x';
  $('#setTextMode').value = SET.instantText ? 'instant' : 'type';
  $('#setPpc').value = SET.pausePerChar ?? 90;
  $('#setPb').value = SET.pauseBase ?? 400;
  $('#setPav').value = SET.pauseAfterVoice ?? 250;
  $('#setPartial').checked = !!SET.showPartial;
  /* 播放/手势页：下拉框 + 工具栏按钮组 + 改键按钮 */
  const selVal = (sel, v) => { const el = $(sel); if (el) el.value = v; };
  selVal('#setTapOnce', SET.tapOnce || 'bar');
  selVal('#setTapTwice', SET.tapTwice || 'pause');
  selVal('#setHoldAct', SET.holdAct || 'rush');
  selVal('#setSwipeX', SET.swipeX || 'line');
  selVal('#setFsBarPos', SET.fsBarPos || 'bottom');
  selVal('#setFsBarHide', String(SET.fsBarHide == null ? 4000 : SET.fsBarHide));
  const barOn = String(SET.fsBarShow || BAR_SHOW_ALL).split(',');
  document.querySelectorAll('#settings .kchecks input[data-bar]').forEach(inp => {
    inp.checked = barOn.indexOf(inp.dataset.bar) >= 0;
  });
  const lift = $('#setFsBarLift');
  if (lift) lift.checked = SET.fsBarLift !== false;
  syncKeyButtons();
  const hp = $('#setHoldPart5');
  if (hp) hp.checked = SET.holdLastPart !== false;
  const ux = $('#setUseX2');
  if (ux) ux.checked = SET.useX2 !== false;
  $('#setMsgBg').value = SET.msgBg || '10,14,22';
  if ($('#setMsgBox')) $('#setMsgBox').value = SET.msgBox || 'box';
  $('#setMsgColor').value = SET.msgColor || '#f2f5fb';
  $('#setMsgFont').value = SET.msgFont || 'sans';
  $('#setLH').value = Math.round((SET.msgLH ?? 1.62) * 100);
  if ($('#setMsgH')) $('#setMsgH').value = SET.msgH ?? 150;
  if ($('#setMsgW')) $('#setMsgW').value = Math.round(clampPx(numOr(SET.msgW, MSG_W_DEF), 40, 100));
  if ($('#setMsgPos')) $('#setMsgPos').value = Math.round(msgPosPct());
  syncMsgRanges();                     // 垂直位置上限/水平位置可用性
  $('#setStroke').value = Math.round((SET.msgStroke ?? 1.2) * 10);
  $('#setAlign').value = SET.msgAlign || 'left';
  $('#sortBy').value = SET.sortBy || 'date-desc';
  const rarArr = (SET.rarSel || '').split(',');
  // 只碰 SSR/SR/R（带 data-r 的）；第四格「播放记录」不是稀有度，状态由 setHistView 管
  document.querySelectorAll('.rar-row button[data-r]').forEach(b =>
    b.classList.toggle('on', rarArr.includes(b.dataset.r)));
}

/* ============ 设置面板分类页签 ============
   一次只显示一类，避免点开就是一整屏滑块把人看花。
   只切 DOM 的 hidden / 高亮，不写 SET —— 页签位置不是用户偏好，刷新后回到第一类。 */
let SET_PAGE = 'view';
function showSetPage(name) {
  const pages = document.querySelectorAll('#settings .set-page');
  if (!pages.length) return;
  let target = null;
  pages.forEach(p => {
    const on = p.dataset.page === name;
    p.hidden = !on;
    if (on) target = p;
  });
  if (!target) return;
  SET_PAGE = name;
  document.querySelectorAll('#setTabs button[data-page]').forEach(b => {
    b.classList.toggle('on', b.dataset.page === name);
    b.setAttribute('aria-selected', b.dataset.page === name ? 'true' : 'false');
  });
  /* 面板高度已固定为最高一页，切页不再变高，无需重算关闭按钮位置。
     （以前高度随页变才需要 dispatch resize，现在那样做反而会触发无谓的重测。） */
}
document.querySelectorAll('#setTabs button[data-page]').forEach(b => {
  b.addEventListener('click', () => showSetPage(b.dataset.page));
});

/* 面板高度**按「组件最多」的那一页自适应**，不是拍脑袋给个数：
 *   · 逐个分类页单独显示，读完 scrollHeight 取最大值（页签栏/页脚/各处 margin
 *     都算进去，避免手工累加漏 margin 导致最高页自己冒滚动条）；
 *   · 页里所有 hidden 的条件行（头像展开区、选「自定义」才出现的两个色块……）
 *     量的时候**一律当已显示**展开再量 —— 这样隐藏组件显不显示都不改变高度，
 *     切页 / 切「自定义」面板不跳、也不会突然冒出滚动条；
 *   · 高度用 px 落地是为了切页时不跳动；但每次打开、窗口 resize、切语言都会
 *     重新量一遍，所以它跟内容始终同步（不是一次量完就锁死）。
 *   · 窗口矮到连最高页都装不下（异形分辨率）时，由 CSS 的
 *     max-height:calc(100vh - 110px) + overflow-y:auto 兜底，此时才允许滚动。
 *   · 移动端面板是全屏铺满的，不参与。 */
let SET_H = 0, setHBusy = false;
function fixSettingsHeight() {
  const st = $('#settings');
  if (!st || setHBusy) return;
  // 全屏面板（手机竖屏）靠 CSS 铺满，不设高度
  if (window.matchMedia && window.matchMedia('(max-width:860px)').matches) {
    st.style.height = '';
    SET_H = 0;
    return;
  }
  const pages = Array.prototype.slice.call(st.querySelectorAll('.set-page'));
  if (!pages.length) return;
  /* 所有可能被 hidden 掉的东西：分类页本身 + 页内条件行（含嵌套，
     如 #avSettings 里的 #avColorRow），量的时候全部展开。 */
  const hideables = Array.prototype.slice.call(
    st.querySelectorAll('.set-page, .set-page [hidden]')
  );
  const savedHidden = hideables.map(el => el.hidden);
  const wasHidden = st.hidden;
  const oldHeight = st.style.height;
  setHBusy = true;                      // 测量期间自己制造的 hidden 变动不算内容变化
  st.hidden = false;                    // display:none 时量不到高度
  st.style.height = 'auto';             // 让高度由内容撑开，才能读到真实 scrollHeight
  hideables.forEach(el => { el.hidden = false; });
  pages.forEach(p => { p.hidden = true; });
  let maxH = 0;
  pages.forEach(p => {
    p.hidden = false;
    maxH = Math.max(maxH, st.scrollHeight);
    p.hidden = true;
  });
  hideables.forEach((el, i) => { el.hidden = savedHidden[i]; });
  st.hidden = wasHidden;
  st.style.height = oldHeight || '';
  // +6px 余量：抵消子像素/字体度量的舍入，保证最高页也不出现滚动条
  SET_H = Math.ceil(maxH) + 6;
  st.style.height = SET_H + 'px';
  // MutationObserver 的回调在本次任务结束后才来，留一点时间窗忽略自己造成的变动
  setTimeout(() => { setHBusy = false; }, 80);
}
/* 兜底自适应：面板里任何结构变化（新条件行、文案换行变高）都会重算；
   只在「当前确实装不下」时才动，重算完就停，不会自己跟自己打转。 */
function watchSettingsHeight() {
  const st = $('#settings');
  if (!st || typeof MutationObserver !== 'function') return;
  const mo = new MutationObserver(() => {
    if (setHBusy || st.hidden) return;
    if (st.scrollHeight <= st.clientHeight) return;   // 装得下就不用管
    requestAnimationFrame(() => { if (!setHBusy) fixSettingsHeight(); });
  });
  mo.observe(st, { attributes: true, attributeFilter: ['hidden', 'class'], subtree: true, childList: true });
}

/* 每个分类页管哪些 SET 字段：「恢复本页默认设置」只把这些字段还原成出厂值，
   其它页调好的设置一概不动。新增设置项时记得登记到对应页，否则恢复不到。
   不在任何设置页的字段（showWin 在控制栏、sortBy/rarSel 在侧栏）不列入。 */
const SET_PAGE_FIELDS = {
  view:   ['fit', 'holdLastPart', 'showPartial', 'useX2'],
  play:   ['tapOnce', 'tapTwice', 'holdAct', 'swipeX',
           'fsBarPos', 'fsBarShow', 'fsBarLift', 'fsBarHide',
           'kPlay', 'kNext', 'kPrev', 'kRush',
           'kSettings', 'kFullscreen', 'kLang', 'kSidebar'],
  window: ['msgBox', 'msgBg', 'msgColor', 'msgFont', 'msgAlign',
           'alpha', 'fs', 'msgLH', 'msgStroke', 'msgTextX',
           'msgW', 'msgH', 'msgPos', 'msgY'],
  name:   ['nameX', 'nameY', 'nameAlign',
           'avShow', 'avUserOn', 'avPos', 'avShape', 'avRing',
           'avTone', 'avColor', 'avColor2', 'avSize', 'avGap', 'avX', 'avY'],
  text:   ['instantText', 'typeRate', 'pausePerChar', 'pauseBase', 'pauseAfterVoice'],
  audio:  ['bgmVol', 'seVol', 'voiceVol'],
};

/** 角色头像的展开区跟复选框同步：关掉时整块设置不占面板高度 */
function syncAvPanel() {
  const box = $('#avSettings');
  if (box) box.hidden = SET.avUserOn !== true;
  syncAvToneRow();
}
/** 「自定义」才需要那两个取色块：其它预设是固定渐变，摆着只会让人以为能改。 */
function syncAvToneRow() {
  const color = $('#avColorRow');
  if (color) color.hidden = (SET.avTone || 'dialog') !== 'custom';
}

function loadSettings() {
  let rawCfg = null;
  try {
    rawCfg = JSON.parse(localStorage.getItem('escah_set') || '{}');
    Object.assign(SET, rawCfg || {});
  } catch (e) { }
  if (!SET.fit) SET.fit = '1x';   // 旧配置升级：默认改为不放大
  // 音量默认值从 70/90/100 降到 50：老用户 localStorage 里存着旧默认值的，
  // 一次性迁移过来（只在那三个值正好等于旧默认时改，避免覆盖用户自己调过的）
  // msgY 短暂存过百分比（默认 3.6）：只有小于 10 的才当百分比残留换算成 px，
  // 避免把正常的 26px 误判成 26%。
  if (typeof SET.msgY === 'number' && SET.msgY > 0 && SET.msgY < 10) {
    SET.msgY = Math.round(SET.msgY / 100 * 720);
  }
  /* 文本框几何（2026-11-19）：缺键用默认，手改过的脏值夹回范围。
     msgX（旧的「框内文字整体右移」）已取消 —— 它能把文字推出框外，职责改由
     「宽度 + 水平位置」接管，旧键直接丢掉，免得视频导出脚本还以为它有意义。
     SET_VER 2：宽度默认从 92% 降到 60%，msgAlignX（居中/靠左/靠右三选一）
     换成 msgPos（0~100 任意位置）—— 用户要的是「靠右但别贴死」，三选一做不到。 */
  delete SET.msgX;
  if (SET.setVer !== 2) {
    if (SET.msgW === 92) SET.msgW = MSG_W_DEF;      // 92 是上一版写进去的自动默认值
    if (!Number.isFinite(+SET.msgPos)) {
      SET.msgPos = SET.msgAlignX === 'left' ? 0
        : SET.msgAlignX === 'right' ? 100 : 50;
    }
    delete SET.msgAlignX;
    SET.setVer = 2;
  }
  /* SET_VER 3：「文字水平位置」（msgTextX）是新键，出厂默认 14px 是按
     「头像 96px 钉在对话框左上角」这套排版留的。老配置里没有这个键，
     不能凭空给它们加缩进（文字会莫名其妙往右跳），一律按 0 起步；
     想换成新默认就去设置页点「恢复本页默认设置」。 */
  if (SET.setVer !== 3) {
    const hadCfg = !!(rawCfg && typeof rawCfg === 'object' && Object.keys(rawCfg).length);
    if (hadCfg && !('msgTextX' in rawCfg)) SET.msgTextX = 0;
    SET.setVer = 3;
  }
  SET.msgW = Math.round(clampPx(numOr(SET.msgW, MSG_W_DEF), 40, 100));
  SET.msgPos = Math.round(clampPx(numOr(SET.msgPos, 50), 0, 100));
  SET.msgH = clampPx(numOr(SET.msgH, 150), 90, 340);
  SET.msgY = clampPx(numOr(SET.msgY, 0), 0, msgYMax());
  /* 名条微调：范围与滑块一致（真正的边界由 placeMsgName() 按实测尺寸夹） */
  SET.nameX = clampPx(Number(SET.nameX) || 0, -300, 300);
  SET.nameY = clampPx(Number(SET.nameY) || 0, -60, 40);
  if (SET.bgmVol === 0.7 && SET.seVol === 0.9 && SET.voiceVol === 1) {
    SET.bgmVol = 0.5;
    SET.seVol = 0.5;
    SET.voiceVol = 0.5;
  }
  // 立绘尺寸/位置三项已废弃：老 escah_set / prefs 里残留的键直接扔掉，
  // 免得别处（视频导出等）还以为它们有意义。
  delete SET.standH; delete SET.standY; delete SET.standOX;
  // 稀有度只有 SSR/SR/R 三档：「其他」按钮已删（384 个角色现在都有稀有度），
  // 但 localStorage 里可能还留着 'other'，会筛出空列表 → 读盘时清掉。
  SET.rarSel = (SET.rarSel || '').split(',')
    .filter(x => x === 'SSR' || x === 'SR' || x === 'R').join(',');
  /* 偏好层优先：escah_prefs 里有的键覆盖上面从 escah_set 读到的值。
     为什么以偏好层为准：它每改一次都会跟着打时间戳并推给 userdata/prefs.json，
     而 escah_set 只是"本机最后一次实际应用"的镜像（也给视频导出脚本读）。
     escah_set 被清掉、或这台设备是新的，就靠这一句把设置恢复回来。
     服务端有更新的值（别的设备改过）时，hydrate 之后还会再覆盖一次。 */
  if (window.UD && window.UD.prefValue) {
    for (const k in DEFAULTS) {
      const v = window.UD.prefValue('set', k, undefined);
      if (v !== undefined) SET[k] = v;
    }
  }
  /* 头像设置做一次兜底：旧配置没有这些键就是默认值，滑块/下拉的值不合法就夹回范围 */
  const avNum = (k, mn, mx, def) => {
    const v = Number(SET[k]);
    SET[k] = Number.isFinite(v) ? Math.min(mx, Math.max(mn, v)) : def;
  };
  avNum('avSize', 20, 140, 96);
  avNum('avGap', -30, 60, 2);
  avNum('avX', -200, 200, 0);
  avNum('avY', -80, 80, 0);
  /* 新默认：角色头像关闭且设置折叠。avShow 不直接信任旧配置，
     只由新键 avUserOn 推导 —— 旧 localStorage / 旧云端里的 avShow:true 一律当没勾选。 */
  SET.avUserOn = SET.avUserOn === true;
  SET.avShow = SET.avUserOn;
  if (!AV_POS_LIST.includes(SET.avPos)) SET.avPos = 'box-tl';
  if (!AV_SHAPE_LIST.includes(SET.avShape)) SET.avShape = 'circle';
  if (!AV_RING_LIST.includes(SET.avRing)) SET.avRing = 'gold';
  /* 抠图 / 融合两套旧方案已经整块删除（老配置里残留的 avBg/avKey/avTint
     不再有任何效果，也不占设置面板）。 */
  /* 旧版本的五个纯色预设（ink/plum/gold/rose/slate）已换成渐变，老配置按色相
     就近搬到新预设，别让用户下次打开发现「背景颜色」自己变回原图了。 */
  const AV_TONE_OLD = { ink: 'sky', plum: 'aurora', gold: 'danxia', rose: 'blush', slate: 'pearl' };
  if (AV_TONE_OLD[SET.avTone]) SET.avTone = AV_TONE_OLD[SET.avTone];
  if (!AV_TONE_LIST.includes(SET.avTone)) SET.avTone = 'dialog';
  SET.avColor = avHex(SET.avColor, '#2f6fd0');
  SET.avColor2 = avHex(SET.avColor2, '#8fd3f4');
  /* 播放/手势：枚举值兜底（旧配置没这些键 / 手改过 localStorage 都不会炸） */
  if (TAP_ONCE_VALS.indexOf(SET.tapOnce) < 0) SET.tapOnce = 'next';
  if (TAP_TWICE_VALS.indexOf(SET.tapTwice) < 0) SET.tapTwice = 'pause';
  /* 兜底：「弹出工具栏」和「暂停/继续」都会把工具栏叫出来；只有单击、双击都不管
     工具栏（双击=不响应）时才没有出口，这时把双击补成弹出工具栏。 */
  if (SET.tapOnce !== 'bar' && SET.tapTwice === 'none') SET.tapTwice = 'bar';
  if (HOLD_VALS.indexOf(SET.holdAct) < 0) SET.holdAct = 'rush';
  if (SWIPE_VALS.indexOf(SET.swipeX) < 0) SET.swipeX = 'line';
  if (SET.fsBarPos !== 'top') SET.fsBarPos = 'bottom';
  SET.fsBarShow = String(SET.fsBarShow || BAR_SHOW_ALL)
    .split(',').filter(v => v === 'play' || v === 'prog' || v === 'opt').join(',')
    || BAR_SHOW_ALL;
  SET.fsBarLift = SET.fsBarLift !== false;
  SET.fsBarHide = [0, 2600, 4000].indexOf(+SET.fsBarHide) >= 0 ? +SET.fsBarHide : 4000;
  /* 兼容开发期的嵌套写法（SET.keys 对象）：搬进扁平字段后删掉，别再往 prefs 推对象 */
  if (SET.keys && typeof SET.keys === 'object') {
    for (const a in KEY_FIELDS) {
      if (typeof SET.keys[a] === 'string') SET[KEY_FIELDS[a]] = SET.keys[a];
    }
    delete SET.keys;
  }
  /* 升级：以前一个动作只存一个键（Space/Enter/ArrowUp），值还等于旧默认的说明用户
     没改过 → 换成"多键"新默认（空格+P / 回车+↓+→ / ↑+←）。改过的（比如已绑成 N）不动。 */
  const LEGACY_KEYS = { play: 'Space', next: 'Enter', prev: 'ArrowUp' };
  for (const a in LEGACY_KEYS) {
    if (SET[KEY_FIELDS[a]] === LEGACY_KEYS[a]) SET[KEY_FIELDS[a]] = DEFAULT_KEYS[a];
  }
  sanitizeKeys();
  syncSettingControls();
  applySettings();
  /* 老用户第一次升级到「设置也同步」的版本：本机设置还没登记进偏好层，
     这里补一次（时间戳给 1 —— 别的设备真改过的时间戳是真实时间，永远优先）。 */
  if (window.UD && window.UD.syncSet) window.UD.syncSet(SET, true);
}

/* 恢复本页默认：只把当前分类页的字段还原成出厂值，其它页调过的设置不动。
   不再 removeItem('escah_set') —— 那会把整份设置清掉、连带冲掉其它页；
   applySettings() 会把合并后的 SET 整个写回，UD 同步层只推真正变了的键。 */
function resetSettings() {
  const fields = SET_PAGE_FIELDS[SET_PAGE] || [];
  if (!fields.length) return;
  fields.forEach(k => { SET[k] = structuredClone(DEFAULTS[k]); });
  syncSettingControls();
  applySettings();
  toast('已恢复本页默认设置');
}
$('#btnSet').onclick = () => {
  const s = $('#settings');
  s.hidden = !s.hidden;
  /* 每次打开都按当前字体/窗口重新量一遍（代价是几次 reflow），
     而不是「首次量一次就锁死」—— 否则改过语言、换过缩放后高度会对不上。 */
  if (!s.hidden) fixSettingsHeight();
};

/* ============ 设置页的悬停说明气泡（替代原生 title） ============
 * 原生 title 的气泡字号由浏览器决定（Edge/Chrome 约 12px），比全站 14px 的字号下限
 * 还小，看着像"缩水的说明"。这里自绘一个 14px 气泡：
 *   hover → 把 title 暂存到 dataset.tip 并移除 title（不移除的话原生小气泡
 *          会和新气泡一起弹出来）→ 摆到控件上方，放不下翻到下方；
 *           移开再把 title 还回去。
 * 为什么不改成 data-tip：i18n.js 的 applyDom() 只认 title，切语言时会重写它，
 * 用 title 做唯一数据源，气泡就能自动跟着语言走。 */
function initSettingTips() {
  const P = $('#settings');
  if (!P) return;
  let box = null, timer = 0, cur = null;
  const hide = () => {
    clearTimeout(timer); timer = 0;
    if (box) box.classList.remove('on');
    if (cur && cur.dataset.tip != null) {
      cur.setAttribute('title', cur.dataset.tip);
      delete cur.dataset.tip;
    }
    cur = null;
  };
  const show = el => {
    const txt = el.getAttribute('title');
    if (!txt) return;
    el.dataset.tip = txt;
    el.removeAttribute('title');        // 关掉原生小气泡
    cur = el;
    if (!box) {
      box = document.createElement('div');
      box.id = 'tipBox';
      document.body.appendChild(box);
    }
    box.textContent = txt;
    box.classList.add('on');
    // 先归零量尺寸，再按控件矩形摆位（fixed + getBoundingClientRect 同一坐标系）
    box.style.left = '0px'; box.style.top = '0px';
    const r = el.getBoundingClientRect();
    const bw = box.offsetWidth, bh = box.offsetHeight;
    const x = Math.min(Math.max(8, r.left), innerWidth - bw - 8);
    let y = r.top - bh - 8;
    if (y < 8) y = r.bottom + 8;
    box.style.left = Math.round(x) + 'px';
    box.style.top = Math.round(y) + 'px';
  };
  P.addEventListener('mouseover', e => {
    const el = e.target && e.target.closest ? e.target.closest('[title]') : null;
    if (!el || !P.contains(el) || el === cur) return;
    hide();
    clearTimeout(timer);
    timer = setTimeout(() => show(el), 220);   // 略等一会儿，扫过面板时不刷屏
  });
  P.addEventListener('mouseout', e => {
    if (!cur) { clearTimeout(timer); timer = 0; return; }
    // 控件内部换焦（label → 里面的 select）不算离开
    if (e.relatedTarget && cur.contains(e.relatedTarget)) return;
    hide();
  });
  P.addEventListener('scroll', hide, { passive: true });
  /* 点击控件本体时立刻收起气泡：点开原生下拉框后，鼠标移到弹出的选项上
     不会再触发面板内的 mouseout（原生列表不在 DOM 里），气泡就一直挂着不好看。
     用捕获阶段，抢在 <label> 把 click 转发给内部 select 之前处理。 */
  P.addEventListener('click', e => {
    const t = e.target;
    if (t && t.closest && t.closest('select,input,button')) hide();
  }, true);
  ['#btnSet', '#setClose'].forEach(s => {
    const b = $(s);
    if (b) b.addEventListener('click', hide);   // 面板一关就收掉
  });
  /* 触屏没有 hover：点一下带「?」的那一项就地弹出说明，点面板别处收起。
     只在没有 hover 能力的设备上开，桌面仍然靠鼠标悬停（不然点下拉框会顺带弹气泡）。
     注意这里直接查媒体查询：CAN_HOVER 定义在文件靠后的位置，模块初始化阶段读不到。 */
  const canHover = !!(window.matchMedia
    && window.matchMedia('(hover: hover) and (pointer: fine)').matches);
  if (!canHover) {
    P.addEventListener('click', e => {
      const t = e.target;
      if (!t || !t.closest) return;
      // 点在控件本体上（下拉框 / 复选框 / 滑块）不当作"想看说明"
      if (t.closest('select,input,button')) return;
      const el = t.closest('[title]');
      if (!el) { hide(); return; }
      /* 关键：<label> 里包着 select 时，浏览器的默认动作会把这次点击"转发"给
         里面的控件（弹出下拉框），并在 select 上再派发一次 click —— 那次 click
         往上找不到带 title 的元素就走 hide()，于是气泡闪一下就消失。
         取消 label 的默认动作即可（2026-11-11 手机实测，只有包着下拉框的那项有）。 */
      e.preventDefault();
      hide();
      show(el);
    });
  }
  /* 气泡挂在 body 上（fixed），面板又是被 ✕ / ☰ / Esc 各自改 hidden 关掉的 ——
     哪天面板从别处关掉，气泡就成了"关不掉的浮窗"。点面板以外一律收掉。 */
  document.addEventListener('click', e => {
    if (!P.contains(e.target)) hide();
  }, true);
}
initSettingTips();

/* ================= 进度条：点击 / 拖动 / 悬停预览 ================= */
/* 像视频播放器那样：点哪跳哪。比例先换算成"第几条指令"，再**吸附到它前面最近的一句台词**
   —— 必须落在 ShowMessage 的下标上，因为 seekTo 是从头重放到那一条来重建画面的。 */
function pickLineAtRatio(ratio) {
  const list = lineIdxList();
  if (!list.length) return null;
  const r = Math.max(0, Math.min(1, ratio));
  const target = Math.round(r * (ST.methods.length - 1));
  let pick = list[0];
  for (const i of list) { if (i <= target) pick = i; else break; }
  return pick;
}
function seekByRatio(ratio) {
  if (!S.data || !ST.methods.length) return;
  const pick = pickLineAtRatio(ratio);
  if (pick == null) return;
  seekTo(pick, { keepPaused: !ST.running });
}

/** 气泡：第 K/T 句 + 台本估算的「位置时间 / 本段总时长」，跟着鼠标横坐标走（fixed，上方 6px） */
function showSeekTip(ratio, clientX) {
  const tip = $('#seekTip');
  const bar = $('#progress');
  if (!tip || !bar || !ST.methods.length) return;
  const midx = pickLineAtRatio(ratio);
  if (midx == null) return;
  const total = (ST.allLines || []).length;
  const no = (ST.lineMap && ST.lineMap[midx] != null) ? ST.lineMap[midx] + 1 : 0;
  const totalMs = partTimeMs();
  const timeTxt = totalMs
    ? `<em>约 ${fmtClock(timeAtLine(no))} / ${fmtClock(totalMs)}</em>` : '';
  tip.innerHTML = `<b>${no}/${total}</b> 句${timeTxt}`;
  tip.hidden = false;
  const r = bar.getBoundingClientRect();
  // 靠边时别让气泡跑出屏幕（半个气泡宽 ≈ 70px）
  const x = Math.min(window.innerWidth - 78, Math.max(78, clientX));
  tip.style.left = x + 'px';
  tip.style.top = (r.top - 6) + 'px';
}
function hideSeekTip() {
  const tip = $('#seekTip');
  if (tip) tip.hidden = true;
}

/** 拖动预览：填充变淡 + 跟手，松手才真跳 */
function paintSeekPreview(ratio) {
  const fill = $('#progress > i');
  if (!fill) return;
  fill.classList.add('pre');
  fill.style.width = (Math.max(0, Math.min(1, ratio)) * 100) + '%';
}
function clearSeekPreview() {
  const fill = $('#progress > i');
  if (fill) fill.classList.remove('pre');
}

/* 用 pointer 事件统一「点击」与「拖动」：
   **松手才 seekTo**。seekTo 要从前到后重放几百条指令重建画面，
   拖动过程中跟着跳等于一秒跳几十次，直接卡死；只有松手那一下值得付这个成本。 */
(() => {
  const bar = $('#progress');
  if (!bar) return;
  bar.title = L10N.t('ctrl.seek', '点击或拖动进度条，跳到想看的位置');
  const ratioAt = x => {
    const r = bar.getBoundingClientRect();
    return r.width ? Math.max(0, Math.min(1, (x - r.left) / r.width)) : 0;
  };
  bar.addEventListener('pointerdown', e => {
    if (!S.data || !ST.methods.length) return;
    seekDrag.on = true;
    seekDrag.ratio = ratioAt(e.clientX);
    bar.classList.add('drag');
    try { bar.setPointerCapture(e.pointerId); } catch (err) { }
    paintSeekPreview(seekDrag.ratio);
    showSeekTip(seekDrag.ratio, e.clientX);
    e.preventDefault();               // 别让浏览器把拖动当文本选择/滚动
  });
  bar.addEventListener('pointermove', e => {
    const r = ratioAt(e.clientX);
    if (seekDrag.on) { seekDrag.ratio = r; paintSeekPreview(r); }
    showSeekTip(r, e.clientX);
  });
  const finish = () => {
    if (!seekDrag.on) return;
    seekDrag.on = false;
    bar.classList.remove('drag');
    hideSeekTip();
    clearSeekPreview();
    seekByRatio(seekDrag.ratio);       // seekTo 里会 updateProgress，填充宽度自然回到真实位置
  };
  bar.addEventListener('pointerup', finish);
  bar.addEventListener('pointercancel', () => {
    if (!seekDrag.on) return;
    seekDrag.on = false;
    bar.classList.remove('drag');
    hideSeekTip();
    clearSeekPreview();
    updateProgress();
  });
  bar.addEventListener('pointerleave', () => {
    if (!seekDrag.on) { hideSeekTip(); updateProgress(); }
  });
})();

/* ================= 键盘快捷键 =================
 * 绑定存在 SET 的 kXxx 字段里（可在「设置 → 播放/手势」里改），所有显示都从这里算：
 *   · 控制条最右边「?」的悬停文字与弹出的快捷键卡片
 *   · 「⚙ / ⛶ 全屏 / 收起侧栏」按钮括号里的键位
 *   · 手动模式提示、新手引导文案
 * 这样改键之后不会出现"卡片写着空格、实际却是 N"这种自相矛盾。 */
const KEY_ACTION_NAME = {
  play: ['key.play', '暂停 / 继续'],
  next: ['key.next', '下一句'],
  prev: ['key.prev', '上一句'],
  rush: ['key.rush', '快进'],
  settings: ['key.settings', '显示设置'],
  fullscreen: ['key.fullscreen', '全屏'],
  lang: ['key.lang', '切换语言'],
  sidebar: ['key.sidebar', '收起 / 展开左侧栏'],
  hist: ['key.hist', '收起 / 展开右侧栏'],
};
/* 改键时要挡住的键：浏览器自己的功能（刷新/全屏/切标签）不该被抢 */
const KEY_BLOCKED = ['Tab', 'F5', 'F11', 'F12', 'PrintScreen'];

/** 某个动作绑的键（数组，第一个是主键）；缺字段就退回默认 */
function keySlots(action) {
  const v = SET ? SET[KEY_FIELDS[action]] : '';
  const raw = (typeof v === 'string' && v) ? v : (DEFAULT_KEYS[action] || '');
  const out = [];
  for (const c of String(raw).split(',')) {
    const s = c.trim();
    if (s && out.indexOf(s) < 0) out.push(s);
  }
  return out;
}

/** 某个动作的键位写回 SET（逗号拼成标量：prefs 只收标量，见 server/prefs.py） */
function setKeySlots(action, codes) {
  const seen = {};
  const out = [];
  for (const c of codes) {
    if (!c || seen[c]) continue;
    seen[c] = 1;
    out.push(c);
  }
  SET[KEY_FIELDS[action]] = out.join(',');
}

/** 清洗绑定：一个键只能属于一个动作（重复的只留先出现的），空动作补默认 */
function sanitizeKeys() {
  const used = {};
  for (const a in KEY_FIELDS) {
    const keep = [];
    for (const c of keySlots(a)) {
      if (used[c]) continue;
      used[c] = 1;
      keep.push(c);
    }
    setKeySlots(a, keep);
  }
  // 空了的动作（脏数据/手改 localStorage）补默认里还没被占用的键
  for (const a in KEY_FIELDS) {
    if (keySlots(a).length) continue;
    const keep = [];
    for (const c of String(DEFAULT_KEYS[a] || '').split(',')) {
      if (!c || used[c]) continue;
      used[c] = 1;
      keep.push(c);
    }
    setKeySlots(a, keep);
  }
}

/** code → 动作名 */
function keyMap() {
  const map = {};
  for (const a in KEY_FIELDS) {
    for (const c of keySlots(a)) {
      if (!map[c]) map[c] = a;
    }
  }
  // 小键盘回车跟主键盘回车同义：不占一个键位框，但照样能用
  if (map.Enter && !map.NumpadEnter) map.NumpadEnter = map.Enter;
  return map;
}
const keyActionOf = code => keyMap()[code] || null;

/** 某个动作当前可用的所有键，主键在前 */
function activeKeyCodes(action) {
  return keySlots(action);
}

/** e.code → 给人看的键名（中文/日文都走 ui.json，符号类直接给字符） */
function keyLabelOf(code) {
  if (!code) return '—';
  const fixed = {
    Space: L10N.t('key.space', '空格'),
    Enter: L10N.t('key.enter', '回车'),
    NumpadEnter: L10N.t('key.enter', '回车'),
    Backspace: L10N.t('key.backspace', '退格'),
  };
  if (fixed[code]) return fixed[code];
  const sym = {
    ArrowUp: '↑', ArrowDown: '↓', ArrowLeft: '←', ArrowRight: '→',
    BracketLeft: '[', BracketRight: ']', Semicolon: ';', Quote: "'",
    Comma: ',', Period: '.', Slash: '/', Backslash: '\\',
    Minus: '-', Equal: '=', Backquote: '`', Escape: 'Esc', Tab: 'Tab',
  };
  if (sym[code]) return sym[code];
  if (/^Key[A-Z]$/.test(code)) return code.slice(3);
  if (/^Digit[0-9]$/.test(code)) return code.slice(5);
  if (/^Numpad[0-9]$/.test(code)) return L10N.t('key.numpad', '小键盘 ') + code.slice(6);
  if (/^F\d{1,2}$/.test(code)) return code;
  return code;
}

/** 一个动作的键位说明，如「空格 / P」「回车 / ↓ / →」 */
function keyLabelsOf(action, sep) {
  const seen = {};
  const out = [];
  for (const c of activeKeyCodes(action)) {
    if (c === 'NumpadEnter') continue;          // 和回车重复，不占字数
    const l = keyLabelOf(c);
    if (seen[l]) continue;
    seen[l] = 1; out.push(l);
  }
  return out.join(sep || ' / ');
}

const keyActionName = a => (KEY_ACTION_NAME[a]
  ? L10N.t(KEY_ACTION_NAME[a][0], KEY_ACTION_NAME[a][1]) : a);

/** 把所有"按键提示"文字按当前绑定重写一遍（切语言也要重跑一遍） */
function syncKeyHints() {
  const btnKeys = document.getElementById('btnKeys');
  if (btnKeys) {
    btnKeys.title = L10N.t('ctrl.hotkeys',
      '{play} 暂停 · {next} 下一句 · {prev} 上一句 · 按住 {rush} 快进',
      { play: keyLabelsOf('play'), next: keyLabelsOf('next'),
        prev: keyLabelsOf('prev'), rush: keyLabelsOf('rush') });
  }
  const btnSet = document.getElementById('btnSet');
  if (btnSet) {
    btnSet.title = L10N.t('ctrl.settings', '显示设置（{key}）',
      { key: keyLabelsOf('settings') });
  }
  const btnFs = document.getElementById('btnFs');
  if (btnFs) {
    /* 只写 aria-label：这个按钮上已经有「全屏 / 网页全屏」菜单，再挂 title
       就会被浏览器再弹一个原生气泡（2026-11-23 用户报的两个浮窗）。 */
    btnFs.setAttribute('aria-label', _fsActive()
      ? L10N.t('ctrl.fsExit', '退出全屏（{key}）', { key: keyLabelsOf('fullscreen') })
      : L10N.t('ctrl.fs', '全屏（{key}）', { key: keyLabelsOf('fullscreen') }));
  }
  const sToggle = document.getElementById('sToggle');
  if (sToggle) {
    sToggle.title = L10N.t('ctrl.sidebar', '收起 / 展开左侧栏（{key}）',
      { key: keyLabelsOf('sidebar') });
  }
  const hToggle = document.getElementById('hToggle');
  if (hToggle) {
    hToggle.title = L10N.t('ctrl.hist', '收起 / 展开右侧栏（{key}）',
      { key: keyLabelsOf('hist') });
  }
  syncKeyButtons();
}

/** 设置页里「改键」按钮上的键名：一个动作一个框，几个键就几个框（竖线分隔）。
 *  **框的数量不随绑定减少**：某个键被改键「挪」到别的动作后，这里留一个**空格子**
 *  （虚线框），而不是把那一格删掉 —— 否则用户只会看到「下一句怎么只剩回车」，
 *  既看不出少的是哪一格，也不知道点哪儿能补回来（2026-11-20 用户要求）。
 *  空格子点一下就是"给这一格绑一个键"，与改键走同一条路径。 */
function syncKeyButtons() {
  document.querySelectorAll('#settings .kkeys').forEach(host => {
    const a = host.dataset.k;
    if (!a) return;
    // 正在等按键的那个框别动，否则"请按键…"会被立刻覆盖掉
    if (host.querySelector('.kbind.wait')) return;
    const slots = keySlots(a);
    const defN = String(DEFAULT_KEYS[a] || '').split(',').filter(s => s.trim()).length;
    const n = Math.max(slots.length, defN);      // 至少按默认的格数摆，缺的留空
    const out = [];
    for (let i = 0; i < n; i++) {
      if (i) out.push('<i class="ksep" aria-hidden="true"></i>');
      const c = slots[i];
      out.push(c
        ? `<button type="button" class="kbind" data-k="${a}" data-i="${i}">`
          + `${esc(keyLabelOf(c))}</button>`
        : `<button type="button" class="kbind empty" data-k="${a}" data-i="${i}"`
          + ` aria-label="${esc(L10N.t('set.keyEmpty', '未设置，点击绑定'))}"></button>`);
    }
    host.innerHTML = out.join('');
  });
}

/* ---- 改键：点按钮 → 下一个按键即生效 ---- */
let _keyCapBtn = null, _keyCapHandler = null;
function endKeyCapture() {
  if (_keyCapHandler) {
    window.removeEventListener('keydown', _keyCapHandler, true);
    _keyCapHandler = null;
  }
  const btn = _keyCapBtn;
  _keyCapBtn = null;
  if (btn) { btn.classList.remove('wait'); syncKeyButtons(); }
}

function startKeyCapture(btn) {
  const act = btn.dataset.k;
  const idx = Math.max(0, parseInt(btn.dataset.i, 10) || 0);
  endKeyCapture();                 // 可能重画过整行，下面按 动作+序号 重新取一次元素
  const live = document.querySelector(
    `#settings .kbind[data-k="${act}"][data-i="${idx}"]`) || btn;
  _keyCapBtn = live;
  live.classList.add('wait');
  live.textContent = L10N.t('set.keyWait', '请按键…');
  _keyCapHandler = e => {
    e.preventDefault();
    e.stopPropagation();
    const code = e.code;
    // Esc = 放弃；单独按修饰键不算按键
    if (code === 'Escape') { endKeyCapture(); return; }
    if (/^(Shift|Control|Alt|Meta|OS)(Left|Right)?$/.test(code)) return;
    if (KEY_BLOCKED.indexOf(code) >= 0) {
      toast(L10N.t('toast.keyReserved', '这个键浏览器要用，换一个吧'));
      return;
    }
    /* 同一个键只能属于一个动作：
       别的动作还有别的键可用时，直接"挪"过来（顺手、符合直觉）；
       那动作只剩这一个键时不动它，让用户自己去改，免得把功能弄没。 */
    let moved = null;
    for (const a in KEY_FIELDS) {
      if (a === act) continue;
      const slots = keySlots(a);
      if (slots.indexOf(code) < 0) continue;
      if (slots.length < 2) {
        toast(L10N.t('toast.keyConflict', '「{k}」已经分配给「{a}」，请先改那一个',
          { k: keyLabelOf(code), a: keyActionName(a) }));
        return;
      }
      setKeySlots(a, slots.filter(c => c !== code));
      moved = a;
      break;
    }
    const mine = keySlots(act).filter(c => c !== code);
    mine[idx] = code;                       // 覆盖被点的那个框；越界时自动追加
    setKeySlots(act, mine.filter(Boolean));
    endKeyCapture();
    applySettings();
    toast(moved
      ? L10N.t('toast.keyMoved', '「{k}」已从「{a}」改到这里（原处不再响应）',
        { k: keyLabelOf(code), a: keyActionName(moved) })
      : L10N.t('toast.keySaved', '快捷键已改为 {k}', { k: keyLabelOf(code) }));
  };
  window.addEventListener('keydown', _keyCapHandler, true);
}
/* 键位框是 syncKeyButtons() 动态重画的，所以用事件代理，别逐个 bind */
const _setPanel = $('#settings');
if (_setPanel) {
  _setPanel.addEventListener('click', e => {
    const b = e.target && e.target.closest && e.target.closest('.kbind');
    if (!b) return;
    e.preventDefault();
    startKeyCapture(b);
  });
}
/* 改键过程中点了别处 = 放弃（不然下一次随便打字就被绑走） */
document.addEventListener('click', e => {
  if (!_keyCapBtn) return;
  if (e.target && e.target.closest && e.target.closest('.kbind')) return;
  endKeyCapture();
}, true);

/* ================= 快捷键帮助（最右边的 ? 按钮） ================= */
/* 原来这个按钮只有 title，**没有 onclick**，用户点了没反应。
   现在点一下弹一张小卡片，把播放器实际绑定的快捷键列清楚（内容按绑定表实时生成）。 */
function keyHelpRows() {
  const rows = [];
  ['play', 'next', 'prev', 'rush', 'settings', 'fullscreen', 'lang', 'sidebar', 'hist']
    .forEach(a => rows.push([keyLabelsOf(a), KEY_ACTION_NAME[a][0], KEY_ACTION_NAME[a][1]]));
  /* 触屏全屏的点按/滑动：文案跟着设置走，别写死"点画面=暂停" */
  const tapName = v => ({
    bar: L10N.t('opt.tap.bar', '弹出工具栏（不暂停）'),
    next: L10N.t('opt.tap.next', '下一句'),
    pause: L10N.t('opt.tap.pause', '暂停 / 继续（同时弹出工具栏）'),
  })[v] || '';
  rows.push(['点画面', 'keys._tapOnce', tapName(SET.tapOnce)]);
  if (SET.tapTwice !== 'none') rows.push(['连点两下', 'keys._tapTwice', tapName(SET.tapTwice)]);
  if (SET.swipeX === 'line') rows.push(['左右滑动', 'keys._swipe', L10N.t('keys.swipe', '上一句 / 下一句')]);
  rows.push(['Esc', 'keys.esc', '关闭浮层']);
  return rows;
}

function closeKeyHelp() {
  const t = $('#keyTip');
  if (t) t.remove();
}

function toggleKeyHelp() {
  if ($('#keyTip')) { closeKeyHelp(); return; }
  const btn = $('#btnKeys');
  const tip = document.createElement('div');
  tip.id = 'keyTip';
  tip.innerHTML = `<div class="kt-h">${L10N.t('keys.title', '快捷键')}</div>`
    + keyHelpRows().map(([k, key, def]) =>
      `<div class="kt-r"><kbd>${esc(k)}</kbd><span>${esc(L10N.t(key, def))}</span></div>`).join('')
    + `<div class="kt-n">${esc(L10N.t('keys.editNote', '键位可以在「设置 → 播放/手势」里改'))}</div>`;
  document.body.appendChild(tip);
  const b = btn.getBoundingClientRect();
  tip.style.right = Math.max(8, Math.round(innerWidth - b.right)) + 'px';
  tip.style.bottom = Math.round(innerHeight - b.top + 8) + 'px';
}

if ($('#btnKeys')) {
  $('#btnKeys').onclick = e => { e.stopPropagation(); toggleKeyHelp(); };
  // 点别处 / 滚轮 / 窗口变化就收起，别让它一直挂着挡画面
  document.addEventListener('click', e => {
    if (!$('#keyTip')) return;
    if (e.target.closest && e.target.closest('#keyTip')) return;
    if (e.target.id === 'btnKeys') return;
    closeKeyHelp();
  });
  window.addEventListener('resize', closeKeyHelp);
}
if ($('#setClose')) {
  $('#setClose').onclick = () => { $('#settings').hidden = true; };
}

/* 关闭按钮是**面板外的浮窗**，位置随面板实时算：
 *   · 贴在面板右上角内侧（面板不再铺满整页后，左边没有空位给它了）
 *   · 右上角正好是页签栏右端的空白区，不遮挡任何控件
 * 面板显隐由很多地方改（按钮、Esc、代码），用 MutationObserver 统一同步，
 * 免得漏一处就出现"面板关了按钮还在"。 */
(function bindSetClose() {
  const st = $('#settings');
  const btn = $('#setClose');
  if (!st || !btn) return;

  function place() {
    const r = st.getBoundingClientRect();
    if (!r.height) return;
    btn.style.top = Math.round(r.top + 8) + 'px';
    btn.style.right = Math.max(6, Math.round(window.innerWidth - r.right + 8)) + 'px';
  }

  function sync() {
    btn.hidden = st.hidden;
    if (!st.hidden) {
      // 面板刚显示时高度可能还没算好，下一帧再定位一次
      place();
      requestAnimationFrame(place);
    }
  }

  new MutationObserver(sync).observe(st, {
    attributes: true, attributeFilter: ['hidden'],
  });
  window.addEventListener('resize', function () {
    SET_H = 0;                 // 尺寸变了重新量最高页（桌面↔移动切换也要能松开固定高度）
    fixSettingsHeight();
    if (!st.hidden) place();
  });
  sync();
  watchSettingsHeight();       // 面板内结构/文案变化时兜底重算（只在装不下时动）
})();
/* 设置面板的滑块：自己接管拖动。
   有些内嵌浏览器（Electron / webview）里原生 range 只响应"点击跳到该点"，
   按住拖动时 thumb 不跟随 —— 这里按 pointer 坐标直接换算数值再派发 input，
   原生实现正常时两者结果一致，不会互相打架。 */
function bindRangeDrag(inp) {
  if (!inp || inp.dataset.dragBound) return;
  inp.dataset.dragBound = '1';
  inp.style.touchAction = 'none';
  const apply = clientX => {
    const r = inp.getBoundingClientRect();
    if (!r.width) return;
    const min = +inp.min || 0;
    const max = +inp.max || 100;
    const step = +inp.step || 1;
    let ratio = (clientX - r.left) / r.width;
    ratio = Math.min(1, Math.max(0, ratio));
    let v = min + ratio * (max - min);
    v = min + Math.round((v - min) / step) * step;
    v = Math.min(max, Math.max(min, v));
    if (+inp.value === v) return;
    inp.value = v;
    inp.dispatchEvent(new Event('input', { bubbles: true }));
  };
  inp.addEventListener('pointerdown', e => {
    if (e.button !== 0) return;
    e.preventDefault();                 // 别让 label 抢焦点，也别触发文本选择
    try { inp.setPointerCapture(e.pointerId); } catch (_) { /* 忽略 */ }
    apply(e.clientX);
    const move = ev => apply(ev.clientX);
    const up = () => {
      inp.removeEventListener('pointermove', move);
      inp.removeEventListener('pointerup', up);
      inp.removeEventListener('pointercancel', up);
    };
    inp.addEventListener('pointermove', move);
    inp.addEventListener('pointerup', up);
    inp.addEventListener('pointercancel', up);
  });
}
document.querySelectorAll('#settings input[type=range]').forEach(bindRangeDrag);

$('#btnReset').onclick = resetSettings;
$('#setA').oninput = e => { SET.alpha = +e.target.value; applySettings(); };
$('#setFS').oninput = e => { SET.fs = +e.target.value; applySettings(); };
$('#setType').oninput = e => { SET.typeRate = +e.target.value / 100; applySettings(); };
/* 显示/隐藏对话框：放在控制栏（#btnWin），不再进设置面板 */
function updateWinBtn() {
  const b = $('#btnWin');
  if (b) b.classList.toggle('off', !SET.showWin);
}
$('#btnWin').onclick = () => {
  SET.showWin = !SET.showWin;
  applySettings();
  const w = $('#msgWindow');
  if (SET.showWin) w.classList.add('on');   // 立即显：把当前框的 .on 加回
  else w.classList.remove('on');            // 立即隐
  updateWinBtn();
};
$('#setNameX').oninput = e => { SET.nameX = +e.target.value; applySettings(); };
$('#setNameY').oninput = e => { SET.nameY = +e.target.value; applySettings(); };
$('#setNameAlign').onchange = e => { SET.nameAlign = e.target.value; applySettings(); };
/* ---- 角色头像 ---- */
if ($('#setAvShow')) $('#setAvShow').onchange = e => {
  SET.avShow = e.target.checked;
  SET.avUserOn = e.target.checked;
  syncAvPanel();
  applySettings();
  // 刚打开头像时自动切到「话者」页，否则展开项在别的页里用户看不到
  if (SET.avShow) showSetPage('name');
  toast(SET.avShow ? '已启用角色头像' : '已关闭角色头像');
};
if ($('#setAvPos')) $('#setAvPos').onchange = e => { SET.avPos = e.target.value; applySettings(); };
if ($('#setAvShape')) $('#setAvShape').onchange = e => { SET.avShape = e.target.value; applySettings(); };
if ($('#setAvRing')) $('#setAvRing').onchange = e => { SET.avRing = e.target.value; applySettings(); };
if ($('#setAvTone')) $('#setAvTone').onchange = e => {
  const prev = SET.avTone;
  SET.avTone = e.target.value;
  /* 切到「自定义」时，两个色块从刚选的那个预设接过来（首/末色），
     这样点一下就能在原配色上微调，不会突然跳成默认蓝。 */
  if (SET.avTone === 'custom' && prev !== 'custom') {
    const pair = avToneStops(prev);
    SET.avColor = pair[0];
    SET.avColor2 = pair[1];
  }
  /* 第一项「原图背景（跟随对话框）」兼作原来的「恢复原图背景」按钮：
     选它就是把底板换成对话框同色 + 提示，省掉一个独立按钮占的那一行。 */
  if (SET.avTone === 'dialog') toast('已恢复原图背景');
  applySettings();
};
if ($('#setAvColor')) $('#setAvColor').oninput = e => {
  SET.avColor = e.target.value;
  SET.avTone = 'custom';
  if ($('#setAvTone')) $('#setAvTone').value = 'custom';
  applySettings();
};
if ($('#setAvColor2')) $('#setAvColor2').oninput = e => {
  SET.avColor2 = e.target.value;
  SET.avTone = 'custom';
  if ($('#setAvTone')) $('#setAvTone').value = 'custom';
  applySettings();
};
if ($('#setAvSize')) $('#setAvSize').oninput = e => { SET.avSize = +e.target.value; applySettings(); };
if ($('#setAvGap')) $('#setAvGap').oninput = e => { SET.avGap = +e.target.value; applySettings(); };
if ($('#setAvX')) $('#setAvX').oninput = e => { SET.avX = +e.target.value; applySettings(); };
if ($('#setAvY')) $('#setAvY').oninput = e => { SET.avY = +e.target.value; applySettings(); };
$('#setPartial').onchange = e => { SET.showPartial = e.target.checked; applySettings(); };
if ($('#setHoldPart5')) {
  $('#setHoldPart5').onchange = e => {
    SET.holdLastPart = e.target.checked;
    applySettings();
    toast(SET.holdLastPart
      ? '角色剧情播完第 5 段会停下，最后一段需手动切换'
      : '自动模式下会连播到第 6 段');
  };
}
if ($('#setUseX2')) {
  $('#setUseX2').onchange = e => {
    SET.useX2 = e.target.checked;
    applySettings();
    // 已渲染的图不会自动换，重画当前画面即可
    if (ST.methods.length) seekTo(ST.curMsgIdx ?? 0, { keepPaused: !ST.running });
    toast(SET.useX2 ? '将优先使用超分图' : '只用原图（更省内存）');
  };
}
$('#setMsgBox').onchange = e => { SET.msgBox = e.target.value; applySettings(); };
$('#setMsgBg').onchange = e => { SET.msgBg = e.target.value; applySettings(); };
$('#setMsgColor').onchange = e => { SET.msgColor = e.target.value; applySettings(); };
$('#setMsgFont').onchange = e => { SET.msgFont = e.target.value; applySettings(); };
$('#setLH').oninput = e => { SET.msgLH = +e.target.value / 100; applySettings(); };
$('#setMsgH').oninput = e => { SET.msgH = +e.target.value; applySettings(); };
$('#setMsgY').oninput = e => { SET.msgY = +e.target.value; applySettings(); };
$('#setStroke').oninput = e => { SET.msgStroke = +e.target.value / 10; applySettings(); };
if ($('#setMsgW')) $('#setMsgW').oninput = e => { SET.msgW = +e.target.value; applySettings(); };
if ($('#setMsgPos')) $('#setMsgPos').oninput = e => { SET.msgPos = +e.target.value; applySettings(); };
if ($('#setMsgTextX')) $('#setMsgTextX').oninput = e => { SET.msgTextX = +e.target.value; applySettings(); };
/* 「文本框 / 话者」这两页调的全是面板底下那块东西（框、名条、头像），
   面板不透明就完全挡住了 → 拖滑块 / 改下拉时临时半透明，松手立刻恢复。
   只在这两页生效：别的页（音量、节奏）没什么可看的，没必要让面板闪。 */
(function initSetPeek() {
  const box = $('#settings');
  if (!box) return;
  const need = () => SET_PAGE === 'window' || SET_PAGE === 'name';
  let on = false, until = 0, timer = null;
  const set = v => {
    if (v === on) return;
    on = v;
    box.classList.toggle('peek', v);
  };
  /* ms>0：自己亮 ms 毫秒再收（下拉框改完留一眼看结果）；
     ms=0：亮着等松手/失焦（拖滑块）。 */
  const hold = ms => {
    until = Date.now() + ms;
    set(true);
    if (timer) { clearTimeout(timer); timer = null; }
    if (ms > 0) {
      timer = setTimeout(() => { timer = null; until = 0; set(false); }, ms + 30);
    }
  };
  const release = () => {
    if (until > Date.now()) return;      // 还在保留窗口里，交给上面的定时器收
    set(false);
  };
  const isRange = t => !!(t && t.matches && t.matches('input[type=range]'));
  box.addEventListener('pointerdown', e => { if (need() && isRange(e.target)) hold(0); });
  box.addEventListener('focusin', e => { if (need() && isRange(e.target)) hold(0); });
  box.addEventListener('focusout', release);
  box.addEventListener('change', e => {
    if (!need() || !e.target || !e.target.matches || !e.target.matches('select')) return;
    hold(700);
  });
  ['pointerup', 'pointercancel'].forEach(t => window.addEventListener(t, release, true));
  window.addEventListener('blur', () => { until = 0; set(false); });
})();
$('#setAlign').onchange = e => { SET.msgAlign = e.target.value; applySettings(); };
$('#setBgm').oninput = e => { SET.bgmVol = +e.target.value / 100; applySettings(); };
$('#setSe').oninput = e => { SET.seVol = +e.target.value / 100; applySettings(); };
$('#setVoice').oninput = e => { SET.voiceVol = +e.target.value / 100; applySettings(); };
$('#setFit').onchange = e => { SET.fit = e.target.value; applySettings(); };
$('#setTextMode').onchange = e => { SET.instantText = e.target.value === 'instant'; applySettings(); };
$('#setPpc').oninput = e => { SET.pausePerChar = +e.target.value; applySettings(); };
$('#setPb').oninput = e => { SET.pauseBase = +e.target.value; applySettings(); };
$('#setPav').oninput = e => { SET.pauseAfterVoice = +e.target.value; applySettings(); };

/* ---- 播放/手势：点按、滑动、全屏工具栏 ---- */
[['#setTapOnce', 'tapOnce'], ['#setTapTwice', 'tapTwice'], ['#setHoldAct', 'holdAct'],
 ['#setSwipeX', 'swipeX'], ['#setFsBarPos', 'fsBarPos']].forEach(([sel, key]) => {
  const el = $(sel);
  if (el) el.onchange = e => { SET[key] = e.target.value; applySettings(); };
});
/* 「弹出工具栏」和「暂停/继续」都会把工具栏叫出来，单击换成「下一句」时
   不用再自动改双击了，用户选什么就是什么（由上面那组通用 onchange 处理）。 */
if ($('#setFsBarHide')) {
  $('#setFsBarHide').onchange = e => {
    SET.fsBarHide = +e.target.value || 0;
    applySettings();
    // 正在全屏看着：立刻按新时长重排一次，改完马上能感觉到
    if (_fsActive()) showFsChrome();
  };
}
if ($('#setFsBarLift')) {
  $('#setFsBarLift').onchange = e => { SET.fsBarLift = e.target.checked; applySettings(); };
}
/* 工具栏按钮组：至少留一组，否则工具栏弹出来是空的 */
document.querySelectorAll('#settings .kchecks input[data-bar]').forEach(inp => {
  inp.onchange = () => {
    const on = Array.prototype.slice
      .call(document.querySelectorAll('#settings .kchecks input[data-bar]'))
      .filter(x => x.checked).map(x => x.dataset.bar);
    if (!on.length) {
      inp.checked = true;
      toast(L10N.t('toast.barNeedOne', '工具栏至少要留一组按钮'));
      return;
    }
    SET.fsBarShow = on.join(',');
    applySettings();
  };
});

/* ================= 剧情来源（侧栏列表） ================= */
/* SRC 只决定「左侧列表显示哪一类剧情」，与正在播放的内容无关；
   播放状态一律由 S.key / S.data 描述。
   用户最后停在哪个分类也要记住（用户 2026-11-03 要求保存筛选条件：
   上次在「活动」里翻剧情，下次打开不该又跳回「角色」）。 */
const SRC_KEY = 'escah_src';
const SRC_ALL = ['char', 'main', 'event', 'other'];
let SRC = (function () {
  // 偏好层优先（可能来自别的设备 / userdata/prefs.json），老键只作为迁移来源
  const v = (window.UD && window.UD.prefValue) ? window.UD.prefValue('ui', 'src', null) : null;
  if (v && SRC_ALL.indexOf(v) >= 0) return v;
  try {
    const s = localStorage.getItem(SRC_KEY);
    if (s && SRC_ALL.indexOf(s) >= 0) return s;
  } catch (e) { }
  return 'char';
})();
function saveSrc() {
  if (window.UD && window.UD.syncPref) window.UD.syncPref('ui', 'src', SRC);
  try { localStorage.setItem(SRC_KEY, SRC); } catch (e) { }
}
const S = { key: null, kind: 'char', char: null, data: null, voiceRes: 0, base: 0 };

/** 按 key 取 advindex 条目：**优先整包条目**（没有 part 的），
    因为序章会以「同一 key + part」的形式额外挂几条别名。 */
function advByKey(key) {
  return ADV.find(a => a.key === key && !Number.isInteger(a.part))
    || ADV.find(a => a.key === key);
}

/** 序章别名对应的播放窗口：advindex 里同一个 key 可以挂多条（adv_op 的
 *  「第1/2/3部 序章」），条目的 part = 在整包里的起始段、parts = 本部占的段数。
 *  返回 {start, n, title}；不是别名条目（普通剧情 / 「开场」整包）返回 null = 播全包。
 *  段号传整包绝对下标；落在窗口内部任意一段也算命中，便于 ?part= 深链。 */
function advSpan(key, part) {
  if (!Number.isInteger(part)) return null;
  const a = ADV.find(x => x.key === key && Number.isInteger(x.part)
    && part >= x.part && part < x.part + Math.max(1, +x.parts || 1));
  if (!a) return null;
  return { start: a.part, n: Math.max(1, +a.parts || 1), title: a.title || '' };
}

/** 剧情标题（用于列表与复制定位信息）。
    侧栏每一行左边已经有「主/活/其」标签，所以标题里**不再重复**分类名：
    序章 → 「第2部 序章」；主线章节 → 「第2部 第1章」；活动/其他 → 「第47话」。
    实现搬到 common.js 的 ESC.storyTitle —— 控制台 ②③⑤ 的列表、导出列表
    都用同一份，否则同一部剧情会在两处显示成两个名字。 */
function storyTitle(key) {
  return ESC.storyTitle(key);
}

function toast(msg) {
  const el = $('#toast');
  if (!el) return;
  el.textContent = msg;
  el.classList.add('on');
  clearTimeout(el._t);
  /* 停留时间随字数走：固定 1.6 秒只够读「已复制」这种短句，
     报"哪几部剧情没下载"那种长句根本看不清就消失了。 */
  const ms = Math.min(6000, 1600 + String(msg).length * 120);
  el._t = setTimeout(() => el.classList.remove('on'), ms);
}

function copyText(text, msg) {
  const ok = () => toast(msg);
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(ok).catch(fallback);
  } else fallback();
  function fallback() {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); ok(); } catch (e) { }
    ta.remove();
  }
}

/** 稀有度归一化：SSR/SR/R，其余归为 other */
function rarityOf(cid) {
  const r = (CHARMETA[cid] || {}).r || '';
  return (r === 'SSR' || r === 'SR' || r === 'R') ? r : 'other';
}

/* ================= 收藏夹 / 播放进度 =================
 * 数据层在 assets/js/userdata.js（CG 页共用同一份 localStorage），这里只负责
 * 把它接进左侧列表：每行一颗 ★ + 一行"看到多少"，外加「播放记录」视图。
 *
 * 收藏粒度 = 列表里的一行：
 *   角色 / 主线 / 活动 → 整部剧情（char_12 / adv_event_42）
 *   「其他」的一话     → 包 + 段（adv_other_7#2），因为那才是用户点的那一项
 */
const UD = window.UD || null;
/* 「播放记录」视图开关：点 rar-row 第四格切换，列表换成"最近看过什么"。
   和分类（src）、资源筛选（dlf）、排序/稀有度一样属于"列表筛选条件"，
   刷新后要留住 —— 否则每次打开都得重点一次（用户 2026-11-09 反馈）。
   注意别和 escah_hist 混了：那个是右侧「文本列表」面板的开合，故意不跨设备同步。 */
let HIST_ON = false;
const HIST_KEY = 'escah_hist_view';   // 偏好层不可用时的兜底键

/** 读「播放记录」开关：偏好层优先（能跟 userdata/prefs.json 跨设备），本机老键兜底 */
function readHistPref() {
  const v = (UD && UD.prefValue) ? UD.prefValue('ui', 'hist', null) : null;
  if (v != null) return v === '1' || v === 1 || v === true;
  try { return localStorage.getItem(HIST_KEY) === '1'; } catch (e) { return false; }
}

/** 一行的收藏 id（part 传 null 表示整部剧情） */
function favIdStory(key, part) {
  return (part == null) ? String(key) : String(key) + '#' + part;
}
const dlFilterVal = () => ($('#dlFilter') || {}).value || '';
const favOnly = () => dlFilterVal() === 'fav';

/** 收藏星（拼进 innerHTML；点击在 bindFav 里绑） */
function favHTML(id) {
  if (!UD) return '';
  const on = UD.isFav('story', id);
  return `<span class="fav${on ? ' on' : ''}" title="${on ? '取消收藏' : '加入收藏'}">${on ? '★' : '☆'}</span>`;
}

/* 侧栏行（#charList）里的原生 title 全部转成 aria-label。
 *
 * 为什么：这一区域已经由 player.js 自己的 #bnrTip 弹详情卡（深色），而
 * index.html 给 #charList 加了 data-tip-off 让全站 tip.js 不要去抢 ——
 * 结果行上的 `title` 没人接管，浏览器会**再弹一个白底小气泡**：
 * 同一个行悬停时"一白一黑两个浮窗"（2026-11-23 用户反馈）。
 * title 是浏览器行为，CSS 关不掉，只能不写 title。语义挪到 aria-label：
 * 无障碍读屏、自动化脚本照样能读到，但不会再出现第二个气泡。 */
function deTitle(root) {
  if (!root) return;
  const all = [];
  if (root.getAttribute && root.getAttribute('title')) all.push(root);
  if (root.querySelectorAll) root.querySelectorAll('[title]').forEach(e => all.push(e));
  all.forEach(e => {
    const t = e.getAttribute('title');
    if (t) e.setAttribute('aria-label', t);
    e.removeAttribute('title');
  });
}

/* 详情卡里的「状态」一行。
 * `soft-missing` 的真实含义是「剧本在、语音目录不在」（`install.unit_state`），
 * 大多是官方源本来就没配语音。以前写成「缺公共素材」，用户会以为背景/横幅没下
 * 载（2026-11-23 反馈：漫画剧情显示缺公共素材）。漫画本来就没有语音，直接说
 * 可播放。 */
function stateText(st, manga) {
  if (st === 'missing') return '资源未下载';
  if (manga) return '可播放';
  if (st === 'voice-missing') return '可播放（缺剧情语音）';
  if (st === 'soft-missing') return '可播放（无语音）';
  return '可播放';
}

/** 播放进度提示：「第2/5段 45%」；其他视图按"话"取，段对不上就不显示。
 *  base：序章别名条目在整包里的起始段（adv_op 一个文件装了第1/2/3部序章）。
 *  传了它就按窗口内的相对段号显示 —— 整包的第 3 段在「第2部 序章」这一行里
 *  是「第1/1段」，不该显示成「第3/1段」。 */
function progHTML(key, part, totalParts, base) {
  const rec = UD ? UD.prog(key) : null;
  if (!rec) return '';
  const rel = (base == null) ? rec.p : rec.p - base;
  if (part != null && rec.p !== part) return '';
  if (part == null && base != null
    && (rel < 0 || rel >= (totalParts || 1))) return '';
  const seg = (totalParts && totalParts > 1) ? `第${rel + 1}/${totalParts}段 `
    : (rel > 0 ? `第${rel + 1}段 ` : '');
  // data-tp 记住总段数：播放中要就地刷新这行进度，格式不能变
  return `<span class="pg" data-tp="${totalParts || 0}"`
    + ` data-bp="${base == null ? '' : base}"`
    + ` title="上次看到：第 ${rel + 1} 段，第 ${UD.lineNo(rec)} 句 / 共 ${rec.n} 句">`
    + `${seg}${UD.progPct(rec)}%</span>`;
}

/** 正在播的这一行，进度文字就地跟着走。
 *  不重画整个列表（384 行太重、还会闪），只改那一行里已经存在的 .pg。
 *  列表里本来没有进度提示的行（第一次看）不在这里插入 —— 下次刷新自然就有了。 */
function syncRowProg() {
  if (!UD || !ST.key) return;
  const box = $('#charList');
  if (!box) return;
  const rec = UD.prog(ST.key);
  if (!rec) return;
  const absPart = ST.part + (S.base || 0);     // 进度里存的是整包绝对段号
  box.querySelectorAll(`.char-btn[data-key="${ST.key}"]`).forEach(row => {
    const part = row.dataset.part == null ? null : +row.dataset.part;
    const pg0 = row.querySelector('.sub .pg');
    const tp = pg0 ? (+pg0.dataset.tp || 0) : 0;
    // 序章别名行覆盖一整段窗口（tp 段），播放窗口内任一段都要更新；其他行精确匹配
    if (part != null && (tp ? (absPart < part || absPart >= part + tp)
      : part !== absPart)) return;
    const pg = pg0;
    if (!pg) return;
    // 序章别名行按窗口内相对段号显示（见 progHTML 的 base）
    const base = (pg.dataset.bp == null || pg.dataset.bp === '') ? null : +pg.dataset.bp;
    const rel = base == null ? rec.p : rec.p - base;
    const seg = (tp > 1) ? `第${rel + 1}/${tp}段 ` : (rel > 0 ? `第${rel + 1}段 ` : '');
    pg.textContent = `${seg}${UD.progPct(rec)}%`;
    // aria-label 而不是 title：行上已有 #bnrTip，title 会多弹一个浏览器白气泡
    pg.setAttribute('aria-label',
      `上次看到：第 ${rel + 1} 段，第 ${UD.lineNo(rec)} 句 / 共 ${rec.n} 句`);
  });
}

/** 绑收藏点击；onChange 用于"已收藏筛选开着时点掉就重画列表" */
function bindFav(root, id, onChange) {
  const el = root.querySelector('.fav');
  if (!el || !UD) return;
  el.onclick = ev => {
    ev.stopPropagation();          // 别顺手把这一行点开了
    const on = UD.toggleFav('story', id);
    el.classList.toggle('on', on);
    el.textContent = on ? '★' : '☆';
    el.setAttribute('aria-label', on ? '取消收藏' : '加入收藏');
    toast(on ? '已加入收藏' : '已取消收藏');
    if (onChange) onChange();
  };
}

/** 收藏 / 已下载筛选变化后要不要立刻重画（收藏筛选开着时，星点掉这行就该走） */
function refilterIfFav() {
  if (favOnly()) renderSidebar(($('#search') || {}).value || '');
}

/** 当前剧情每收到一句台词就记一次进度（内存立即更新，落盘由 UD 合并） */
let _progTitleKey = null, _progTitle = '';
/* ?noprog=1 测试钩子：自动化截图/联调时**不写播放进度**。
   无头浏览器一打开就会 hydrate 服务端的 marks.json，再把自己看到的那一段推回去
   —— 2026-11-14 就这么把用户真实进度从「第 1 段」改成了「第 8 段」（测试点了 ?part=8）。
   测试隔离优先于"记得进度"：截图/验证一律带这个参数。 */
let _noProg = null;
function noProg() {
  if (_noProg === null) {
    try { _noProg = new URLSearchParams(location.search).has('noprog'); }
    catch (e) { _noProg = false; }
  }
  return _noProg;
}
function noteProgress() {
  if (noProg()) return;
  if (!UD || !ST.key || ST.curMsgIdx == null || !ST.lineMap) return;
  const line = ST.lineMap[ST.curMsgIdx];
  if (line == null) return;
  if (_progTitleKey !== ST.key + '|' + (S.aliasTitle || '')) {
    _progTitleKey = ST.key + '|' + (S.aliasTitle || '');
    // 序章别名有自己的标题（第1/2/3部 序章），不能记成整包的「开场动画」
    _progTitle = S.aliasTitle || storyTitle(ST.key);
  }
  // 进度一律存整包绝对段号：序章别名把 S.data.parts 裁成了窗口，ST.part 是窗口内下标
  UD.setProg(ST.key, ST.part + (S.base || 0), ST.curMsgIdx, line,
    ST.allLines.length, _progTitle);
  syncRowProg();
}

/* ================= 云端有、本地没装的剧情 =================
 * index.js / advindex.js 都是随程序分发的静态索引，不随资源清单更新。
 * 所以官方新上线的角色/章节在控制台能装（那边从清单推导），但播放器侧栏里
 * 根本看不到 —— 用户会以为"没有这个角色 / 没有这个活动"。这里补一次：
 * 拉 /api/cdn/units，把"云端有、静态索引里没有"的单元并进列表并标未下载。
 *
 * 主线/活动/其他同样处理（2026-11-04 用户要求）：它们**没有 Wiki 可查**，
 * 名字只能靠 ESC.storyTitle 从编号推算（第N部 第X章 / 活动剧情 第N话），
 * 段数/句数要装了才知道，所以先显示"未下载"，点了引导去资源管理。
 */
let CLOUD_ONLY = [];        // 云端有、本地没装的**角色**（INDEX 里没有）
let CLOUD_ADV = [];         // 同上，但主线/活动/其他（ADV 里没有）
let _cloudLoaded = false;
let _cloudSig = '';         // 上次画进侧栏的云端清单（变了才重画，免得白闪）

function allChars() {
  if (!CLOUD_ONLY.length) return INDEX;
  /* 索引被原地更新过（别处装完剧情，见 ESC.watchData）时，这些 id 已经在 INDEX 里，
     再 concat 会出现两行同名角色 → 按 id 去一次重。 */
  const have = new Set(INDEX.map(c => +c.id));
  return INDEX.concat(CLOUD_ONLY.filter(c => !have.has(+c.id)));
}

function allAdv() {
  if (!CLOUD_ADV.length) return ADV;
  const have = new Set(ADV.map(a => a.key));
  return ADV.concat(CLOUD_ADV.filter(a => !have.has(a.key)));
}

/** 云端单元 key → 侧栏用的"伪 advindex 条目"（结构对齐 advindex.js） */
function cloudAdvRow(key) {
  const p = /^adv_(\w+?)(?:_(\d+))?$/.exec(String(key)) || [];
  const kind = p[1] || '';
  const no = p[2] ? +p[2] : null;
  return {
    key: key, kind: kind, no: no,
    title: storyTitle(key),           // 推算：第N部 第X章 / 活动剧情 第N话
    // 活动/其他没有官方顺序（bundle 编号 ≠ 发表顺序）→ 排到本类末尾
    order: (kind === 'main' && no !== null) ? no : 1000 + (no || 0),
    // 横幅按约定路径拼（与解包产物同名）；没下过就 404 → onerror 自己收起来
    cover: (no !== null && kind !== 'tutorial' && kind !== 'op')
      ? `media/img/story/${kind}_${no}.webp` : '',
    parts: 0, lines: 0, first: '', voices: 0, voiceRes: 0, cloud: true,
  };
}

/** 「云端有、本地没装」的提示文案。
 *  只说「发现 N 部新剧情（未下载）」用户还得自己去列表里翻是哪几部（2026-11-06 用户
 *  要求报清楚**哪一类、标题叫什么**），所以这里把名字直接列出来；超过 4 条用
 *  「等 N 个」收口 —— 标题本身可能很长，全列出来 toast 会撑成一堵墙。
 *  标题一律走 ESC.storyTitle（"活动剧情 第42话" 这种自带分类名）。 */
function cloudTip(items) {
  const clean = s => String(s || '').replace('（未接入）', '');
  const names = items.map(it => clean(it.name));
  const chars = items.filter(it => it.kind === 'char').length;
  const advs = items.length - chars;
  const countText = [chars ? chars + ' 个角色' : '', advs ? advs + ' 部剧情' : '']
    .filter(Boolean).join('、');
  const MAX = 4;
  const list = names.slice(0, MAX).map(n => '「' + n + '」').join('、')
    + (names.length > MAX ? ' 等 ' + names.length + ' 个' : '');
  return '发现 ' + countText + '还没下载：' + list
    + '。到「资源管理」装上就会出现在这里';
}

/* 这条提示**只报新东西，且只报一次**（2026-11-18 用户反馈："你在强制用户安装吗，
   不装就持续骚扰？"）。原来的实现在每次页面加载时都对着"云端有、本地没装"全集
   喊一遍 —— 用户故意不装的 2 部剧情于是每翻一页就弹一次。
   现在：记住上次报过的 key（pref ``ui.cloudTipSeen``），只有**这次多出来的**才
   提示；第一次跑（没有记录）静默记下不弹。列表里的"未下载"条目照旧显示，
   想装的时候随时能点，不靠弹窗催。 */
function cloudSeenKeys() {
  const raw = (UD && UD.prefValue) ? UD.prefValue('ui', 'cloudTipSeen', '') : '';
  return new Set(String(raw || '').split(',').filter(Boolean));
}
function cloudMarkSeen(keys) {
  if (!UD || !UD.syncPref) return;
  // 只存**当前**这批：装掉的自然从记录里消失，将来若又缺了会重新提示一次
  UD.syncPref('ui', 'cloudTipSeen', keys.join(','));
}

async function loadCloudChars() {
  if (_cloudLoaded || !window.PACKSTATE) return;
  _cloudLoaded = true;
  try {
    const r = await fetch('api/cdn/units', { cache: 'no-store' });
    if (!r.ok) return;
    const d = await r.json();
    if (d.needManifest) return;              // 清单还没下，等用户装完再说
    /* 「索引里没有」≠「没下载」：本地状态才是唯一依据。
       2026-11-06 就是这样翻车的 —— 漫画活动（0 句台词的 ShowEventCg 连环画）被旧
       规则挡在 advindex 之外，剧本文件其实好好装着，资源管理显示「已全部安装」，
       而这里只看索引差异，于是弹「发现 5 部新剧情（未下载）」。两边说法打架。
       现在：只有 state=missing（清单有、本地没文件）才算未下载；已安装却没进索引
       的不再并进来（索引侧的根因已修，见 stages.sync_advindex 的空包判定）。 */
    const st = d.state || {};
    const isMissing = k => !st[k] || st[k] === 'missing';
    const have = new Set((INDEX || []).map(c => +c.id));
    const extra = [];
    ((d.units || {}).char || []).forEach(function (k) {
      const id = +String(k).slice(5);
      if (id && !have.has(id) && isMissing(String(k)))
        extra.push({ id: id, parts: 0, lines: 0, cloud: true });
    });
    const haveAdv = new Set((ADV || []).map(a => a.key));
    const extraAdv = [];
    ((d.units || {}).adv || []).forEach(function (k) {
      if (haveAdv.has(String(k))) return;
      if (!isMissing(String(k))) return;         // 装了、只是索引没登记 → 不谎报未下载
      extraAdv.push(cloudAdvRow(String(k)));
    });
    /* 一律覆盖（不是"有新的才写"）：装掉的那几部必须从"云端有、本地没装"里消失，
       否则索引更新后会出现同一部剧情两行（一行真索引、一行还挂在 cloud 上）。 */
    CLOUD_ONLY = extra;
    CLOUD_ADV = extraAdv;
    const items = [];
    extra.forEach(c => items.push({
      kind: 'char', key: 'char_' + c.id,
      name: storyTitle('char_' + c.id),
    }));
    extraAdv.forEach(a => items.push({
      kind: 'adv', key: a.key, name: a.title || storyTitle(a.key),
    }));
    /* 这批有变化就重画（装掉一部之后也要重画，才能把"未下载"那几行去掉） */
    const sig = items.map(it => it.key).join('|');
    if (sig !== _cloudSig) {
      _cloudSig = sig;
      renderSidebar((($('#search') || {}).value) || '');
      updateCnt();                  // 分类按钮上的总数跟着加上这些
    }
    /* 只提示**这次新出现的**，而且只提示一次（见 cloudSeenKeys 的说明）：
       用户故意不装的那几部不该每翻一页就弹一次。 */
    const seen = cloudSeenKeys();
    const firstRun = !seen.size;     // 头一次跑：静默记下，别拿全集骚扰老用户
    if (items.length) {
      if (!firstRun) {
        const fresh = items.filter(it => !seen.has(it.key));
        if (fresh.length) toast(cloudTip(fresh));
      }
      cloudMarkSeen(items.map(it => it.key));
    } else if (seen.size) {
      cloudMarkSeen([]);             // 全装完了：清掉记录，下次有新的还会提示
    }
  } catch (e) { /* 纯静态打开时没有服务端，忽略 */ }
}

/** 只更新"当前选中"高亮，**不重建列表**。
    点列表项播放时调用它：重建会导致 scrollTop 归零（用户看到的就是"点一下就滚回顶部"）。 */
function refreshSelection() {
  const box = $('#charList');
  if (!box) return;
  const absPart = ST.part + (S.base || 0);
  box.querySelectorAll('.char-btn').forEach(el => {
    const pt = el.dataset.part;
    let okPart = true;
    if (pt !== undefined) {
      const p = +pt;
      // 序章别名行覆盖一段窗口（adv_op 的第1/2/3部序章），窗口内任一段都算选中
      const span = advSpan(el.dataset.key, p);
      okPart = span ? (absPart >= p && absPart < p + span.n) : (absPart === p);
    }
    el.classList.toggle('on', el.dataset.key === S.key && okPart);
  });
}

/* 侧栏重渲染的**统一滚动保护**（beginScroll / endScroll 一对）。
   为什么要有这个东西：`box.innerHTML = ''` 会把 scrollTop 归零，而侧栏有三条渲染路径
   （角色 / 主线活动 / 「其他」分组）。以前每条各写一遍保护，新加一条就忘一次 ——
   于是"点一下就跳回顶部"反复出现：2026-10-26 修过「点播放跳顶」（给角色和主线加了保护），
   2026-11-01 新写的「其他」分组视图又直接写了 `box.scrollTop = 0`，2026-11-02 用户再次反馈。
   现在只留这一个入口：key 变了（搜索词/分类切换）才回顶部，否则原地不动；
   传 anchorSel 就按"被点的那个元素"做锚点，展开/收起后它仍在视野里的同一位置。 */
function beginScroll(box, key, anchorSel) {
  const same = (beginScroll._k === key);
  beginScroll._k = key;
  const sc = { top: same ? box.scrollTop : 0, gap: null };
  if (same && anchorSel) {
    const el = box.querySelector(anchorSel);
    if (el) sc.gap = el.getBoundingClientRect().top - box.getBoundingClientRect().top;
  }
  return sc;
}

function endScroll(box, sc, anchorSel) {
  if (sc.gap !== null && anchorSel) {
    const el = box.querySelector(anchorSel);
    if (el) {
      const now = el.getBoundingClientRect().top - box.getBoundingClientRect().top;
      box.scrollTop += (now - sc.gap);
      return;
    }
  }
  box.scrollTop = sc.top;
}

/** 筛选条跟着"当前看什么"显隐。
 *  以前整条 #filters 只在「角色」里显示，于是主线/活动/其他的列表**根本没有筛选**，
 *  "只看已收藏 / 播放记录"在那些分类里等于不存在。现在：
 *    · 排序 + SSR/SR/R 只对角色有意义 → 非角色/播放记录视图里藏起来；
 *    · 资源与收藏筛选对所有分类都有效 → 一直显示（收藏就是四类都要用的）。 */
function syncFilterBar() {
  const flt = $('#filters');
  if (!flt) return;
  flt.style.display = '';
  /* 不适用时**不改任何外观**：置灰、删除线都试过，视觉上割裂（2026-11-15 反馈）。
     控件照常显示，点下去才提示「打开播放记录时该功能不可用」；
     守卫在各自的 change / click 里。这里只把历史版本加过的 disabled 清掉。
     （也不能 display:none —— 格子消失后「播放记录」会撑满整行，布局全跳。） */
  const sortEl = $('#sortBy');
  if (sortEl) sortEl.disabled = false;
  const dlEl = $('#dlFilter');
  if (dlEl) dlEl.disabled = false;
  document.querySelectorAll('.rar-row button[data-r]').forEach(b => {
    b.disabled = false;
  });
}

/** 「播放记录」视图：跨分类、按最后观看时间倒序。
 *  这是"上次看到哪"的最短路径 —— 不用先想起来它在角色还是活动里。 */
function renderHistList(box, filter = '') {
  const sc = beginScroll(box, 'hist|' + filter);
  box.innerHTML = '';
  const f = (filter || '').trim().toLowerCase();
  let list = UD ? UD.recent() : [];
  if (f) {
    list = list.filter(r => {
      const t = (r.t || storyTitle(r.key) || '').toLowerCase();
      return t.includes(f) || String(r.key).toLowerCase().includes(f);
    });
  }

  const hit = $('#hit');
  if (hit) {
    hit.textContent = list.length
      ? `播放记录 ${list.length} 条 · 点一条接着看`
      : '还没有播放记录：看过的剧情会自动记在这里';
    hit.className = list.length ? 'on' : '';
  }

  if (!list.length) {
    const d = document.createElement('div');
    d.className = 'advEmpty';
    d.textContent = '还没有播放记录。随便点一部剧情开始看，这里就会记住你看到第几句，'
      + '下次点「播放记录」就能直接接着看。';
    box.appendChild(d);
    endScroll(box, sc);
    return;
  }

  // 顶部一条：排序说明 + 清空（误积累太多时可以一次性清掉）。
  // 不再写「共 N 条」——上面 #hit 已经写着「播放记录 N 条」，同一行数字
  // 重复两遍纯属噪音（2026-11-15 用户指出）。
  const bar = document.createElement('div');
  bar.className = 'histBar';
  bar.innerHTML = '<span>按最后观看时间倒序</span>';
  const clr = document.createElement('button');
  clr.textContent = '清空记录';
  clr.title = '删除全部播放记录（收藏不受影响）';
  clr.onclick = async () => {
    // 用项目自绘的确认框（原生 confirm 是浏览器白框，跟暗色界面完全割裂）
    /* 只留主问题。原来那句「（收藏不会被动）」是 passive 的直译，中文不通顺，
       而且属于多余解释 —— "清空记录不动收藏"已经写在按钮的 title 里了
       （2026-11-15 反馈）。 */
    if (!(await Dlg.confirm('清空全部播放记录？',
      { anchor: clr, danger: true, ok: '清空' }))) return;
    UD.clearAllProg();
    renderHistList(box, filter);
  };
  bar.appendChild(clr);
  box.appendChild(bar);

  /* 每一条都跟左侧「角色」列表用**同一套两行卡片**（用户 2026-11-14 要求）：
     横幅 + 名字 + 进度信息，行尾换成「复制名字」和「删记录」两个小图标；
     鼠标移上去同样出 #bnrTip 详情浮窗（横幅原尺寸、左对齐）。 */
  list.forEach(r => {
    const key = r.key;
    const title = r.t || storyTitle(key);
    const isChar = isCharKey(key);
    const cid = isChar ? String(key).slice(5) : '';
    const kind = isChar ? 'char' : String(key).split('_')[1];
    const st = window.PACKSTATE ? PACKSTATE.status(key) : 'unknown';
    const L = imgLayer();
    const inst = st === 'ready' || st === 'voice-missing' || st === 'soft-missing';
    // 横幅 / 头像都先问本机清单，缺图时退回首字色块，别对不存在的文件发请求
    const bnr = (L.banners || inst) ? bannerOf(key) : '';
    const avs = (cid && (L.avatars || inst)) ? avatarCands(cid) : [];
    const chain = (bnr ? [imgSrc(bnr)] : []).concat(avs);
    const meta = (cid && window.__CHARMETA ? (window.__CHARMETA[cid] || {}) : {});
    const rar = cid ? rarityOf(cid) : '';

    const d = document.createElement('div');
    d.className = 'char-btn bnr hist' + (key === S.key ? ' on' : '');
    d.dataset.key = key;
    if (cid) d.dataset.id = cid;
    d.title = `${title}\n上次看到：第 ${r.p + 1} 段，第 ${UD.lineNo(r)} 句 / 共 ${r.n} 句`
      + `\n${new Date(r.ts).toLocaleString()}`;
    d.innerHTML =
      `<span class="bnr">` + (chain.length ? '<img alt="" loading="lazy">'
        : `<span class="ava-ph">${esc(String(title).slice(0, 1))}</span>`) + `</span>` +
      `<span class="info"><span class="nm">`
      + (isChar ? '' : `<span class="srcTag" data-k="${kind}">${ADV_TAG[kind] || '剧'}</span>`)
      + `${esc(title)}</span>`
      + `<span class="sub"><span>第 ${r.p + 1} 段</span>`
      + `<span class="pg">看到 ${UD.progPct(r)}%</span>`
      + `<span>${UD.lineNo(r)}/${r.n} 句</span>`
      + `<span>${UD.ago(r.ts)}</span></span>`
      + `<span class="cpy" title="复制名字">⧉</span>`
      + `<span class="del" title="从记录里删掉这一条（不影响收藏）">✕</span>`
      + `</span>`;
    if (chain.length) {
      if (window.MediaUI && MediaUI.lazyRun) {
        MediaUI.lazyRun(d, () => applyChain(d.querySelector('img'), chain));
      } else {
        applyChain(d.querySelector('img'), chain);
      }
    }
    /* 行内 title → aria-label：这一行已经有 #bnrTip 详情卡，不能再让浏览器
       弹第二个白底气泡（见 deTitle 的注释）。 */
    deTitle(d);
    bindTip(d, () => {
      const parts = r.n ? `第 ${r.p + 1} 段 · 共 ${r.n} 句` : '';
      return (bnr ? `<img src="${esc(imgSrc(bnr))}" alt="" `
        + `onerror="this.style.display='none'">` : '')
        + `<div style="font-weight:600;margin-bottom:4px">${esc(title)}</div>`
        + `<dl>`
        + (cid ? `<dt>ID</dt><dd>${cid}</dd>` : '')
        + (cid ? `<dt>稀有度</dt><dd>${esc(meta.r || '未收录')}`
          + `${meta.d ? ' · 实装 ' + esc(meta.d) : ''}</dd>` : '')
        + `<dt>剧情</dt><dd>${parts || '—'}</dd>`
        + `<dt>上次看到</dt><dd>第 ${r.p + 1} 段 · 第 ${UD.lineNo(r)}/${r.n} 句`
        + `（${UD.progPct(r)}%，${UD.ago(r.ts)}）</dd>`
        + `<dt>状态</dt><dd>${stateText(st)}</dd>`
        + `</dl>`;
    });
    d.onclick = () => openStory(key);
    d.querySelector('.cpy').onclick = ev => {
      ev.stopPropagation();
      copyText(title, `已复制：${title}`);
    };
    d.querySelector('.del').onclick = ev => {
      ev.stopPropagation();
      UD.clearProg(key);
      renderHistList(box, filter);
    };
    box.appendChild(d);
  });
  endScroll(box, sc);
}

/* 排序框的选项随分类换文案：角色用「编号 / 名字 / 实装日期」，
   主线·活动·其他用「剧情顺序 / 剧情名 / 最新在前」—— 同一句「实装日期」
   对剧情读不出来是什么意思（2026-11-23 用户：别的类型也该能排序）。 */
function syncSortLabels() {
  const sel = $('#sortBy');
  if (!sel) return;
  const adv = SRC !== 'char';
  const mode = adv ? 'adv' : 'char';
  if (sel.dataset.mode === mode) return;
  sel.dataset.mode = mode;
  /* 角色模式的四条在 index.html 里带 data-i18n（sort.*）钩子，这里重建 option
     必须把钩子和默认中文一起带上：否则以后补上 sort.* 词条时，切语言对这块
     不生效（2026-11-24 审计）。剧情模式没有对应词条，只写中文。 */
  const list = adv
    ? [{ v: 'id', t: '按剧情顺序' }, { v: 'name', t: '按剧情名' },
      { v: 'date-desc', t: '最新在前' }, { v: 'date-asc', t: '最早在前' }]
    : [{ v: 'id', k: 'sort.id', t: '按角色 ID' },
      { v: 'name', k: 'sort.name', t: '按名字（あいうえお）' },
      { v: 'date-desc', k: 'sort.dateDesc', t: '实装日期 新→旧' },
      { v: 'date-asc', k: 'sort.dateAsc', t: '实装日期 旧→新' }];
  sel.innerHTML = list.map(o => '<option value="' + o.v + '"'
    + (o.k ? ' data-i18n="' + o.k + '" data-i18n-default="' + o.t + '"' : '')
    + '>' + o.t + '</option>').join('');
  if (!adv && window.L10N && L10N.applyDom) L10N.applyDom();
  sel.value = SET.sortBy || 'date-desc';
}

function renderSidebarBody(filter = '') {
  const box = $('#charList');
  if (!box) return;
  syncSortLabels();
  syncFilterBar();
  // 播放记录是**独立视图**（跨分类、按时间倒序），不参与来源/稀有度筛选
  if (HIST_ON) { renderHistList(box, filter); return; }
  // 非角色列表各自由 renderAdvList / renderOtherGroups 负责清空与还原滚动，
  // 这里**不能**先清空，否则它们读到的 scrollTop 已经是 0，等于强制回顶部
  if (SRC !== 'char') { renderAdvList(filter); return; }
  const sc = beginScroll(box, 'char|' + filter);
  box.innerHTML = '';
  const f = filter.trim().toLowerCase();
  const sel = SET.rarSel ? SET.rarSel.split(',') : [];
  // 「已下载 / 未下载 / 已收藏」筛选：和安装列表、CG 页同一套状态口径
  const dlf = dlFilterVal();
  const isHave = (cid) => {
    const st = window.PACKSTATE ? PACKSTATE.status('char_' + cid) : 'unknown';
    return st === 'ready' || st === 'voice-missing'
      || st === 'soft-missing' || st === 'partial';
  };

  let list = allChars().filter(c => {
    if (dlf === 'have' && !isHave(c.id)) return false;
    if (dlf === 'miss' && isHave(c.id)) return false;
    if (dlf === 'fav' && !(UD && UD.isFav('story', 'char_' + c.id))) return false;
    if (sel.length && !sel.includes(rarityOf(c.id))) return false;
    if (!f) return true;
    const m = CHARMETA[c.id] || {};
    return String(c.id).includes(f) ||
      (NAMES[c.id] || '').toLowerCase().includes(f) ||
      (m.zh || '').toLowerCase().includes(f);
  });

  // 排序走共用函数（common.js），和 CG 页、安装列表同一套规则。
  // 日期键 = ESC.datePick：有实装日的一组在前；没有实装日的按包日期在本组内排、
  // 且整组沉底（编号 < 100 的包日期不会混进有实装日的那组）。
  list = ESC.sortItems(list, SET.sortBy || 'id', c => Object.assign({
    id: String(c.id).padStart(6, '0'),
    name: NAMES[c.id] || '',
  }, ESC.datePick(c.id)));

  /* 资源没下载的排到列表底部（稳定排序，各自内部顺序不变）。
     只有本地服务端在线时才有 status，否则一律当"未知"不折腾顺序。 */
  const stOf = key => (window.PACKSTATE ? PACKSTATE.status(key) : 'unknown');
  const rankOf = key => (stOf(key) === 'missing' ? 1 : 0);
  list = list.slice().sort((a, b) => rankOf('char_' + a.id) - rankOf('char_' + b.id));

  /* 命中计数：列表自身可滚动，结果多于可视区时用户会以为"搜不到" */
  const hit = $('#hit');
  if (hit) {
    const active = !!f || sel.length > 0 || dlf === 'fav';
    hit.textContent = !active ? ''
      : (dlf === 'fav'
        ? (list.length ? `已收藏 ${list.length} 个角色` : '还没有收藏过角色剧情（点行尾的 ☆ 就能收藏）')
        : (list.length
          ? L10N.t('search.hit', '命中 {n} 个角色（可滚动）').replace('{n}', list.length)
          : L10N.t('search.none', '没有匹配的角色')));
    hit.className = !active ? '' : (list.length ? 'on' : 'none');
  }

  list.forEach(c => {
    const nm = NAMES[c.id] || ('ID ' + c.id);
    const m = CHARMETA[c.id] || {};
    const rar = rarityOf(c.id);
    const st = stOf('char_' + c.id);
    const d = document.createElement('div');
    d.className = 'char-btn' + (S.key === 'char_' + c.id ? ' on' : '')
      + (st === 'missing' ? ' nodl' : '');
    // 带上标识：自动化测试和调试时不用靠 title 去猜是哪一行
    d.dataset.id = c.id;
    d.dataset.key = 'char_' + c.id;
    /* 只写 aria-label，不写 title：行上已有 #bnrTip 详情卡，再给 title 会让
       浏览器并排弹一个白底气泡（2026-11-23 用户反馈"一白一黑两个浮窗"）。 */
    d.setAttribute('aria-label', `${nm}${m.zh ? ' / ' + m.zh : ''}`
      + `\nID ${c.id} · ${m.r || '未收录'}`
      + `${m.d ? ' · 实装 ' + m.d
        : (ESC.packDateLabel(c.id) ? ' · ' + ESC.packDateLabel(c.id) : '')}`
      + (st === 'missing' ? '\n资源未下载：点「资源管理」安装后即可播放' : '')
      + (st === 'voice-missing' ? '\n剧情语音已卸载：播放时没有角色台词声音' : '')
      + (st === 'soft-missing' ? '\n无语音：官方源未提供该语音包' : ''));
    /* 图片要不要请求，必须"能确定磁盘上有图"才发 —— 横幅和头像都不随程序分发，
       全新环境里 384 行一次会打出 5000 多个 404，把启动窗口刷成一片红。
       两道关，缺一不可：
         ① 整层素材下过没有（这一层太粗：384/385 = 99.7% 仍算"齐"，
            官方刚上新的那个角色照样会被发请求）；
         ② 本机清单里到底有没有这张图（data/mediaindex.js，见 ESC.media）——
            没有就画首字色块占位，一个请求都不发。 */
    const L = imgLayer();
    const inst = st === 'ready' || st === 'voice-missing' || st === 'soft-missing';
    const avatarsOK = inst || L.avatars;
    const bannersOK = inst || L.banners;
    const bnrSrc = bannersOK ? bannerOfChar(c.id) : '';
    const avSrcs = avatarsOK ? avatarCands(c.id) : [];
    const imgChain = (bnrSrc ? [imgSrc(bnrSrc)] : []).concat(avSrcs);
    const haveImg = imgChain.length > 0;
    // 侧栏一项 = 横幅（占一行）+ 标题/信息（占一行）
    d.className += ' bnr';
    d.innerHTML =
      `<span class="bnr">` + (haveImg ? '<img alt="" loading="lazy">'
        : `<span class="ava-ph">${esc(String(nm).slice(0, 1))}</span>`) +
      `</span>` +
      `<span class="info"><span class="nm">${esc(nm)}</span>` +
      `<span class="sub"><span class="rar" data-r="${rar}">${m.r || '—'}</span>` +
      `<span>${c.lines ? c.lines + ' 句' : '未安装'}</span>` +
      progHTML('char_' + c.id, null, c.parts) +
      (st === 'missing' ? '<span class="badge nodl">未下载</span>' :
        st === 'voice-missing' ? '<span class="badge soft">缺剧情语音</span>' :
        st === 'soft-missing' ? '<span class="badge soft">无语音</span>' : '') +
      `</span>` +
      `<span class="cpy" title="复制角色名">⧉</span>` +
      // 收藏星放在最右边：每行位置一致，鼠标只需要上下移动
      favHTML('char_' + c.id) + `</span>`;
    // 先试横幅，失败自动退回头像（缺横幅的角色照样有图）。
    // 取图本身推迟到这一行快进入视野（侧栏 385 行同时取图会把启动拖成十几秒）
    if (haveImg) {
      if (window.MediaUI && MediaUI.lazyRun) {
        MediaUI.lazyRun(d, () => applyChain(d.querySelector('img'), imgChain));
      } else {
        applyChain(d.querySelector('img'), imgChain);
      }
    }
    deTitle(d);
    bindTip(d, () => {
      const parts = c.parts || 0;
      const tr = (typeof transStatsOf === 'function') ? '' : '';
      const rec = UD && UD.prog('char_' + c.id);
      // 浮窗里的缩略图同样只在"确定有图"时才请求（鼠标扫过侧栏就会触发）
      return (bnrSrc
        ? `<img src="${esc(imgSrc(bnrSrc))}" alt="" `
          + `onerror="this.style.display='none'">`
        : '')
        + `<div style="font-weight:600;margin-bottom:4px">${esc(nm)}</div>`
        + `<dl><dt>ID</dt><dd>${c.id}</dd>`
        + `<dt>稀有度</dt><dd>${esc(m.r || '未收录')}`
        + `${m.d ? ' · 实装 ' + esc(m.d)
          : (ESC.packDateLabel(c.id) ? ' · ' + esc(ESC.packDateLabel(c.id)) : '')}</dd>`
        + `<dt>剧情</dt><dd>${parts} 段 · ${c.lines || 0} 句</dd>`
        + `<dt>状态</dt><dd>${stateText(st)}</dd>`
        + (rec ? `<dt>上次看到</dt><dd>第 ${rec.p + 1} 段 · 第 ${UD.lineNo(rec)}/${rec.n} 句`
          + `（${UD.progPct(rec)}%，${UD.ago(rec.ts)}）</dd>` : '')
        + `</dl>${tr}`;
    });
    bindFav(d, 'char_' + c.id, refilterIfFav);
    d.onclick = () => openChar(c.id);
    d.querySelector('.cpy').onclick = ev => {
      ev.stopPropagation();
      copyText(nm, `已复制：${nm}`);
    };
    box.appendChild(d);
  });
  endScroll(box, sc);
}

/* 侧栏的**唯一入口**：画完再补一次"深链收尾定位"。
 * 为什么要在每次重画后都补：侧栏会被很多异步事件重画（安装状态到位、
 * 云端角色清单回来、偏好层 hydrate 回来、语言切换），它们各走各的 renderSidebar，
 * 把深链那一刻做好的分类 / 分组展开 / 选中行滚位全部冲掉 —— 用户看到的就是
 * "链接在播放，左侧列表却没跟着选中"（2026-11-09 反馈）。
 * FOCUS_KEY 为空时（绝大多数情况）settleFocus 立刻返回，不增加开销。 */
function renderSidebar(filter = '') {
  renderSidebarBody(filter);
  settleFocus();
}

/** 侧栏用的「封面横幅」路径。
    角色剧情：media/img/story/char_<cid>.webp（游戏「角色剧情」入口那张图）
    主线/活动：advindex 里的 cover（章节标题横幅）
    其他：没有横幅 → 返回空串，列表退回纯文字行 */
function bannerOfChar(id) {
  // 本机清单说这张横幅不存在（官方刚上新的角色、素材还没装）→ 返回空串，
  // 调用方据此画首字色块而不发请求。以前这里无条件拼路径，于是纯净包一启动
  // 就对 char_416 刷 404（2026-11-06 反馈）。
  if (ESC.media.has('story', 'char_' + id) === false) return '';
  return `media/img/story/char_${id}.webp`;
}
function bannerOfAdv(a) {
  if (!a) return '';
  if (a.cover) return a.cover;
  /* 兜底：advindex 里的 cover 是**生成那一刻**按磁盘有无算出来的。官方上新
     一章/一个活动后，目录条目里可能还是空的，而横幅图已经导出到本地 ——
     这时按约定路径拼一条（storyImgOk 会再按本机清单核一遍，没有就不请求）。
     2026-11-23 用户反馈：活动第99话目录已更新、图也在，但列表照样没横幅。 */
  const m = /^adv_(\w+?)(?:_([0-9a-z]+))?$/.exec(String(a.key || ''));
  if (m && m[2] && m[1] !== 'tutorial' && m[1] !== 'op') {
    return `media/img/story/${m[1]}_${m[2]}.webp`;
  }
  return '';
}

/** media/img/story/<stem>.<ext> 这张横幅在本机磁盘上到底有没有。
 *
 *  advindex 里的 cover 是**按清单推算**的路径（sync_advindex 按约定拼），
 *  官方刚上的新章节、或用户还没补公共素材时，路径算得出来、文件却没有 ——
 *  直接挂 src 就是一次必然失败的请求。清单不可用（null）时一律当"有"，
 *  退回老行为，不会因为缺少 mediaindex.js 就把横幅全关了。
 */
function storyImgOk(path) {
  const m = /^media\/img\/story\/([^./]+)\./.exec(path || '');
  return !m || ESC.media.has('story', m[1]) !== false;
}

/** 悬停浮窗：整个侧栏共用一个，鼠标移开就隐藏（不抢点击，pointer-events:none） */
let tipEl = null;
function tipShow(el, html) {
  if (!tipEl) {
    tipEl = document.createElement('div');
    tipEl.id = 'bnrTip';
    document.body.appendChild(tipEl);
  }
  tipEl.innerHTML = html;
  tipEl.classList.add('show');
  const r = el.getBoundingClientRect();
  const w = tipEl.offsetWidth, h = tipEl.offsetHeight;
  let x = r.right + 12, y = r.top;
  if (x + w > innerWidth - 10) x = Math.max(10, r.left - w - 12);
  if (y + h > innerHeight - 10) y = Math.max(10, innerHeight - h - 10);
  tipEl.style.left = x + 'px';
  tipEl.style.top = y + 'px';
}
function tipHide() {
  if (tipEl) tipEl.classList.remove('show');
}
/* 触屏设备没有真正的"鼠标移开"：点列表项会合成一个 mouseenter，但之后
   不会再有 mouseleave，浮窗就一直挂着挡住画面（手机上点剧情后再点播放，
   浮窗还压在上面）。所以只在**确实能悬停**的设备上绑这个浮窗。
   `?nohover=1` 是测试钩子：桌面浏览器也能按"触屏语义"跑（手势、全屏菜单、
   光标隐藏都走 !CAN_HOVER 分支），不用真机就能验证移动端逻辑。 */
const CAN_HOVER = !(function () {
  try { return new URLSearchParams(location.search).has('nohover'); }
  catch (e) { return false; }
})() && !!(window.matchMedia
  && window.matchMedia('(hover: hover) and (pointer: fine)').matches);

function bindTip(el, htmlFn) {
  if (!CAN_HOVER) return;
  el.addEventListener('mouseenter', () => {
    const h = htmlFn();
    if (h) tipShow(el, h);
  });
  el.addEventListener('mouseleave', tipHide);
}
/* 兜底：触摸任何位置都收起浮窗（触屏笔记本这类混合设备上仍可能残留） */
document.addEventListener('touchstart', tipHide, { passive: true });

/** 头像候选链。
 *
 * 映射（imgmap.avatar / x2 / base）里已经有**真实路径**时直接用，不用猜；
 * 一条都没有才按命名兜底试扩展名 —— 而且必须先问本机清单（ESC.media）：
 * 清单说"没有这个角色头像"就一个候选都不给，调用方画首字色块。
 * 以前不看清单盲试 .png/.webp/.jpg，官方每上一个新角色就白送 3 个 404。
 */
function avatarCands(id) {
  // 本机清单说没有这张头像（官方刚上新、素材还没装）→ 一个候选都不给，
  // 调用方画首字色块。**以清单为准而不是以映射为准**：imgmap.js 是出厂包里
  // 那份，可能比本机磁盘"新"（换过机器、清理过空间）—— 那时映射里写着有、
  // 磁盘上其实没有，请求出去就是 404。
  if (ESC.media.has('avatar', id) === false) return [];
  const out = [];
  const push = p => { if (p && out.indexOf(p) < 0) out.push(p); };
  if (SET.useX2 !== false) push((IMGX2.avatar || {})[id]);
  push((IMGBASE.avatar || {})[id]);
  push((IMGMAP.avatar || {})[id]);
  // 头像导出的是 **.png**（原图格式），不是 .webp —— 以前只试 .webp，
  // 于是全新环境里 378 个头像全部 404、侧栏头像整片空白。
  // 导出的是 **.png**，所以硬编码兜底时先试 png 再试 webp：
  // 顺序反了会让每个角色都先吃一个 404 才回退。
  if (!out.length) {
    push(`media/img/avatar/${id}.png`);
    push(`media/img/avatar/${id}.webp`);
    push(`media/img/avatar/${id}.jpg`);
  }
  // **不再硬拼 media/img_x2/avatar/**：超分层是本机可选产物，只有 imgmap.x2.js
  // 登记过的才算数（上面 IMGX2.avatar 那一条已经覆盖）。硬拼路径等于给每个角色
  // 白送两个 404 —— 没跑过超分的人永远没有这个文件。
  return out.map(imgSrc);
}
/** 非角色剧情列表（主线 / 活动 / 其他） */
/* 侧栏分批渲染：全部剧情接进来后「其他」有 85 项、活动 94 项，
   一次性建 DOM 会明显卡顿，所以每次先画 BATCH 项，滚到底再追加。 */
const ADV_BATCH = 45;
let advAll = [], advCursor = 0;

/** 侧栏「其他」：16 个游戏入口分组 + 投票说明 + 未归类（新剧情）→ 展开成话。
    数据来自 window.__OTHER_EPS：[{no,name,eps:[{k,i,t,n,c}]}]，
    一条话 = 包 key + 第 i 段（不拆文件，播放时跳段）。
    t 现在是游戏里的话名（来襲/退場 そのN、周年、愚人节…），不再是首句截断。
    no<=0 的两组（0 投票说明 / -1 未归类）没有游戏横幅，靠 hasBnr 自动跳过。 */
const OTHER_OPEN = new Set();      // 展开的入口号（内存态，刷新后默认全收起）

/* 这一话有没有语音。
   优先用 othereps.js 里写好的**段级**条数（e.v，构建期从包数据里数出来）；
   老清单没有这个字段时退回 advindex 的整包语音数（voices 剧本引用数 /
   voiceRes 本地文件数）。「其他」里绝大多数包官方本来就没配语音轨，
   列表上必须写出来 —— 不然用户点进去一句都没声音，只会以为播放器坏了。 */
function epHasVoice(e) {
  if (Number.isInteger(e.v)) return e.v > 0;
  const a = advByKey(e.k);
  return !!(a && ((a.voices || 0) > 0 || (a.voiceRes || 0) > 0));
}

function renderOtherGroups(box, filter = '', opt = {}) {
  const f = (filter || '').trim().toLowerCase();
  const groups = window.__OTHER_EPS || [];

  /* 「其他」是分组视图，不走增量追加。清掉上一次活动/主线留下的 advAll/advCursor，
     否则切换瞬间若有 scroll 事件触发 appendAdvChunk，会把别类剧情追加进来
     （用户反馈：活动 → 其他 偶发两种列表并存）。 */
  advAll = [];
  advCursor = 0;

  /* 滚动位置：同一过滤条件下重渲染（展开/收起某一组）必须留在原位。
     以前这里直接 `box.scrollTop = 0`，于是"点分组就跳回顶部"——现在走统一保护，
     并以**被点的那个分组头**为锚点：展开/收起后它仍在视野里的同一位置。 */
  const anchor = opt.anchor || null;
  const anchorSel = anchor ? `.og-head[data-key="${anchor}"]` : null;
  const sc = beginScroll(box, 'other|' + f, anchorSel);

  box.innerHTML = '';

  const favMode = favOnly();       // 「只看已收藏」：只留收藏过的话，并自动展开
  let any = false;                 // 是否画出了任何分组/话（空结果要给一句提示）

  groups.forEach(g => {
    let eps = favMode
      ? g.eps.filter(e => UD && UD.isFav('story', favIdStory(e.k, e.i)))
      : g.eps;
    if (f) {
      eps = eps.filter(e => (e.t || '').toLowerCase().includes(f) ||
        (e.c || '').toLowerCase().includes(f) || g.name.toLowerCase().includes(f));
    }
    if (!eps.length) return;
    // 搜索 / 只看已收藏时全展开：结果是筛过的，收着等于让用户多点一次
    const open = OTHER_OPEN.has(g.no) || !!f || favMode;

    const head = document.createElement('div');
    head.className = 'og-head' + (open ? ' open' : '');
    head.dataset.key = 'etc_' + (g.no ?? '?');
    // 横幅里已经写着 RAID BOSS / 広域戦，标题里就不重复了，省出宽度给后半段
    const shortName = g.name.replace(/^RAID BOSS\s*/, '').replace(/^広域戦\s*/, '広域 ');
    // 入口横幅也是解包产物：没下过公共素材就别请求（否则「其他」一展开就一片 404）。
    // 只用正数入口号：0=投票说明、-1=未归类（新剧情），这两个没有游戏横幅。
    // 再按本机清单核一遍这张具体在不在 —— 整层"下过"不代表每个入口都导出了。
    const hasBnr = g.no > 0 && imgLayer().banners
      && ESC.media.has('story', 'etc_' + g.no) !== false;
    // 两行：第一行横幅（280×81 画框，跟主线/活动行同一套），第二行名字 + 话数 + 箭头
    head.innerHTML =
      (hasBnr ? `<span class="bnr"><img alt="" loading="lazy"`
        + ` src="${esc(imgSrc(`media/img/story/etc_${g.no}.webp`))}"`
        + ` onerror="this.closest('.bnr').style.display='none'"></span>` : '')
      + `<span class="row"><span class="nm">${esc(shortName)}</span>`
      + `<span class="cnt">${eps.length}</span>`
      + `<span class="arw">${open ? '▾' : '▸'}</span></span>`;
    head.onclick = () => {
      if (OTHER_OPEN.has(g.no)) OTHER_OPEN.delete(g.no); else OTHER_OPEN.add(g.no);
      renderOtherGroups(box, filter, { anchor: head.dataset.key });
    };
    box.appendChild(head);
    any = true;

    if (!open) return;
    eps.forEach(e => {
      const d = document.createElement('div');
      const on = (S.key === e.k) && (ST.part + (S.base || 0) === e.i);
      const hv = epHasVoice(e);
      // .nov = 本话没有语音：挂徽标，并让 CSS 允许这一行的「句数 / 无语音」折行
      d.className = 'char-btn ep' + (on ? ' on' : '') + (hv ? '' : ' nov');
      d.dataset.key = e.k;
      d.dataset.part = e.i;
      // 「其他」的一话才是用户点的那一项，所以收藏/进度都按"包 + 段"算
      const fid = favIdStory(e.k, e.i);
      // 一行：话名左对齐（超长省略）＋ 句数 ＋ 无语音 ＋ 复制；塞不下时 CSS 让
      // 「句数 / 无语音」整体折到第二行（侧栏只有 300px，硬挤会把「その1」吃掉）
      d.innerHTML = `<span class="info"><span class="nm">${esc(e.t)}</span>`
        + `<span class="sub">${e.m ? `<span>#${e.i + 1}</span>` : ''}`
        + progHTML(e.k, e.i)
        + `<span>${e.n}句</span>`
        // 和资源管理页的安装列表同一个说法：官方没配语音轨的话就直接写「无语音」
        + (hv ? '' : `<span class="badge soft" title="这一话官方没有配音">`
          + L10N.t('adv.noVoice', '无语音') + `</span>`)
        + `</span>`
        + `<span class="cpy" title="复制">⧉</span>`
        + favHTML(fid) + `</span>`;
      bindFav(d, fid, refilterIfFav);
      d.onclick = () => openStory(e.k, { part: e.i });
      d.querySelector('.cpy').onclick = ev => {
        ev.stopPropagation();
        copyText(`${g.name} #${e.i + 1}`, '已复制');
      };
      deTitle(d);
      bindTip(d, () => {
        const rec = UD && UD.prog(e.k);
        return `<div style="font-weight:600;margin-bottom:4px">${esc(g.name)}</div>`
          + `<dl><dt>段</dt><dd>#${e.i + 1}</dd><dt>句数</dt><dd>${e.n}</dd>`
          + `<dt>语音</dt><dd>${hv ? '有语音' : '无语音（官方没配）'}</dd>`
          + `<dt>首句</dt><dd>${esc(e.t)}</dd>`
          + `<dt>主要人物</dt><dd>${esc(e.c || '—')}</dd>`
          + ((rec && rec.p === e.i)
            ? `<dt>上次看到</dt><dd>第 ${UD.lineNo(rec)}/${rec.n} 句`
              + `（${UD.progPct(rec)}%，${UD.ago(rec.ts)}）</dd>` : '')
          + `</dl>`;
      });
      box.appendChild(d);
    });
  });

  // 教程 / 开场这类没有入口分组的，直接平铺在最后（以前靠 renderAdvList 平铺，
  // 改成分组视图后如果不补，它们就从列表里消失了）
  const extra = allAdv().filter(a => a.kind === 'tutorial' || a.kind === 'op')
    .filter(a => !favMode || (UD && UD.isFav('story', a.key)))
    .filter(a => !f || (a.title || storyTitle(a.key)).toLowerCase().includes(f));
  if (extra.length) {
    // 这一组也是可折叠的（以前写死 open 又没有 onclick，点了没反应）。
    // 用伪入口号 'tuto' 存展开态，跟其它分组一样默认收起。
    const openT = OTHER_OPEN.has('tuto') || !!f || favMode;
    const head = document.createElement('div');
    head.className = 'og-head' + (openT ? ' open' : '');
    head.dataset.key = 'tuto';
    head.innerHTML = `<span class="row"><span class="nm">${L10N.t('other.tuto', '教程 / 开场')}</span>`
      + `<span class="cnt">${extra.length}</span>`
      + `<span class="arw">${openT ? '▾' : '▸'}</span></span>`;
    head.onclick = () => {
      if (OTHER_OPEN.has('tuto')) OTHER_OPEN.delete('tuto'); else OTHER_OPEN.add('tuto');
      renderOtherGroups(box, filter, { anchor: 'tuto' });
    };
    box.appendChild(head);
    any = true;
    if (openT) extra.forEach(a => box.appendChild(advItem(a)));
  }

  /* 没被任何入口组认领的「其他」剧情：两种都要列，否则它们等于不存在 ——
       · 云端新上、还没装（CLOUD_ADV，只有清单里有）；
       · 装了、但 `othereps.js` 是构建期产物（tools/build_other_episodes.py），
         新包还没归类 → 装完反而会从分组视图里"消失"（2026-11-04 用户反馈）。
     名字只能按编号推算（这一类没有 Wiki 可查），点行会引导去资源管理下载。 */
  const covered = new Set();
  groups.forEach(g => (g.eps || []).forEach(e => covered.add(e.k)));
  const loose = allAdv().filter(a => a.kind === 'other' && !covered.has(a.key))
    .filter(a => !favMode || (UD && UD.isFav('story', a.key)))
    .filter(a => !f || (a.title || storyTitle(a.key)).toLowerCase().includes(f));
  if (loose.length) {
    const openC = OTHER_OPEN.has('cloud') || !!f || favMode;
    const head = document.createElement('div');
    head.className = 'og-head' + (openC ? ' open' : '');
    head.dataset.key = 'cloud';
    head.innerHTML = `<span class="row">`
      + `<span class="nm">${L10N.t('other.cloud', '未归类 / 新上线')}</span>`
      + `<span class="cnt">${loose.length}</span>`
      + `<span class="arw">${openC ? '▾' : '▸'}</span></span>`;
    head.onclick = () => {
      if (OTHER_OPEN.has('cloud')) OTHER_OPEN.delete('cloud'); else OTHER_OPEN.add('cloud');
      renderOtherGroups(box, filter, { anchor: 'cloud' });
    };
    box.appendChild(head);
    any = true;
    if (openC) loose.forEach(a => box.appendChild(advItem(a)));
  }

  /* 一条都没画出来：必须给一句话，否则用户看到的是"空白的黑列表"，
     会以为清单没加载（"只看已收藏"刚开始时必然是这个状态）。 */
  if (!any) {
    const d = document.createElement('div');
    d.className = 'advEmpty';
    d.textContent = favMode
      ? '「其他」里还没有收藏过的剧情：展开下面任意一组，点行尾的 ☆ 就能收藏。'
      : '没有匹配的剧情';
    box.appendChild(d);
  }

  endScroll(box, sc, anchorSel);

  const total = groups.reduce((a, g) => a + g.eps.length, 0) + extra.length;
  const hit = $('#hit');
  if (hit) {
    // 收藏筛选下也要有计数：否则"只显示 2 话"看起来像数据丢了
    const n = favMode
      ? groups.reduce((a, g) => a + g.eps.filter(e => UD && UD.isFav('story', favIdStory(e.k, e.i))).length, 0)
        + extra.length
      : total;
    hit.textContent = favMode ? `已收藏 ${n} 话`
      : (f ? `命中 ${n} 话` : '');
    hit.className = (favMode || f) ? 'on' : '';
  }
}

function renderAdvList(filter = '') {
  const box = $('#charList');
  if (!box) return;
  // 「其他」走入口分组视图（16 个入口 → 展开成话）
  if (SRC === 'other') {
    if (window.__OTHER_EPS && window.__OTHER_EPS.length) {
      renderOtherGroups(box, filter);
    } else if (!window.__OTHER_EPS_TRIED) {
      // 清单可能没随更新包下来（1.0.3 增量更新漏过它）。按需拉一次，
      // 缺失就静默降级到「暂不可用」，不再有 <script> 404 刷屏，也不会死循环重试。
      window.__OTHER_EPS_TRIED = true;
      box.innerHTML = '<div class="advEmpty">其他剧情清单加载中…</div>';
      // 缓存要关：这个文件会被**运行时改写**（装上一部新的「其他」剧情后，
      // 后端 stages.sync_othereps 会把它归进对应入口并补条目）。固定 ?v= 会让
      // 浏览器一直读旧副本，用户就会觉得"装完还是没归类"。
      fetch('data/othereps.js?v=1118a', { cache: 'no-store' })
        .then(r => r.ok ? r.text() : null)
        .then(t => { if (t) { try { (0, eval)(t); } catch (e) { } } })
        .catch(() => { })
        .finally(() => renderSidebar());
    } else {
      box.innerHTML = '<div class="advEmpty">其他剧情清单暂不可用</div>';
    }
    return;
  }
  const f = filter.trim().toLowerCase();
  const kinds = ADV_MENU[SRC] || [SRC];
  const favMode = favOnly();
  advAll = allAdv().filter(a => kinds.includes(a.kind))
    .filter(a => !favMode || (UD && UD.isFav('story', a.key)))
    .filter(a => !f || (a.title || storyTitle(a.key)).toLowerCase().includes(f)
      || String(a.first || '').toLowerCase().includes(f) || a.key.includes(f));
  /* 主线/活动也吃侧栏的排序框（以前只有角色列表生效）：
       date-desc（默认）→ 最新的一章 / 一个活动在最上面
       date-asc / id      → 剧情顺序（最早的在前）
       name               → 按标题（あいうえお）
     排序键用 advindex 的 order：主线=章号、活动=官方发表顺序
     （adv_event_<n> 是打包批次号，不能直接拿来排）。
     2026-11-23 用户要求：默认倒序，不然每次更新都要滚到底找新剧情。 */
  const ordOf = a => (a.order == null ? 9999 : (Number(a.order) || 0));
  const sMode = SET.sortBy || 'date-desc';
  advAll = advAll.slice().sort((a, b) => {
    if (sMode === 'name') {
      return String(a.title || storyTitle(a.key))
        .localeCompare(String(b.title || storyTitle(b.key)), 'ja');
    }
    if (sMode === 'date-asc' || sMode === 'id') return ordOf(a) - ordOf(b);
    return ordOf(b) - ordOf(a);
  });
  /* 未下载资源的排到后面，和角色列表同口径 */
  const stOf2 = key => (window.PACKSTATE ? PACKSTATE.status(key) : 'unknown');
  advAll = advAll.slice().sort((a, b) =>
    (stOf2(a.key) === 'missing' ? 1 : 0) - (stOf2(b.key) === 'missing' ? 1 : 0));

  const hit = $('#hit');
  if (hit) {
    hit.textContent = favMode
      ? `已收藏 ${advAll.length} 部剧情`
      : (f ? L10N.t('search.hitAdv', '命中 {n} 部剧情').replace('{n}', advAll.length) : '');
    hit.className = (favMode || f) ? (advAll.length ? 'on' : 'none') : '';
  }

  // 过滤条件没变时保留滚动位置（否则切语言/刷新下载状态都会跳回顶部）
  const sc = beginScroll(box, 'adv|' + SRC + '|' + filter);
  box.innerHTML = '';
  advCursor = 0;
  if (!advAll.length) {
    const d = document.createElement('div');
    d.className = 'advEmpty';
    d.textContent = favMode ? '这一类还没有收藏过剧情（点列表行尾的 ☆ 就能收藏）'
      : (kinds.length && ADV.some(a => kinds.includes(a.kind))
        ? L10N.t('adv.nomatch', '没有匹配的剧情')
        : L10N.t('adv.none', '这一类剧情还没有接入，用 pipeline.cli adv-all 接入'));
    box.appendChild(d);
    return;
  }
  appendAdvChunk();
  endScroll(box, sc);
}

/** 追加下一批（滚动到底部时由 #charList 的 scroll 事件调用） */
function appendAdvChunk() {
  const box = $('#charList');
  if (!box || advCursor >= advAll.length) return;
  // 安全护栏：「其他」走分组视图（renderOtherGroups 一次渲染完，也不重置
  // advAll/advCursor），若这里被触发会把上一次活动/主线残留数据追加进去，
  // 造成两种列表并存。角色分类同样不增量。
  if (SRC === 'char' || SRC === 'other') return;
  const frag = document.createDocumentFragment();
  advAll.slice(advCursor, advCursor + ADV_BATCH).forEach(a => frag.appendChild(advItem(a)));
  advCursor = Math.min(advCursor + ADV_BATCH, advAll.length);
  box.appendChild(frag);
}

function advItem(a) {
  /* 三种情况要分开：有语音文件 / 剧本里有语音但这台机器没下音频包 / 官方就没配。
     以前只看 voiceRes，后两种一律写「无语音」，用户会以为剧本身就是哑的。 */
  const vnote = a.voiceRes ? `${a.voiceRes} 语音`
    : (a.voices ? '语音未下载' : '无语音');
  const st = window.PACKSTATE ? PACKSTATE.status(a.key) : 'unknown';
  // 同一部剧情的多个条目（如 adv_op 里的三部序章）共用 key，靠 part 区分：
  // 标题优先用条目自带的 title，起始段用 a.part。
  const title = a.title || storyTitle(a.key);
  // 漫画式活动（零台词 + 有内容）：老 advindex 没有 manga 字段 → 用台词数推断
  const isManga = !!(a.manga || (a.lines === 0 && a.parts > 0));
  const startPart = Number.isInteger(a.part) ? a.part : null;
  const d = document.createElement('div');
  d.className = 'char-btn adv bnr' + (a.key === S.key ? ' on' : '')
    + (st === 'missing' ? ' nodl' : '');
  d.dataset.key = a.key;                 // refreshSelection() 靠它判断选中
  d.dataset.id = a.key;
  if (startPart !== null) d.dataset.part = startPart;
  /* 章节横幅同样是解包产物（bundle_image_story_*），没下过就别请求；
     下过了也要再按本机清单核一遍这张具体在不在（新章节刚上时最容易缺）。 */
  const L = imgLayer();
  const cover = (L.banners || st === 'ready' || st === 'voice-missing'
    || st === 'soft-missing')
    ? (storyImgOk(bannerOfAdv(a)) ? bannerOfAdv(a) : '') : '';
  /* 云端新上、还没接入目录的条目（a.cloud）只有两种状态：
     · missing      → 官方发了包、本地没装；
     · 装了但 0 段 0 句 → 官方先放了**空占位包**（正文还没上），
       这种条目 sync_advindex 会主动剔掉，所以只能从清单里看到。 */
  const emptyPack = !!(a.cloud && st !== 'missing' && !a.parts);
  /* 同上：详情卡由 #bnrTip 负责，行上的 title 只会多出一个浏览器白底气泡。 */
  d.setAttribute('aria-label', `${title}\n${a.parts} 段 · ${a.lines} 句 · ${vnote}`
    + (isManga ? ' · 漫画剧情（逐格 CG，没有台词）' : '')
    + (a.first ? `\n${a.first}` : '')
    + (st === 'missing' ? '\n资源未下载：点「资源管理」安装后即可播放' : '')
    + (st === 'voice-missing' ? '\n剧情语音已卸载：播放时没有对白声音' : '')
    + (emptyPack ? '\n官方还没放出正文（空占位包）' : ''));
  // 两行一项：横幅（没横幅就只留标题，别塞一张假图）
  d.innerHTML =
    (cover
      ? `<span class="bnr"><img alt="" loading="lazy" src="${esc(imgSrc(cover))}"`
        + ` onerror="this.parentNode.style.display='none'"></span>`
      : '') +
    `<span class="info"><span class="nm">`
    // 主线/活动的分类已经写在标题里（第N部 第X章 / 活动标题），不再放「主 / 活」角标
    + (a.kind === 'main' || a.kind === 'event' ? ''
      : `<span class="srcTag" data-k="${a.kind}">${ADV_TAG[a.kind] || '剧'}</span>`)
    + `${esc(title)}</span>` +
    `<span class="sub"><span>${a.parts} 段</span><span>${a.lines} 句</span>` +
    `<span>${vnote}</span>` +
    (isManga ? '<span class="badge manga">漫画</span>' : '') +
    progHTML(a.key, null, a.parts, startPart) +
    (st === 'missing' ? '<span class="badge nodl">未下载</span>' :
      st === 'voice-missing' ? '<span class="badge soft">缺剧情语音</span>' : '') +
    (emptyPack ? '<span class="badge soft">空包</span>' : '') +
    `</span>` +
    `<span class="cpy" title="复制剧情名">⧉</span>` +
    favHTML(a.key) + `</span>`;
  deTitle(d);
  bindTip(d, () => {
    const rec = UD && UD.prog(a.key);
    return (cover ? `<img src="${esc(imgSrc(cover))}" alt="" `
      + `onerror="this.style.display='none'">` : '')
      + `<div style="font-weight:600;margin-bottom:4px">${esc(title)}</div>`
      + `<dl><dt>剧情</dt><dd>${a.parts} 段 · ${a.lines} 句</dd>`
      + (isManga ? `<dt>形式</dt><dd>漫画剧情（逐格 CG 翻页，没有台词）</dd>` : '')
      + `<dt>语音</dt><dd>${vnote}</dd>`
      + (a.first ? `<dt>首句</dt><dd>${esc(a.first)}</dd>` : '')
      + `<dt>状态</dt><dd>${stateText(st, isManga)}</dd>`
      + (rec && (startPart === null
        || (rec.p >= startPart && rec.p < startPart + (a.parts || 1)))
        ? `<dt>上次看到</dt><dd>第 ${rec.p - (startPart || 0) + 1} 段 · 第 ${UD.lineNo(rec)}/${rec.n} 句`
          + `（${UD.progPct(rec)}%，${UD.ago(rec.ts)}）</dd>` : '')
      + `</dl>`;
  });
  // 主线/活动按"整部剧情"收藏（一部的所有段算一个）
  bindFav(d, a.key, refilterIfFav);
  d.onclick = () => openStory(a.key, startPart === null ? undefined : { part: startPart });
  d.querySelector('.cpy').onclick = ev => {
    ev.stopPropagation();
    copyText(title, `已复制：${title}`);
  };
  return d;
}

/* 侧栏滚到底部时继续追加（只对主线/活动增量列表生效；
   「其他」是分组视图一次渲染完，不增量，否则会误追加上一次活动残留） */
$('#charList').addEventListener('scroll', () => {
  const box = $('#charList');
  // 播放记录视图里 advAll 还是上一次主线/活动留下的，追加会把两类数据混在一起
  if (HIST_ON || SRC === 'char' || SRC === 'other') return;
  if (box.scrollTop + box.clientHeight >= box.scrollHeight - 160) appendAdvChunk();
});
/* 用户自己在侧栏里滚/点了 → 放弃深链定位，别再在下一次重画（下载状态更新等）
   时把列表拽回深链那一行。只认真实交互，不认 scroll 事件：revealRow 自己也会滚，
   用 scroll 判断会把它自己的定位当成用户操作。 */
['wheel', 'pointerdown'].forEach(ev => {
  $('#charList').addEventListener(ev, () => { FOCUS_KEY = null; }, { passive: true });
});

/* 搜索防抖：384 个角色 / 227 部剧情，逐字符重渲染会明显掉帧 */
let _searchTimer = 0;
$('#search').oninput = e => {
  FOCUS_KEY = null;              // 用户自己在筛了，深链定位不再插手
  clearTimeout(_searchTimer);
  const v = e.target.value;
  _searchTimer = setTimeout(() => renderSidebar(v), 120);
};
// 搜索框尾部的清除叉（清空后走同一条 input 路径，列表恢复空筛选）
if (window.ESC && ESC.searchClear) ESC.searchClear($('#search'));

/* 来源切换：角色 / 主线 / 活动 / 其他 */
document.querySelectorAll('#srcRow button').forEach(b => {
  b.onclick = () => {
    FOCUS_KEY = null;              // 用户自己点分类了，深链定位不再抢回列表
    SRC = b.dataset.src;
    saveSrc();                     // 记住最后停在哪个分类（下次打开还是这里）
    setHistView(false);            // 点分类就是"离开播放记录、看这一类"
    document.querySelectorAll('#srcRow button').forEach(x =>
      x.classList.toggle('on', x === b));
    $('#search').value = '';
    updateCnt();
    renderSidebar();
  };
});

/* ================= 深链定位（?char= / ?adv=） =================
 * 分享链接 / 脚本化打开时，左侧列表必须切到这部剧情**所在的分类**、退出
 * 「播放记录」视图、清掉搜索词，并把那一行滚进视野。
 * 以前只有 ?adv= 会切分类，?char= 不会：用户上次停在「活动」或「播放记录」，
 * 用 ?char=387 打开角色剧情，左侧还是一片别的列表，目标行既画不出来也没有
 * 选中态（2026-11-09 用户反馈）。
 * 只改"本次显示"，**不写**回用户存下来的筛选条件（save=false），
 * 与手点分类按钮的行为区分开 —— 临时导航不该覆盖用户的偏好。 */
let FOCUS_KEY = null, FOCUS_SRC = null;   // 本次深链定位的目标（见 applyRemotePrefsToUI）
function focusSidebarOn(key, opt) {
  if (!key) return;
  opt = opt || {};
  const part0 = Number.isInteger(opt.part) ? opt.part : null;
  let src = opt.src || 'char';
  if (!opt.src && !isCharKey(key)) {
    const a = advByKey(key);
    const kind = a ? a.kind : (String(key).split('_')[1] || 'other');
    src = (kind === 'main' || kind === 'event') ? kind : 'other';
  }
  SRC = src;
  openFocusGroup(key, part0);    // 「其他」折叠分组要先展开，目标行才存在
  FOCUS_KEY = key;
  FOCUS_SRC = src;
  document.querySelectorAll('#srcRow button').forEach(x =>
    x.classList.toggle('on', x.dataset.src === SRC));
  setHistView(false, false);     // 离开「播放记录」视图，但别把开关存成关掉
  const si = $('#search');
  if (si && si.value) si.value = '';
  updateCnt();
  renderSidebar();       // 画完由 settleFocus() 兜"筛选/折叠分组挡住目标行"的情况
}

/** 「其他」视图：把目标那一话所在的入口组展开。
 *  折叠态下那一话根本没画出来，选中态与滚位都无从谈起。
 *  幂等、可反复调用：入口清单（data/othereps.js）是运行时按需加载的，
 *  常常比深链晚到，所以每次重画侧栏都补一次。 */
function openFocusGroup(key, part0) {
  if (HIST_ON || SRC !== 'other' || !key || isCharKey(key)) return;
  const groups = window.__OTHER_EPS || [];
  if (!groups.length) return;          // 清单还没到：等它到了重画时再补
  let want = Number.isInteger(part0) ? part0 : null;
  if (want === null) {
    const qp = +(new URLSearchParams(location.search).get('part') || 0);
    if (qp > 0) want = qp - 1;
  }
  const hasEp = g => (g.eps || []).some(e => e.k === key && (want === null || e.i === want));
  const hasKey = g => (g.eps || []).some(e => e.k === key);
  let hit = false;
  groups.forEach(g => { if (hasEp(g)) { OTHER_OPEN.add(g.no); hit = true; } });
  // 段号对不上（链接里的 ?part= 和实际段数不一致）就退一步：含这个包的组全展开
  if (!hit) groups.forEach(g => { if (hasKey(g)) { OTHER_OPEN.add(g.no); hit = true; } });
  if (!hit) OTHER_OPEN.add(/^adv_(tutorial|op)/.test(key) ? 'tuto' : 'cloud');
}

/** 每次重画侧栏后的"深链收尾"：放开挡路的筛选、展开折叠分组、补齐分片、
 *  把选中行滚进视野。FOCUS_KEY 为空（绝大多数情况）时立刻返回，不增加开销。 */
let _focusFixing = false;
function settleFocus() {
  if (_focusFixing || !FOCUS_KEY || HIST_ON) return;
  if (SRC === 'char') {
    if (!ensureFocusVisible()) revealRow(FOCUS_KEY);      // 放开筛选时它自己会重画 + 定位
    return;
  }
  if (SRC === 'other') {
    const before = OTHER_OPEN.size;
    openFocusGroup(FOCUS_KEY, null);
    if (OTHER_OPEN.size !== before) {     // 刚展开了目标组：得再画一次
      _focusFixing = true;
      try { renderSidebar(); } finally { _focusFixing = false; }
    }
  }
  revealRow(FOCUS_KEY);
}

/** 深链目标被「只看未安装 / 只看已收藏 / 稀有度」筛掉了就临时放开再画一次
 *  （不写回偏好），否则链接打开的剧情在列表里根本不存在，等于没定位。
 *  为什么不能只在深链那一刻判断一次：安装状态（PACKSTATE）是异步来的 ——
 *  启动瞬间所有角色都是 unknown，「只看未安装」会放行全部，看着"目标行在"，
 *  等状态到了重画才被筛掉。所以每次重画侧栏都要补一次。 */
function ensureFocusVisible() {
  if (_focusFixing || !FOCUS_KEY || HIST_ON || SRC !== 'char') return false;
  if (document.querySelector('#charList .char-btn[data-key="' + FOCUS_KEY + '"]')) return false;
  const dl = $('#dlFilter');
  if (!((dl && dl.value) || SET.rarSel)) return false;  // 搜索词挡的另说，不替用户改搜索
  _focusFixing = true;
  try {
    if (dl) dl.value = '';
    SET.rarSel = '';
    document.querySelectorAll('.rar-row button[data-r]').forEach(b => b.classList.remove('on'));
    renderSidebar();
    toast('已临时放开筛选，好让列表定位到当前剧情');
    revealRow(FOCUS_KEY);
  } finally {
    _focusFixing = false;
  }
  return true;
}

/** 把某一行滚进侧栏视野（深链目标可能在几百行之后，用户根本看不见）。
    主线/活动列表是分片渲染的（一次 ADV_BATCH 条），目标还没画出来就继续追加。
    只动侧栏自己的 scrollTop —— scrollIntoView 会连带把整页滚走。 */
function revealRow(key) {
  const box = $('#charList');
  if (!box || !key) return;
  const sel = '.char-btn[data-key="' + key + '"]';
  let row = box.querySelector(sel);
  for (let i = 0; !row && i < 60; i++) {
    if (HIST_ON || SRC === 'char' || SRC === 'other') break;
    if (advCursor >= advAll.length) break;
    appendAdvChunk();
    row = box.querySelector(sel);
  }
  if (!row) return;
  refreshSelection();            // 分片新画出来的行也要带上选中态
  const br = box.getBoundingClientRect(), r = row.getBoundingClientRect();
  if (r.top >= br.top && r.bottom <= br.bottom) return;
  box.scrollTop += (r.top - br.top) - Math.max(0, (br.height - r.height) / 2);
}

$('#sortBy').onchange = e => {
  /* 播放记录是跨分类的独立视图（按最后观看时间倒序），改排序不生效：
     弹回原值并说明原因。**主线和活动现在也能排序**了（2026-11-23 用户
     要求：不只角色能排；主线按章号、活动按官方发表顺序当"日期"用）。 */
  if (HIST_ON) {
    e.target.value = SET.sortBy || 'date-desc';
    toast('打开「播放记录」时不能改排序，先关掉它');
    return;
  }
  SET.sortBy = e.target.value;
  applySettings();                 // 排序方式跟着设置一起存
  renderSidebar($('#search').value);
};
if ($('#dlFilter')) {
  $('#dlFilter').onchange = e => {
    if (HIST_ON) {
      // 记录列表不参与资源/收藏筛选：把选择弹回原值，别让用户以为改了没用
      const prev = (window.UD && window.UD.prefValue
        ? window.UD.prefValue('ui', 'dlf', '') : '') || '';
      e.target.value = prev;
      toast('打开「播放记录」时不能筛选，先关掉它');
      return;
    }
    FOCUS_KEY = null;            // 用户自己在筛了，深链定位不再插手
    const v = $('#dlFilter').value;
    if (window.UD && window.UD.syncPref) window.UD.syncPref('ui', 'dlf', v);
    try { localStorage.setItem('escah_dlf', v); } catch (e) { }
    renderSidebar($('#search').value);
  };
  try {
    const v = (window.UD && window.UD.prefValue ? window.UD.prefValue('ui', 'dlf', '')
      : localStorage.getItem('escah_dlf')) || '';
    // 旧版本存过的值只在选项还存在时恢复（避免选到已被删掉的值）
    if (v && $('#dlFilter').querySelector(`option[value="${v}"]`)) $('#dlFilter').value = v;
  } catch (e) { }
}
document.querySelectorAll('.rar-row button[data-r]').forEach(b => {
  b.onclick = () => {
    if (HIST_ON || SRC !== 'char') {
      toast(HIST_ON ? '打开「播放记录」时不能用稀有度筛选，先关掉它'
        : '只有「角色剧情」有稀有度筛选');
      return;
    }
    FOCUS_KEY = null;            // 用户自己在筛了，深链定位不再插手
    const r = b.dataset.r;
    let arr = SET.rarSel ? SET.rarSel.split(',') : [];
    arr = arr.includes(r) ? arr.filter(x => x !== r) : arr.concat(r);
    SET.rarSel = arr.join(',');
    b.classList.toggle('on', arr.includes(r));
    applySettings();
    renderSidebar($('#search').value);
  };
});

/** 「播放记录」视图开关（rar-row 第四格）
 *  save 默认存：这是筛选条件，刷新/换设备都要还原（启动恢复时传 false，
 *  免得把刚读出来的值又打一次时间戳）。 */
const btnHist = document.querySelector('.rar-row button[data-f="hist"]');
function setHistView(on, save) {
  on = !!on;
  // class 先同步：startup 恢复时 HIST_ON 可能已经是目标值，不能因为提前 return 漏了高亮
  if (btnHist) btnHist.classList.toggle('on', on);
  if (HIST_ON === on) return;
  HIST_ON = on;
  if (save === false) return;
  if (window.UD && window.UD.syncPref) window.UD.syncPref('ui', 'hist', on ? '1' : '0');
  try { localStorage.setItem(HIST_KEY, on ? '1' : '0'); } catch (e) { }
}
if (btnHist) {
  btnHist.onclick = () => {
    FOCUS_KEY = null;            // 用户自己在切视图了，深链定位不再插手
    setHistView(!HIST_ON);
    // 换视图时清掉搜索词：否则"记录是空的"其实是被上次的搜索词滤没了
    $('#search').value = '';
    renderSidebar();
  };
}

/* ==================== 剧本归一化：标题段并进第 1 段 ====================
   官方剧本包的 ``_0`` 段只是**目录标题**：一句「別次元から来たあのこ」加一条念标题
   的语音，一条画面指令都没有。真正的标题演出（logo 背景 + ``タイトルロゴ`` 立绘 +
   **同一条语音**）在 ``_1`` 段开头。旧做法把 ``_0`` 当独立一段播，于是：
     · 第 1 段黑屏只飘一句字幕（用户说的"有字幕没图片"）；
     · 第 2 段 logo 出现时消息窗口已关（"没字幕"），那句语音还连放两遍。
   2026-11-14 用户报的「活动剧情只有八段，第一二段该合在一起」就是这个。

   规则与 server/cdn/stages.py 的 merge_title_part() 必须一致（新解包的数据已经
   合并过，这里对旧数据兜底；两边都幂等：合并后 parts[0].file 不再是 _0）。 */
const TITLE_ONLY = new Set(['WaitMotion', 'ShowMessage', 'ShowMessageWindow',
  'VOICE', 'PlayVoice']);
/* 与 stages.TITLE_PLACEHOLDER / MOJIBAKE_RE 同一份口径：这些不是标题文本 */
const TITLE_PLACEHOLDER = new Set(['タイトルコール', 'タイトル', 'アイキャッチ',
  'オープニング', 'オープニングムービー', 'つづく', 'おわり', '完',
  'ＥＮＤ', 'END']);
const MOJIBAKE_RE = /[縲繧繝繿譁隸隹]/;
const NAME_TAG_RE = /^[〇○]?名札（[^）]{1,24}）\s*/;

/** `_0` 段里那句到底是不是一个可读的标题（占位词 / 官方乱码都不算） */
function titleUsable(m0) {
  return m0.some(m => {
    if (m.Method !== 'ShowMessage') return false;
    const t = String(m.Message || '').trim().replace(NAME_TAG_RE, '')
      .replace(/^[「」『』"' ]+|[「」『』"' ]+$/g, '');
    return !!t && !TITLE_PLACEHOLDER.has(t) && !MOJIBAKE_RE.test(t);
  });
}

function normalizeStory(d) {
  const parts = d && d.parts;
  if (!parts || parts.length < 2) return d;
  const p0 = parts[0];
  if (!String(p0.file || '').endsWith('_0')) return d;
  const m0 = p0.methods || [];
  // 有画面指令 = 正文/演出段（event_38、event_40 的 _0 是标题动画）；
  // 台词超过 3 句也是正文（adv_other_1 的 _0 是 26 句人気投票说明）—— 都不动。
  if (m0.some(m => !TITLE_ONLY.has(m.Method))) return d;
  if (m0.filter(m => m.Method === 'ShowMessage').length > 3) return d;

  const p1 = parts[1], m1 = p1.methods || [];
  const v0 = new Set(m0.filter(m => m.Method === 'VOICE' && m.Voice).map(m => m.Voice));
  let at = -1, same = false;
  for (let i = 0; i < Math.min(m1.length, 20); i++) {
    const m = m1[i];
    if (m.Method !== 'PlayVoice' || !m.Voice) continue;
    if (at < 0) at = i;                        // 兜底：念标题的那条语音
    if (v0.has(m.Voice)) { at = i; same = true; break; }
  }
  if (v0.size && !same) at = -1;               // 语音对不上：别插进别人的语音里
  let ins = m0.filter(m => m.Method !== 'WaitMotion');
  // 取不到可读标题 = 那句是占位词（event_91「タイトルコール」）或官方乱码
  // （event_95 / main_47）：不是正文台词，别搬进第 1 段当字幕
  if (!titleUsable(m0)) ins = [];
  if (same) ins = ins.filter(m => m.Method !== 'VOICE');
  const merged = Object.assign({}, p1, {
    methods: m1.slice(0, at + 1).concat(ins, m1.slice(at + 1)),
  });
  ['voices', 'stand', 'full', 'back', 'cg', 'music', 'sound'].forEach(k => {
    const a = p0[k] || [], b = p1[k] || [];
    merged[k] = b.concat(a.filter(x => b.indexOf(x) < 0));
  });
  d.parts = [merged].concat(parts.slice(2));
  return d;
}

/** 剧情数据缓存上限：227 部全接进来后不能无限堆内存（每部 0.1–0.5 MB） */
const STORY_CACHE_MAX = 6;

function cacheStory(key, d) {
  ST.cache.delete(key);          // 重新插入到队尾，近似 LRU
  ST.cache.set(key, d);
  while (ST.cache.size > STORY_CACHE_MAX) {
    ST.cache.delete(ST.cache.keys().next().value);
  }
}

/** 按剧情 key 加载 data/<key>.js（char_ 读 __CHAR，adv_ 读 __STORY） */
function loadStoryData(key) {
  if (ST.cache.has(key)) return Promise.resolve(ST.cache.get(key));
  return new Promise((res, rej) => {
    document.querySelectorAll('script[data-story]').forEach(e => e.remove());
    const s = document.createElement('script');
    s.dataset.story = key;
    s.src = `data/${key}.js`;
    s.onload = () => {
      const d = isCharKey(key) ? window.__CHAR : window.__STORY;
      if (!d) { rej(new Error('data/' + key + '.js 没有产出数据')); return; }
      const nd = normalizeStory(d);      // 标题段并进第 1 段（旧数据兜底）
      cacheStory(key, nd);
      res(nd);
    };
    s.onerror = () => rej(new Error('无法加载 data/' + key + '.js'));
    document.head.appendChild(s);
  });
}

/** 打开任意剧情：key = char_<cid> 或 adv_<kind>_<no> */
async function openStory(key, opt) {
  /* 资源没下载就别让用户对着黑屏发呆：直接引导到资源管理页。
     纯静态打开（没有本地服务端）时 status 是 unknown，这里不拦。 */
  const pst = window.PACKSTATE ? PACKSTATE.status(key) : 'unknown';
  if (pst === 'missing') {
    const miss = PACKSTATE.missingDepots(key);
    const msg = `「${storyTitle(key)}」的资源还没有下载。\n\n` +
      `缺少：${miss.hard.join('、') || '剧情数据'}\n\n` +
      `现在打开「资源管理」页面去下载吗？`;
    if (await Dlg.confirm(msg, { ok: '去下载' })) {
      (window.__go ? window.__go('setup.html?unit=' + encodeURIComponent(key)) : (location.href = 'setup.html?unit=' + encodeURIComponent(key)));
    }
    return;
  }
  /* soft-missing 的含义是「剧本在、语音目录不在」（见 server/cdn/install.py 的
     unit_state）——多数 adv 剧情官方源本来就没语音包，属于正常状态，和背景/音乐
     无关。以前这里弹「公共素材未下载：可到资源管理补齐」，既吓人又误导
     （那些语音根本补不出来），故不再弹提示。 */
  stopAll();
  // 开始播放剧情：让常驻外壳暂停原声集，免得剧情台词和 BGM 一起响。
  // 这个行为可以在「原声集 → ⚙ 跨页播放设置」里关掉。
  try {
    if (window.parent !== window)
      window.parent.postMessage({ t: 'ost:storyplay' }, location.origin);
  } catch (e) { /* 独立打开时没有外壳，忽略 */ }
  S.key = key;
  S.char = isCharKey(key) ? +String(key).slice(5) : null;
  S.kind = isCharKey(key) ? 'char' : String(key).split('_')[1];
  S.voiceRes = (pst === 'voice-missing') ? 0
    : (isCharKey(key) ? 1
      : ((advByKey(key) || {}).voiceRes || 0));
  S.base = 0;                 // 序章窗口在整包里的起始段（见下方 advSpan）
  S.aliasTitle = '';          // 序章别名自己的标题（adv_op 的三个序章共用 key）
  ST.char = S.char;
  ST.key = key;
  sessionStorage.setItem('story', key);
  // 只切换高亮，不重建列表（重建会把 scrollTop 归零 → 点一下滚回顶部）
  refreshSelection();
  let full;
  try { full = await loadStoryData(key); }
  catch (e) { await Dlg.alert(e.message); return; }
  // 先把这部剧情的译文拉下来（失败也只是没译文），再开工，避免第一句先闪日文
  await L10N.loadStory(key);
  $('#empty')?.remove();
  // ?part=1 表示第 1 段（界面口径），内部索引再减 1
  /* 从哪一段开始，优先级：
   *   1) 侧栏点了具体某一话（opt.part，0 基）—— 用户点的是哪段就播哪段；
   *   2) URL 里的 ?part=（1 基，分享链接 / 测试钩子）；
   *   3) 上次看到的那一段（播放进度）—— 就是"接着看"；
   *   4) 第 1 段。 */
  const qp = +(new URLSearchParams(location.search).get('part') || 0);
  const rec = UD ? UD.prog(key) : null;
  // 上次这一段已经看完了 → 当"从头再看"，别停在最后一段的第一句
  const recDone = !!(rec && rec.n && rec.l >= rec.n - 1);
  /* 明确指定段号时（侧栏点了某一条 / ?part=），按 advindex 的别名条目裁窗口：
     序章包 adv_op 一个文件里装着三部序章，条目 part/parts 说明"从第几段起、共
     几段"。不裁的话打开「第1部 序章」会把整包 5 段（含第2/3部）全列成段标签。
     没有明确段号（「教程 / 开场」里的整包 adv_op）就照旧播全包。 */
  const span = advSpan(key,
    (opt && Number.isInteger(opt.part)) ? opt.part : (qp ? qp - 1 : null));
  /* 点的是序章这种"一部含多段"的别名条目时，进度落在窗口内就接着看那一部
     上次看到的那一段（第1部序章 2 段，不该永远重播第1段）；看完了才从头。 */
  const inWin = !!(span && rec && !recDone
    && rec.p >= span.start && rec.p < span.start + span.n);
  const wantAbs = (opt && Number.isInteger(opt.part))
    ? (inWin ? rec.p : opt.part)
    : (qp ? qp - 1 : (rec && !recDone ? rec.p : 0));
  S.base = span ? span.start : 0;
  S.aliasTitle = span ? span.title : '';
  S.data = span
    ? Object.assign({}, full, {
      parts: full.parts.slice(span.start, span.start + span.n),
    })
    : full;
  // opt.noPlay：只加载数据不开始播（脚本化加载时用，避免先白播一段）
  if (opt && opt.noPlay) return;
  // fresh：换了剧情就清空舞台（背景/CG/立绘），不能沿用上一部剧情的画面
  playPart(Math.min(Math.max(wantAbs - S.base, 0), S.data.parts.length - 1),
    { fresh: true });
}

function openChar(id) { return openStory('char_' + id); }

/** 当前角色在当前语言下的译文覆盖情况（只算去重后的原文句数） */
function transStats() {
  const ja = new Set(), hit = new Set();
  (S.data?.parts || []).forEach(p => (p.methods || []).forEach(m => {
    if (m.Method !== 'ShowMessage') return;
    const src = m.Message || '';
    ja.add(src);
    if (L10N.msg(m) !== src) hit.add(src);
  }));
  return { done: hit.size, total: ja.size };
}

function renderTabs() {
  const strip = $('#tabStrip') || $('#tabs');
  // 多段时让左右箭头常驻：它们现在是「上一段 / 下一段」，不是标签条滚动条
  const tabsEl = $('#tabs');
  if (tabsEl) tabsEl.classList.toggle('multi', (S.data.parts || []).length > 1);
  strip.querySelectorAll('.tab').forEach(e => e.remove());
  S.data.parts.forEach((p, i) => {
    const d = document.createElement('div');
    d.className = 'tab' + (i === ST.part ? ' on' : '');
    d.textContent = L10N.t('meta.part', `第 ${i + 1} 段`, { n: i + 1 });
    d.onclick = () => playPart(i);
    strip.appendChild(d);
  });
  const total = S.data.parts.reduce((a, p) =>
    a + p.methods.filter(m => m.Method === 'ShowMessage').length, 0);
  const voices = S.data.parts.reduce((a, p) => a + (p.voices || []).length, 0);
  let meta = L10N.t('meta.stats',
    `${S.data.parts.length} 段 · ${total} 句 · ${voices} 语音`,
    { p: S.data.parts.length, l: total, v: voices });
  // 源语言不需要显示覆盖率，只给非源语言显示（含"还没有译文"的情况）
  if (L10N.lang() !== L10N.source) {
    const s = transStats();
    const pct = s.total ? Math.round(100 * s.done / s.total) : 0;
    meta += ' · ' + L10N.t('meta.translated', `已译 ${s.done}/${s.total}（${pct}%）`,
      { n: s.done, t: s.total, p: pct });
  }
  /* #meta 是**单行省略**的（段标签优先级更高），窄窗口下「已译 0/2320（0%）」
     会被截掉 —— 以前没有任何办法看到完整内容（2026-11-23 用户反馈）。
     写成 title：全站 tip.js 会把它换成 14px 自绘气泡（#tabs 不在 data-tip-off 里）。 */
  const metaEl = $('#meta');
  if (metaEl) {
    metaEl.textContent = meta;
    metaEl.title = meta;
  }
  updateCnt();
  updateBanner();
  fitTabs(true);
}

/** 段标签条自适应：装得下就一排放平；装不下就横向滚动 + 在最右边亮出 ◀ ▶ 翻页。
    **绝不换行把标题栏撑高**（用户 2026-11-02 明确要求）。
    scrollToActive=true 时把当前段滚进视野（切段/跳段后调用）。 */
function fitTabs(scrollToActive) {
  const t = $('#tabs'), s = $('#tabStrip');
  if (!t || !s) return;
  const over = s.scrollWidth > s.clientWidth + 2;
  t.classList.toggle('paged', over);
  const prev = $('#tabPrev'), next = $('#tabNext');
  // 箭头现在是「上一段 / 下一段」：可点状态由当前段位置决定，跟滚动位置无关
  const n = (S.data && S.data.parts) ? S.data.parts.length : 0;
  if (prev) prev.disabled = n < 2 || ST.part <= 0;
  if (next) next.disabled = n < 2 || ST.part >= n - 1;
  // 当前段可能被挤到可视区外（切段/翻页后），自动带进视野
  if (scrollToActive) {
    const on = s.querySelector('.tab.on');
    if (on) {
      const r = on.getBoundingClientRect(), sr = s.getBoundingClientRect();
      if (r.left < sr.left) s.scrollLeft -= (sr.left - r.left) + 8;
      else if (r.right > sr.right) s.scrollLeft += (r.right - sr.right) + 8;
    }
  }
}

/* 翻页按钮：只在 #tabs.paged（装不下）时由 CSS 显示 */
(() => {
  const s = $('#tabStrip');
  const prev = $('#tabPrev'), next = $('#tabNext');
  if (!s || !prev || !next) return;
  /* 原来是「把标签条横向滚一下」，画面完全不变，用户点了会以为按钮坏了
     （用户 2026-11-02 反馈）。改成真正的「上一段 / 下一段」：直接切段播放，
     标签条再自动滚到当前段。 */
  const step = d => {
    if (!S.data || !S.data.parts) return;
    const i = ST.part + d;
    if (i < 0 || i >= S.data.parts.length) return;
    playPart(i);
    fitTabs(true);        // playPart 内部已重建标签，这里把当前段滚进视野
  };
  prev.onclick = () => step(-1);
  next.onclick = () => step(1);
  s.addEventListener('scroll', () => fitTabs(), { passive: true });
  window.addEventListener('resize', () => fitTabs());
})();

/** 当前剧情的横幅图路径。
    主线/活动/其他的章节标题在游戏里本身就是图（topic_*，导出成 main_N/event_N），
    角色剧情没有文字横幅，用游戏「角色剧情」入口那张角色图（episode_character_<cid>，
    由 cdn/stages.export_char_banners() 落到 img/story/char_<cid>.webp）。 */
function bannerOf(key) {
  const p = isCharKey(key)
    ? 'media/img/story/char_' + String(key).slice(5) + '.webp'
    : ((advByKey(key) || {}).cover || '');
  return storyImgOk(p) ? p : '';
}

/** 标题区：横幅 + 剧名。只显示当前这一张，切换剧情时才换 src。 */
function updateBanner() {
  // 横幅不再放播放器标题区（用户 2026-11-01 明确）：标题横幅交给左侧列表，
  // 这里只保留一行纯文字标题，空间还给画面。
  const head = $('#storyHead');
  if (head) head.remove();
  return;
  /* eslint-disable no-unreachable */
  const t = $('#tabs');
  const src = bannerOf(S.key);
  if (!src) {
    if (head) head.hidden = true;
    return;
  }
  if (!head) {
    head = document.createElement('div');
    head.id = 'storyHead';
    head.innerHTML = '<img id="storyBanner" alt="" loading="lazy">' +
      '<span id="storyName"></span>';
    t.insertBefore(head, t.firstChild);      // 摆在左侧：横幅就是标题
    $('#storyBanner').onerror = () => { head.hidden = true; };
  }
  head.hidden = false;
  const b = $('#storyBanner');
  if (b.getAttribute('src') !== src) b.src = src;
  b.title = storyTitle(S.key);
  $('#storyName').textContent = storyTitle(S.key);
}

/** 总量改为各剧情分类按钮的悬停提示（不再写在标题区）。
 *  每个分类的计数是静态的，所以一次性给四个按钮都算好 */
function updateCnt() {
  // 角色数要算上 loadCloudChars() 并进来的「云端有、本地没装」的角色：
  // INDEX 是随程序分发的静态索引，不含新实装角色 —— 用 INDEX.length 会出现
  // 列表里已经有 char_416 这一行、悬停却还写着「384 个角色」（2026-11-04 用户反馈）。
  document.querySelectorAll('#srcRow button').forEach(b => {
    const src = b.dataset.src;
    if (src === 'char') {
      const n = allChars().length;
      b.title = L10N.t('cnt.char', `${n} 个角色`, { n: n });
    } else {
      const kinds = ADV_MENU[src] || [src];
      const n = allAdv().filter(a => kinds.includes(a.kind)).length;
      b.title = L10N.t('cnt.adv', `${n} 部剧情`, { n });
    }
  });
}

/* ================= 语言切换（日文 ↔ 中文） =================
 * 切源时整套 UI 与全部台词都要重算，所以集中在这一个入口里：
 *   换语言 -> 重拉该角色译文 -> 重建台词索引 -> 复写当前句 -> 刷新统计
 * 没有译文的角色不受影响：L10N.msg() 会自动回退到日文原文。
 */
function updateLangBtn() {
  const b = $('#btnLang');
  if (!b) return;
  b.textContent = L10N.label();
  b.classList.toggle('has-zh', L10N.lang() !== L10N.source);
}

function refreshForLang() {
  updateLangBtn();
  syncKeyHints();            // 键名（空格/スペース）与各处悬停说明跟着语言重画
  if (!S.data) return;
  const keep = ST.curLine;              // 保住文本列表的高亮位置
  buildLineIndex();
  if (keep >= 0) focusLine(Math.min(keep, ST.allLines.length - 1));
  renderTabs();
  const ht = $('#hToggle');               // 文本列表的开合按钮文案也要跟着语言走
  if (ht) {
    ht.textContent = $('#history').classList.contains('hide')
      ? L10N.t('history.expand', '展开 ◂')
      : L10N.t('history.collapse', '收起 ▸');
  }
  updateSidebarToggleText();              // 左侧栏开合按钮文案同样跟随语言
  setPlayBtn(ST.running);                 // 主按钮（手动模式是「下一句」）也跟着语言重画
  if (ST.curMsgIdx != null && ST.methods[ST.curMsgIdx]) {
    // 正在播：整句重放（连带语音）；暂停中：直接把画面上的文字换掉
    if (ST.running) seekTo(ST.curMsgIdx, { forceResume: true });
    else if ($('#msgText').classList.contains('partNotice')) {
      showPartNotice(partNoticeText());     // 停在段界上：提示本身按新语言重画
    } else {
      /* 暂停中不重放整句，但名条/头像也要跟着语言换：以前只换正文，
         名条还停在切换前的语言（2026-12-07 用户反馈：日文切回中文后
         话者名还是日文）。raw 为空（旁白）时 setMsgName 会顺手收掉名条。 */
      setMsgName(ST.curRawName ? L10N.speaker(ST.curRawName) : '', ST.curRawName);
      renderMsg($('#msgText'), lineRich(ST.methods[ST.curMsgIdx]));
    }
  }
}

async function switchLang(explicit) {
  explicit ? L10N.setLang(explicit) : L10N.cycle();
  // 语言也算"设置"：记进偏好层，换设备也是同一种语言
  if (window.UD && window.UD.syncPref) window.UD.syncPref('ui', 'lang', L10N.lang());
  toast(L10N.t('toast.lang', '显示语言：' + L10N.lang(), { name: L10N.label() }));
  if (S.key) await L10N.loadStory(S.key);
  refreshForLang();
  SET_H = 0; fixSettingsHeight();   // 文案长短变了，重新量最高页
}
if ($('#btnLang')) $('#btnLang').onclick = () => switchLang();

/* ================= 局域网访问（二维码浮层） =================
 * 只有播放器页有 #btnLan（header.js 仅给 index.html 注入），其它页无此按钮。
 * 点按钮 → 拉 /api/lan_info 拿本机 IP:端口 → 拼出当前页的局域网 URL
 * → /api/lan_qr 生成二维码 → 浮层展示二维码与文字地址。点浮层外关闭。 */
if (document.getElementById('btnLan')) {
  document.getElementById('btnLan').onclick = (e) => {
    e.stopPropagation();          // 别让 document 的关闭监听立刻把它关掉
    toggleLanPanel();
  };
}
document.addEventListener('click', () => closeLanPanel());

let _lanPanel = null;
function closeLanPanel() {
  if (_lanPanel) { _lanPanel.style.display = 'none'; _lanPanel.dataset.open = '0'; }
}
function buildLanPanel() {
  const d = document.createElement('div');
  d.id = 'lanPanel';
  d.dataset.open = '0';
  d.innerHTML =
    '<div class="lan-title">局域网二维码</div>' +
    // 别写"用电脑扫码"：电脑上没有扫码这回事，另一台电脑是**输地址**。
    '<div class="lan-desc">播放器已在局域网内共享。手机连同一个 WiFi，' +
    '扫下面的二维码就能打开；另一台电脑把下面的地址输进浏览器就行。</div>' +
    '<img class="lan-qr" alt="局域网访问二维码">' +
    '<div class="lan-url"></div>' +
    '<div class="lan-hint">若手机扫不出：确认手机与电脑连同一 WiFi，' +
    '并放行 Windows 防火墙该端口的入站连接。</div>';
  d.addEventListener('click', (e) => e.stopPropagation());
  document.body.appendChild(d);
  return d;
}
function toggleLanPanel() {
  const btn = document.getElementById('btnLan');
  if (!btn) return;
  if (!_lanPanel) _lanPanel = buildLanPanel();
  const p = _lanPanel;
  if (p.dataset.open === '1') { closeLanPanel(); return; }
  p.style.display = 'block';
  p.dataset.open = '1';
  p.querySelector('.lan-url').textContent = '获取中…';
  p.querySelector('.lan-qr').removeAttribute('src');
  // 定位到按钮正下方，右边缘对齐按钮右边缘
  const r = btn.getBoundingClientRect();
  const w = p.offsetWidth || 260;
  let left = r.right - w;
  if (left < 8) left = 8;
  p.style.left = left + 'px';
  p.style.top = (r.bottom + 8) + 'px';
  fetch('/api/lan_info').then((res) => res.json()).then((info) => {
    const ip = info.ip || location.hostname;
    const port = info.port || location.port;
    const url = 'http://' + ip + ':' + port + location.pathname;
    p.querySelector('.lan-url').textContent = url;
    const qr = p.querySelector('.lan-qr');
    qr.style.display = '';
    qr.onerror = () => {
      // 服务端缺二维码库时别留一个裂图，直接把地址留着让用户手输
      qr.style.display = 'none';
      const u = p.querySelector('.lan-url');
      if (u) u.textContent = url + '（二维码生成失败，请手动输入上面的地址）';
    };
    qr.src = '/api/lan_qr?text=' + encodeURIComponent(url);
  }).catch(() => {
    p.querySelector('.lan-url').textContent =
      '获取局域网地址失败（请确认服务以 --host 0.0.0.0 启动）';
  });
}

/* ================= 分享：当前画面 + 勾选台词 → 一张长图 =================
 * 入口是顶栏的「分享」图标（header.js 注入，位置在「局域网二维码」左边）。
 *
 * 图片**不是系统截图**，而是把 #stage 里此刻正在显示的那几张图按各自的
 * 渲染矩形重画一遍（背景 → 立绘 → CG），所以：
 *   · 拿到的是 2560×1440 的清晰图，不受窗口缩放 / 浏览器缩放影响；
 *   · 只有画面、没有对话框 —— 台词按勾选顺序排在图片下方（像电影台词图）。
 * 滤镜只需复刻两类：
 *   · MulColor（feColorMatrix 对角线乘法）→ 读 SVG 的 values，用 multiply 重合成；
 *   · TalkCharacter 压暗 / DrawMode（brightness、sepia…）→ 直接交给 ctx.filter。
 */
/* 成品宽：**1080p = 1920×1080**（默认）/ 720p = 1280×720（游戏原生）。
   注意「1080」指的是高度，不是宽度 —— 用户 2026-11-14 纠正过这一点。 */
const SHARE_W = 1920;
const SHARE_DESIGN = 1080;   // 版式的设计基准宽：所有字号/间距按这个算，再等比放大
/* 舞台截图倍率：2 = 2560×1440（超采样）。输出只有 1920 宽，但立绘大多有 2 倍超分图，
   按 2 倍采再缩回 1920 才不糊；显卡/内存代价只有一瞬间。 */
const SHARE_SHOT = 2;
const SHARE_MAX_PICK = 20;   // 一次最多拼 20 句（再多图会长到没法看）

function shareStoryTitle() {
  // 序章别名用条目自己的标题（第1/2/3部 序章），别退回整包的「开场动画」
  return S.aliasTitle
    || (window.ESC && ESC.storyTitle && ESC.storyTitle(ST.key || ''))
    || (S.data && S.data.title) || '剧情';
}

/** 取 SVG 乘算滤镜（feColorMatrix）的对角线 = R/G/B 三个乘法系数 */
function mulMatrixDiag(id) {
  const node = document.getElementById(id);
  const cm = node && node.querySelector('feColorMatrix');
  if (!cm) return null;
  const v = (cm.getAttribute('values') || '').trim().split(/[\s,]+/).map(Number);
  if (v.length !== 20) return null;
  /* 只认**纯 RGB 乘算矩阵**（rgbMulFilter 生成的对角矩阵）。
     回忆滤镜 #fSepiaMode 是「灰度×琥珀色」的满矩阵，用 v[0]/v[6]/v[12]
     当乘法系数会把分享图染成完全错误的颜色 —— 它由下面 shareStageShot
     的整画面后处理补，这里必须返回 null。 */
  const diag = v[1] === 0 && v[2] === 0 && v[4] === 0 && v[5] === 0
    && v[7] === 0 && v[9] === 0 && v[10] === 0;
  if (!diag) return null;
  return [v[0], v[6], v[12]];
}

/** 把 el 到 stage 之间的滤镜拆成两半：可乘算的 RGB 系数 + 其余 CSS 滤镜。
 *  drop-shadow 丢掉（海报里不需要一层阴影，而且投影会被画框裁掉半截）。 */
function shareFilterInfo(el, stop) {
  const mul = [1, 1, 1];
  const parts = [];
  for (let n = el; n; n = n.parentElement) {
    const f = getComputedStyle(n).filter;
    if (f && f !== 'none') {
      const reUrl = /url\(["']?#([^)"']+)["']?\)/g;
      let m;
      while ((m = reUrl.exec(f))) {
        const d = mulMatrixDiag(m[1]);
        if (d) { mul[0] *= d[0]; mul[1] *= d[1]; mul[2] *= d[2]; }
      }
      const reFx = /(brightness|contrast|saturate|grayscale|sepia|hue-rotate)\([^)]*\)/g;
      let m2;
      while ((m2 = reFx.exec(f))) parts.push(m2[0]);
    }
    if (n === stop) break;
  }
  const needMul = mul[0] < 0.999 || mul[1] < 0.999 || mul[2] < 0.999;
  return { mul: needMul ? mul : null, filter: parts.join(' ') };
}

/** 按 object-fit 把一个 <img> 画进 box（box 是它在画布上的矩形） */
function sharePaintImage(g, im, box, fit, alpha, fi) {
  const iw = im.naturalWidth, ih = im.naturalHeight;
  if (!iw || !ih) return;
  let dw = box.w, dh = box.h, dx = box.x, dy = box.y;
  if (fit === 'cover' || fit === 'contain') {
    const s = fit === 'cover' ? Math.max(box.w / iw, box.h / ih)
      : Math.min(box.w / iw, box.h / ih);
    dw = iw * s; dh = ih * s;
    dx = box.x + (box.w - dw) / 2;
    dy = box.y + (box.h - dh) / 2;
  } else if (fit === 'none') {
    dw = iw; dh = ih;
    dx = box.x + (box.w - iw) / 2;
    dy = box.y + (box.h - ih) / 2;
  }

  /* 没有逐图滤镜时直接画（绝大多数情况）。
     有滤镜时必须先画到临时画布：multiply 合成需要"只作用在这张图自身"的层。 */
  if (!fi || (!fi.mul && !fi.filter)) {
    g.save();
    g.globalAlpha = alpha;
    g.beginPath(); g.rect(box.x, box.y, box.w, box.h); g.clip();
    g.drawImage(im, dx, dy, dw, dh);
    g.restore();
    return;
  }
  const tw = Math.max(1, Math.ceil(box.w)), th = Math.max(1, Math.ceil(box.h));
  const t = document.createElement('canvas');
  t.width = tw; t.height = th;
  const tg = t.getContext('2d');
  if (fi.filter) tg.filter = fi.filter;
  tg.drawImage(im, dx - box.x, dy - box.y, dw, dh);
  tg.filter = 'none';
  if (fi.mul) {
    tg.globalCompositeOperation = 'multiply';
    tg.fillStyle = 'rgb(' + fi.mul.map(v => Math.round(Math.min(1, Math.max(0, v)) * 255)).join(',') + ')';
    tg.fillRect(0, 0, tw, th);
    // 乘法会把整块矩形都染上色，再用原图的 alpha 把形状取回来
    tg.globalCompositeOperation = 'destination-in';
    tg.drawImage(im, dx - box.x, dy - box.y, dw, dh);
    tg.globalCompositeOperation = 'source-over';
  }
  g.save();
  g.globalAlpha = alpha;
  g.beginPath(); g.rect(box.x, box.y, box.w, box.h); g.clip();
  g.drawImage(t, box.x, box.y);
  g.restore();
}

/** 把当前舞台画面重画成一张 2560×1440 的画布（失败返回 null） */
function shareStageShot() {
  const stage = $('#stage');
  if (!stage) return null;
  const sr = stage.getBoundingClientRect();
  if (!sr.width || !sr.height) return null;
  const W = 1280 * SHARE_SHOT, H = 720 * SHARE_SHOT;
  const k = W / sr.width;                    // client px → 画布 px
  const cv = document.createElement('canvas');
  cv.width = W; cv.height = H;
  const g = cv.getContext('2d');
  g.fillStyle = '#05060a';
  g.fillRect(0, 0, W, H);

  const boxOf = el => {
    const r = el.getBoundingClientRect();
    return { x: (r.left - sr.left) * k, y: (r.top - sr.top) * k,
      w: r.width * k, h: r.height * k };
  };
  // 自身 + 祖先（到 #stage）的不透明度相乘：立绘淡入/退场、TalkCharacter 都在这条链上
  const alphaOf = el => {
    let a = 1;
    for (let n = el; n; n = n.parentElement) {
      const o = parseFloat(getComputedStyle(n).opacity);
      if (isFinite(o)) a *= o;
      if (n === stage) break;
    }
    return a;
  };
  const paint = (im, prefill) => {
    if (!im.complete || !im.naturalWidth) return;
    const cs = getComputedStyle(im);
    if (cs.display === 'none' || cs.visibility === 'hidden') return;
    const a = alphaOf(im);
    if (a < 0.02) return;                    // 正在淡出的旧图不画
    const box = boxOf(im);
    if (box.w < 1 || box.h < 1) return;
    if (prefill) { g.fillStyle = prefill; g.fillRect(box.x, box.y, box.w, box.h); }
    sharePaintImage(g, im, box, cs.objectFit || 'fill', a, shareFilterInfo(im, stage));
  };
  // 层序与 #stage 的 DOM 顺序一致：背景 → 立绘 → CG（背面雾效/粒子/闪屏不进图）
  $('#bgLayer').querySelectorAll('img').forEach(im => paint(im));
  $('#standLayer').querySelectorAll('.stand img').forEach(im => paint(im));
  $('#cgLayer').querySelectorAll('img').forEach(im => paint(im, '#05060a'));

  /* DrawMode（sepia / 灰度）2026-11-23 起只作用画面三层（见 player.css），
     对话框和头像不会被染黄。canvas 的 ctx.filter 不支持 url(#…)，
     所以这里按同一套矩阵直接算一遍像素：
       sepia = 灰度 × (1.02, 0.72, 0.43)    gray = 纯灰度 */
  const sepiaOn = stage.classList.contains('f-sepia');
  const grayOn = stage.classList.contains('f-gray');
  if (sepiaOn || grayOn) {
    try {
      const idata = g.getImageData(0, 0, W, H);
      const d = idata.data;
      const k = sepiaOn ? [1.02, 0.72, 0.43] : [1, 1, 1];
      for (let i = 0; i < d.length; i += 4) {
        const l = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
        d[i] = Math.min(255, l * k[0]);
        d[i + 1] = Math.min(255, l * k[1]);
        d[i + 2] = Math.min(255, l * k[2]);
      }
      g.putImageData(idata, 0, 0);
    } catch (e) { /* 画布被污染时跳过，不影响分享 */ }
  }
  return cv;
}

/** 台词拼成海报时的断行：**只按画面宽度自适应**，不再沿用剧本里的换行。
 *
 *  剧本里的 `\n` 是为了在游戏那个 500 多 px 宽的对话框里断行，拿到 1080 宽的海报上
 *  照着断开，一句话会被拆成两三行、图白白变高一截（用户 2026-11-14 反馈）。
 *  这里先把这些「排版用换行」合并掉：中日文直接接上；两侧都是拉丁字母/数字时
 *  补一个空格，避免 "Surrey" + "park" 粘成一个词。然后再逐字量宽断行。 */
function shareJoin(text) {
  return String(text || '').replace(/[ \t]*\n+[ \t]*/g, (m, off, all) => {
    const prev = all[off - 1] || '', next = all[off + m.length] || '';
    return (/[A-Za-z0-9,.;:!?'"]/.test(prev) && /[A-Za-z0-9]/.test(next)) ? ' ' : '';
  }).replace(/[ \t]{2,}/g, ' ');
}

/* ---- 台词排版：说话人**和台词同一行**（金色名字 + 全角空格 + 正文），逐字自适应换行 ----
 *  以前名字单独占一行，一句普通台词也要多花 32px，一屏拼下来白白高一截
 *  （用户 2026-11-14 反馈）。现在把名字当成行首的一段（金色、稍小），
 *  换行时一起参与量宽，读起来就像「时贞　「……」」。
 *  中日文没有空格可分，只能逐字量宽；返回的行是 [{s:run, gold:bool}] 片段。 */
function shareLineRuns(meas, who, text, maxW, fs, fsName, fam) {
  const toks = [];
  if (who) toks.push({ s: who, gold: true }, { s: '　', gold: true });
  toks.push({ s: shareJoin(text), gold: false });
  const fontOf = gold => (gold ? '600 ' + fsName : '400 ' + fs) + 'px ' + fam;
  const lines = [];
  let cur = [], curW = 0;
  toks.forEach(t => {
    meas.font = fontOf(t.gold);
    for (const ch of t.s) {
      const w = meas.measureText(ch).width;
      if (curW + w > maxW && cur.length) { lines.push(cur); cur = []; curW = 0; }
      const last = cur[cur.length - 1];
      if (last && last.gold === t.gold) last.s += ch;
      else cur.push({ s: ch, gold: t.gold });
      curW += w;
    }
  });
  if (cur.length) lines.push(cur);
  return lines;
}

/** 画一行（居中），金色名字与白色正文分段上色 */
function shareDrawLine(g, runs, cx, y, fs, fsName, fam) {
  const fontOf = gold => (gold ? '600 ' + fsName : '400 ' + fs) + 'px ' + fam;
  /* 必须显式设回左对齐：首句若走播放器样式，会把 ctx.textAlign 改成
     center/right（跟用户的文字对齐设置走），不还原的话后面每一行都会以
     "左边缘坐标"当中心画，整块台词往左挤在一起（2026-11-14 用户反馈的错乱）。 */
  g.textAlign = 'left';
  let w = 0;
  runs.forEach(r => { g.font = fontOf(r.gold); w += g.measureText(r.s).width; });
  let x = cx - w / 2;
  runs.forEach(r => {
    g.font = fontOf(r.gold);
    g.fillStyle = r.gold ? '#e0b566' : '#f2f5fb';
    g.fillText(r.s, x, y);
    x += g.measureText(r.s).width;
  });
}

/** 读播放器当前对话框的样式（用户在「设置」里调过的那套），单位都是舞台 px（1280 宽）。
 *  首句要按"播放时的样子"画进图里时用它，这样字体/字号/颜色/对齐/描边/对话框外观
 *  都跟用户屏幕上看到的一致，而不是海报自带的白字排版。 */
function shareMsgStyle() {
  const win = $('#msgWindow'), txt = $('#msgText'), stage = $('#stage');
  if (!win || !txt || !stage) return null;
  const cw = getComputedStyle(win), ct = getComputedStyle(txt);
  const nm = $('#msgName'), cn = nm ? getComputedStyle(nm) : null;
  const avEl = $('#msgAvatar'), avCs = avEl ? getComputedStyle(avEl) : null;
  const n = (v, d) => { const x = parseFloat(v); return isFinite(x) ? x : d; };
  return {
    mode: win.classList.contains('wb-bare') ? 'bare'
      : win.classList.contains('wb-soft') ? 'soft' : 'box',
    left: n(cw.left, 52), right: n(cw.right, 52), bottom: n(cw.bottom, 26),
    minH: n(cw.minHeight, 150),
    padX: n(cw.paddingLeft, 26), padTop: n(cw.paddingTop, 20),
    radius: n(cw.borderTopLeftRadius, 10),
    borderW: n(cw.borderTopWidth, 1), borderColor: cw.borderTopColor,
    bg: cw.backgroundColor,
    family: ct.fontFamily, weight: ct.fontWeight,
    size: n(ct.fontSize, 21), lineH: n(ct.lineHeight, 34),
    color: ct.color, align: ct.textAlign || 'left',
    stroke: n(getComputedStyle(stage).getPropertyValue('--msgStroke'), 1.2),
    /* 正文的水平位置 = #msgText 的 padding-left（设置里的「文字水平位置」） */
    textX: n(ct.paddingLeft, 0),
    nameColor: cn ? cn.color : '#ffe9b8',
    nameSize: cn ? n(cn.fontSize, 16.8) : 16.8,
    nameWeight: cn ? cn.fontWeight : 700,
    // 有背景渐变 = 游戏里那个金色名条；无框/无底衬模式下名字只剩金字
    namePill: !!(cn && cn.backgroundImage && cn.backgroundImage.indexOf('gradient') >= 0),
    // 名字的三档对齐（设置里的「话者名 → 对齐」）
    nameAlign: (nm && nm.classList.contains('align-center')) ? 'center'
      : (nm && nm.classList.contains('align-right')) ? 'right' : 'left',
    // 名条的左右/上下微调（设置 → 话者名），出图要跟着走
    nameX: Number(SET.nameX) || 0,
    nameY: Number(SET.nameY) || 0,
    // 话者头像：位置照 SET 算，外观（画框/底板/画框厚度）直接读播放器当前样式，
    // 这样换头像背景色、画框、形状之后分享图跟着变，不用再改一处硬编码。
    avShow: SET.avShow !== false,
    avPos: AV_POS_LIST.includes(SET.avPos) ? SET.avPos : 'box-tl',
    avShape: AV_SHAPE_LIST.includes(SET.avShape) ? SET.avShape : 'circle',
    avSize: n(getComputedStyle(stage).getPropertyValue('--avSize'), 96),
    avGap: n(SET.avGap, 2),
    avX: n(SET.avX, 0),
    avY: n(SET.avY, 0),
    avPlate: getComputedStyle(stage).getPropertyValue('--avPlate') || '#0b1220',
    avRingBg: avCs ? avCs.backgroundImage : '',
    avRingColor: (avCs && avCs.backgroundColor !== 'rgba(0, 0, 0, 0)')
      ? avCs.backgroundColor : '#c99b45',
    avRingNone: !!(avCs && avCs.backgroundImage === 'none'
      && avCs.backgroundColor === 'rgba(0, 0, 0, 0)'),
    avPad: avCs ? n(avCs.paddingTop, 2) : 2,
    avOfficial: !!(avEl && avEl.querySelector('.avImg')
      && avEl.querySelector('.avImg').classList.contains('avOfficial')),
  };
}

/** 纯文本按宽度断行。
 *  keepBreaks=true：播放器样式用 —— 台上 #msgText 是 white-space:pre-wrap，
 *    剧本里的换行必须原样保留（三行就是三行），空格也不能合并；
 *  keepBreaks=false：海报样式用 —— 沿用 shareJoin 把"排版用换行"合并掉。 */
function shareWrapPlain(meas, text, maxW, font, keepBreaks) {
  meas.font = font;
  const src = keepBreaks
    ? String(text == null ? '' : text).replace(/\r\n?/g, '\n')
    : shareJoin(text);
  const out = [];
  let cur = '';
  for (const ch of src) {
    if (keepBreaks && ch === '\n') { out.push(cur); cur = ''; continue; }
    if (cur && meas.measureText(cur + ch).width > maxW) { out.push(cur); cur = ch; }
    else cur += ch;
  }
  out.push(cur);
  return out.length ? out : [''];
}

function shareRoundRect(g, x, y, w, h, r) {
  const rr = Math.min(r, w / 2, h / 2);
  g.beginPath();
  g.moveTo(x + rr, y);
  g.arcTo(x + w, y, x + w, y + h, rr);
  g.arcTo(x + w, y + h, x, y + h, rr);
  g.arcTo(x, y + h, x, y, rr);
  g.arcTo(x, y, x + w, y, rr);
  g.closePath();
}

/** CSS 里 avatar 的底板 / 画框都可能是渐变串（--avPlate 或 background-image），
 *  canvas 不认 CSS 字符串，这里抽颜色转成 canvas 渐变；纯色就直接返回。 */
function sharePaintOf(g, css, fallback, x, y, w, h) {
  const v = String(css || '').trim();
  const m = /linear-gradient\((.*)\)/.exec(v);
  if (m) {
    const colors = m[1].match(/rgba?\([^)]*\)|#[0-9a-fA-F]{3,8}/g);
    if (colors && colors.length) {
      const grd = g.createLinearGradient(x, y, x + w, y + h);
      colors.forEach((c, i) => grd.addColorStop(colors.length === 1 ? 0 : i / (colors.length - 1), c));
      return grd;
    }
  }
  return /^(rgb|#)/.test(v) ? v : fallback;
}

/** 分享图里画头像：画框 / 底板 / 官方头像外扩全部照播放器那套属性来，
 *  只有位置仍由调用方按设置算好。 */
function shareDrawAvatar(g, im, ax, ay, size, st, scale) {
  if (!im || !size) return;
  const k = scale;
  const pad = (st.avPad || 0) * k;
  const shape = st.avShape;
  const radius = shape === 'rounded' ? size * .2 : shape === 'square' ? 2 * k : size / 2;
  const shapePath = (x, y, w, h, r) => {
    if (shape === 'circle') {
      g.beginPath(); g.arc(x + w / 2, y + h / 2, w / 2, 0, Math.PI * 2);
    } else shareRoundRect(g, x, y, w, h, r);
  };
  // 外圈画框（「无描边」模式没有这一层）
  if (!st.avRingNone) {
    g.save();
    g.shadowColor = 'rgba(0,0,0,.62)'; g.shadowBlur = 18 * k; g.shadowOffsetY = 6 * k;
    shapePath(ax, ay, size, size, radius);
    g.fillStyle = sharePaintOf(g, st.avRingBg, st.avRingColor || '#c99b45',
      ax, ay, size, size);
    g.fill();
    g.restore();
  }
  // 内框：底板颜色（跟随播放器的头像背景色）+ 图片
  const ix = ax + pad, iy = ay + pad, iw = Math.max(0, size - pad * 2);
  if (iw <= 0) return;
  const ir = Math.max(0, radius - pad);
  g.save();
  shapePath(ix, iy, iw, iw, ir);
  g.clip();
  g.fillStyle = sharePaintOf(g, st.avPlate, '#0b1220', ix, iy, iw, iw);
  g.fillRect(ix, iy, iw, iw);
  const official = (im.dataset && im.dataset.escaOfficial != null)
    ? im.dataset.escaOfficial === '1' : !!st.avOfficial;
  const iw0 = im.naturalWidth, ih0 = im.naturalHeight;
  if (iw0 && ih0) {
    const s = Math.max(iw / iw0, iw / ih0) * (official ? 1.125 : 1);
    const dw = iw0 * s, dh = ih0 * s;
    g.drawImage(im, ix + (iw - dw) / 2, iy + (iw - dh) / 2, dw, dh);
  }
  g.restore();
  // CSS #msgAvatar::after 的斜向高光
  g.save();
  shapePath(ix, iy, iw, iw, ir);
  g.clip();
  const hl = g.createLinearGradient(ix, iy, ix + iw, iy + iw);
  hl.addColorStop(0, 'rgba(255,255,255,.16)');
  hl.addColorStop(.36, 'rgba(255,255,255,0)');
  hl.addColorStop(1, 'rgba(0,0,0,.12)');
  g.fillStyle = hl;
  g.fillRect(ix, iy, iw, iw);
  g.restore();
}

/** 把一句话画成「播放器里的对话框」（尺寸/位置/字体都按用户设置等比映射到图片上） */
function shareDrawPlayerMsg(g, W, imgH, st, who, text, scale, avImg) {
  const k = scale;                                   // 1280 舞台 → 图片宽
  const boxX = st.left * k;
  const boxW = W - (st.left + st.right) * k;
  const padX = st.padX * k, padTop = st.padTop * k;
  const fs = st.size * k, lh = st.lineH * k;
  const font = st.weight + ' ' + fs.toFixed(1) + 'px ' + st.family;
  const meas = document.createElement('canvas').getContext('2d');
  /* 折行宽度要扣掉「文字水平位置」（= #msgText 的 padding-left），
     否则导出的首句会比屏幕上多挤进几个字。 */
  const textX = (st.textX || 0) * k;
  /* 播放器样式不能合并剧本换行：屏幕上 pre-wrap 显示三行，这里也得是三行 */
  const lines = shareWrapPlain(meas, text, Math.max(40 * k, boxW - padX * 2 - textX), font, true);
  const textH = lines.length * lh;
  const boxH = Math.max(st.minH * k, textH + padTop + Math.round(18 * k));
  const boxY = imgH - st.bottom * k - boxH;

  // 对话框底色：有框模式画面板，无框模式只垫一层柔光（跟 CSS 的 wb-soft 一致）
  if (st.mode === 'box') {
    g.save();
    shareRoundRect(g, boxX, boxY, boxW, boxH, st.radius * k);
    g.fillStyle = st.bg;
    g.fill();
    if (st.borderW > 0) {
      g.lineWidth = Math.max(1, st.borderW * k);
      g.strokeStyle = st.borderColor;
      g.stroke();
    }
    g.restore();
  } else if (st.mode === 'soft') {
    const cx = boxX + boxW / 2, cy = boxY + boxH / 2;
    const rad = Math.max(boxW, boxH) * 0.62;
    const rg = g.createRadialGradient(cx, cy, rad * 0.25, cx, cy, rad);
    rg.addColorStop(0, 'rgba(0,0,0,.58)');
    rg.addColorStop(0.62, 'rgba(0,0,0,.42)');
    rg.addColorStop(1, 'rgba(0,0,0,0)');
    g.fillStyle = rg;
    g.fillRect(boxX - padX, boxY - padTop * 2, boxW + padX * 2, boxH + padTop * 4);
  }

  // 正文
  const tx = st.align === 'center' ? boxX + boxW / 2
    : st.align === 'right' ? boxX + boxW - padX : boxX + padX;
  g.textAlign = st.align === 'center' ? 'center' : st.align === 'right' ? 'right' : 'left';
  g.textBaseline = 'middle';
  /* 跟 CSS 的 padding-left 同口径：左对齐整体右移 textX；居中只移一半
     （宽度少了一段，中心跟着走一半）；右对齐不动。 */
  const shift = st.align === 'center' ? textX / 2 : st.align === 'right' ? 0 : textX;
  lines.forEach((t, i) => {
    const y = boxY + padTop + i * lh + lh / 2;
    if (st.stroke > 0.15) {
      g.font = font;
      g.lineWidth = Math.max(1, st.stroke * 2 * k);
      g.lineJoin = 'round';
      g.miterLimit = 2;
      g.strokeStyle = 'rgba(0,0,0,.9)';
      g.strokeText(t, tx + shift, y);
    }
    g.font = font;
    g.fillStyle = st.color;
    g.fillText(t, tx + shift, y);
  });

  // 说话人：有金名条就画名条（游戏原样），无框模式只画金字
  if (who) {
    const nfs = st.nameSize * k;
    const font2 = st.nameWeight + ' ' + nfs.toFixed(1) + 'px ' + st.family;
    g.font = font2;
    g.textAlign = 'left';
    g.textBaseline = 'middle';
    /* CSS 的 #msgName 有 letter-spacing:1px：有 letterSpacing 就交给 canvas，
       没有就手算补宽，不然名条会比台上的窄一截，右对齐时整体偏位。 */
    const hasLS = 'letterSpacing' in g;
    if (hasLS) g.letterSpacing = (1 * k) + 'px';
    const nw = g.measureText(who).width + (hasLS ? 0 : who.length * k);
    const padN = 16 * k, pillH = nfs * 1.2 + 4 * k;   // CSS: font-size + 上下各 2px padding
    const pillW = nw + padN * 2;
    /* 名条盒的位置照 placeMsgName() 的口径来：
       名条挂在**框的内缘**（含 1px 边框）、top 是 -15 + nameY，基准 22px 加 nameX，
       三档对齐按框的 padding box 宽度算，最后跟播放器一样夹在画面内。
       旧代码把 ny 当成名条中心又多减了半个名条高，所以整块往上偏了近一个名条。 */
    const bw = boxW - st.borderW * k * 2;
    const bx = boxX + st.borderW * k, by = boxY + st.borderW * k;
    const base = st.nameAlign === 'center' ? (bw - pillW) / 2
      : st.nameAlign === 'right' ? bw - 22 * k - pillW : 22 * k;
    const clampV = (v, lo, hi) => v < lo ? lo : (v > hi ? hi : v);
    const nx = clampV(bx + base + (st.nameX || 0) * k, 4 * k, W - 4 * k - pillW);
    const ny = clampV(by - 15 * k + (st.nameY || 0) * k, 4 * k, imgH - 4 * k - pillH);
    const nyMid = ny + pillH / 2;
    // 头像先画在名条下层（播放器里 #msgAvatar 的 z-index 也比 #msgName 低）
    if (avImg && st.avShow) {
      const avS = Math.max(20, Math.min(140, st.avSize || 96)) * k;
      const gap = (st.avGap || 0) * k;
      let ax = 0, ay = 0;
      if (st.avPos.indexOf('box-') === 0) {
        /* 框角：头像**中心**对准对话框的角（跟 avPlace() 同口径） */
        ax = (st.avPos === 'box-tl' || st.avPos === 'box-bl') ? boxX - avS / 2 : boxX + boxW - avS / 2;
        ay = (st.avPos === 'box-tl' || st.avPos === 'box-tr') ? boxY - avS / 2 : boxY + boxH - avS / 2;
      } else {
        ax = st.avPos === 'right' ? nx + pillW + gap : nx - avS - gap;
        ay = nyMid - avS / 2;
      }
      shareDrawAvatar(g, avImg, ax + st.avX * k, ay + st.avY * k, avS, st, k);
    }
    if (st.namePill) {
      const grd = g.createLinearGradient(0, ny, 0, ny + pillH);
      grd.addColorStop(0, '#f0d090');
      grd.addColorStop(1, '#c99b45');
      shareRoundRect(g, nx, ny, pillW, pillH, 5 * k);
      g.fillStyle = grd;
      g.fill();
      g.fillStyle = '#1a1206';
    } else {
      g.lineWidth = Math.max(1, (st.stroke + 1) * 2 * k);
      g.lineJoin = 'round';
      g.strokeStyle = 'rgba(0,0,0,.92)';
      g.strokeText(who, nx + padN, nyMid);
      g.fillStyle = st.nameColor;
    }
    g.fillText(who, nx + padN, nyMid);
    if (hasLS) g.letterSpacing = '0px';
  }
}

/** 画面 + 台词 → 成品长图（picks 是 ST.allLines 的下标，已按顺序排好）
 *
 *  版式按「观看页面本来的样子」来（用户 2026-11-14 要求）：
 *    第一句压在**图片底部**（就是游戏里对话框所在的位置，垫一层需要的暗角），
 *    其余句子接在图片下方，最后一行是剧名 · 第 N/M 段。
 *  ownStyle = true 时首句直接按播放器的对话框样式画（字体/颜色/对话框外观都是用户设置），
 *  false 用海报自带的白字排版。
 *  W 可传 720（游戏原生分辨率那档），所有尺寸按 1080 基准等比缩放，
 *  版式完全一样、只是整张图小一圈。 */
function shareCompose(shot, picks, W, ownStyle, fsBase, avImg) {
  W = W || SHARE_W;
  const k = W / SHARE_DESIGN;            // 设计基准 1080 → 目标宽（1920 / 1280）
  const imgH = Math.round(W * 9 / 16);
  const pad = Math.round(48 * k);
  /* 间距口径（用户 2026-11-14 指定，以**字号**为单位）：
     · 行间距 = 0.5 字号 → 行高 = 1.5 字号
     · 相邻两句台词之间 = 1.0 字号（即比行间距再多 0.5 字号）
     字号本身可由弹窗里的「字号」下拉调（海报样式下才生效，默认 30）。 */
  const fsBasePx = Math.max(14, Math.min(60, Number(fsBase) || 30));
  const fsTxt = Math.round(fsBasePx * k), fsName = Math.round(fsTxt * 0.83);
  const lhTxt = Math.round(fsTxt * 1.5);          // 行高
  const gapBlock = Math.round(fsTxt * 0.5);       // 句间比行间多出来的部分
  /* 首句（图内）→ 第二句（图下）要"看起来"是 1.0 字号：行框本身已经带了
     (行高 - 字号)/2 的上下留白，这里只补剩下的那一段，一半放在图片里、一半放图片外。 */
  const leadHalf = Math.max(0, Math.round((lhTxt - fsTxt) / 2));
  const edgeGap = Math.max(6, fsTxt - leadHalf * 2);
  const restTopGap = Math.round(edgeGap * 0.6);
  const headBottom = edgeGap - restTopGap;
  const fam = getComputedStyle($('#msgText')).fontFamily || 'sans-serif';
  const meas = document.createElement('canvas').getContext('2d');
  const maxW = W - pad * 2;

  const blocks = [], src = [];
  picks.forEach(gi => {
    const l = ST.allLines[gi];
    if (!l || !String(l.text || '').trim()) return;
    src.push(l);
    blocks.push(shareLineRuns(meas, l.who || '', l.text, maxW, fsTxt, fsName, fam));
  });
  if (!blocks.length) return null;

  const rest = blocks.slice(1);
  let textH = 0;
  rest.forEach((lines, i) => {
    if (i) textH += gapBlock;
    textH += lines.length * lhTxt;
  });
  const footH = Math.round(82 * k);
  const H = imgH + (rest.length ? restTopGap + textH : 0) + footH;

  const cv = document.createElement('canvas');
  cv.width = W; cv.height = H;
  const g = cv.getContext('2d');
  g.fillStyle = '#0a0d14';
  g.fillRect(0, 0, W, H);
  g.drawImage(shot, 0, 0, W, imgH);

  g.textAlign = 'left';
  g.textBaseline = 'middle';

  // 图与文字区的收边渐变先画：首句若走播放器样式（对话框），不能被这层压暗
  if (rest.length) {
    const fadeH = Math.round(imgH * 0.14);
    const grd = g.createLinearGradient(0, imgH - fadeH, 0, imgH + 4);
    grd.addColorStop(0, 'rgba(10,13,20,0)');
    grd.addColorStop(1, 'rgba(10,13,20,1)');
    g.fillStyle = grd;
    g.fillRect(0, imgH - fadeH, W, fadeH + 4);
  }

  /* 第一句压在图片底部：
     · ownStyle → 直接照舞台上的对话框重画（字体/字号/颜色/对齐/描边/面板都是用户设置）
     · 否则 → 海报自带的白字排版 + 暗角 */
  const st = ownStyle ? shareMsgStyle() : null;
  if (st) {
    shareDrawPlayerMsg(g, W, imgH, st, src[0].who || '', src[0].text || '', W / 1280, avImg);
  } else {
    const head = blocks[0];
    const headH = head.length * lhTxt;
    const headTop = imgH - headBottom - headH;
    const scrTop = Math.max(0, headTop - Math.round(60 * k));
    const scr = g.createLinearGradient(0, scrTop, 0, imgH);
    scr.addColorStop(0, 'rgba(10,13,20,0)');
    scr.addColorStop(0.55, 'rgba(10,13,20,.72)');
    scr.addColorStop(1, 'rgba(10,13,20,.95)');
    g.fillStyle = scr;
    g.fillRect(0, scrTop, W, imgH - scrTop);
    let y = headTop;
    head.forEach(runs => {
      shareDrawLine(g, runs, W / 2, y + lhTxt / 2, fsTxt, fsName, fam);
      y += lhTxt;
    });
  }

  if (rest.length) {
    /* 金色分隔短线去掉了：首句→第二句只剩 1.0 字号的间距，中间塞一条线太挤，
       图片下沿本身已经把两块分开了。 */
    let yy = imgH + restTopGap;
    rest.forEach((lines, i) => {
      if (i) yy += gapBlock;
      lines.forEach(runs => {
        shareDrawLine(g, runs, W / 2, yy + lhTxt / 2, fsTxt, fsName, fam);
        yy += lhTxt;
      });
    });
  }

  const total = (S.data && S.data.parts.length) || 1;
  g.font = '400 ' + Math.max(13, Math.round(19 * k)) + 'px ' + fam;
  g.fillStyle = '#6b7488';
  g.textAlign = 'center';
  g.fillText(shareStoryTitle() + ' · 第 ' + (ST.part + 1) + '/' + total + ' 段',
    W / 2, H - Math.round(44 * k));
  return cv;
}

/* 分享出图的统一格式：保存和复制都按 WebP 编（2026-12-02 用户要求统一）。
   剪贴板那一侧浏览器可能只认 PNG，见 q('#shCopy') 里的降级处理。 */
const SHARE_MIME = 'image/webp';
const SHARE_QUALITY = 0.90;

/** canvas → Blob（**同步**）。
 *
 *  不用 canvas.toBlob：它是异步编码，个别环境（无头 Edge、部分老 WebView）编
 *  大画布时回调根本不触发 —— 用户点「保存图片」就毫无反应。toDataURL 是同步的，
 *  拿到 base64 再自己解成 Uint8Array，任何环境都一样可靠。
 *  体积上略微多占一份 base64 字符串（约 1.4 倍），1080 宽的图完全可以接受。 */
function shareCanvasBlob(cv, type, quality) {
  let url = '';
  try { url = cv.toDataURL(type, quality); } catch (e) { return null; }
  const m = /^data:([^;,]+)[^,]*,(.*)$/.exec(url);
  if (!m) return null;
  let bin = '';
  try { bin = atob(m[2]); } catch (e) { return null; }
  const buf = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i);
  return new Blob([buf], { type: m[1] });
}

/** 分享长图里的头像：按话者原名解析一次，图片加载好后再重画预览。
 *  raw 是剧本里的日文原名（显示名 who 可能是译文，映射表认不出来）。 */
const SHARE_AV_IMG = new Map();
function shareAvatarImg(who, onReady, raw) {
  const keyName = raw || who;
  if (!keyName) return null;
  const id = avResolve(keyName);
  if (id == null) return null;
  if (SHARE_AV_IMG.has(id)) return SHARE_AV_IMG.get(id);
  const cands = avatarCands(id);
  if (!cands.length) { SHARE_AV_IMG.set(id, null); return null; }
  const im = new Image();
  // 官方 d/b/n/e 头像四周有透明留白，出图要跟播放器一样按 1.125 外扩再裁
  im.dataset.escaOfficial = /^[dbne]\d+$/i.test(String(id)) ? '1' : '0';
  SHARE_AV_IMG.set(id, null);
  let i = 0;
  const next = () => {
    if (i >= cands.length) { SHARE_AV_IMG.set(id, null); return; }
    im.src = cands[i++];
  };
  im.onload = () => {
    SHARE_AV_IMG.set(id, im);
    if (onReady) onReady();
  };
  im.onerror = next;
  next();
  return null;
}

/** 打开分享弹窗：左边是成品预览，右边勾台词 */
function openShare() {
  if (!ST.allLines || !ST.allLines.length) {
    toast('先在左侧选一部剧情、播到有台词的画面再分享');
    return;
  }
  // 暂停：选台词期间画面不能再变，否则预览和画面就对不上了
  // （不自动恢复播放 ——「自动」开关必须由用户自己决定）
  if (ST.running) { pausePlayback(); setPlayBtn(false); }
  const shot = shareStageShot();
  if (!shot) { toast('画面还没准备好，先播放一下再分享'); return; }

  const lines = ST.allLines;
  const sel = new Set();
  /* 默认选中**当前屏幕上这一句**开头，再顺延 3 句（用户 2026-11-14 反馈：
     以前是往前摘 4 句，图里那句跟播放器正在显示的对不上）。
     画面（截图）是当前这一句的，所以图里叠的也必须是同一句。 */
  const cur = (ST.curLine >= 0 && ST.curLine < lines.length) ? ST.curLine : 0;
  for (let i = cur; i < Math.min(lines.length, cur + 4); i++) sel.add(i);

  const mask = document.createElement('div');
  mask.id = 'shareMask';
  mask.innerHTML =
    '<div id="shareBox">' +
      '<div class="shHead"><span class="shT">分享这一段</span>' +
        '<span class="shS">' + esc(shareStoryTitle()) + '</span>' +
        '<button class="shX" title="关闭">✕</button></div>' +
      '<div class="shBody">' +
        '<div class="shPrev" id="shPrev"></div>' +
        '<div class="shPick">' +
          '<div class="shTools"><button data-act="all">全选</button>' +
            '<button data-act="none">全不选</button>' +
            '<button data-act="cur">只要当前句</button>' +
            '<span class="shCnt"></span>' +
            '</div>' +
          '<div class="shList" id="shList"></div>' +
        '</div>' +
      '</div>' +
      '<div class="shFoot"><span class="tip">勾选要放进图里的台词（最多 '
        + SHARE_MAX_PICK + ' 句）</span><span class="sp"></span>' +
        /* 图里那一句的画法（跟分辨率并排，别藏在右上角工具行里）：
           播放器样式 = 完全照「设置」里的字体/字号/颜色/对齐/描边/对话框外观；
           海报样式 = 用分享图自带的白字排版。 */
        '<label class="shFmt" title="海报样式（默认）：用分享图自带的白字排版；'
          + '播放器样式：完全照你在「设置」里调的字体、字号、颜色、对齐和对话框外观来画那一句">'
          + '首句 <select id="shOwn">'
          + '<option value="0">海报样式</option>'
          + '<option value="1">播放器样式</option></select></label>' +
        /* 海报样式下的台词字号（选「播放器样式」时字号跟播放器设置走，这里会置灰）。
           选项直接标数字：这是设计基准 1080 宽下的像素数，出图时按分辨率等比缩放。 */
        '<label class="shFmt" title="海报样式下的台词字号（1080 宽基准的像素）；'
          + '选「播放器样式」时字号跟你在设置里调的一致，这一项会变灰">'
          + '字号 <select id="shFs">'
          + '<option value="20">20</option>'
          + '<option value="24" selected>24</option>'
          + '<option value="28">28</option>'
          + '<option value="32">32</option>'
          + '<option value="36">36</option>'
          + '<option value="40">40</option></select></label>' +
        /* 只出 JPG：分享用图，越轻便越好（用户 2026-11-14 明确不要无损选项）。
           分辨率按行规说：1080p = 1920×1080（默认），720p = 1280×720（游戏原生）。 */
        '<label class="shFmt" title="1080p（1920×1080）：默认，聊天里点开也清楚；'
          + '720p（1280×720）：游戏原生分辨率，体积更小">分辨率 <select id="shSize">'
          + '<option value="1920">1080p · 1920×1080</option>'
          + '<option value="1280">720p · 1280×720</option></select></label>' +
        /* 关闭只在右上角保留一个 ✕（用户 2026-11-14 要求：底部不再重复） */
        '<button id="shSave">保存图片</button>' +
        '<button id="shCopy" class="primary">复制图片</button></div>' +
    '</div>';
  document.body.appendChild(mask);
  const q = s => mask.querySelector(s);

  q('#shList').innerHTML = lines.map((l, i) =>
    '<label class="shRow' + (sel.has(i) ? ' on' : '') + (i === ST.curLine ? ' cur' : '')
      + '" data-gi="' + i + '">'
      + '<input type="checkbox" data-gi="' + i + '"' + (sel.has(i) ? ' checked' : '') + '>'
      + '<span class="who">' + esc(l.who || '旁白') + '</span>'
      + '<span class="txt">' + esc(l.text || '') + '</span></label>').join('');

  let out = null;
  let outW = SHARE_W;                    // 默认 1080p（1920 宽），可切 720p（1280 宽）

  /* 首句画法 / 字号 / 分辨率都记进用户配置（UD 的 ui 区，跟语言、筛选同一套同步机制），
     下次打开弹窗直接复用，不用每次重选（用户 2026-11-14 要求）。 */
  const FS_OPTS = ['20', '24', '28', '32', '36', '40'];
  function prefGet(k, def) {
    return (window.UD && UD.prefValue) ? UD.prefValue('ui', k, def) : def;
  }
  function prefSet(k, v) {
    if (window.UD && UD.syncPref) UD.syncPref('ui', k, v);
  }
  if (q('#shOwn')) q('#shOwn').value = String(prefGet('shareOwn', '0')) === '1' ? '1' : '0';
  if (q('#shFs')) {
    const fs0 = String(prefGet('shareFs', '24'));
    q('#shFs').value = FS_OPTS.indexOf(fs0) >= 0 ? fs0 : '24';
  }
  if (q('#shSize')) {
    const res0 = String(prefGet('shareRes', '1920'));
    q('#shSize').value = res0 === '1280' ? '1280' : '1920';
    outW = q('#shSize').value === '1280' ? 1280 : SHARE_W;
  }

  function paint() {
    const picks = Array.from(sel).sort((a, b) => a - b);
    const cnt = q('.shCnt');
    if (cnt) cnt.textContent = picks.length ? '已选 ' + picks.length + ' 句' : '还没选台词';
    const holder = q('#shPrev');
    out = null;
    if (!picks.length) {
      holder.innerHTML = '<div class="shEmpty">勾一句台词，这里立刻出现成品</div>';
      return;
    }
    const own = q('#shOwn') ? q('#shOwn').value === '1' : false;   // 默认海报样式
    const fsBase = q('#shFs') ? +q('#shFs').value : 24;
    const first = lines[picks[0]] || {};
    /* 头像：当前句直接复用屏幕上那张（连解析结果都和播放器一致，不会画出别人），
       别的句子才按剧本原名现解析；关掉头像功能时两张都不取。 */
    let avImg = null;
    if (own && SET.avShow !== false) {
      const domAv = $('#msgAvatar .avImg');
      if (picks[0] === ST.curLine && ST.curAvatarId != null
          && domAv && domAv.classList.contains('ready') && domAv.naturalWidth) {
        avImg = domAv;
      } else {
        avImg = shareAvatarImg(first.who || '', paint, first.raw || '');
      }
    }
    const cv = shareCompose(shot, picks, outW, own, fsBase, avImg);
    if (!cv) {
      holder.innerHTML = '<div class="shEmpty">这几句拼不出来，换几句试试</div>';
      return;
    }
    out = cv;
    holder.innerHTML = '';
    holder.appendChild(cv);
  }
  paint();

  const list = q('#shList');
  const curRow = list.querySelector('.shRow.cur');
  if (curRow) curRow.scrollIntoView({ block: 'center' });

  // 勾选：全表只有一个监听（1000+ 行的列表不逐行绑定）
  list.addEventListener('change', e => {
    const cb = e.target;
    if (!cb || cb.type !== 'checkbox') return;
    const gi = +cb.dataset.gi;
    if (cb.checked) {
      if (sel.size >= SHARE_MAX_PICK) {
        cb.checked = false;
        toast('一次最多选 ' + SHARE_MAX_PICK + ' 句，再多一张图就排不下了');
        return;
      }
      sel.add(gi);
    } else sel.delete(gi);
    const row = cb.closest('.shRow');
    if (row) row.classList.toggle('on', cb.checked);
    paint();
  });
  q('.shTools').addEventListener('click', e => {
    const b = e.target.closest('button');
    if (!b) return;
    const act = b.dataset.act;
    sel.clear();
    if (act === 'all') {
      // 全选只取前 SHARE_MAX_PICK 句：否则 canvas 高度会到几万像素，直接画不出来
      for (let i = 0; i < Math.min(SHARE_MAX_PICK, lines.length); i++) sel.add(i);
      if (lines.length > SHARE_MAX_PICK) {
        toast('一张图最多排 ' + SHARE_MAX_PICK + ' 句：已选前 ' + SHARE_MAX_PICK + ' 句');
      }
    } else if (act === 'cur') {
      if (cur >= 0) sel.add(cur);
    }
    list.querySelectorAll('.shRow').forEach(row => {
      const on = sel.has(+row.dataset.gi);
      row.classList.toggle('on', on);
      const cb = row.querySelector('input');
      if (cb) cb.checked = on;
    });
    paint();
  });
  function close() { mask.remove(); }
  mask.addEventListener('click', e => { if (e.target === mask) close(); });
  q('.shX').onclick = close;
  // 分辨率切换：720p = 1280×720（游戏原生），1080p = 1920×1080（默认）
  q('#shSize').onchange = e => {
    const w = parseInt(e.target.value, 10);
    outW = w === 1280 ? 1280 : SHARE_W;
    prefSet('shareRes', String(outW));
    paint();
  };
  // 首句画法切换（播放器样式 ↔ 海报样式）：播放器样式下字号由「设置」决定，字号项置灰
  function syncFsEnabled() {
    const fsSel = q('#shFs');
    if (!fsSel || !q('#shOwn')) return;
    const ownStyle = q('#shOwn').value === '1';
    fsSel.disabled = ownStyle;
    fsSel.parentNode.title = ownStyle
      ? '当前是「播放器样式」：字号跟你在「设置」里调的一致'
      : '海报样式下的台词字号（1080 宽基准，出图时按分辨率等比缩放）';
  }
  if (q('#shOwn')) {
    q('#shOwn').onchange = () => {
      prefSet('shareOwn', q('#shOwn').value);
      syncFsEnabled();
      paint();
    };
    syncFsEnabled();
  }
  if (q('#shFs')) {
    q('#shFs').onchange = () => { prefSet('shareFs', q('#shFs').value); paint(); };
  }
  const sizeText = n => n > 1048576 ? (n / 1048576).toFixed(1) + ' MB'
    : Math.max(1, Math.round(n / 1024)) + ' KB';
  function shareName(ext) {
    return ('超昂大战_' + shareStoryTitle() + '_第' + (ST.part + 1) + '段.' + ext)
      .replace(/[\\/:*?"<>|]/g, '_');
  }
  /* 出图编码：WebP 优先（分享用图越轻越好，用户明确不要无损选项，0.90 质量
     下文字边缘看不出压缩痕）；浏览器不认 WebP 就改编一份 JPG（同图 PNG 是
     JPG 的 2~3 倍，用户不要），JPG 也不认（几乎不存在）才留 PNG。
     扩展名一律跟 blob.type 走，不按"我以为编出来是什么"写。 */
  function encodeOut() {
    let blob = shareCanvasBlob(out, SHARE_MIME, SHARE_QUALITY);
    if (blob && !/webp/.test(blob.type)) {
      const jpg = shareCanvasBlob(out, 'image/jpeg', SHARE_QUALITY);
      if (jpg && /jpe?g/.test(jpg.type)) blob = jpg;
    }
    if (!blob) return null;
    const ext = /webp/.test(blob.type) ? 'webp'
      : (/jpe?g/.test(blob.type) ? 'jpg' : 'png');
    return { blob: blob, name: shareName(ext) };
  }
  function downloadBlob(blob, name) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
    toast('已保存：' + name + '（' + sizeText(blob.size) + '）');
  }
  /* 保存：直接落地成文件（正常情况下是 .webp）。 */
  function saveImage() {
    const o = encodeOut();
    if (!o) { toast('导出失败：这个浏览器不支持导出图片'); return false; }
    downloadBlob(o.blob, o.name);
    return true;
  }
  q('#shSave').onclick = () => {
    if (!out) { toast('先勾选要放进图里的台词'); return; }
    saveImage();
  };
  /* 复制：分享时最顺手的一步（发微信/QQ 直接 Ctrl+V）。
     首选让**本机后端**把图当**文件**放进 Windows 剪贴板（CF_HDROP，
     server/clipfile.py）——和资源管理器 Ctrl+C 一个表示，粘到 QQ/微信里
     聊天软件认得出是 webp 就直接显示成图片（不是附件），资源管理器/上传框
     拿到的也是原样的 .webp 文件。浏览器自己做不到：Async Clipboard 只放行
     image/png，网页也没有"写文件到剪贴板"的 API。
     后端用不了（手机/局域网打开、非 Windows、服务停了）时退回浏览器
     ClipboardItem：能写 WebP 就写 WebP，否则 PNG；再不行才退回下载。 */
  q('#shCopy').onclick = () => {
    if (!out) { toast('先勾选要放进图里的台词'); return; }
    const ok = () => {
      /* 成功反馈直接写在按钮上（用户 2026-11-14 要求）：
         按钮变成绿色的「✓ 图片复制成功」，5 秒后自动改回「复制图片」。 */
      const btn = q('#shCopy');
      if (!btn) { toast('图片复制成功'); return; }
      btn.classList.add('ok');
      btn.textContent = '✓ 图片复制成功';
      clearTimeout(btn._okT);
      btn._okT = setTimeout(() => {
        btn.classList.remove('ok');
        btn.textContent = '复制图片';
      }, 5000);
    };
    const fallback = () => {
      toast('这个浏览器不允许直接复制图片，已改为下载');
      saveImage();
    };
    const viaServer = () => {
      const o = encodeOut();
      if (!o) return Promise.reject(new Error('encode'));
      const url = '/api/share/copy?name=' + encodeURIComponent(o.name);
      const send = () => fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': o.blob.type },
        body: o.blob
      }).then(res => {
        if (!res.ok) throw new Error('http ' + res.status);
        return res.json();
      });
      /* 第一次点常常拿到的是一条被服务端关掉的 keep-alive 连接（浏览器要写到
         一半才发现），表现就是"点了没反应"。这种网络层失败重试一次就好；
         HTTP 4xx/5xx 是业务错误，不重试。 */
      return send().catch(err => {
        if (String(err && err.message).indexOf('http ') === 0) throw err;
        return new Promise(r => setTimeout(r, 120)).then(send);
      });
    };
    const viaBrowser = () => {
      if (!navigator.clipboard || !window.ClipboardItem) {
        return Promise.reject(new Error('no-clipboard'));
      }
      const webpOk = typeof ClipboardItem.supports === 'function'
        && ClipboardItem.supports(SHARE_MIME);
      const put = (mime, q2) => {
        const blob = shareCanvasBlob(out, mime, q2);
        if (!blob) return Promise.reject(new Error('encode'));
        return navigator.clipboard.write([new ClipboardItem({ [mime]: blob })]);
      };
      return put(webpOk ? SHARE_MIME : 'image/png', webpOk ? SHARE_QUALITY : undefined)
        .catch(() => {
          // 声明支持却写失败（老版本 / 权限怪癖）：换 PNG 再试一次
          if (webpOk) return put('image/png');
          throw new Error('clipboard');
        });
    };
    /* 页面不是从本机地址打开时（手机扫码进来），后端在 PC 上，写进 PC 的
       剪贴板对当前用户没意义 —— 直接走浏览器剪贴板，省一次注定被拒的请求。 */
    const localPage = /^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname);
    (localPage ? viaServer() : Promise.reject(new Error('remote')))
      .then(ok)
      .catch(() => viaBrowser().then(ok).catch(fallback));
  };
}
if ($('#btnShare')) $('#btnShare').onclick = () => openShare();

/* ================= 事件 ================= */
$('#btnPlay').onclick = () => {
  /* 手动模式：主按钮、点画面、空格/P 全是「下一句」，
     不会从这里把连续播放重新打开（用户 2026-11-10 明确的 AUTO 语义）。 */
  if (!ST.auto) { nextLine(); return; }
  if (ST.running) {
    pausePlayback();               // 暂停不销毁 BGM/循环音效
    setPlayBtn(false);
    return;
  }
  resumeAudio();
  // 继续：若已播到某句，从该句重建画面后接着播；否则从指令指针继续
  if (ST.curMsgIdx != null && ST.curMsgIdx < ST.methods.length) {
    seekTo(ST.curMsgIdx, { forceResume: true });
  } else if (ST.idx > 0 && ST.idx < ST.methods.length) {
    ST.running = true;
    setPlayBtn(true);
    continueLoop();
  } else {
    playPart(ST.part);
  }
};
// 重播 = 从这一段开头播（noResume：不能又跳回"上次看到的那一句"）
$('#btnRestart').onclick = () => { playPart(ST.part, { noResume: true }); };
$('#btnNext').onclick = () => {
  const n = ((ST.part || 0) + 1) % (S.data?.parts.length || 1);
  playPart(n, { noResume: true });
};
/* ================= 舞台点按 / 手势 =================
 * 桌面（有鼠标）：点画面还是暂停/继续，和以前一样 —— 鼠标用户已经习惯了。
 * 触屏 + 全屏：单击 / 双击 / 长按 / 左右滑动 全部可在「设置 → 播放/手势」改。
 *   默认单击 = 下一句（galgame 习惯，一点就翻页）；想先看工具栏再翻句的用户
 *   可以改成「弹出工具栏」，双击的「暂停/继续」也会把工具栏一起弹出来。
 * 单击是**立刻执行**、不延迟等双击：galgame 是连点推进，等 200ms 会明显发涩；
 * 双击只决定"第二下做什么"（第一下的动作不撤销）。
 */
let _lastStageTap = 0, _gestureGuard = 0;
let _holdTimer = 0, _holdFired = false, _swipe = null;

function _fsTouchMode() {
  const w = document.getElementById('stageWrap');
  return !!(w && w.classList.contains('fs')) && !CAN_HOVER;
}
function _fsBarShown() {
  const c = document.getElementById('controls');
  return !!(c && c.classList.contains('show'));
}
function fsTapAction(kind) {
  const act = (kind === 'twice') ? SET.tapTwice : SET.tapOnce;
  if (act === 'next') {
    nextLine();
    // 工具栏开着的时候点画面继续读：顺手收起来，别让它一直杵在字幕上
    if (_fsBarShown()) hideFsChrome();
    return;
  }
  if (act === 'pause') {
    togglePlay();
    /* 暂停/继续也把工具栏一起弹出来，显示多久交给「自动隐藏」（showFsChrome
       内部每次都按 SET.fsBarHide 重排计时）。不弹的话用户暂停后找不到按钮。 */
    showFsChrome();
    return;
  }
  if (act === 'bar') {
    // 单击「弹出工具栏」再点一下 = 收起（视频播放器通用交互）
    if (kind === 'once' && _fsBarShown()) hideFsChrome();
    else showFsChrome();
  }
}

(function bindStageGestures() {
  const stage = document.getElementById('stage');
  if (!stage) return;
  const HOLD_MS = 460;

  const cancelHold = () => {
    if (_holdTimer) { clearTimeout(_holdTimer); _holdTimer = 0; }
  };

  stage.addEventListener('pointerdown', e => {
    if (!_fsTouchMode()) return;
    if (e.pointerType === 'mouse') return;
    _swipe = { x: e.clientX, y: e.clientY, t: Date.now(), id: e.pointerId };
    /* 长按快进：和"按住 K"同一套逻辑（手动模式连点推进、自动模式清等待） */
    if (SET.holdAct === 'rush' && !ST.rush) {
      _holdFired = false;
      cancelHold();
      _holdTimer = setTimeout(() => {
        _holdTimer = 0;
        _holdFired = true;
        _gestureGuard = Date.now();      // 松手后浏览器还会补一次 click，别让它翻句
        setRush(true);
      }, HOLD_MS);
    }
  }, { passive: true });

  stage.addEventListener('pointermove', e => {
    if (!_swipe || e.pointerId !== _swipe.id) return;
    _swipe.mx = e.clientX;                // 记住最后位置：被系统 cancel 时拿它算位移
    _swipe.my = e.clientY;
    if (Math.abs(e.clientX - _swipe.x) > 12 || Math.abs(e.clientY - _swipe.y) > 12) {
      cancelHold();                       // 手指在滑，不算长按
    }
  }, { passive: true });

  /* 抬手 / 被系统打断都走这里。
     有些手机浏览器把横向拖动当"翻页"直接发 pointercancel、后面的 move/up 全没了，
     以前在 cancel 里只是把状态清掉 —— 表现就是"怎么划都没反应"（2026-11-18 反馈）。
     所以位移判定在 cancel 里也做一次（用最后一次 move 的坐标）。 */
  const finishGesture = (e, cancelled) => {
    cancelHold();
    if (_holdFired) {
      _holdFired = false;
      setRush(false);
      _gestureGuard = Date.now();
    }
    if (!_swipe) return;
    if (!cancelled && e.pointerId !== _swipe.id) { _swipe = null; return; }
    const g = _swipe;
    _swipe = null;
    if (SET.swipeX !== 'line') return;
    const x = cancelled ? (g.mx != null ? g.mx : g.x) : e.clientX;
    const y = cancelled ? (g.my != null ? g.my : g.y) : e.clientY;
    const dx = x - g.x;
    const dy = y - g.y;
    if (Date.now() - g.t > 900) return;
    if (Math.abs(dx) < 44 || Math.abs(dx) < Math.abs(dy) * 1.3) return;
    _gestureGuard = Date.now();           // 这次是滑动，不是点按
    if (dx < 0) nextLine(); else prevLine();
  };
  // 手指滑出舞台也照样收尾（所以挂 window，不挂在 #stage 上）
  window.addEventListener('pointerup', e => finishGesture(e, false), { passive: true });
  window.addEventListener('pointercancel', e => finishGesture(e, true), { passive: true });
  stage.addEventListener('contextmenu', e => { if (_fsTouchMode()) e.preventDefault(); });

  stage.onclick = () => {
    // 长按/滑动刚结束：浏览器跟随合成的那次 click 不算点按
    if (Date.now() - _gestureGuard < 420) return;
    if (!_fsTouchMode()) { togglePlay(); return; }
    const now = Date.now();
    if (now - _lastStageTap < 280) {      // 连点两下
      _lastStageTap = 0;
      fsTapAction('twice');
      return;
    }
    _lastStageTap = now;
    fsTapAction('once');
  };
})();
$('#hToggle').onclick = () => {
  const h = $('#history');
  h.classList.toggle('hide');
  const opened = !h.classList.contains('hide');
  document.body.classList.toggle('histOpen', opened);
  $('#hTab').classList.toggle('show', !opened);
  $('#hToggle').textContent = opened ? L10N.t('history.collapse', '收起 ▸')
    : L10N.t('history.expand', '展开 ◂');
  fitStage();
  localStorage.setItem('escah_hist', opened ? '1' : '0');
};
$('#hTab').onclick = () => $('#hToggle').click();
/* 左侧栏收起/展开：与右侧文本列表同一套交互 */
function updateSidebarToggleText() {
  const st = $('#sToggle');
  if (!st) return;
  const opened = !$('#sidebar').classList.contains('hide');
  st.textContent = opened ? L10N.t('sidebar.collapse', '收起 ◂')
    : L10N.t('sidebar.expand', '展开 ▸');
}
$('#sToggle').onclick = () => {
  const s = $('#sidebar');
  s.classList.toggle('hide');
  const opened = !s.classList.contains('hide');
  document.body.classList.toggle('sideOpen', opened);
  $('#sTab').classList.toggle('show', !opened);
  updateSidebarToggleText();
  fitStage();
  localStorage.setItem('escah_sidebar', opened ? '1' : '0');
};
$('#sTab').onclick = () => $('#sToggle').click();
$('#speed').onchange = e => { ST.speed = parseFloat(e.target.value) || 1; };
$('#auto').onchange = e => setAutoPlay(e.target.checked);
/* 记住上次的「自动」选择：以前刷新页面又变回勾选，看着就像自己没关掉。
   初始化只恢复勾选状态，不写盘、也不碰还没开始的播放。 */
setAutoPlay(autoPref(), { init: true, noSave: true });
/* 进来就处于手动模式（上次关掉了「自动」）的用户：先给一次提示。
   主按钮顶着「▶ 下一句」、空格也不再是暂停，很容易被当成"播放键坏了"
   （用户 2026-11-11 反馈）。延迟一会儿，别和启动时的其它 toast 抢位置。 */
if (!ST.auto) {
  L10N.ready.then(() => setTimeout(() => toast(L10N.t('ctrl.autoOff',
    '手动模式：播放键已变成「▶ 下一句」，{play} / 点画面也改为切句（要连续播放就勾上「自动」）',
    { play: keyLabelsOf('play') })), 700));
}
/* ui.json 是异步加载的：等它 applyDom 完再按当前语言重画一次主按钮 /
   键位提示（否则会被 ui.json 里的原文盖掉）。 */
L10N.ready.then(() => { setPlayBtn(ST.running); syncKeyHints(); });
/* 任何入口切语言（按钮 / 偏好层恢复 / 测试钩子）都重算一遍键名 */
L10N.on(() => syncKeyHints());
/* 控制条 / 设置页 / 侧栏里的 <select>、<input> 改完立刻交还焦点。
   否则控件一直拿着焦点，之后的 ↑↓ / 空格 / 回车全被它自己吃掉：
   选了「倍速」再按 ↑↓ 变成换选项而不是切句，勾完「自动」按空格变成再勾一次，
   拖完滑块按 ↑↓ 变成微调滑块（用户 2026-11-11 反馈「操作控制栏后快捷键失效」）。
   走冒泡阶段（不是捕获），保证元素自己的 onchange 先跑完再失焦。 */
document.addEventListener('change', e => {
  const t = e.target;
  if (!t || !t.matches) return;
  if (t.matches('#controls select, #controls input, #settings select, #settings input, ' +
               '#sidebar select, #sidebar input[type=checkbox]')) {
    t.blur();
  }
});
document.addEventListener('keydown', e => {
  // Esc 关设置面板：关闭按钮的提示里写着「（Esc）」，但这里以前压根没有
  // Escape 分支 —— 提示是假的。放在输入框过滤**之前**，焦点在滑杆上也能关。
  if (e.code === 'Escape' || e.key === 'Escape') {
    const kt = $('#keyTip');
    if (kt) { e.preventDefault(); kt.remove(); return; }
    const sm = $('#shareMask');
    if (sm) { e.preventDefault(); sm.remove(); return; }
    const st = $('#settings');
    if (st && !st.hidden) {
      e.preventDefault();
      st.hidden = true;
      return;
    }
    /* 网页全屏：Esc 退出（原生全屏由浏览器自己处理，到不了这里）。 */
    if (document.body.classList.contains('wfs')) {
      e.preventDefault();
      setWebFullscreen(false);
      return;
    }
  }
  /* 分享弹窗是模态：开着的时候空格/回车/方向键不该去推剧情
     （焦点在勾选框上时下面的 INPUT 过滤会拦住，但点空白处后焦点就没了） */
  if ($('#shareMask')) return;

  const tag = e.target.tagName;
  if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;

  // 已解绑 Ctrl：带 Ctrl/Alt/Meta 的组合键不触发单键快捷键
  if (e.ctrlKey || e.altKey || e.metaKey) return;

  // 调试面板固定 D，不参与自定义键位（免得用户把常用键绑到调试上）
  if (e.code === 'KeyD') {
    const d = $('#dbg');
    if (d) d.style.display = d.style.display === 'none' ? 'block' : 'none';
    return;
  }
  /* 键位全部走绑定表（设置 → 播放/手势 里可改），显示与行为只有这一处真源 */
  const act = keyActionOf(e.code);
  if (!act) return;
  e.preventDefault();
  switch (act) {
    case 'play': togglePlay(); break;
    case 'next': nextLine(); break;
    case 'prev': prevLine(); break;
    case 'rush': setRush(true); break;                 // 按住 = 快进
    case 'settings': $('#btnSet').click(); break;
    case 'fullscreen':
      /* Shift+F = 网页全屏（只隐藏菜单）；F 仍是原生全屏。 */
      if (e.shiftKey) setWebFullscreen(); else toggleFullscreen();
      break;
    case 'lang': switchLang(); break;
    case 'sidebar': $('#sToggle').click(); break;
    case 'hist': $('#hToggle').click(); break;
  }
});
document.addEventListener('keyup', e => {
  if (keyActionOf(e.code) === 'rush') setRush(false);
});
window.addEventListener('blur', () => setRush(false));

/* ================= 调试 ================= */
const ERRLOG = [];
window.addEventListener('error', e => ERRLOG.push(e.message + ' @' + (e.lineno || '?')));
window.addEventListener('unhandledrejection', e => ERRLOG.push('REJ:' + (e.reason?.message || e.reason)));
setInterval(() => {
  const el = $('#dbg');
  if (!el) return;
  const si = $('#standLayer').querySelector('img');
  const sInfo = si
    ? ` | img cli=${si.clientWidth}x${si.clientHeight} nat=${si.naturalWidth}x${si.naturalHeight} top=${Math.round(si.getBoundingClientRect().top - $('#stage').getBoundingClientRect().top)}`
    : '';
  el.textContent =
    `idx=${ST.idx}/${ST.methods.length} run=${ST.running ? 1 : 0} ` +
    `bg=${$('#bgLayer').querySelectorAll('img').length} stand=${ST.stands.size} ` +
    `cg=${$('#cgLayer').querySelectorAll('img').length} pend=${ST.pendingAll.length} ` +
    `vh=${ST.voiceHas ? 1 : 0} key=${ST.key} part=${ST.part} ` +
    `win=${$('#msgWindow').classList.contains('on') ? 1 : 0} ` +
    `bgm=${bgmAudio ? (bgmAudio.paused ? 'p' : 'o') : '-'} sfx=${Object.keys(SFX).length}` +
    sInfo +
    (ERRLOG.length ? `\nERR: ${ERRLOG.slice(-2).join(' | ')}` : '');
}, 250);
(() => {
  const d = $('#dbg');
  if (d && !location.search.includes('debug')) d.style.display = 'none';
  if (location.search.includes('settings')) $('#btnSet').click();
  const seekN = +(new URLSearchParams(location.search).get('seek') || -1);
  if (seekN >= 0) setTimeout(() => seekTo(seekN, { forceResume: true }), 1800);
  /* ?pause=N 供自动化测试：启动 N ms 后暂停（冻结台词推进）。
     一次性画面特效的 rAF 不走主循环，暂停后仍会继续播完 —— 截图要卡在
     它生命期内，budget 需落在 seek(1800)+特效时长(≈2000) 之间。 */
  const pauseMs = +(new URLSearchParams(location.search).get('pause') || 0);
  if (pauseMs > 0) setTimeout(() => { if (ST.running) togglePlay(); }, pauseMs);
  // ?langswitch=zh-Hans 供自动化测试：启动后跑一遍「运行中切换语言」的完整链路
  const ls = new URLSearchParams(location.search).get('langswitch');
  if (ls) setTimeout(() => switchLang(ls === '1' ? undefined : ls), 2500);
  /* ?setpage=play 供自动化截图：打开设置并切到指定分类页。
     只切 DOM（不写 SET），正常访问不带这个参数就完全没影响。 */
  const sp = new URLSearchParams(location.search).get('setpage');
  if (sp) setTimeout(() => { $('#btnSet').click(); showSetPage(sp); }, 700);
  /* ?fsp=1 伪全屏（iOS 那条降级路径）供自动化截图：不需要用户手势 */
  if (new URLSearchParams(location.search).get('fsp') === '1') {
    setTimeout(() => {
      const el = document.getElementById('stageWrap');
      if (el) { el.classList.add('fsp'); onFsChange(); }
    }, 600);
  }
})();

/* ================= 启动 ================= */
// ?seek=N 供自动化测试：启动后直接跳到第 N 条指令
window.__testSeek = n => seekTo(n, { forceResume: true });
INDEX.sort((a, b) => a.id - b.id);   // 按数字 ID 排序（文件名排序会得到 1,10,100…）
loadSettings();
/* 给页面里其它脚本（新手引导 / 帮助文案）取键名用：
   别在 HTML 里写死"按空格"，改键之后就对不上了。 */
window.PLAYER_HOTKEYS = {
  /* 一个动作可能有多个键（'空格 / P'），所以不能只取字段里的第一个 */
  label: a => keyLabelsOf(a),
  labels: a => keyLabelsOf(a),
  hint: () => (document.getElementById('btnKeys') || {}).title || '',
};
/* ?msgbox=box|soft|bare 供自动化测试：启动即切到该文本框外观
   （与 ?seek / ?settings / ?langswitch 同一套约定，正常访问不带这个参数就完全没影响）
   注意只切 DOM class，**不碰 SET**：否则会被 escah_set 记住、还会经 UD 同步到
   userdata/prefs.json，把用户真机上的设置一起改掉（踩过一次）。
   调用点在 hydrate 之后 —— applySettings() 会按 SET.msgBox 重设 class，抢在前面会被清掉。 */
function applyTestMsgBox() {
  const mb = new URLSearchParams(location.search).get('msgbox');
  if (mb !== 'box' && mb !== 'soft' && mb !== 'bare') return;
  const w = $('#msgWindow');
  if (!w) return;
  w.classList.toggle('wb-soft', mb === 'soft');
  w.classList.toggle('wb-bare', mb === 'bare');
}
updateLangBtn();                      // 按钮先显示当前语言（不等 ui.json）
L10N.ready.then(() => {               // ui.json 到位后再刷一遍静态文案
  L10N.applyDom();
  updateLangBtn();
  updateSidebarToggleText();
  setPlayBtn(ST.running);
  /* applyDom 会把 data-i18n-title 的模板原样写回去（"显示设置（{key}）"），
     所以键位提示必须排在它后面再算一次 —— 顺序反了会留下 {key} 这种占位符。 */
  syncKeyHints();
  if (S.data) renderTabs();
});
/* 恢复上次的分类（SRC 在声明处已经从 localStorage 读回来了）：
   按钮高亮是写死在 HTML 里的「角色」，这里同步一次，否则停在「活动」但按钮亮着「角色」 */
document.querySelectorAll('#srcRow button').forEach(x =>
  x.classList.toggle('on', x.dataset.src === SRC));
/* 恢复「播放记录」视图：和分类一样是筛选条件，刷新后接着看这份记录列表。
   必须排在下面的 renderSidebar() 之前，否则首次绘制还是普通列表。
   save=false —— 刚读出来的值不用再打时间戳。 */
setHistView(readHistPref(), false);
/* ?hist=1 / ?hist=0 是**只切视图、不写偏好**的测试钩子（无头截图 / 自动化用）：
   「播放记录」列表的行布局（长标题截断、⧉ ✕ 不换行）只有它才截得到。
   千万别改成 setHistView(v, true) —— 那会把偏好经 UD.syncPref 写进
   userdata/prefs.json 并同步到用户真机，让人下次打开就进了播放记录。 */
(function histTestHook() {
  let v = null;
  try { v = new URLSearchParams(location.search).get('hist'); } catch (e) { return; }
  if (v === '1' || v === '0') setHistView(v === '1', false);
})();
/* 语言也走偏好层：浏览器里的 escah_lang 被清掉（换浏览器 / 清缓存 / 新设备）时，
   用偏好层记的语言把界面切回来。L10N 自己只认 localStorage，这里补一刀。 */
(function applyPrefLang() {
  const lang = (window.UD && window.UD.prefValue) ? window.UD.prefValue('ui', 'lang', null) : null;
  if (!lang || !L10N || !L10N.setLang || L10N.lang() === lang) return;
  L10N.setLang(lang);
  updateLangBtn();
})();

renderSidebar();
/** 把偏好层里"别的设备改过的"值搬到界面：设置面板 + 分类 + 筛选 + 语言。
 *  只在启动 hydrate 拿到远端更新时调用一次；应用完立刻用合并后的值重建 diff 基准，
 *  不会把远端值当成"用户刚改的"再推回去。 */
function applyRemotePrefsToUI() {
  if (!UD) return;
  // 设置面板：只认 DEFAULTS 里有的键（防止旧版本残留的垃圾键混进来）
  let any = false;
  for (const k in DEFAULTS) {
    const v = UD.prefValue('set', k, undefined);
    if (v !== undefined && SET[k] !== v) { SET[k] = v; any = true; }
  }
  /* 远端设置同样不能拿旧的 avShow:true 覆盖新默认；只看 avUserOn */
  SET.avUserOn = SET.avUserOn === true;
  if (SET.avShow !== SET.avUserOn) { SET.avShow = SET.avUserOn; any = true; }
  if (any) { syncSettingControls(); applySettings(); }
  // 列表分类 / 资源筛选
  const src = UD.prefValue('ui', 'src', null);
  if (src && SRC_ALL.indexOf(src) >= 0) SRC = src;
  document.querySelectorAll('#srcRow button').forEach(x =>
    x.classList.toggle('on', x.dataset.src === SRC));
  const dlf = UD.prefValue('ui', 'dlf', null);
  if (dlf != null && $('#dlFilter') && $('#dlFilter').querySelector(`option[value="${dlf}"]`)) {
    $('#dlFilter').value = dlf;
  }
  // 播放记录视图开关也算筛选条件（别的设备点过就跟着切），不写时间戳
  const hist = UD.prefValue('ui', 'hist', null);
  if (hist != null) setHistView(hist === '1' || hist === 1 || hist === true, false);
  if (typeof updateCnt === 'function') updateCnt();
  renderSidebar(($('#search') || {}).value || '');
  /* 本次是深链打开的：hydrate 在深链定位之后才回来，上面按偏好层重设的
     分类 / 播放记录视图会把刚定位好的列表盖掉（用户看到的就是"列表没跟着走"）。
     这里把定位再做一次，深链优先。 */
  if (FOCUS_KEY) {
    focusSidebarOn(FOCUS_KEY, { src: FOCUS_SRC });
    revealRow(FOCUS_KEY);
  }
  // 语言：静默切换（不弹 toast —— 用户没点任何东西）
  const lang = UD.prefValue('ui', 'lang', null);
  if (lang && L10N && L10N.setLang && L10N.lang() !== lang) {
    L10N.setLang(lang);
    updateLangBtn();
    if (S.key) L10N.loadStory(S.key).then(() => refreshForLang());
  }
}

/* 收藏 / 播放进度 / 设置：浏览器 localStorage 是主，userdata/*.json 是备份。
   启动时拉一次合并进来（换浏览器、清过缓存、手机扫码进来都能看到自己的收藏与设置），
   有变化就重画一次列表、重新套一遍设置。打不开服务端时 UD 内部直接放弃。 */
if (UD && UD.hydrate) {
  UD.hydrate().then(r => {
    if (r && r.prefs) applyRemotePrefsToUI();
    if (r && r.marks) renderSidebar(($('#search') || {}).value || '');
    applyTestMsgBox();               // 必须排在 applyRemotePrefsToUI 之后（它会重套设置）
  });
} else {
  applyTestMsgBox();
}
// 恢复历史面板展开状态
(() => {
  const open = localStorage.getItem('escah_hist') !== '0';
  document.body.classList.toggle('histOpen', open);
  $('#history').classList.toggle('hide', !open);
  $('#hTab').classList.toggle('show', !open);
})();
// 恢复左侧栏展开状态（?collapse=side|hist|both 测试钩子可强制收起，与 ?autoplay 同套约定）
(() => {
  const qc = new URLSearchParams(location.search).get('collapse');
  const forceHide = qc === 'side' || qc === 'both';
  const open = !forceHide && localStorage.getItem('escah_sidebar') !== '0';
  document.body.classList.toggle('sideOpen', open);
  $('#sidebar').classList.toggle('hide', !open);
  $('#sTab').classList.toggle('show', !open);
  updateSidebarToggleText();
})();
fitStage();
updateCnt();
// 常驻型画面特效的贴图预热（延后，别和首页加载抢带宽）
setTimeout(warmScreenFxTextures, 1500);
(() => {
  const qs = new URLSearchParams(location.search);
  const auto = qs.has('autoplay');
  // ?adv=main_1 优先（测试钩子 + 可分享链接），其次 ?char=<id>，最后恢复上次观看
  const qa = qs.get('adv');
  if (qa) {
    const key = /^adv_/.test(qa) ? qa : 'adv_' + qa;
    const parsed = /^adv_(main|event|other|tutorial|op)(?:_(\d+))?$/.exec(key);
    if (parsed) {
      // tutorial / op 在侧栏归到「其他」菜单下；分类用正则判定（advindex 里
      // 序章包的别名可能挂成 kind:main，不能拿它反推该看哪个列表）
      const src = (parsed[1] === 'tutorial' || parsed[1] === 'op') ? 'other' : parsed[1];
      focusSidebarOn(key, { src: src });
      if (auto) openStory(key).then(() => revealRow(key)).catch(() => { });
    }
    return;
  }
  const q = +(qs.get('char') || 0);
  const saved = sessionStorage.getItem('story');
  const h = isCharKey(saved) ? +String(saved).slice(5) : null;
  const id = q && INDEX.some(c => c.id === q) ? q
    : (h && INDEX.some(c => c.id === h) ? h : null);
  // 默认不自动加载剧情：保留 #empty 空状态提示，等用户点列表角色再加载
  if (id && auto) {
    // 深链要看到这个角色所在分类的列表（别被上次留在「活动 / 播放记录」盖住），
    // 并且加载完把那一行滚进视野 —— 384 个角色里目标常常在很下面
    focusSidebarOn('char_' + id, { src: 'char' });
    openChar(id).then(() => revealRow('char_' + id)).catch(() => { });
  }
})();

/* ================= 对外接口（译文 / 新手引导用） ================= */
/* 这些模块不想碰播放器内部状态，所以只暴露最小的控制面。 */
window.PLAYER_API = {
  setAuto(v) { setAutoPlay(v, { silent: true }); },
  replayPart() { return S.data ? playPart(ST.part, { noResume: true }) : Promise.resolve(); },
  /** 播指定段。注意它会一直跑到该段播完。
      自动化脚本用得到"从段首开始"，所以这里不食用播放进度（noResume）。 */
  playPart(i) { return S.data ? playPart(i, { noResume: true }) : Promise.resolve(); },
  partDone() { return !ST.running && ST.methods.length > 0 && ST.idx >= ST.methods.length; },
  key: () => ST.key,
  part: () => ST.part,
  title: k => storyTitle(k || ST.key),
  charId: () => S.char,
  toast: m => toast(m),
  chapters: () => (S.data && S.data.parts ? S.data.parts.length : 0),
};

/* 补上"云端有、本地没装"的新角色（清单随官方更新，index.js 是静态的） */
if (window.PACKSTATE) {
  setTimeout(loadCloudChars, 600);
  PACKSTATE.on(() => { _cloudLoaded = false; setTimeout(loadCloudChars, 300); });
}

/* 资源状态变化（下载/安装完回来）→ 重画侧栏的"未下载"标记与排序 */
if (window.PACKSTATE) {
  PACKSTATE.on(() => {
    renderSidebar(($('#search') || {}).value || '');
  });
}

/* 角色数据表被别处更新（「更新剧情目录」补了名字/稀有度/实装日、别处装了新角色
   让 index.js 多一条）→ 原地重载并重画。escalation 2026-11-18：用户反馈
   "剧情页刷新出来了，别的页面还得自己一页页 F5"。这里把侧栏直接对齐最新数据，
   正在播放的剧情不受影响（只重画列表，不动舞台与控制条）。 */
if (window.ESC && ESC.watchData) {
  ESC.watchData({
    hot: {
      'names.js': '__NAMES', 'charmeta.js': '__CHARMETA',
      'index.js': '__INDEX', 'advindex.js': '__ADV',
    },
    onReload: function () {
      _cloudLoaded = false;                     // 索引变了，云端清单要重算一遍
      _cloudSig = '';
      renderSidebar((($('#search') || {}).value) || '');
      updateCnt();
      setTimeout(loadCloudChars, 150);
    },
  });
}
