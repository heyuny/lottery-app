# -*- coding: utf-8 -*-
"""
预测记录存储层

- 配置了 Supabase（config.json 里的 url + key）→ 走 Supabase REST (PostgREST)
- 没配置 → 回退本地 SQLite（predictions.db），功能完全一样

对外统一接口：
    store = Store()
    store.mode          -> 'supabase' | 'sqlite'
    store.upsert(rows)  -> 写入/覆盖（按 game+play+issue 去重）
    store.list(game)    -> 按 issue 倒序列出
"""
import json
import os
import sqlite3
import ssl
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone

def _build_opener(verify=True):
    """默认绕过系统代理直连。

    Windows 上常见的本地代理（如 127.0.0.1:7890）会让 urllib 走一趟
    HTTP CONNECT 中转，实测把一次 1.2 秒的请求拖到 9.6 秒。
    需要走代理时设置环境变量 LOTTERY_PROXY=http://127.0.0.1:7890
    """
    proxy = os.environ.get("LOTTERY_PROXY", "").strip()
    if proxy:
        handlers = [urllib.request.ProxyHandler({"http": proxy, "https": proxy})]
    else:
        handlers = [urllib.request.ProxyHandler({})]
    ctx = ssl.create_default_context()
    if not verify:
        ctx.check_hostname = False
        ctx.verify_mode = ssl.CERT_NONE
    handlers.append(urllib.request.HTTPSHandler(context=ctx))
    return urllib.request.build_opener(*handlers)


OPENER = _build_opener(verify=True)           # Supabase：正常校验证书
OPENER_INSECURE = _build_opener(verify=False)  # 福彩官网：证书链不全，不校验

BASE = os.path.dirname(os.path.abspath(__file__))
CONFIG_PATH = os.path.join(BASE, "config.json")
SQLITE_PATH = os.path.join(BASE, "predictions.db")

DDL = """
CREATE TABLE IF NOT EXISTS predictions (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  game       TEXT NOT NULL,
  play       TEXT NOT NULL,
  issue      TEXT NOT NULL,
  numbers    TEXT NOT NULL,
  params     TEXT,
  source     TEXT NOT NULL DEFAULT 'live',
  created_at TEXT NOT NULL,
  UNIQUE (game, play, issue)
);
CREATE INDEX IF NOT EXISTS idx_pred_game_issue ON predictions (game, issue);
"""


def load_config():
    cfg = {}
    try:
        with open(CONFIG_PATH, "r", encoding="utf-8") as f:
            cfg = json.load(f) or {}
    except Exception:
        cfg = {}
    # 云平台用环境变量注入，避免把带密钥的 config.json 传进仓库/镜像
    sb = dict(cfg.get("supabase") or {})
    env_url = (os.environ.get("SUPABASE_URL") or "").strip()
    env_key = (os.environ.get("SUPABASE_KEY")
               or os.environ.get("SUPABASE_SERVICE_KEY") or "").strip()
    if env_url:
        sb["url"] = env_url
    if env_key:
        sb["key"] = env_key
    cfg["supabase"] = sb
    return cfg


class StoreError(Exception):
    pass


class Store:
    def __init__(self):
        cfg = load_config()
        sb = cfg.get("supabase") or {}
        self.url = (sb.get("url") or "").strip().rstrip("/")
        # 允许直接贴后台复制的 REST 地址（https://xxx.supabase.co/rest/v1/）
        if self.url.endswith("/rest/v1"):
            self.url = self.url[: -len("/rest/v1")].rstrip("/")
        self.key = (sb.get("key") or "").strip()
        self.mode = "supabase" if (self.url and self.key) else "sqlite"
        if self.mode == "sqlite":
            self._init_sqlite()

    # ------------------------------------------------------------ SQLite
    def _init_sqlite(self):
        con = sqlite3.connect(SQLITE_PATH)
        try:
            con.executescript(DDL)
            con.commit()
        finally:
            con.close()

    def _sqlite_upsert(self, rows):
        con = sqlite3.connect(SQLITE_PATH)
        try:
            con.executemany(
                """INSERT INTO predictions (game, play, issue, numbers, params, source, created_at)
                   VALUES (?, ?, ?, ?, ?, ?, ?)
                   ON CONFLICT (game, play, issue) DO UPDATE SET
                     numbers = excluded.numbers,
                     params  = excluded.params""",
                [(r["game"], r["play"], r["issue"],
                  json.dumps(r["numbers"], ensure_ascii=False),
                  json.dumps(r.get("params") or {}, ensure_ascii=False),
                  r.get("source", "live"), r.get("created_at") or now_iso())
                 for r in rows],
            )
            con.commit()
        finally:
            con.close()

    def _sqlite_list(self, game):
        con = sqlite3.connect(SQLITE_PATH)
        con.row_factory = sqlite3.Row
        try:
            if game:
                cur = con.execute(
                    "SELECT * FROM predictions WHERE game=? ORDER BY issue DESC, play", (game,))
            else:
                cur = con.execute("SELECT * FROM predictions ORDER BY issue DESC, play")
            out = []
            for r in cur.fetchall():
                out.append({
                    "id": r["id"], "game": r["game"], "play": r["play"],
                    "issue": r["issue"],
                    "numbers": json.loads(r["numbers"]),
                    "params": json.loads(r["params"] or "{}"),
                    "source": r["source"], "created_at": r["created_at"],
                })
            return out
        finally:
            con.close()

    # ------------------------------------------------------------ Supabase
    def _sb_headers(self, extra=None):
        h = {
            "apikey": self.key,
            "Authorization": "Bearer " + self.key,
            "Content-Type": "application/json",
        }
        if extra:
            h.update(extra)
        return h

    def _sb_request(self, method, path, body=None, headers=None):
        url = f"{self.url}/rest/v1/{path}"
        data = None
        if body is not None:
            data = json.dumps(body, ensure_ascii=False).encode("utf-8")
        req = urllib.request.Request(url, data=data, method=method,
                                     headers=self._sb_headers(headers))
        try:
            with OPENER.open(req, timeout=25) as r:
                raw = r.read().decode("utf-8")
                return json.loads(raw) if raw.strip() else []
        except urllib.error.HTTPError as e:
            detail = e.read().decode("utf-8", "ignore")[:300]
            raise StoreError(f"Supabase {e.code}: {detail}")
        except Exception as e:
            raise StoreError(f"Supabase 连接失败: {e}")

    def _sb_upsert(self, rows):
        payload = [{
            "game": r["game"], "play": r["play"], "issue": r["issue"],
            "numbers": r["numbers"], "params": r.get("params") or {},
            "source": r.get("source", "live"),
            "created_at": r.get("created_at") or now_iso(),
        } for r in rows]
        self._sb_request(
            "POST", "predictions?on_conflict=game,play,issue", payload,
            {"Prefer": "resolution=merge-duplicates,return=minimal"},
        )

    def _sb_list(self, game):
        q = "predictions?select=*&order=issue.desc,play.asc&limit=5000"
        if game:
            q += "&game=eq." + urllib.parse.quote(game)
        return self._sb_request("GET", q)

    # ------------------------------------------------------------ 对外
    def upsert(self, rows):
        if not rows:
            return 0
        if self.mode == "supabase":
            self._sb_upsert(rows)
        else:
            self._sqlite_upsert(rows)
        return len(rows)

    def list(self, game=None):
        if self.mode == "supabase":
            return self._sb_list(game)
        return self._sqlite_list(game)

    def info(self):
        return {"mode": self.mode, "url": self.url if self.mode == "supabase" else ""}


def now_iso():
    return datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds")
