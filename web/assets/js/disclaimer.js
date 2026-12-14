/* 免责声明（网页版）
 *
 * 为什么网页上也要有，而不只是 README：
 * 用户真正接触的是这三个页面，很多人根本不会去看仓库。README 里的声明只有
 * 打开 GitHub 才看得到，而"别让我因为用这个工具变成违法人员"这件事必须在
 * 用户动手之前讲清楚。
 *
 * 行为：
 *   · 首次访问（每个浏览器一次）强制展示，必须点过"我已了解"才能用
 *   · 之后可通过每个页面右下角的「免责声明」再次查看
 *   · 测试钩子：URL 加 ?nodisclaimer=1 跳过（无头截图/自动化用）
 *
 * 文案与仓库根目录 NOTICE.md 保持一致；NOTICE 是完整版，这里是必须让用户
 * 看到的精简版。
 */
window.DISCLAIMER = (() => {
  const KEY = 'escah_disclaimer_v1';
  // v1.2.7 最终版本一次性通知：服务端标记 + 本机记录各一道，
  // 服务端标记保证跨浏览器只弹一次，localStorage 兜底接口失败/多标签页。
  const FINAL_KEY = 'escah_final_notice_v127';

  const CSS = `
#dlMask{position:fixed;inset:0;z-index:10000;background:rgba(4,7,12,.93);
  display:flex;align-items:center;justify-content:center;padding:20px}
/* box-sizing 必须写：min() 只算内容宽度，26+30 的内边距会再加到总宽上，
   390px 的手机上直接撑出屏幕、右侧文字被切掉（2026-11-17 截图可见）。 */
#dlMask .box{box-sizing:border-box;width:min(680px,96vw);max-height:88vh;overflow:auto;
  background:#0d1622;border:1px solid #2b4a6b;border-radius:16px;padding:26px 30px;
  color:#dbe8f6;box-shadow:0 24px 80px #000;font-size:15.1px;line-height:1.85}
/* 手机上内边距收一点、字号降半档：一屏里能多看到两三条，少滚几次 */
@media (max-width:860px){
  #dlMask{padding:12px}
  #dlMask .box{padding:18px 16px;border-radius:14px;font-size:14.6px;line-height:1.75}
  #dlMask h3{font-size:19.6px}
  /* 5 条正文比一屏高，按钮原本在盒子最底下、要滚到底才看见（看着像"没有按钮"）。
     手机上把操作条钉在盒子底边：滚动时一直露着，读完也随时能点。
     背景跟盒子同色，盖住底下滚过去的正文。 */
  #dlMask .ft{position:sticky;bottom:-18px;margin:0 -16px -18px;
    padding:10px 16px 16px;background:#0d1622;
    box-shadow:0 -10px 18px rgba(13,22,34,.9)}
}
#dlMask h3{margin:0 0 4px;font-size:21.3px;color:#ffd77a}
#dlMask .sub{color:#7d92ab;font-size:14px;margin-bottom:16px}
#dlMask ol{margin:0 0 16px;padding-left:22px}
#dlMask li{margin-bottom:9px;color:#c7d9ec}
#dlMask b{color:#fff}
#dlMask .key{border-left:3px solid #c9505a;background:#241417;padding:10px 14px;
  border-radius:8px;margin:0 0 16px;color:#ffc9cf}
#dlMask .ft{display:flex;gap:10px;flex-wrap:wrap;align-items:center}
#dlMask button{border-radius:9px;padding:9px 18px;font-size:14.6px;cursor:pointer;
  border:1px solid #2f5478;background:#16283c;color:#dff0ff}
#dlMask button.primary{background:#2b6ea8;border-color:#4b96d4;font-weight:600}
#dlMask button:hover{filter:brightness(1.15)}
#dlMask a{color:#7adcff;text-decoration:none}
/* 右下角常驻条：版本号与免责声明是**两个独立标签**，只是并排摆放，
   避免用户误以为 "v1.0.0" 是声明的版本号 */
#dlBar{position:fixed;right:12px;bottom:10px;z-index:10100;
  display:flex;align-items:center;gap:8px}
/* 播放器页：这条被塞进底部控制条末尾（见 footer()），改成流式布局。
   固定定位会正好压在控制条最右边的按钮上（实测重叠 161px，那些按钮点不到）。 */
#dlBar.inline{position:static;right:auto;bottom:auto;z-index:auto;
  margin-left:auto;flex:0 0 auto}
#appVer{font-size:14px;color:#4d5f74;background:rgba(10,16,24,.7);
  border:1px solid #1a2836;border-radius:7px;padding:4px 9px;
  letter-spacing:.3px;user-select:text}
#dlFoot{font-size:14px;display:flex;align-items:center;gap:6px;
  color:#6b8199;background:rgba(10,16,24,.9);border:1px solid #1e3044;
  border-radius:8px;padding:5px 11px;cursor:pointer;
  box-shadow:0 4px 14px rgba(0,0,0,.45);transition:color .15s,border-color .15s}
#dlFoot:hover{color:#9fc7e8;border-color:#2f5478}
#fnMask{position:fixed;inset:0;z-index:10050;background:rgba(4,7,12,.93);
  display:flex;align-items:center;justify-content:center;padding:20px}
#fnMask .box{box-sizing:border-box;width:min(620px,96vw);max-height:88vh;overflow:auto;
  background:#0d1622;border:1px solid #6b4f14;border-radius:16px;padding:26px 30px;
  color:#dbe8f6;box-shadow:0 24px 80px #000;font-size:15.1px;line-height:1.85}
#fnMask h3{margin:0 0 4px;font-size:21.3px;color:#ffd77a}
#fnMask .sub{color:#7d92ab;font-size:14px;margin-bottom:16px}
#fnMask ol{margin:0 0 16px;padding-left:22px}
#fnMask li{margin-bottom:9px;color:#c7d9ec}
#fnMask b{color:#fff}
#fnMask .key{border-left:3px solid #c9505a;background:#241417;padding:10px 14px;
  border-radius:8px;margin:0 0 16px;color:#ffc9cf}
#fnMask .ft{display:flex;gap:10px;flex-wrap:wrap;align-items:center}
#fnMask button{border-radius:9px;padding:9px 18px;font-size:14.6px;cursor:pointer;
  border:1px solid #2f5478;background:#16283c;color:#dff0ff}
#fnMask button.primary{background:#2b6ea8;border-color:#4b96d4;font-weight:600}
#fnMask button:hover{filter:brightness(1.15)}
#fnMask button:disabled{opacity:.65;cursor:default}
@media (max-width:860px){
  #fnMask{padding:12px}
  #fnMask .box{padding:18px 16px;border-radius:14px;font-size:14.6px;line-height:1.75}
  #fnMask h3{font-size:19.6px}
  #fnMask .ft{position:sticky;bottom:-18px;margin:0 -16px -18px;
    padding:10px 16px 16px;background:#0d1622;
    box-shadow:0 -10px 18px rgba(13,22,34,.9)}
}
`;

  function style() {
    if (document.getElementById('dlCss')) return;
    const s = document.createElement('style');
    s.id = 'dlCss';
    s.textContent = CSS;
    document.head.appendChild(s);
  }

  function footer() {
    if (document.getElementById('dlBar')) return;
    // **必须先注入样式**：否则首次创建时元素还没拿到 position:fixed，
    // 会按普通块级元素排在 body 末尾（左下角、白字），
    // 直到点开弹窗调用 style() 才"跳"到右下角。这就是用户看到的割裂。
    style();
    const bar = document.createElement('div');
    bar.id = 'dlBar';
    bar.innerHTML =
      '<span id="appVer" title="程序版本号">v—</span>' +
      '<div id="dlFoot" title="使用条款与版权声明（点开可再看一遍）">免责声明</div>';
    // 播放器页底部有 #controls：直接放进控制条右端，别浮在上面挡按钮
    // （fixed 定位时它正好压在 翻译 / ⚙ / ? 上）。其它页面没有控制条，仍挂 body 走右下角。
    const host = document.getElementById('controls');
    if (host) {
      bar.className = 'inline';
      host.appendChild(bar);
    } else {
      document.body.appendChild(bar);
    }

    bar.querySelector('#dlFoot').onclick = () => show();
    // 版本号从本地服务取（项目版本，不是声明版本）；纯静态打开时显示 v—
    try {
      fetch('api/state', { cache: 'no-store' })
        .then(r => (r.ok ? r.json() : null))
        .then(d => {
          const e = document.getElementById('appVer');
          if (e && d && d.version) e.textContent = 'v' + d.version;
        })
        .catch(() => { });
    } catch (e) { /* 静态打开，忽略 */ }
  }

  function show(force) {
    style();
    if (document.getElementById('dlMask')) return;
    const m = document.createElement('div');
    m.id = 'dlMask';
    m.innerHTML = `
<div class="box">
  <h3>使用前请确认</h3>
  <div class="sub">本项目仅供个人学习与研究使用 · 请读完这 5 条再继续</div>

  <div class="key">
    <b>本项目不包含任何游戏素材</b>，也不提供素材下载地址。<br>
    仓库与安装包里没有一张图、一段语音、一句剧本原文。
  </div>

  <ol>
    <li><b>与官方无关</b>：本项目是第三方工具，与游戏开发/发行方没有任何隶属、
      合作或授权关系，也未获其认可。</li>
    <li><b>素材需自行合法获取</b>，其著作权归各自权利人所有。你使用本工具
      浏览的任何素材都不属于本项目，本项目也不对其主张任何权利。</li>
    <li><b>请勿传播素材、请勿商用、请勿高调宣传。</b>不要打包对外分发，
      不要发到公开社交平台/视频站/大群做推广，不要用于任何盈利场景
      （含付费社群、网盘拉新、接广告）。私下自用可以，扩大传播会直接提高
      你和本项目面临法律风险的概率。</li>
    <li><b>风险自负</b>：本工具按"现状"提供，不附带任何担保；因使用本工具
      （含数据丢失、设备损坏、账号风险、法律纠纷）产生的一切后果由使用者承担。</li>
    <li><b>权利人可要求下架</b>：如果你是权利人并认为本项目不当，请在仓库
      Issues 说明，作者会第一时间处理（删改或停止维护）。</li>
  </ol>

  <div class="ft">
    <button class="primary" id="dlOk">我已了解，继续使用</button>
    <button id="dlFull">查看完整声明</button>
    <span class="sub" style="margin:0">完整版见 <code>notice.html</code>（本机打开）</span>
  </div>
</div>`;
    document.body.appendChild(m);
    m.querySelector('#dlOk').onclick = () => {
      try { localStorage.setItem(KEY, '1'); } catch (e) { }
      m.remove();
      document.dispatchEvent(new CustomEvent('disclaimer:accepted'));
    };
    // 打开本地完整声明页，不跳 GitHub —— 用户可能压根没网/没仓库地址
    m.querySelector('#dlFull').onclick = () => {
      window.open('notice.html', '_blank', 'noopener');
    };
    if (!force) {
      // 非强制（回看）时点遮罩 / 按 Esc 也能关，方便继续。首次强制必须点「我已了解」。
      m.querySelector('#dlOk').textContent = '关闭';
      const close = () => {
        m.remove();
        document.removeEventListener('keydown', onKey, true);
      };
      const onKey = e => {
        // 用「我已了解 / 关闭」按钮关掉时这里也要自净：元素没了就把监听摘掉
        if (!m.isConnected) { document.removeEventListener('keydown', onKey, true); return; }
        if (e.key === 'Escape') close();
      };
      m.onclick = e => { if (e.target === m) close(); };
      document.addEventListener('keydown', onKey, true);
    }
  }

  /* ---- v1.2.7 最终版本一次性通知 ----
   * 只在「从旧版本升级上来」时由服务端标记触发（见 server/__main__.py），
   * 新装用户不打扰。必须点「已知悉」才能关闭；同一个浏览器里外壳有两个
   * iframe，只有前台那个负责弹，避免叠两层。 */
  function fnSeen() {
    try { return localStorage.getItem(FINAL_KEY) === '1'; } catch (e) { return false; }
  }

  function isBackgroundFrame() {
    try {
      if (window.parent === window) return false;
      const pw = window.parent;
      if (!pw.__SHELL__ || !pw.document || !pw.document.body) return false;
      const cls = pw.document.body.classList;
      const music = /(^|\/)music\.html(?:$|[?#])/.test(location.pathname);
      if (music && cls.contains('show-page')) return true;
      if (!music && cls.contains('show-music')) return true;
    } catch (e) { /* 跨域 / 还没加载好，按前台处理 */ }
    return false;
  }

  function showFinalNotice() {
    style();
    if (document.getElementById('fnMask')) return;
    const m = document.createElement('div');
    m.id = 'fnMask';
    m.innerHTML = `
<div class="box">
  <h3>重要通知：本项目停止更新</h3>
  <div class="sub">v1.2.7 为本项目的最后一个版本</div>

  <div class="key">
    由于本项目存在<b>版权风险</b>，作者决定停止更新，<b>v1.2.7 为最终版本</b>。
  </div>

  <ol>
    <li><b>不影响正常使用</b>：停止更新后，现有功能仍可照常使用，已安装的剧情、素材、译文和设置都会保留。</li>
    <li><b>新剧情需自行解决</b>：官方后续推出新剧情时，适配与安装可能无法再直接使用，需要自己想办法处理。</li>
    <li><b>项目文件未加密</b>：本项目所有文件都没有加密，可以自由使用 AI 工具修改、二次开发。</li>
  </ol>

  <div class="ft">
    <button class="primary" id="fnOk">已知悉</button>
  </div>
</div>`;
    document.body.appendChild(m);
    const btn = m.querySelector('#fnOk');
    btn.onclick = () => {
      if (btn.disabled) return;
      btn.disabled = true;
      btn.textContent = '请稍候…';
      try { localStorage.setItem(FINAL_KEY, '1'); } catch (e) { }
      const done = () => { m.remove(); };
      const go = () => {
        try {
          fetch('api/final-notice/ack', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: '{}', cache: 'no-store',
          }).then(done, done);
        } catch (e) { done(); }
      };
      // 进度提示留一帧，避免点下去没反馈
      setTimeout(go, 0);
    };
    // 同一浏览器另一个标签页点了「已知悉」：这边也关掉
    const onStorage = ev => {
      if (ev.key !== FINAL_KEY) return;
      window.removeEventListener('storage', onStorage);
      try { m.remove(); } catch (e) { }
    };
    window.addEventListener('storage', onStorage);
  }

  function maybeFinalNotice() {
    if (!document.body) {
      document.addEventListener('DOMContentLoaded', maybeFinalNotice, { once: true });
      return;
    }
    if (isBackgroundFrame() || fnSeen()) return;
    try { if (new URLSearchParams(location.search).has('nonotice')) return; } catch (e) { }
    fetch('api/final-notice', { cache: 'no-store' })
      .then(r => (r.ok ? r.json() : null))
      .then(d => {
        if (!d || !d.need) return;
        if (fnSeen() || isBackgroundFrame()) return;
        // 免责声明也在弹（极少见：清过本机存储的老用户）：等它点掉再弹，别叠两层
        if (document.getElementById('dlMask')) return;
        showFinalNotice();
      })
      .catch(() => { /* 静态打开 / 老服务没有这个接口：忽略 */ });
  }

  function auto() {
    try {
      if (new URLSearchParams(location.search).has('nodisclaimer')) { footer(); return; }
    } catch (e) { }
    let seen = '';
    try { seen = localStorage.getItem(KEY) || ''; } catch (e) { }
    if (!seen) {
      show(true);
      document.addEventListener('disclaimer:accepted', maybeFinalNotice, { once: true });
    } else {
      maybeFinalNotice();
    }
    footer();
  }

  return { show, auto };
})();
