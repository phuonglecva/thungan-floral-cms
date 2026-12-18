#!/usr/bin/env python3
"""
seed_cms.py — tạo cms.db + seed dữ liệu ban đầu (idempotent).

Chạy:  python3 seed_cms.py

Chỉ INSERT các dòng CHƯA có (INSERT OR IGNORE) — chạy lại không ghi đè
thay đổi đã thực hiện trong CMS. Nguồn seed:
  - shop/ship/display: giá trị đang live trên site + zalo-chatbot/config.json (ship)
  - 35 override đã review 18/12 (trước đây hardcode trong export_catalog.py),
    comment review được giữ lại làm cột `note` để hiển thị trong CMS.

cms.db tách biệt hoàn toàn với flowers.db — CMS không bao giờ ghi flowers.db.
"""
import json
import os
import sqlite3
import time

HERE = os.path.dirname(os.path.abspath(__file__))
DB = os.path.join(HERE, "cms.db")
UPLOADS = os.path.join(HERE, "uploads")

SCHEMA = """
PRAGMA journal_mode=WAL;

CREATE TABLE IF NOT EXISTS settings(
  scope      TEXT    NOT NULL,             -- 'shop' | 'ship' | 'display'
  key        TEXT    NOT NULL,
  value      TEXT    NOT NULL,             -- JSON
  updated_ts INTEGER NOT NULL,
  PRIMARY KEY (scope, key)
);

CREATE TABLE IF NOT EXISTS catalog_overrides(
  flower_id  INTEGER PRIMARY KEY,          -- id trong flowers.db
  name       TEXT,                         -- NULL = không override
  type       TEXT,
  price      INTEGER,
  unit       TEXT,
  img        TEXT,                         -- relative với thư mục chứa flowers.db
  hidden     INTEGER NOT NULL DEFAULT 0,
  note       TEXT,                         -- ghi chú review (thay cho comment .py)
  updated_ts INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS catalog_manual(
  id         TEXT PRIMARY KEY,             -- 'm1', 'm2', ...
  name       TEXT NOT NULL,
  type       TEXT NOT NULL,
  price      INTEGER NOT NULL,
  unit       TEXT NOT NULL DEFAULT 'bó',
  img        TEXT NOT NULL,                -- 'uploads/<file>' (upload qua CMS)
  hidden     INTEGER NOT NULL DEFAULT 0,
  note       TEXT,
  created_ts INTEGER NOT NULL,
  updated_ts INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS history(
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  scope   TEXT NOT NULL,                   -- 'settings' | 'override' | 'manual' | 'publish'
  action  TEXT NOT NULL,                   -- create/update/delete/hide/unhide/rollback/publish
  payload TEXT NOT NULL,                   -- JSON {before, after}
  actor   TEXT,
  ts      INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS publish_log(
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  ts          INTEGER NOT NULL,
  status      TEXT NOT NULL,               -- 'ok' | 'fail'
  items_count INTEGER
);

CREATE TABLE IF NOT EXISTS cms_auth(
  id         INTEGER PRIMARY KEY CHECK (id = 1),
  hash       TEXT NOT NULL,                -- scrypt hex
  salt       TEXT NOT NULL,                -- hex
  updated_ts INTEGER NOT NULL
);

-- --- Watermark pipeline (Phase 0: detect · Phase 1: remove via Qwen Edit) ------
CREATE TABLE IF NOT EXISTS wm_scan(
  flower_id  INTEGER PRIMARY KEY,
  img        TEXT    NOT NULL,           -- đường dẫn tương đối đã quét
  has_wm     INTEGER NOT NULL,           -- 0 | 1
  wm_where   TEXT,                       -- mô tả vị trí (nguồn: VLM)
  conf       REAL,
  scanned_ts INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS wm_jobs(
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  flower_id  INTEGER NOT NULL,
  seed       INTEGER NOT NULL,
  job_name   TEXT    NOT NULL,           -- tên job trong ~/wspace/comfy-client/jobs/
  status     TEXT    NOT NULL,           -- queued|running|done|failed|approved|rejected
  src_img    TEXT    NOT NULL,           -- ảnh nguồn (cùng kiểu rel với override img)
  out_dir    TEXT    NOT NULL,           -- 'uploads/wm/<job_name>/' tương đối theo cms/
  result_img TEXT,                       -- 'uploads/wm/<job>/<file>' khi done
  err        TEXT,
  created_ts INTEGER NOT NULL,
  updated_ts INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS clean_imgs(
  flower_id  INTEGER PRIMARY KEY,
  img        TEXT NOT NULL,              -- 'uploads/clean/p<flower_id>.<ext>' (đã review)
  job_id     INTEGER,
  created_ts INTEGER NOT NULL
);
"""

# --- Seed settings ------------------------------------------------------------
SHOP = {
    "name": "Thu Ngân Floral",
    "tagline": "hoa tươi giao nhanh",
    "address": "Phường Tây Tựu, TP. Hà Nội",
    "phone": "0325 743 268",
    "zalo": "https://zalo.me/0325743268",
    "messenger": "https://www.facebook.com/profile.php?id=61597655330405",
    "hours": "",            # để trống — chủ tiệm tự điền trong CMS
    "notice": "Giao hoa tại Hà Nội",
}

# Mirror cấu trúc ship trong zalo-chatbot/config.json (bot đọc fallback từ đó)
SHIP = {
    "origin": {
        "label": "Shop Thu Ngân Floral",
        "address": "Phường Tây Tựu, TP. Hà Nội",
        "lat": 21.1102933,
        "lon": 105.7613122,
    },
    "tiers": [
        {"maxKm": 5, "fee": 25000},
        {"maxKm": 10, "fee": 35000},
        {"maxKm": None, "fee": 45000},
    ],
    "cachePath": "",
}

DISPLAY = {"pageSize": 12}

# --- Seed 35 override đã review 18/12 ------------------------------------------
# id: (fields cần override, note) — fields chỉ chứa key cần sửa, còn lại NULL.
OVERRIDES_SEED = {
    3:   ({"name": "Tùng Nho Cắm Lọ", "type": "thông"}, "Tên cũ: câu chuyện"),
    49:  ({"name": "Thông Đan Mạch"}, 'db_type "đào" sai'),
    51:  ({"type": "cẩm chướng"}, "review 18/12: ảnh = bó cẩm chướng nụ tròn nhiều màu"),
    52:  ({"type": "khác"}, "review 18/12: ảnh = cành lá nhuộm đỏ cam, không có bông hồng"),
    55:  ({"type": "mao lương"}, "review 18/12: ảnh = ranunculus (bắp cải tua)"),
    57:  ({"type": "hoa ly"}, "review 18/12: ảnh = ly kép trắng vàng"),
    58:  ({"type": "khác"}, 'ảnh: hoa nam phi đỏ; caption "Ly kép Ivanra" rò rỉ từ mẫu khác'),
    59:  ({"type": "khác"}, 'review 18/12: ảnh không khớp "cúc pingpong đỏ" (bông trắng li ti)'),
    60:  ({"type": "cúc"}, "review 18/12: ảnh = cúc cánh xoắn màu hồng"),
    63:  ({"type": "cẩm chướng"}, "review 18/12: ảnh = cẩm chướng cánh viền răng cưa"),
    64:  ({"name": "Hồng Mix Nhiều Màu", "type": "cẩm chướng"}, "review 18/12: ảnh = cẩm chướng mix màu, không phải hồng"),
    70:  ({"type": "hoa ly"}, "review 18/12: ảnh = nụ ly hồng bọc lưới bảo vệ"),
    75:  ({"name": "Tuyết Mai Siêu Nụ"}, 'typo "Tuyêys"'),
    96:  ({"type": "khác"}, 'scabiosa, db_type "tulip" sai'),
    115: ({"type": "hoa ly"}, "review 18/12: ảnh = ly cánh trắng, không phải lan"),
    116: ({"type": "thược dược"}, "review 18/12: ảnh = thược dược nhiều lớp"),
    150: ({"type": "hoa ly"}, "review 18/12: ảnh = nụ ly chưa nở"),
    156: ({"type": "hoa ly"}, "review 18/12: ảnh = nụ ly hồng đỏ"),
    166: ({"name": "Ly Kép Froretta", "type": "hoa ly"}, "tên cũ: câu chuyện"),
    185: ({"name": "Ly Kép Đỏ Đậm", "type": "hoa ly"}, 'tên cũ: "đẹp lung linh"'),
    202: ({"name": "Lan Bầu 2 Ngồng", "type": "hồng", "unit": "bầu"}, "review 18/12: ảnh = bó hồng đỏ cam"),
    214: ({"name": "Ly Kép Isabella", "type": "hoa ly"}, None),
    222: ({"name": "Ly Kép Samatha 3-4 Tai", "type": "hoa ly"}, 'db_type "tulip" sai'),
    248: ({"type": "cúc"}, "review 18/12: ảnh = cúc cam vàng, không phải lan"),
    327: ({"name": "Ly Kép Hai Màu", "type": "hoa ly"}, 'tên cũ: "đẹp giã man"'),
    343: ({"name": "Ly Kiều VIP", "type": "hoa ly"}, "ảnh: ly kép trắng, không phải cúc"),
    369: ({"name": "Loa Kèn Hồng 1 Tai", "type": "hoa ly"}, 'db_type "hồng" sai'),
    373: ({"type": "khác"}, "review 18/12: ảnh = cành mộc lan thân gỗ, không phải lan"),
    378: ({"name": "Hoa Hồng Đỏ Ecuador"}, None),
    380: ({"name": "Thông Đan Mạch"}, 'db_type "đào" sai'),
    411: ({"type": "mao lương"}, "review 18/12: ảnh = ranunculus cánh lớp tròn bóng (pink/trắng), không phải ly"),
    412: ({"type": "cúc"}, "review 18/12: ảnh = cúc hình cầu (bắp cải)"),
    486: (
        {"type": "hoa ly", "img": "media/4399431461275716853/2026-12-18/8611529333393.jpg"},
        "user báo 18/12: đây là ly kép đỏ viền trắng; thumb cũ (#0) là ảnh cẩm chướng lẫn trong thread seller → đổi sang ảnh ly kép đỏ",
    ),
    497: ({"type": "thông"}, "review 18/12: ảnh = cành thông, không phải đồng tiền"),
    499: (
        {"img": "frames/p499.jpg"},
        "DB chỉ có 1 video (không ảnh) → lấy frame g01 của video làm thumb (ly kép đỏ Elena, nụ đỏ bọc lưới)",
    ),
}


def main():
    os.makedirs(UPLOADS, exist_ok=True)
    con = sqlite3.connect(DB)
    con.executescript(SCHEMA)
    now = int(time.time())

    n_settings = 0
    for scope, pairs in (("shop", SHOP), ("ship", {"ship": SHIP}), ("display", DISPLAY)):
        for k, v in pairs.items():
            cur = con.execute(
                "INSERT OR IGNORE INTO settings(scope, key, value, updated_ts) VALUES (?, ?, ?, ?)",
                (scope, k, json.dumps(v, ensure_ascii=False), now),
            )
            n_settings += cur.rowcount

    n_over = 0
    for fid, (fields, note) in OVERRIDES_SEED.items():
        cur = con.execute(
            """INSERT OR IGNORE INTO catalog_overrides
               (flower_id, name, type, price, unit, img, hidden, note, updated_ts)
               VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)""",
            (
                fid,
                fields.get("name"),
                fields.get("type"),
                fields.get("price"),
                fields.get("unit"),
                fields.get("img"),
                note,
                now,
            ),
        )
        n_over += cur.rowcount

    con.commit()
    counts = {
        t: con.execute(f"SELECT COUNT(*) FROM {t}").fetchone()[0]
        for t in ("settings", "catalog_overrides", "catalog_manual", "history")
    }
    con.close()
    for p in (DB, DB + "-wal", DB + "-shm"):
        if os.path.exists(p):
            os.chmod(p, 0o600)

    print(f"OK cms.db: {DB}")
    print(f"   seed mới: {n_settings} settings, {n_over} overrides")
    print(f"   hiện có: {counts}")


if __name__ == "__main__":
    main()