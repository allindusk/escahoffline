"""把分享图作为**文件**放进 Windows 剪贴板（CF_HDROP）—— 和资源管理器 Ctrl+C 一样。

为什么走这条路（2026-12-03 用户实测确认）
----------------------------------------
用户在资源管理器 Ctrl+C 一个 .webp 文件后，Win+V 和粘进 QQ 都是 webp —— 那是
**文件**进了剪贴板（CF_HDROP），不是"webp 位图"。这正是"复制出来是 webp"的唯一
可行路径：Windows 没有 webp 的位图剪贴板格式，写 CF_DIB/"PNG" 得到的是 PNG 图。

链路：页面把编好的 WebP 传给 ``POST /api/share/copy`` → 落到 ``userdata/share``
→ 这里设置剪贴板文件列表 → 用户粘贴到 QQ/微信/资源管理器得到的就是
``超昂大战_xxx_第1段.webp`` 这个文件本身。

生命周期（用户要求）
--------------------
* 每次复制只保留最新的几个文件（更早的随手删掉，剪贴板只可能指向最新的）；
* **程序下次启动时**把整个 ``userdata/share`` 清空 —— 临时文件不该越攒越多。
  副作用：重启后再粘贴上一次复制的图会失败（文件没了），这是预期行为。
"""

from __future__ import annotations

import os
import re
import time

from . import paths

#: 单张分享图的上限。1080p 的 WebP 也就几百 KB，24MB 足够松，同时挡住误传。
MAX_BYTES = 24 * 1024 * 1024

#: 保留几份（用户连续复制时旧文件还可能在剪贴板里，留一点余量）
KEEP_FILES = 3

_SAFE_RE = re.compile(r'[\\/:*?"<>|\r\n\t]+')


def dir_path() -> str:
    return paths.SHARE


# ---------------------------------------------------------------- 格式判定
def sniff_ext(blob: bytes) -> str:
    """按文件头判真实格式；认不出返回空串（不信任前端给的扩展名）。"""
    if len(blob) >= 12 and blob[:4] == b"RIFF" and blob[8:12] == b"WEBP":
        return ".webp"
    if blob[:8] == b"\x89PNG\r\n\x1a\n":
        return ".png"
    if blob[:3] == b"\xff\xd8\xff":
        return ".jpg"
    return ""


def safe_name(name: str, ext: str) -> str:
    """整理成安全的文件名：去掉路径与非法字符，扩展名以真实格式为准。"""
    base = (name or "").replace("\\", "/")
    base = base.rsplit("/", 1)[-1].strip()
    base = _SAFE_RE.sub("_", base).strip(" .")
    root = os.path.splitext(base)[0].strip(" .")
    if not root:
        root = "分享图_" + time.strftime("%Y%m%d_%H%M%S")
    return root[:80] + ext


def stage(blob: bytes, name: str = "") -> str:
    """把图片字节落到临时目录，返回落盘路径。"""
    if not blob:
        raise ValueError("没有收到图片数据")
    if len(blob) > MAX_BYTES:
        raise ValueError("图片太大（超过 %d MB）" % (MAX_BYTES // 1048576))
    ext = sniff_ext(blob)
    if not ext:
        raise ValueError("不是可识别的图片格式（只接受 webp / png / jpg）")
    d = dir_path()
    os.makedirs(d, exist_ok=True)
    path = os.path.join(d, safe_name(name, ext))
    tmp = path + ".part"
    with open(tmp, "wb") as f:
        f.write(blob)
    os.replace(tmp, path)          # 同目录原子替换：不会读到写了一半的图
    _prune(path)
    return path


def _prune(keep_path: str) -> None:
    """只留最新 KEEP_FILES 份；keep_path 自己一定留着。"""
    try:
        items = [e for e in os.scandir(dir_path()) if e.is_file()]
    except OSError:
        return
    items.sort(key=lambda e: e.stat().st_mtime, reverse=True)
    for e in items[KEEP_FILES:]:
        if os.path.abspath(e.path) == os.path.abspath(keep_path):
            continue
        try:
            os.remove(e.path)
        except OSError:
            pass


def cleanup() -> int:
    """启动时清空临时目录（返回删掉的个数）。"""
    n = 0
    try:
        with os.scandir(dir_path()) as it:
            for e in it:
                if not e.is_file():
                    continue
                try:
                    os.remove(e.path)
                    n += 1
                except OSError:
                    pass
    except OSError:
        return 0
    try:
        os.rmdir(dir_path())       # 空了就顺手把目录也去掉
    except OSError:
        pass
    return n


# ---------------------------------------------------------------- 剪贴板
def put_file(path: str) -> None:
    """把**一个文件**放进剪贴板（CF_HDROP）。非 Windows 直接报错，由调用方降级。"""
    if os.name != "nt":
        raise RuntimeError("只有 Windows 支持把文件放进剪贴板")
    full = os.path.abspath(path)
    if not os.path.isfile(full):
        raise RuntimeError("文件不存在：" + full)
    _set_cf_hdrop(full)


def _set_cf_hdrop(full_path: str) -> None:
    """ctypes 直接写 CF_HDROP。

    与资源管理器 Ctrl+C 同一种表示：粘贴方拿到的是"文件"，所以 .webp、.png
    都保持原样，不会被转成位图。
    """
    import ctypes
    from ctypes import wintypes

    CF_HDROP = 15
    GMEM_MOVEABLE = 0x0002

    class DROPFILES(ctypes.Structure):
        _fields_ = [("pFiles", wintypes.DWORD),
                    ("pt", wintypes.POINT),
                    ("fNC", wintypes.BOOL),
                    ("fWide", wintypes.BOOL)]

    user32 = ctypes.WinDLL("user32", use_last_error=True)
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)

    # 64 位下句柄必须按指针声明，否则默认 c_int 返回值会被截断成垃圾地址
    kernel32.GlobalAlloc.argtypes = [wintypes.UINT, ctypes.c_size_t]
    kernel32.GlobalAlloc.restype = wintypes.HGLOBAL
    kernel32.GlobalLock.argtypes = [wintypes.HGLOBAL]
    kernel32.GlobalLock.restype = ctypes.c_void_p
    kernel32.GlobalUnlock.argtypes = [wintypes.HGLOBAL]
    kernel32.GlobalUnlock.restype = wintypes.BOOL
    kernel32.GlobalFree.argtypes = [wintypes.HGLOBAL]
    kernel32.GlobalFree.restype = wintypes.HGLOBAL
    user32.OpenClipboard.argtypes = [wintypes.HWND]
    user32.OpenClipboard.restype = wintypes.BOOL
    user32.EmptyClipboard.restype = wintypes.BOOL
    user32.SetClipboardData.argtypes = [wintypes.UINT, wintypes.HANDLE]
    user32.SetClipboardData.restype = wintypes.HANDLE
    user32.CloseClipboard.restype = wintypes.BOOL

    head = DROPFILES()
    head.pFiles = ctypes.sizeof(DROPFILES)
    head.fNC = False
    head.fWide = True               # 文件名用 UTF-16LE（否则中文路径会乱码）
    buf = bytes(head) + (full_path + "\x00\x00").encode("utf-16-le")

    h = kernel32.GlobalAlloc(GMEM_MOVEABLE, len(buf))
    if not h:
        raise RuntimeError("申请剪贴板内存失败")
    owned = True
    try:
        p = kernel32.GlobalLock(h)
        if not p:
            raise RuntimeError("锁定剪贴板内存失败")
        try:
            ctypes.memmove(p, buf, len(buf))
        finally:
            kernel32.GlobalUnlock(h)
        # 剪贴板可能正被别的程序占着（截屏工具、输入法面板），重试一小会儿
        opened = False
        for _ in range(20):
            if user32.OpenClipboard(None):
                opened = True
                break
            time.sleep(0.05)
        if not opened:
            raise RuntimeError("剪贴板正被其它程序占用，稍后再试")
        try:
            user32.EmptyClipboard()
            if not user32.SetClipboardData(CF_HDROP, h):
                raise RuntimeError("写入剪贴板失败")
            owned = False          # 系统接管这块内存，不能再 GlobalFree
        finally:
            user32.CloseClipboard()
    finally:
        if owned:
            kernel32.GlobalFree(h)
