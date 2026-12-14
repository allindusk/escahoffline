"""HTTP 服务：静态站点 + JSON API + SSE 进度流。

设计原则
--------
* 页面与 API 同源（不需要 CORS），默认只监听 127.0.0.1
* 静态资源按"内容指纹"分级缓存：HTML 一律 no-cache，脚本/样式只有指纹对得上才长缓存
  （详见文件里「自动版本号」那段注释）—— 改了代码刷新即生效，不需要人记得升版本号
* 耗时操作一律返回 ``{"job": {...}}``，前端订阅 ``/api/jobs/stream`` 看进度
* 出错统一 ``{"error": "人话错误信息"}`` + HTTP 状态码
* 所有写操作都有"没有就报错并说清楚缺什么"，不静默失败
"""

from __future__ import annotations

import http.server
import json
import os
import re
import subprocess
import sys
import threading
import time
import traceback
import urllib.parse

from . import (clipfile, exports, facts, jobs, log as applog, marks, media,
               mirrors, packs, paths, prefs, proc, space, updater, videxport)
from .cdn import install as cdn_install
from .cdn import manifest as cdn_manifest
from .cdn import stages as cdn_stages
from .cdn import wiki as cdn_wiki

STOP = threading.Event()

#: 本次进程的唯一标识。前端记住第一次拿到的值，一旦变了就说明**服务重启过**
#: （程序更新：主进程退出 → 更新器覆盖文件 → 拉起新进程）。
#: 没有它的话，更新完旧页面会一直显示旧 DOM，用户以为"没更新成功"。
BOOT_ID = "%x%x" % (int(time.time() * 1000), os.getpid())

# ---------------------------------------------------------------- 自动版本号
# 问题：靠"改了 js 就记得把 ?v= 升一档"一定会漏（漏了用户就一直看到旧代码），
# 但要是所有脚本都 no-cache，每切一次页面又要为二十多个脚本付一次 304 往返。
#
# 现在的口径（三层，各管一段）：
#   ① HTML 永远 no-cache —— 它是"清单"，必须最新，而且只有几十 KB，304 很便宜；
#   ② HTML 里每个 .js / .css 的地址，服务端按**文件内容指纹**改写 ?v= —— 文件一改
#      指纹就变、地址就变，浏览器当新文件取，不需要任何人手改版本号；
#   ③ 只有"指纹与当前文件完全一致"的地址才回 immutable（一年），其余（旧地址、
#      裸地址）一律 no-cache —— 所以永远不可能被旧缓存卡住。
#
# HTML 里手写的 ?v=1130f 会被服务端覆盖；留着它只是"服务端没跑时"的兜底读法。
_RE_HTML_REF = re.compile(
    rb'(?P<attr>(?:src|href)\s*=)(?P<q>["\'])(?P<path>[^"\'<>]+?\.(?:js|css))'
    rb'(?:[?#][^"\']*)?(?P=q)')
_HASH_CACHE = {}       # abs_path -> (size, mtime_ns, hash8)


def _file_hash(fs_path: str) -> str:
    """文件内容指纹（8 位十六进制）。内容变则变；同大小同 mtime 时复用缓存。"""
    try:
        st = os.stat(fs_path)
    except OSError:
        return ""
    hit = _HASH_CACHE.get(fs_path)
    if hit and hit[0] == st.st_size and hit[1] == st.st_mtime_ns:
        return hit[2]
    try:
        import hashlib
        h = hashlib.md5()
        with open(fs_path, "rb") as f:
            for chunk in iter(lambda: f.read(65536), b""):
                h.update(chunk)
        v = h.hexdigest()[:8]
    except OSError:
        v = ""
    _HASH_CACHE[fs_path] = (st.st_size, st.st_mtime_ns, v)
    return v


#: 「随包数据表」清单：这些文件会被「更新剧情目录 / 装一部剧情」在后台重写，而页面
#: 里的它们是 <script> **一次性读进内存**的（window.__NAMES / __CHARMETA / __INDEX…），
#: 不重新加载就永远用旧的一份 —— 2026-11-18 用户反馈「剧情页刷新出来了，CG / 立绘 /
#: 原声集的列表还是老名字，还得自己一个个 F5」。
#:
#: 前端 assets/js/common.js 的 ESC.watchData 在页面重新可见 / 从后退缓存恢复时比对
#: 这里给出的指纹，变了就原地重载对应文件并重画（或提示刷新）。
#: **新增这类「会变的重写型数据表」时，记得加进来**，否则那个页面又会掉队。
_DATA_TABLES = (
    "names.js", "charmeta.js", "index.js", "advindex.js", "cgmap.js",
    "standmap.js", "imgmap.js", "imgmap.x2.js", "othereps.js",
    "gallery.js", "voicemap.js", "mediaindex.js",
)
_data_stamp_cache = {"at": 0.0, "ver": {}}


def data_ver(force: bool = False) -> dict:
    """数据表的「改没改」指纹：文件名 → ``修改时间-大小``（只 stat，3 秒缓存）。

    ``force=True`` = 跳过缓存，现 stat 一遍。任务刚收尾那一下前端会点名要
    "这一刻"的值（见 common.js ``checkData(force, fresh)``）：缓存里还是任务
    写文件之前的指纹，会让它误判"没变化"，用户就又得自己刷新。
    """
    now = time.time()
    if not force and _data_stamp_cache["ver"] and now - _data_stamp_cache["at"] < 3:
        return _data_stamp_cache["ver"]
    out: dict = {}
    for fn in _DATA_TABLES:
        try:
            st = os.stat(os.path.join(paths.DATA, fn))
            out[fn] = "%d-%d" % (int(st.st_mtime), st.st_size)
        except OSError:
            out[fn] = ""
    _data_stamp_cache.update({"at": now, "ver": out})
    return out


def _html_with_versions(fs_path: str, raw: bytes) -> bytes:
    """把 HTML 里引用的 .js / .css 改写成 ``?v=<内容指纹>``。"""
    base = os.path.dirname(fs_path)

    def repl(m):
        p = m.group("path").decode("utf-8", "replace")
        q = re.split(r"[?#]", p, 1)[0]
        target = os.path.normpath(os.path.join(base, q.lstrip("/")))
        v = _file_hash(target) if os.path.isfile(target) else ""
        if not v:
            return m.group(0)          # 文件不存在（可选数据）就原样留着
        return (m.group("attr") + m.group("q")
                + q.encode("utf-8") + b"?v=" + v.encode()
                + m.group("q"))

    try:
        return _RE_HTML_REF.sub(repl, raw)
    except Exception:                  # noqa: BLE001
        return raw


class SubJob:
    """把子任务的进度"平移"到父任务上，且不改父任务的 total。"""

    def __init__(self, parent, base: float, weight: float = 1.0):
        self.p = parent
        self.base = base
        self.weight = weight

    @property
    def cancelled(self) -> bool:
        return self.p.cancelled

    def set_total(self, n, unit: str = "") -> None:      # 忽略：父级已统筹
        pass

    def set_items(self, n) -> None:                       # noqa: D401
        pass

    def progress(self, done=None, add=0.0, message=None, **detail) -> None:
        if done is not None:
            self.p.progress(self.base + float(done) * self.weight,
                            message=message, **detail)
        elif add:
            self.p.progress(add=add * self.weight, message=message, **detail)
        elif message:
            self.p.log(message)

    def log(self, msg: str) -> None:
        self.p.log(msg)


# ---------------------------------------------------------------- 业务动作
# 注：这里原本有 _download_one / net_download / run_pipeline ——
# 那是「从自建地址下载 zip、本地解包」的旧流程，早已被官方 CDN 直连取代
# （见下方 run_install）。留着它只会让人以为还支持 zip 安装。


# ---------------------------------------------------------------- 安装（官方 CDN 直连）
def run_install(job, units: list[str], workers: int = 32,
                voice: bool = True, image: bool = True,
                upscale: bool = False, scale: int = 2,
                engine: str = "cugan") -> dict:
    """串行安装多个剧情单元（每个单元内部并发下载 bundle）。

    进度条语义（修过的一个坑，见 2026-11-02）
    ---------------------------------------
    以前每装一部、每下一批 bundle，下载层都会把顶层 ``total/done`` 重置到
    那一批的大小，于是装 70 部剧情时进度条反复冲到 100%
    （「剧情100% → 立绘100% → 语音100%」×70），用户根本看不出装到哪一部了。

    现在：顶层百分比由 ``items``（第 i/N 部）驱动，从 0 平稳爬到 100%；
    每一批 bundle 的包计数单独落到 ``job.sub``，界面显示成「包 x/y」的次级信息。
    操作记录里还会汇总「多少部剧情的 剧情/语音/立绘 已就绪」。

    重复补齐保护：装之前先按磁盘实际状态判定，避免用户手滑重复点「补齐」后
    把已经装好的剧情再重跑 20 分钟——

    * ``ready``        剧本 + 语音都在，跳过（再装也是同样结果，纯浪费时间）
    * ``soft-missing`` 只有剧本、没语音目录（源里压根没这语音包），重跑 100%
                      还是软缺，跳过并说明原因
    * ``partial``      剧本异常小（上次解包中断），真正重装修好它
    * ``missing``      没装过，全新安装

    想强制重拉某个软缺单元（比如相信官方后来补了语音）：先「卸载」再「安装」。
    """
    job.set_items(len(units))
    multi = len(units) > 1
    # 多单元安装：顶层进度交给"第 i/N 部"驱动，下载层（每一批 bundle）的包计数
    # 落到 job.sub，避免出现「剧情100%→立绘100%→语音100%」反复跳满。
    # 单部安装仍走老逻辑（顶层就是那一部自己的下载进度）。
    job.sub_mode = multi
    if multi:
        job.set_total(len(units), "部")
    # 预先算好全部 bundle 的总字节，给字节进度一个稳定分母
    # （不然后面每批都改分母，会出现「done 28 / total 2」这种自相矛盾的进度）。
    if multi:
        try:
            mf = cdn_install.index_manifest()
            # **只算本机还缺的包**：点「补全」时绝大多数包早在盘上，按全部包的
            # 体积算分母会得出「要下 13.6 GB · 剩 66 小时」（2026-11-15 反馈）。
            job.bytes_total = sum(cdn_install._unit_bytes(mf, u, pending=True)
                                  for u in units)
        except Exception:                                      # noqa: BLE001
            job.bytes_total = 0
    job.log(f"共 {len(units)} 部剧情，下载并发 {workers}")

    ok, failed, skipped = [], [], []
    # 操作记录用的分项统计：剧本 / 语音 / 立绘 各就绪了多少部
    bd = {"story": 0, "voice": 0, "stand": 0,
          "t_story": 0, "t_voice": 0, "t_stand": 0}

    def _tally(key: str, state: str, miss: list) -> None:
        """把一部剧情的 剧本/语音/立绘 就绪情况累加进 bd（供操作记录汇总）。

        分母（``t_*``）与分子必须同一口径：adv 剧情也会下立绘包，所以
        ``t_stand`` 不能再只给 char_ 加 —— 否则「立绘 620/384」这种
        分子大于分母的汇总会直接写进操作记录。
        """
        bd["t_story"] += 1
        bd["t_voice"] += 1
        bd["t_stand"] += 1
        if state in ("missing", "failed"):
            return                       # 啥都没装成
        m = " ".join(miss or [])
        if state != "missing":
            bd["story"] += 1
        if "语音缺" not in m and state != "missing":
            bd["voice"] += 1
        if "立绘引用缺" not in m and "立绘包未下载" not in m and "全身立绘缺" not in m:
            bd["stand"] += 1

    for i, u in enumerate(units, 1):
        if job.cancelled:
            job.state = "cancelled"
            break
        job.items_done = i - 1          # 当前这部从 (i-1)/N 起算
        job.meta["unit"] = u            # 让进度条能显示"当前装到哪部"
        st = cdn_install.unit_state(u)
        # 「已就绪」不等于"什么都不缺"：SD 小人与战斗语音是后加的素材，
        # 老用户装过剧情但没有这两样。这种情况只补附加素材，不重跑剧本/图片
        # （以前一律跳过，于是"勾 381 部补 SD"全部跳过、界面永远写着缺 SD）。
        extra = cdn_install.unit_extras_missing(u) if st in ("ready", "soft-missing") else []
        if st == "ready" and extra:
            job.log(f"[{i}/{len(units)}] 补附加素材 {u}（缺 "
                    f"{'/'.join(extra)}）")
            try:
                r = cdn_install.install_extras(u, job, workers)
                ok.append(r)
                # 缺的附加素材没补上（例如全身立绘导出失败）不能算「立绘就绪」，
                # 否则结论写「立绘 3/3」，界面却还挂着「补全立绘」按钮。
                miss = [k for k in extra if k not in (r.get("extras") or [])]
                _tally(u, "ready", ["全身立绘缺" if k == "full" else k
                                    for k in miss])
            except Exception as e:                             # noqa: BLE001
                failed.append({"unit": u, "error": str(e)[:300]})
                job.log(f"[{u}] 补附加素材失败：{e}")
                _tally(u, "failed", [])
        elif st == "ready":
            skipped.append(u)
            job.log(f"[{i}/{len(units)}] 跳过 {u}：已就绪")
            _tally(u, "ready", [])
        elif st == "voice-missing":
            job.log(f"[{i}/{len(units)}] 补剧情语音 {u}")
            try:
                r = cdn_install.install_story_voice(u, job, workers)
                ok.append(r)
                _tally(u, "ready", [])
            except Exception as e:                             # noqa: BLE001
                failed.append({"unit": u, "error": str(e)[:300]})
                job.log(f"[{u}] 补剧情语音失败：{e}")
                _tally(u, "voice-missing", ["语音缺"])
        elif st == "soft-missing" and extra:
            job.log(f"[{i}/{len(units)}] 补附加素材 {u}（缺 "
                    f"{'/'.join(extra)}；语音源本身缺失，跳过剧情部分）")
            try:
                r = cdn_install.install_extras(u, job, workers)
                ok.append(r)
                miss = [k for k in extra if k not in (r.get("extras") or [])]
                _tally(u, "soft-missing",
                       ["语音缺"] + ["全身立绘缺" if k == "full" else k
                                     for k in miss])
            except Exception as e:                             # noqa: BLE001
                failed.append({"unit": u, "error": str(e)[:300]})
                job.log(f"[{u}] 补附加素材失败：{e}")
                _tally(u, "failed", [])
        elif st == "soft-missing":
            skipped.append(u)
            job.log(f"[{i}/{len(units)}] 跳过 {u}：软缺（语音源缺失，重跑无解）")
            _tally(u, "soft-missing", ["语音缺"])   # 剧本/立绘在，只缺语音
        else:
            job.log(f"[{i}/{len(units)}] 安装 {u}（{st}）")
            try:
                r = cdn_install.install_unit(
                    u, job, workers=workers, voice=voice, image=image,
                    upscale=upscale, upscale_scale=scale, upscale_engine=engine)
                ok.append(r)
                miss = (r.get("check") or {}).get("missing") or []
                job.log(f"[{u}] 完成（{r.get('seconds', 0)} 秒）")
                _tally(u, "installed", miss)
            except Exception as e:                             # noqa: BLE001
                failed.append({"unit": u, "error": str(e)[:300]})
                job.log(f"[{u}] 失败：{e}")
                _tally(u, "failed", [])
        job.items_done = i
        job.progress(done=i)
    # 整批只重建一次索引；以前每个角色都全盘扫一遍（366 部 = 366 次）
    cdn_install.rebuild_indexes()
    cdn_install.invalidate_units()
    # 取消时别把 items 顶满：进度条会显示 100% 但状态是「已取消」，自相矛盾
    if not job.cancelled:
        job.items_done = len(units)
    job.detail["breakdown"] = bd
    n_skip = len(skipped)
    skip_msg = f"，{n_skip} 部已就绪/软缺跳过" if n_skip else ""
    # 操作记录：把「多少部剧情的 剧情/语音/立绘 已就绪」写进结论
    bd_msg = (f" · 剧情{bd['story']}/{bd['t_story']}"
              f" · 语音{bd['voice']}/{bd['t_voice']}"
              f" · 立绘{bd['stand']}/{bd['t_stand']}")
    if n_skip and not ok and not failed:
        # 全是已就绪/软缺：明确告诉用户"没必要重跑"，而不是假装装了一遍。
        job.finish(f"无需重装：{n_skip} 部都已就绪或软缺（语音源缺失）"
                   f"—— 想强制重拉请先卸载")
    elif not failed:
        job.finish(f"完成：{len(ok)} 部剧情{bd_msg}{skip_msg}")
    elif ok:
        job.finish(f"部分完成：{len(ok)} 成功 / {len(failed)} 失败{bd_msg}{skip_msg}")
    else:
        # 一部都没装上：必须标失败。以前这里什么都不做，runner 兜底调 finish()，
        # 于是"全部失败"在界面上显示为"完成"。
        # 一次装多部时**只贴第一条错误**会把其它原因吞掉（用户看到的永远是同一句），
        # 所以原因不止一种时要说清"有几种、明细在日志里"。
        errs = [str(f.get("error") or "") for f in failed] or [""]
        kinds = len(set(errs))
        if len(errs) == 1:
            # 只装一部：直接给原因，别套一层"全部失败"（操作记录里会读成
            # "失败：安装 1 部剧情：全部失败：…"，同一个词出现两遍）
            job.fail(errs[0])
        elif kinds > 1:
            job.fail(f"{len(errs)} 部都失败（{kinds} 种不同原因，"
                     f"逐条明细见任务日志）：{errs[0]}")
        else:
            job.fail(f"{len(errs)} 部都失败：{errs[0]}")
    job.detail["failed"] = failed
    job.detail["skipped"] = skipped
    return {"installed": ok, "failed": failed, "skipped": skipped}


# ---------------------------------------------------------------- 依赖安装
#: 解包要用到的包：(import 名, pip 名)
DEPS = [("UnityPy", "UnityPy"), ("lz4", "lz4"), ("PIL", "Pillow"),
        ("numpy", "numpy"), ("cryptography", "cryptography")]


def _foreground_folder() -> None:
    """把资源管理器窗口提到前台（Windows 专用，失败无所谓）。

    为什么需要：``os.startfile`` 打开文件夹后，Windows 不一定给前台焦点，
    用户会以为"没打开"。置前台只是补救；真正的保证是前端把路径显示出来。
    """
    try:
        import ctypes
        u = ctypes.windll.user32                        # type: ignore[attr-defined]
        hwnd = u.FindWindowW("CabinetWClass", None)
        if not hwnd:
            return
        u.ShowWindow(hwnd, 9)                           # SW_RESTORE（最小化的先还原）
        # Windows 只允许"当前前台窗口"或"刚按过 Alt"的进程抢前台，
        # 单纯 SetForegroundWindow 会被系统忽略 —— 窗口仍留在任务栏里，
        # 小白用户就会以为"没给我打开"。这里补一次 Alt 按键再置前。
        u.keybd_event(0x12, 0, 0, 0)                    # Alt down
        u.SetForegroundWindow(hwnd)
        u.BringWindowToTop(hwnd)
        u.keybd_event(0x12, 0, 2, 0)                    # Alt up
    except Exception:                                      # noqa: BLE001
        pass


def cdn_manifest_cdn() -> str:
    """当前生效的资源源地址（解密后的真实值）。只给本机设置页核对用。"""
    try:
        from .cdn import config as cdn_config
        return cdn_config.cdn_base()
    except Exception:                                          # noqa: BLE001
        return ""


def _missing_pkgs() -> list[str]:
    out = []
    for mod, pkg in DEPS:
        try:
            __import__(mod)
        except Exception:                                      # noqa: BLE001
            out.append(pkg)
    return out


def _test_mirrors(job, kind: str = "pip") -> dict:
    """按类型展示线路：pip 是**测速排名**，github 是**固定顺序的探活结果**。"""
    if kind == "github":
        job.log("按顺序探测 GitHub 线路（不测速，有响应即用）…")
    else:
        job.log(f"正在测速 {kind} 线路…")
    res = mirrors.test(kind)
    mirrors.save_cache(kind, res)
    for r in res:
        if r.get("ok"):
            if kind == "github":
                job.log(f"  {r['name']}：有响应（{r['ttfb']} ms）")
            else:
                job.log(f"  {r['name']}：{r['ttfb']} ms / {r['kbps']} KB/s"
                        f"（评分 {r['score']}）")
        else:
            job.log(f"  {r['name']}：不可用（{r.get('error', '')[:40]}）")
    ok = [r for r in res if r.get("ok")]
    if kind == "github":
        job.log(f"按顺序首先使用：{ok[0]['name']}" if ok
                else "五条线路（含官方直连）都没有响应")
    else:
        job.log(f"最快：{ok[0]['name']}" if ok else "全部不可用，将退回官方源")
    return {"results": res}


# 注：这里原本有 run_deps_install（在服务进程里 pip 装依赖）。**已移除**，原因：
#   1. 装完必须重启服务才生效，用户点完看到"完成"却发现功能还是不能用，以为没修好；
#   2. 如果服务是用系统 Python 启动的，pip 会装进全局环境，污染用户机器；
#   3. 正确的入口是 启动.bat —— 它调 tools/bootstrap_deps.py，会先测速选最快镜像，
#      而且不需要"重启才生效"这种隐藏条件。
# 控制台只保留"检测缺什么 + 告诉用户怎么办"（/api/deps/status）。


def _run_uninstall(job, units: list[str], drop_cache: bool = False) -> dict:
    """卸载已解包资源。默认保留 bundle 缓存（重装时不用重下）。"""
    job.set_items(len(units))
    ok, failed = [], []
    for i, u in enumerate(units, 1):
        if job.cancelled:
            job.state = "cancelled"
            break
        try:
            r = cdn_install.uninstall(u, job=job)
            ok.append(r)
        except Exception as e:                                 # noqa: BLE001
            failed.append({"unit": u, "error": str(e)[:200]})
            job.log(f"[{u}] 卸载失败：{e}")
        job.items_done = i
    if drop_cache and ok:
        job.log("顺带清理不再被引用的资源包缓存…")
        try:
            cdn_install.prune_cache(job, dry=False)
        except Exception as e:                                 # noqa: BLE001
            job.log(f"  缓存清理失败（不影响卸载）：{e}")
    freed = sum(x.get("bytes") or 0 for x in ok) / 1048576
    if failed and not ok and not job.cancelled:
        job.fail("全部卸载失败：" + failed[0]["error"])
    else:
        job.finish(f"已卸载 {len(ok)} 部，释放 {freed:.1f} MB"
                   + ("（缓存已清理）" if drop_cache else "（bundle 缓存保留，重装免下载）"))
    job.detail["failed"] = failed
    return {"removed": ok, "failed": failed}


def _run_uninstall_voice(job, units: list[str]) -> dict:
    """只卸载剧情对白语音（角色音声 / 剧本 / 图片都保留）。"""
    job.set_items(len(units))
    ok, failed = [], []
    for i, u in enumerate(units, 1):
        if job.cancelled:
            job.state = "cancelled"
            break
        try:
            r = cdn_install.uninstall_voice(u, job=job)
            ok.append(r)
        except Exception as e:                                 # noqa: BLE001
            failed.append({"unit": u, "error": str(e)[:200]})
            job.log(f"[{u}] 卸载语音失败：{e}")
        job.items_done = i
    freed = sum(x.get("bytes") or 0 for x in ok) / 1048576
    if any(u.startswith("adv_") for u in units):
        # advindex 里的 voiceRes 是 adv 侧栏/播放器判断有没有语音的来源；
        # 删除语音后要重算一次（char 侧用 unit_state，不依赖它）。
        try:
            cdn_stages.sync_advindex()
        except Exception as e:                                 # noqa: BLE001
            job.log(f"刷新剧情索引失败（不影响卸载）：{e}")
    if failed and not ok and not job.cancelled:
        job.fail("全部卸载语音失败：" + failed[0]["error"])
    else:
        job.finish(f"已卸载 {len(ok)} 部剧情的语音，释放 {freed:.1f} MB"
                   "（剧本和角色音声保留，可随时重新安装）")
    job.detail["failed"] = failed
    return {"removed": ok, "failed": failed}


def _installed_char_units() -> list[str]:
    """当前装着的角色单元（给"全站级"任务登记占用用）。"""
    try:
        return [k for k in (cdn_install.local_units() or {}) if k.startswith("char_")]
    except Exception:                                          # noqa: BLE001
        return []


#: 会**写** ``userdata/char_story/files`` 等 bundle 缓存的任务类型。
#: 清理类任务与它们互斥：安装是"下载 → 解包"两段式，包里刚落盘的文件如果被
#: 同时跑的「清理空间 / 清理资源包」删掉，解包阶段就只剩一句"剧本解析失败"
#: （2026-11-06 用户反馈的正是这种没头没尾的失败）。
_BUNDLE_WRITERS = ("install", "base")


def _bundle_writer() -> dict | None:
    """正在下载/安装的任务（有就返回它），供清理类接口拦一下。"""
    for j in jobs.active():
        if j.get("kind") in _BUNDLE_WRITERS:
            return j
    return None


def _scrub(text: str) -> str:
    """把 ``C:\\Users\\张三`` 这类个人路径打码 —— 用户才愿意整段复制出来。"""
    try:
        return re.sub(r"(?i)(\\\\?users\\\\?)[^\\\\/\r\n]+", r"\1***", str(text))
    except Exception:                                          # noqa: BLE001
        return str(text)


def _diag_text(log_lines: int = 60) -> str:
    """拼一段**可直接复制**的运行信息（对应「操作记录」里的「复制错误信息」）。

    **只是一份"看错误"的文本，页面上不做任何"来找作者"的引导**：
    提示用户去求助会让不少人跳过自己能解决的那一步（用户 2026-11-06 明确要求）。
    功能本身仍然保留 —— 想核对、想留档、想自己贴到笔记里的人可以直接复制。

    内容取舍（都能独立定位一大类问题）：
    · 版本 / 系统 / Python —— 老版本已知问题一眼排除；
    · 程序路径长度与是否含中文 —— 长路径、中文路径、OneDrive 目录；
    · 磁盘余量 —— 磁盘满；
    · 清单时间 —— "装一半失败"最常见的根因是清单过期；
    · 最近失败任务：错误码 + 原因 + 卡在哪一步；
    · 日志尾部 —— 子进程输出的关键决策（落点/包名/异常）。
    """
    from . import log as applog
    from . import paths as _paths
    now = time.strftime("%Y-%m-%d %H:%M:%S")
    root = _paths.ROOT
    out = ["=== ESCAH 运行信息 ==="]
    out.append(f"时间：{now}")
    out.append(f"程序版本：{_paths.app_version()}")
    try:
        import platform
        out.append(f"系统：{platform.system()} {platform.version()} · "
                   f"Python {platform.python_version()}")
    except Exception:                                          # noqa: BLE001
        pass
    try:
        out.append(f"程序路径：{_scrub(root)}"
                   f"（{len(root)} 字{'，含中文' if any(ord(c) > 127 for c in root) else ''}）")
    except Exception:                                          # noqa: BLE001
        pass
    try:
        import shutil
        free = shutil.disk_usage(root).free / 1073741824
        out.append(f"磁盘余量：{free:.0f} GB")
    except Exception:                                          # noqa: BLE001
        pass
    try:
        from .cdn import config as cdn_cfg
        for n in ("Manifest1Ex.json", "Manifest2Ex.json"):
            p = os.path.join(cdn_cfg.MANIFEST_DIR, n)
            if os.path.exists(p):
                mt = time.strftime("%Y-%m-%d %H:%M", time.localtime(os.path.getmtime(p)))
                out.append(f"资源清单 {n}：{mt}")
            else:
                out.append(f"资源清单 {n}：缺失")
    except Exception:                                          # noqa: BLE001
        pass

    out.append("")
    out.append("--- 最近的失败任务 ---")
    fails = [j for j in jobs.all_jobs() if j.get("state") == "failed"]
    if not fails:
        out.append("（没有失败记录）")
    for j in fails[:8]:
        at = time.strftime("%m-%d %H:%M:%S",
                           time.localtime(j.get("ended") or j.get("created") or 0))
        unit = j.get("unit") or ""
        out.append(f"[{at}] {j.get('title') or j.get('kind')}"
                   + (f"（{unit}）" if unit else ""))
        out.append("  错误：" + _scrub(j.get("error") or "（无）"))
        d = (j.get("detail") or {}).get("diag")
        if d and d.get("text"):
            out.append("  环境：" + _scrub(d["text"]))
        tb = (j.get("detail") or {}).get("traceback")
        if tb:
            tail = _scrub(tb).strip().splitlines()[-6:]
            out.append("  堆栈尾部：" + " ⏎ ".join(x.strip() for x in tail)[:900])

    out.append("")
    out.append(f"--- 日志尾部（最近 {log_lines} 行）---")
    out.append(_scrub(applog.tail(log_lines)))
    return "\n".join(out)


def run_video_export(job, units: list[str], parts: list[int],
                     limit: int = 0, port: int = 8000) -> dict:
    """逐个角色导出一条 mp4（多段合成一条）。"""
    job.set_items(len(units))
    job.log(f"共 {len(units)} 条视频，每段按所选 {len(parts)} 段合成一条")
    ok, failed = [], []
    for i, u in enumerate(units, 1):
        if job.cancelled:
            job.state = "cancelled"
            break
        job.log(f"[{i}/{len(units)}] {u}")
        try:
            r = videxport.export(job, u, parts, limit=limit, port=port)
            ok.append(r)
            job.log(f"[{u}] 完成（{r.get('seconds', 0)} 秒）")
        except Exception as e:                                 # noqa: BLE001
            failed.append({"unit": u, "error": str(e)[:300]})
            job.log(f"[{u}] 失败：{e}")
        job.items_done = i
    job.detail["failed"] = failed
    if not failed:
        job.finish(f"完成：{len(ok)} 条视频")
    elif ok:
        job.finish(f"部分完成：{len(ok)} 成功 / {len(failed)} 失败")
    else:
        # 一条都没导出来：必须标 failed。以前这里不进任何分支，runner 兜底
        # finish() → 界面上是"完成"，用户找一个不存在的 mp4（e2e 就是这么漏掉的）。
        job.fail("全部失败：" + (failed[0]["error"] if failed else ""))
    return {"done": ok, "failed": failed}


def _sync_wiki(job, proxy: str | None) -> dict:
    """从公开 Wiki 拉角色信息。连不上（多半没开代理）时把 proxy_needed 标进
    job.detail，前端据此提示用户开启代理后补下载。"""
    try:
        return cdn_stages.sync_wiki(job=job, proxy=proxy)
    except cdn_wiki.WikiUnreachable as e:
        job.detail["proxy_needed"] = bool(e.proxy_hint)
        job.detail["wiki_error"] = str(e)[:300]
        raise


def _refresh_manifest_and_wiki(job, force: bool = False) -> dict:
    """一次做两件事：刷新官方清单 → 更新角色信息（稀有度 / 类型 / 实装日）。

    为什么合并成一个动作：用户点「更新」是想"把该更新的都更新了"，拆两个按钮
    只会让人漏点其中一个（而且第二步本来就依赖第一步刷出来的新剧情）。
    第 ② 步失败**不能拖垮第 ① 步** —— 清单已经刷新成功，用户至少要能看到
    新剧情列表。

    ``force`` 透传给 :func:`cdn_manifest.refresh`：为 True 时不做"清单没变就
    跳过"的条件请求，无条件重下（用户怀疑本地清单坏了时的退路）。
    """
    res = _refresh_manifest(job, force=force)
    if job.cancelled:
        return res
    job.log("接着更新角色信息（类型 / 稀有度 / 实装日）…")
    try:
        meta = _sync_wiki(job, None)
        for k in ("merged", "scraped", "unmatched", "with_rarity", "source"):
            if k in meta:
                res[k] = meta[k]
    except Exception as e:                                     # noqa: BLE001
        res["metaError"] = str(e)[:300]
        job.log(f"角色信息没更新成功：{e}（不影响清单与剧情安装）")
    return res


def _refresh_manifest(job, force: bool = False) -> dict:
    """重新拉官方清单（AES 解密），并算出"本地还没装的新剧情"。

    进度按"两份清单"计数（Manifest1Ex / Manifest2Ex）：单份下载 3.5 MB + 解密
    是一次不可再分的操作，所以这里给的是有意义的阶段进度，而不是假动画。

    **没变就不下载**：每份清单先带上次记下的 ``Last-Modified`` 发条件请求，
    服务器回 304 说明清单没更新 —— 省掉 3.6 MB 流量和一次解密（2026-12-13
    用户要求：点「更新剧情目录」不该每次都重下资源列表）。
    """
    try:
        before = set()
        u = cdn_install.list_units()
        before = set(u["char"]) | set(u["adv"])
    except Exception:                                          # noqa: BLE001
        before = set()

    names = list(cdn_manifest.MANIFEST_NAMES)
    job.set_total(len(names), "个")      # 两份清单，别按字节显示成 "1 B/2 B"
    job.set_items(len(names))
    changed = []
    for i, name in enumerate(names, 1):
        if job.cancelled:
            break
        job.log(f"检查 {name} 有没有更新（{i}/{len(names)}，没变就不下载）…")
        got = cdn_manifest.refresh(names=[name], force=force).get(name) or {}
        if got.get("unchanged"):
            # 别在这里写包数："没有变化，跳过下载（17836 个包）"会被读成
            # "跳过了 17836 个文件没下载"（2026-12-13 用户反馈）。
            job.log(f"{name} 没有变化，这次不用下载")
        else:
            changed.append(name)
            job.log(f"{name} 已下载并解密（清单里 {got.get('bundles', 0)} 个包）")
        job.progress(done=i, message=f"{name} 完成")
        # items_total>1 时 snapshot 的百分比由 items 驱动（sub_progress 那条口径），
        # 只写 done 的话 items_done 永远是 0 —— 整段清单刷新显示成一直 0%，
        # 用户看到一条不动的进度条。这里同步一下。
        job.items_done = i

    job.detail["manifestChanged"] = bool(changed)
    cdn_install.invalidate_units()
    # 「更新剧情目录」= 把该更新的都更新：清单刷新之后，把本机已装剧情的
    # 目录（标题 / 漫画标记 / 排序键）与「其他」分组也重建一遍 ——
    # 这两份是安装期产物，不发版就永远停在旧状态（用户 2026-11-23：
    # 活动第99话没名字、其他剧情第80话没归类，都是这一类）。
    try:
        n_adv = cdn_stages.sync_advindex()
        n_oth = cdn_stages.sync_othereps(job=job)
        job.log("剧情目录已刷新：%d 条%s" % (n_adv,
                ("，其他剧情新归入 %d 话" % n_oth) if n_oth else ""))
    except Exception as e:                                     # noqa: BLE001
        job.log(f"剧情目录刷新失败（不影响安装）：{e}")
    after = cdn_install.list_units(job)
    alln = set(after["char"]) | set(after["adv"])
    new = sorted(alln - before)
    job.detail["newUnits"] = new[:300]
    job.detail["totalUnits"] = len(alln)
    if not changed:
        # 两份清单都是 304：一个字节都没下，别在界面上说"已更新"（用户会以为
        # 白等了，或者怀疑程序没干活）。
        job.log(f"资源清单没有变化（云端共 {len(alln)} 部剧情），这次没有下载"
                + (f"，但发现 {len(new)} 部还没装的剧情" if new else ""))
    else:
        job.log(f"清单已更新：云端共 {len(alln)} 部剧情"
                + (f"，新增 {len(new)} 部" if new else "，没有新增"))

    # 公共素材是必选包：清单变了就顺手补齐，用户不用再跑一趟
    add = _auto_fill_public(job)

    return {"newUnits": new, "total": len(alln), "publicAdded": add}


def _auto_fill_public(job) -> dict:
    """清单刚刷新完，把公共素材的缺口自动补齐。→ ``new_public()`` 的结果。

    两条互补的路，缺一不可：

    1. **``new_public()``**：拿 stamp（上次补完时的包数）跟清单比 —— 只有"曾经
       补全过"的用户才有 stamp。背景 / 音乐 / 音效只能靠它发现新增（它们的落盘
       不是一包一图，没法逐个核对）。
    2. **``public_deficit()``**：按"包 ↔ 图"逐个核对头像与剧情横幅。这条解决了
       纯净全量包的盲区 —— 那种包的 ``web/media`` 是预装的、从没补全过 → 没有
       stamp → 第 1 条永远返回空，于是官方一上新角色（1.0.9 带进 char_416），
       侧栏头像与剧情横幅整批 404 而程序毫无反应（用户 2026-11-04 反馈）。

    优先级：缺口小（新角色通常就 2 个包）先走**精确补**（只下那几个包 + 只导出
    那几张图，秒级）；缺口大到占这两类包数 20% 以上，说明用户压根没下过公共素材，
    才退回按类别整批补（那条会把全部头像 force 重导，慢），并且只在有 stamp 时
    才自动下 —— 否则等于替用户静默下 800 MB。

    「缺口大小」必须按**占比**判断，不能只看绝对个数：头像类一共 1500+ 个包，
    缺 16 个只是本次新增的角色，绝对阈值会把它误判成"缺口很大"（2026-11-18 实测：
    白下 1554 个头像包 + 394 个横幅包）。
    """
    try:
        add = cdn_install.new_public()
    except Exception as e:                                     # noqa: BLE001
        job.log(f"（公共素材差异检查跳过：{e}）")
        add = {}
    try:
        deficit = cdn_install.public_deficit()
    except Exception as e:                                     # noqa: BLE001
        job.log(f"（公共素材缺图检查跳过：{e}）")
        deficit = {}
    # 章节横幅包"长大了"（官方加了一章 / 一个活动）→ 补进缺口，重下并重新导出。
    # 只看包体积，不看"应有张数"登记：登记是上次导出时写的，永远不知道新章节
    # （2026-11-23：活动第99话不显示横幅，就是这条漏了）。
    try:
        stale_bn = cdn_install.stale_story_topic_packs()
    except Exception as e:                                     # noqa: BLE001
        stale_bn = []
        job.log(f"（章节横幅更新检查跳过：{e}）")
    if stale_bn:
        cur = list(deficit.get("banner") or [])
        deficit["banner"] = cur + [n for n in stale_bn if n not in cur]
        job.log(f"章节横幅有更新：{len(stale_bn)} 个包（官方加了新章节），"
                "重新同步后新横幅才会出现")
    n_def = sum(len(v) for v in deficit.values())
    n_av_def = len(deficit.get("avatar") or [])
    n_bn_def = len(deficit.get("banner") or [])
    # 「缺几个包」算大还是算小，要和这类**总包数**比，不能只看绝对个数：
    # 头像一共 1500+ 个包，缺 16 个（新角色）是正常增量；判定成"缺口很大"就会
    # 整类重做，白下白导几分钟（2026-11-18 用户实测）。
    totals = cdn_install.public_totals()
    total_packs = sum(int(totals.get(k) or 0) for k in ("avatar", "banner"))
    delta_cap = max(int(cdn_install.PUBLIC_AUTO_LIMIT),
                    int(total_packs * cdn_install.PUBLIC_DELTA_RATIO))
    n_bulk_arr = {k: add[k] for k, v in add.items() if k in ("avatar", "banner")}

    if job.cancelled:
        if add or n_def:
            job.log("公共素材有缺口，但任务已取消，未自动下载")
        return add

    # 背景 / 音乐 / 音效 / 演出特效：没有"一包一图"的对应关系，只能按类别整批补。
    # advfx 是 1.1.x 才加进公共素材的类别（2 个包 / 7 MB）：老用户的 stamp 里
    # 没有这个键 → new_public() 判为"从没下过" → 这里顺手补下，更新目录即可生效，
    # 不用让用户自己去设置页找「剧情演出特效」勾选。
    bulk = {k: v for k, v in add.items() if k in ("bg", "bgm", "sfx", "advfx")}
    if bulk:
        desc = "、".join(f"{k} +{v} 个" for k, v in bulk.items())
        job.log(f"公共素材有新增：{desc}，开始自动补下（已有的会跳过）…")

    # 章节横幅的 stale 包有没有被顺手处理掉（精确补分支里已经塞进 deficit）
    stale_done = False
    if n_def and n_def <= delta_cap:
        job.log(f"公共素材缺 {n_def} 个包（头像 {n_av_def} / 横幅 {n_bn_def}），"
                "只补这几个…")
        try:
            got = cdn_install.install_public_delta(job, deficit)
            stale_done = bool(stale_bn)
            job.log(f"公共素材已补齐（{got.get('packs')} 个包，"
                    f"头像 {got.get('avatars', 0)} / 横幅 {got.get('banners', 0)} 张）")
        except Exception as e:                                 # noqa: BLE001
            job.log(f"公共素材补下失败（不影响剧情列表）：{e}")
    elif n_def:
        # 缺口大到"基本没装过"（超过这类包数的 20%）：只有当用户确实"补全过"
        # （有 stamp，add 里带着 avatar/banner）才按类别整批补；
        # 否则只提示，不替他下 800 MB。
        if n_bulk_arr:
            bulk.update(n_bulk_arr)
            job.log(f"公共素材缺 {n_def} 个包（头像 {n_av_def} / 横幅 {n_bn_def}），"
                    f"占这两类总数 {total_packs} 个包的两成以上 → 按类别整类重做一遍"
                    f"（头像 {totals.get('avatar')} 个包 / 横幅 {totals.get('banner')} 个包；"
                    "一个包会出多张图，已导出的图也会重新导出，需要几分钟）…")
        else:
            job.log(f"公共素材缺 {n_def} 个包（头像 {n_av_def} / 横幅 {n_bn_def}），"
                    "去「资源管理 → 公共素材」点「补全」即可")

    if bulk:
        try:
            # force_export=False：这是"刷新清单顺手补"，不是用户点「补全」——
            # 官方只多了几个包，没理由把已导出的 1086 张头像全部重裁一遍
            # （那是"几分钟"的直接来源，2026-11-18 用户实测）。
            cdn_install.install_base(job, parts=tuple(bulk), force_export=False)
            job.log("公共素材已补齐")
        except Exception as e:                                 # noqa: BLE001
            job.log(f"公共素材补下失败（不影响剧情列表）：{e}")
    # 章节横幅「长大了」的兜底：包**数量**没变，new_public() 永远不报它，
    # 所以既进不了精确补（deficit 是按"应有张数"登记核对的，登记也没变），
    # 也不会因为"缺口很大"被整类重做覆盖 —— 以前只在日志里提示一句就过去了，
    # 那几部活动于是永远没有横幅（2026-11-23 用户反馈的第99话）。
    # 这里统一兜一次：只下这几个包（体积对不上才会真下），再重新导出横幅。
    if stale_bn and not stale_done:
        job.log(f"章节横幅有 {len(stale_bn)} 个包体积变了（官方加了新章节），"
                "只补这几个…")
        try:
            got = cdn_install.install_public_delta(job, {"banner": stale_bn})
            job.log(f"章节横幅已更新（{got.get('packs')} 个包）")
        except Exception as e:                                 # noqa: BLE001
            job.log(f"章节横幅更新失败（不影响剧情列表）：{e}")
    return add


def _wait_startup_check(q) -> dict:
    """等「启动时那一次检查」出结果，最多 ``budget`` 秒，然后返回同一份快照。

    只**等**，不查：这里不发起任何联网请求，也不会重复查一遍 —— 纯把已经发出的
    那次检查的结果交出去。页面因此在加载后还能拿到「发现新版本」这条信息，
    而不需要每隔几十秒再去问一次（用户明确不要轮询）。
    """
    try:
        budget = float(q.get("budget") or 12)
    except (TypeError, ValueError):
        budget = 12.0
    budget = max(0.0, min(budget, 25.0))
    deadline = time.time() + budget
    while time.time() < deadline:
        st = updater.startup_state()
        if st.get("done") or not st.get("enabled"):
            return st
        time.sleep(0.2)
    return updater.startup_state()


class _LegacyNote:
    """占位：旧的 zip 资源包流程已由官方 CDN 直连取代。"""


# ---------------------------------------------------------------- handler
class Handler(http.server.SimpleHTTPRequestHandler):
    server_version = "ESCAH/" + paths.app_version()
    protocol_version = "HTTP/1.1"

    #: 本响应自己声明的缓存策略；None = 不缓存（接口、临时响应）。
    #: 以前 end_headers 对所有响应无脑加 ``no-store``，连 media/ 下的图都算进去，
    #: 结果是**每次刷新都把几百张横幅/头像重新下载一遍**（2026-11-17 反馈：
    #: "每次刷新页面都重复加载横幅"）。现在由具体处理器按资源类型声明，
    #: keep-alive 复用同一个 handler 实例，所以每次响应后必须复位。
    _cache_hint = None

    #: Windows 上 ``mimetypes`` 常常不认 webp/m4a，会退化成
    #: ``application/octet-stream``。浏览器没 nosniff 时靠嗅探还能显示，但很脆；
    #: 这里显式补上（超分图、语音、视频导出都用到）。
    extensions_map = {
        **http.server.SimpleHTTPRequestHandler.extensions_map,
        ".webp": "image/webp",
        ".avif": "image/avif",
        ".mp4": "video/mp4",
        ".webm": "video/webm",
        ".m4a": "audio/mp4",
        ".mp3": "audio/mpeg",
        ".ogg": "audio/ogg",
        ".woff2": "font/woff2",
        ".wasm": "application/wasm",
    }

    #: 浏览器 / DevTools 自己的探测请求，**不是本站缺资源**。直接回 204 静默
    #: 跳过，否则每开一次页面控制台和日志里就刷一串 404（用户看到会以为坏了）：
    #:   /favicon.ico              页面没声明图标时浏览器必扫
    #:   /.well-known/appspecific/  Chrome DevTools 找自定义配置文件
    #:   *.css.map / *.js.map      开着 DevTools 时按文件名猜源映射
    NOISE_EXACT = ("/favicon.ico", "/apple-touch-icon.png",
                   "/apple-touch-icon-precomposed.png")
    NOISE_PREFIX = ("/.well-known/",)
    NOISE_SUFFIX = (".map",)

    #: **可选数据文件**：缺失是正常状态（前端 <script onerror> 静默降级），
    #: 不是"程序坏了"。这类请求在文件不存在时直接回 204：
    #:   · 浏览器控制台不会留红色 404；
    #:   · 启动的 cmd 窗口不会刷一行 404（用户看到会以为项目有问题，2026-11-09 反馈）。
    #: 注意判的是"文件不存在"，装了素材（文件已生成）时照常 200 返回内容。
    OPTIONAL_DATA = ("/data/advfx.js",       # 演出特效（下载公共素材后生成）
                     "/data/mediaindex.js",  # 已装素材清单
                     "/data/imgmap.x2.js",   # 超分覆盖层
                     "/data/imgmap.base.js",  # 基础映射覆盖层
                     "/data/sfxmap.js",      # 音频映射（运行时产物）
                     "/data/stand_box.js")   # 立绘落点（缺失退回贴底布局）

    @classmethod
    def is_noise(cls, path: str) -> bool:
        return (path in cls.NOISE_EXACT
                or path.startswith(cls.NOISE_PREFIX)
                or path.endswith(cls.NOISE_SUFFIX))

    # ---------------- 基础设施
    def _no_content(self):
        """空 204：无实体、不报警。send_response 会调 log_message，204 自动静音。"""
        self._status = 204
        self.send_response(204)
        self.send_header("Content-Length", "0")
        self.end_headers()

    def end_headers(self):
        # 只给"没人声明过策略"的响应加禁用缓存（接口、动态页）。
        # 素材/带 ?v= 的脚本已经在 do_GET 里声明了长缓存，这里是让它们生效。
        if self._cache_hint is None:
            self.send_header("Cache-Control",
                             "no-store, no-cache, must-revalidate, max-age=0")
            self.send_header("Pragma", "no-cache")
            self.send_header("Expires", "0")
        else:
            self.send_header("Cache-Control", self._cache_hint)
        self._cache_hint = None
        super().end_headers()

    def log_message(self, fmt, *args):
        # API 走 _log_req（带耗时/状态码/请求体摘要），这里只管静态资源，
        # 否则每个 /api 请求会被记两遍。
        path = urllib.parse.urlparse(self.path).path
        if path.startswith("/api/"):
            return
        try:
            code = int(str(args[1])) if len(args) > 1 else 0
        except (ValueError, IndexError):
            code = 0
        # media/ 下的东西**不随程序分发**：用户没装那部剧情、官方刚上新的角色还
        # 没装素材，缺图都是正常状态而不是程序故障。这类 404 以前按 WARN 记并且
        # 原样写进启动的 cmd 窗口，用户一开就以为坏了（2026-11-06 反馈）。
        # 现在只留一条 DEBUG（当天日志仍是全量，能查），不进 stderr。
        # 前端也已经改成"先看 data/mediaindex.js，没有就不请求"，这里是最后兜底。
        # 2026-11-16：所有 404 都只进日志、不写启动 cmd —— 不只是 /media/，
        # 还有本机生成的数据表（data/gallery.js / standmap.js / voicemap.js 等），
        # 它们在「装原声集/装剧情之前」本来就不存在，是正常状态不是故障。
        # cmd 里刷一片 404 只会让人以为程序坏了；真要排查，当天 app.log 全量记着。
        if code == 404:
            try:
                applog.debug("资源未就绪（不影响使用）：" + (fmt % args),
                             tag="http")
            except Exception:                                    # noqa: BLE001
                pass
            return
        if code >= 400:
            try:
                applog.warn("static " + (fmt % args), tag="http")
            except Exception:                                    # noqa: BLE001
                pass
            # stdlib 的 log_message 会写 sys.stderr，而**无控制台启动**
            # （pythonw / CREATE_NO_WINDOW）时 sys.stderr 是 None →
            # AttributeError 一路冒到 send_error 里，把本该 404 的静态资源
            # 变成 500。日志已经落到 app.log，这里直接跳过，别再往下走。
            if sys.stderr is not None:
                try:
                    super().log_message(fmt, *args)
                except Exception:                                # noqa: BLE001
                    pass

    def translate_path(self, path):
        # 静态文件根固定为 web/
        p = path.split("?", 1)[0].split("#", 1)[0]
        p = urllib.parse.unquote(p)
        parts = [x for x in p.split("/") if x not in ("", ".", "..")]
        return os.path.join(paths.WEB, *parts)

    # ---------------- 响应工具
    def _json(self, obj, code: int = 200):
        self._status = int(code)
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _qr(self, text: str):
        """把文字编码成 PNG 二维码返回（前端用于局域网扫码访问）。

        **优先用项目自带的依赖**，而不是系统 site-packages：全量包（便携版）
        里的 Python 连 pip 都没有（实测 `python.exe -m pip` 报 No module
        named pip），如果优先看系统，用户电脑上装没装、装的是哪个版本都会
        影响结果；以内置那份为准，行为和打包时验证过的完全一致。
        内置缺失时才退回系统。
        """
        import io
        import sys
        vendor = os.path.join(os.path.dirname(os.path.abspath(__file__)),
                              "_vendor")
        if vendor not in sys.path:
            sys.path.insert(0, vendor)       # 插到最前，保证优先命中内置那份
        try:
            import qrcode
        except Exception as e:                              # noqa: BLE001
            return self._err("服务端缺少二维码库 qrcode：" + str(e), 500)
        if not text:
            return self._err("缺少 text 参数", 400)
        try:
            img = qrcode.make(text, box_size=12, border=3)
            buf = io.BytesIO()
            img.save(buf, "PNG")
            data = buf.getvalue()
        except Exception as e:                              # noqa: BLE001
            return self._err("生成二维码失败：" + str(e), 500)
        self.send_response(200)
        self.send_header("Content-Type", "image/png")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)

    def _err(self, msg: str, code: int = 400):
        self._status = int(code)
        self._err_msg = str(msg)[:600]
        self._json({"error": str(msg)[:600]}, code)

    def _body(self) -> dict:
        # 同一个请求里可能被取多次（do_POST 统一先读一遍，路由里再取一次）。
        # 不缓存的话第二次 read 读到 0 字节、返回空 dict，POST 参数就全没了。
        if getattr(self, "_body_cache", None) is not None:
            return self._body_cache
        n = int(self.headers.get("Content-Length") or 0)
        if not n:
            self._body_cache = {}
            return self._body_cache
        raw = self.rfile.read(n)
        # 只留个摘要：别把整段译文/大 JSON 塞进日志
        self._body_note = "%dB %s" % (
            n, raw[:160].decode("utf-8", "replace").replace("\n", " "))
        ctype = (self.headers.get("Content-Type") or "").lower()
        if "application/json" in ctype:
            try:
                self._body_cache = json.loads(raw.decode("utf-8"))
            except ValueError:
                self._body_cache = {}
        else:
            self._body_cache = {"_raw": raw}
        return self._body_cache

    def _q(self) -> dict:
        q = urllib.parse.urlparse(self.path).query
        return {k: v[0] for k, v in urllib.parse.parse_qs(q).items()}

    def _log_req(self, method: str, t0: float) -> None:
        """每条 API 请求都记一条：方法 路径 状态码 耗时 (+POST 体摘要/错误)。

        当天的日志是"全量"的 —— 出问题时能按时间线还原用户点了什么、
        哪个请求返回了什么。1 天后只保留 ERROR（见 log.prune）。
        """
        ms = (time.time() - t0) * 1000
        code = getattr(self, "_status", 200)
        msg = "%s %s %d %.0fms" % (method, self.path, code, ms)
        note = getattr(self, "_body_note", "")
        if note:
            msg += " body=" + note
        err = getattr(self, "_err_msg", "")
        if err:
            msg += " err=" + err
        if code >= 500:
            applog.error(msg, tag="http")
        elif code >= 400:
            applog.warn(msg, tag="http")
        else:
            applog.debug(msg, tag="http")
        # handler 实例会被 keep-alive 复用，必须清干净
        self._status = 200
        self._err_msg = ""
        self._body_note = ""
        self._body_cache = None

    # ---------------- 路由
    def do_GET(self):
        path = urllib.parse.urlparse(self.path).path
        t0 = time.time()
        # 每个请求都从"未声明缓存策略"开始：keep-alive 复用同一个 handler 实例，
        # 上一轮要是中途抛异常没走到 end_headers()，残留的 immutable 会被安到
        # 这一轮的错误响应上（错误页被缓存一年，比没有缓存难查得多）。
        self._cache_hint = None
        try:
            if path.startswith("/api/"):
                r = self._api_get(path)
                self._log_req("GET", t0)
                return r
            # 浏览器/DevTools 噪声（favicon、源映射、well-known）：204 静默，
            # 不留 404 记录，免得用户以为后台出问题。
            if self.is_noise(path):
                return self._no_content()
            # 可选数据文件缺失（比如还没装演出特效素材）：同样静默成 204
            if path in self.OPTIONAL_DATA and not os.path.exists(
                    self.translate_path(path)):
                return self._no_content()
            # 媒体文件走自己的 Range 实现（音频必须能拖进度条）
            if path.startswith("/media/"):
                fs = self.translate_path(path)
                if os.path.isfile(fs):
                    return self._serve_media(fs)
            # HTML：先按"文件内容指纹"把里面 .js/.css 的 ?v= 改写成最新的，再发出去。
            # 这样"改了代码忘了升版本号"这件事从流程里消失了（见文件头的说明）。
            if path == "/" or path.endswith(".html"):
                fs = self.translate_path("/index.html" if path == "/" else path)
                if os.path.isfile(fs):
                    return self._serve_html(fs)
            # 其余静态文件（脚本 / 样式 / 数据表）：
            #   · 地址里的 ?v 与文件当前指纹一致 → immutable，一年内零请求；
            #   · 其余（裸地址、旧版本号）→ no-cache，每次校验，改过就立刻拿到新的。
            fs = self.translate_path(path)
            if path.endswith((".js", ".css")) and os.path.isfile(fs):
                v = (urllib.parse.parse_qs(
                    urllib.parse.urlparse(self.path).query).get("v") or [""])[0]
                self._cache_hint = (
                    "public, max-age=31536000, immutable"
                    if v and v == _file_hash(fs) else "no-cache")
            else:
                self._cache_hint = "no-cache"
            return super().do_GET()
        except (BrokenPipeError, ConnectionResetError,
                ConnectionAbortedError):
            # 客户端提前断开（刷新/关标签/切页面）。这不是服务端错误，
            # 记成 ERROR 只会淹没真正的问题（实测一天刷了 40 条）。
            applog.debug("GET %s 客户端断开" % self.path, tag="http")
            return None
        except Exception as e:                                   # noqa: BLE001
            self._status = 500
            applog.error("GET %s 未捕获异常\n%s"
                         % (self.path, traceback.format_exc()), tag="http")
            try:
                self._err(e, 500)
            except Exception:                                    # noqa: BLE001
                pass
            self._log_req("GET", t0)

    def _serve_html(self, fs_path: str):
        """发 HTML，并把里面 .js / .css 的 ?v= 改写成文件内容指纹。

        HTML 永远 ``no-cache``：它是"清单"，必须最新。
        改写失败的极端情况（编码异常等）直接退回原样发送，不能因为版本号发不出页面。

        **304 的判据必须是"改写后的正文"，不能是 HTML 文件自己的 mtime**（2026-11-18 修）。
        正文里的 ``?v=<指纹>`` 取决于**别的文件**（脚本、数据表）的内容；那些文件变了、
        HTML 自己没变时，按 mtime 回 304 等于让浏览器继续用**旧正文里的旧指纹**：
          · 旧指纹的 .js 地址在浏览器里是 ``immutable`` 缓存的（一年不复验）；
          · 于是「更新剧情目录 / 补全公共素材」之后，普通 F5 拿到的还是旧脚本、旧
            mediaindex（→ 横幅和头像查不到，画成占位），**只有 Ctrl+F5 才恢复**。
        实测就是这么一回事（2026-11-18 用户："F5 刷新不出来，Ctrl+F5 才出来"）。
        现在用正文的 md5 当 ETag：脚本一改，正文就变，ETag 就变，浏览器必然拿到新指纹。
        """
        try:
            with open(fs_path, "rb") as f:
                raw = f.read()
            body = _html_with_versions(fs_path, raw)
        except OSError:
            return super().do_GET()

        import hashlib
        etag = '"%s"' % hashlib.md5(body).hexdigest()[:20]
        inm = (self.headers.get("If-None-Match") or "").strip()
        if inm and inm == etag:
            self._status = 304
            self._cache_hint = "no-cache"
            self.send_response(304)
            self.send_header("ETag", etag)
            self.end_headers()
            return

        self._status = 200
        self._cache_hint = "no-cache"
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("ETag", etag)
        # 兼容老的 If-Modified-Since（只在 ETag 对不上时才走到 200，所以不写 LM 更安全）
        self.end_headers()
        if self.command == "HEAD":
            return
        self.wfile.write(body)

    def _serve_media(self, fs_path: str):
        """``/media/`` 下的文件自己发：**必须支持 Range**。

        为什么不能用 stdlib 的 ``SimpleHTTPRequestHandler``：它既不回
        ``Accept-Ranges``、也不处理 ``Range`` 请求头。浏览器据此判定
        "这个音频不能跳"，于是拖进度条时**整个流从头重下** ——
        用户看到的就是「点进度条，歌从头开始播」（2026-11-15 反馈）。
        """
        size = os.path.getsize(fs_path)
        mtime = int(os.path.getmtime(fs_path))
        # 指纹型 ETag：内容变了它才变，浏览器据此既能复用又不会看到旧内容。
        etag = '"%x-%x"' % (size, mtime)
        ctype = self.guess_type(fs_path) or "application/octet-stream"
        # 只有"地址里的 ?v 就是**当前已发布**的素材指纹"才给长期缓存；
        # 旧地址（旧页面缓存里的、手写的、别人拼的）一律 no-cache 校验。
        #
        # 为什么必须校验而不是"有 v 就免检"：图片换了内容、地址没换时，
        # 免检 + immutable 等于让浏览器拿旧图整整一年。2026-11-17 审计实测
        # `/media/xxx.png?v=deadbeef` 也回了 immutable —— 「提高CG画质」重做
        # 高清图后用户夹在旧缓存里，看着就像"修了没效果"。
        v = (urllib.parse.parse_qs(
            urllib.parse.urlparse(self.path).query).get("v") or [""])[0]
        cur = media.published_ver()
        hint = ("public, max-age=31536000, immutable"
                if v and cur and v == cur else "no-cache")

        # 条件请求：浏览器手里那份没变就只回 304，不重发正文。
        # 以前这里既不回 ETag 也不回 Last-Modified，浏览器想复用也用不上 ——
        # 这也是"每次刷新重复加载横幅"的另一半原因。
        inm = (self.headers.get("If-None-Match") or "").strip()
        ims = (self.headers.get("If-Modified-Since") or "").strip()
        not_modified = False
        if inm:
            not_modified = inm == etag
        elif ims:
            try:
                from email.utils import parsedate_to_datetime
                not_modified = mtime <= int(parsedate_to_datetime(ims).timestamp())
            except Exception:                                  # noqa: BLE001
                not_modified = False
        if not_modified:
            self._status = 304
            self._cache_hint = hint
            self.send_response(304)
            self.send_header("ETag", etag)
            self.send_header("Last-Modified", self.date_time_string(mtime))
            self.end_headers()
            return

        start, end = 0, size - 1
        code = 200
        m = re.match(r"bytes=(\d*)-(\d*)\s*$", (self.headers.get("Range") or "").strip())
        if m and (m.group(1) or m.group(2)):
            if m.group(1):
                start = int(m.group(1))
                if m.group(2):
                    end = min(int(m.group(2)), size - 1)
            else:                                  # bytes=-N：末尾 N 字节
                n = int(m.group(2))
                start = max(0, size - n)
            if start >= size or start > end:
                self.send_response(416)
                self.send_header("Content-Range", f"bytes */{size}")
                self.send_header("Content-Length", "0")
                self.end_headers()
                self._status = 416
                return
            code = 206
        self._status = code
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Content-Length", str(end - start + 1))
        self.send_header("ETag", etag)
        self.send_header("Last-Modified", self.date_time_string(mtime))
        if code == 206:
            self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
        self._cache_hint = hint
        self.end_headers()
        if self.command == "HEAD":
            return
        with open(fs_path, "rb") as f:
            f.seek(start)
            left = end - start + 1
            while left > 0:
                buf = f.read(min(256 * 1024, left))
                if not buf:
                    break
                self.wfile.write(buf)
                left -= len(buf)

    def do_HEAD(self):
        # 少数探测工具用 HEAD 扫 favicon/源映射，同样给 204 而不是 404
        path = urllib.parse.urlparse(self.path).path
        if self.is_noise(path):
            return self._no_content()
        if path in self.OPTIONAL_DATA and not os.path.exists(self.translate_path(path)):
            return self._no_content()
        if path.startswith("/media/"):
            fs = self.translate_path(path)
            if os.path.isfile(fs):
                return self._serve_media(fs)      # HEAD 也会带 Accept-Ranges
        return super().do_HEAD()

    def do_POST(self):
        path = urllib.parse.urlparse(self.path).path
        t0 = time.time()
        # 请求体**在这里统一读掉**：只要有一条 POST 路由忘了读，剩下的字节就留在
        # keep-alive 连接里，下一个请求会被解析成 "{}GET /api/jobs" 直接 501 ——
        # 表现为"点了按钮之后页面就不刷新进度了"，排查起来极其费劲。
        self._body_cache = None
        try:
            self._body()
        except Exception:                                        # noqa: BLE001
            pass
        try:
            if not path.startswith("/api/"):
                self._err("not found", 404)
                self._log_req("POST", t0)
                return None
            r = self._api_post(path)
            self._log_req("POST", t0)
            return r
        except (BrokenPipeError, ConnectionResetError,
                ConnectionAbortedError):
            applog.debug("POST %s 客户端断开" % self.path, tag="http")
            return None
        except Exception as e:                                   # noqa: BLE001
            self._status = 500
            applog.error("POST %s 未捕获异常\n%s"
                         % (self.path, traceback.format_exc()), tag="http")
            try:
                self._err(e, 500)
            except Exception:                                    # noqa: BLE001
                pass
            self._log_req("POST", t0)

    # ---------------- GET
    def _api_get(self, path: str):
        q = self._q()
        if path == "/api/state":
            return self._json(self.state_payload())
        if path == "/api/marks":
            # 收藏 / 播放进度的本机存档（浏览器 localStorage 的备份）。
            # 纯读文件，没有就返回空结构 —— 前端拿不到也不会报错，只是不显示历史。
            return self._json(marks.load())
        if path == "/api/prefs":
            # 界面偏好（播放器设置 / 筛选 / 语言）的本机副本：换设备也能一致。
            return self._json(prefs.load())
        if path == "/api/facts":
            # 容量 / 耗时的唯一来源（server/facts.py）。页面里不写死数字，
            # 一律用 data-fact 占位 + assets/js/facts.js 拉这份成品文案。
            return self._json(facts.payload())
        if path == "/api/mediaver":
            # 素材清单指纹（data/mediaindex.js 里的 __MEDIA_VER）。
            # 页面可见时前端拿它跟自己内存里那份比，不一致就重载清单并重画列表。
            # 为什么不靠 URL 的 ?v 自动失效：清单文件是按内容指纹 immutable 缓存的，
            # **页面不重新加载就永远用旧的那份** —— 装完公共素材后（哪怕重启过程序）
            # 停在原标签页的立绘/播放器列表还是没头像，非得硬刷新
            # （2026-11-17 用户反馈）。只 stat 一个文件，有缓存，很便宜。
            return self._json({"ver": media.published_ver()})
        if path == "/api/dataver":
            # 随包数据表（names / charmeta / index / cgmap / standmap …）的指纹。
            # 页面重新可见时比对一次，变了就原地重载并重画（见 common.js ESC.watchData）。
            # 只 stat 十来个文件 + 3 秒缓存，随便轮询都不心疼。
            # ``?fresh=1`` = 跳过缓存：任务收尾/外壳点名时就用它，一次请求拿到
            # 当下的指纹，而不是等缓存过期再看一遍。
            return self._json({"ver": data_ver(force=bool(q.get("fresh")))})
        if path == "/api/manifest":
            return self._json(packs.manifest())
        if path == "/api/links":
            cfg = packs.links()
            return self._json({"cdn": cfg.get("cdn", ""),
                               "base": cfg.get("base", ""),
                               "pattern": cfg.get("pattern", "{id}.zip"),
                               "overrides": cfg.get("overrides", {}),
                               "note": cfg.get("note", ""),
                               "effective": cdn_manifest_cdn(),
                               "custom": os.path.exists(paths.LINKS_FILE)})
        if path == "/api/jobs":
            # boot/version 让前端能发现"服务重启过"：程序更新会先退出主进程、
            # 由更新器覆盖文件后拉起新进程，旧页面完全感知不到（DOM 还是旧的），
            # 必须靠这个标识触发自动刷新。
            return self._json({"jobs": jobs.all_jobs(),
                               "boot": BOOT_ID,
                               "version": paths.app_version()})
        if path.startswith("/api/jobs/") and path.endswith("/log"):
            # 单个任务的详细记录（页面「查看更多」按需拉一次）。
            # 不塞进 /api/jobs 的轮询里：每条几百行，1.2 秒一次轮询撑不住。
            jid = path.split("/")[3]
            j = jobs.get(jid)
            return self._json({
                "id": jid,
                "title": (j.title if j else ""),
                "state": (j.state if j else ""),
                "lines": (list(j.logs)[-300:] if j else []),
            })
        if path == "/api/diag":
            # 「操作记录 → 复制错误信息」的数据源：一段可直接复制的纯文本。
            # 定位用途：用户不想翻日志文件时，也能把当时的运行信息留档/核对。
            try:
                n = max(0, min(400, int(q.get("log") or 60)))
            except (TypeError, ValueError):
                n = 60
            return self._json({"text": _diag_text(n)})
        if path == "/api/jobs/stream":
            return self._sse()
        if path == "/api/stats":
            return self._json({"img": media.img_stats(force=q.get("force") == "1"),
                               "export": exports.list_exports()[:20],
                               "trans": exports.trans_stats(),
                               "coverage": packs.coverage()})
        if path == "/api/space":
            # 「设置 / 清理空间」的唯一数据源：整个程序目录按用途分桶的账本。
            # 一次遍历（27 万文件，1–3 秒），服务端缓存 2 分钟。
            return self._json(space.report(force=q.get("force") == "1"))
        if path == "/api/export/trans":
            unit = q.get("unit") or ""
            text = exports.export_trans(unit)
            # 带 BOM：不加的话 Windows 记事本另存为时容易落成 GBK，导回来全乱码
            body = text.encode("utf-8-sig")
            self.send_response(200)
            self.send_header("Content-Type", "text/plain; charset=utf-8")
            self.send_header("Content-Disposition",
                             f'attachment; filename="{unit}.txt"')
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return None
        if path == "/api/update/check":
            return self._json(updater.check())
        if path == "/api/update/wait":
            # 等「启动时那一次检查」出结果，然后一次性返回 —— 不是轮询、也不发起
            # 任何新查询。为什么需要它：检查是服务端启动 3 秒后才发的请求，页面
            # 往往先加载完，那时读到的还是 done=false，页面上就看不到提示条。
            # 让页面在这里等一下（服务端把连接挂着，最多 budget 秒），结果一到就
            # 直接返回，用户就能看到「发现新版本」。
            return self._json(_wait_startup_check(q))
        if path == "/api/exports":
            # dir 一起给：导出完成后要在页面上写"保存在哪"，
            # 光给文件名用户还是不知道去哪找。
            return self._json({"items": exports.list_exports(),
                               "dir": paths.EXPORT})
        if path == "/api/engine":
            return self._json({"pillow": media.have_pillow(),
                               "engine": media.find_engine()})
        if path == "/api/lan_info":
            return self._json(LAN_INFO)
        if path == "/api/lan_qr":
            return self._qr(q.get("text") or "")
        if path == "/api/mirrors":
            return self._json(mirrors.summary(q.get("kind") or "pip"))
        if path == "/api/deps/status":
            miss = _missing_pkgs()
            return self._json({"missing": miss, "ready": not miss})
        if path == "/api/cglist":
            return self._json(exports.cg_list())
        if path == "/api/final-notice":
            # v1.2.7 最终版本的一次性通知（标记由 server/__main__.py 在旧版本
            # 升级上来时写入）。只读不删：用户没点「已知悉」下次打开还会看到。
            try:
                with open(paths.FINAL_NOTICE_FILE, encoding="utf-8") as f:
                    d = json.load(f)
                if not isinstance(d, dict):
                    d = {}
                return self._json({"need": True,
                                   "from": d.get("from", ""),
                                   "to": d.get("to", "")})
            except (OSError, ValueError):
                return self._json({"need": False})
        if path == "/api/stand/repair/prompt":
            # 「立绘还是旧合成逻辑做的」一次性提示（标记由 server/__main__.py 启动时写，
            # 只有升级 + 成品确实需要重做才会写）。
            # 只读不删：用户没处理完（比如关了页面）下次打开还会看到。
            try:
                with open(paths.STAND_PROMPT_FILE, encoding="utf-8") as f:
                    d = json.load(f)
                return self._json({"need": True, "from": d.get("from", ""),
                                   "to": d.get("to", "")})
            except (OSError, ValueError):
                return self._json({"need": False})
        if path == "/api/upscale/plan":
            kinds = (q.get("kinds") or "stand,back,cg").split(",")
            kinds = tuple(k for k in (x.strip() for x in kinds) if k)
            try:
                scale = int(q.get("scale") or 2)
            except ValueError:
                scale = 2
            # units 留空 = 全部已装剧情（老行为）；给了就只统计这几部引用到的图
            units = [u.strip() for u in (q.get("units") or "").split(",") if u.strip()]
            try:
                return self._json(media.upscale_plan(kinds, scale, units or None))
            except Exception as e:                             # noqa: BLE001
                return self._err(e)
        if path == "/api/upscale/demo":
            # 「画质对比图」用的那一个画面（背景 + 立绘）。只读：告诉前端
            # 比的是哪两张、各自原图/超分图地址、超分图是不是已经做好了。
            try:
                return self._json(media.demo_scene(force=q.get("force") == "1"))
            except Exception as e:                             # noqa: BLE001
                return self._err(e)
        if path == "/api/export/video/info":
            miss = videxport.missing_deps()
            return self._json({"missing": miss, "ready": not miss})
        if path == "/api/export/video/probe":
            unit = q.get("unit") or ""
            try:
                parts = [int(x) for x in (q.get("parts") or "1").split(",")
                         if x.strip()]
            except ValueError:
                return self._err("段落参数不对")
            try:
                return self._json(videxport.probe(unit, parts))
            except Exception as e:                             # noqa: BLE001
                return self._err(e)
        if path == "/api/cdn/info":
            return self._json(cdn_install.status())
        if path == "/api/cdn/public":
            return self._json(cdn_install.public_status())
        if path == "/api/cdn/units":
            # 清单不随仓库分发，所以首次使用必须先拉一次（约 5 MB）。
            # 这里**不阻塞**去下载，直接告诉前端"还没清单"，让用户点按钮走带进度的
            # 后台任务；否则这个请求会卡十几秒，看起来像页面死了。
            if not cdn_manifest.has_manifest():
                return self._json({
                    "needManifest": True,
                    "units": {"char": [], "adv": []},
                    "state": cdn_install.local_units(),
                    "full": {},
                    "sd": {},
                })
            try:
                u = cdn_install.list_units()
            except Exception as e:                             # noqa: BLE001
                return self._err(e)
            return self._json({
                "units": u,
                # 2026-11-16：SD 整体停用，不再返回 sd 状态图
                # "sd": cdn_install.sd_state_map(),
                "vo": cdn_install.voice_state_map(),
                "state": cdn_install.unit_status_map(),
                # 全身立绘：{角色id: ready/missing}。只列清单里真有包的 SSR/SR/R。
                "full": cdn_install.profile_state_map(),
            })
        return self._err("unknown api", 404)

    # ---------------- POST
    def _api_post(self, path: str):
        if path == "/api/share/copy":
            # 把分享图当**文件**放进 Windows 剪贴板（CF_HDROP，见 server/clipfile.py）。
            # 和资源管理器 Ctrl+C 同一个表示：粘到 QQ/微信/资源管理器拿到的是
            # 原样的 .webp 文件（用户 2026-12-03 实测确认这条才有 webp）。
            if not _is_local_client(self.client_address):
                return self._err("只有本机页面才能用系统剪贴板", 403)
            raw = (self._body() or {}).get("_raw") or b""
            if not raw:
                return self._err("没有收到图片数据")
            mime = (self.headers.get("Content-Type") or "").split(";")[0].strip()
            self._body_note = "%dB 分享图 %s" % (len(raw), mime or "?")
            try:
                p = clipfile.stage(raw, self._q().get("name") or "")
                clipfile.put_file(p)
            except ValueError as e:                            # 内容/体积不对
                return self._err(str(e), 400)
            except Exception as e:                             # noqa: BLE001
                return self._err("复制到剪贴板失败：%s" % e, 500)
            return self._json({"ok": True, "name": os.path.basename(p),
                               "size": len(raw)})
        if path == "/api/marks":
            b = self._body()
            if not isinstance(b, dict):
                return self._err("收藏进度的格式不对（应是 JSON 对象）")
            return self._json({"marks": marks.merge_into(b)})
        if path == "/api/prefs":
            b = self._body()
            if not isinstance(b, dict):
                return self._err("界面偏好的格式不对（应是 JSON 对象）")
            return self._json({"prefs": prefs.merge_into(b)})
        if path == "/api/config":
            b = self._body()
            cfg = paths.load_config()
            cfg.update({k: v for k, v in b.items() if k in paths.DEFAULTS})
            return self._json({"config": paths.save_config(cfg)})
        if path == "/api/jobs/clear":
            return self._json({"cleared": jobs.clear_finished()})
        if path.startswith("/api/jobs/") and path.endswith("/pause"):
            jid = path.split("/")[3]
            return self._json({"ok": jobs.pause(jid)})
        if path.startswith("/api/jobs/") and path.endswith("/resume"):
            jid = path.split("/")[3]
            return self._json({"ok": jobs.resume(jid)})
        if path.startswith("/api/jobs/") and path.endswith("/cancel"):
            jid = path.split("/")[3]
            return self._json({"ok": jobs.cancel(jid)})
        if path in ("/api/download", "/api/install"):
            b = self._body()
            sel = b.get("selected") or b.get("units") or []
            if not sel:
                return self._err("没有选择要安装的剧情")
            miss = cdn_install.missing_deps()
            if miss:
                return self._err("缺少安装组件：" + "、".join(miss)
                                 + "。到「剧情安装」页点「自动安装依赖」，装完再重试")
            # 同一部剧情已经在装 / 补里 → 不再排第二份。两批任务同时写同一个
            # 角色的资源会互相覆盖；用户连点「开始安装」时底部条里其实已经有
            # 一条在跑了，直接说清楚比再排一个任务好（2026-12-07 反馈）。
            busy = jobs.holders(sel)
            if busy:
                who = "、".join(f"{x['unit']}（{x['title']}）" for x in busy[:3])
                return self._err(f"{who} 正在跑，等它结束后再安装或补全", 409)
            workers = int(b.get("threads") or 32)
            workers = max(1, min(64, workers))
            voice = bool(b.get("voice", True))
            image = bool(b.get("image", True))
            up = bool(b.get("upscale", False))
            scale = int(b.get("scale") or 2)
            engine = b.get("engine") or "cugan"
            job = jobs.submit(
                "install", f"安装 {len(sel)} 部剧情",
                lambda j: run_install(j, sel, workers, voice, image,
                                      up, scale, engine),
                holds=sel)
            return self._json({"job": job.snapshot()})
        if path == "/api/upscale":
            b = self._body()
            kinds = tuple(b.get("kinds") or ("stand", "back", "cg", "standfull"))
            scale = int(b.get("scale") or 2)
            engine = b.get("engine") or "cugan"
            limit = int(b.get("limit") or 0)
            # 控制台③可以只对勾选的几部剧情做超分（空 = 全部已装剧情）
            units = [str(u) for u in (b.get("units") or []) if str(u).strip()]

            def fn(job):
                media.upscale(job, kinds=kinds, scale=scale, engine=engine,
                              limit=limit, units=units or None)
            job = jobs.submit("upscale", "图片超分", fn,
                              holds=_installed_char_units())
            return self._json({"job": job.snapshot()})
        if path == "/api/upscale/demo":
            # 首次点「看超分效果对比」时，只对这一个画面的两张图做超分
            # （背景 + 立绘，几秒～十几秒）。做完就留着了，之后点按钮直接显示。
            _DEMO_TITLE = "画质对比图超分"
            try:
                sc = media.demo_scene(force=True)
            except Exception as e:                             # noqa: BLE001
                return self._err(e)
            if not sc.get("ok"):
                return self._err(sc.get("error") or "现在还没有可以对比的图片")
            # 已经在跑（连点两下 / 关掉页面又点开）就复用同一个任务，别排两遍
            for j in jobs.active():
                if j.get("title") == _DEMO_TITLE:
                    return self._json({"job": j, "scene": sc})
            pairs = [(k, sc[k]["key"], sc[k]["src"])
                     for k in ("back", "stand")
                     if sc[k].get("src") and not sc[k].get("ready")]
            if not pairs:
                return self._json({"job": None, "scene": sc})
            eng = media.find_engine()
            if eng["kind"] == "none":
                return self._err(eng["note"])
            job = jobs.submit("upscale", _DEMO_TITLE,
                              lambda j: media.upscale_pairs(j, pairs))
            return self._json({"job": job.snapshot(), "scene": sc})
        if path == "/api/convert":
            b = self._body()
            q = int(b.get("quality") or paths.load_config()["webpQuality"])
            kinds = tuple(b.get("kinds") or ("stand", "back", "cg", "standfull"))
            job = jobs.submit("convert", "批量转 WebP",
                              lambda j: media.convert_existing(j, q, kinds),
                              holds=_installed_char_units())
            return self._json({"job": job.snapshot()})
        if path == "/api/final-notice/ack":
            # 用户点了「已知悉」：删标记 + 在 state.json 里记一笔，之后不再弹
            # （服务端记录跨浏览器/设备生效；只删文件不够 —— 标记是启动时按需现写的，
            #  不记住"点过了"下次启动会再写一份，等于每次开都弹）
            try:
                os.remove(paths.FINAL_NOTICE_FILE)
            except OSError:
                pass
            paths.mark_final_notice_acked(paths.app_version())
            return self._json({"ok": True})
        if path == "/api/stand/repair/prompt/dismiss":
            b = self._body()
            # off=true = 用户点了「以后再说」→ 记进 state.json，以后升级都不再弹
            # （光删标记文件不够：下次版本变化会重新写一份，等于又打扰一次）。
            off = bool(b.get("off")) if isinstance(b, dict) else False
            try:
                os.remove(paths.STAND_PROMPT_FILE)
            except OSError:
                pass
            if off:
                st = paths.load_state()
                st["standPromptOff"] = True
                try:
                    paths.save_state(st)
                except OSError:
                    pass
            return self._json({"ok": True, "off": off})
        if path == "/api/stand/repair":
            # 全库体检 + 修复立绘。判定完全靠图像特征（半透明 / 脸与身体亮暗比），
            # 代码里没有任何"哪几个编号有问题"的名单 —— 谁装了素材谁自己就能找出来。
            _TITLE = "检查并修复立绘"
            for j in jobs.active():            # 连点两下只跑一份
                if j.get("title") == _TITLE:
                    return self._json({"job": j})

            def _fix(j):
                j.log("正在检查已经装好的立绘（通常 1~3 分钟）…")
                info = cdn_stages.repair_stands(j) or {}
                if info.get("busy"):
                    j.log("已经有一次立绘检查在跑，这次没有重复执行")
                    return
                if j.cancelled:
                    j.log("已取消，这次没有改动任何图")
                    return
                # 脚本没正常跑完（退出码非 0）时，磁盘上那份报告是**上一次**的，
                # 拿它当结论会报出"检查完了：没有发现问题"—— 用户会以为真没问题。
                rc = info.get("rc")
                if rc:
                    raise RuntimeError(
                        f"立绘检查中途出错（退出码 {rc}），没有改动任何图；"
                        f"详细过程见日志目录里的 app.log")
                fixed = info.get("fixed") or []
                stale = info.get("x2_stale") or []
                if info.get("full_rewrite"):
                    j.log(f"程序里的立绘合成方式升级过，所以这次把 {len(fixed)} 组全部"
                          f"按新方式重做了一遍（比平时慢一些，属于一次性）")
                # 源素材本身对不上的组：重做多少遍都是同一张图，脚本已记名单不再重复
                # 重做。这里说明一句，免得用户以为"还没修完"。
                sus = info.get("src_suspect") or []
                tail = ""
                if sus:
                    tail = (f"；另有 {len(sus)} 组属于素材本身的问题（表情贴图与身体"
                            f"对不上），重做也变不了，已记录、以后不再重复处理")

                def _done(msg):
                    """收尾：结论既写进任务消息，也塞进 detail。

                    底部任务条上的那条 15 秒后会自动收起（用户反馈"没看完就没了"），
                    所以页面「维护」区还要能一直看到上次的结果 —— 数据源就是这里。
                    """
                    j.progress(standFix={
                        "at": info.get("at") or "",
                        "secs": info.get("secs") or 0,
                        "fixed": len(fixed), "x2": len(stale),
                        "sus": len(sus), "text": msg,
                    })
                    j.log(msg)

                if not fixed and not stale:
                    _done("检查完了：没有发现需要修的立绘" + tail)
                    return
                if not stale:
                    _done(f"修好 {len(fixed)} 组立绘" + tail + "，刷新页面即可看到")
                    return
                # 这些组之前做过「提高CG画质」，旧的高清图还是错的 —— 播放器优先读它，
                # 不处理的话用户会觉得"修了没效果"。stale 是**累积待办**：也可能来自
                # 上一次没跑完（那时 fixed 已经是空的），所以不能因为 fixed 为空就提前返回。
                pairs = media.stand_x2_pairs(stale)
                eng = media.find_engine()
                done = f"修好 {len(fixed)} 组立绘" if fixed else ""
                if eng["kind"] == "none" or not pairs:
                    n = media.drop_stand_x2(stale)
                    cdn_stages.clear_x2_pending()
                    _done((done + "；" if done else "")
                          + f"清掉了 {n} 张旧的高清图（没找到超分引擎，"
                          f"这几组先按原图显示）" + tail + "，刷新即可看到")
                    return
                try:
                    scale = int(paths.load_config().get("upscaleScale") or 2)
                except Exception:                            # noqa: BLE001
                    scale = 2
                j.log((done + "，" if done else "上次没做完的高清图继续重做：")
                      + f"正在把 {len(stale)} 组的高清图重做一遍"
                      f"（{len(pairs)} 张，可能要几分钟）…")
                # 体检在进度条上占 0–85%，剩下的 15% 给这一步 —— 直接让超分从 0 起算
                # 会看到"修完 85% 又倒回 0%"（高水位会把它钉在 85% 不动）。
                base = cdn_stages.REPAIR_SCRIPT_PCT
                j.phase(base, 100.0 - base, label="重做高清图")
                media.upscale_pairs(j, pairs, scale=scale)
                cdn_stages.clear_x2_pending()
                _done(f"全部完成：修好 {len(fixed)} 组立绘、重做高清图 {len(pairs)} 张"
                      + tail + "，刷新页面即可看到")

            job = jobs.submit("stand", _TITLE, _fix)
            return self._json({"job": job.snapshot()})
        if path == "/api/delete-originals":
            def _del_orig(j):
                out = media.delete_originals(j)
                space.invalidate()
                return out
            job = jobs.submit("cleanup", "删除已超分的原图", _del_orig,
                              holds=_installed_char_units())
            return self._json({"job": job.snapshot()})
        if path == "/api/space/clean":
            # 清理空间：bundles / export / logs / downloads / backup / x2
            # 默认 dry=false（前端在 confirm 里已经把后果说清楚）。
            b = self._body()
            what = (b.get("what") or "").strip()
            if what not in space.ACTIONS:
                return self._err("不支持的清理类型：" + (what or "(空)"))
            # 删资源包缓存会连"正在安装的那一部"刚下好的包一起删掉 →
            # 安装必然报"剧本解析失败"。安装期间直接拦住，并说清在等什么。
            if what == "bundles":
                busy = _bundle_writer()
                if busy:
                    return self._err(
                        f"现在正在{busy.get('title') or '下载剧情'}。这时候清理资源包"
                        "会把刚下好的文件一起删掉，那部剧情就会装失败。"
                        "等它结束（或先点「取消」）再清理。")
            dry = bool(b.get("dry", False))
            label = space.ACTIONS[what][0]
            job = jobs.submit("cleanup",
                              label + ("（预演，不会删）" if dry else ""),
                              lambda j: space.clean(j, what, dry=dry))
            return self._json({"job": job.snapshot()})
        if path == "/api/install/base":
            b = self._body()
            # 默认 = 全部公共素材类别（背景 / BGM / 音效 / 头像 / 剧情横幅）。
            # 以前默认写死 ["bg","bgm","sfx"]，而 avatar 又不在白名单里，
            # 于是"下载公共素材"从来没下过头像 → 侧栏和 CG 页全是首字色块。
            raw = b.get("parts") or list(cdn_install.PUBLIC_PARTS)
            parts = [p for p in raw if p in cdn_install.PUBLIC_ALL]
            if not parts:
                return self._err("没有选择要下载的公共素材")
            workers = max(1, min(64, int(b.get("threads") or 32)))
            job = jobs.submit(
                # 标题要写全类别：任务条/操作记录里显示的这句，以前只写
                # 「背景 / BGM / 音效」，用户以为头像和剧情横幅不在这条流程里
                # （2026-11-04 反馈：更新页文案与安装页对不上）。
                "base", "下载公共素材（背景 / 音乐 / 音效 / 头像 / 剧情横幅 / 演出特效）",
                lambda j: cdn_install.install_base(j, workers, tuple(parts)))
            return self._json({"job": job.snapshot()})
        if path == "/api/uninstall":
            b = self._body()
            units = b.get("units") or ([b["unit"]] if b.get("unit") else [])
            units = [u for u in units if u]
            if not units:
                return self._err("没有选择要卸载的剧情")
            # 卸载会删剧本与素材。若有任务正在读它们（导出视频/安装/导出 CG），
            # 删下去就是"文件凭空消失"式的崩溃 —— 直接拦住，并说清是谁在占。
            busy = jobs.holders(units)
            if busy:
                who = "、".join(f"{x['unit']}（{x['title']}）" for x in busy[:3])
                return self._err(f"这些剧情正被任务占用：{who}。"
                                 "等它结束后再卸载，或先点「取消」停掉它")
            drop = bool(b.get("dropCache", False))
            job = jobs.submit("uninstall", f"卸载 {len(units)} 部剧情",
                              lambda j: _run_uninstall(j, units, drop),
                              holds=units)
            return self._json({"job": job.snapshot()})
        if path == "/api/uninstall/voice":
            b = self._body()
            units = b.get("units") or ([b["unit"]] if b.get("unit") else [])
            units = [u for u in units if u]
            if not units:
                return self._err("没有选择要卸载语音的剧情")
            busy = jobs.holders(units)
            if busy:
                who = "、".join(f"{x['unit']}（{x['title']}）" for x in busy[:3])
                return self._err(f"这些剧情正被任务占用：{who}。"
                                 "等它结束后再卸载语音，或先点「取消」停掉它")
            job = jobs.submit("uninstall-voice", f"卸载 {len(units)} 部剧情的语音",
                              lambda j: _run_uninstall_voice(j, units),
                              holds=units)
            return self._json({"job": job.snapshot()})
        if path == "/api/cdn/prune":
            b = self._body()
            dry = b.get("dry", True) is not False
            # 真删也一样会误伤：正在安装的剧情此刻还没有 char_N.js，
            # 它刚下好的包在引用表里就是"没人用" → 被删 → 解包阶段报错。
            if not dry:
                busy = _bundle_writer()
                if busy:
                    return self._err(
                        f"现在正在{busy.get('title') or '下载剧情'}。它会边下边解包，"
                        "这时候删「没被引用」的包，会把它刚下好的包当垃圾删掉。"
                        "等它结束（或先点「取消」）再清理。")

            def _prune(j):
                out = cdn_install.prune_cache(j, dry=dry)
                space.invalidate()
                return out
            job = jobs.submit(
                "prune", "清理未引用的资源包" + ("（预演，不会删）" if dry else "（真删）"),
                _prune)
            return self._json({"job": job.snapshot()})
        if path == "/api/export/video":
            b = self._body()
            units = b.get("units") or ([b["unit"]] if b.get("unit") else [])
            units = [u for u in units if u]
            if not units:
                return self._err("没有选择角色")
            try:
                # 段落号 **1 基**（与 story.Timeline 的 `pi - 1`、导出名 p<N> 一致）
                parts = sorted({int(x) for x in (b.get("parts") or [1])})
            except (TypeError, ValueError):
                return self._err("段落参数不对")
            miss = videxport.missing_deps()
            if miss:
                return self._err("缺少依赖：" + "、".join(miss)
                                 + "。到「剧情安装」页点「自动安装依赖」")
            limit = int(b.get("limit") or b.get("maxSeconds") or 0)
            port = self.server.server_address[1]
            job = jobs.submit(
                "video", f"导出 {len(units)} 条视频",
                lambda j: run_video_export(j, units, parts, limit, port),
                holds=units)
            return self._json({"job": job.snapshot()})
        if path == "/api/export/cg":
            b = self._body()
            chars = [int(x) for x in (b.get("chars") or [])]
            groups = [[int(x[0]), int(x[1])] for x in (b.get("groups") or [])]
            whole = bool(b.get("whole", False))
            # 导出 CG 要读当前装着的图；卸载同时把图删了就只能导出半套，所以也占住单元。
            # 剧情 CG（groups 里带 -1/-2/-3）没有对应资源包，只占它引用的那些角色单元。
            if groups and not chars:
                hold = [f"char_{c}" for c in sorted({g[0] for g in groups}) if c > 0] \
                    or _installed_char_units()
            else:
                hold = ([f"char_{c}" for c in chars] if chars
                        else _installed_char_units())
            job = jobs.submit(
                "export", "导出角色 CG", lambda j: exports.export_cg(
                    j, chars=chars or None, groups=groups or None, whole=whole),
                holds=hold)
            return self._json({"job": job.snapshot()})
        if path == "/api/export/stand":
            b = self._body()
            groups = [[str(x[0]), str(x[1])] for x in (b.get("groups") or [])
                      if isinstance(x, (list, tuple)) and len(x) >= 2]
            try:
                schars = sorted({int(x) for x in (b.get("chars") or [])})
            except (TypeError, ValueError):
                return self._err("角色参数不对")
            # 立绘是本机从素材包合成出来的，导出期间别让人同时卸载剧情把图删了。
            # 角色段（<4000）才有对应单元；「其他」里的 NPC / 敌人没有单元，
            # 那就退回"占住所有已装角色"（和 CG 页的兜底一致）。
            nums = {str(g[0]).lstrip("0") for g in groups}
            hold = [f"char_{n}" for n in sorted(nums) if n.isdigit() and int(n) < 4000]
            if not hold:
                hold = _installed_char_units()
            job = jobs.submit(
                "export", "导出立绘",
                lambda j: exports.export_stand(j, groups=groups or None,
                                               chars=schars or None),
                holds=hold)
            return self._json({"job": job.snapshot()})
        if path == "/api/export/audio":
            b = self._body()
            try:
                tracks = sorted({int(x) for x in (b.get("tracks") or [])})
            except (TypeError, ValueError):
                return self._err("曲目参数不对")
            job = jobs.submit(
                "export", f"导出原声集 {len(tracks) or '全部'} 首",
                lambda j: exports.export_audio(j, tracks=tracks or None))
            return self._json({"job": job.snapshot()})
        if path == "/api/export/voice":
            b = self._body()
            # 每项 = [角色编号, "media/audio/voice/<编号>/<文件>.m4a"]；
            # 路径合法性在 exports.export_voice 里再白名单校验一次。
            items = [[str(x[0]), str(x[1])] for x in (b.get("items") or [])
                     if isinstance(x, (list, tuple)) and len(x) >= 2]
            if not items:
                return self._err("没有选中语音")
            ids = sorted({str(x[0]).lstrip("0") for x in items
                          if str(x[0]).lstrip("0").isdigit()})
            # 语音文件跟着角色剧情装：导出期间别让人把那个角色卸了
            hold = [f"char_{i}" for i in ids] or _installed_char_units()
            job = jobs.submit(
                "export", f"导出角色音声 {len(items)} 段",
                lambda j: exports.export_voice(j, items=items),
                holds=hold)
            return self._json({"job": job.snapshot()})
        # 旧版「浏览器上传已录制 webm」端点已删：上面 /api/export/video 是同一路径，
        # 先 return 后这段永远不可达；且 do_POST 已用 _body() 读光请求体，
        # 这里再读 self.rfile 只会得到 0 字节。视频导出统一走后台任务。
        if path == "/api/import/trans":
            b = self._body()
            unit = (b.get("unit") or "").strip()
            text = b.get("text") or ""
            mode = b.get("mode") or "merge"
            if not unit or not text:
                return self._err("缺少 unit 或译文内容")
            return self._json(exports.import_trans(unit, text, mode))
        if path == "/api/import/trans/multi":
            b = self._body()
            items = b.get("items")
            if not isinstance(items, list) or not items:
                return self._err("items 必须是非空数组")
            mode = (b.get("mode") or "merge").strip()
            job = jobs.submit(
                "imptrans", "导入 %d 部译文" % len(items),
                lambda j: exports.import_trans_multi_job(j, items, mode))
            return self._json({"job": job.snapshot()})
        if path == "/api/import/trans/zip":
            q = self._q()
            mode = (q.get("mode") or "merge").strip()
            n = int(self.headers.get("Content-Length") or 0)
            if n <= 0:
                return self._err("没有收到压缩包数据")
            data = self.rfile.read(n)
            if data[:2] != b"PK":
                return self._err("收到的不是 zip 文件（应以 PK 开头）")
            job = jobs.submit(
                "imptrans", "解压并导入译文压缩包",
                lambda j: exports.import_trans_zip_job(j, data, mode))
            return self._json({"job": job.snapshot()})
        if path == "/api/export/trans/save":
            # 单部剧情原文直接存进导出目录（播放器「翻译」面板用）。
            # 以前的 GET /api/export/trans 是让浏览器下载，文件落在系统「下载」里，
            # 用户找不到；和资源管理页的导出必须是同一个目录。
            b = self._body()
            unit = (b.get("unit") or "").strip()
            if not unit:
                return self._err("没有剧情标识")
            try:
                return self._json(exports.export_trans_file(unit))
            except FileNotFoundError as e:
                return self._err(str(e))
        if path == "/api/export/trans/batch":
            # 与「批量导入」对称：把多部剧情的 txt 打成一个 zip
            # scope=translated（默认，已有译文）| installed（全部已装剧情原文）
            b = self._body()
            scope = (b.get("scope") or "translated").strip()
            if scope not in ("translated", "installed"):
                return self._err("scope 只能是 translated / installed")
            units = b.get("units")
            if units is not None:
                if not isinstance(units, list):
                    return self._err("units 必须是数组")
                units = [str(u) for u in units if u]
                if not units:
                    return self._err("没有选择剧情")
            job = jobs.submit(
                "transzip", "批量导出译文",
                lambda j: exports.export_trans_batch(j, scope, units))
            return self._json({"job": job.snapshot()})
        if path == "/api/update/apply":
            if updater.is_final_version():
                return self._err("v%s 为最终版本，已停止更新"
                                 % updater.FINAL_VERSION)
            b = self._body()
            url = b.get("url") or ""
            job = jobs.submit("update", "应用更新", lambda j: _do_update(j, url))
            return self._json({"job": job.snapshot()})
        if path == "/api/shutdown":
            STOP.set()
            self._json({"ok": True, "msg": "服务即将退出"})
            threading.Thread(target=self._delayed_exit, daemon=True).start()
            return None
        if path == "/api/reset-overlay":
            b = self._body()
            kind = b.get("kind") or "base"
            return self._json({"ok": media.reset_overlay(kind)})
        if path == "/api/manifest/refresh":
            # 一个入口做两步：清单 → 角色信息（前端只有一个「更新」按钮）
            # force=true：跳过"清单没变就不下载"的判断，强制重下（本地清单
            # 被手工改坏、或怀疑 304 判错时的退路）。
            force = bool((self._body() or {}).get("force"))
            job = jobs.submit("manifest", "刷新清单与角色信息",
                              lambda j: _refresh_manifest_and_wiki(j, force=force))
            return self._json({"job": job.snapshot()})
        if path == "/api/wiki/sync":
            b = self._body()
            proxy = (b.get("proxy") or "") or None
            job = jobs.submit("wiki", "从 Wiki 更新角色信息",
                              lambda j: _sync_wiki(j, proxy))
            return self._json({"job": job.snapshot()})
        if path == "/api/mirrors/test":
            b = self._body()
            kind = b.get("kind") or "pip"
            job = jobs.submit("mirrors", f"测速 {kind} 线路",
                              lambda j: _test_mirrors(j, kind))
            return self._json({"job": job.snapshot()})
        if path == "/api/links":
            b = self._body()
            # cdn = 资源源根（现在的唯一用途）；base 保留兼容旧调用
            cdn = (b.get("cdn") or b.get("base") or "").strip()
            overrides = b.get("overrides") or {}
            pattern = (b.get("pattern") or "{id}.zip").strip() or "{id}.zip"
            if cdn:
                paths.save_json(paths.LINKS_FILE,
                                {"cdn": cdn.rstrip("/"), "pattern": pattern,
                                 "overrides": overrides,
                                 "note": b.get("note") or ""})
            else:
                try:
                    os.remove(paths.LINKS_FILE)
                except OSError:
                    pass
            return self._json({"ok": True, "links": packs.links(),
                               "effective": cdn_manifest_cdn()})
        if path == "/api/open":
            b = self._body()
            which = b.get("which") or "export"
            target = {"export": paths.EXPORT, "media": paths.MEDIA,
                      "userdata": paths.USERDATA, "root": paths.ROOT,
                      "logs": os.path.join(paths.USERDATA, "logs")}.get(which)
            if not target:
                return self._err("未知目录")
            os.makedirs(target, exist_ok=True)
            try:
                if os.name == "nt":
                    os.startfile(target)                          # noqa: S606
                    # Windows 经常把新开的资源管理器窗口留在后台，用户以为没打开。
                    # 延时一点点再置前台（窗口还没创建时置前台无效）。
                    threading.Timer(0.45, _foreground_folder).start()
                else:
                    import subprocess
                    subprocess.Popen(["xdg-open", target])
            except Exception as e:                               # noqa: BLE001
                return self._err(f"打不开目录：{e}")
            # 把路径回给前端 → 页面直接显示"已打开 XXX"，用户不用猜
            return self._json({"ok": True, "path": target})
        if path == "/api/rebuild-x2":
            # 标题用页面上的说法（"重新登记高清图"）：任务条与操作记录里
            # 冒出"重建超分覆盖层"这种词，用户对不上自己点的是哪个按钮。
            job = jobs.submit("rebuild", "重新登记高清图",
                              lambda j: media.rebuild_x2_overlay(j))
            return self._json({"job": job.snapshot()})
        if path == "/api/clientlog":
            # 前端未捕获异常 / Promise 拒绝落盘。浏览器控制台用户看不到，
            # 反馈"点了没反应 / 白屏"时这是我们唯一的线索。
            b = self._body()
            items = b.get("items")
            if items is None:
                items = [b]
            n = 0
            for it in (items or [])[:30]:
                if not isinstance(it, dict):
                    continue
                lv = str(it.get("level") or "error").lower()
                page = str(it.get("page") or "")[:120]
                msg = str(it.get("msg") or "")[:500]
                src = str(it.get("src") or "")[:200]
                stack = str(it.get("stack") or "")[:1200]
                line = f"{page} {msg}" if page else msg
                if src:
                    line += f" @ {src}"
                if stack:
                    # 堆栈首行通常就是 "Error: <msg>"，和上面重复，去掉
                    parts = stack.splitlines()
                    if parts and parts[0].strip() == msg.strip():
                        parts = parts[1:]
                    if parts:
                        line += "\n" + "\n".join(parts)
                applog.log(line, tag="web",
                           level="ERROR" if lv == "error" else "WARN")
                n += 1
            return self._json({"ok": True, "logged": n})
        return self._err("unknown api", 404)

    def _delayed_exit(self):
        time.sleep(0.6)
        os._exit(0)

    # ---------------- SSE
    # 注意：前端现在用 /api/jobs 轮询，不再用 SSE —— 长连接会让浏览器与
    # 无头截图工具永远等不到"加载完成"。这里保留接口（给脚本/第三方用），
    # 但加了 30 分钟硬上限，避免客户端异常断开后线程被永久占用。
    def _sse(self):
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Connection", "close")
        self.end_headers()
        last = ""
        deadline = time.time() + 30 * 60
        try:
            while not STOP.is_set() and time.time() < deadline:
                snap = {"jobs": jobs.all_jobs()[:12],
                        "state": self.state_payload(full=False)}
                body = json.dumps(snap, ensure_ascii=False)
                if body != last:
                    self.wfile.write(f"data: {body}\n\n".encode("utf-8"))
                    self.wfile.flush()
                    last = body
                time.sleep(0.5)
        except (BrokenPipeError, ConnectionResetError, OSError):
            pass
        self.close_connection = True

    # ---------------- 状态聚合
    def state_payload(self, full: bool = True) -> dict:
        """full=False 只给 SSE 用的极小快照（每 0.5s 推一次，别塞大对象）。"""
        if not full:
            return {"coverage": cdn_install.coverage()}
        cfg = paths.load_config()
        return {
            "version": paths.app_version(),
            # 最终版本：前端据此隐藏程序更新按钮，避免用户点了只遇到网络错误
            "finalVersion": updater.is_final_version(),
            "python": paths.python_ok()[1],
            "pillow": media.have_pillow(),
            "coverage": cdn_install.coverage(),
            "config": cfg,
            "free": paths.disk_free(),
            "status": cdn_install.unit_status_map(),
            "cdn": cdn_install.status(),
            "engine": media.find_engine(),
            "meta": updater.app_meta(),
            "trans": exports.trans_stats(),
            # 已下载解压、等你点重启的新版本号（空串 = 没有待装更新）
            # health.js 每 60s 读一次，有值就顶部挂条
            "updateReady": updater.pending_version(),
            # 启动时那一次自动检查的结果（设置里可关；只查不装）。
            # health.js 用它挂"发现新版本 vX，去更新"的提示条。
            "updateCheck": updater.startup_state(),
            # 路径含中文时的提示（前端顶部条显示），以及日志位置
            "warn": paths.path_warning(),
            "logPath": applog.log_path(),
        }


# 局域网访问：服务启动后记录本机出口 IP 与端口，供前端生成二维码
LAN_INFO = {"ip": None, "port": None}


def _is_local_client(addr) -> bool:
    """这次请求是不是**这台电脑上**的页面发来的（回环地址）。

    用途：让后端把分享图写进 Windows 剪贴板。手机/平板通过局域网地址打开
    页面时，后端跑在 PC 上，写进 PC 的剪贴板对手机上的人毫无意义（他自己的
    剪贴板里什么都没变，只会以为"复制坏了"），所以要挡住。
    """
    try:
        ip = str(addr[0])
    except Exception:                                          # noqa: BLE001
        return False
    return (ip.startswith("127.") or ip in ("::1", "localhost")
            or ip.startswith("::ffff:127."))


def _lan_ip() -> str | None:
    """best-effort 取本机局域网 IP（手机能访问的那个），失败返回 None。

    为什么不能只借默认路由：Clash 等代理的 TUN 虚拟网卡会接管默认路由，
    connect() 拿到的是 198.18.x.x —— 手机根本连不上。所以把所有本机地址
    收集起来按可信度排序：192.168.* 最优先，其次 10.* / 172.16-31.*，
    回环、链路本地和 TUN 网段（198.18.0.0/15）直接排除。
    """
    import ipaddress
    import socket
    _TUN = ipaddress.ip_network("198.18.0.0/15")

    def prio(ip: str) -> int:
        a = ipaddress.ip_address(ip)
        if a.is_loopback or a.is_link_local:
            return 99
        if a in _TUN:
            return 98
        if ip.startswith("192.168."):
            return 0
        if ip.startswith("10."):
            return 1
        parts = ip.split(".")
        if parts[0] == "172" and parts[1].isdigit() and 16 <= int(parts[1]) <= 31:
            return 2
        return 50

    ips = set()
    try:                            # 默认路由的出口地址（不发任何包）
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        try:
            s.connect(("8.8.8.8", 80))
            ips.add(s.getsockname()[0])
        finally:
            s.close()
    except OSError:
        pass
    try:                            # 主机名解析出的地址（覆盖多网卡）
        ips |= {i[4][0] for i in
                socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET)}
    except OSError:
        pass
    for _p, ip in sorted((prio(i), i) for i in ips):
        if _p < 90:
            return ip
    return None


class _QuietServer(http.server.ThreadingHTTPServer):
    """客户端断开类异常静音。

    浏览器刷新/关标签/切页会触发 ConnectionAbortedError(10053) 之类的
    异常，socketserver 默认把它当"服务器错误"整段 traceback 打到控制台，
    用户看到一堆 Exception occurred during processing of request 会以为
    程序坏了。这类不是服务端错误，记一行 debug 就够；其它异常照常报。
    """

    def handle_error(self, request, client_address):
        exc = sys.exc_info()[1]
        if isinstance(exc, (ConnectionResetError, ConnectionAbortedError,
                            BrokenPipeError, TimeoutError)):
            try:
                applog.debug("连接被客户端中断 %s" % (client_address,),
                             tag="http")
            except Exception:                                  # noqa: BLE001
                pass
            return
        super().handle_error(request, client_address)


#: 头像来源修复的内部修订号：改了修复逻辑就 +1，老用户升级后会重跑一次。
#: rev 2（2026-11-23）：不再从立绘现裁 —— 官方没头像的一律删除、保持无头像。
#: rev 3（2026-11-24）：恢复「官方图只有脸部 → 立绘裁」；名单外的官方没有的仍删除。
#: rev 4（2026-11-25）：4xxx（n####）不是剧情头像，映射里不再挂 n，启动时重建一次。
AVATAR_REPAIR_REV = 4


def _avatar_dirs_sig() -> list:
    """头像修复的短路指纹：版本 + 头像目录 / 立绘目录的 mtime 与文件数。

    只要用户没装新素材、程序也没升级，就跳过整轮扫描（0 开销）；
    装完新剧情（立绘目录变化）或升级后自动再查一次。
    """
    def one(d):
        try:
            st = os.stat(d)
            return [int(st.st_mtime_ns), len(os.listdir(d))]
        except OSError:
            return [0, 0]
    return ([paths.app_version()]
            + one(os.path.join(cdn_stages.IMG, "avatar"))
            + one(os.path.join(cdn_stages.IMG, "stand")))


def _repair_avatar_sources() -> None:
    """开服前修一次「旧版本导出的错误敌人头像」。

    **为什么必须在这里做**：e5062 / e5072 这类错图是历史版本写进
    ``web/media/img/avatar`` 的**用户目录生成物**，程序升级不会覆盖它，
    只靠用户手动点「资源管理 → 补全」等于永远不修（2026-11-23 用户要求：
    更新程序后旧资源也要能自动修好）。``fix_enemy_avatars`` 本身是幂等的，
    按立绘指纹跳过已处理过的编号，所以放启动路径上很便宜。
    """
    try:
        sp = os.path.join(cdn_stages.STATE_DIR, "avatar_repair.json")
        sig = _avatar_dirs_sig()
        try:
            with open(sp, encoding="utf-8") as f:
                old = json.load(f)
        except Exception:                                      # noqa: BLE001
            old = {}
        if isinstance(old, dict) and old.get("rev") == AVATAR_REPAIR_REV \
                and old.get("sig") == sig:
            return
        idx = cdn_install.config_manifest_index()
        # 清单缺失时也要跑：立绘脸裁不依赖清单，能先补上就补上（删除逻辑会自己跳过）。
        fixed, removed = cdn_stages.fix_enemy_avatars(idx or {})
        # 映射口径也变了（rev 4 去掉 n####）：即使没有文件增删也要重建一次。
        cdn_stages.regen_avatarmap()
        if fixed or removed:
            # 头像文件变了 → 媒体索引、高清图覆盖层也要同步重建，否则新裁的 e5246
            # 会被 ESC.media.has() 判成"没有这张图"而不显示。
            try:
                cdn_stages.regen_mediaindex()
            except Exception:                              # noqa: BLE001
                pass
            try:
                media.rebuild_x2_overlay()
            except Exception:                              # noqa: BLE001
                pass
            cdn_install.invalidate_units()
        os.makedirs(os.path.dirname(sp), exist_ok=True)
        with open(sp, "w", encoding="utf-8") as f:
            json.dump({"rev": AVATAR_REPAIR_REV, "sig": sig,
                       "fixed": fixed, "removed": removed},
                      f, ensure_ascii=False)
        if fixed or removed:
            applog.info("头像来源校正：立绘裁 %d 张、清理 %d 张"
                        "（官方只有脸部/没头像的按立绘裁；其余保持无头像）"
                        % (fixed, removed), tag="boot")
    except Exception as e:                                     # noqa: BLE001
        applog.debug("头像来源校正跳过（不影响使用）：%s" % e, tag="boot")


#: 目录类数据（advindex / othereps）的修复修订号：改了取标题、漫画判定、分组规则就 +1。
#: rev 2（2026-11-24）：没有官方发表顺序的活动改为按相邻已知包号插值（原来是包号 +0.5）。
#: rev 3（2026-12-02）：序章按「从本部起始段到下一部起始段之前」归段（第1部 2 段 /
#: 第2部 1 段 / 第3部 2 段）；以前每条只记 1 段，播放器把 op 包 5 段全列在第1部里。
CATALOG_REPAIR_REV = 3


def _repair_catalog(job=None) -> None:
    """启动时校正「目录类数据」：``advindex.js``（标题 / 漫画标记 / 排序键）与
    ``othereps.js``（其他剧情的入口分组）。

    为什么要在这里做：这两个文件都是"装剧情时才写"的产物 ——
      · 老版本装过的剧情（或者那次 sync 崩了），条目会永远停在旧状态，用户看到的
        就是「活动剧情 第99话」「其他剧情 第80话」这种没名字/没归类的行；
      · 取材规则本身也会修（例如 2026-11-23 开始能从 ``_0`` 段与图片名里取标题、
        能认出漫画活动），修完必须让老用户重新生成一次。
    advindex 要读 200+ 个剧本（实测 1.3 秒），所以只在**修订号变了**或
    「本机剧情文件数 ≠ 目录条目数」时重建；othereps 很便宜（没有新包 0.3 秒返回）。
    """
    try:
        import glob as _glob
        st = os.path.join(cdn_stages.STATE_DIR, "catalog_repair.json")
        try:
            with open(st, encoding="utf-8") as f:
                old = json.load(f)
        except Exception:                                      # noqa: BLE001
            old = {}
        # **本机剧情文件**，不能把 advindex.js 自己算进去（glob "adv_*.js" 会匹配到它，
        # 一台没装剧情的机器于是永远显示"1 部本机剧情"）。
        files = [p for p in _glob.glob(os.path.join(cdn_stages.DATA, "adv_*.js"))
                 if os.path.basename(p) != "advindex.js"]
        try:
            idx = cdn_stages._read_js_list(
                os.path.join(cdn_stages.DATA, "advindex.js"))
        except Exception:                                      # noqa: BLE001
            idx = []
        need_adv = (not isinstance(old, dict)
                    or old.get("rev") != CATALOG_REPAIR_REV
                    or old.get("files") != len(files))
        if need_adv and files:
            n = cdn_stages.sync_advindex()
            applog.info("剧情目录已重建：%d 条（标题 / 漫画标记 / 排序键）" % n,
                        tag="boot")
        elif need_adv:
            # 一部剧情都没装：出厂 advindex 本身就是完整目录（233 条），重建只会
            # 原样合并回去、白花 1.5 秒并改一次 mtime（→ /api/dataver 报"数据变了"）。
            applog.debug("本机没有剧情文件，跳过剧情目录重建（出厂目录已完整）",
                         tag="boot")
        # 其他剧情分组：语义是"补齐没归类的包"，没有新东西时几乎零开销
        m = cdn_stages.sync_othereps()
        if m:
            applog.info("其他剧情分组：新归入 %d 话" % m, tag="boot")
        os.makedirs(os.path.dirname(st), exist_ok=True)
        with open(st, "w", encoding="utf-8") as f:
            json.dump({"rev": CATALOG_REPAIR_REV, "rows": len(idx),
                       "files": len(files)}, f, ensure_ascii=False)
    except Exception as e:                                     # noqa: BLE001
        applog.debug("剧情目录校正跳过（不影响使用）：%s" % e, tag="boot")


def serve(host: str = "127.0.0.1", port: int = 8000) -> int:
    paths.ensure_dirs()
    # data/imgmap.x2.js 被三个页面无条件加载，缺它每次开页面都 404（刷日志 +
    # 控制台噪声）。空覆盖层等价于"没有任何超分图"，这里补一个。
    try:
        if not os.path.exists(os.path.join(paths.DATA, "imgmap.x2.js")):
            media.rebuild_x2_overlay()
    except Exception:                                          # noqa: BLE001
        pass
    # 同理补空表：这几个索引被页面**无条件加载**，但只有用户做过对应操作才会生成
    #   sfxmap.js        装过公共素材的「音效」才有（视频导出还直接读它）
    #   imgmap.base.js   ｜做过「转 webp」才有
    # 缺文件就是每次开页面 404（刷日志），无控制台运行时还会因为 stderr=None
    # 把 404 变成 500。空表 = "没有任何覆盖层"，语义正确。
    for _name, _body in (("sfxmap.js", "window.__SFX={};"),
                         ("imgmap.base.js", "window.__IMGBASE={};")):
        try:
            _p = os.path.join(paths.DATA, _name)
            if not os.path.exists(_p):
                with open(_p, "w", encoding="utf-8") as _f:
                    _f.write(_body)
        except Exception:                                      # noqa: BLE001
            pass
    # 旧版本导出的错误敌人头像（别人脸 / 活动宣传图）在这里校正一次：
    # 用户目录里的生成物不会被程序升级覆盖，必须程序自己修（见函数注释）。
    # 两块校正都跑在 ``capture_stdio()`` 之前（那一步要等横幅和地址打印完），
    # 所以必须显式静音：里面的 ``print`` 会原样漏到启动窗口
    # （实测漏出来过一句「advindex.js：0 部本机剧情 + 保留目录 233 条」）。
    with applog.quiet_stdio("boot"):
        _repair_avatar_sources()
        # 剧情目录/其他分组：老用户装过的剧情要能自动补上标题、漫画标记与入口分组
        # （否则「活动剧情 第99话」「其他剧情 第80话」这种没有名字的行永远不会变）。
        _repair_catalog()
        # 旧版本把「本机剧本包 ctime」当实装日写进 char_meta（dEst = 每个用户重下
        # 那天，2026-11-25 用户报的三个 2020 年老角色都显示 2026/11/16）。
        # 这种值不可能对，启动时清成空；正确口径是源包文件的日期（dSrc），
        # 只在安装角色时查一次 CDN（Last-Modified），不在启动时联网。
        try:
            _n_dest = cdn_stages.repair_est_char_dates()
            if _n_dest:
                cdn_stages.regen_charmeta()
                applog.info("元数据：清掉 %d 个旧版「推定实装日」（那是本机下载时间，"
                            "不是实装日；Wiki 有真日期的重新同步即可）" % _n_dest,
                            tag="meta")
        except Exception as e:                                 # noqa: BLE001
            applog.debug("推定实装日清理跳过（不影响使用）：%s" % e, tag="boot")
        # 分享图的临时文件（"复制图片"时落到 userdata/share 再写进剪贴板）：
        # 用户要求下次启动清空，别越攒越多。清掉后上一次复制的图就粘不出来了。
        try:
            _n_share = clipfile.cleanup()
            if _n_share:
                applog.debug("分享临时图：清掉 %d 个" % _n_share, tag="share")
        except Exception as e:                                 # noqa: BLE001
            applog.debug("分享临时图清理跳过（不影响使用）：%s" % e, tag="share")
    # 本机媒体清单：每次启动按磁盘重扫头像/剧情横幅（两次 listdir，毫秒级）。
    # 前端只请求清单里有的图 —— 纯净包刚启动、官方新角色还没装素材时，
    # 那一行直接画首字色块，不再对不存在的图发请求刷 404。
    try:
        _mi = media.write_mediaindex()
        applog.debug("本机媒体清单：头像 %s 张 / 剧情横幅 %s 张"
                     % (_mi.get("avatar", 0), _mi.get("story", 0)), tag="boot")
    except Exception:                                          # noqa: BLE001
        pass
    handler = Handler
    try:
        httpd = _QuietServer((host, port), handler)
    except OSError as e:
        print(f"端口 {port} 不可用（{e}），换一个：python -m server -p 8012")
        return 1
    httpd.daemon_threads = True
    LAN_INFO["ip"] = _lan_ip()
    LAN_INFO["port"] = port
    # 公共素材统计（/api/cdn/public）第一次要读 500 多个 char_*.js 建索引，本机
    # 实测 2.2 秒、老硬盘上更久。前端要等它才肯发横幅/头像请求，用户看到的就是
    # "横幅十几秒才出来"。这里开服就先在后台算一遍，页面来问时直接命中缓存。
    try:
        def _warm():
            try:
                cdn_install.public_status()
            except Exception as e:                             # noqa: BLE001
                applog.debug("预热公共素材统计失败（不影响使用）：%s" % e, tag="boot")
        threading.Thread(target=_warm, daemon=True).start()
    except Exception:                                          # noqa: BLE001
        pass
    # 窗口里**只留这一块**（2026-11-17 用户要求：启动后的运行日志一律不打印到这里）。
    # 标题框由 tools/msg/banner.txt 打印，这里不再画第二条横线，避免看起来像起了两个服务。
    # 宿主地址不写 0.0.0.0（那是"监听所有网卡"的内部说法，写出来只会让人以为地址打不开）。
    print(f"  版本     v{paths.app_version()}")
    # 这两行是给「报错时想说明自己装在哪 / 用的是哪个解释器」用的（2026-11-18 要求）：
    # 便携版 python 可能是自带的 python\python.exe，也可能是系统装的，光看版本号分不清。
    print(f"  根目录   {paths.ROOT}")
    _pyver = sys.version.split()[0]
    print(f"  Python   {sys.executable}（{_pyver}）")
    print(f"  播放器   http://127.0.0.1:{port}/index.html")
    print(f"  控制台   http://127.0.0.1:{port}/setup.html")
    _lan = LAN_INFO.get("ip") or ""
    if _lan and not _lan.startswith("127."):
        print(f"  手机访问 http://{_lan}:{port}/setup.html")
    print(f"  运行日志 userdata\\logs\\app-{time.strftime('%Y%m%d')}.log")
    print("  关闭此窗口即停止服务（Ctrl+C）", flush=True)
    # 从这一行之后，窗口里不再出现任何运行日志（2026-11-17 用户要求）。
    # 这不是"顺手": Windows 控制台被选中/标记时会冻结所有 print，把下载与解包的
    # 主线程一起卡死 —— 实测「下载公共素材」因此卡在 818/3258 长达 6 分 20 秒，
    # 界面上还挂着历史平均速度。详见 log.capture_stdio 的注释。
    applog.capture_stdio()
    # 启动后按设置查一次更新（默认开；控制台「更新」页可关）。只查不装 ——
    # 结果只用于页面上挂提示条，装不装由用户点。关掉后这里零网络请求。
    # 这件事不进窗口：用户看到"后台查一次"只会以为程序在偷偷联网。
    try:
        if updater.auto_check():
            applog.info("启动检查：后台查一次是否有新版本（设置里可关闭）", tag="update")
    except Exception as e:                                     # noqa: BLE001
        applog.warn(f"启动检查没能启动（不影响使用）：{e}", tag="update")
    try:
        httpd.serve_forever(poll_interval=0.3)
    except KeyboardInterrupt:
        pass
    finally:
        httpd.server_close()
    return 0


#: **没有定时/轮询检查**。唯一的自动联网是"启动后查一次"（``updater.auto_check``），
#: 它由设置里的「每次启动检查更新」勾选框控制（**默认勾选**，可在控制台关掉）：
#: 只读一次 release 信息、只挂提示条，**不下载也不重启**。
#:
#: 除此之外所有对外请求都只发生在用户点过按钮之后：点「检查程序更新」→ 查一次；
#: 点「下载并应用」→ 下载。这个尺度别再放大（曾经加过"每 6 小时检查一次"被否掉）。


def _do_update(job, url: str) -> dict:
    if updater.is_final_version():
        raise RuntimeError("v%s 为最终版本，已停止更新" % updater.FINAL_VERSION)
    job.log("检查更新…")
    # 已经后台下载好的直接用：省掉二次下载，也让"点一下就重启"真的只要一秒
    ready = updater.pending_version()
    staging = updater.staging_dir()
    if ready and os.path.isdir(staging):
        job.log(f"使用已下载的 v{ready}，跳过下载")
    else:
        info = updater.check()
        if not url:
            url = info.get("url") or ""
        if not url:
            raise RuntimeError(info.get("error") or "没有可下载的更新包")
        try:
            staging = updater.stage(url, job)
        except updater.ManualDownload as e:
            # 不是错误，是兜底：把"去 GitHub 手动下载"的结构化信息交给前端渲染
            job.detail["manual"] = e.payload()
            job.log("自动下载失败，已切换到手动下载引导")
            raise
    job.log(f"已解压到暂存区：{staging}")
    res = updater.apply_update(staging, job)
    job.log("即将退出，更新器会自动覆盖文件并重启")
    threading.Timer(1.5, lambda: os._exit(0)).start()
    return res
