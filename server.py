# -*- coding: utf-8 -*-
"""
彩票分析工作台 —— 统一服务（3D + 快乐8 + 预测记录）

用法:
    python server.py            # 从 8790 起找空闲端口
    python server.py 9005       # 指定端口

接口:
    GET  /api/draws?game=fc3d|kl8&n=500[&force=1]
    GET  /api/predictions?game=fc3d|kl8
    POST /api/predictions        body: {"rows": [ ... ]}
    GET  /api/health
"""
import http.server
import json
import os
import socket
import ssl
import sys
import time
import urllib.parse
import urllib.request

from db import Store, StoreError, OPENER, OPENER_INSECURE

BASE = os.path.dirname(os.path.abspath(__file__))

GAMES = {
    "fc3d": {
        "name": "福彩3D",
        "api": "3d",
        "referer": "https://www.cwl.gov.cn/kjxx/3d/",
        "cache": os.path.join(BASE, "data_fc3d.json"),
        "parse": "digits",
    },
    "kl8": {
        "name": "快乐8",
        "api": "kl8",
        "referer": "https://www.cwl.gov.cn/kjxx/kl8/",
        "cache": os.path.join(BASE, "data_kl8.json"),
        "parse": "keno",
    },
}

API = ("https://www.cwl.gov.cn/cwl_admin/front/cwlkj/search/kjxx/"
       "findDrawNotice?name={name}&issueCount={n}&pageNo=1&pageSize={n}&systemType=PC")

CACHE_TTL = 120
_cache = {}   # game -> (ts, rows)
_store = None

# 允许公网访问的静态文件（白名单，其余一律 404）
STATIC_OK = {
    "/index.html", "/app.js", "/style.css",
    "/core3d.js", "/corekl8.js", "/favicon.ico",
}


def store():
    global _store
    if _store is None:
        _store = Store()
    return _store


def read_file_cache(path):
    try:
        with open(path, "r", encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return []


def _get_json(req, opener):
    with opener.open(req, timeout=45) as r:
        return json.loads(r.read().decode("utf-8"))


def fetch_upstream(game, n):
    cfg = GAMES[game]
    req = urllib.request.Request(API.format(name=cfg["api"], n=n), headers={
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
        "Referer": cfg["referer"],
        "Accept": "application/json, text/javascript, */*; q=0.01",
    })
    # 先按正常证书校验拉一次；cwl.gov.cn 的链偶尔不全，失败再降级
    try:
        payload = _get_json(req, OPENER)
    except Exception:
        payload = _get_json(req, OPENER_INSECURE)
    rows = []
    for x in payload.get("result", []):
        nums = [int(t) for t in x["red"].split(",") if t.strip()]
        if cfg["parse"] == "digits":
            if len(nums) != 3:
                continue
            rows.append({"issue": x["code"], "date": x["date"][:10], "d": nums})
        else:
            if len(nums) != 20:
                continue
            rows.append({"issue": x["code"], "date": x["date"][:10], "n": sorted(nums)})
    rows.sort(key=lambda r: r["issue"])
    if len(rows) < 20:
        raise ValueError("上游返回数据过少")
    return rows


def get_draws(game, n, force):
    key = (game, n)
    ts, rows = _cache.get(key, (0, None))
    if not force and rows and time.time() - ts < CACHE_TTL:
        return rows, "mem"
    try:
        rows = fetch_upstream(game, n)
        _cache[key] = (time.time(), rows)
        return rows, "live"
    except Exception as exc:
        rows = read_file_cache(GAMES[game]["cache"])
        if rows:
            return rows, "file"
        raise exc


class Handler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=BASE, **kwargs)

    def log_message(self, fmt, *args):
        pass

    # ---------------------------------------------------------- helpers
    def send_json(self, obj, code=200):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def read_body(self):
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            length = 0
        if length <= 0:
            return {}
        raw = self.rfile.read(length)
        return json.loads(raw.decode("utf-8"))

    # ---------------------------------------------------------- GET
    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path)
        qs = urllib.parse.parse_qs(parsed.query)

        if parsed.path == "/api/health":
            try:
                info = store().info()
            except Exception as exc:
                info = {"mode": "error", "error": str(exc)}
            if os.environ.get("LOTTERY_PUBLIC"):
                info = {"mode": info.get("mode")}   # 公网部署不暴露项目地址
            self.send_json({"ok": True, "store": info,
                            "cache": [f"{k[0]}:{k[1]}" for k in _cache.keys()]})
            return

        if parsed.path == "/api/draws":
            game = qs.get("game", ["fc3d"])[0]
            if game not in GAMES:
                self.send_json({"error": "unknown game"}, 400)
                return
            try:
                n = max(50, min(1000, int(qs.get("n", ["500"])[0])))
            except ValueError:
                n = 500
            force = qs.get("force", ["0"])[0] in ("1", "true")
            try:
                rows, src = get_draws(game, n, force)
                self.send_json({"game": game, "source": src, "rows": rows})
            except Exception as exc:
                self.send_json({"error": str(exc)}, 502)
            return

        if parsed.path == "/api/predictions":
            game = qs.get("game", [None])[0]
            if game and game not in GAMES:
                self.send_json({"error": "unknown game"}, 400)
                return
            try:
                rows = store().list(game)
                self.send_json({"rows": rows, "store": store().info()})
            except StoreError as exc:
                self.send_json({"error": str(exc)}, 502)
            except Exception as exc:
                self.send_json({"error": str(exc)}, 500)
            return

        if parsed.path in ("/", ""):
            self.path = "/index.html"
            super().do_GET()
            return
        # 只放行页面真正需要的静态文件；
        # 否则公网可以直接下载 config.json（里面是 Supabase 密钥）
        if parsed.path in STATIC_OK:
            super().do_GET()
            return
        self.send_json({"error": "not found"}, 404)

    # ---------------------------------------------------------- POST
    def do_POST(self):
        parsed = urllib.parse.urlparse(self.path)
        if parsed.path != "/api/predictions":
            self.send_json({"error": "not found"}, 404)
            return
        try:
            body = self.read_body()
        except Exception as exc:
            self.send_json({"error": "bad json: %s" % exc}, 400)
            return
        rows = body.get("rows") if isinstance(body, dict) else body
        if not isinstance(rows, list) or not rows:
            self.send_json({"error": "rows 为空"}, 400)
            return
        clean = []
        for r in rows[:2000]:
            try:
                clean.append({
                    "game": str(r["game"]),
                    "play": str(r["play"]),
                    "issue": str(r["issue"]),
                    "numbers": list(r["numbers"]),
                    "params": r.get("params") or {},
                    "source": r.get("source", "live"),
                    "created_at": r.get("created_at"),
                })
            except (KeyError, TypeError):
                continue
        if not clean:
            self.send_json({"error": "没有有效记录"}, 400)
            return
        try:
            n = store().upsert(clean)
            self.send_json({"saved": n, "store": store().info()})
        except StoreError as exc:
            self.send_json({"error": str(exc)}, 502)
        except Exception as exc:
            self.send_json({"error": str(exc)}, 500)

    def end_headers(self):
        # 一律禁缓存：同一个端口换过页面内容时，浏览器容易拿到旧文件
        self.send_header("Cache-Control", "no-store, max-age=0")
        super().end_headers()


def free_port(start):
    for p in range(start, start + 40):
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            try:
                s.bind(("127.0.0.1", p))
                return p
            except OSError:
                continue
    return 0


def lan_ips():
    """列出本机对外可用的 IPv4（用来告诉手机该访问哪个地址）"""
    ips = set()
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("8.8.8.8", 80))          # 不实际发包，只让系统选出出口网卡
        ips.add(s.getsockname()[0])
        s.close()
    except Exception:
        pass
    try:
        for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
            ips.add(info[4][0])
    except Exception:
        pass
    return sorted(i for i in ips if not i.startswith("127.") and not i.startswith("169.254."))


def main():
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 0
    if not port:
        env_port = os.environ.get("PORT", "").strip()
        port = int(env_port) if env_port.isdigit() else free_port(8790)
    if not port:
        print("找不到空闲端口")
        return 1
    try:
        st = store()
        info = st.info()
        print(f"预测存储：{info['mode']}" + (f"  {info['url']}" if info.get("url") else "  (本地 predictions.db)"))
        if info.get("fellBack"):
            print(f"  ⚠ Supabase 连不上，已自动改用本地 SQLite 保存。原因：{info.get('reason')}")
            print("    （项目可能被删除/暂停；在 Supabase 后台恢复后会自动切回去，无需重启）")
    except Exception as exc:
        print(f"存储初始化失败：{exc}")
    # 云平台会注入 PORT，此时必须监听 0.0.0.0 才能被外部访问
    host = os.environ.get("LOTTERY_HOST", "").strip()
    if not host:
        host = "0.0.0.0" if os.environ.get("PORT") else "127.0.0.1"
    httpd = http.server.ThreadingHTTPServer((host, port), Handler)
    print(f"彩票分析工作台已启动： http://{host}:{port}")
    if host in ("0.0.0.0", "::"):
        print(f"  本机   http://127.0.0.1:{port}")
        for ip in lan_ips():
            print(f"  手机   http://{ip}:{port}   (需连同一个 WiFi)")
    print("按 Ctrl+C 停止")
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\n已停止")
    return 0


if __name__ == "__main__":
    sys.exit(main())
