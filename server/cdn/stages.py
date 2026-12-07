"""增量更新的各个阶段实现。

每个 stage 只做一件事、可单独重跑、**幂等**（已存在且体积正确的产物直接跳过）。
上层编排见 :mod:`pipeline.cli`。

关于"要不要改旧脚本"的取舍
--------------------------
本模块对新写的能力采用**新实现**，对重活采用**委派子进程**（委派意味着零行为变更）：

=====================  ==========================================
能力                   实现
=====================  ==========================================
剧本提取（单角色）     新实现（旧版会全量重写所有 char_*.js）
语音导出（单角色）     新实现（逻辑来自 export_audio_exact.py）
图片导出（按需）       新实现（旧版按 bundle 全量跑）
立绘合成               委派 ``compose_stand_all.py``（重且有落点推导）
imgmap / sfxmap        委派 ``gen_imgmap.py`` + 新写 sfxmap.js 转换
角色名 / 元数据        委派 ``extract_names.py`` + ``gen_charmeta.py``
=====================  ==========================================
"""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import sys
import time

from .. import proc

from . import select
from .config import (ARCHIVE_DIR, AUDIO, DATA, FILES_AUDIO, FILES_IMG,
                     FILES_STORY, IMG, IMG_X2, ROOT, SCRIPTS, STATE_DIR, WEB, WS,
                     add_scripts_to_path)
from .net import (_log, bundle_url, fetch_many, head, hint_for,
                  summarize_fails)

add_scripts_to_path()          # 之后才能 import unityfs_probe / parse_script

# 下面两个脚本的顶层会 import lz4 / UnityPy。**不能让它们的缺失阻止服务启动** ——
# 否则用户没装依赖时双击 启动.bat 直接闪退，既看不到「自动安装依赖」按钮，
# 也不知道缺什么。所以这里兜住：真正调用时才抛一条能看懂的错。
try:
    from parse_script import extract_jsons      # noqa: E402  (在 _scripts 目录下)
except Exception as _e:                          # noqa: BLE001
    def extract_jsons(*a, **k):
        raise RuntimeError(f"解脚本组件不可用（{_e}）：pip install UnityPy")

try:
    from unityfs_probe import parse_unityfs     # noqa: E402
except Exception as _e:                          # noqa: BLE001
    def parse_unityfs(*a, **k):
        raise RuntimeError(f"UnityFS 解析组件不可用（{_e}）：pip install lz4")

# ================================================================ 通用工具


def fetch(entries, workers: int = 48, desc: str = "bundle",
          skip: bool = True, pause_event=None, job=None,
          done_offset: int = 0, count_skipped: bool = True) -> dict:
    """下载一批资源包（``entries`` 是清单条目 dict 列表）。默认跳过已完成的。

    ``pause_event`` 由任务传入，用来支持「暂停 / 继续」。
    ``count_skipped`` 见 :func:`server.cdn.net.fetch_many`。

    **失败必须在这里就归类说清**：``fetch_many`` 只把 ``(包名, 原始异常)`` 收进
    ``fail``，而各调用点（语音 / 图片 / 公共素材）原来一律忽略它 —— 于是"语音包
    全下失败"的表现是**剧情能播、一点声音都没有**，用户完全不知道发生过什么。
    统一在这里输出「哪一类原因、几个包、怎么办」，调用点再决定要不要当致命错。
    """
    st = fetch_many(entries, workers=workers, desc=desc, skip_existing=skip,
                    pause_event=pause_event, job=job,
                    done_offset=done_offset, count_skipped=count_skipped)
    fails = st.get("fail") or []
    if fails:
        verdict = summarize_fails(fails)
        _note(f"{desc}：{verdict}", tag="cdn")
        if job is not None:
            job.log(f"⚠ {verdict}")
            hint = hint_for(fails)
            if hint:
                job.log(f"   怎么处理：{hint}")
    return st


def read_bundle(path: str) -> bytes:
    """读一个已下载的 UnityFS 包。"""
    with open(path, "rb") as f:
        return f.read()


def run_script(name: str, *args, cwd: str = WS, quiet: bool = False):
    """以子进程方式跑旧脚本，cwd 固定为 ``userdata/``。

    为什么是 ``userdata`` 而不是项目根：这些旧脚本里写的是相对路径
    ``../web/...`` 与 ``files_img`` / ``files_audio`` / ``char_story/files``。
    让 cwd 成为项目根的**直接子目录**，``../web`` 正好落到 ``<根>/web``，
    其余相对目录也正好落在 ``userdata/`` 下的缓存区 —— 于是 5 个旧脚本
    一行都不用改（这是迁移时特意保留的约定）。

    子进程强制 UTF-8：这些旧脚本里的 ``print(日文)`` 在 GBK 控制台下会抛
    ``UnicodeEncodeError``（而且往往发生在"写文件之后、打印报告时"，
    exit code 一坏，上层就会误判整步失败）。设 ``PYTHONUTF8=1`` 一并解决。
    """
    cmd = [sys.executable, os.path.join(SCRIPTS, name), *[str(a) for a in args]]
    env = dict(os.environ, PYTHONUTF8="1", PYTHONIOENCODING="utf-8")
    if quiet:
        # 走 proc.run：Windows 上不弹黑窗（否则装一部剧情会闪好几次命令行）
        p = proc.run(cmd, cwd=cwd, capture_output=True, text=True,
                     encoding="utf-8", errors="replace", env=env)
        # **一律不 print**（2026-11-17 用户要求：启动窗口里不要再出现运行日志）。
        # 这些脚本打出来的正是"用了哪个包 / 缺哪一层 / 落点来源 / Wiki 对不上的名字"
        # 之类的关键决策，全部落进 app.log；窗口里只留启动横幅。
        lines = (p.stdout or "").strip().splitlines()
        # 这些行走两边：app.log 存档 + 挂到"正在跑的那个任务"上，
        # 用户在页面里点「查看更多」就能读全文 —— 不用回启动窗口翻。
        try:
            from .. import jobs as _jobs
            _j = _jobs.current()
            if _j is not None and lines:
                _j.log_lines(lines)
        except Exception:                                      # noqa: BLE001
            pass
        try:
            from .. import log as applog
            tag = "stand" if name.startswith("compose") else name.replace(".py", "")[:10]
            applog.log(f"  [{name}] exit={p.returncode}", tag=tag)
            for ln in lines[:200]:
                applog.log("    " + ln, tag=tag)
            if len(lines) > 200:
                applog.log(f"    …（其余 {len(lines) - 200} 行略）", tag=tag)
            if p.returncode != 0 and p.stderr:
                applog.log("    stderr: " + p.stderr.strip()[-1500:], tag="script")
        except Exception:                                      # noqa: BLE001
            pass
        return p.returncode
    p = proc.run(cmd, cwd=cwd, env=env)
    return p.returncode


# ================================================================ 剧本


def _parts_from_bundle(path: str) -> list:
    """把剧本包的 adv JSON 数组解成播放器用的 ``parts``。

    **角色剧情与主线/活动/其他剧情共用这一份实现**：实测三类包内的 JSON
    schema 完全相同（FileName/StandImages/BackImages/Voices/Methods），
    只有 FileName 前缀不同（``adv_char_<cid>_<n>`` vs ``adv_<kind>_<no>_<n>``）。

    解不出来就**抛异常**，不要返回空列表：以前 0 段会被当成"解包成功"，
    写出一份空剧本，播放器里那部剧情点开一片空白，日志里却全是"完成"。
    """
    name = os.path.basename(path)
    try:
        payload, *_ = parse_unityfs(open(path, "rb").read())
    except Exception as e:                                     # noqa: BLE001
        raise ValueError(f"{name} 的 UnityFS 容器解不开"
                         f"（{str(e)[:80]}）") from e
    try:
        objs = extract_jsons(payload)
    except Exception as e:                                     # noqa: BLE001
        raise ValueError(f"{name} 里的剧本数据读不出"
                         f"（{str(e)[:80]}）") from e
    parts = []
    for o in objs:
        methods = []
        for m in o["Methods"]:
            # 保留全部演出指令（时序必需），只剔除空字符串字段压缩体积
            methods.append({k: v for k, v in m.items() if v != ""})
        parts.append({
            "file": o["FileName"],
            "stand": o.get("StandImages", []),
            "full": o.get("StandFullImages", []),
            "back": o.get("BackImages", []),
            "cg": o.get("EventImages", []),
            "music": o.get("Musics", []),
            "sound": o.get("Sounds", []),
            "voices": o.get("Voices", []),
            "methods": methods,
        })
    if not parts:
        raise ValueError(f"{name} 里没有任何剧本数据（0 段）"
                         "—— 官方可能换了打包格式")
    parts.sort(key=lambda p: int(p["file"].rsplit("_", 1)[1]))
    return parts


def _count_lines(parts: list) -> int:
    return sum(1 for p in parts for m in p["methods"] if m.get("Method") == "ShowMessage")


#: 只要出现其中一条，就说明这个包有**看得见的内容**（哪怕一句台词都没有）。
#: 漫画活动（官方把整集画成 CG 逐格翻页）只有 ShowEventCg，没有 ShowMessage。
VISUAL_METHODS = frozenset((
    "ShowEventCg", "ShowBackground", "ShowStand", "ShowScreenEffect", "PlayMovie",
))


def _has_visual(parts: list) -> bool:
    """包里有画面演出吗（不依赖台词）。用于区分「空占位包」与「无台词剧情」。"""
    return any(m.get("Method") in VISUAL_METHODS
               for p in parts for m in (p.get("methods") or []))


#: 纯标题段（``_0``）里只会出现这几种指令。出现画面指令就不是标题段
#: （``event_38`` / ``event_40`` 的 ``_0`` 是标题动画，``other_1`` 是 26 句说明），
#: 台词超过 3 句同理（最多是几名角色各念半句拼标题，见 :func:`_part_title`）。
TITLE_ONLY_METHODS = frozenset(("WaitMotion", "ShowMessage", "ShowMessageWindow",
                                "VOICE", "PlayVoice"))


def _is_title_part(parts: list) -> bool:
    """``parts[0]`` 是不是那种「只有一句标题、没有任何画面」的标题段。"""
    if len(parts) < 2:
        return False
    p0 = parts[0]
    if not str(p0.get("file") or "").endswith("_0"):
        return False
    ms = p0.get("methods") or []
    if any(m.get("Method") not in TITLE_ONLY_METHODS for m in ms):
        return False
    return sum(1 for m in ms if m.get("Method") == "ShowMessage") <= 3


def merge_title_part(parts: list) -> tuple:
    """把 ``_0`` 标题段并进第 1 段，返回 ``(新 parts, 标题文本)``。

    官方剧本包里 ``_0`` 段只是**目录标题**：一句「別次元から来たあのこ」加一条念
    标题的语音，没有任何画面（实测 83 个包：这段只用 WaitMotion / ShowMessageWindow
    / ShowMessage / VOICE 四种指令）。真正的标题演出 —— logo 背景 + ``タイトルロゴ``
    立绘 + **同一条语音** —— 在 ``_1`` 段开头。

    旧数据把 ``_0`` 当独立一段播，于是：第 1 段黑屏只飘一句字幕，第 2 段 logo 出来
    时消息窗口已经关掉（没字幕），同一句语音还连放两遍。用户 2026-11-14 报的
    「活动剧情应该只有八段，第一第二段该合在一起」就是它。

    合并规则（顺序即优先级）：
      1. ``_1`` 里播了同一条语音 → 标题字幕插到那条 ``PlayVoice`` 之后（字幕与 logo 同步），
         并丢掉标题段自己的 VOICE（不重复播）；
      2. ``_1`` 没有这条语音，但前 20 条里有 ``PlayVoice``（念标题的那条）→ 插到它之后；
      3. 都对不上（``_1`` 直接进正文，如 event_16 / event_24）→ 标题字幕放在正文最前面
         当片头字幕，语音照原样保留（不与别人的语音重叠）。
    空标题段（``Methods`` 为空，如 event_25 / event_29）直接消失，不插任何东西。

    **幂等**：合并后 ``parts[0].file`` 不再是 ``_0``，再调一次原样返回（返回的空标题
    也不会覆盖调用方已有的标题）。
    """
    parts = list(parts or [])
    if not _is_title_part(parts):
        return parts, ""
    title = _part_title(parts)
    p0, p1 = parts[0], parts[1]
    m0 = p0.get("methods") or []
    m1 = p1.get("methods") or []
    v0 = {m.get("Voice") for m in m0
          if m.get("Method") == "VOICE" and m.get("Voice")}
    at, same = -1, False
    for i, m in enumerate(m1[:20]):
        if m.get("Method") != "PlayVoice" or not m.get("Voice"):
            continue
        if at < 0:
            at = i                              # 兜底：念标题的那条语音
        if m.get("Voice") in v0:
            at, same = i, True
            break
    if v0 and not same:
        at = -1                                 # 语音对不上：别插进别人的语音里
    ins = [m for m in m0 if m.get("Method") != "WaitMotion"]
    if not title:
        # 取不到标题 = 那句是占位词（event_91 的「タイトルコール」）或官方乱码
        # （event_95 / main_47）—— 不是正文台词，别搬进第 1 段当字幕，整段丢掉
        ins = []
    if same:
        ins = [m for m in ins if m.get("Method") != "VOICE"]
    merged = dict(p1)
    merged["methods"] = list(m1[:at + 1]) + ins + list(m1[at + 1:])
    for k in ("voices", "stand", "full", "back", "cg", "music", "sound"):
        a, b = list(p0.get(k) or []), list(p1.get(k) or [])
        merged[k] = b + [x for x in a if x not in b]
    return [merged] + [dict(p) for p in parts[2:]], title


def extract_scenario(cid, force: bool = False) -> str | None:
    """从已下载的剧本包解出精简 JSON，写 ``web/data/char_<id>.js``。

    与 ``extract_scripts.py`` 完全等价的输出结构（连 key 顺序都一致），
    只是加了单角色粒度——旧脚本每次都会把 383 个角色的文件全部重写一遍，
    那样会把本地改过的东西冲掉，不能用在增量链路里。
    """
    src = os.path.join(FILES_STORY, f"bundle_scenarioscript_char_{cid}")
    if not os.path.exists(src):
        # 必须落盘：GUI 用户看不到控制台，而出事时"文件到底在不在"是第一判据。
        _say(f"  缺少剧本包：{src}", tag="story")
        return None
    out_path = os.path.join(DATA, f"char_{cid}.js")
    if os.path.exists(out_path) and not force:
        print(f"  已存在 {os.path.basename(out_path)}（--force 可重解）")
        return out_path

    parts = _parts_from_bundle(src)
    data = {"id": int(cid), "parts": parts}
    select.dump_char(cid, data)
    print(f"  char_{cid}.js：{len(parts)} 段 / {_count_lines(parts)} 句")
    return out_path


def extract_adv(kind: str, no, force: bool = False) -> str | None:
    """解非角色剧情 -> ``web/data/adv_<kind>[_<no>].js``。

    tutorial / op 是**单个整包**（``no=None``，包名不带编号，包内分别 28 / 5 段），
    其余类型按编号一部一包。
    输出结构与角色剧本**同构**（都有 ``parts[].methods``），播放器因此不需要
    第二套渲染逻辑；额外多出 ``id/kind/no`` 三个自描述字段，便于列表与译文命名。
    """
    key = select.story_key(kind, no)
    name = (f"bundle_scenarioscript_{kind}" if no is None
            else f"bundle_scenarioscript_{kind}_{no}")
    src = os.path.join(FILES_STORY, name)
    if not os.path.exists(src):
        _say(f"  缺少剧本包：{src}", tag="story")
        return None
    out_path = os.path.join(DATA, key + ".js")
    if os.path.exists(out_path) and not force:
        print(f"  已存在 {os.path.basename(out_path)}（--force 可重解）")
        return out_path

    parts, title = merge_title_part(_parts_from_bundle(src))
    data = {"id": key, "kind": kind, "no": no, "parts": parts}
    if title:
        # 标题段被并掉了，标题文本必须跟着存下来 —— 否则侧栏会退回「活动剧情 第N话」
        data["title"] = title
    select.dump_story(key, data)
    print(f"  {key}.js：{len(parts)} 段 / {_count_lines(parts)} 句")
    return out_path


def _first_line(parts: list, limit: int = 34) -> str:
    """取第一句「像台词」的话，做列表副标题（跳过「……」这类纯标点）。"""
    for p in parts[:3]:
        for m in p["methods"]:
            if m.get("Method") != "ShowMessage":
                continue
            s = " ".join(str(m.get("Message") or "").split())
            if len(s) < 5:
                continue
            if not any(ch.isalnum() for ch in s):
                continue
            return s[:limit] + ("…" if len(s) > limit else "")
    return ""


#: 主线三部的「序章」= ``bundle_scenarioscript_op`` 里的某几段（没有独立剧本包）。
#: 用**首句**定位段号，官方以后追加段也不会错位。
#: 首句来源：用户在游戏里逐部核对过的三句。
PROLOGUES = [
    ("0", "第1部 序章", 0.0, "トキサダ……トキサダ"),
    ("0b", "第2部 序章", 23.5, "はぁっ、はぁっ"),
    ("0c", "第3部 序章", 44.5, "あの激しい戦いから"),
]


#: ``_0`` 段里的「〇名札（角色）」说话人前缀 —— 标题显示时要剥掉
NAME_TAG_RE = re.compile(r"^[〇○]?名札（[^）]{1,24}）\s*")

#: ``_0`` 段里这些是**占位/演出提示**，不是标题（event_91 的 ``_0`` 就是「タイトルコール」，
#: 不挡掉的话侧栏会显示一行「タイトルコール」当标题）。
TITLE_PLACEHOLDER = {"タイトルコール", "タイトル", "アイキャッチ", "オープニング",
                     "オープニングムービー", "つづく", "おわり", "完", "ＥＮＤ", "END"}


def _squash(s: str) -> str:
    """去掉引号与空白，只用于「这几句是不是同一个标题的分解」的判断。"""
    return re.sub(r"[「」『』\s]", "", s)


#: 「UTF-8 被当 cp932 读」的乱码特征字（正常日文里几乎不会连出现）
MOJIBAKE_RE = re.compile(r"[縲繧繝繿譁隸隹]")


def _repair_mojibake(s: str) -> str:
    """官方数据里个别标题行是双重编码的乱码，能还原就还原，还原不了给空串。

    实测只有**两处**（``adv_main_47_0`` / ``adv_event_95_0`` 的标题行），其余
    2000+ 句正文都正常，属于官方自己的录入问题，不是解析错。原始字节丢了、
    还原出来还带 ``?`` 的，就返回空串让调用方回退（这两条的标题已在
    ``data/story_titles.json`` 里按封面横幅重新识读）。
    """
    if not MOJIBAKE_RE.search(s):
        return s
    try:
        fixed = s.encode("cp932").decode("utf-8", "replace")
    except Exception:                                          # noqa: BLE001
        return ""
    if "\ufffd" in fixed or "?" in fixed:
        return ""
    return fixed


def _part_title(parts: list) -> str:
    """``_0`` 段（标题段）里的文本就是**章节/活动的标题**。

    三条实测事实（都拿原始剧本包核对过）：

    1. 剧本 JSON 只有 9 个字段（FileName / 各类 Images / Methods…），**没有
       title 字段** —— 文字标题只可能来自 ``_0`` 段里 ``ShowMessage`` 的那句。
    2. 大量包**根本没有** ``_0`` 段（如 ``bundle_scenarioscript_event_41`` 里只有
       ``_1``..``_8``），或者 ``_0`` 段存在但 ``Methods`` 为空（``main_24_0``）。
       这些章节的标题在官方数据里是**图片**（活动 logo / 章节横幅 / 剧本内
       ``ShowStand`` 的 ``GroupId="タイトルロゴ"``），没有任何可读文本，
       不是提取漏了 —— 拿不出来就是拿不出来。
    3. 有 ``_0`` 段的包里台词**不一定只有一句**：有的标题由多名角色各念半句
       （「魔女が西向きゃ」「尾は東」），最后一句是拼好的完整标题；有的带
       「〇名札（角色）」前缀（event_79）。以前要求 ``== 1`` 句，这类标题被整体
       丢掉，于是侧栏退回「活动剧情 第N话」。

    例：``adv_main_1_0`` = 「超昂戦士、始動！」、``adv_event_1_0`` = 「別次元から来たあのこ」。
    """
    if len(parts) < 2:          # 单段包：那段是正文，不是标题段
        return ""
    p0 = next((p for p in parts if str(p.get("file", "")).endswith("_0")), None)
    if not p0:
        return ""
    raw = [" ".join(str(m.get("Message") or "").split())
           for m in p0.get("methods") or [] if m.get("Method") == "ShowMessage"]
    uniq = []
    for msg in raw:
        t = _repair_mojibake(NAME_TAG_RE.sub("", msg).strip())
        if t.strip("「」\"' ") in TITLE_PLACEHOLDER:
            continue
        if len(t) >= 2 and t not in uniq:
            uniq.append(t)
    if not uniq:
        return ""
    if len(uniq) > 1:
        # 只接受「拆句」：最长那句必须把其它几句都包含进去（拼好的完整标题），
        # 否则就是正文（比如 adv_other_1_0 是 26 句人気投票说明），不能当标题。
        longest = max(uniq, key=len)
        flat = _squash(longest)
        if len(uniq) > 3 or len(longest) > 60 or \
                any(_squash(u) not in flat for u in uniq if u is not longest):
            # 例外：**对句标题**。官方会把一个标题拆成两半分别念（标题段里没有
            # 拼好的第三句），例如 adv_event_99_0 =
            # 「包む夢」「抗う鼓動」→ 官方一览写「包む夢、抗う鼓動」。
            # 判据收得很紧（2~3 句、每句都带引号、每句 ≤24 字、合计 ≤40 字），
            # 正文（adv_other_1_0 那种 26 句不带引号的说明）不会误判成标题。
            inner = [u.strip('「」『』"\' ') for u in uniq]
            if (2 <= len(uniq) <= 3
                    and all(re.fullmatch(r"[「『].+[」』]", u) for u in uniq)
                    and all(2 <= len(x) <= 24 for x in inner)
                    and sum(len(x) for x in inner) <= 40):
                return "、".join(inner)
            return ""
        uniq = [longest]
    # 「A」「B」→ A B：多人各念半句的标题拼起来要留个分隔，别粘成一坨
    return re.sub(r"」\s*「", " ", uniq[0]).strip("「」\"' ")


#: **漫画活动**的标题只存在于图片名里：``イベ_漫画_<漫画名>_<话>_<格>``。
#: Live2D 立绘/CG 的名字是 cp932 的十六进制串（如 ``83438378`` = イベ），
#: 解码后就能拿到「ゲーミング神騎」「ゆるかれ出張版」这类文字标题。
MANGA_NAME_RE = re.compile(r"イベ[_\uff3f]漫画[_\uff3f]([^_\uff3f]+)")


def _hex_jp(seg: str) -> str:
    """把图片名里的一段十六进制按 cp932 解回日文；不是日文就原样返回。"""
    if not seg or len(seg) % 2 or not re.fullmatch(r"[0-9A-Fa-f]+", seg):
        return seg
    try:
        b = bytes.fromhex(seg)
    except ValueError:
        return seg
    if not any(x >= 0x80 for x in b):           # 4011 / 0001 这种编号不算日文
        return seg
    out = []
    i = 0
    while i < len(b):
        c = b[i]
        if c < 0x80:
            out.append(chr(c))
            i += 1
            continue
        if i + 1 < len(b):
            try:
                out.append(b[i:i + 2].decode("cp932"))
                i += 2
                continue
            except Exception:                                      # noqa: BLE001
                pass
        out.append("?")
        i += 1
    return "".join(out)


def _dec_image_name(name: str) -> str:
    """``83438378_969F89E6_...`` → ``イベ_漫画_...``（全角下划线归一成半角）。"""
    s = str(name or "").replace("\uff3f", "_")
    return "_".join(_hex_jp(x) for x in s.split("_"))


def _manga_title(parts: list) -> str:
    """从图片名里认出漫画活动的标题（最常出现的那个）。

    为什么需要：漫画式活动（event_42/52 = ゲーミング神騎、59 = ゆるかれ出張版、
    96 = ブレイジング戦士）整集**没有一句台词**、也没有 ``_0`` 标题段，官方把
    标题只写在了图片资源的名字里。以前这类条目只能显示「活动剧情 第N话」，
    被误当成"没名字的活动"（2026-11-23 用户反馈）。
    同一个包里会混入共用背景（如 96 里也有一张 ゲーミング神騎 的背景），所以按
    出现次数取最高，不取第一个。
    """
    cnt = {}
    for p in parts or ():
        for k in ("cg", "stand", "back", "full"):
            for nm in p.get(k) or ():
                for m in MANGA_NAME_RE.finditer(_dec_image_name(nm)):
                    name = m.group(1).strip()
                    if name:
                        cnt[name] = cnt.get(name, 0) + 1
    if not cnt:
        return ""
    return max(cnt.items(), key=lambda kv: (kv[1], len(kv[0])))[0]


def load_story_titles() -> dict:
    """读剧情标题表 ``data/story_titles.json`` → ``{"titles": {...}, "event_order": {...}}``。

    为什么需要这张表：官方剧本包里没有 title 字段，很多章节连 ``_0`` 标题段都没有，
    标题只存在于封面横幅图的美术字里（见 :func:`_part_title`）。这些标题与剧本包解耦
    放在数据文件里 —— 改标题不用重新下载/解析资源，也不用改代码。

    ``event_order`` 是 ``adv_event_<n>`` → 官方一览里的**发表顺序**。注意这不是资源包编号：
    用户提供的「イベント01…」是剧情上线的时间顺序，而 bundle 是按批次打包的，两者无关
    （实测 ``adv_event_4`` 是官方第 16 个活动、``adv_event_9`` 是第 2 个）。所以这个对应
    只能显式记；它同时当活动列表的排序键，因为官方顺序才是用户认知里的顺序。
    """
    path = os.path.join(os.path.dirname(os.path.abspath(__file__)),
                        "data", "story_titles.json")
    try:
        with open(path, encoding="utf-8") as f:
            d = json.load(f)
    except Exception:                                          # noqa: BLE001
        return {"titles": {}, "event_order": {}}
    return {"titles": d.get("titles") or {},
            "event_order": d.get("_event_order") or {}}


def sync_advindex() -> int:
    """把已接入的非角色剧情汇总成 ``web/data/advindex.js``（侧栏列表数据源）。"""
    info = load_story_titles()
    titles = info["titles"]
    ev_order = info["event_order"]

    #: 包号 → 官方发表顺序（从标题表的 ``_event_order`` 反解）。
    #: 给"官方一览里根本没有"的活动（漫画活动等）**就地插值**用：只在相邻两个
    #: 已知包号之间取中点。包号是 bundle 批次号，相邻批次基本同期，所以局部插值
    #: 是可靠的；而"包号 + 0.5"是把批次号当发表序号用，两者不同源，一旦脱节
    #: 就会把那部活动扔到与它无关的第 N 个活动位置上（2026-11-24 审计）。
    _ev_pack: dict[int, float] = {}
    for _k, _v in (ev_order or {}).items():
        _m = re.fullmatch(r"adv_event_(\d+)", str(_k))
        if _m and isinstance(_v, (int, float)):
            _ev_pack[int(_m.group(1))] = float(_v)

    def _event_order_guess(no) -> float:
        """没有官方顺序时的排序键：夹在最近的已知前后包之间取中点。

        两侧都有 → 中点；只有一侧 → 该侧 +0.5 / -0.5；表里一条都没有 → 包号 + 0.5。
        返回值一定落在已知区间**内部**，不会跑到本类最前面或最后面去。
        """
        n = int(no)
        lo = max([p for p in _ev_pack if p < n], default=None)
        hi = min([p for p in _ev_pack if p > n], default=None)
        if lo is not None and hi is not None:
            a, b = _ev_pack[lo], _ev_pack[hi]
            if b > a:
                # 线性插值而不是死取中点：同一区间里有多部（实测 51 / 52 两包）
                # 时各得各的位置，不会撞成同一个 order 只能靠 ID 兜底。
                # 再夹进 (a, b) 开区间，保证不越到相邻已知活动的位置上。
                t = (n - lo) / float(hi - lo)
                return round(min(max(a + (b - a) * t, a + 0.01), b - 0.01), 3)
            return a + 0.5            # 表本身非单调（人工校对的顺序）→ 跟在其后
        if lo is not None:
            return _ev_pack[lo] + 0.5
        if hi is not None:
            return _ev_pack[hi] - 0.5
        return n + 0.5

    rows = []
    #: 本次判定为「空占位包」的 key（2 段 0 句，官方还没放内容）。合并旧目录时要把
    #: 它们剔掉，否则上次留在磁盘上的空条目会被原样保留（一行点不开的废条目）。
    skipped = set()
    for fn in os.listdir(DATA):
        if not select.PAT_ADV_FILE.fullmatch(fn):
            continue
        key = fn[:-3]
        try:
            d = select.load_story(key)
        except Exception as e:                             # noqa: BLE001
            # 不能静默 continue：包坏了用户只看到「装了却没在列表里」，日志里啥也
            # 没有，只能靠猜。记一条，排查时直接定位是哪个包、什么错。
            _note("advindex：%s 读取失败，已跳过（%s: %s）"
                  % (key, type(e).__name__, e), tag="adv")
            continue
        vdir = os.path.join(AUDIO, key)
        kind = d.get("kind") or key.split("_")[1]
        n = d.get("no")
        # 标题段（``_0``）要先算标题、再并进第 1 段：播放器里它不再是一段，
        # 列表上的「N 段」也得跟播放器一致（见 merge_title_part 的说明）。
        _title = d.get("title") or titles.get(key) or _part_title(d["parts"])
        d = dict(d, parts=merge_title_part(d["parts"])[0])
        # 空占位包（官方只放了包壳）不要进列表 —— 否则就是一行点不开的空条目。
        # 判定**不能只看台词数**：漫画活动（event_42 / 51 / 52 / 59 / 96）整集没有
        # 一句 ShowMessage，内容全在 ShowEventCg 逐格翻页里，那是能看的。
        # 只看台词会把它们当空包剔掉 → 资源管理显示「已安装」、播放器侧栏却永远
        # 没有它们（2026-11-06 用户遇到的矛盾：还附带一条"发现 5 部新剧情（未下载）"）。
        _n_lines = _count_lines(d["parts"])
        _visual = _has_visual(d["parts"])
        if _n_lines == 0 and not _visual:
            skipped.add(key)
            continue
        # 「漫画」判定：整集一句台词都没有、但有 CG 可看（官方漫画式活动，
        # 内容全在 ShowEventCg 逐格翻页里）。前端据此把没有文字标题的条目
        # 显示成「漫画剧情 第N话」，并在详情里挂「漫画剧情」标签
        # （2026-11-23 用户要求；event_42/51/52/59/96 就是这一类，
        #  官方资源里连标题都没有，只有横幅美术字）。
        _manga = bool(_n_lines == 0 and _visual)
        # 漫画活动没有 ``_0`` 标题段，标题只写在图片名里（イベ_漫画_<名>）。
        # 能认出来就用「漫画 <名>」当标题，认不出就交给前端显示「漫画剧情 第N话」。
        if _manga and not _title:
            _m_sub = _manga_title(d["parts"])
            if _m_sub:
                _title = "漫画 " + _m_sub
        # 封面：章节标题横幅（游戏里标题本身就是图，没有文本资源）
        # 不用 int(n)：序章拆出来的编号是 0 / 0b / 0c，对应 main_0 / main_0b / main_0c.webp
        cover = ""
        if n is not None:
            rel = f"media/img/story/{kind}_{n}.webp"
            if os.path.exists(os.path.join(WEB, rel)):
                cover = rel
        # 排序键。序章这类由数据手工指定（0 / 23.5 / 44.5 插在部与部之间），
        # 普通章节就是章号；活动例外 —— 官方一览的**发表顺序**才是用户认知的顺序，
        # adv_event_<n> 是 bundle 批次号（1、4、6、16、7… 跳着走），按它排列表是乱的。
        # 官方一览里没有的活动（漫画活动、还没登记的新活动）走 _event_order_guess：
        # 按**相邻已知包号**插值，落在已知区间内部，补上官方顺序后自动归位。
        if d.get("order") is not None:
            order = d["order"]
        elif ev_order.get(key):
            order = ev_order[key]
        elif isinstance(n, (int, float)):
            order = _event_order_guess(n) if kind == "event" else n
        else:
            order = 0
        rows.append({
            "key": key,
            "kind": kind,
            # tutorial / op 无编号，no = None（前端不显示「第X话」）
            "no": n,
            # 优先级：剧本自带的 title（序章这类）> 标题表 > ``_0`` 段台词。
            # 标题表放中间：它只在剧本完全没有标题时补位，不会盖掉剧本里的文本。
            "title": _title,
            "order": order,
            "cover": cover,
            "first": _first_line(d["parts"]),
            "parts": len(d["parts"]),
            "lines": _n_lines,
            "manga": _manga,
            # voices = 剧本引用数；voiceRes = 本地实际可播的语音文件数。
            # 主线/活动目前拿不到语音资源（见 README），播放器据 voiceRes 决定
            # 要不要发 audio 请求，避免每句都 404。
            "voices": sum(len(p.get("voices") or []) for p in d["parts"]),
            "voiceRes": len([f for f in os.listdir(vdir) if f.endswith(".m4a")])
            if os.path.isdir(vdir) else 0,
        })
    def _ord(r):
        v = r.get("order")
        return v if isinstance(v, (int, float)) else 0

    # ---- 主线三部的「序章」：不是独立剧本包，而是 op 包里的三段 ----
    # 以前我把它们拆成 adv_main_0 / 0b / 0c 三个独立数据文件，结果用户那边
    # **永远显示"未下载"且资源管理里也装不了**（清单里根本没有这个单元）。
    # 现在改成"指向 adv_op 的第 i 段"，状态与资源都跟着 adv_op 走。
    op = os.path.join(DATA, "adv_op.js")
    if os.path.exists(op):
        try:
            opd = select.load_story("adv_op")
            parts = opd["parts"]
            vdir = os.path.join(AUDIO, "adv_op")
            hits = []
            for no, title, order, needle in PROLOGUES:
                i = next((k for k, p in enumerate(parts)
                          if needle in _first_line([p], 60)), None)
                hits.append((no, title, order, i))
            for k, (no, title, order, i) in enumerate(hits):
                if i is None:
                    continue
                # 一「部」的序章在 op 包里往往不止一段（游戏里第1部序章就是 2 段，
                # 用户核对过）。归属规则：从本部起始段到**下一部起始段之前**都算它，
                # 最后一部一直取到包尾。这样 op 包 5 段 = 第1部 2 段 + 第2部 1 段
                # + 第3部 2 段，不再出现「第1部序章里塞了别部剧情」。
                nxt = next((h[3] for h in hits[k + 1:] if h[3] is not None), len(parts))
                seg = parts[i:max(i + 1, nxt)]
                cover = f"media/img/story/main_{no}.webp"
                rows.append({
                    "key": "adv_op",
                    "kind": "main",
                    "no": no,
                    "part": i,                      # 从 op 包的第 i 段开始播
                    "title": title,
                    "order": order,
                    "manga": False,
                    "cover": cover if os.path.exists(os.path.join(WEB, cover)) else "",
                    "first": _first_line([parts[i]]),
                    # 本部序章实际占的段数（播放器据此把段标签裁到这几段）
                    "parts": len(seg),
                    "lines": _count_lines(seg),
                    "voices": sum(len(p.get("voices") or []) for p in seg),
                    "voiceRes": len([f for f in os.listdir(vdir) if f.endswith(".m4a")])
                    if os.path.isdir(vdir) else 0,
                })
        except Exception:                                   # noqa: BLE001
            pass

    # ---- 合并式写回（2026-11-03 修，别改回整份重写） ----
    # 本机 ``web/data`` 里只有**用户自己装过**的 ``adv_*.js``，而出厂 ``advindex.js``
    # 是**完整章节目录**（含没装的章节）。安装页的章节名、标题横幅、段数全从这张表取。
    # 以前这里整份重写 → 用户只要装一部非角色剧情，主线/活动/其他列表就从「全部章节」
    # 塌成「就装了那一部」（1.0.7 实测：225 条变 1 条，安装页只剩「第1部 第1章」
    # 这种编号占位名、横幅全空）。现在按 (key, part) 合并：
    # 本次算得出的条目覆盖同键旧条目，旧目录里其余条目原样保留 —— 只增改、不删。
    p = os.path.join(DATA, "advindex.js")
    old = []
    try:
        with open(p, encoding="utf-8-sig") as f:
            raw = f.read()
        old = json.loads(raw[raw.index("=") + 1:].strip().rstrip(";")) or []
        if not isinstance(old, list):
            old = []
    except Exception:                                       # noqa: BLE001
        old = []                                            # 文件不在/坏了 → 就是全量重建

    def _rowkey(r):
        return (r.get("key"), r.get("part", 0))

    have = {_rowkey(r) for r in rows}
    kept = [r for r in old
            if _rowkey(r) not in have and r.get("key") not in skipped]
    merged = rows + kept
    merged.sort(key=lambda r: (select.ADV_KINDS.index(r["kind"])
                               if r["kind"] in select.ADV_KINDS else 9, _ord(r)))
    with open(p, "w", encoding="utf-8") as f:
        f.write("window.__ADV=" + json.dumps(merged, ensure_ascii=False,
                                             separators=(",", ":")) + ";")
    print(f"  advindex.js：{len(rows)} 部本机剧情 + 保留目录 {len(kept)} 条 "
          f"= {len(merged)} 条")
    return len(merged)


def sync_othereps(job=None) -> int:
    """装完一部「其他」剧情后，按**剧本内容**判定它属于哪个游戏入口，补进 othereps.js。

    为什么要在运行时做：``web/data/othereps.js`` 是构建期产物
    （``tools/build_other_episodes.py``），里面只有"发版时已经存在"的包。官方新上
    ``adv_other_77`` 之后，用户装上了它，侧栏「其他」里要么看不到、要么只能挂在
    「未归类」。

    而**归属其实不需要关联表**：``tools/other_taxonomy.py`` 的 ``classify_pack()``
    本来就是纯内容规则 ——
      · 2 段包 + 正文出现 BOSS 名（按出现次数取最高）→ 该 RAID 入口，来襲/退場 そのN；
      · 2 段包 + 「殲滅 / 敵の集団 / 侵略者」→ 殲滅戦 -STAMPEDE-（そのN 顺延）；
      · 正文写「4月1日 / エイプリル」→ エイプリルフール；自报「N周年」→ 記念イベント；
      · 多段包 + 立绘职种单色（≥2 票且全票一致）→ 広域戦 对应职种；
      · 都不匹配 → 入口 -1「未归类（新剧情）」，可播、不丢、也不塞错。
    所以这里直接复用同一张规则表（同一份代码、同一套判定），**不需要人工维护
    "包号 → 入口"的关联表**。下次 ``adv_other_78`` 是殲滅戦还是周年，照样按正文判。

    只做**增量合并**：已装、这次新认出来的包才补进去；``othereps.js`` 里原有条目
    （包括用户没装的包、人工校对过的话名）一律不动。
    """
    out = os.path.join(DATA, "othereps.js")
    groups = _read_js_list(out)
    covered = set()
    ungrouped = set()          # 上次只归到「未归类」的包，规则补强后要重试
    for g in groups:
        gno = g.get("no")
        for e in (g.get("eps") or []):
            k = str(e.get("k") or "")
            if k.startswith("adv_other_") and k[10:].isdigit():
                no = int(k[10:])
                covered.add(no)
                if str(gno) == "-1":
                    ungrouped.add(no)
    local = set()
    try:
        for fn in os.listdir(DATA):
            if fn.startswith("adv_other_") and fn.endswith(".js") \
                    and fn[10:-3].isdigit():
                local.add(int(fn[10:-3]))
    except OSError:
        return 0
    # 只认了「未归类」的包也重算一遍：这些条目的名字是「新剧情 包NN 第i段」，
    # 没有人工校对价值，规则补强后应该重新归位。
    # 2026-11-23 用户反馈「其他剧情 第80话没被自动归类」，实际是 adv_other_80
    # （6 周年）装在了 sync_othereps 上线之前，之后再没人给它归类。
    todo = sorted((local - covered) | (local & ungrouped))
    if not todo:
        return 0                      # 常态：没有新包就不碰文件（零开销）

    tools_dir = os.path.join(ROOT, "tools")
    if tools_dir not in sys.path:
        sys.path.insert(0, tools_dir)
    try:
        import other_taxonomy as OT
    except Exception as e:                                     # noqa: BLE001
        print(f"  [othereps] 无法载入归类规则（{e}），跳过")
        return 0
    # plan() 里已经包含"表里没有的包"的自动归类结果（_auto_rows → classify_pack）。
    # plan() 整棵崩掉时（历史上 other_80 的 `_rank` KeyError 就是这样）退回**逐包**
    # 判定：至少把这次要补的包归进去，剩下的宁可挂「未归类」也不能什么都不写。
    try:
        rows = OT.plan()
    except Exception as e:                                     # noqa: BLE001
        print(f"  [othereps] 归类表计算出错（{type(e).__name__}: {e}），改为逐包判定")
        rows = []
        st = OT._state([])
        for no in todo:
            try:
                parts = OT.read_js(os.path.join(OT.DATA, "adv_other_%d.js" % no))["parts"]
                got, _conf, _why = OT.classify_pack(no, parts, st)
            except Exception:                                  # noqa: BLE001
                parts, got = [], None
            if not got:
                got = [(no, i, -1, "新剧情 包%d 第%d段" % (no, i + 1))
                       for i in range(len(parts))]
            rows += got

    parts_cache: dict = {}

    def _parts(no: int):
        if no not in parts_cache:
            path = os.path.join(OT.DATA, "adv_other_%d.js" % no)
            parts_cache[no] = OT.read_js(path)["parts"]
        return parts_cache[no]

    def _cast(part) -> str:
        """该段出场最多的立绘组（悬停提示里的「主要人物」）"""
        import collections
        c = collections.Counter(
            str(m["GroupId"]) for m in part["methods"]
            if m.get("GroupId") and m.get("Method") == "ShowStand"
            and str(m["GroupId"]) != "タイトルロゴ")
        return (c.most_common(1) or [("", 0)])[0][0]

    # 重算之前先把这些包的旧条目摘掉（否则会和这次新归的多出一条，同一话出现两遍）
    if todo:
        allset = set(todo)
        for g in groups:
            g["eps"] = [e for e in (g.get("eps") or [])
                        if not (str(e.get("k") or "").startswith("adv_other_")
                                and str(e["k"])[10:].isdigit()
                                and int(str(e["k"])[10:]) in allset)]
        groups = [g for g in groups if g.get("eps")]
    added = 0
    by_no = {g.get("no"): g for g in groups}
    for no, i, entry, title in rows:
        if no not in todo:
            continue
        g = by_no.get(entry)
        if g is None:
            g = {"no": entry, "name": OT.ENTRIES.get(entry, "其他"), "eps": []}
            groups.append(g)
            by_no[entry] = g
        try:
            part = _parts(no)[i]
        except Exception:                                      # noqa: BLE001
            continue
        # v = 这一段的语音条数（0 = 官方没配语音），播放器侧栏据此标「无语音」
        g["eps"].append({"k": "adv_other_%d" % no, "i": i, "t": title,
                         "n": len(OT.messages(part)), "v": len(part.get("voices") or []),
                         "c": _cast(part)})
        added += 1
    if not added:
        return 0

    # 排序用字典查：入口不在 ORDER 里时（自动归类引入了新入口）index() 会抛异常
    oi = {e: i for i, e in enumerate(OT.ORDER)}
    groups.sort(key=lambda g: oi.get(g.get("no"), len(oi)))
    if not _write_js_obj(out, "__OTHER_EPS", groups):
        # 内容没变（例如上一轮就只归到「未归类」、这次重算结果一样）：
        # 不算新增、也不碰文件 mtime，避免 /api/dataver 一直报"数据变了"。
        return 0
    names = "、".join(g["name"] for g in groups
                      if any(str(e.get("k") or "")[10:].isdigit()
                             and int(str(e["k"])[10:]) in todo
                             for e in (g.get("eps") or [])))
    msg = "其他剧情：新归入 {} 话（{}）".format(added, names or "未归类")
    if job is not None:
        job.log("   " + msg)
    _note(msg, tag="other")          # _note 自己会 print + 写 app.log
    return added


def _hex_label(seg: str) -> str:
    """CG 文件名里的十六进制段 → 人类可读标签。

    ``83438378`` 是按 Shift-JIS 编码的字节串（= ``イベ``），``3032`` 是 ASCII
    （= ``02``）。CG 页卡片角上显示的「イベ_02」就是这么来的。
    """
    try:
        return bytes.fromhex(seg).decode("cp932", "replace")
    except ValueError:
        return seg


#: 占位转场图（与 build_cgmap.py 一致），不属于任何角色的画廊。
PLACEHOLDER = {"暗転", "黒画面", "黒", "暗転（黒）"}


def sync_cgmap(cid: int) -> int:
    """把角色剧本里引用、而 ``cgmap.js`` 里还没有的 CG 组合并进去。

    为什么需要它：``cgmap.js`` 以前只在打包时由旧工作区生成（仓库里没有生成器），
    所以官方上了新角色后，即使剧情装了、图也解出来了，CG 页（读 cgmap.js）里
    仍然是空的 —— 只能等下一次发版。这里按"剧本引用了哪些 CG"增量合并，
    **只加不删、可重复跑**（老条目原样保留，连顺序都不动）。

    分组规则与出厂数据一致：key ``イベ_02_００`` 拆成组标签 ``イベ_02``，
    文件名是整串 + ``.jpg``。
    """
    try:
        assets = select.collect_assets(select.load_char(cid))
    except Exception as e:                                     # noqa: BLE001
        print(f"  cgmap 跳过：读不到 char_{cid}（{e}）")
        return 0
    keys = sorted(assets.get("cg") or ())
    if not keys:
        return 0

    path = os.path.join(DATA, "cgmap.js")
    groups: list = []
    if os.path.exists(path):
        raw = open(path, encoding="utf-8-sig").read()
        try:
            groups = json.loads(raw[raw.index("["):raw.rindex("]") + 1])
        except Exception:                                      # noqa: BLE001
            groups = []
    have = {(g.get("c"), g.get("k")) for g in groups}

    # ① 自愈：同一角色内，若某组的文件被**其它组完全覆盖**（超集组），删掉它。
    #    旧版本这里按"前两段"分组，会把 イベ_0126_純愛 / イベ_0126_陵辱 并成
    #    一个大组 イベ_0126（12 张），CG 页于是显示 3 组、其中一组与另两组重复。
    mine = [g for g in groups if g.get("c") == int(cid)]
    dropped = 0
    if len(mine) > 1:
        drop = set()
        for a in mine:
            fa = set(a.get("f") or [])
            if not fa:
                continue
            # 只跟**更小的组**比：大组被几个小组的并集覆盖才算重复。
            # 反过来会误杀子组（純愛/陵辱 都会被那个 12 张的合集组"覆盖"）。
            others: set = set()
            for b in mine:
                fb = set(b.get("f") or [])
                if b is not a and len(fb) < len(fa):
                    others |= fb
            if fa <= others:                     # 全部文件别处都有 → 重复合集组
                drop.add(id(a))
        if drop:
            groups = [g for g in groups if id(g) not in drop]
            have = {(g.get("c"), g.get("k")) for g in groups}
            dropped = len(drop)
            print(f"  cgmap.js：清理 {dropped} 个重复组（角色 {cid}）")

    # ② 分组规则与出厂数据一致：**去掉最后一段**（表情/序号），保留前面的组名。
    #    以前取前两段，会把带后缀的子组并成一个合集组。
    covered: set = set()
    for g in groups:
        if g.get("c") == int(cid):
            covered.update(g.get("f") or [])
    by_group: dict[str, list[str]] = {}
    for k in keys:
        fn = k + ".jpg"
        if fn in covered:                        # 已经被某组收录 → 不重复加
            continue
        seg = k.split("_")
        # 与出厂生成器（build_cgmap.py）一致：只收**本角色名下**的图。
        # 段数不足 3（如 83438378_黒画面 这种共享转场图）或第 2 段不是数字
        # （无归属角色）的键不属于任何角色，跳过；否则会生成「以文件名当组名」
        # 的幽灵组（黒画面 被 259 个角色剧本引用，每同步一次就污染一个角色）。
        if len(seg) < 3 or not seg[1].isdigit():
            continue
        if any(x in PLACEHOLDER for x in seg):
            continue
        label = "_".join(_hex_label(s) for s in seg[:-1])
        by_group.setdefault(label, []).append(fn)

    added = 0
    for label in sorted(by_group):
        if (int(cid), label) in have:
            continue
        groups.append({"c": int(cid), "k": label, "f": by_group[label],
                       "n": len(by_group[label])})
        added += 1
    # 注意：**只清理没新增也要写回**，否则自愈结果留在内存里，文件还是脏的
    if added or dropped:
        with open(path, "w", encoding="utf-8") as f:
            f.write("window.__CGMAP=" + json.dumps(groups, ensure_ascii=False,
                                                   separators=(",", ":")) + ";")
        print(f"  cgmap.js：合并 {added} 组、清理 {dropped} 组（角色 {cid}）")
    return added


def sync_index(force: bool = False) -> int:
    """把 ``char_*.js`` 的现状合并进 ``web/data/index.js``。

    旧脚本是全量重建（会丢掉磁盘上已有的条目）；这里是按 id merge，
    所以只跑单个角色也不会把别人删掉。
    """
    idx_path = os.path.join(DATA, "index.js")
    index = {}
    if os.path.exists(idx_path):
        raw = open(idx_path, encoding="utf-8").read()
        for e in json.loads(raw[raw.index("["):raw.rindex("]") + 1]):
            index[e["id"]] = e

    changed = 0
    for fn in os.listdir(DATA):
        if not fn.startswith("char_") or not fn.endswith(".js"):
            continue
        try:
            cid = int(fn[5:-3])
            d = select.load_char(cid)
        except Exception:
            continue
        entry = {
            "id": cid,
            "parts": len(d["parts"]),
            "lines": sum(1 for p in d["parts"] for m in p["methods"]
                         if m.get("Method") == "ShowMessage"),
            "voices": sum(len(p.get("voices") or []) for p in d["parts"]),
        }
        if force or index.get(cid) != entry:
            index[cid] = entry
            changed += 1

    entries = [index[k] for k in sorted(index)]
    with open(idx_path, "w", encoding="utf-8") as f:
        f.write("window.__INDEX=" + json.dumps(entries, ensure_ascii=False,
                                               separators=(",", ":")) + ";")
    print(f"  index.js：{len(entries)} 个角色（更新 {changed} 条）")
    return len(entries)


# ================================================================ 语音


def extract_clips(path: str, out_dir: str, stat: dict, dry: bool = False) -> None:
    """把一个语音包里的 AudioClip 按 ``m_Name`` 精确写进 ``out_dir``。

    **绝对不要按顺序 zip**：包内 AudioClip 的顺序和剧本 Voices 的顺序完全不同，
    按序切会让每句台词配上别的台词的声音（12.7 万条全错位的事故）。
    """
    import UnityPy

    try:
        env = UnityPy.load(path)
        clips = []
        for obj in env.objects:
            if obj.type.name == "AudioClip":
                d = obj.read()
                r = d.m_Resource
                clips.append((d.m_Name, int(r.m_Offset), int(r.m_Size)))
        if not clips:
            return
        payload, nodes, *_ = parse_unityfs(open(path, "rb").read())
        res = None
        for off, sz, _nf, nm in nodes:
            if nm.endswith(".resource"):
                res = payload[off:off + sz]
                break
        if res is None:
            return
        for name, off, size in clips:
            p = os.path.join(out_dir, name + ".m4a")
            if os.path.exists(p) and os.path.getsize(p) == size:
                stat["skip"] += 1
                continue
            if dry:
                stat["new"] += 1
                continue
            with open(p, "wb") as f:
                f.write(res[off:off + size])
            stat["new"] += 1
            stat["bytes"] += size
    except Exception as e:
        stat["fail"] += 1
        print(f"    {os.path.basename(path)} 失败: {e}")


def export_voices(cid, workers: int = 32, dry: bool = False) -> dict:
    """导出角色剧情语音（``bundle_voice_adv_char_<cid>_<seg>``）-> ``audio/<cid>/``。"""
    out_dir = os.path.join(AUDIO, str(cid))
    os.makedirs(out_dir, exist_ok=True)
    stat = {"new": 0, "skip": 0, "fail": 0, "bytes": 0}
    for seg in range(12):
        path = os.path.join(FILES_STORY, f"bundle_voice_adv_char_{cid}_{seg}")
        if os.path.exists(path):
            extract_clips(path, out_dir, stat, dry)
    print(f"  语音 {cid}：新增 {stat['new']} 跳过 {stat['skip']} 失败 {stat['fail']} "
          f"{stat['bytes'] / 1048576:.1f} MB")
    return stat


def export_adv_voices(key: str, bundles: list, dry: bool = False) -> dict:
    """导出非角色剧情语音 -> ``audio/<story_key>/``（main_1 / event_3 / op …）。

    实测主线/活动的语音就在 ``bundle_voice_adv_{kind}_<n>_<seg>`` 里，
    段号用的是**官方**段号：``_0`` 标题段也有自己的语音包（main_1 是 9 个，其中
    ``_0`` 那条就是念目录标题的语音），而剧本 `parts` 合并标题段后只剩 8 段 ——
    两者不再一一对应，语音按名字取，跟段号无关（见 merge_title_part）。
    """
    out_dir = os.path.join(AUDIO, key)
    os.makedirs(out_dir, exist_ok=True)
    stat = {"new": 0, "skip": 0, "fail": 0, "bytes": 0}
    for name in bundles:
        path = os.path.join(FILES_STORY, name)
        if os.path.exists(path):
            extract_clips(path, out_dir, stat, dry)
    print(f"  语音 {key}：{len(bundles)} 个包，新增 {stat['new']} 跳过 {stat['skip']} "
          f"失败 {stat['fail']} {stat['bytes'] / 1048576:.1f} MB")
    return stat


# ================================================================ 图片


def export_images(mf: select.Manifest, ids: dict, workers: int = 32,
                  on_bundle=None) -> dict:
    """按需导出背景/CG/分层立绘部件。

    ``ids`` 是 :func:`pipeline.select.collect_assets` 的输出。调用方负责先下载包。

    ``on_bundle``：每处理完一个 bundle 回调一次。公共素材的"补全"要靠它把
    背景解包（602 个包，比下载还久）画进进度条 —— 只按类别推进的话，
    这段时间进度条是一动不动的。
    """
    import UnityPy

    bybundle, miss = {}, []    # back
    for s in ids["back"]:
        b = mf.back_bundle(s)
        if not b:
            miss.append(("back", s))
            continue
        bybundle.setdefault(b, {})[select.norm(s)] = f"back/{s}.png"
    # cg
    for s in ids["cg"]:
        b = mf.cg_bundle(s)
        if not b:
            miss.append(("cg", s))
            continue
        np_ = select.norm(s).split("_")
        np_[0] = select.strip_prefix(np_[0])
        bybundle.setdefault(b, {})["_".join(np_)] = f"cg/{s}.jpg"
    # stand（分层部件 base）
    for s in ids["stand"]:
        m = select.PAT_STAND_KEY.match(s)
        if not m:
            miss.append(("stand", s))
            continue
        b = mf.stand_bundle(s)
        if not b:
            miss.append(("stand", s))
            continue
        base = f"stand_{m.group(1)}_{m.group(2).upper()}_base"
        bybundle.setdefault(b, {})[select.norm(base)] = f"stand/{base}.png"

    for sub in ("back", "cg", "stand"):
        os.makedirs(os.path.join(IMG, sub), exist_ok=True)

    n_new = n_skip = n_fail = 0

    def _tick():
        """每包一次回调：进度条（公共素材补全）要知道背景解包走到第几个包了。"""
        if on_bundle is None:
            return
        try:
            on_bundle()
        except Exception:                                     # noqa: BLE001
            pass

    for bname, wanted in sorted(bybundle.items()):
        path = os.path.join(FILES_IMG, bname)
        if not os.path.exists(path):
            n_fail += len(wanted)
            _tick()
            continue
        try:
            env = UnityPy.load(path)
        except Exception:
            n_fail += len(wanted)
            _tick()
            continue
        got = set()
        for obj in env.objects:
            if obj.type.name != "Sprite":
                continue
            try:
                sp = obj.read()
                nm = select.norm(sp.m_Name)
                p = nm.split("_")
                p[0] = select.strip_prefix(p[0])
                nm2 = "_".join(p)
                nm = nm2 if nm2 in wanted else nm
                if nm not in wanted:
                    continue
                out = os.path.join(IMG, wanted[nm])
                if os.path.exists(out):
                    got.add(nm)
                    n_skip += 1
                    continue
                img = sp.image
                if out.endswith(".jpg"):
                    img.convert("RGB").save(out, quality=88, optimize=True)
                else:
                    img.save(out, optimize=True)
                got.add(nm)
                n_new += 1
            except Exception:
                continue
        n_fail += len(wanted) - len(got)
        _tick()
    print(f"  图片导出：新增 {n_new} 跳过 {n_skip} 失败 {n_fail} "
          f"（无 bundle 映射 {len(miss)}）")
    for k, s in miss[:8]:
        print(f"     缺 [{k}] {s}")
    return {"new": n_new, "skip": n_skip, "fail": n_fail, "miss": miss}


def export_standfull(mf: select.Manifest, nums, workers: int = 24) -> dict:
    """导出复数前缀 ``bundle_standimages_stand_<num>`` 的完整立绘（*base 的兜底）。"""
    import UnityPy

    out_dir = os.path.join(IMG, "standfull")
    os.makedirs(out_dir, exist_ok=True)
    n_new = n_skip = n_fail = 0
    for num in sorted(nums):
        b = mf.stand_full.get(num)
        out = os.path.join(out_dir, f"{num}.png")
        if os.path.exists(out):
            n_skip += 1
            continue
        if not b:
            # 有些编号只有分层部件包、没有完整立绘包，属正常情况
            n_skip += 1
            continue
        path = os.path.join(FILES_IMG, b)
        if not os.path.exists(path):
            n_fail += 1
            continue
        try:
            env = UnityPy.load(path)
            for obj in env.objects:
                if obj.type.name == "Sprite":
                    obj.read().image.save(out, optimize=True)
                    n_new += 1
                    break
            else:
                n_fail += 1
        except Exception:
            n_fail += 1
    print(f"  standfull：新增 {n_new} 跳过 {n_skip} 失败 {n_fail}")
    return {"new": n_new, "skip": n_skip, "fail": n_fail}


#: 全身立绘成品目录：``media/img/profile/stand_<5位id>_<姿态>.webp``。
#: 单独一层，别和 ``stand/``（分层合成，文件名三段）或 ``standfull/``
#: （旧“完整立绘”，实际多为半身）混在一起 —— 三套素材来源不同。
PROFILE_SUBDIR = "profile"


def export_profile_stands(mf: select.Manifest, cids, job=None) -> dict:
    """导出 ``bundle_profileimages_stand_<cid>`` 的全身立绘。

    每个角色一个包、包内 4–6 张 1280×720 全画幅 Sprite（``stand_00361_B`` …）。
    以前这条链路完全没用过它们，播放器里只有半身分层图；现在装剧情时一起解包，
    旧用户也可以按角色「补全立绘」。

    只解**已经下载**的包；调用方负责先 fetch。已存在的成品跳过（幂等）。
    """
    import UnityPy

    out_dir = os.path.join(IMG, PROFILE_SUBDIR)
    os.makedirs(out_dir, exist_ok=True)
    n_new = n_skip = n_fail = 0
    for cid in sorted({int(x) for x in (cids or ())}):
        b = mf.profile_stand.get(cid)
        if not b:
            n_fail += 1
            continue
        path = os.path.join(FILES_STORY, b)
        if not os.path.exists(path):
            path = os.path.join(FILES_IMG, b)   # 兼容旧缓存落在另一层的情况
        if not os.path.exists(path):
            n_fail += 1
            continue
        try:
            env = UnityPy.load(path)
        except Exception:                                      # noqa: BLE001
            n_fail += 1
            continue
        got = 0
        for obj in env.objects:
            if obj.type.name != "Sprite":
                continue
            try:
                sp = obj.read()
                m = re.match(r"^stand_(\d+)_([A-Za-z0-9]+)$", str(sp.m_Name or ""))
                if not m or int(m.group(1)) != cid:
                    continue
                stem = "stand_%05d_%s" % (cid, m.group(2).upper())
                out = os.path.join(out_dir, stem + ".webp")
                if os.path.exists(out) or os.path.exists(
                        os.path.join(out_dir, stem + ".png")):
                    n_skip += 1
                    got += 1
                    continue
                img = sp.image
                try:
                    img.save(out, "WEBP", quality=88, method=4)
                except Exception:                              # noqa: BLE001
                    # 极少数 Pillow 没编 WebP 的环境：退回 PNG，前端按清单找得到。
                    out = os.path.join(out_dir, stem + ".png")
                    img.save(out, optimize=True)
                n_new += 1
                got += 1
            except Exception:                                  # noqa: BLE001
                continue
        if not got:
            n_fail += 1
        if job is not None:
            job.log(f"   全身立绘 {cid}：{got} 张")
    print(f"  profile：新增 {n_new} 跳过 {n_skip} 失败 {n_fail}")
    return {"new": n_new, "skip": n_skip, "fail": n_fail}


STORY_TOPIC_PKGS = ("bundle_image_story_main", "bundle_image_story_main2",
                    "bundle_image_story_main3", "bundle_image_story_event",
                    "bundle_image_story_etc")


def export_story_topics() -> dict:
    """导出章节标题横幅图 -> ``media/img/story/<kind>_<no>.webp``。

    游戏里主线/活动/其他的**章节标题本身是图片**（`topic_main_1`、
    `topic_event_001` 等 Sprite），没有对应的文本资源——所以网页上的剧情列表
    想显示封面只能用这些图。`main` / `main2` / `main3` 是同一分类的资源分包
    （编号 0–23 / 24–44 / 45–61 连续），导出时按 `topic_` 后面的名字归一。

    **顺手把"应该有哪几张"登记下来**（``userdata/cdn/story_banners.json``）：
    这些图的清单 index 里没有逐张条目（它们是一个包里的 Sprite），
    不记的话控制台只能拿"包数"充当张数（384 角色包 + 5 章节包 = 389），
    看着就像"横幅一共 389 张"，实际是 384 + 172 张（2026-11-02 用户反馈）。
    """
    import re
    import UnityPy

    out_dir = os.path.join(IMG, "story")
    os.makedirs(out_dir, exist_ok=True)
    # 包内 Sprite 名是 topic_chapter_<n>（主线）/ topic_event_<n> / topic_etc_<n>，
    # 统一落成 <剧情 kind>_<no>.webp，与 adv key 对齐（chapter -> main）
    name_map = {"chapter": "main", "event": "event", "etc": "etc"}
    n_new = n_skip = 0
    produced = set()
    missing_pkgs = 0
    for bname in STORY_TOPIC_PKGS:
        path = os.path.join(FILES_IMG, bname)
        if not os.path.exists(path):
            missing_pkgs += 1
            continue
        try:
            env = UnityPy.load(path)
        except Exception:
            missing_pkgs += 1
            continue
        for obj in env.objects:
            if obj.type.name != "Sprite":
                continue
            try:
                sp = obj.read()
                # 编号后面可能带字母后缀：topic_chapter_000 / 000b / 000c
                # 分别是第 1/2/3 部的「序章」横幅（游戏里确实有三张）。
                # 旧正则只认 \d+，把 000b/000c 当成不匹配直接丢掉，
                # 于是"第二三部序章横幅找不到"。
                m = re.fullmatch(r"topic_([a-z]+)_(\d+)([a-z]?)", sp.m_Name or "")
                if not m:
                    continue
                base = name_map.get(m.group(1), m.group(1))
                num = f"{int(m.group(2))}{m.group(3)}"
                fname = f"{base}_{num}.webp"
                dst = os.path.join(out_dir, fname)
                if os.path.exists(dst):
                    n_skip += 1
                    produced.add(fname)
                    continue
                sp.image.save(dst, "WEBP", quality=88, method=4)
                n_new += 1
                # 只有真落盘了才登记"应有这张"：先 add 后 save 的话，
                # 某张写盘失败（磁盘满 / 权限 / 编码异常）仍会被算进总数，
                # 控制台的「横幅 555/556」就永远差一张又查不出原因。
                produced.add(fname)
            except Exception:
                continue
    # 只在这 5 个包**都在**时才登记清单：少一个就写，会把"应有张数"算少，
    # 界面于是显示成"横幅已齐"，反而掩盖了没下全的事实。
    if produced and not missing_pkgs:
        _write_story_banner_inventory(produced)
    if n_new:
        regen_mediaindex()        # 新横幅落盘 → 前端立刻知道"这几张可以请求了"
    print(f"  剧情封面：新增 {n_new} 跳过 {n_skip} 应有 {len(produced)}")
    return {"new": n_new, "skip": n_skip, "total": len(produced),
            "missingPkgs": missing_pkgs}


#: 章节横幅"应有张数"的登记文件（导出时写；随仓库还有一份种子见
#: ``public_status._banner_inventory``）。
STORY_BANNER_INV = os.path.join(STATE_DIR, "story_banners.json")


def _write_story_banner_inventory(names) -> None:
    try:
        os.makedirs(os.path.dirname(STORY_BANNER_INV), exist_ok=True)
        with open(STORY_BANNER_INV, "w", encoding="utf-8") as f:
            json.dump({"names": sorted(names)}, f, ensure_ascii=False, indent=1)
    except OSError:
        pass


def export_char_banners(only=None) -> dict:
    """导出角色剧情的"横幅"：``episode_character_<cid>`` → ``media/img/story/char_<cid>.webp``。

    为什么有这一节：主线/活动/其他在游戏里都有章节横幅图（topic_*），
    角色剧情没有文字横幅，但有 ``bundle_episodeicons_episode_character_<cid>``
    —— 游戏「角色剧情」入口上那张角色图。播放器要"用横幅当标题"，
    角色剧情只能用这张，所以统一落到 ``img/story/`` 下、与 adv 封面同一目录。

    包名是 **5 位补零**（``episode_character_00303``），别直接拼 cid。
    """
    import UnityPy

    out_dir = os.path.join(IMG, "story")
    os.makedirs(out_dir, exist_ok=True)
    names = [n for n in os.listdir(FILES_STORY)
             if n.startswith("bundle_episodeicons_episode_character_")]
    if only:
        want = {f"{int(c):05d}" for c in only}
        names = [n for n in names if n.rsplit("_", 1)[1] in want]
    n_new = n_skip = n_fail = 0
    for bname in sorted(names):
        try:
            cid = int(bname.rsplit("_", 1)[1])
        except ValueError:
            continue
        dst = os.path.join(out_dir, f"char_{cid}.webp")
        if os.path.exists(dst):
            n_skip += 1
            continue
        try:
            env = UnityPy.load(os.path.join(FILES_STORY, bname))
            for obj in env.objects:
                if obj.type.name != "Sprite":
                    continue
                obj.read().image.save(dst, "WEBP", quality=90, method=4)
                n_new += 1
                break
            else:
                n_fail += 1
        except Exception:                                   # noqa: BLE001
            n_fail += 1
    if n_new:
        regen_mediaindex()        # 新横幅落盘 → 前端立刻知道"这个角色有横幅了"
    print(f"  角色横幅：新增 {n_new} 跳过 {n_skip} 失败 {n_fail}")
    return {"new": n_new, "skip": n_skip, "fail": n_fail}


def export_avatar(cid, size: int = 170, force: bool = False,
                  x2: bool = True, regen: bool = True) -> bool:
    """从 c-panel 半身像左上角裁正方形做头像 -> ``web/media/img/avatar/<cid>.png``。

    c-panel 原始是 170×270，顶部 170×170 就是胸口以上；现在保留 170，
    不再缩到 96，播放器的头像显示可以超过 96。

    ``force``：即使已存在也重做；``x2``：顺带重做 340×340 的 WebP。
    ``regen``：单张调用时为 True（头像落盘立刻生效）；**批量导出时传 False**，
    由调用方在整批结束后重建一次 —— 否则 385 张头像会各重扫一遍媒体树 +
    重写一遍 mediaindex（2026-11-17 审计：这一步在逐张路径上是纯浪费）。
    """
    from PIL import Image
    import UnityPy

    # **包名是补零的**：清单里叫 bundle_chara_c-panel_002，而 cid 是 2。
    # 直接拼不补零的名字会永远找不到源文件（和立绘合成脚本同一个坑），
    # 于是头像一个都导不出来 → 侧栏 384 个角色全是空白占位。
    src = None
    for n in (f"bundle_chara_c-panel_{int(cid):03d}",
              f"bundle_chara_c-panel_{int(cid):02d}",
              f"bundle_chara_c-panel_{cid}"):
        p = os.path.join(FILES_STORY, n)
        if os.path.exists(p):
            src = p
            break
    out = os.path.join(IMG, "avatar", f"{cid}.png")
    os.makedirs(os.path.dirname(out), exist_ok=True)
    if (os.path.exists(out) and not force) or not src:
        return os.path.exists(out)
    try:
        env = UnityPy.load(src)
        for obj in env.objects:
            if obj.type.name != "Sprite":
                continue
            im = obj.read().image
            side = min(im.width, im.height)
            half = min(im.width, side)            # 半身像取左侧正方形
            im = im.crop((0, 0, half, min(im.height, half)))
            im.resize((size, size), Image.LANCZOS).save(out, optimize=True)
            if x2:
                x2dir = os.path.join(IMG_X2, "avatar")
                os.makedirs(x2dir, exist_ok=True)
                im.resize((size * 2, size * 2), Image.LANCZOS).save(
                    os.path.join(x2dir, f"{cid}.webp"), "WEBP",
                    quality=92, method=4)
            if regen:
                regen_mediaindex()    # 头像落盘 → 侧栏这一行从色块换成真头像
            return True
    except Exception as e:
        _log(f"    头像导出失败 {cid}: {e}")
    return False


# ================================================================ 官方头像（日常 / 战斗 / NPC / 敌人）
#
# 游戏里的头像不是从立绘裁的：官方另有一套 124×124 的 user_icon_* 贴图。
#   0000+角色编号 = 日常/常服头像
#   1000+角色编号 = 战斗/变身头像
#   4xxx         = NPC / 活动图混编（只保留剧情 char_*.js 引用到的）
#   5xxx         = 活动 / 皮肤头像，不拿来当剧情敌人头像
#   2xxx         = 剧情敌人头像（立绘 5xxx - 3000）
#   battle_character_icon 200xx = **角色战斗图标**（20000 + 角色 ID），
#                                 与 5xxx 剧情敌人编号无关，不产 e####
#
# 这一组函数只负责把官方贴图导成播放器用的命名：
#   d### 日常 / b### 战斗 / n#### NPC / e#### 5xxx 编号敌人与场景 NPC
# 立绘 -> 头像的选择在 ``avatarmap.js`` 里完成；纯爱/凌辱只决定优先取
# daily 还是 battle，不改变官方素材本身。

#: 剧情敌人立绘编号 5xxx 与官方 usericon 的对应关系。
#: 5xxx 是立绘/剧情编号；2xxx 才是同一敌人的干净头像（5xxx - 3000）。
#: 例如 stand_5015（滅忍）→ usericon_2015，而不是 usericon_5015。
ENEMY_ICON_OFFSET = 3000


def _enemy_avatar_bundles(cid: int) -> list[str]:
    """敌人头像的官方包候选（**只有** ``usericon_2xxx``）。

    5xxx 立绘编号 - 3000 = 2xxx 官方半身像，这是唯一可用的剧情敌人头像。
    ``usericon_5xxx`` 是活动/皮肤图，不能当头像；``battle_character_icon``
    200xx 是**角色战斗图标**（20000 + 角色 ID），与 5xxx 立绘编号不是一套
    （2026-11-23 核对：20062 是黄发少女，而立绘 5062 是「一般老人Ｂ」），
    旧代码拿它兜底会写出别人的脸，已彻底剔除。
    """
    cid = int(cid)
    icon = cid - ENEMY_ICON_OFFSET
    if 2000 <= icon <= 2999:
        return [f"bundle_usericon_user_icon_{icon:04d}"]
    return []


def official_avatar_key(kind: str, cid: int) -> str | None:
    """官方头像的产物文件名主干。``kind`` 见 :func:`export_avatar_official`。"""
    if kind == "daily":
        return f"d{int(cid):03d}"
    if kind == "battle":
        return f"b{int(cid):03d}"
    if kind == "npc":
        return f"n{int(cid):04d}"
    if kind in ("enemy", "enemy_battle", "enemy_user"):
        return f"e{int(cid):04d}"
    return None


def _official_avatar_bundle(kind: str, cid: int) -> str | None:
    """官方包名。包名补零规则和清单一致。"""
    cid = int(cid)
    if kind == "daily":
        return f"bundle_usericon_user_icon_{cid:04d}"
    if kind == "battle":
        return f"bundle_usericon_user_icon_{1000 + cid:04d}"
    if kind == "npc":
        return f"bundle_usericon_user_icon_{cid:04d}"
    if kind == "enemy_user":
        return f"bundle_usericon_user_icon_{cid:04d}"
    if kind == "enemy_battle":
        # 角色战斗图标（20000 + 角色 ID）与 5xxx 剧情敌人编号无关，不再产出 e####。
        return None
    if kind == "enemy":
        return f"bundle_usericon_user_icon_{cid - ENEMY_ICON_OFFSET:04d}"
    return None


def export_avatar_official(kind: str, cid: int, size: int = 96,
                           force: bool = False, x2: bool = True,
                           regen: bool = False) -> bool:
    """导出一张官方头像。

    ``kind``：
      * ``daily`` / ``battle`` —— 角色日常 / 战斗（0000 / 1000 系列）
      * ``npc``                —— NPC（4xxx）
      * ``enemy``              —— 剧情敌人（5xxx；实际取 usericon 2xxx）
      * ``enemy_user``         —— 兼容旧调用，同样按 enemy 候选表
      * ``enemy_battle``       —— 敌人战斗图标兜底（20001+）
    ``regen`` 只在单张调用时置 True；批量导出完由调用方统一重写 mediaindex。
    """
    # 「官方图只有脸部」的 5xxx 编号（avatar_face_crop.json）产物一律换成从立绘
    # 裁的那张：官方 2xxx 的整脸特写不能直接进播放器（2026-11-24 用户要求）。
    # 立绘还没装到本机时 export_avatar_from_stand 返回 False，退回官方图。
    if kind in ("enemy", "enemy_user", "enemy_battle"):
        try:
            if int(cid) in face_crop_ids() and export_avatar_from_stand(
                    int(cid), size=size, force=force, x2=x2, regen=regen):
                return True
        except (TypeError, ValueError):
            pass

    from PIL import Image
    import UnityPy

    key = official_avatar_key(kind, cid)
    if not key:
        return False
    out = os.path.join(IMG, "avatar", key + ".png")
    if os.path.exists(out) and not force:
        return True

    bname = _official_avatar_bundle(kind, cid)
    if kind in ("enemy", "enemy_user", "enemy_battle"):
        # 敌人统一走候选表：2xxx（剧情敌人头像）优先，战斗图标只兜底。
        candidates = _enemy_avatar_bundles(cid)
    else:
        candidates = [bname] if bname else []
    src = ""
    for cand in candidates:
        p = os.path.join(FILES_STORY, cand)
        if os.path.exists(p):
            src = p
            bname = cand
            break
    if not src:
        return False

    try:
        env = UnityPy.load(src)
        image = None
        # 官方图标在 Texture2D 里；Sprite 只作为异常包结构的兜底。
        for obj in env.objects:
            if obj.type.name != "Texture2D":
                continue
            image = obj.read().image
            break
        if image is None:
            for obj in env.objects:
                if obj.type.name != "Sprite":
                    continue
                image = obj.read().image
                break
        if image is None:
            return False

        im = image.convert("RGBA")
        # 正常路径是 124×124 正方图；万一遇到非正方，中心裁成正方而不是拉伸。
        if im.width != im.height:
            side = min(im.width, im.height)
            im = im.crop(((im.width - side) // 2, (im.height - side) // 2,
                          (im.width + side) // 2, (im.height + side) // 2))
        im = im.resize((size, size), Image.LANCZOS)
        os.makedirs(os.path.dirname(out), exist_ok=True)
        im.save(out, optimize=True)
        if x2:
            x2dir = os.path.join(IMG_X2, "avatar")
            os.makedirs(x2dir, exist_ok=True)
            im.resize((size * 2, size * 2), Image.LANCZOS).save(
                os.path.join(x2dir, key + ".webp"), "WEBP",
                quality=92, method=4)
        if regen:
            regen_mediaindex()
        return True
    except Exception as e:                                  # noqa: BLE001
        _log(f"    官方头像导出失败 {kind}/{cid}: {e}")
    return False


def enemy_avatar_has_official(cid: int, index: dict) -> bool:
    """这个 5xxx 编号在官方清单里有没有**能当头像的**来源。

    只认 ``usericon 2xxx``（剧情敌人/NPC 的标准半身像，编号 = 5xxx - 3000）。
    ``5xxx`` 是活动宣传图，带整张脸特写和活动 logo，不能当头像。

    **``battle_character_icon_character_200xx`` 不能算**（2026-11-23 核对）：
    实测 20046 是一位年轻女性、20062 是黄发少女、20072 是麋鹿装少女，而
    剧情立绘 5046/5062/5072 分别是「一般老人」「一般老人Ｂ」「ハニー」——
    那是**另一套编号**（角色战斗图标），与 5xxx 剧情敌人编号没有对应关系。
    旧代码按 ``15000 + cid`` 去认，结果 e5062/e5072 被这些图标写成别人的脸，
    而且让「敌人头像校正」认为"有官方来源"直接跳过 —— 老人乙顶着黄发少女、
    ハニー顶着麋鹿少女，两个都是这条错误映射造成的。
    """
    if not index:
        return False
    return f"bundle_usericon_user_icon_{cid - 3000:04d}" in index


#: 官方 e 图四边 alpha 均值超过它 = 整张脸特写 / 宣传图（正常图标四边透明，实测 ≤65.5）。
FACE_AVATAR_EDGE = 80.0

_FACE_CROP_IDS: set[int] | None = None
_STAND_BOX: dict | None = None


def face_crop_ids() -> set[int]:
    """官方 e 图是整脸特写、需要改用立绘裁的 5xxx 编号（``data/avatar_face_crop.json``）。

    2026-11-24 用户要求恢复这个规则：官方图只有一张脸时不要直接放进播放器，
    用当前这套立绘按官方脸框裁一张。名单只补「官方图已经被删掉、本机无图可判」
    的那些；有图时由 :func:`_avatar_full_bleed` 自动判断。
    """
    global _FACE_CROP_IDS
    if _FACE_CROP_IDS is None:
        try:
            with open(os.path.join(os.path.dirname(__file__), "data",
                                   "avatar_face_crop.json"), encoding="utf-8") as f:
                _FACE_CROP_IDS = {int(x) for x in (json.load(f).get("ids") or [])}
        except Exception:                                  # noqa: BLE001
            _FACE_CROP_IDS = set()
    return _FACE_CROP_IDS


def _stand_box() -> dict:
    global _STAND_BOX
    if _STAND_BOX is None:
        try:
            s = open(os.path.join(DATA, "stand_box.js"), encoding="utf-8-sig").read()
            _STAND_BOX = json.loads(s[s.find("=") + 1:].strip().rstrip(";")) or {}
        except Exception:                                  # noqa: BLE001
            _STAND_BOX = {}
    return _STAND_BOX


def _stand_image(cid: int):
    """这套立绘的成品图（优先默认表情 8AEE967B）与服装 key。"""
    d = os.path.join(IMG, "stand")
    try:
        names = os.listdir(d)
    except OSError:
        return None, ""
    fallback = None
    for n in names:
        m = re.match(r"^stand_%d_([0-9A-Fa-f]+)_([0-9A-Fa-f]+)\.webp$" % int(cid), n)
        if not m:
            continue
        p = os.path.join(d, n)
        if m.group(2).upper() == "8AEE967B":
            return p, m.group(1)
        if fallback is None:
            fallback = (p, m.group(1))
    return fallback or (None, "")


def _avatar_full_bleed(path: str) -> bool:
    """四边 alpha 均值高 = 整张脸特写 / 宣传图（正常图标四周是透明的）。"""
    try:
        import numpy as np
        from PIL import Image
        a = np.array(Image.open(path).convert("RGBA"))[:, :, 3]
        k = max(2, a.shape[0] // 24)
        edges = np.concatenate([a[:k].ravel(), a[-k:].ravel(),
                                a[:, :k].ravel(), a[:, -k:].ravel()])
        return float(edges.mean()) > FACE_AVATAR_EDGE
    except Exception:                                      # noqa: BLE001
        return False


def _mark_stand_avatar(cid: int) -> None:
    """记下「这张 e 图是立绘裁的」——清理时不能按"官方没有"删掉。"""
    p = os.path.join(STATE_DIR, "stand_avatar.json")
    try:
        state = {}
        if os.path.exists(p):
            with open(p, encoding="utf-8") as f:
                state = json.load(f)
        if not isinstance(state, dict):
            state = {}
        state[str(int(cid))] = "stand"
        os.makedirs(STATE_DIR, exist_ok=True)
        with open(p, "w", encoding="utf-8") as f:
            json.dump(state, f, ensure_ascii=False)
    except OSError:
        pass


def export_avatar_from_stand(cid: int, size: int = 96, force: bool = False,
                             x2: bool = True, regen: bool = False) -> bool:
    """从立绘现裁一张 ``e####`` 头像（官方图只有脸部 / 本机没有可用图时）。

    取景：以官方脸框（``ExpressionCutRect``）中心为中心、边长为脸宽 2.4 倍的
    正方形 —— 2026-11-20 那批人工核对过的成品就是按这个口径出的（5246、5145
    与原成品像素误差 <200）。产出写 ``avatar/e####.png``（96×96）与 img_x2。
    """
    cid = int(cid)
    key = "e%04d" % cid
    out = os.path.join(IMG, "avatar", key + ".png")
    if os.path.exists(out) and not force:
        return True
    path, cloth = _stand_image(cid)
    if not path:
        return False
    box = _stand_box().get("%d_%s" % (cid, cloth))
    if not box or len(box) < 8:
        return False
    try:
        from PIL import Image
        im = Image.open(path).convert("RGBA")
        fx, fy, fw, fh = [float(v) for v in box[4:8]]
        if fw <= 0 or fh <= 0:
            return False
        side = int(round(fw * 2.4))
        side = max(16, min(side, im.width, im.height))
        x0 = int(round(fx + fw / 2 - side / 2))
        y0 = int(round(fy + fh / 2 - side / 2))
        x0 = max(0, min(x0, im.width - side))
        y0 = max(0, min(y0, im.height - side))
        im = im.crop((x0, y0, x0 + side, y0 + side)).resize((size, size), Image.LANCZOS)
        os.makedirs(os.path.dirname(out), exist_ok=True)
        im.save(out, optimize=True)
        if x2:
            x2dir = os.path.join(IMG_X2, "avatar")
            os.makedirs(x2dir, exist_ok=True)
            im.resize((size * 2, size * 2), Image.LANCZOS).save(
                os.path.join(x2dir, key + ".webp"), "WEBP", quality=92, method=4)
        _mark_stand_avatar(cid)
        if regen:
            regen_mediaindex()
        return True
    except Exception as e:                                 # noqa: BLE001
        _log(f"    立绘裁头像失败 {key}: {e}")
    return False


def fix_enemy_avatars(index: dict | None = None) -> tuple[int, int]:
    """校正 ``e####`` 敌人/NPC 头像：官方只有脸部 → 改用立绘裁；官方没有 → 无头像。

    三类处理：
      · 官方 ``usericon 2xxx`` 存在但图是**整张脸特写**（四边不透明）→ 用当前
        立绘按官方脸框裁一张替换（2026-11-24 用户要求恢复：学生ランス 5246；
        2026-11-20 那批 30 张也是这么来的）；
      · 官方没有、但编号在 ``avatar_face_crop.json`` 名单里（官方图已被删掉、
        本机没有文件可判）→ 立绘裁一张；这部剧还没装到本机就等下次；
      · 其余官方没有的 e 图（旧版错配 / 宣传图 / 别的角色图标）→ 删掉、保持
        无头像（2026-11-23 用户要求：老人乙、ハニー这类不要凭空造头像）。

    立绘裁出来的图在 ``stand_avatar.json`` 里有标记，重复调用不会重裁/误删。
    返回 ``(立绘裁的张数, 删除张数)``。
    """
    adir = os.path.join(IMG, "avatar")
    if not os.path.isdir(adir):
        return 0, 0
    if index is None:
        try:
            from .manifest import load_index
            index = load_index()
        except Exception:                                  # noqa: BLE001
            index = {}
    if not index:
        # 没有资源清单时判断不了"哪些 e 图该删"（宁可不动）；但名单里的脸裁
        # 不依赖清单 —— 新装/升级后先把缺的补出来，不影响任何删除逻辑。
        cropped = 0
        for cid in sorted(face_crop_ids()):
            if os.path.exists(os.path.join(adir, "e%04d.png" % cid)):
                continue
            if export_avatar_from_stand(cid, force=False):
                cropped += 1
        return cropped, 0
    st_path = os.path.join(STATE_DIR, "stand_avatar.json")
    try:
        state = json.load(open(st_path, encoding="utf-8"))
        if not isinstance(state, dict):
            state = {}
    except Exception:                                      # noqa: BLE001
        state = {}
    face_ids = face_crop_ids()
    cropped = removed = 0
    for name in sorted(os.listdir(adir)):
        m = re.match(r"^e(\d{4})\.png$", name)
        if not m:
            continue
        cid = int(m.group(1))
        path = os.path.join(adir, name)
        if str(cid) in state:                    # 已经是立绘裁的：保留
            continue
        if enemy_avatar_has_official(cid, index):
            # 官方图是整张脸特写 → 换成立绘裁；裁不出来（没装这部剧）就保留官方图
            if _avatar_full_bleed(path) and export_avatar_from_stand(cid, force=True):
                state[str(cid)] = "stand"
                cropped += 1
            continue
        # 官方没有：名单里的改立绘裁，其余保持"无头像"
        if (cid in face_ids) and export_avatar_from_stand(cid, force=True):
            state[str(cid)] = "stand"
            cropped += 1
            continue
        try:
            os.remove(path)
            x2 = os.path.join(IMG_X2, "avatar", name[:-4] + ".webp")
            if os.path.exists(x2):
                os.remove(x2)
            state.pop(str(cid), None)
            removed += 1
        except OSError:
            pass
    # 名单里还没有文件的（官方图早被删掉 / 这次才装到这部剧）：有立绘就补一张
    for cid in sorted(face_ids):
        if os.path.exists(os.path.join(adir, "e%04d.png" % cid)):
            continue
        if export_avatar_from_stand(cid, force=False):
            state[str(cid)] = "stand"
            cropped += 1
    if cropped or removed:
        try:
            with open(st_path, "w", encoding="utf-8") as f:
                json.dump(state, f, ensure_ascii=False)
        except OSError:
            pass
        _log(f"   敌人头像校正：立绘裁 {cropped} 张、清理 {removed} 张"
             "（官方只有脸部/没有头像的按立绘裁；其余保持无头像）")
    return cropped, removed


def avatar_bundle_applicable(name: str) -> bool:
    """这个官方包是否属于本轮头像库（用于下载计划/进度分母）。"""
    if re.match(r"^bundle_chara_c-panel_\d+$", name):
        return True
    m = re.match(r"^bundle_usericon_user_icon_(\d{4})$", name)
    if m:
        n = int(m.group(1))
        # 注意这里**不含 5000..5999**：那批是活动/皮肤头像，导出函数对它们
        # 直接返回 False（见 export_avatar_bundle）。把它们算进来只会白下载
        # 一百多个包、白占分母，最后还报「N 个包没有导出图标」误导用户
        # （2026-11-17 审计：清单里实测 102 个）。
        return (1 <= n <= 416 or 1001 <= n <= 1416
                or 2001 <= n <= 2203 or 4001 <= n <= 4399)
    m = re.match(r"^bundle_battle_character_icon_character_(\d{5})$", name)
    if m:
        # 角色战斗图标（20000 + 角色 ID）不是剧情头像，见 enemy_avatar_has_official。
        return False
    return False


def export_avatar_bundle(name: str, force: bool = True,
                         regen: bool = True) -> bool:
    """按官方包名导出对应头像；返回 False 只表示“这张没导出来”。

    兼容旧 cpanel 包（385 张变身侧全身像），也处理本轮新增的：
      usericon 0001.. 日常、1001.. 战斗、4xxx NPC、
      battle_character_icon 20001.. 敌人战斗图标。
    5xxx（活动/皮肤头像）不在这里导出 —— 剧情敌人的干净头像走 usericon 2xxx。
    ``regen``：批量导出时传 False，整批结束后由调用方重建一次映射。
    """
    m = re.match(r"^bundle_chara_c-panel_(\d+)$", name)
    if m:
        cid = int(m.group(1))
        # cpanel 数字头像现在是 player.js 多形态规则直接引用的 170×170 资源，
        # 即使官方 d/b 已存在也必须导出；否则全新安装后 cpanel 映射会指向空文件。
        return export_avatar(cid, force=force, regen=regen)

    m = re.match(r"^bundle_usericon_user_icon_(\d{4})$", name)
    if m:
        n = int(m.group(1))
        if 1 <= n <= 416:
            return export_avatar_official("daily", n, force=force)
        if 1001 <= n <= 1416:
            return export_avatar_official("battle", n - 1000, force=force)
        if 2001 <= n <= 2203:
            # 2xxx 是剧情敌人的干净头像；产物仍叫 e5xxx。
            return export_avatar_official("enemy", n + ENEMY_ICON_OFFSET,
                                          force=force)
        if 4001 <= n <= 4399:
            return export_avatar_official("npc", n, force=force)
        if 5000 <= n <= 5999:
            # 5xxx 是活动/皮肤头像，不是剧情敌人头像；只允许由 2xxx
            # 或战斗图标导出，这里不再直接产 e5xxx。
            return False
        return False

    m = re.match(r"^bundle_battle_character_icon_character_(\d{5})$", name)
    if m:
        # 2026-11-23：这套编号是**角色战斗图标**（20000 + 角色 ID），
        # 与剧情敌人 5xxx 立绘编号不是一套。旧代码按 n-15000 写 e####，
        # 写出来的是别人的脸（e5062 = 黄发少女），已停止导出。
        return False

    return False


# 「剧情里用到过哪些 stand 编号」的缓存：(指纹, 结果)。
# 500 多个 char_*.js 逐个读 + JSON 解析，实测 1.9 秒；而这个结果只跟「装了哪些
# 剧情」有关。以前每次 /api/cdn/public 都重算，前端要等它才肯发横幅/头像请求，
# 于是表现为"横幅十几秒才出来、每次刷新都再来一遍"（2026-11-17 反馈）。
# 指纹用「文件名 + 大小 + 修改时间」，装/删剧情后会变，自然重算。
_STAND_ID_CACHE: dict = {}


def _char_js_sig():
    """``data/char_*.js`` 的轻量指纹（只 stat，不读内容）。"""
    if not os.path.isdir(DATA):
        return (), []
    items, names = [], []
    try:
        entries = list(os.scandir(DATA))
    except OSError:
        return (), []
    for entry in entries:
        if not re.match(r"char_\d+\.js$", entry.name):
            continue
        try:
            st = entry.stat()
        except OSError:
            continue
        items.append((entry.name, st.st_size, st.st_mtime_ns))
        names.append(entry.name)
    items.sort()
    return tuple(items), names


def _story_stand_ids(lo: int, hi: int) -> set[int]:
    """收集所有 ``char_*.js`` 里真正出现过的 ``stand_*`` 原始编号。

    只用来判断“这个官方头像到底有没有被剧情用到”，不依赖 standmap 的
    服装分组，避免把活动/皮肤头像也算进剧情。
    """
    sig, names = _char_js_sig()
    key = (lo, hi)
    hit = _STAND_ID_CACHE.get(key)
    if hit and hit[0] == sig:
        return set(hit[1])
    ids: set[int] = set()
    for fn in names:
        try:
            s = open(os.path.join(DATA, fn), encoding="utf-8-sig").read()
            body = s[s.find("=") + 1:].strip().rstrip(";")
            d = json.loads(body)
        except Exception:                                  # noqa: BLE001
            continue
        for part in d.get("parts") or []:
            for m in part.get("methods") or []:
                img = str(m.get("StandImage") or "")
                mm = re.match(r"stand_(\d+)_", img)
                if not mm:
                    continue
                cid = int(mm.group(1))
                if lo <= cid <= hi:
                    ids.add(cid)
    _STAND_ID_CACHE[key] = (sig, ids)
    return set(ids)


def cleanup_unused_npc_avatars() -> int:
    """只保留剧情里真正用到的 ``stand_4xxx`` NPC 头像。

    ``usericon_4xxx`` 把剧情 NPC 和活动/皮肤 NPC 混在同一段；直接把 184 张
    全当 NPC 会让播放器里出现活动头像。这里按 ``char_*.js`` 实际引用过滤，
    未引用的 ``n####`` / x2 一起删掉。剧情里没有官方 4xxx 头像的编号会保持
    缺失，由前端显示首字色块，不再拿活动图顶替。
    """
    avatar_dir = os.path.join(IMG, "avatar")
    x2_dir = os.path.join(IMG_X2, "avatar")
    if not os.path.isdir(avatar_dir):
        return 0
    keep = _story_stand_ids(4000, 4999)
    # 还没生成任何剧情脚本时不要“清理”成空；宁可多留，也不要把 NPC 全删。
    if not keep:
        return 0
    removed = 0
    for entry in os.scandir(avatar_dir):
        if not entry.is_file() or not entry.name.lower().endswith(".png"):
            continue
        stem = entry.name[:-4]
        m = re.match(r"^n(\d{4})$", stem)
        if not m:
            continue
        cid = int(m.group(1))
        if cid in keep:
            continue
        try:
            os.remove(entry.path)
            x2 = os.path.join(x2_dir, stem + ".webp")
            if os.path.exists(x2):
                os.remove(x2)
            removed += 1
        except OSError:
            pass
    return removed


def regen_avatarmap() -> dict:
    """生成 ``web/data/avatarmap.js``：立绘组 → 日常/战斗/NPC/敌人头像。

    数据源只用两边：
      * ``web/data/standmap.js`` 的 ``groups``（``n`` 是立绘原始编号，``b`` 是
        char / npc / enemy，``c`` 是服装/状态 hex）；
      * ``web/media/img/avatar`` 里本轮导出的 ``d/b/n/e`` 文件。
    前端拿 ``forms[raw]`` 决定当前立绘该用哪张官方头像；``groups["编号_服装"]``
    只是把立绘组显式写进映射，方便以后人工查表和覆盖。
    """
    def _read_standmap() -> list:
        p = os.path.join(DATA, "standmap.js")
        if not os.path.exists(p):
            return []
        try:
            s = open(p, encoding="utf-8-sig").read()
            body = s[s.find("=") + 1:].strip().rstrip(";")
            return (json.loads(body) or {}).get("groups") or []
        except Exception:                                  # noqa: BLE001
            return []

    def _has(key: str | None) -> bool:
        return bool(key) and os.path.exists(os.path.join(IMG, "avatar", key + ".png"))

    groups = _read_standmap()
    forms: dict[str, dict] = {}
    gm: dict[str, str] = {}
    char_raws: dict[int, set[str]] = {}
    for g in groups:
        raw = str(g.get("n") or "")
        b = str(g.get("b") or "char")
        c = str(g.get("c") or "")
        if not raw:
            continue
        if c:
            gm[f"{raw}_{c}"] = raw
        try:
            cid = int(raw)
        except ValueError:
            continue
        # 注意：这里的 raw 保留原始前导零。39 与 039 是同一角色的不同形态，
        # 必须先把所有原始编号收集起来，才能判断“有没有非常服/非常态 raw”。
        if b == "char":
            char_raws.setdefault(cid, set()).add(raw)
        if raw in forms:
            continue
        if b == "char":
            # 原始编号有前导 0 = 变身侧；没有前导 0 = 日常侧。
            base = "battle" if raw.startswith("0") and len(raw) > 1 else "daily"
            entry = {"b": "char", "id": cid, "base": base, "daily": None, "battle": None}
            dk, bk = f"d{cid:03d}", f"b{cid:03d}"
            if _has(dk):
                entry["daily"] = dk
            if _has(bk):
                entry["battle"] = bk
            # 基础形态缺图时，前端可以退回另一边；两边都缺就只能用旧 cpanel。
            if not entry.get(base):
                entry["base"] = "battle" if entry.get("battle") else "daily"
            forms[raw] = entry
        elif b == "npc":
            # 4xxx usericon 与立绘编号不是一套：同一编号的图和立绘完全对不上
            # （4025 黑发学生装 vs n4025 绿发少女，4018 粉发 vs n4018 蓝发，
            # 4001 四个女学生 vs n4001 黑发男人）。2026-11-25 用户核对后确认
            # 4xxx 不是剧情头像，这里不再给 npc 立绘挂 n####。
            forms[raw] = {"b": "npc", "id": cid, "avatar": None}
        elif b == "enemy":
            k = f"e{cid:04d}"
            forms[raw] = {"b": "enemy", "id": cid, "avatar": k if _has(k) else None}

    # 再补上“有头像但没有立绘组”的官方编号（例如只出现在剧情名条里的 NPC）。
    for stem in os.listdir(os.path.join(IMG, "avatar")):
        m = re.match(r"^([dbne])(\d+)\.png$", stem)
        if not m:
            continue
        kind, num = m.group(1), m.group(2)
        cid = int(num)
        if kind == "d":
            raw = str(cid)
            forms.setdefault(raw, {"b": "char", "id": cid, "base": "daily",
                                   "daily": f"d{cid:03d}", "battle": None})
            if forms[raw].get("daily") is None:
                forms[raw]["daily"] = f"d{cid:03d}"
        elif kind == "b":
            raw = f"{cid:03d}"
            forms.setdefault(raw, {"b": "char", "id": cid, "base": "battle",
                                   "daily": None, "battle": f"b{cid:03d}"})
            if forms[raw].get("battle") is None:
                forms[raw]["battle"] = f"b{cid:03d}"
        elif kind == "n":
            # 4xxx 不是剧情头像（见上面）：即使本机有 n 文件也不写进映射。
            continue
        elif kind == "e":
            raw = str(cid)
            forms.setdefault(raw, {"b": "enemy", "id": cid,
                                   "avatar": f"e{cid:04d}"})

    # 只有补零编号（如 078 / 0274）而无同名 raw（78 / 274）的角色，
    # 就是“只有服装变身/常态即变身”的第二类；有 raw 的则第一类。
    # 这个判断只用 standmap 的原始编号字符串，不依赖剧情文本，也不需要 AI。
    padded_only = sorted(
        cid for cid, raws in char_raws.items()
        if raws and all(raw != str(cid) for raw in raws)
    )

    obj = {"v": 3, "forms": forms, "groups": gm,
           "paddedOnly": padded_only,
           "counts": {
               "forms": len(forms),
               "daily": sum(1 for v in forms.values() if v.get("daily")),
               "battle": sum(1 for v in forms.values() if v.get("battle")),
               "npc": sum(1 for v in forms.values() if v.get("b") == "npc"),
               "enemy": sum(1 for v in forms.values() if v.get("b") == "enemy"),
               "padded_only": len(padded_only),
           }}
    os.makedirs(DATA, exist_ok=True)
    p = os.path.join(DATA, "avatarmap.js")
    tmp = p + ".tmp"
    with open(tmp, "w", encoding="utf-8", newline="\n") as f:
        f.write("window.__AVATARMAP=")
        f.write(json.dumps(obj, ensure_ascii=False, separators=(",", ":")))
        f.write(";\n")
    os.replace(tmp, p)
    return obj["counts"]


# ================================================================ 立绘合成


def _say(msg: str, tag: str = "stand") -> None:
    """写进 app.log，并挂到「当前那个任务」的记录上（页面「详情」里能看到）。

    **不再打到启动窗口**（2026-11-18 用户要求：窗口只是启动说明，看完就关；
    要看过程就去页面的操作记录 / 任务详情）。以前这些「立绘尺寸一致 ✓」
    「⚠ 落点可疑」既 print 又落盘，结果用户在 CMD 里看到一堆看不懂的日志，
    还得在窗口和页面之间来回切。

    历史上 print 还惹过一次大祸：GBK 管道打不出 ✓ / ⚠ 会抛 UnicodeEncodeError，
    顺着 compose_stands() 冒到 install_unit()，把 74 部剧情全判成安装失败
    （2026-11-02）。现在不 print 了，这条路径彻底不会再影响业务。
    """
    try:
        from .. import log as applog
        applog.log(msg, tag=tag)
    except Exception:                                          # noqa: BLE001
        pass
    try:
        from .. import jobs as _jobs
        _j = _jobs.current()
        if _j is not None:
            _j.log_lines([msg])
    except Exception:                                          # noqa: BLE001
        pass


def stand_size_report(nums) -> list[str]:
    """检查同一 (编号, 服装) 下所有立绘的尺寸是否一致。

    不一致通常意味着**串了另一套素材**：CDN 上 ``standimage_stand_36_*`` 与
    ``standimage_stand_036_*`` 是两个不同角色/形态，一旦解析错，合成出来的图
    尺寸就和同组其它表情对不上（历史上 stand_36 整组被 036 的包覆盖过，
    表现就是「同一个地方立绘不对」）。
    """
    from PIL import Image
    d = os.path.join(IMG, "stand")
    want = {str(n) for n in nums}
    bygrp: dict = {}
    try:
        files = os.listdir(d)
    except OSError:
        return []
    for fn in files:
        m = re.fullmatch(r"stand_(\d+)_([0-9A-F]+)_([0-9A-F]+)\.webp", fn)
        if not m or m.group(1) not in want:
            continue
        bygrp.setdefault((m.group(1), m.group(2)), []).append(fn)
    out = []
    for (num, cloth), fns in sorted(bygrp.items()):
        sizes: dict = {}
        for fn in fns:
            try:
                with Image.open(os.path.join(d, fn)) as im:
                    sizes.setdefault(im.size, []).append(fn)
            except Exception:                                  # noqa: BLE001
                continue
        if len(sizes) > 1:
            detail = "，".join(f"{w}x{h}×{len(v)}"
                              for (w, h), v in sorted(sizes.items()))
            out.append(f"{num}/{cloth}: {detail}")
    return out


def regen_stand_box() -> None:
    """重生成 ``data/stand_box.js`` —— 立绘在 1280x720 画布上的官方落点与尺寸。

    来源是资源包 ``base_info`` 的 AlphaCutRect（Center = 原样，Left/Right 再平移
    站位锚点 ±320）。前端没有这张表就只能"贴底居中 + 按人数缩小"，表现是立绘
    比游戏里小一圈、位置偏低（伞/头顶明显违和）。所以每次合成完立绘都要刷一次。
    全量只读 TextAsset、不解码贴图，秒级；失败不能拖累安装，异常一律吞掉。
    """
    try:
        run_script("gen_stand_box.py", quiet=True)
    except Exception as e:                                     # noqa: BLE001
        _say(f"  stand_box.js 生成失败（立绘回退旧布局）：{e}")


def compose_stands(nums) -> None:
    """委派 ``compose_stand_all.py`` 合成表情差分，并**合并**落点文件。

    坑：该脚本每次都会用本次结果**整体覆盖** ``stand_slot.json``。
    按角色过滤跑一次，就会把别的角色的落点记录抹掉。所以这里跑完立即与旧值
    merge，保证增量更新不破坏全量。
    """
    _compose([str(n) for n in sorted(nums)], nums)


def compose_stands_all_packs(nums=None) -> int:
    """按**已下载的立绘源包**把每套服装的全套表情合成出来（含剧本从未用到的）。

    为什么要单独一条路：装剧情只下载该剧情引用到的源包，合成也只做
    ``parts.stand`` 里那几张表情；官方每套服装包里一般 7~12 张表情，
    剩下那批"剧情里从来不会出现"的立绘永远不会有成品 —— 立绘页看着就是
    整组缺几张。``--all-packs`` 不看剧本、按包做，已存在的成品仍走幂等守卫
    （不重写），所以重复点「补全」不会白跑。

    ``nums`` 给了就只跑这些编号（调用方分批调用，进度条才有变化）。

    **返回子进程退出码**：非 0 = 有服装没合成成功（脚本会打印是哪几套）。
    调用方必须当失败处理 —— 以前这里吞掉退出码，那一批的服装就永远缺着，
    而完成标记照样写着「已就绪」（2026-11-20 反馈）。
    """
    chunk = [str(n) for n in sorted(nums or [])]
    return _compose(["--all-packs"] + chunk, chunk)


def _compose(args, nums) -> int:
    """跑一次 ``compose_stand_all.py`` 并做合并 / 质检（两条入口共用）。

    ``nums`` 为空 = 全量按包模式（``--all-packs``），此时质检不按编号过滤。
    返回子进程退出码（0 = 全部成功）。
    """
    slot_path = os.path.join(DATA, "stand_slot.json")
    backup = None
    if os.path.exists(slot_path):
        # 备份放工作区的 _archive/，别污染交付目录 web/data
        arch = ARCHIVE_DIR
        os.makedirs(arch, exist_ok=True)
        backup = os.path.join(arch, "stand_slot.json.prev")
        shutil.copy2(slot_path, backup)

    t0 = time.time()
    rc = run_script("compose_stand_all.py", *args, quiet=True)
    if rc != 0:
        _say(f"  compose_stand_all 退出码 {rc}")

    # merge：旧值为底，本次结果覆盖
    if backup and os.path.exists(slot_path):
        old = json.load(open(backup, encoding="utf-8"))
        new = json.load(open(slot_path, encoding="utf-8"))
        merged = dict(old)
        merged.update(new)
        with open(slot_path, "w", encoding="utf-8") as f:
            json.dump(merged, f, ensure_ascii=False, separators=(",", ":"))
        _say(f"  stand_slot.json merge：旧 {len(old)} + 新 {len(new)}"
             f" -> {len(merged)}")
    # 落点质量自检结果（compose_stand_all.py 写在 _archive/stand_slot_qc.json）：
    # diff 大 = 表情层与底图在该落点对不上（历史"总有几张错位"就是靠这个兜住的）
    qc = os.path.join(ARCHIVE_DIR, "stand_slot_qc.json")
    if os.path.exists(qc):
        try:
            bad = json.load(open(qc, encoding="utf-8"))
        except Exception:
            bad = []
        ids = set()
        for n in nums:
            ids.add(str(n))
            ids.add(f"{int(n):04d}")
        # 全量按包模式（nums 为空）不按编号过滤：一次跑的就是全库
        mine = bad if not nums else [b for b in bad
                                     if b.get("key", "").split("_")[0] in ids]
        if mine:
            _say(f"  ⚠ 立绘落点可疑 {len(mine)} 组（表情/底图对不上，见 "
                 f"_archive/stand_slot_qc.json）")
            for b in mine[:5]:
                _say(f"    {b['key']} slot={b['slot']} diff={b['diff']}")

    # 尺寸一致性：串了另一套素材时，同组表情尺寸会对不上（这次立绘串号的直接症状）
    bad_sz = stand_size_report(nums)
    if bad_sz:
        _say(f"  ⚠ 立绘尺寸不一致 {len(bad_sz)} 组（可能串了另一套素材）")
        for b in bad_sz[:8]:
            _say("    " + b)
    else:
        _say("  立绘尺寸一致 ✓")
    # 画布落点表要跟着一起刷：漏了就会"新装的角色立绘比游戏里小一圈、还贴底"
    regen_stand_box()
    _say(f"  合成用时 {time.time() - t0:.0f}s")
    return rc


def clear_x2_pending() -> None:
    """清空 ``_archive/x2_pending.json``（api 把高清图重做完/删掉之后调）。

    不清的话下次体检还会把它当待办再交一遍 —— 为了「跑了一半也不丢」，
    这份清单是累积的，清空的责任在处理方。
    """
    try:
        os.remove(os.path.join(ROOT, "userdata", "_archive", "x2_pending.json"))
    except OSError:
        pass


#: 体检脚本往 stdout 报进度的行前缀（``compose_stand_all.PROG_TAG`` 的副本）。
#:
#: 故意不 ``import compose_stand_all`` 来取常量：那个脚本顶层会 import
#: UnityPy / lz4，缺依赖时连服务都起不来（见本文件开头那段 try/except 的说明）。
_PROG_TAG = "@PROG"

#: 体检（脚本部分）在整条进度条上占 0–85%，剩下 15% 留给「重做高清图」。
#: api 的 ``/api/stand/repair`` 用这个数当超分阶段的起点。
REPAIR_SCRIPT_PCT = 85.0

#: 体检报告落盘位置（脚本写的是它自己的 BASE = ``userdata/_archive``，
#: 而本模块的 ARCHIVE_DIR 是 ``userdata/cdn/archive`` —— 两者不是一个目录，别混用）。
_REPAIR_REPORT = os.path.join(ROOT, "userdata", "_archive", "stand_repair_last.json")


def _apply_progress(job, line: str) -> None:
    """把脚本报的一行进度写进任务（``@PROG 42.5 逐个解包检查 800/1900 组``）。"""
    if job is None:
        return
    body = line[len(_PROG_TAG):].strip()
    head, _, label = body.partition(" ")
    try:
        pct = float(head)
    except ValueError:
        return
    try:
        # span=0：这个阶段的百分比完全由脚本给，不按 done/total 重算。
        # 乘 0.85 是把脚本的 0–100 映射到整条进度条的前 85%（后面还有
        # 「重做高清图」要跑，不能让它占满 —— 否则修完立刻又跳回 0%）。
        job.phase(pct * REPAIR_SCRIPT_PCT / 100.0, 0.0)
        if label:
            job.progress(message=label)
    except Exception:                                          # noqa: BLE001
        pass


def _run_repair_script(job=None) -> int:
    """跑 ``compose_stand_all.py --repair``，边跑边把 ``@PROG`` 行喂给任务进度。

    为什么不用 ``run_script(quiet=True)``：那条路是 ``subprocess.run``，要把子进程
    的输出全收完才返回 —— 体检要解包上千个包、跑好几分钟，期间页面上的进度条始终
    是 0%（2026-11-16 用户反馈「一直是 0%，过几分钟突然 100%」，看着像卡死）。
    这里改成 Popen 逐行读：子进程每报一行进度，任务条就往前走一点。
    """
    cmd = [sys.executable, os.path.join(SCRIPTS, "compose_stand_all.py"), "--repair"]
    env = dict(os.environ, PYTHONUTF8="1", PYTHONIOENCODING="utf-8",
               PYTHONUNBUFFERED="1")     # 不关缓冲的话管道里要等一大块才吐出来
    lines: list[str] = []
    p = proc.popen(cmd, cwd=WS, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                   text=True, encoding="utf-8", errors="replace",
                   bufsize=1, env=env)
    try:
        for raw in p.stdout:
            if job is not None and getattr(job, "cancelled", False):
                _say("  用户取消，正在停掉立绘体检")
                p.terminate()
                break
            ln = raw.rstrip()
            if not ln:
                continue
            if ln.startswith(_PROG_TAG):
                _apply_progress(job, ln)
                continue
            lines.append(ln)
            if job is not None:                # 页面「查看更多」里也要能看到
                try:
                    job.log_lines([ln])
                except Exception:                              # noqa: BLE001
                    pass
    finally:
        try:
            p.stdout.close()
        except Exception:                                      # noqa: BLE001
            pass
        proc.reap(p)
        try:
            rc = p.wait(timeout=20)
        except Exception:                                      # noqa: BLE001
            p.kill()
            rc = -1
    # 关键决策（用了哪个包 / 缺哪一层 / 落点来源）必须落盘：GUI 用户看不到控制台，
    # 出事时只有 app.log 可查（与 run_script 的 quiet 分支保持一致）。
    try:
        from .. import log as applog
        applog.log(f"  [compose_stand_all.py] exit={rc}", tag="stand")
        for ln in lines[:200]:
            applog.log("    " + ln, tag="stand")
        if len(lines) > 200:
            applog.log(f"    …（其余 {len(lines) - 200} 行略）", tag="stand")
    except Exception:                                          # noqa: BLE001
        pass
    return rc


def repair_stands(job=None) -> dict:
    """全库体检并修复立绘（资源管理页「检查并修复立绘」按钮 / ``compose_stand_all --repair``）。

    为什么要单独一步：立绘是本机从 CDN 包合成的产物（``web/media/img/stand``），
    不在更新器白名单里（那边只覆盖程序文件 + 少数 web/data 索引），所以升级程序
    本身不会修好老图 —— 除非用户重装那部剧情。这条路径就是给老用户补的。

    **不靠任何写死的编号清单**（不能把"哪些素材有问题"传上 GitHub），四项检查
    全部从图像特征判定：半透明躯体、同组尺寸不一致、**成品与当前逻辑重做结果
    对不上**（旧图/错位/串包，唯一能看见"源包没问题但页面上的图是错的"的一项）、
    表情层与底图重叠区亮暗比/对齐色差偏离。重写也改不好的（源素材层面）会记进
    ``_archive/stand_src_suspect.json``，之后不再重复重做。
    """
    lock = os.path.join(ARCHIVE_DIR, ".stand_repair.lock")
    try:
        os.makedirs(ARCHIVE_DIR, exist_ok=True)
        if os.path.exists(lock):
            _say("  立绘体检已经在跑了，这次跳过")
            return {"fixed": [], "x2_stale": [], "rc": 0, "busy": True}
        open(lock, "w", encoding="utf-8").close()
    except OSError:
        pass
    report: dict = {}
    rc = 1
    t0 = time.time()
    try:
        rc = _run_repair_script(job)
        if rc == 0:
            _say(f"  立绘体检完成（{time.time() - t0:.0f}s）")
        else:
            _say(f"  立绘体检退出码 {rc}")
    except Exception as e:                                     # noqa: BLE001
        _say(f"  立绘体检失败：{e}")
    finally:
        try:
            os.remove(lock)
        except OSError:
            pass
    # 脚本会把「修了哪些组 / 哪些组还有旧高清图」落盘，调用方（api）据此重做超分。
    # **必须按 mtime 认这次写的**：脚本失败/提前退出时不落盘，直接读文件会读到
    # 上一次的报告 —— 那正是"刚检查完就说没有任何问题"的来源之一。
    try:
        if os.path.exists(_REPAIR_REPORT) \
                and os.path.getmtime(_REPAIR_REPORT) >= t0 - 5:
            with open(_REPAIR_REPORT, encoding="utf-8") as f:
                report = json.load(f)
    except Exception:                                          # noqa: BLE001
        report = {}
    if not isinstance(report, dict):
        report = {}
    report.setdefault("fixed", [])
    report.setdefault("x2_stale", [])
    report["rc"] = rc
    report["secs"] = round(time.time() - t0)
    return report


def fill_missing_stands(keys, job=None) -> list[str]:
    """给"剧本引用了、但合成不出对应表情"的立绘 key 兜一张同套素体立绘。

    为什么需要：少数 key 的第三个字段不是脸部件编号，而是把文本（如 ボイス）
    当成表情码在用，分层包里根本没有这个表情 —— 合成阶段会跳过它，播放到那句
    就是**整张立绘消失**（e2e 里 char_2 装完自检报的"立绘引用缺 2 个"就是这种）。
    这里用同一套衣服的素体表情（8AEE967B）复制一份顶上：表情未必对，但比空着强，
    而且补了哪些 key 会写进日志，日后能核对。

    只在 ``regen_maps`` 之前调用才有意义（imgmap 是按目录里的文件扫出来的）。
    """
    stand_dir = os.path.join(IMG, "stand")
    out: list[str] = []
    if not os.path.isdir(stand_dir):
        return out
    have = set(os.listdir(stand_dir))
    for key in sorted(keys or ()):
        fn = f"{key}.webp"
        if fn in have:
            continue
        m = re.match(r"stand_(\d+)_([0-9A-Fa-f]+)_([0-9A-Za-z]+)$", key)
        if not m:
            continue
        num, cloth = m.group(1), m.group(2)
        prefix = f"stand_{int(num)}_{cloth}_"
        cands = [f"{prefix}8AEE967B.webp"] + [
            n for n in sorted(have) if n.startswith(prefix) and n.endswith(".webp")]
        src = next((c for c in cands if c in have), None)
        if not src:
            continue
        shutil.copy2(os.path.join(stand_dir, src),
                     os.path.join(stand_dir, fn))
        have.add(fn)
        out.append(key)
    if out and job is not None:
        job.log(f"⑤b 立绘兜底：{len(out)} 个 key 没有对应表情，用素体顶替"
                f"（{', '.join(out[:3])}{'…' if len(out) > 3 else ''}）")
    return out


# ================================================================ 映射表


def regen_imgmap() -> None:
    """委派旧脚本重生成 ``imgmap.js``（全量、幂等、只读磁盘，秒级）。"""
    run_script("gen_imgmap.py", quiet=True)


def regen_mediaindex() -> None:
    """刷新 ``data/mediaindex.js``（头像 / 剧情横幅的**本机真实清单**）。

    每次导出完头像或横幅都要调一次：前端拿它决定"这张图要不要请求"。
    以前靠 98% 阈值猜，官方一上新角色就对新角色刷 404（2026-11-06 反馈），
    这里保证清单和磁盘同步 —— 装完这部剧，它的图马上就能显示。

    失败只影响"会不会多一次 404"，绝不能拖累安装流程，所以异常一律吞掉。
    """
    try:
        from .. import media
        media.write_mediaindex()
    except Exception:                                          # noqa: BLE001
        pass


def regen_sfxmap() -> int:
    """把 ``export_sfx.py`` 产出的 ``sfxmap.json`` 转成网页要的 ``sfxmap.js``。

    这是旧链路的断口：网页加载的是 ``sfxmap.js``，但脚本只写 ``sfxmap.json``，
    以前靠手动转换。这里补上。
    """
    src = os.path.join(DATA, "sfxmap.json")
    out = os.path.join(DATA, "sfxmap.js")
    if not os.path.exists(src):
        # 没装公共素材（BGM / 音效）时也要留一份**空表**：
        # 播放器三个页面都无条件加载 data/sfxmap.js，视频导出（tools/video/
        # story.py）也直接读它 —— 缺文件就是 404 + 导出直接崩。
        if not os.path.exists(out):
            with open(out, "w", encoding="utf-8") as f:
                f.write("window.__SFX={};")
            print("  sfxmap.js：空表（还没装公共素材的音效）")
        return 0
    mp = json.load(open(src, encoding="utf-8"))
    # 网页里的媒体统一在 media/ 下；sfxmap.json 记的是相对 web 根的 audio/...
    mp = {k: ("media/" + v if v.startswith("audio/") else v)
          for k, v in mp.items()}
    out = os.path.join(DATA, "sfxmap.js")
    with open(out, "w", encoding="utf-8") as f:
        f.write("window.__SFX=" + json.dumps(mp, ensure_ascii=False,
                                            separators=(",", ":")) + ";")
    print(f"  sfxmap.js：{len(mp)} 条")
    return len(mp)


def regen_standmap() -> None:
    """重生成 ``data/standmap.js``（立绘 / SD 页的分组表）。

    为什么不并进 ``gen_imgmap``：imgmap 只登记"剧本引用过的"键，而立绘页要
    把磁盘上**所有**立绘都列出来（含剧本没提到、但合成时一起产出的服装）。
    扫 1.9 万个文件名、几百毫秒，装完一部剧情跑一次完全值得 ——
    否则用户装完新角色，立绘页里还是看不到他。
    """
    try:
        run_script("export_standmap.py", quiet=True)
    except Exception:                                          # noqa: BLE001
        pass
    # 立绘编号决定“有常态 raw / 只有 padded 服装形态”的分类；
    # standmap 一变就同步重建 avatarmap 的 paddedOnly，避免自动更新后还用手工名单。
    try:
        regen_avatarmap()
    except Exception:                                          # noqa: BLE001
        pass


def regen_maps() -> None:
    regen_imgmap()
    regen_sfxmap()
    # 立绘分组表：装完剧情要能立刻在「角色立绘」页看到新素材
    regen_standmap()
    # 话者名 → 立绘编号的自动索引：随剧情安装重建，不维护手工短名表。
    try:
        run_script("gen_avnames.py", quiet=True)
    except Exception:                                          # noqa: BLE001
        pass
    # 2026-11-16：SD 整体停用，不再重新生成 sdmap.js
    # try:
    #     run_script("export_sd.py", "--catalog", quiet=True)
    # except Exception:
    #     pass


# ================================================================ 角色名 / 元数据


def _read_js_obj(path: str) -> dict:
    """读 ``window.__XXX={...};`` 这种一眼 JSON 的数据文件（坏了就当空）。"""
    try:
        with open(path, encoding="utf-8") as f:
            raw = f.read()
        return json.loads(raw[raw.index("{"): raw.rindex("}") + 1])
    except Exception:                                          # noqa: BLE001
        return {}


def _read_js_list(path: str) -> list:
    """读 ``window.__XXX=[...];``（数组型，如 othereps.js）。"""
    try:
        with open(path, encoding="utf-8-sig") as f:
            raw = f.read()
        d = json.loads(raw[raw.index("["): raw.rindex("]") + 1])
        return d if isinstance(d, list) else []
    except Exception:                                          # noqa: BLE001
        return []


def _write_js_obj(path: str, marker: str, data: dict) -> bool:
    """按生成脚本的排版写回（紧凑、无空格），先写临时文件再替换。

    **内容没变就不动文件**：这些表会被启动时的目录校正反复算一遍，如果每次都
    重写，mtime 每次都变 → `/api/dataver` 一直报"数据变了" → 页面前后台不停
    重载数据表（用户会看到列表闪、滚动位置丢）。
    """
    text = f"window.{marker}={json.dumps(data, ensure_ascii=False, separators=(',', ':'))};"
    try:
        with open(path, encoding="utf-8") as f:
            if f.read() == text:
                return False
    except OSError:
        pass
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        f.write(text)
    os.replace(tmp, path)
    return True


def _note(msg: str, tag: str = "names") -> None:
    """重建名单/元数据的可观测性：既 print 也写 ``app.log``。

    GUI 用户看不到 stdout，而"这次拒绝了哪些改名""哪些角色元数据是沿用旧版"
    恰恰是事后排查唯一有用的线索。

    走 :func:`_say`（它给 ``print`` 兜了一层 ``UnicodeEncodeError``）：这里的
    文案带 ⚠，在 GBK 控制台 / 被重定向的 stdout 下 ``print`` 会抛异常，而
    :func:`fetch` 的"下载失败汇总"就从这里出去 —— 打不出来不该把整部剧情判失败。
    """
    _say("  " + msg, tag=tag)


def regen_names(use_wiki: bool = True) -> None:
    """先 ``extract_names.py`` 刷新 ``char_names.json``，再生成 ``names.js``。

    两个生成者的取舍：``gen_names_final.py`` 用 WIKI 校对过的人名
    （``char_names_wiki.json``），是终版；``gen_names_js.py`` 直接用
    ``char_names.json``。有 WIKI 数据就用前者，否则后者。

    覆盖前先留一份备份到 ``_archive/``：这两个脚本是"整体重写"，万一哪天上游
    判定逻辑改了，还能立刻回退到旧名单。

    **已有的名字不许被重生成改掉**：这两份源表（剧本抽取的 ``char_names.json``、
    WIKI 的 ``char_names_wiki.json``）和播放器的角色 id **不同源**，按 id 覆盖会整体
    错位。2026-11-03 实测：装一部剧情触发本函数后，11 号被改成「カンナ」（剧本里
    「ルビー」出现 145 次）、13 号被改成「花のチルカ」（剧本里「サファイア」124 次）、
    217 号变成「ハロウィンノドカ (217)」——9 个角色名后面还带上 "(id)" 后缀，
    连带 ``charmeta.js`` 有 11 个角色查不到元数据（稀有度/实装日期直接消失）。
    所以这里只**采纳新增角色**的名字，已有 id 的名字一律沿用旧表。

    **新表里「消失」的 id 也要保留**（2026-11-03 修）：``gen_names_final.py`` 的数据源
    是人工维护的 ``char_names_wiki.json`` 快照，新角色实装后它往往还没收录，重生成就会
    把出厂 ``names.js`` 里已经有的名字整条删掉 —— 实测 415「ハロウィンミヤビ」被删后，
    左侧列表退回「ID 415」，``charmeta.js`` 也跟着少一条（gen_charmeta 按名字查表）。
    所以这里和 :func:`regen_charmeta` 一样：**只补不删**。
    """
    arch = ARCHIVE_DIR
    os.makedirs(arch, exist_ok=True)
    for f in ("char_names.json",):
        p = os.path.join(WS, f)
        if os.path.exists(p):
            shutil.copy2(p, os.path.join(arch, f + ".prev"))
    out = os.path.join(DATA, "names.js")
    prev = _read_js_obj(out)
    if os.path.exists(out):
        shutil.copy2(out, os.path.join(arch, "names.js.prev"))
    run_script("extract_names.py", quiet=True)
    wiki = os.path.join(WS, "char_names_wiki.json")
    if use_wiki and os.path.exists(wiki):
        run_script("gen_names_final.py", quiet=True)
    else:
        run_script("gen_names_js.py", quiet=True)

    new = _read_js_obj(out)
    if not prev or not new:
        return
    rejected, merged = [], dict(new)
    lost = sorted((c for c in prev if c not in new), key=lambda s: int(s))
    for cid in lost:
        merged[cid] = prev[cid]                   # 新表没收录的旧 id → 沿用旧名，别删
    for cid, nm in prev.items():
        if cid in merged and merged[cid] != nm:
            rejected.append((cid, nm, merged[cid]))
            merged[cid] = nm                      # 沿用旧名，拒绝这次"改名"
    adopted = sorted((c for c in new if c not in prev), key=lambda s: int(s))
    if rejected or lost:
        _write_js_obj(out, "__NAMES", merged)
    if rejected:
        sample = "；".join(f"{c}: {o}（新表给 {n}）" for c, o, n in rejected[:3])
        _note(f"名字：拒绝 {len(rejected)} 处改名（沿用旧表），例如 {sample}")
    if lost:
        _note(f"名字：{len(lost)} 个角色新表里没有，沿用旧表"
              f"（{', '.join(lost[:8])}）")
    if adopted:
        _note(f"名字：新增 {len(adopted)} 个角色 → {', '.join(adopted[:8])}")


def regen_charmeta() -> None:
    """稀有度/实装日期/头像。依赖 ``names.js`` 已存在，所以必须排在 names 之后。

    **只补不删**：``gen_charmeta.py`` 是"按名字查表"，查不到就整条不写。名字表一旦
    有一点偏差（见 :func:`regen_names` 的说明），角色就会从 charmeta.js 里消失，
    界面上稀有度/实装日期/职业全空、按 R/SSR 筛选也筛不到。所以这里把上一版里
    有、这一版里没有的条目**原样贴回去**。

    另外再**按 id 补一轮**（2026-11-18 修）：``gen_charmeta.py`` 只认"名字完全
    相同"，而新角色的 Wiki 名和剧本名经常不是一种写法（Wiki「魔女チィコ」/ 剧本
    「チィコ・リョウ」），于是稀有度/类型永远空着、按 SSR 筛选也筛不到。补法见
    :func:`_bind_meta_by_id`。
    """
    if not os.path.exists(os.path.join(WS, "char_meta.json")):
        print("  跳过 gen_charmeta.py：缺少 char_meta.json")
        return
    out = os.path.join(DATA, "charmeta.js")
    prev = _read_js_obj(out)
    run_script("gen_charmeta.py", quiet=True)
    new = _read_js_obj(out)
    if new:
        kept = [c for c in (prev or {}) if c not in new]
        if kept:
            merged = dict(new)
            for c in kept:
                merged[c] = prev[c]
            new = merged
            _note(f"⚠ 元数据：{len(kept)} 个角色新表里查不到，沿用上一版"
                  f"（{', '.join(sorted(kept, key=int)[:8])}）", tag="charmeta")
        filled = _bind_meta_by_id(new)
        if filled:
            _write_js_obj(out, "__CHARMETA", new)
            _note(f"元数据：{filled} 个角色按 id 补上了稀有度 / 实装日"
                  f"（Wiki 名与剧本名写法不同）", tag="charmeta")


def _bind_meta_by_id(entries: dict) -> int:
    """按 id 把「名字键」元信息补进 ``charmeta`` 条目，返回补到的个数（原地改）。

    只填**空着的**字段（稀有度 / 类型）；实装日只认 Wiki 的真日期 —— 旧版本留下
    的推定值（``dEst``，其实是本机下载时间）不算数，不能贴到界面上。
    """
    from . import wiki as wiki_mod
    names = _load_names()
    meta = _read_char_meta()
    if not names or not meta:
        return 0
    index = wiki_mod.meta_index(meta)
    filled = 0
    for cid, nm in names.items():
        cur = entries.get(str(cid))
        if not isinstance(cur, dict):
            continue
        if cur.get("r") and cur.get("d") and cur.get("t"):
            continue
        m = wiki_mod.meta_for_name(nm, index)
        if not m:
            continue
        before = dict(cur)
        for k in ("r", "t"):
            if not cur.get(k) and m.get(k):
                cur[k] = m[k]
        # 推定实装日（dEst）不是 Wiki 给的，不能当实装日用
        if m.get("d") and not m.get("dEst"):
            cur["d"] = m["d"]
        if cur != before:
            filled += 1
    return filled


def _cdn_file_date(name: str) -> str:
    """**资源包源文件**的日期（``YYYY/MM/DD``），查不到返回空串。

    口径（用户 2026-11-25 明确）：要用"资源包源文件"的创建日期，**不是本机**
    下载/解包出来的文件时间 —— 本机时间每个用户都不一样，拿它当实装日毫无意义。

    源文件时间只能从资源 CDN 的响应头拿：``Last-Modified``（服务器上的文件时间，
    对所有人一致）。它比真实「実装日」略早（包里是上架前打好的，实测新角色早
    3~5 天），所以只作为**临时值**，Wiki 给出真日期时由 ``wiki.merge_meta`` 覆盖。

    时区按 JST 换算：游戏与 Wiki 的日期都是日本时间，而 HTTP 头是 GMT。
    """
    from email.utils import parsedate_to_datetime
    from datetime import timedelta
    try:
        h = head(bundle_url(name))
    except Exception as e:                                     # noqa: BLE001
        _log(f"查源文件日期失败（{name}）：{str(e)[:100]}")
        return ""
    lm = (h or {}).get("Last-Modified") or ""
    if not lm:
        return ""
    try:
        dt = parsedate_to_datetime(lm)
        if dt is None:
            return ""
        return (dt + timedelta(hours=9)).strftime("%Y/%m/%d")
    except Exception:                                          # noqa: BLE001
        return ""


def _ws_meta_path() -> str:
    return os.path.join(WS, "char_meta.json")


def _read_ws_meta() -> dict:
    p = _ws_meta_path()
    if not os.path.exists(p):
        return {}
    try:
        with open(p, encoding="utf-8") as f:
            return json.load(f) or {}
    except Exception:                                          # noqa: BLE001
        return {}


def _write_ws_meta(meta: dict) -> None:
    """原子写 ``userdata/char_meta.json``（缩进 1，和 sync_wiki 一致）。"""
    p = _ws_meta_path()
    os.makedirs(os.path.dirname(p) or ".", exist_ok=True)
    tmp = p + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(meta, f, ensure_ascii=False, indent=1)
    os.replace(tmp, p)


def ensure_pack_date(cid: int) -> str:
    """给还没有实装日的角色记一个**包日期**（源包文件日期），返回写入值或空。

    用户 2026-11-25 定的规则：
      · 实装日只以 Wiki 为准（``d``）；
      · Wiki 没有实装日时，才用「资源包**源文件**日期」顶上，存成 **``p``
        （包日期）**，页面显示时必须写「包日期」而不是「实装日」；
      · 源文件 = CDN 上那份包的时间（``Last-Modified``，对所有人一致），
        绝不是本机下载文件的 ctime（旧实现就是这么错的，见
        :func:`repair_est_char_dates`）；
      · 编号 < 100 的老角色：``p`` 只用来参与"按实装日期"排序，页面上留空
        （由前端按 id 判断，见 ``cg.js`` / ``storylist.js``）。
    """
    names = _load_names()
    nm = names.get(str(cid))
    if not nm:
        return ""
    base = _NAME_SUFFIX_RE.sub("", nm)
    meta = _read_ws_meta()
    cur = dict(meta.get(base) or {})
    if cur.get("d") or cur.get("p"):
        return ""                       # 实装日已有，或包日期已经记过
    p = _cdn_file_date(f"bundle_scenarioscript_char_{cid}")
    if not p:
        return ""
    cur["p"] = p
    meta[base] = cur
    _write_ws_meta(meta)
    return p


def fill_pack_dates(job=None, limit: int = 400) -> int:
    """给「Wiki 没有实装日、也还没记包日期」的角色批量补 ``p``，返回补到几个。

    只由**用户显式动作**（「更新角色信息」）触发：每个角色一个 HEAD 请求，
    不下载包。连续 3 次查不到就认为网络/源不可用，直接停，下次再补（幂等）。
    """
    meta = _read_ws_meta()
    names = _load_names()
    rev: dict = {}
    for cid, nm in names.items():
        rev.setdefault(_NAME_SUFFIX_RE.sub("", nm), str(cid))
    todo = [(nm, m) for nm, m in meta.items()
            if isinstance(m, dict) and not m.get("d") and not m.get("p")]
    if not todo:
        return 0
    n = fails = 0
    for i, (nm, m) in enumerate(todo[:limit], 1):
        cid = rev.get(_NAME_SUFFIX_RE.sub("", nm))
        if not cid:
            continue
        p = _cdn_file_date(f"bundle_scenarioscript_char_{cid}")
        if not p:
            fails += 1
            if fails >= 3:
                if job is not None:
                    job.log(f"   源包日期查询连续失败，先停在 {i}/{len(todo)}"
                            "（下次「更新角色信息」继续补）")
                break
            continue
        fails = 0
        m["p"] = p
        n += 1
    if n:
        _write_ws_meta(meta)
        if job is not None:
            job.log(f"   补了 {n} 个角色信息表的「包日期」（源包文件日期；"
                    "Wiki 有实装日的不用它）")
    return n


def repair_est_char_dates() -> int:
    """清掉**旧版错值**（``dEst``）、把旧 ``dSrc`` 迁到 ``p``，返回处理条数。

    2026-10-30 的实现把「本机剧本包 ctime」当实装日写入（``dEst=1``），重装/补下
    过的老角色因此被写成重下那天（2026-11-25 用户报的三个 2020 年老角色都是
    2026/11/16）。这种值不可能对，一律清成空 =「未知」。

    若表里还有过渡版本写的 ``dSrc``（源文件日期，写在了 ``d`` 上），搬到 ``p`` ——
    那是「包日期」而不是实装日，不能再叫实装日。
    """
    meta = _read_ws_meta()
    n = 0
    for _name, m in list(meta.items()):
        if not isinstance(m, dict):
            continue
        if m.get("dSrc"):
            if m.get("d") and not m.get("p"):
                m["p"] = m["d"]
            m.pop("dSrc", None)
            m.pop("d", None)
            n += 1
        if m.get("dEst"):
            m.pop("dEst", None)
            m.pop("d", None)
            n += 1
    if not n:
        return 0
    _write_ws_meta(meta)
    return n


def _load_names() -> dict:
    """读 ``{角色id: 日文名}``。

    注意：``names.js`` 实际在 ``web/data``（= ``DATA``），userdata 里没有，
    所以先试 DATA，再退回 WS。
    """
    for p in (os.path.join(DATA, "names.js"), os.path.join(WS, "names.js")):
        try:
            with open(p, encoding="utf-8") as f:
                raw = f.read()
            return json.loads(raw[raw.index("{"): raw.rindex("}") + 1])
        except Exception:                                      # noqa: BLE001
            continue
    return {}


#: ``names.js`` 为消歧义加的「(id)」后缀（重名角色才有）
_NAME_SUFFIX_RE = re.compile(r"\s*\(\d+\)$")
#: 出厂元信息表（CI 每天写，随程序更新）；``server/cdn/data`` 与 ``WS`` 是同一份结构
FACTORY_META = os.path.join(os.path.dirname(os.path.abspath(__file__)),
                            "data", "char_meta.json")


def _base_name(nm) -> str:
    return _NAME_SUFFIX_RE.sub("", str(nm or "")).strip()


def _name_key(nm) -> str:
    """名字比对口径：与 ``gen_charmeta.py`` 的 ``_nk`` 一致 ——
    NFKC（全角数字/字母转半角）+ 去掉空白、中点、括号。
    不归一的话「妹の１０２４」和「妹の1024」会被当成两个角色。"""
    import unicodedata
    s = unicodedata.normalize("NFKC", _base_name(nm))
    return re.sub(r"[\s・·（）()]", "", s)


def _read_char_meta() -> dict:
    """名字 → ``{r,d,t,…}``：**出厂表打底、工作区表覆盖**。

    为什么要合并两份：出厂表是每日 CI 从 Wiki 抓的（新角色一实装就有名字和
    实装日），工作区表是本机陆续合并/推定出来的（有 ``dEst`` 等本地字段）。
    只读工作区会漏掉出厂表刚抓到的新角色 —— 那正是「Wiki 有、列表里没有」的成因。
    """
    out: dict = {}
    for p in (FACTORY_META, os.path.join(WS, "char_meta.json")):
        if not os.path.exists(p):
            continue
        try:
            with open(p, encoding="utf-8") as f:
                out.update(json.load(f) or {})
        except Exception:                                      # noqa: BLE001
            continue
    return out


def _manifest_char_ids() -> list:
    """官方清单里全部角色 id（升序）。清单没下过 / 解不开就返回空。"""
    try:
        from . import install as cdn_install
        units = (cdn_install.list_units() or {}).get("char") or []
    except Exception:                                          # noqa: BLE001
        return []
    out = []
    for k in units:
        s = str(k)
        if s.startswith("char_") and s[5:].isdigit():
            out.append(int(s[5:]))
    return sorted(out)


def adopt_new_names() -> list:
    """给「清单里有、名单里没有」的新角色补上名字（自动配对，不维护人工表）。

    为什么需要（2026-11-04 实测「メイドハータン 没上站」）：
    新角色一实装，官方清单里立刻有 ``char_416``，Wiki 也立刻有名字 + 实装日
    （每日 CI 已经抓进 ``char_meta.json``），但 ``names.js`` 是**本地解包剧本**
    的产物 —— 没解包就没有这一条，于是整条链路全断：
      · 列表没名字，退回「ID 416」；
      · ``gen_charmeta.py`` 按名字查表，查不到 → 没稀有度 / 没实装日，
        按「实装日期」排序直接沉底（用户看到的就是"没排序"）。
    ``char_meta.json`` 里其实早就有这一条，只是没人把它和 id 挂起来。

    自动挂法：两边各算一次"新的"，**数量相等才动手** ——
      · 新 id   = 清单里有、``names.js`` 里没有；
      · 新名字 = ``char_meta.json`` 里有、``names.js`` 里没有（且稀有度合法 = 真角色）。
    按「实装日升序 ↔ id 升序」一一配对（游戏按实装顺序发 id）。数量对不上就
    原样留着（继续显示 ID NNN）—— 宁可不猜，也不猜错。
    """
    from .wiki import VALID_RARITIES            # 与抓取端共用一份定义，避免飘

    names = _load_names()
    ids = _manifest_char_ids()
    if not names or not ids:
        return []
    valid = set(VALID_RARITIES)
    known = {_name_key(n) for n in names.values()}
    new_ids = sorted(i for i in ids if str(i) not in names)
    meta = _read_char_meta()
    # 只认「比现有角色都晚实装」的未登记名字：
    # char_meta 里长期躺着几条对不上 id 的老名字（妹の1024 / FM77 / Ms.ライトニング…），
    # 不按日期卡住就会被当成本次的新角色，反而把数量凑错。
    latest = max([str((m or {}).get("d") or "") for nm, m in meta.items()
                  if _name_key(nm) in known] or [""])
    fresh = []
    for nm, m in meta.items():
        d = str((m or {}).get("d") or "")
        if _name_key(nm) in known or (m or {}).get("r") not in valid:
            continue
        if d and d > latest:
            fresh.append((nm, d))
    if not new_ids:
        # 官方**还没发包**、Wiki 先收录（常见：Wiki 抢跑一两天）：清单里没有新 id，
        # 配不了也无需配 —— 等 CDN 有包、用户再点一次「更新」就会自动对上。
        if fresh:
            _note("名字：Wiki 已收录 {} 个新名字（{}），但官方清单里还没有对应的"
                  "新角色 → 等发包后再点一次更新即可自动补上".format(
                      len(fresh), "、".join(n for n, _d in fresh[:3])))
        return []
    if not fresh:
        _note("名字：清单里有 {} 个新角色（{}），Wiki 还没收录对应名字"
              "→ 先显示 ID，Wiki 更新后再点一次更新即会自动补上".format(
                  len(new_ids), ", ".join("ID %d" % i for i in new_ids[:5])))
        return []
    if len(fresh) != len(new_ids):
        _note("名字：清单里有 {} 个新角色（{}），Wiki 里比现有角色更新的名字有 {} 个"
              "（{}）→ 数量对不上，不猜，先留 ID".format(
                  len(new_ids), ", ".join("ID %d" % i for i in new_ids[:5]),
                  len(fresh), ", ".join(n for n, _d in fresh[:5])))
        return []
    # 同一天实装好几个时，「日期升序」这一条就失去区分度了（谁先谁后只能靠 id，
    # 而 id 正是我们要推的东西）。2026-11-18 实测：4 个新角色全是 2026/11/18，
    # 按名字顺序硬配会把名字贴错人，而 names.js **只补不删** —— 一旦写错就永久
    # 错下去（装剧情后 extract_names 也只认新增 id）。宁可先显示 ID。
    dates = [d for _n, d in fresh]
    if len(set(dates)) != len(dates):
        _note("名字：Wiki 上 {} 个新角色是同一天（{}）实装的，无法可靠判断谁对应哪个"
              " ID → 先显示 ID，装过一次剧情后名字会自动补上".format(
                  len(fresh), "、".join(n for n, _d in fresh[:5])))
        return []
    fresh.sort(key=lambda t: (t[1], t[0]))          # 实装日升序（同日按名字）
    pairs = list(zip(sorted(new_ids), fresh))
    merged = dict(names)
    for cid, (nm, _d) in pairs:
        merged[str(cid)] = nm
    _write_names_file(merged)
    _note("名字：新增 {} 个角色 → {}".format(
        len(pairs), "、".join("{} {}".format(c, n) for c, (n, _d) in pairs)))
    return [(cid, nm) for cid, (nm, _d) in pairs]


def _write_names_file(names: dict) -> None:
    """写 ``names.js``（保持原有 key 顺序，新 id 追加在后面）。"""
    out = os.path.join(DATA, "names.js")
    merged = {str(k): v for k, v in names.items()}
    if merged == _read_js_obj(out):
        return
    _write_js_obj(out, "__NAMES", merged)


def sync_wiki(job=None, proxy: str | None = None) -> dict:
    """拉角色元信息（稀有度/类型/实装日），合并进本机 ``userdata/char_meta.json``
    并重建成 ``charmeta.js``。

    数据来源优先级：
    1. GitHub 上每日 CI 产出的**名字键**表 ``server/cdn/data/char_meta.json``
       （约 43KB），用 ``mirrors.fetch()`` 的线路表回退拉取（与「检查程序更新」
       共用同一张表），**不需要代理**；
    2. 直连 Wiki（只抓 1 个页面）——需要代理，失败抛 ``WikiUnreachable``。

    为什么必须拉名字键的那张，而不是 ``web/data/charmeta.js``
    -------------------------------------------------------
    ``charmeta.js`` 是「id 键」的成品，由 CI 用自己的 ``names.js`` 换算出 id；CI 里
    没有解包剧本、不知道新角色叫什么，**新角色在成品里整条缺失**（2026-11-18 实测：
    ``char_meta.json`` 已收录 4 个新角色，``charmeta.js`` 一个都没有）。旧实现只拉
    成品、再按本机 ``names.js`` 反查名字 → 新角色全被丢掉，界面永远是「ID 400 /
    实装日期未收录」，稀有度也刷不到。

    对不上 id 的名字**不丢**：存进 ``userdata/char_meta.json``，等装过一次剧情、
    剧本里的名字进了 ``names.js``，:func:`_bind_meta_by_id` 会自动挂上去。
    """
    from . import wiki as wiki_mod
    scraped: dict = {}
    unmatched: dict = {}
    source = ""
    data, route = wiki_mod.fetch_remote_char_meta()
    if data:
        scraped, unmatched = wiki_mod.match_meta_by_names(data, _load_names())
        source = "github:" + route
        if job is not None:
            job.log(f"已从 GitHub（{route}）取到 {len(scraped)} 个角色"
                    + (f"，另有 {len(unmatched)} 个新角色名字对不上本机 id"
                       "（装过剧情后自动挂上）" if unmatched else ""))
    else:
        source = "wiki"
        if job is not None:
            job.log(f"GitHub 各线路均失败（{route}），改直连 Wiki（需代理）")
        scraped = wiki_mod.scrape(proxy=proxy)
    path = os.path.join(WS, "char_meta.json")
    # 出厂表（CI 每天从 Wiki 抓）**也参与合并**：新角色先出现在出厂表里，
    # 只读工作区表的话它永远进不来（工作区表是"从 Wiki 按 id 映射"落下的）。
    existing = _read_char_meta()
    # 名字还没对上 id 的（新角色）先落进表里，别让它随这次合并丢掉 ——
    # 装完剧情名字一进 names.js，_bind_meta_by_id 就能按 id 挂上。
    for nm, m in (unmatched or {}).items():
        existing.setdefault(nm, m)
    merged = wiki_mod.merge_meta(existing, scraped)
    os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        json.dump(merged, f, ensure_ascii=False, indent=1)
    if job is not None:
        n_r = sum(1 for v in scraped.values() if v.get("r"))
        job.log(f"角色信息（来源 {source}）：合并 {len(scraped)} 条（含稀有度 {n_r}）")
        # 说清楚"落到哪个文件"：这条更新**不碰** server/cdn/data/char_meta.json，
        # 那是随程序分发的出厂表（每日 CI 在仓库里更新，升级程序时才换本机那份）。
        # 2026-11-18 用户点完更新去翻出厂表，发现没变，以为没生效。
        job.log("已写入本机资料表 userdata/char_meta.json，并重建索引 data/charmeta.js")
    adopted = adopt_new_names()
    if adopted and job is not None:
        job.log("新角色名字已补上：" + "、".join(
            "{} {}".format(c, n) for c, n in adopted))
    # Wiki 没有实装日的角色：补一个「包日期」（源包文件日期，不是实装日）。
    # 这一步要联网（每个角色一个 HEAD），只在用户点「更新角色信息」时做，
    # 不在启动/后台自己跑。
    fill_pack_dates(job=job)
    regen_charmeta()
    return {"merged": len(merged), "scraped": len(scraped),
            "unmatched": len(unmatched),
            "with_rarity": sum(1 for v in merged.values() if v.get("r")),
            "source": source}


# ================================================================ 自检


def check_char(cid) -> dict:
    """检查某个角色在本地的完备程度（缺哪一阶段一目了然）。"""
    try:
        d = select.load_char(cid)
    except Exception:
        d = None

    imgmap = {}
    p = os.path.join(DATA, "imgmap.js")
    if os.path.exists(p):
        raw = open(p, encoding="utf-8").read()
        imgmap = json.loads(raw[raw.index("{"):raw.rindex("}") + 1])

    res = {"char": cid, "scenario": bool(d), "parts": 0, "lines": 0,
           "voices_ref": 0, "voice_files": 0, "voice_miss": 0,
           "stand_miss": [], "back_miss": [], "cg_miss": []}
    if not d:
        return res
    vdir = os.path.join(AUDIO, str(cid))
    all_voices = set()
    for part in d["parts"]:
        all_voices.update(part.get("voices") or [])
    have = set(os.listdir(vdir)) if os.path.isdir(vdir) else set()
    res["parts"] = len(d["parts"])
    res["lines"] = sum(1 for p in d["parts"] for m in p["methods"]
                       if m.get("Method") == "ShowMessage")
    res["voices_ref"] = len(all_voices)
    res["voice_files"] = len(have)
    res["voice_miss"] = len({v for v in all_voices if v + ".m4a" not in have})

    assets = select.collect_assets(d)
    for key, kind in (("stand", "stand"), ("back", "back"), ("cg", "cg")):
        miss = [s for s in assets[kind] if s not in imgmap.get(kind, {})]
        res[f"{kind}_miss"] = miss

    # 包级检查：imgmap 缺可能只是"没合成"，但也可能是"包根本没下载"。
    # 后者重装一次就能补（fetch 的 skip 只跳过已存在的），必须单独说清楚，
    # 否则用户只看到"立绘缺 N 个"不知道该做什么。
    try:
        from . import manifest as _mf
        _M = select.Manifest(_mf.load_index())
    except Exception:                                          # noqa: BLE001
        _M = None
    bundle_miss = []
    if _M is not None:
        for s in assets["stand"]:
            b = _M.stand_bundle(s)
            if b and not os.path.exists(os.path.join(FILES_IMG, b)):
                bundle_miss.append(b)
    res["stand_bundle_miss"] = sorted(set(bundle_miss))
    return res
