/* 多语言层（i18n）
 * ── 为什么单独拆一层 ──────────────────────────────────────────────
 * 剧情数据 char_<id>.js 是从资源包「再生」出来的产物，重解一次就整体重写。
 * 译文必须与之分离，否则任何一次剧本重提取都会把手头成果冲掉。
 *
 * ── 约定 ─────────────────────────────────────────────────────────
 *   剧情译文  assets/i18n/<lang>/char_<id>.json  { messages: { "<日文原文>": "<译文>" } }
 *   界面文案  assets/i18n/ui.json                { messages: { <lang>: { key: text } } }
 *   译文清单  assets/i18n/index.json             { chars: { <id>: { <lang>: 条数 } } }
 *
 * ── 核心策略 ─────────────────────────────────────────────────────
 *   译文 key 用「日文原文」而不是「第几段第几句」的下标。
 *   下标会随台词增删整体错位，把 A 的译文贴到 B 上；原文做 key 时上游一变就
 *   自然失配，干净地落到「回退日文」，绝不错配。
 *
 * ── 降级原则 ─────────────────────────────────────────────────────
 *   任何加载失败（文件缺失 / file:// 协议 / 断网）都只是"没有译文"，
 *   一律回退显示日文原文 —— 页面行为与加这层之前完全一致。
 *
 * 挂到 window 上：本文件与 player.js 是两个 classic script，若各自用顶层
 * const 声明同名标识符会冲突（"already been declared"），统一走 window。
 */
window.I18N = (() => {
  const KEY_STORE = 'escah_lang';
  const SOURCE = 'ja';
  const SUPPORTED = ['zh-Hans', 'ja'];      // 顺序即切换按钮的轮换顺序（中文优先）
  const DEFAULT_LANG = 'zh-Hans';           // 首次访问默认中文；未译文句自动回退日文
  const LABEL = { ja: '日本語', 'zh-Hans': '中文' };

  let lang = SOURCE;
  let uiReady = Promise.resolve();
  const ui = {};                            // lang -> {key: text}
  const story = new Map();                  // "lang|cid" -> Map(ja -> 译文)
  const wanted = new Map();                 // "lang|cid" -> Promise
  const listeners = [];

  const norm = v => (SUPPORTED.includes(v) ? v : SOURCE);

  function readLang() {
    const q = new URLSearchParams(location.search).get('lang');
    if (q) return norm(q);                  // ?lang=xx 测试钩子，优先级最高
    try {
      const s = localStorage.getItem(KEY_STORE);
      if (s) return norm(s);                // 用户手动切过则以记忆为准
    } catch (e) { }
    return DEFAULT_LANG;                    // 首次访问默认中文
  }

  async function loadJson(url) {
    const r = await fetch(url, { cache: 'no-cache' });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return r.json();
  }

  /* ---------- 界面文案 ---------- */
  async function loadUi() {
    try {
      const d = await loadJson('assets/i18n/ui.json');
      const msgs = d.messages || {};
      for (const L of SUPPORTED) ui[L] = msgs[L] || {};
    } catch (e) {
      for (const L of SUPPORTED) ui[L] = ui[L] || {};
      console.warn('[i18n] ui.json 未加载，界面保持原语言：', e.message);
    }
  }

  /** 取界面文案；缺 key 时用 fallback（通常传 HTML 里的现有文字）。 */
  function t(key, fallback, vars) {
    let s = (ui[lang] || {})[key];
    if (s == null && lang !== SOURCE) s = (ui[SOURCE] || {})[key];
    if (s == null) s = fallback != null ? fallback : key;
    if (vars) for (const k in vars) s = String(s).replace('{' + k + '}', vars[k]);
    return s;
  }

  /* 元素「自己的」文案 = **第一个非空直接文本节点**。
   *
   * 为什么不能用 textContent（2026-11-17 事故）：设置面板里有一堆
   *   <label data-i18n="set.avPos">位置<select><option>名条左侧…</select></label>
   * textContent 会把 <option> 里的字一起算进来，于是"默认文案"变成
   *   "位置 名条左侧 名条右侧 …"；只要译文里缺这个 key（更新包不带 i18n/ui.json，
   * 老用户手里那份还没有新 key），这串就被整个写回 label —— 面板里多出一大段
   * 重复的选项文字、select 被挤到后面，整块显示错乱。
   * 同理 `<label>头像水平位移 <span id="valAvX">0px</span>` 会变成两个 0px。
   */
  function ownTextNode(el) {
    for (const n of el.childNodes) {
      if (n.nodeType === 3 && n.nodeValue.trim()) return n;
    }
    return null;
  }

  function ownText(el) {
    const n = ownTextNode(el);
    return n ? n.nodeValue.replace(/\s+/g, ' ').trim() : '';
  }

  /* 把译文写进 DOM：只改**自己那一个文本节点**，子元素（input / span / select）
   * 一个都不动；并保留该节点原有的首尾空白 —— `文字 <span>值</span>` 里的空格、
   * label 与 <select> 之间的换行缩进都要留着，否则会挤在一起。 */
  function setNodeText(el, text) {
    const n = ownTextNode(el);
    if (n) {
      const lead = /^\s*/.exec(n.nodeValue)[0];
      const tail = /\s*$/.exec(n.nodeValue)[0];
      n.nodeValue = lead + text + tail;
      return;
    }
    if (el.firstChild && el.firstChild.nodeType === 3) {
      el.firstChild.nodeValue = text;       // 只有空白文本节点：直接改写
      return;
    }
    if (!el.firstElementChild) {
      el.textContent = text;                // 纯空元素：怎么写都安全
      return;
    }
    el.insertBefore(document.createTextNode(text), el.firstChild);
  }

  function applyDom() {
    document.querySelectorAll('[data-i18n]').forEach(el => {
      const def = el.getAttribute('data-i18n-default');
      if (def == null) el.setAttribute('data-i18n-default', ownText(el));
      const fb = def != null ? def : ownText(el);
      setNodeText(el, t(el.getAttribute('data-i18n'), fb));
    });
    document.querySelectorAll('[data-i18n-title]').forEach(el => {
      const key = el.getAttribute('data-i18n-title');
      if (el.getAttribute('data-i18n-title-default') == null) {
        el.setAttribute('data-i18n-title-default', el.getAttribute('title') || '');
      }
      const fb = el.getAttribute('data-i18n-title-default');
      const s = t(key, fb);
      if (s) el.setAttribute('title', s);
    });
    document.querySelectorAll('[data-i18n-ph]').forEach(el => {
      if (el.getAttribute('data-i18n-ph-default') == null) {
        el.setAttribute('data-i18n-ph-default', el.getAttribute('placeholder') || '');
      }
      el.setAttribute('placeholder',
        t(el.getAttribute('data-i18n-ph'), el.getAttribute('data-i18n-ph-default')));
    });
  }

  /* ---------- 剧情译文 ---------- */
  /* key 是「剧情标识」而不是角色 ID：角色剧情为 char_<cid>，
     主线/活动/其他为 adv_<kind>_<no>。角色沿用原文件名 char_<id>.json，
     所以对角色剧情而言行为与改造前完全一致（译文仓库无需迁移）。 */
  function key(storyKey) { return lang + '|' + storyKey; }

  function storyFor(storyKey) {
    if (lang === SOURCE) return null;       // 源语言直接用原文，不需要查表
    return story.get(key(storyKey)) || null;
  }

  /* 这门语言的整体译文包在不在：只发一次顶层 index.json 探测。
   * 清单是语言无关的，固定在 assets/i18n/index.json（server/exports.py
   * 与 i18n_store.build_index 都落这个路径，不要写成 ${lang}/index.json，
   * 否则永远 404 → 判"没有" → 逐条 char_<id>.json 永远不被请求）。
   * 纯净环境（没下过译文）里 index.json 也不存在 → 判"没有"，
   * 之后不再逐个去请求 char_<id>.json / _speakers.json，避免一打开就刷 404。 */
  let _langAvail = undefined;            // undefined=未知 / true=有 / false=无
  let _index = null;                     // index.json 解析结果（含 chars / speakers 覆盖情况）
  function langAvailable() {
    if (lang === SOURCE) { _langAvail = false; return Promise.resolve(false); }
    if (_langAvail !== undefined) return Promise.resolve(_langAvail);
    _langAvail = loadJson('assets/i18n/index.json')
      .then(d => {
        _index = d || {};
        // 只有"实实在在译过几句"才叫有这门语言；几百个 0 条目的空壳会把门撑开，
        // 导致没译过的剧情也被拿去请求 <unit>.json 而刷 404。
        const chars = _index.chars || {};
        return Object.values(chars).some(c => (c['zh-Hans'] || 0) > 0);
      })
      .catch(() => { _index = null; return false; });
    return _langAvail;
  }

  /* 这部剧情到底有没有译文文件：按 index.json 里它自己的条数判断。
   * 没列进清单 / 条数为 0 就别去请求 <unit>.json——没译过的 char / adv
   * 直接回退日文即可，省得每打开一部就往控制台刷 404，用户还以为项目坏了。 */
  function unitTranslated(storyKey) {
    if (!_index) return false;
    const lookup = storyKey.startsWith('char_') ? storyKey.slice(5) : storyKey;
    const e = (_index.chars || {})[lookup];
    return !!(e && (e['zh-Hans'] || 0) > 0);
  }

  /* 全站共用发言人译名表有没有：index.json 里没记过任何名字就别请求
   * _speakers.json（没译过名字时该文件压根不存在，请求必 404）。
   *
   * 注意区分「字段不存在」和「记了 0 条」：
   *   - 字段不存在 = 这份 index.json 是**旧版本**生成的，不知道有没有名字表
   *     （老用户从 1.0.6 升上来、或从备份恢复译文），此时只能试一次 ——
   *     不然明明 `_speakers.json` 就在磁盘上，名字却永远显示日文；
   *   - 字段存在且为 0 = 确实没译过名字 → 不请求，不刷 404。 */
  function speakersAvailable() {
    if (!_index) return false;
    const sp = _index.speakers;
    if (!sp) return true;                 // 旧 index.json：状态未知，允许试一次
    return !!((sp[lang] || 0) > 0);
  }

  /** 预加载某部剧情的译文。不阻塞调用方：失败也只是没有译文。 */
  async function loadStory(storyKey) {
    if (lang === SOURCE) return null;
    const k = key(storyKey);
    /* 发言人名字表是**全站共用**的，跟这部剧情有没有自己的译文无关：
       每次进来都要保证它在拉（已拉过时 spkReady 直接复用，不会重复请求）。
       以前台词缓存命中就 return，切到日文再切回中文时 setLang 已经把 spk 清空、
       这里又不再重取 → 正文是中文、名条却退回日文（2026-12-07 用户反馈）。
       同样，没译过的剧情也要拉名字表，名条才有中文。 */
    const spkP = loadSpeakers();
    if (story.has(k)) { await spkP; return story.get(k); }
    if (wanted.get(k)) return await wanted.get(k);
    // 没有这门语言的译文包就别发了：直接回退日文，不给控制台刷 404
    if (!await langAvailable()) { await spkP; return null; }
    // 这部剧情没译过也别发：没译过的 char / adv 直接回退日文，不刷 404
    if (!unitTranslated(storyKey)) { await spkP; return null; }
    const p = loadJson(`assets/i18n/${lang}/${storyKey}.json`)
      .then(d => {
        const m = new Map(Object.entries(d.messages || {}));
        story.set(k, m);
        wanted.delete(k);
        return m;
      })
      .catch(() => { wanted.delete(k); story.set(k, new Map()); return null; });
    wanted.set(k, p);
    // 发言人名字表跟进台词一起等：否则第一句的名字会先显示日文再跳成中文
    await Promise.all([p, spkP]);
    return story.get(k) || null;
  }

  /** 取一句台词：优先译文，没有就回退源文本。永不返回 null。 */
  function msg(m, field) {
    const src = field || 'Message';
    const ja = m == null ? '' : (m[src] != null ? m[src] : '');
    if (lang === SOURCE) return ja;
    const map = story.get(key(ST_CHAR()));
    if (map) {
      const hit = map.get(ja);
      if (hit != null && hit !== '') return hit;
    }
    return ja;
  }

  /** 当前播放的角色 id（由 player.js 注入，避免在窗口全局变量上乱翻）。 */
  let _charFn = () => null;
  function ST_CHAR() { try { return _charFn(); } catch (e) { return null; } }

  /* ---------- 发言人译名 ---------- */
  /* 对话框上方那个名字来自 ShowMessageWindow.Name，是**口语称呼**
     （トキサダ / ハルカ），而 names.js 存的是全长名（神騎プラチネル）——
     两者实测只有 2.3% 能对上（按出现次数算），所以没法自动映射。
     于是单独立一张全局表 assets/i18n/<lang>/_speakers.json：
       { messages: { "トキサダ": "托基萨达", ... } }
     全站共用一份（同一个角色在 383 部剧情里都叫トキサダ），翻一次终身受益，
     不按剧情拆文件。文件名以 _ 开头，所以不会被译文统计当成一部剧情。 */
  const spk = new Map();
  let spkReady = null;

  function loadSpeakers() {
    if (lang === SOURCE) return Promise.resolve();
    if (spkReady) return spkReady;
    // 没译文包 / 没译过任何发言人名字就别发请求（_speakers.json 不存在必 404）
    const probe = langAvailable();
    spkReady = probe.then(ok => {
      if (!ok || !speakersAvailable()) return;        // 不请求，spkReady 保持已解析，不再重试
      return loadJson(`assets/i18n/${lang}/_speakers.json`)
        .then(d => {
          for (const [k, v] of Object.entries((d || {}).messages || {})) {
            if (k && v) spk.set(k, v);
          }
        })
        .catch(() => {});                              // 文件缺失：记空，不再重试（避免刷 404）
    });
    return spkReady;
  }

  /** 发言人显示名：有译名用译名，没有就回退日文原文（永不返回空串以外的怪值）。 */
  function speaker(name) {
    if (!name) return '';
    if (lang === SOURCE) return name;
    const v = spk.get(name);
    if (!v) return name;
    /* 发言人译名只该是一行。旧数据/异常导出的值里若带了换行（多个名字被拼在
       一格），名条会把它们挤成「名字A 名字B」；这里只取第一行兜底。 */
    return String(v).split(/\r?\n/)[0].trim() || name;
  }

  /* ---------- 语言切换 ---------- */
  function emit() {
    listeners.forEach(fn => { try { fn(lang); } catch (e) { console.warn(e); } });
  }

  function setLang(next, silent) {
    next = norm(next);
    if (next === lang) return lang;
    lang = next;
    spk.clear(); spkReady = null; _langAvail = undefined; _index = null;  // 名字表/译文包按语言分开，切语言要重取
    try { localStorage.setItem(KEY_STORE, lang); } catch (e) { }
    applyDom();
    if (!silent) emit();
    return lang;
  }

  function cycle() {
    const i = SUPPORTED.indexOf(lang);
    return setLang(SUPPORTED[(i + 1) % SUPPORTED.length]);
  }

  /* ---------- 启动 ---------- */
  lang = readLang();
  uiReady = loadUi().then(() => applyDom());

  return {
    lang: () => lang,
    label: () => LABEL[lang] || lang,
    source: SOURCE,
    supported: SUPPORTED,
    ready: uiReady,
    t, setLang, cycle, applyDom,
    loadStory, storyFor, msg,
    speaker, loadSpeakers,
    hasDict: storyKey => (lang !== SOURCE) && story.has(key(storyKey)),
    on(fn) { listeners.push(fn); },
    bindChar(fn) { _charFn = fn; },
  };
})();
