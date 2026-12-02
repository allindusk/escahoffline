"""生成 web/data/charmeta.js（稀有度 / 类型 / 实装日）。

数据源：公开 Wiki（escalationheroines.wikiru.jp）抓来的 char_meta.json，字段
``r``(稀有度 SSR/SR/R) / ``d``(实装日，官方页缺，多数为空) / ``t``(所属/类型：
戦士/閃忍/神騎/魔女…)。由 tools/scrape_wiki.py 在构建时写入 server/cdn/data/char_meta.json，
或由运行时 sync_wiki 合并进 userdata/char_meta.json。

路径自适应：运行时 cwd=userdata（已种一份 char_meta.json，可能被 wiki 合并过）→
优先读它；构建时 cwd=仓库根、没有 char_meta.json → 回退读 server/cdn/data 出厂表。
names.js / charmeta.js 同理优先用 cwd，否则用仓库 web/data。

**不写中文名**：charmeta.js 随包分发，带上 zh 会让全新安装直接显示中文名
（全量包必须纯日文）。中文名只在 char_meta.json，供 server/names.py 做导出文件名
（用户可自行在 userdata 副本里补）。
"""
import io
import json
import os
import re
import sys

# 手动在 GBK 控制台跑时，最后那条「⚠ Wiki 有、names.js 没有…」会抛
# UnicodeEncodeError（文件其实已经写完，exit code 却是 1，容易被当成失败）。
try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
except Exception:                                          # noqa: BLE001
    pass

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(os.path.dirname(HERE)))
CDN_DATA = os.path.join(ROOT, "server", "cdn", "data")
WEB_DATA = os.path.join(ROOT, "web", "data")

# 名字口径与运行时**共用一份**（server/cdn/wiki.py）：以前这里自己写一套，
# 于是「Wiki 魔女チィコ / 剧本 チィコ・リョウ」这种写法差异在构建时对不上，
# 运行时却能被 regen_charmeta 的按 id 兜底救回来 —— CI 每天从零生成，
# 400 チィコ・リョウ 就因此长期没有稀有度 / 实装日（2026-12-02 用户报）。
if ROOT not in sys.path:
    sys.path.insert(0, ROOT)
from server.cdn.wiki import core_name  # noqa: E402

_cwd = os.getcwd()
if os.path.exists(os.path.join(_cwd, "names.js")):        # 运行时：cwd 即 userdata
    WEB_DATA = _cwd
_cwd_meta = os.path.join(_cwd, "char_meta.json")
META_PATH = _cwd_meta if os.path.exists(_cwd_meta) else os.path.join(CDN_DATA, "char_meta.json")
CHARMAP_OUT = os.path.join(WEB_DATA, "charmeta.js")

meta_by_name = json.load(io.open(META_PATH, encoding="utf-8"))
raw = io.open(os.path.join(WEB_DATA, "names.js"), encoding="utf-8").read()
NAMES = json.loads(raw[raw.index("{"):raw.rindex("}") + 1])

def _nk(s):
    """名字归一：NFKC（全角数字/字母转半角）、去掉空白与中点。
    不这么做 '妹の１０２４' 查不到 '妹の1024' 这条。"""
    import unicodedata
    s = unicodedata.normalize("NFKC", str(s or ""))
    return re.sub(r"[\s・·（）()]", "", s)


_norm_index = {}
_core_index = {}
for k in meta_by_name:
    _norm_index.setdefault(_nk(k), k)
    # 核心段索引：`魔女チィコ`（所属=魔女）→ `チィコ`，`チィコ・リョウ` → `チィコ`。
    # 命中多个就放弃（宁可先显示 ID，也不把稀有度贴到别人头上）。
    _core_index.setdefault(
        core_name(k, str((meta_by_name.get(k) or {}).get("t") or "")), []).append(k)

out = {}
miss_meta = 0
miss_list = []
used = set()
for cid, nm in NAMES.items():
    base = re.sub(r"\s*\(\d+\)$", "", nm)          # 去掉重名后缀
    key = base if base in meta_by_name else _norm_index.get(_nk(base))
    m = meta_by_name.get(key) if key else None
    if not m:
        # 最后兜底：唯一包含匹配（名字被加上/去掉了前缀时还能对上）
        cand = [k for k in meta_by_name if _nk(base) and
                (_nk(base) in _nk(k) or _nk(k) in _nk(base))]
        if len(cand) == 1:
            m = meta_by_name[cand[0]]
            key = cand[0]
    if not m:
        # 再兜底：核心段唯一命中。Wiki 用「所属+名」、剧本常用「名・姓」，
        # 两种写法谁也不包含谁（魔女チィコ / チィコ・リョウ），只能按核心段对齐。
        cand = _core_index.get(core_name(base)) or []
        if len(cand) == 1:
            m = meta_by_name[cand[0]]
            key = cand[0]
    if not m:
        miss_meta += 1
        miss_list.append((cid, base))
        continue
    used.add(key)
    # 只放行合法稀有度。游戏里角色只有 SSR / SR / R 三档：
    # 「サポーター」是职业、NPC 不是稀有度，都不能随包分发出去。
    _r = m.get("r", "")
    if _r not in ("SSR", "SR", "R"):
        _r = ""
    # dEst = 旧版本写错的「本机下载时间」，不是实装日，绝不随包发出去
    # （用户重装过哪个老角色，那个角色就会永久显示成重装那天，2026-11-25 反馈）。
    _d = "" if m.get("dEst") else m.get("d", "")
    rec = {"r": _r, "d": _d, "t": m.get("t", "")}
    # p = 「包日期」= 资源包**源文件**的日期（CDN Last-Modified，对所有人一致）。
    # 只在没有真实装日时才有意义；前端必须把它显示成「包日期」，不能叫实装日。
    _p = m.get("p") or ""
    if _p and not _d:
        rec["p"] = _p
    out[cid] = rec

# 只补不删：上一版 charmeta.js 里已有、这次按名字查不到的 id 原样保留。
# 运行时 regen_charmeta() 一直这么做，但 CI 是**从零生成**（直接跑本脚本），
# 名字只要差一点整条就掉 —— 2026-12-02 的 400 就是这么消失的（构建路径漏了兜底）。
# 这里补上同样的口径：除非新表明确给出这一条，否则上一版照旧沿用。
try:
    _prev_raw = io.open(CHARMAP_OUT, encoding="utf-8").read()
    _prev = json.loads(_prev_raw[_prev_raw.index("{"):_prev_raw.rindex("}") + 1])
except Exception:                                          # noqa: BLE001
    _prev = {}
kept = [c for c in _prev if c not in out and isinstance(_prev.get(c), dict)]
for c in kept:
    out[c] = _prev[c]

js = "window.__CHARMETA=" + json.dumps(out, ensure_ascii=False,
                                       separators=(",", ":")) + ";"
io.open(CHARMAP_OUT, "w", encoding="utf-8").write(js)

print(f"元数据 {len(out)} 条（沿用上一版 {len(kept)} 条），缺 meta {miss_meta}")
lost = [(c, n) for c, n in miss_list if c not in out]
if lost:
    print("⚠ 元数据里对不上名字、上一版也没有的 id：" + "、".join(
        f"{c} {n}" for c, n in lost[:8]) + ("…" if len(lost) > 8 else ""))
print(f"charmeta.js {os.path.getsize(CHARMAP_OUT) / 1024:.0f} KB")
from collections import Counter
print("稀有度分布:", dict(Counter(v["r"] for v in out.values())))
print("类型(所属)分布:", dict(Counter(v["t"] for v in out.values()).most_common(10)))

# 反方向的缺失（Wiki 有、names.js 没有）必须报出来：
# 新角色一实装 Wiki 就有，但 names.js 是本地解包剧本的产物，没解包就没这一条。
# 以前这里静默丢弃 —— 2026-11-04 新角色 メイドハータン 就是这样"抓到了却没上站"，
# 日志里只有"元数据 384 条，缺 meta 0"，看不出漏了谁。
unused = [k for k in meta_by_name if k not in used]
if unused:
    print(f"⚠ Wiki 有、names.js 没有 {len(unused)} 个（未解包/未对上 id）："
          + "、".join(unused[:8]) + ("…" if len(unused) > 8 else ""))
