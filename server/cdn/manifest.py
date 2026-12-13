"""资源清单（Manifest）：下载、解密、加载、对比。

清单是整个增量更新的入口。三条必须记住的事实（踩过坑）：

1. **必须带浏览器 UA**，否则 CDN 返回 404。
2. ``size`` 是唯一可靠的完整性校验字段；``hash`` 是 Unity 打包期的 Hash128
   （不是文件 md5），**不能**用来校验内容，但它是很好的"版本指纹"——
   hash 变了就说明这个包的内容更新了。
3. ``Manifest1Ex`` 是新资产、``Manifest2Ex`` 是旧资产（含分层立绘），两者
   都还在 CDN 上，缺任何一个都会漏资源。
4. **"有没有更新"不用整份下载**：官方 CDN 支持 ``If-Modified-Since``
   条件请求，清单没变时回 304、正文零字节（实测）。所以把上次的
   ``Last-Modified`` 记进 ``userdata/cdn/state/manifest_stamp.json``，
   下次先做一次条件请求就够了 —— 别退回"每次点更新都重下 5 MB"。
"""

from __future__ import annotations

import base64
import gzip
import json
import os
import time
import zlib

from . import aes
from .config import (AES_IV, AES_KEY, MANIFEST_DIR, MANIFEST_NAMES, ROOT,
                     STATE_DIR)
from .net import head, http_get, http_get_cond

# 旧脚本读取的清单位置（保持兼容，refresh 后会同步更新这里）
LEGACY_NAME = "%s.json"
PREV_NAME = "%s.prev.json"

#: 上次成功刷新时记下的 CDN 指纹（``Last-Modified`` 等）。
#: 有了它，"有没有更新"只需要一个**不下载正文**的条件请求。
STAMP_NAME = "manifest_stamp.json"


def _raw_path(name: str) -> str:
    os.makedirs(MANIFEST_DIR, exist_ok=True)
    return os.path.join(MANIFEST_DIR, name + ".raw")


def _json_path(name: str) -> str:
    os.makedirs(MANIFEST_DIR, exist_ok=True)
    return os.path.join(MANIFEST_DIR, name + ".json")


def _manifest_url(name: str) -> str:
    """清单名 -> CDN URL（基础地址每次现取，用户改下载源立刻生效）。"""
    from . import config
    base = config.cdn_base()
    if not base:
        raise RuntimeError("还没有配置资源源地址（见「设置 → 下载源」）")
    return base + name


def _stamp_path() -> str:
    os.makedirs(STATE_DIR, exist_ok=True)
    return os.path.join(STATE_DIR, STAMP_NAME)


def read_stamp() -> dict:
    """上次成功刷新时记下的 CDN 指纹：``{name: {lm, size, bundles, at}}``。

    没有（从没成功下过）就返回空 dict —— 那种情况下照旧全量下载。
    """
    try:
        with open(_stamp_path(), encoding="utf-8") as f:
            d = json.load(f)
        return d if isinstance(d, dict) else {}
    except (OSError, ValueError):
        return {}


def _write_stamp(stamp: dict) -> None:
    try:
        with open(_stamp_path(), "w", encoding="utf-8", newline="\n") as f:
            json.dump(stamp, f, ensure_ascii=False, indent=1)
    except OSError:
        pass


def download_raw(name: str) -> tuple[str, bytes]:
    """下载清单密文（Base64 文本）。返回 ``(HTTP Last-Modified, 原始字节)``。"""
    url = _manifest_url(name)
    info = head(url)
    blob = http_get(url, timeout=120)
    with open(_raw_path(name), "wb") as f:
        f.write(blob)
    return info.get("Last-Modified", ""), blob


def decode(raw: bytes) -> dict:
    """Base64 -> AES-256-CBC ->（必要时解压）-> JSON 字典。"""
    s = b"".join(raw.split())                # 剥掉换行/空白
    data = base64.b64decode(s + b"=" * (-len(s) % 4))
    plain = aes.cbc_decrypt(data, AES_KEY, AES_IV)

    payload = plain
    if plain[:1] not in (b"{", b"["):
        for fn in (gzip.decompress, zlib.decompress,
                   lambda x: zlib.decompress(x, -15)):
            try:
                payload = fn(plain)
                break
            except Exception:
                continue
    obj = json.loads(payload.decode("utf-8-sig"))
    if isinstance(obj, dict) and "data" not in obj:
        raise ValueError("清单格式异常：顶层没有 'data' 字段")
    return obj


def load_index(files: dict | None = None) -> dict:
    """加载全部清单，返回 ``{bundle_name: entry}``。

    ``entry`` 额外带一个 ``_src`` 字段标注入清单来源，便于排错。
    """
    index: dict = {}
    for name in MANIFEST_NAMES:
        path = files.get(name) if files else None
        if not path:
            cand = _json_path(name)
            path = cand if os.path.exists(cand) else os.path.join(ROOT, LEGACY_NAME % name)
        if not os.path.exists(path):
            continue
        with open(path, encoding="utf-8") as f:
            data = json.load(f)["data"]
        for x in data:
            x = dict(x)
            x["_src"] = name
            index.setdefault(x["bundle_name"], x)
    return index


def has_manifest() -> bool:
    """清单是否就绪。

    两处都认：``userdata/cdn/<name>.json``（本包写的位置）与 ``<项目根>/<name>.json``
    （旧工作区遗留）。**只查项目根会漏掉随仓库分发的种子清单**，导致首次启动
    白白重新下载 + 解密 3.5 MB（纯 Python AES 要几十秒）。
    """
    for n in MANIFEST_NAMES:
        if os.path.exists(_json_path(n)) or \
                os.path.exists(os.path.join(ROOT, LEGACY_NAME % n)):
            return True
    return False


def refresh(names=MANIFEST_NAMES, install: bool = True,
            force: bool = False) -> dict:
    """重新拉取清单、解密、落盘（旧文件备份成 ``.prev.json`` 供 diff）。

    ``install`` 参数保留只为兼容旧调用；现在一律写到 ``MANIFEST_DIR``，
    不再往项目根写文件（那里是要提交进仓库的干净目录）。

    **不重复下载**：上次刷新成功后会把 CDN 的 ``Last-Modified`` 记进
    ``userdata/cdn/state/manifest_stamp.json``，这次先拿它做**条件请求**。
    服务器回 304 就说明清单没变 —— 正文零字节、不解密，直接沿用本地那份
    （清单约 3.6 MB，以前每次点「更新剧情目录」都要白下一次）。
    ``force=True`` 跳过这道判断，无条件重新下载。

    注意耗时：清单约 5 MB，AES-256-CBC 若退回纯标准库实现要 **30–60 秒**
    （``cryptography`` 可用时只要几十毫秒，见 :func:`aes.backend`）。
    这是"检查资源列表更新"要等一会儿的原因，不是卡死。

    返回 ``{name: {bundles, last_modified, unchanged}}``。
    """
    out = {}
    stamp = read_stamp()
    for name in names:
        prev = stamp.get(name) or {}
        since = "" if force else (prev.get("lm") or "")
        url = _manifest_url(name)
        status, headers, raw = http_get_cond(url, since=since, timeout=120)
        # 304 只在"本地那份确实还在"时才能沿用：用户手工清过 userdata/cdn 的
        # 场景下 304 没有正文可解，"跳过下载"会让目录变成空的 —— 补一次全量。
        if status == 304 and not os.path.exists(_json_path(name)):
            status, headers, raw = http_get_cond(url, since="", timeout=120)
        lm = headers.get("Last-Modified", "") or prev.get("lm", "")
        if status == 304:
            stamp[name] = dict(prev, at=int(time.time()))
            out[name] = {"bundles": int(prev.get("bundles") or 0),
                         "last_modified": lm, "unchanged": True}
            _log("%s: 没有更新（Last-Modified=%s 未变），不重新下载"
                 % (name, lm or "-"))
            continue
        with open(_raw_path(name), "wb") as f:
            f.write(raw)
        try:
            obj = decode(raw)
        finally:
            # 原始密文用完就删：长期要留的是解密后的 .json。
            # 以前不管成功、失败还是用户中途取消，都会在 userdata/cdn/ 里
            # 留一份 3–4 MB 的 .raw（取消时还是半截文件），纯占地方。
            try:
                os.remove(_raw_path(name))
            except OSError:
                pass
        cur = _json_path(name)
        prev_json = os.path.join(MANIFEST_DIR, PREV_NAME % name)
        if os.path.exists(cur):
            try:
                os.replace(cur, prev_json)   # 旧版本留作 diff 基线
            except OSError:
                pass
        with open(cur, "w", encoding="utf-8", newline="\n") as f:
            json.dump(obj, f, ensure_ascii=False, separators=(",", ":"))
        bundles = len(obj.get("data", []))
        stamp[name] = {"lm": lm, "size": len(raw), "bundles": bundles,
                       "at": int(time.time())}
        out[name] = {"bundles": bundles, "last_modified": lm,
                     "unchanged": False}
        # 只进日志：这条以前直接 print 到启动窗口（还会因为并发刷新出现两次），
        # 用户看到"Manifest1Ex 17240 个包"完全不知道是什么，只会怀疑程序出错。
        _log("%s: %d 个包  Last-Modified=%s" % (name, bundles, lm or "-"))
    _write_stamp(stamp)
    return out


def _log(msg: str) -> None:
    """清单日志只写 app.log（与 :func:`net._log` 同一口径）。"""
    try:
        from .. import log as applog
        applog.info(msg, tag="manifest")
    except Exception:                                          # noqa: BLE001
        pass


def diff_snapshots(names=MANIFEST_NAMES) -> dict:
    """对比 ``<name>.prev.json``（上次刷新）与当前 json，找出增删改。

    返回 ``{"added": {name:[...]}, "removed": {...}, "changed": {...}}``，
    其中 ``changed`` 用 ``(bundle_name, old_hash, new_hash, size)`` 三元组描述。
    """
    res: dict = {"added": {}, "removed": {}, "changed": {}}
    for name in names:
        prev_p = os.path.join(ROOT, PREV_NAME % name)
        cur_p = os.path.join(ROOT, LEGACY_NAME % name)
        if not (os.path.exists(prev_p) and os.path.exists(cur_p)):
            continue
        prev = {x["bundle_name"]: x for x in json.load(open(prev_p, encoding="utf-8"))["data"]}
        cur = {x["bundle_name"]: x for x in json.load(open(cur_p, encoding="utf-8"))["data"]}
        added = [b for b in cur if b not in prev]
        removed = [b for b in prev if b not in cur]
        changed = [(b, prev[b]["hash"], cur[b]["hash"], cur[b]["size"])
                   for b in cur.keys() & prev.keys() if prev[b]["hash"] != cur[b]["hash"]]
        res["added"][name] = added
        res["removed"][name] = removed
        res["changed"][name] = changed
    return res


def summary() -> str:
    """一行摘要，给 ``doctor`` / ``info`` 用。"""
    parts = []
    for name in MANIFEST_NAMES:
        p = os.path.join(ROOT, LEGACY_NAME % name)
        if os.path.exists(p):
            st = os.stat(p)
            n = len(json.load(open(p, encoding="utf-8"))["data"])
            parts.append(f"{name}={n}包 ({time.strftime('%Y-%m-%d', time.localtime(st.st_mtime))})")
        else:
            parts.append(f"{name}=缺失")
    return "  ".join(parts)
