"""解包 → 格式转换 → 超分 → 应用（覆盖层）。

三个动作是解耦的（下载归 net/packs，这里只处理"已到本地的文件"）：

    extract()        解 zip 到站点根，可选顺手转 webp
    upscale()        对 4.4 GB 原图做超分，产出 media/img_x2（可中断续跑）
    apply_overlays() 把"本地实际文件路径"写成覆盖层 js，播放器据此取图

覆盖层为什么必要
----------------
出厂 ``imgmap.js`` 记录的是**原始文件名**（``x.png``/``x.jpg``）。一旦用户
把图转成 webp 或删掉原图，名字就变了。我们不修改出厂映射（它可被上游重新
生成），而是另写一层：

    data/imgmap.base.js  window.__IMGBASE  转码后的原图路径（覆盖 __IMGMAP）
    data/imgmap.x2.js    window.__IMGX2    超分图路径（优先级最高）

播放器取图顺序：``__IMGX2``（且用户开了超分）→ ``__IMGBASE`` → ``__IMGMAP``，
``<img onerror>`` 再逐级回退，任何一层缺失都只是画质降级，不会黑图。
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import time
import zipfile

from . import paths, proc

RASTER = (".png", ".jpg", ".jpeg", ".bmp")

#: kind 目录（与 imgmap.js 的段名一致）
IMG_KINDS = ("stand", "back", "cg", "standfull", "story", "avatar")


# ---------------------------------------------------------------- Pillow
def pillow():
    try:
        from PIL import Image, ImageFilter                # noqa: F401
        return Image, ImageFilter
    except ImportError:
        return None, None


def have_pillow() -> bool:
    return pillow()[0] is not None


# ---------------------------------------------------------------- 覆盖层
def _ovr_file(kind: str) -> str:
    return os.path.join(paths.DATA, f"imgmap.{kind}.js")


def load_overlay(kind: str) -> dict:
    p = _ovr_file(kind)
    if not os.path.exists(p):
        return {k: {} for k in IMG_KINDS}
    try:
        with open(p, encoding="utf-8-sig") as f:
            s = f.read()
        i = s.find("=")
        body = s[i + 1:].strip().rstrip(";")
        return json.loads(body) or {k: {} for k in IMG_KINDS}
    except Exception:                                            # noqa: BLE001
        return {k: {} for k in IMG_KINDS}


def save_overlay(kind: str, data: dict) -> None:
    p = _ovr_file(kind)
    for k in IMG_KINDS:
        data.setdefault(k, {})
    body = json.dumps(data, ensure_ascii=False, separators=(",", ":"))
    tmp = p + ".tmp"
    with open(tmp, "w", encoding="utf-8", newline="\n") as f:
        f.write(f"window.__IMG{kind.upper()}={body};\n")
    os.replace(tmp, p)


def overlay_path(kind: str, img_kind: str, key: str) -> str:
    return f"media/{'img_x2' if kind == 'x2' else 'img'}/{img_kind}/{key}"


# ---------------------------------------------------------------- 本机媒体清单
#: 前端据此决定"这张图要不要请求"。见 :func:`write_mediaindex`。
MEDIA_INDEX = os.path.join(paths.DATA, "mediaindex.js")

#: 清单收：头像（角色侧栏 / CG 页）、剧情横幅（侧栏每行第一眼）、
#: 全身立绘（角色行「补全立绘」是否显示）。普通立绘 / 背景 / CG 不在这里 ——
#: 它们的路径由 imgmap.js 给出，播放器按"这段剧情装没装"判定过。


def _stems(sub: str, base: str | None = None) -> set[str]:
    """``<base>/<sub>`` 下所有图片的**文件名主干**（不带扩展名）。"""
    d = os.path.join(base or paths.IMG, sub)
    try:
        names = os.listdir(d)
    except OSError:
        return set()
    out = set()
    for n in names:
        stem, ext = os.path.splitext(n)
        if stem and ext.lower() in (".png", ".webp", ".jpg", ".jpeg", ".avif"):
            out.add(stem)
    return out


def _profile_files() -> dict[str, list[str]]:
    """全身立绘：``角色 id -> [站点相对路径]``（原图优先，超分层补缺）。

    文件名是 ``stand_<5位id>_<姿态>.webp``；同一个角色 4–6 张。立绘页要按
    姿态逐张显示/翻页，所以这里连文件名一起登记，而不是只给 id 列表。
    """
    out: dict[str, list[str]] = {}
    seen: dict[str, set] = {}
    for sub, base in (("img", paths.IMG), ("img_x2", paths.IMG_X2)):
        d = os.path.join(base, "profile")
        try:
            names = sorted(os.listdir(d))
        except OSError:
            continue
        for n in names:
            stem, ext = os.path.splitext(n)
            if ext.lower() not in (".webp", ".png", ".jpg", ".jpeg"):
                continue
            m = re.match(r"^stand_(\d+)_[A-Za-z0-9]+$", stem)
            if not m:
                continue
            cid = str(int(m.group(1)))
            if stem in seen.get(cid, ()):        # img_x2 不覆盖原图
                continue
            seen.setdefault(cid, set()).add(stem)
            out.setdefault(cid, []).append(
                f"media/{sub}/profile/{n}")
    for cid in out:
        out[cid].sort(key=lambda p: os.path.basename(p).lower())
    return out


#: 参与素材指纹的目录（**必须等于**前端会拼 ``?v=<指纹>`` 的那一批）。
#:
#: 漏一个目录的后果很具体：那个目录里的图更新后 URL 不变，而
#: ``/media/?v=...`` 的响应是 ``immutable`` —— 浏览器会拿旧图**整整一年**
#: （2026-11-17 审计：cg / back / jacket / advfx / img_x2 全都不在原清单里，
#: 「提高CG画质」重做高清图后用户反而看不到新图）。
#: 所以：**新增任何会带 ?v 的图片目录，都要加到这里**。
MEDIA_STAMP_DIRS = (
    ("advfx", paths.IMG), ("avatar", paths.IMG), ("back", paths.IMG),
    ("cg", paths.IMG), ("jacket", paths.IMG), ("sd", paths.IMG),
    ("stand", paths.IMG), ("standfull", paths.IMG), ("story", paths.IMG),
    ("profile", paths.IMG),
    ("avatar", paths.IMG_X2), ("back", paths.IMG_X2), ("cg", paths.IMG_X2),
    ("stand", paths.IMG_X2), ("standfull", paths.IMG_X2),
    ("profile", paths.IMG_X2),
)


def media_stamp() -> str:
    """素材指纹：文件名 + 大小 + 修改时间 → 8 位十六进制。

    用途只有一个：给图片 URL 带上 ``?v=<指纹>``，这样浏览器可以**长期缓存**这些
    图（不再每次刷新都重新校验），而只要素材有任何增删改，指纹变化 → URL 变化 →
    自动取新图。以前是手工写死 ``IMG_VER='9'``，换素材必须有人记得改常量，
    否则用户看到的永远是旧图（2026-11-17 反馈"每次刷新重复加载横幅"）。

    代价：整棵树 stat 一遍实测 0.06 秒（4.3 万个文件），只在开机 / 导出后算。
    """
    h = hashlib.md5()
    for sub, base in MEDIA_STAMP_DIRS:
        d = os.path.join(base, sub)
        if not os.path.isdir(d):
            continue
        try:
            with os.scandir(d) as it:
                for entry in it:
                    try:
                        st = entry.stat()
                    except OSError:
                        continue
                    # 目录名一起进哈希：img/stand 与 img_x2/stand 不能互相抵消
                    h.update(("%s|%s|%s|%d|%d;" % (
                        os.path.basename(base), sub, entry.name,
                        st.st_size, st.st_mtime_ns)).encode("utf-8"))
        except OSError:
            continue
    return h.hexdigest()[:8]


#: ``published_ver()`` 的缓存：mediaindex.js 的 (size, mtime_ns) → 版本串。
_PUBLISHED_VER: dict = {"sig": None, "ver": ""}


def published_ver() -> str:
    """**当前已发布**的素材指纹（``data/mediaindex.js`` 里的 ``__MEDIA_VER``）。

    ``/media/`` 的 ``immutable`` 只发给"版本号与它一致"的请求（见 api 的
    ``_serve_media``）：这样旧地址（旧页面缓存下来的、手写的、别人拼的）一律
    走 ``no-cache`` 校验，不可能出现"内容变了还拿旧图一年"。
    只 stat 一个文件，文件没变就直接用缓存值。
    """
    try:
        st = os.stat(MEDIA_INDEX)
    except OSError:
        return ""
    sig = (st.st_size, st.st_mtime_ns)
    if _PUBLISHED_VER["sig"] == sig:
        return _PUBLISHED_VER["ver"]
    ver = ""
    try:
        with open(MEDIA_INDEX, encoding="utf-8") as f:
            head = f.readline()
        m = re.search(r'__MEDIA_VER\s*=\s*"([0-9a-fA-F]*)"', head or "")
        if m:
            ver = m.group(1)
    except OSError:
        ver = ""
    _PUBLISHED_VER["sig"] = sig
    _PUBLISHED_VER["ver"] = ver
    return ver


def write_mediaindex() -> dict:
    """把"本机磁盘上到底有哪些头像 / 剧情横幅"写成 ``data/mediaindex.js``。

    为什么需要它（2026-11-06 用户反馈「更新到 1.1.0 又开始在启动 cmd 里报 404」）
    ------------------------------------------------------------------
    图不随程序分发，``media/`` 里有什么只有磁盘知道。而前端以前是靠**猜**的：

      · ``avatarsReady()`` / ``bannersReady()`` 按"整层下载到 98% 就算齐"判定，
        官方一上新角色（1.0.9 的 char_416），384/385 = 99.7% 仍然算齐，
        于是对这个**唯一没有图**的角色照样发请求；
      · 映射里查不到时还会硬拼 ``<id>.png/.webp/.jpg`` 三个扩展名逐个试，
        等于一个角色白送 4 个必然失败的请求。

    结果就是"用户什么都没点，启动后 cmd 窗口先刷一串 404"——他当然以为程序坏了。
    打补丁（调阈值、加白名单）永远追不上官方上新，所以改成**把事实变成数据**：
    每次启动 / 每导出完一张图就重扫这两个目录，前端只请求"清单里有的"。

    只做两次 ``listdir``（几百个文件名），毫秒级，可以随便调。
    """
    # 头像要把**超分层**也算进来：用户做过「清理空间（删原图）」后只剩
    # media/img_x2/avatar/*.webp，只扫原图目录会让侧栏头像全变首字色块。
    avatars = _stems("avatar") | _stems("avatar", paths.IMG_X2)
    # 立绘按**组**登记：文件名是 stand_<编号>_<服装HEX>_<表情HEX>.webp，
    # 只登记"这一组在不在"（2602 条，约 40 KB），前端据此决定卡片要不要发请求。
    # 为什么不按单张登记：1.9 万条会把 mediaindex 从 8 KB 撑到 500 KB，
    # 而画廊一张卡片就是一个组 —— 组在则整组都在（同一次合成产物）。
    stand_groups = sorted({m.group(1) + "_" + m.group(2)
                           for m in (re.match(r"^stand_(\d+)_([0-9A-Fa-f]+)_[0-9A-Fa-f]+$", s)
                                     for s in _stems("stand"))
                           if m})
    # 全身立绘：文件名 stand_<5位id>_<姿态>.webp，每个角色 4–6 张。
    # profile 只登记"这个角色有没有"（补全按钮用），profileFiles 带文件名
    # （立绘页逐张显示/翻页用）；原图被「删除已超分的原图」清掉时只剩 img_x2，
    # 所以两层都扫。
    profile_files = _profile_files()
    profile_ids = sorted(profile_files)
    data = {"avatar": sorted(avatars), "story": sorted(_stems("story")),
            "stand": stand_groups, "profile": profile_ids,
            "profileFiles": profile_files,
            # SD 小人：文件名是 `<编号><动作>.webp`（如 1stand / 1attack2 / 10001victory），
            # 这里只登记"这个编号有没有"—— 立绘/SD 页据此决定卡片要不要发请求。
            # 动作后缀带数字（attack1 / attack2），所以不能写成 ``[a-z]+``：
            # 那样会把 2/3 的动作文件漏掉，SD 清单和"已安装"判定一起变少。
            "sd": sorted({m.group(1) for m in
                          (re.match(r"^(\d+)[a-z][a-z0-9]*$", s) for s in _stems("sd"))
                          if m})}
    body = json.dumps(data, ensure_ascii=False, separators=(",", ":"))
    # 指纹一起写出去：播放器给图片 URL 加 ?v=<它>，素材一变地址就变，
    # 浏览器可以长期缓存又不至于看到旧图（见 media_stamp）。
    try:
        ver = media_stamp()
    except Exception:                                          # noqa: BLE001
        ver = "9"
    try:
        os.makedirs(paths.DATA, exist_ok=True)
        tmp = MEDIA_INDEX + ".tmp"
        with open(tmp, "w", encoding="utf-8", newline="\n") as f:
            f.write('window.__MEDIA_VER="%s";\n' % ver)
            f.write("window.__MEDIA=" + body + ";\n")
        os.replace(tmp, MEDIA_INDEX)
    except OSError:
        # 写不进去只是"前端退回老的猜测逻辑"（多几个 404），不该影响启动
        return {"error": "无法写入 mediaindex.js"}
    return {"avatar": len(data["avatar"]), "story": len(data["story"]),
            "stand": len(data["stand"]), "profile": len(data["profile"]),
            "sd": len(data["sd"]), "ver": ver}


# ---------------------------------------------------------------- 解包
def _safe_join(root: str, name: str) -> str | None:
    """防 zip 路径穿越。返回 None 表示非法条目。"""
    name = name.replace("\\", "/")
    if name.startswith("/") or ".." in name.split("/"):
        return None
    dst = os.path.abspath(os.path.join(root, name.replace("/", os.sep)))
    if not dst.startswith(os.path.abspath(root) + os.sep):
        return None
    return dst


def _to_webp(src: str, quality: int = 88) -> str | None:
    """把单张图转成同名 .webp，成功后删掉原文件，返回新的站点相对路径。"""
    Image, _ = pillow()
    if Image is None:
        return None
    dst = os.path.splitext(src)[0] + ".webp"
    try:
        with Image.open(src) as im:
            im = im.convert("RGBA" if _has_alpha(im) else "RGB")
            im.save(dst, "WEBP", quality=quality, method=4)
        if os.path.abspath(dst) != os.path.abspath(src):
            os.remove(src)
        return dst
    except Exception:                                            # noqa: BLE001
        try:
            if os.path.exists(dst) and os.path.getsize(dst) == 0:
                os.remove(dst)
        except OSError:
            pass
        return None


def _has_alpha(im) -> bool:
    return im.mode in ("RGBA", "LA") or (
        im.mode == "P" and "transparency" in im.info)


def _rel_of(abs_path: str) -> str:
    return os.path.relpath(abs_path, paths.WEB).replace("\\", "/")


def extract(zip_path: str, job=None, convert: bool = False,
            quality: int = 88, overwrite: bool = True) -> dict:
    """解包到站点根。返回 {files, bytes, converted, failed}。"""
    stats = {"files": 0, "bytes": 0, "converted": 0, "failed": 0}
    with zipfile.ZipFile(zip_path) as z:
        infos = [i for i in z.infolist() if not i.is_dir()]
        if job is not None:
            # 计数通道按**文件数**走（以前塞的是字节总和，任务条上会说
            # 「已解包 0/734003 个」）；字节量留给 bytes_* 那一对字段。
            job.set_total(len(infos), "个")
            job.set_items(len(infos))
            job.bytes_total = float(sum(i.file_size for i in infos))
        base_map = {}
        for info in infos:
            if job is not None and job.cancelled:
                break
            dst = _safe_join(paths.WEB, info.filename)
            if dst is None:
                stats["failed"] += 1
                continue
            exists = os.path.exists(dst)
            if exists and not overwrite:
                if job is not None:
                    job.bytes_done += info.file_size
                    job.progress(add=1)
                continue
            os.makedirs(os.path.dirname(dst), exist_ok=True)
            try:
                with z.open(info) as src, open(dst, "wb") as out:
                    shutil.copyfileobj(src, out, 1024 * 256)
            except Exception:                                # noqa: BLE001
                stats["failed"] += 1
                continue
            stats["files"] += 1
            stats["bytes"] += info.file_size

            # 图像转码（只改 media/img 下的位图，不动 img_x2 与 ui 素材）
            rel = _rel_of(dst)
            if convert and rel.startswith("media/img/") and rel.lower().endswith(RASTER):
                new = _to_webp(dst, quality)
                if new:
                    stats["converted"] += 1
                    parts = _rel_of(new).split("/")
                    if len(parts) == 4:            # media/img/<kind>/<key>.webp
                        key = os.path.splitext(parts[3])[0]
                        base_map.setdefault(parts[2], {})[key] = _rel_of(new)
            if job is not None:
                job.bytes_done += info.file_size
                job.progress(add=1,
                             message=f"{stats['files']}/{len(infos)} 个文件")
        if base_map:
            ovr = load_overlay("base")
            for k, v in base_map.items():
                ovr.setdefault(k, {}).update(v)
            save_overlay("base", ovr)
    return stats


# ---------------------------------------------------------------- 超分
# 引擎固定为 **Real-CUGAN**（项目自带的 `_tools/realcugan`；全量包在
# `tools/realcugan/` 下）。参数与本地 `_manifest_analysis/_scripts/sr.py` 完全一致：
#   realcugan-ncnn-vulkan.exe -i <in> -o <out> -n 2 -s 2 -m models-se -f png -j 2:2:2
#   → Pillow 转 WebP（q95）
# 以前这里探测的是 realesrgan-ncnn-vulkan.exe —— 项目里根本没有那个引擎，
# 于是永远回落到"内置 Lanczos 插值"，看着自然不清晰。不要再用 Lanczos 顶替。
_CUGAN_EXE = "realcugan-ncnn-vulkan.exe"
_CUGAN_MODEL = "models-se"      # models-se / models-pro / models-nose
_CUGAN_DENOISE = 2              # -n：-1 保守 / 0 不降噪 / 1-3 降噪强度
_CUGAN_THREADS = "2:2:2"        # -j：load:proc:save
_CUGAN_LAST_ERR = ""


def find_engine() -> dict:
    """探测超分引擎（只认 Real-CUGAN）。

    → ``{'kind': 'cugan'|'none', 'path': exe, 'dir': 工作目录, 'note': 说明}``

    搜索顺序：``<程序根>/tools/realcugan``（发布包布局）、
    ``<项目根>/_tools/realcugan``（本地开发布局），两种都兼容套一层
    ``xxx-windows/`` 的解压结构。
    """
    for root in (paths.TOOLS, os.path.join(paths.ROOT, "_tools")):
        base = os.path.join(root, "realcugan")
        if not os.path.isdir(base):
            continue
        for dirpath, _dirs, files in os.walk(base):
            if _CUGAN_EXE in files:
                return {"kind": "cugan",
                        "path": os.path.join(dirpath, _CUGAN_EXE),
                        "dir": dirpath,
                        "note": f"Real-CUGAN（ncnn/Vulkan · {_CUGAN_MODEL}）"}
    return {"kind": "none", "path": "", "dir": "",
            "note": "缺少 Real-CUGAN 超分引擎：请把 realcugan-ncnn-vulkan 解压到 "
                    "tools/realcugan/ 下（全量包自带这一份）"}


def _upscale_one_cugan(exe: str, workdir: str, src: str, dst: str,
                       scale: int, denoise: int = _CUGAN_DENOISE) -> bool:
    """调 Real-CUGAN 放大一张图，再转 WebP（q95，与本地 sr.py 一致）。"""
    global _CUGAN_LAST_ERR
    os.makedirs(os.path.dirname(dst), exist_ok=True)
    tmp = os.path.splitext(dst)[0] + ".png"
    try:
        if os.path.exists(tmp):
            os.remove(tmp)
        cmd = [exe, "-i", src, "-o", tmp,
               "-n", str(int(denoise)), "-s", str(int(scale)),
               "-m", _CUGAN_MODEL, "-f", "png", "-j", _CUGAN_THREADS]
        # 走 proc.run：Windows 上给子进程加 CREATE_NO_WINDOW。
        # 这里以前是裸 subprocess.run —— 服务本身有控制台时子进程继承它、看不到窗口，
        # 但**没有控制台**的进程（更新器、被计划任务/无窗口方式拉起的服务）里
        # 每调一次 Real-CUGAN 就会弹一个黑窗（2026-12-13 与更新器闪窗同一类问题）。
        r = proc.run(cmd, cwd=workdir or None, capture_output=True,
                     timeout=900)
        if r.returncode != 0 or not os.path.exists(tmp):
            err = (r.stderr or b"").decode("utf-8", "replace").strip()
            _CUGAN_LAST_ERR = f"rc={r.returncode} {err[:300]}"
            return False
        Image, _ = pillow()
        if Image is None:
            os.replace(tmp, dst)
            return True
        with Image.open(tmp) as im:
            im = im.convert("RGBA" if _has_alpha(im) else "RGB")
            im.save(dst, "WEBP", quality=95, method=4)
        os.remove(tmp)
        _CUGAN_LAST_ERR = ""
        return True
    except Exception as e:                                       # noqa: BLE001
        _CUGAN_LAST_ERR = f"{type(e).__name__}: {e}"
        return False


def load_imgmap() -> dict:
    """出厂图片映射（原图路径）。"""
    try:
        with open(os.path.join(paths.DATA, "imgmap.js"), encoding="utf-8-sig") as f:
            s = f.read()
        return json.loads(s[s.find("=") + 1:].strip().rstrip(";"))
    except Exception:                                            # noqa: BLE001
        return {}


def src_rel_for(kind: str, key: str, imgmap: dict | None = None,
                base: dict | None = None) -> str | None:
    """某个图片 key 当前在磁盘上的真实路径（转码过的优先）。"""
    base = base if base is not None else load_overlay("base")
    imgmap = imgmap if imgmap is not None else load_imgmap()
    cand = (base.get(kind) or {}).get(key) or (imgmap.get(kind) or {}).get(key)
    return cand if cand and os.path.exists(paths.web_path(cand)) else None


def collect_upscale_targets(kinds=("stand", "back", "cg"),
                            only_missing: bool = True,
                            only: set | None = None) -> list[tuple]:
    """→ [(img_kind, key, 原图相对路径)]；已有超分的跳过。

    ``only`` 给了就只处理这些 ``(kind, key)`` —— "安装后顺手超分这部剧的图"
    用它，避免把全站几千张图都跑一遍。
    """
    base = load_overlay("base")
    x2 = load_overlay("x2")
    imgmap = load_imgmap()
    out = []
    for kind in kinds:
        for key in (imgmap.get(kind) or {}):
            if only is not None and (kind, key) not in only:
                continue
            if only_missing and key in (x2.get(kind) or {}):
                continue
            rel = src_rel_for(kind, key, imgmap, base)
            if rel:
                out.append((kind, key, rel))
    return out


# ---------------------------------------------------------------- 画质对比样例
#: 对比图固定 2 倍：界面上那句"右边是超分 2 倍"是写死的，
#: 跟着控制台里选的 3/4 倍走会把说明文字说错。
DEMO_SCALE = 2

#: 选中的那一对图 (unit, 段号, 背景键, 立绘键)。**只缓存"选谁"**，
#: 不缓存 ready —— 超分跑完后再问一次，同一个键就该立刻算成已就绪。
_DEMO_PICK = None


def _unit_parts(unit: str) -> list:
    """读 ``web/data/<unit>.js`` 的 parts（读不到就返回空列表）。"""
    p = os.path.join(paths.DATA, unit + ".js")
    try:
        with open(p, encoding="utf-8-sig") as f:
            s = f.read()
        return json.loads(s[s.find("=") + 1:].strip().rstrip(";")).get("parts") or []
    except Exception:                                            # noqa: BLE001
        return []


def _demo_one(kind: str, key: str, imgmap: dict, base: dict) -> dict:
    src = src_rel_for(kind, key, imgmap, base)
    x2 = overlay_path("x2", kind, key) + ".webp"
    return {"key": key, "src": src or "", "x2": x2,
            "ready": bool(src) and os.path.exists(paths.web_path(x2))}


#: 挑不到画面时给用户的话 + 按钮写什么。三种原因分开说，
#: 因为**用户要做的事不一样**：没装剧情要去装，删过原图要去补齐，别混成一句"没图"。
_DEMO_REASON = {
    "no_story": (
        "还没有可以对比的画面 —— 先在「剧情安装」里装一部角色剧情"
        "（对比用的是剧情里的背景 + 立绘），装完回来点「查看效果」。",
        "去「剧情安装」挑一部"),
    "no_original": (
        "剧情已经装了，但对比要用的原图被清理掉了（超分图不能当原图用）。"
        "到「剧情安装」把这部剧重新装一次，只补缺的文件，很快。",
        "去「剧情安装」补齐原图"),
    "no_pair": (
        "已装的剧情里没有「同一段既有背景又有立绘」的画面，换一部剧情再试试。",
        "去「剧情安装」换一部"),
}


def _demo_fail(reason: str) -> dict:
    text, go = _DEMO_REASON.get(reason, _DEMO_REASON["no_story"])
    # needInstall：前端据此把「去装一部剧情」按钮亮出来，并换成对应文案
    return {"ok": False, "needInstall": True, "reason": reason,
            "error": text, "goText": go}


def _pick_demo(base: dict, imgmap: dict):
    """挑一段"同一段剧情里既有背景又有立绘"的画面。

    → ``((unit, 段号, 背景键, 立绘键) | None, 原因)``
    原因用于告诉用户"为什么没得比"（见 ``_DEMO_REASON``），三种：
      ``no_story``    一个角色剧情都没装
      ``no_original`` 剧情装了，但那段画面的**原图**不在磁盘上（删过原图）
      ``no_pair``     这些剧情里没有"同时有背景和立绘"的段落

    为什么要按段落挑：随便拿一张背景 + 一张立绘拼在一起，人可能站在别人的房间里
    或者干脆对环境不对，看着像 P 的。同一段落里的组合本来就是同框的。
    再优先选"立绘编号和角色编号一致"的那部（char_121 → stand_0121_*），
    避免出现"这房间站了个不相干的人"。
    """
    try:
        units = [fn[:-3] for fn in sorted(os.listdir(paths.DATA))
                 if fn.startswith("char_") and fn.endswith(".js")]
    except OSError:
        return None, "no_story"
    if not units:
        return None, "no_story"
    fallback = None
    saw_pair = False            # 有没有"键齐全"的段落（只看键，不看文件在不在）
    for unit in units:
        num = unit.rsplit("_", 1)[-1].lstrip("0")
        for pi, part in enumerate(_unit_parts(unit)):
            bkeys = list(part.get("back") or [])
            skeys = [k for k in (part.get("stand") or [])
                     if not k.lower().endswith("_base")]
            if not bkeys or not skeys:
                continue
            saw_pair = True
            backs = [k for k in bkeys if src_rel_for("back", k, imgmap, base)]
            stands = [k for k in skeys if src_rel_for("stand", k, imgmap, base)]
            if not backs or not stands:
                continue
            same = None
            for s in stands:
                seg = s.split("_")
                if len(seg) > 1 and seg[1].lstrip("0") == num:
                    same = s
                    break
            if same:
                return (unit, pi + 1, backs[0], same), ""
            if fallback is None:
                fallback = (unit, pi + 1, backs[0], stands[0])
    if fallback:
        return fallback, ""
    return None, ("no_original" if saw_pair else "no_pair")


def demo_scene(force: bool = False) -> dict:
    """「画质对比图」用的那一个画面 —— 背景 + 立绘，各带原图与超分图地址。

    ``{'ok': True, 'back': {...}, 'stand': {...}, 'ready': bool, 'scale': 2}``
    未就绪时前端先把这个 job 跑完再打开；已就绪就直接显示，不再重跑。

    用户可能在「设置 / 清理空间」里删过图，所以这里**每次调用都按磁盘实际情况
    重算**：超分图没了 → ready=False（前端自动重做）；原图没了 → 重新挑一对，
    挑不到就返回带原因的错误，让前端给出对应的下一步。
    """
    global _DEMO_PICK
    base = load_overlay("base")
    imgmap = load_imgmap()
    if force or not _DEMO_PICK:
        _DEMO_PICK, reason = _pick_demo(base, imgmap)
        if not _DEMO_PICK:
            return _demo_fail(reason)
    unit, part_no, bkey, skey = _DEMO_PICK
    back = _demo_one("back", bkey, imgmap, base)
    stand = _demo_one("stand", skey, imgmap, base)
    if not back["src"] or not stand["src"]:
        # 缓存的这一对没原图了（清理空间删过原图 / 卸载过剧情）→ 重新挑一次再答
        _DEMO_PICK = None
        if not force:
            return demo_scene(force=True)
        return _demo_fail("no_original")
    return {"ok": True, "unit": unit, "part": part_no, "scale": DEMO_SCALE,
            "back": back, "stand": stand,
            "ready": back["ready"] and stand["ready"]}


#: unit → (mtime, {(kind, key)})。一次超分可能带上几部剧情，没必要
#: 每次都重读 200 KB 的剧本；重装会改 mtime，缓存自动失效。
_UNIT_KEYS: dict = {}


def unit_image_keys(unit: str) -> set:
    """某部**已装**剧情引用到的图片键 → ``{(kind, key)}``。

    依据是 ``web/data/<unit>.js``（播放器用的那份剧本）里每一段的
    ``stand`` / ``back`` / ``cg`` 数组 —— 与 imgmap 的 key 同源，
    所以"只超分这部剧的图"不用再解析一遍资源包。
    """
    key = str(unit or "")
    if not (key.startswith("char_") or key.startswith("adv_")):
        return set()
    p = os.path.join(paths.DATA, key + ".js")
    try:
        mtime = os.path.getmtime(p)
    except OSError:
        return set()
    hit = _UNIT_KEYS.get(key)
    if hit and hit[0] == mtime:
        return hit[1]
    out: set = set()
    try:
        with open(p, encoding="utf-8-sig") as f:
            s = f.read()
        data = json.loads(s[s.find("=") + 1:].strip().rstrip(";"))
        for part in data.get("parts") or []:
            for kind in ("stand", "back", "cg"):
                for k in part.get(kind) or []:
                    out.add((kind, k))
    except Exception:                                          # noqa: BLE001
        out = set()
    _UNIT_KEYS[key] = (mtime, out)
    return out


def units_image_keys(units) -> set:
    """若干部剧情的图片键并集（前端勾了"只处理这几部"时用）。"""
    out: set = set()
    for u in units or ():
        out |= unit_image_keys(u)
    return out


def _human_sec(s: float) -> str:
    s = int(round(s))
    if s < 60:
        return f"{s} 秒"
    m, sec = divmod(s, 60)
    if m < 60:
        return f"{m} 分 {sec} 秒"
    h, m = divmod(m, 60)
    return f"{h} 小时 {m} 分"


def _per_image_sec(mp: float, engine: str, scale: int = 2) -> float:
    """单张耗时估算（秒）。**按输出像素算，不是原图像素**。

    这点很关键：1280×720 放大 2 倍 → 2560×1440（面积 ×4），放大 4 倍 → ×16。
    如果只按原图算，选 4 倍时预估会和 2 倍一模一样（实际慢 4 倍）。

    系数来自实测：Real-CUGAN（AMD 780M 核显，models-se/-n 2/-s 2）
    把 0.92 MP 放大到 3.7 MP 用 **3.0 秒**（含 PNG 中转与 WebP 写盘）。
    以前这里写的是插值算法的系数（0.25/MP），会把 3 小时说成半小时，
    等于骗人 —— 宁可估高一点。
    """
    out_mp = max(0.01, mp * (scale ** 2))
    return 0.85 * out_mp + 0.5


def upscale_plan(kinds=("stand", "back", "cg"),
                 scale: int = 2, units=None) -> dict:
    """超分前的预估：多少张、单张多大、要多久。

    为什么需要：超分是最容易让用户后悔的操作（几分钟、CPU 满载）。
    光写"很慢"没有说服力，得给出"这次 87 张、原图 1280×720、
    放大后 2560×1440、预计 2 分 10 秒"，用户才好决定。

    ``units`` 给了就只统计这几部剧情引用到的图（控制台③的"先选范围"）。
    """
    only = units_image_keys(units) if units else None
    targets = collect_upscale_targets(tuple(kinds), only=only)
    by: dict[str, int] = {}
    for kind, _key, _rel in targets:
        by[kind] = by.get(kind, 0) + 1

    eng = find_engine()
    mode = eng["kind"]

    sample = None
    if targets:
        _k, _key, rel = targets[0]
        try:
            Image, _ = pillow()
            with Image.open(paths.web_path(rel)) as im:
                w, h = im.size
            sample = {"w": w, "h": h,
                      "outW": int(w * scale), "outH": int(h * scale),
                      "mp": round(w * h / 1e6, 2)}
        except Exception:                                      # noqa: BLE001
            sample = None

    # 逐类取样本：立绘多是 300×628 这种小图，背景/CG 是 1280×720 ——
    # 只拿第一张当样本，既会把尺寸说错（用户会以为所有图都是 300×628），
    # 也会让 ETA 差几倍（说过"半小时"结果跑 3 小时）。
    def _first_size(kind: str):
        try:
            Image, _ = pillow()
        except Exception:                                      # noqa: BLE001
            return None
        for k, _key, rel in targets:
            if k != kind:
                continue
            try:
                with Image.open(paths.web_path(rel)) as im:
                    return im.width, im.height
            except Exception:                                  # noqa: BLE001
                continue
        return None

    by_kind_size: dict = {}
    sum_out_mp = 0.0
    for kind, cnt in by.items():
        wh = _first_size(kind)
        if not wh:
            continue
        w, h = wh
        by_kind_size[kind] = {"n": cnt, "w": w, "h": h,
                              "outW": int(w * scale), "outH": int(h * scale)}
        sum_out_mp += cnt * (w * h / 1e6) * (scale ** 2)
    total = len(targets)
    # 总耗时 = 像素项 + 每张固定开销
    eta = 0.85 * sum_out_mp + 0.5 * total
    per = (eta / total) if total else 0.0

    # total==0 有两种截然不同的原因，不能都说成"都已做过"：
    #   ① 一张原图都没有（刚装好程序、还没装剧情）
    #   ② 有原图，但全部超分过了
    # 以前一律返回"没有需要超分的图（都已做过）"，全新安装时会让用户
    # 以为程序搞错了 —— 明明什么都没做过。
    if total == 0:
        all_n = len(collect_upscale_targets(tuple(kinds), only_missing=False,
                                           only=only))
        if only is not None and not only:
            hint = ("所选剧情没有可超分的图 —— 它们可能还没装，"
                    "或者引用的图都已经超分过了")
        else:
            hint = ("还没有图片可超分 —— 先去「剧情安装」装一部剧情"
                    if all_n == 0 else f"没有需要超分的图（{all_n} 张都已做过）")
    else:
        hint = ""

    return {
        "total": total,
        "byKind": by,
        "scale": scale,
        "engine": mode,
        "engineNote": eng.get("note", ""),
        "sample": sample,
        "byKindSize": by_kind_size,
        "perImageSec": round(per, 2),
        "etaSec": round(eta, 1),
        "etaText": _human_sec(eta),
        "hint": hint,
    }


def upscale(job, kinds=("stand", "back", "cg"), scale: int = 2,
            engine: str = "cugan", limit: int = 0,
            only: set | None = None, units=None) -> dict:
    """批量超分，逐张写覆盖层（中断也能续跑）。

    ``engine`` 参数只为兼容旧调用保留 —— 现在**只有 Real-CUGAN 一种引擎**，
    没有引擎就直接报错，不再用 Lanczos 插值顶替（那只是像素变多、不增细节）。
    ``units`` 给了就只处理这几部剧情引用到的图。
    """
    eng = find_engine()
    if eng["kind"] == "none":
        raise RuntimeError(eng["note"])
    mode = eng["kind"]

    if units and only is None:
        only = units_image_keys(units)
    targets = collect_upscale_targets(kinds, only=only)
    if limit:
        targets = targets[:limit]
    extra = f"（仅所选 {len(units)} 部剧情）" if units else ""
    return _run_upscale(job, eng, targets, scale, extra)


def _run_upscale(job, eng: dict, pairs, scale: int, extra: str = "") -> dict:
    """逐张超分 ``(img_kind, key, 原图相对路径)``，成功的写回 x2 覆盖层。

    ``upscale()``（批量）和 ``upscale_pairs()``（画质对比图只跑一两张）共用这一段，
    避免"只跑两张"另写一份、把落盘路径和覆盖层写坏。
    """
    pairs = list(pairs)
    if not pairs:
        return {"done": 0, "failed": 0, "skipped": 0, "note": "没有需要超分的图"}

    job.set_total(len(pairs), "张")
    job.set_items(len(pairs))
    job.log(f"引擎：{eng['note']}；共 {len(pairs)} 张{extra}")
    x2 = load_overlay("x2")
    ok = fail = 0
    t0 = time.time()
    for kind, key, rel in pairs:
        if job.cancelled:
            break
        src = paths.web_path(rel)
        # 注意：imgmap 的 key 是**不带扩展名**的 stem，但落盘与映射的值必须带
        # `.webp` —— 以前这里漏了扩展名，产出 `img_x2/stand/<key>` 这种无后缀
        # 文件，重建覆盖层时被"扩展名不认识"整批跳过，页面/导出永远拿不到超分图。
        dst_rel = overlay_path("x2", kind, key) + ".webp"
        dst = paths.web_path(dst_rel)
        good = _upscale_one_cugan(eng["path"], eng.get("dir") or "",
                                  src, dst, scale)
        if good:
            ok += 1
            x2.setdefault(kind, {})[key] = dst_rel
            if ok % 25 == 0:               # 每 25 张落一次盘，崩溃不至于全丢
                save_overlay("x2", x2)
        else:
            fail += 1
            if fail == 1:
                # 引擎可能因为「缺模型 / 没有 Vulkan / 参数不合法」整批失败，
                # 必须把原因写进日志，否则用户只看到"全部失败"。
                job.log("  超分失败示例：" + (_CUGAN_LAST_ERR[:300] or "（无输出）"))
        sp = (ok + fail) / max(0.001, time.time() - t0)
        job.progress(add=1, message=f"超分 {ok + fail}/{len(pairs)}"
                                   f"（{sp:.1f} 张/秒，失败 {fail}）")
    save_overlay("x2", x2)
    return {"done": ok, "failed": fail, "skipped": 0}


def stand_x2_pairs(groups) -> list[tuple]:
    """把「立绘组 key（``编号_服装``）」展开成重做超分用的 pairs。

    格式与 :func:`_run_upscale` 一致：``(kind, key, 原图相对路径)``；
    原图取本机实际存在的那份（转过 webp 的优先）。
    """
    pres = tuple("stand_" + g + "_" for g in (groups or []))
    if not pres:
        return []
    stems = [s for s in _stems("stand") if s.startswith(pres)]
    out = []
    for stem in sorted(stems):
        rel = src_rel_for("stand", stem)
        if rel:
            out.append(("stand", stem, rel))
    return out


def drop_stand_x2(groups) -> int:
    """删掉这几组立绘的高清图并从 ``imgmap.x2.js`` 移除条目（引擎不可用时的退路）。

    删文件 + 去条目后页面会回落到**修复后的原图** ——「显示正确但没那么清晰」
    好过「显示错误的旧高清图」。
    """
    x2 = load_overlay("x2")
    st = x2.setdefault("stand", {})
    pres = tuple("stand_" + g + "_" for g in (groups or []))
    n = 0
    for k in [k for k in list(st) if k.startswith(pres)]:
        p = paths.web_path(st.pop(k))
        try:
            if os.path.exists(p):
                os.remove(p)
                n += 1
        except OSError:
            pass
    save_overlay("x2", x2)
    return n


def upscale_pairs(job, pairs, scale: int = DEMO_SCALE) -> dict:
    """只超分指定的几张图（画质对比图用）。

    只看个对比不该让用户把几千张图全跑一遍 —— 这两张做完就有得看了。
    """
    eng = find_engine()
    if eng["kind"] == "none":
        raise RuntimeError(eng["note"])
    return _run_upscale(job, eng, pairs, scale)


# ---------------------------------------------------------------- 批量转码
def convert_existing(job, quality: int = 88,
                     kinds=("stand", "back", "cg")) -> dict:
    """把磁盘上已有的 PNG/JPG 原图批量转成 WebP（跳过已经是 webp 的）。"""
    Image, _ = pillow()
    if Image is None:
        raise RuntimeError("缺少 Pillow，无法转码：pip install pillow")
    imgmap = load_imgmap()
    base = load_overlay("base")
    targets = []
    for kind in kinds:
        for key in (imgmap.get(kind) or {}):
            cur = (base.get(kind) or {}).get(key) or imgmap[kind][key]
            if cur.lower().endswith(".webp"):
                continue
            p = paths.web_path(cur)
            if os.path.exists(p):
                targets.append((kind, key, p))
    if not targets:
        return {"done": 0, "failed": 0, "note": "没有需要转码的图"}
    job.set_total(len(targets), "张")
    job.set_items(len(targets))
    buf: dict = {}
    ok = fail = 0
    saved = 0
    t0 = time.time()
    for kind, key, p in targets:
        if job.cancelled:
            break
        try:
            before = os.path.getsize(p)
        except OSError:
            before = 0
        new = _to_webp(p, quality)
        if new:
            ok += 1
            buf.setdefault(kind, {})[key] = _rel_of(new)
            try:
                saved += max(0, before - os.path.getsize(new))
            except OSError:
                pass
            if ok % 50 == 0:                # 增量落盘
                ovr = load_overlay("base")
                for k, v in buf.items():
                    ovr.setdefault(k, {}).update(v)
                save_overlay("base", ovr)
        else:
            fail += 1
        job.progress(add=1, message=f"转码 {ok + fail}/{len(targets)}"
                                   f"（已省 {saved / 1024 / 1024:.1f} MB，"
                                   f"{(ok + fail) / max(0.001, time.time() - t0):.1f} 张/秒）")
    ovr = load_overlay("base")
    for k, v in buf.items():
        ovr.setdefault(k, {}).update(v)
    save_overlay("base", ovr)
    return {"done": ok, "failed": fail, "saved": saved}


# ---------------------------------------------------------------- 清理
def delete_originals(job=None, kinds=("stand", "back", "cg")) -> dict:
    """删除已被超分覆盖的原图（安全：只删 x2 层已有对应项的文件）。"""
    x2 = load_overlay("x2")
    base = load_overlay("base")
    imgmap = load_imgmap()
    victims = []
    for kind in kinds:
        for key, x2rel in (x2.get(kind) or {}).items():
            if not os.path.exists(paths.web_path(x2rel)):
                continue                    # 超分文件没了就别删原图
            orig = src_rel_for(kind, key, imgmap, base)
            if not orig:
                continue
            victims.append(paths.web_path(orig))
    freed = 0
    if job is not None:
        job.set_total(len(victims), "个")
    for p in victims:
        if job is not None and job.cancelled:
            break
        try:
            freed += os.path.getsize(p)
            os.remove(p)
        except OSError:
            pass
        if job is not None:
            job.progress(add=1)
    return {"deleted": len(victims), "freed": freed}


_STATS_CACHE = {"at": 0.0, "data": None}
_STATS_TTL = 30.0


def invalidate_stats() -> None:
    """清统计缓存。清理动作（删原图/删超分图）之后必须调用，
    否则页面还会显示删除前的占用数字。"""
    _STATS_CACHE.update(at=0.0, data=None)


def _walk_size(root: str) -> tuple[int, int]:
    """→ (文件数, 字节数)。

    media 下有 24 万个文件，Windows 上逐次 stat 要 1–2 秒，
    所以调用方一律走缓存；这里用 scandir 而不是 walk + getsize，
    少一次路径拼接与一次额外的 stat 系统调用。
    """
    n = b = 0
    stack = [root]
    while stack:
        d = stack.pop()
        try:
            it = os.scandir(d)
        except OSError:
            continue
        with it:
            for e in it:
                try:
                    if e.is_dir(follow_symlinks=False):
                        stack.append(e.path)
                    elif e.is_file(follow_symlinks=False):
                        b += e.stat(follow_symlinks=False).st_size
                        n += 1
                except OSError:
                    pass
    return n, b


def img_stats(force: bool = False) -> dict:
    """磁盘占用统计（给设置页显示）。带 30 秒缓存 —— 遍历 24 万文件太贵。"""
    import time
    if not force and _STATS_CACHE["data"] is not None \
            and time.time() - _STATS_CACHE["at"] < _STATS_TTL:
        return _STATS_CACHE["data"]
    out = {}
    for name, p in (("img", paths.IMG), ("img_x2", paths.IMG_X2),
                    ("audio", paths.AUDIO)):
        n, b = _walk_size(p)
        out[name] = {"files": n, "bytes": b}
    out["free"] = paths.disk_free()
    out["at"] = time.strftime("%H:%M:%S")
    # 「磁盘文件数」和「待超分张数」是两个口径，页面必须能解释差异：
    #   img/  = 解出来的**所有**图片（含没人引用的立绘、剧情插图、头像…）
    #   待超分 = 只算 imgmap 里登记过的 stand/back/cg
    try:
        im, x2 = load_imgmap(), load_overlay("x2")
        per, tot, done = {}, 0, 0
        for k in ("stand", "back", "cg"):
            keys = im.get(k) or {}
            have = x2.get(k) or {}
            d = len([x for x in keys if x in have])
            per[k] = {"total": len(keys), "done": d}
            tot += len(keys)
            done += d
        out["upscalable"] = {"total": tot, "done": done,
                             "left": tot - done, "byKind": per}
        # 各类目录的实际文件数，用来解释"其余那些是什么"
        out["byKindFiles"] = {}
        for k in ("stand", "back", "cg", "avatar", "standfull", "story"):
            n, _b = _walk_size(os.path.join(paths.IMG, k))
            out["byKindFiles"][k] = n
    except Exception:                                          # noqa: BLE001
        pass
    _STATS_CACHE.update(at=time.time(), data=out)
    return out


def reset_overlay(kind: str) -> bool:
    p = _ovr_file(kind)
    if os.path.exists(p):
        os.remove(p)
        return True
    return False


def rebuild_x2_overlay(job=None) -> dict:
    """按磁盘实际存在的 img_x2 文件重建 __IMGX2（比 state 更可信）。

    顺带自愈历史 bug：早期 ``upscale()`` 落盘时漏了扩展名，产出
    ``img_x2/stand/<key>`` 这种无后缀文件；这里把它们补成 ``.webp``，
    否则重建时会因"扩展名不认识"整批跳过（页面和导出都拿不到超分图）。
    """
    data = {k: {} for k in IMG_KINDS}
    n = fixed = 0
    for kind in IMG_KINDS:
        d = os.path.join(paths.IMG_X2, kind)
        if not os.path.isdir(d):
            continue
        for name in os.listdir(d):
            stem, ext = os.path.splitext(name)
            if not ext:
                # 历史无后缀文件：内容其实是 webp，补上扩展名
                try:
                    os.replace(os.path.join(d, name),
                               os.path.join(d, name + ".webp"))
                    name, ext = name + ".webp", ".webp"
                    fixed += 1
                except OSError:
                    continue
            if ext.lower() not in (".webp", ".png", ".jpg"):
                continue
            # 映射的**值**要带扩展名（key 仍是 stem，和 imgmap 对齐）
            data[kind][stem] = overlay_path("x2", kind, stem) + ext.lower()
            n += 1
    save_overlay("x2", data)
    if job is not None:
        # 用页面上的说法（"高清图 / 登记"），别在这里冒出"覆盖层"这种内部词：
        # 任务条和操作记录里的这句话会直接被用户看到。
        msg = f"已登记 {n} 张高清图"
        if fixed:
            msg += f"（另外整理好 {fixed} 个旧文件）"
        job.log(msg)
    return {"count": n, "fixed": fixed}
