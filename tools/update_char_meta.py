import html
import json
import os
import re
import sys
import time
import urllib.parse
import urllib.request

LIST_URL = "https://escalationheroines.wikiru.jp/?%E3%82%AD%E3%83%A3%E3%83%A9%E3%82%AF%E3%82%BF%E3%83%BC%E4%B8%80%E8%A6%A7"
BASE = "https://escalationheroines.wikiru.jp/"
UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36")

VALID_RARITIES = ("SSR", "SR", "R")
COLMAP = {
    "名前": "name",
    "所属": "t",
    "区分": "cat",
    "実装日": "d",
    "特殊属性": "special_attr",
    "通常攻撃属性": "attack_attr",
}

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT_PATH = os.path.join(ROOT, "server", "cdn", "data", "char_meta.json")


def proxy():
    for key in ("ESC_WIKI_PROXY", "HTTPS_PROXY", "HTTP_PROXY", "https_proxy", "http_proxy"):
        v = (os.environ.get(key) or "").strip()
        if v:
            return v
    return None


def fetch(url):
    handlers = []
    p = proxy()
    if p:
        handlers.append(urllib.request.ProxyHandler({"http": p, "https": p}))
    opener = urllib.request.build_opener(*handlers)
    req = urllib.request.Request(url, headers={
        "User-Agent": UA,
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "ja,en;q=0.8",
    })
    with opener.open(req, timeout=30) as r:
        raw = r.read()
    try:
        return raw.decode("utf-8")
    except UnicodeDecodeError:
        return raw.decode("utf-8", "replace")


def cell(frag):
    return html.unescape(re.sub(r"<[^>]+>", "", frag)).strip()


def section_rarity(head):
    for key in VALID_RARITIES:
        if f'title="{key}"' in head or f">{key}キャラ<" in head or f">{key}<" in head:
            return key
    return None


def parse_rows(tbl):
    trs = re.findall(r"<tr[^>]*>(.*?)</tr>", tbl, re.S)
    if len(trs) < 2:
        return []
    heads = [cell(x) for x in re.findall(r"<th[^>]*>(.*?)</th>", trs[0], re.S)]
    col = {}
    for i, h in enumerate(heads):
        f = COLMAP.get(h)
        if f:
            col[f] = i
    if "name" not in col:
        return []
    rows = []
    for tr in trs[1:]:
        tds = re.findall(r"<t[dh][^>]*>(.*?)</t[dh]>", tr, re.S)
        if len(tds) > len(heads):
            tds = tds[:len(heads)]
        if len(tds) <= col["name"]:
            continue
        name_cell = tds[col["name"]]
        link = re.search(r'href="([^"]+)"', name_cell)
        if not link:
            continue
        row = {"name": cell(name_cell), "page": urllib.parse.urljoin(BASE, link.group(1))}
        for f, idx in col.items():
            if f == "name":
                continue
            val = tds[idx] if idx < len(tds) else ""
            row[f] = cell(val)
        img = re.search(r'<img[^>]*src="([^"]+)"', tds[0])
        url = img.group(1) if img else ""
        if url.startswith("//"):
            url = "https:" + url
        elif url.startswith("/"):
            url = BASE.rstrip("/") + url
        row["img"] = url if url.startswith("http") else ""
        rows.append(row)
    return rows


def parse_charlist(page):
    records = []
    seen = set()
    for sec in re.split(r'(?=<h2 id="content_1_\d+")', page):
        m = re.search(r'<h2 id="content_1_\d+"[^>]*>(.*?)</h2>', sec, re.S)
        rar = section_rarity(m.group(1)) if m else None
        if rar not in VALID_RARITIES:
            continue
        for tbl in re.finditer(r"<table[^>]*>(.*?)</table>", sec, re.S):
            for row in parse_rows(tbl.group(1)):
                if row["page"] in seen:
                    continue
                seen.add(row["page"])
                row["r"] = rar
                records.append(row)
    return records


def scrape(tries=3):
    rows = []
    last = ""
    for i in range(tries):
        try:
            page = fetch(LIST_URL)
            rows = parse_charlist(page)
            last = "页面 %d 字节，解析到 %d 行，开头: %s" % (
                len(page), len(rows), re.sub(r"\s+", " ", page[:200]))
        except Exception as e:
            rows = []
            last = "%s: %s" % (type(e).__name__, e)
        if len(rows) >= 50:
            break
        if i + 1 < tries:
            time.sleep(5 * (i + 1))
    if len(rows) < 50:
        raise RuntimeError("Wiki 页面异常（%s）" % last)
    meta = {}
    keys = ("t", "cat", "special_attr", "attack_attr", "img", "r", "d")
    for r in rows:
        cur = meta.setdefault(r["name"], {k: "" for k in keys})
        for k in keys:
            if (r.get(k) or "") and not cur.get(k):
                cur[k] = r[k]
    return meta


def merge(existing, scraped):
    valid = set(VALID_RARITIES)
    out = {}
    for name, m in scraped.items():
        merged = dict(existing.get(name) or {})
        for k in ("t", "d", "cat", "special_attr", "attack_attr", "img"):
            if m.get(k):
                merged[k] = m[k]
        wr = (m.get("r") or "").strip()
        merged["r"] = wr if wr in valid else (
            merged.get("r") if merged.get("r") in valid else "")
        if m.get("d"):
            merged["d"] = m["d"]
            merged.pop("dEst", None)
            merged.pop("dSrc", None)
        elif merged.get("dEst"):
            merged.pop("dEst", None)
            merged.pop("d", None)
        if merged["r"] in valid:
            out[name] = merged
    for name, m in existing.items():
        if name in out:
            continue
        if (m or {}).get("r") in valid:
            out[name] = m
    return out


def main():
    existing = {}
    if os.path.exists(OUT_PATH):
        try:
            with open(OUT_PATH, encoding="utf-8") as f:
                existing = json.load(f) or {}
        except Exception:
            existing = {}
    try:
        scraped = scrape()
    except Exception as e:
        print("抓取失败: %s: %s" % (type(e).__name__, e))
        return 1
    if not scraped:
        print("抓取结果为空，未写入")
        return 1
    merged = merge(existing, scraped)
    os.makedirs(os.path.dirname(OUT_PATH), exist_ok=True)
    with open(OUT_PATH, "w", encoding="utf-8") as f:
        json.dump(merged, f, ensure_ascii=False, indent=1)
    with_r = sum(1 for v in merged.values() if v.get("r"))
    with_d = sum(1 for v in merged.values() if v.get("d"))
    print("写入 %s：%d 条（含稀有度 %d，带实装日 %d）"
          % (os.path.relpath(OUT_PATH, ROOT), len(merged), with_r, with_d))
    return 0


if __name__ == "__main__":
    sys.exit(main())