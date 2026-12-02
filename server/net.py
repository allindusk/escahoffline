"""多线程分段下载（断点续传 / 重试 / 取消 / 限速观测）。

为什么不用第三方库
------------------
项目要"下载便携包即用"，不能要求用户装 pip 包。标准库 ``urllib`` 足够：
我们只需要 Range 请求 + 自己拼段。

分段策略
--------
1. 先发 ``Range: bytes=0-0`` 探测总长度与是否支持 Range
2. 不支持 Range / 文件小于 4 MB / 线程数 1 → 单线程整块下载（最稳）
3. 否则按线程数切成等长段，各线程独立 Range 请求，seek+write 到同一个
   ``.part`` 文件（写入用一把锁，段之间不重叠所以不会互相覆盖）
4. 断点续传靠 ``.part.json`` 记录每段已完成字节；中断后重跑从断点继续

注意：服务器必须真的支持 Range，很多网盘直链是支持的；如果实测返回 200
（整块），会自动退化成单线程，不会写出错位的文件。
"""

from __future__ import annotations

import json
import os
import re
import socket
import ssl
import threading
import time
import urllib.error
import urllib.request

UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/124.0 Safari/537.36")
CHUNK = 256 * 1024
MIN_SEG_BYTES = 4 * 1024 * 1024       # 小于这个就不分段了，收益不如风险大


class DownloadError(RuntimeError):
    pass


# ---------------------------------------------------------------- TLS 信任
#: 随包分发的 Mozilla 信任根（``server/cacert.pem``，约 200 KB）。
#: **不要删**：官方 CDN 2026-11-24 换了新证书，链路要由 GlobalSign Root R46
#: 收尾；有些机器上系统证书库里没有这个根（关掉「根证书自动更新」的精简版
#: Windows、长期不更新的机器），或者长驻进程里的证书库快照是旧的，这时 OpenSSL
#: 只会报 ``CERTIFICATE_VERIFY_FAILED: unable to get local issuer certificate``，
#: 表现就是「昨天还能更新清单，今天全部失败，重启程序又好了」。
#: 这里把系统证书库和这份文件**一起**加载：系统里没有的根由文件补齐。
#: 更新方式：``curl -o server/cacert.pem https://curl.se/ca/cacert.pem``。
CA_BUNDLE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "cacert.pem")

_trust_lock = threading.Lock()
_opener = None


class TrustError(DownloadError):
    """HTTPS 证书校验失败（重试也没用，不是网络抖动）。"""


def _ssl_context() -> ssl.SSLContext:
    ctx = ssl.create_default_context()
    if os.path.isfile(CA_BUNDLE):
        try:
            ctx.load_verify_locations(cafile=CA_BUNDLE)
        except (ssl.SSLError, OSError):
            pass
    return ctx


def build_opener() -> urllib.request.OpenerDirector:
    """默认 ProxyHandler 仍生效（环境变量里的代理照旧可用），只换 TLS 上下文。"""
    return urllib.request.build_opener(
        urllib.request.HTTPSHandler(context=_ssl_context()))


def _get_opener() -> urllib.request.OpenerDirector:
    global _opener
    with _trust_lock:
        if _opener is None:
            _opener = build_opener()
        return _opener


def _reset_opener() -> None:
    global _opener
    with _trust_lock:
        _opener = build_opener()


def _cert_error(e: BaseException) -> bool:
    reason = getattr(e, "reason", e)
    return isinstance(reason, ssl.SSLCertVerificationError)


def cert_hint(e: BaseException) -> str:
    """把 OpenSSL 的英文报错换成用户能照着做的中文说明。"""
    return (
        "HTTPS 证书校验不通过，下载已中止（%s）。\n"
        "常见原因：① 系统的根证书太旧（Windows 很久没更新过）；"
        "② 代理或杀毒软件在扫描 HTTPS，把证书换成了它自己的。\n"
        "处理办法：先关掉代理、杀毒软件的「HTTPS 扫描」再试；仍然不行就运行一次 "
        "Windows 更新（它会把缺的根证书补上）。" % (getattr(e, "reason", e),))


def open_request(req: urllib.request.Request, timeout: float = 30):
    """``urlopen`` 的替代：证书校验失败时重建上下文再试一次，仍失败给中文提示。

    为什么要"再试一次"：Windows 的根证书是**按进程**加载进 OpenSSL 的，
    证书库在进程启动之后才补上（自动更新、导入根证书）时，长驻的服务进程会一直
    用旧快照 —— 同机另开一个 Python 进程却完全正常（2026-12-02 实测）。
    重建一次上下文就能拿到新快照；同时我们的 cacert.pem 里也有同名根，
    所以即使系统库永远不更新也能通过。
    """
    try:
        return _get_opener().open(req, timeout=timeout)
    except urllib.error.URLError as e:
        if not _cert_error(e):
            raise
        _reset_opener()
        try:
            return _get_opener().open(req, timeout=timeout)
        except urllib.error.URLError as e2:
            if _cert_error(e2):
                raise TrustError(cert_hint(e2)) from e2
            raise


def _open(url: str, headers: dict | None = None, timeout: float = 30):
    h = {"User-Agent": UA, "Accept": "*/*"}
    if headers:
        h.update(headers)
    req = urllib.request.Request(url, headers=h)
    return open_request(req, timeout=timeout)


def probe(url: str, headers: dict | None = None) -> tuple[int, bool]:
    """→ (总字节数, 是否支持 Range)。探测失败抛 DownloadError。"""
    try:
        h = {"Range": "bytes=0-0"}
        if headers:
            h.update(headers)
        with _open(url, h) as r:
            code = getattr(r, "status", r.getcode())
            cr = r.headers.get("Content-Range", "")
            m = re.search(r"/(\d+)", cr or "")
            if code == 206 and m:
                return int(m.group(1)), True
            cl = int(r.headers.get("Content-Length") or 0)
            return cl, False
    except urllib.error.HTTPError as e:
        if e.code in (401, 403, 404):
            raise DownloadError(f"HTTP {e.code}：链接无效或已过期") from e
        raise DownloadError(f"HTTP {e.code}") from e
    except (urllib.error.URLError, socket.timeout, OSError) as e:
        raise DownloadError(f"网络不可用：{e}") from e


def _load_part_state(path: str) -> dict:
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return {}


def _save_part_state(path: str, st: dict) -> None:
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(st, f)
    try:
        os.replace(tmp, path)
    except OSError:
        pass


def download(url: str, dest: str, threads: int = 4, job=None,
             timeout: float = 30, headers: dict | None = None) -> str:
    """下载到 ``dest``（原子替换）。返回 dest。

    ``job`` 需提供 ``cancelled``、``progress(bytes_done, message)``。
    """
    os.makedirs(os.path.dirname(dest) or ".", exist_ok=True)
    size, ranges = probe(url, headers)
    if job is not None:
        # 只写**字节**通道。``total``/``done`` 是"计数"通道 —— 界面上渲染成
        # 「已完成 0/933450 个」，把字节数塞进去就变成一个 0.9 MB 的更新包
        # 报出九十多万个文件（用户 2026-11-03 报的：看着像在偷下东西）。
        job.bytes_total = size or 0
        job.progress(0, message=f"开始下载 {size / 1024 ** 2:.1f} MB")

    part = dest + ".part"
    stf = dest + ".part.json"
    st = _load_part_state(stf)
    fresh = st.get("url") != url or st.get("size") != size
    segs = [(0, max(0, size - 1))] if (not ranges or threads <= 1
                                       or size < MIN_SEG_BYTES) else _split(size, threads)
    if fresh:
        st = {"url": url, "size": size, "done": [0] * len(segs), "segs": segs}
        _save_part_state(stf, st)
        with open(part, "wb") as f:      # 预分配，避免边写边扩容在机械盘上抖动
            if size:
                f.truncate(size)
    else:
        segs = [tuple(s) for s in st.get("segs", segs)]
        if len(st.get("done", [])) != len(segs):
            st["done"] = [0] * len(segs)

    lock = threading.Lock()
    stop = threading.Event()
    errs: list[str] = []
    progress = {"bytes": sum(st["done"])}

    def _report(msg: str = "") -> None:
        if job is None:
            return
        with lock:
            b = progress["bytes"]
        job.bytes_done = b
        job.progress(min(b, size or b), message=msg or
                     f"{b / 1024 ** 2:.1f} / {size / 1024 ** 2:.1f} MB")

    def _fetch(i: int, start: int, end: int) -> None:
        pos = start + st["done"][i]
        for attempt in range(3):
            if stop.is_set() or (job is not None and job.cancelled):
                return
            try:
                h = {"Range": f"bytes={pos}-{end}"}
                if headers:
                    h.update(headers)
                with _open(url, h, timeout) as r, open(part, "r+b") as out:
                    if getattr(r, "status", 200) != 206 and pos != 0:
                        raise DownloadError("服务器不支持断点续传")
                    while pos <= end:
                        if stop.is_set() or (job is not None and job.cancelled):
                            return
                        buf = r.read(min(CHUNK, end - pos + 1))
                        if not buf:
                            break
                        with lock:
                            out.seek(pos)
                            out.write(buf)
                            st["done"][i] = pos + len(buf) - start
                            progress["bytes"] += len(buf)
                        pos += len(buf)
                        _report()
                if pos > end:
                    return
            except Exception as e:                               # noqa: BLE001
                errs.append(str(e))
                time.sleep(1.2 * (attempt + 1))
        errs.append(f"分段 {i} 下载失败")

    t0 = time.time()
    ths = [threading.Thread(target=_fetch, args=(i, s, e), daemon=True)
           for i, (s, e) in enumerate(segs)]
    for t in ths:
        t.start()
    try:
        while any(t.is_alive() for t in ths):
            for t in ths:
                t.join(0.5)
            if job is not None and job.cancelled:
                stop.set()
                raise DownloadError("已取消")
            _save_part_state(stf, st)
        for t in ths:
            t.join()
    finally:
        _save_part_state(stf, st)

    if job is not None and job.cancelled:
        raise DownloadError("已取消")
    if size and os.path.getsize(part) < size:
        raise DownloadError(f"下载不完整：{os.path.getsize(part)}/{size}"
                            f"（{errs[-1] if errs else '未知原因'}）")
    os.replace(part, dest)
    for f in (stf,):
        try:
            os.remove(f)
        except OSError:
            pass
    if job is not None:
        job.progress(size or os.path.getsize(dest),
                     message=f"下载完成，用时 {time.time() - t0:.0f}s")
    return dest


def _split(size: int, n: int) -> list[tuple[int, int]]:
    n = max(1, min(n, 16))
    seg = size // n
    out = []
    for i in range(n):
        s = i * seg
        e = size - 1 if i == n - 1 else (i + 1) * seg - 1
        out.append((s, e))
    return out


def fetch_text(url: str, timeout: float = 20, headers: dict | None = None) -> str:
    with _open(url, headers, timeout) as r:
        return r.read().decode("utf-8", "replace")


def fetch_json(url: str, timeout: float = 20, headers: dict | None = None):
    h = {"Accept": "application/vnd.github+json"}
    if headers:
        h.update(headers)
    return json.loads(fetch_text(url, timeout, h))


def fetch_bytes(url: str, timeout: float = 20,
                headers: dict | None = None) -> bytes:
    with _open(url, headers, timeout) as r:
        return r.read()
