#!/usr/bin/env python3
"""wm_detect.py — Quét watermark bên thứ ba trên ảnh danh mục bằng qwen4 vision.

Phase 0 của pipeline watermark (xem BRanded rule trong admin): VLM phát hiện
TRƯỚC, chỉ ảnh bị flag mới đưa đi gỡ bằng Qwen Edit (Phase 1, wm job trong
cms.js). KHÔNG cần gpu_swap — qwen4 (strata :8082) có sẵn --vision --mmproj,
detection chạy song song với session bình thường, không tốn VRAM额外.

Nguồn ảnh scan (ưu tiên như export_catalog.py):
  override img (catalog_overrides.img) > main_img (media id nhỏ nhất)

Kết quả ghi vào cms.db bảng wm_scan (flower_id, img, has_wm, wm_where, conf).
Ảnh đã scan cùng đường dẫn → bỏ qua (trừ khi --all).

Chạy:
  python3 wm_detect.py              # quét các hoa chưa scan
  python3 wm_detect.py --all        # quét lại toàn bộ
  python3 wm_detect.py --limit 10   # tối đa 10 ảnh / lần
  python3 wm_detect.py --dry-run    # chỉ liệt kê, không gọi API
"""

import argparse
import json
import os
import sqlite3
import sys
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
SYNC_DIR = HERE.parent / "zalo-flower-sync"          # chứa flowers.db + vlm_*.py
CMS_DB = HERE / "cms.db"

sys.path.insert(0, str(SYNC_DIR))
from vlm_inline import ask_vlm                        # noqa: E402
from vlm_classify import resize_b64, log             # noqa: E402

DETECT_PROMPT = (
    "Đây là ảnh hoa do shop Thu Ngân Floral bán. Ảnh CÓ chứa watermark, chữ ký, "
    "logo, tên hoặc hình ảnh đại diện của bên THỨ BA không? (ví dụ: tên shop/nhà "
    "vườn khác, tài khoản Zalo/Facebook/TikTok/Instagram, chữ + số điện thoại "
    "chạy trên ảnh, watermark ứng dụng sửa ảnh, chữ của người chụp nền tảng khác). "
    "BỎ QUA: chữ trong bối cảnh tự nhiên (biển hiệu, bao bì, tờ giấy trong ảnh), "
    "và KHÔNG có watermark của shop Thu Ngân Floral ở đây.\n"
    'Chỉ trả về JSON: {"has_wm": true/false, "where": "mô tả ngắn vị trí nếu có, '
    'rỗng nếu không", "conf": 0.0-1.0}'
)


def ensure_schema(con):
    con.executescript("""
    CREATE TABLE IF NOT EXISTS wm_scan(
      flower_id  INTEGER PRIMARY KEY,
      img        TEXT    NOT NULL,           -- đường dẫn tương đối đã quét
      has_wm     INTEGER NOT NULL,           -- 0 | 1
      wm_where   TEXT,                       -- mô tả vị trí (nguồn: VLM)
      conf       REAL,
      scanned_ts INTEGER NOT NULL
    );
    """)
    con.commit()


def flowers_db():
    """ flowers.db + MEDIA_DIR đọc từ backend/pipeline/config.json của repo site
    (giống cms.js) — fallback về SYNC_DIR. """
    cfg_path = HERE.parent / "thungan-floral-site" / "backend" / "pipeline" / "config.json"
    cfg = {}
    try:
        cfg = json.loads(cfg_path.read_text())
    except Exception:
        pass
    db = Path(cfg.get("db") or (SYNC_DIR / "flowers.db"))
    media = Path(cfg.get("media") or (SYNC_DIR / "media"))
    return db, media


def media_path(rel, media_dir):
    """Resolve local_path giống export_catalog.media_path."""
    p = Path(str(rel))
    if p.is_absolute():
        return p
    parts = p.parts
    if parts and parts[0] == media_dir.name:
        return media_dir.joinpath(*parts[1:])
    return media_dir.parent / p


def targets(flower_con, cms_con, scan_all=False):
    """Danh sách (flower_id, img_rel, abs_path) cần quét."""
    overrides = {r["flower_id"]: r["img"]
                 for r in cms_con.execute(
                     "SELECT flower_id, img FROM catalog_overrides WHERE img IS NOT NULL")}
    rows = flower_con.execute(
        """
        SELECT f.id,
               (SELECT m.local_path FROM media m
                 WHERE m.flower_id=f.id AND m.downloaded=1 AND m.kind='image'
                 ORDER BY m.id LIMIT 1) AS main_img
        FROM flowers f
        WHERE f.is_sale=1
          AND (f.id IN (SELECT DISTINCT flower_id FROM media WHERE downloaded=1 AND kind='image')
               OR f.id IN (%s))
        ORDER BY f.posted_ts DESC, f.id DESC
        """ % (",".join(str(i) for i in overrides) or "-1")
    ).fetchall()

    scanned = {r["flower_id"]: r["img"] for r in cms_con.execute(
        "SELECT flower_id, img FROM wm_scan")}
    media_dir = MEDIA_DIR
    out = []
    for r in rows:
        fid = r["id"]
        rel = overrides.get(fid) or r["main_img"]
        if not rel:
            continue
        if not scan_all and scanned.get(fid) == rel:
            continue                      # đã quét đúng ảnh hiện tại → bỏ qua
        if rel.startswith("uploads/"):
            p = HERE / rel
        else:
            p = media_path(rel, media_dir)
        out.append((fid, rel, p))
    return out


def parse_answer(raw):
    """Trích JSON từ response VLM (có thể kèm text thừa)."""
    s = raw.strip()
    if s.startswith("```"):
        s = s.split("\n", 1)[-1].rsplit("```", 1)[0].strip()
    i, j = s.find("{"), s.rfind("}")
    if i >= 0 and j > i:
        s = s[i:j + 1]
    d = json.loads(s)
    has = bool(d.get("has_wm"))
    where = str(d.get("where") or "")[:300]
    try:
        conf = float(d.get("conf") or 0)
    except (TypeError, ValueError):
        conf = 0.0
    return has, where, max(0.0, min(1.0, conf))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--limit", type=int, default=0)
    ap.add_argument("--all", action="store_true", help="quét lại toàn bộ (bỏ qua cache)")
    ap.add_argument("--dry-run", action="store_true")
    args = ap.parse_args()

    global MEDIA_DIR
    fdb, MEDIA_DIR = flowers_db()
    if not fdb.exists():
        log(f"wm_detect: khong tim thay {fdb}")
        sys.exit(1)
    if not CMS_DB.exists():
        log("wm_detect: cms.db chua ton tai — chay seed_cms.py truoc")
        sys.exit(1)

    flower_con = sqlite3.connect(f"file:{fdb}?mode=ro", uri=True)
    flower_con.row_factory = sqlite3.Row
    cms_con = sqlite3.connect(CMS_DB, timeout=30)
    cms_con.row_factory = sqlite3.Row
    ensure_schema(cms_con)

    todo = targets(flower_con, cms_con, scan_all=args.all)
    if args.limit > 0:
        todo = todo[:args.limit]
    log(f"wm_detect: {len(todo)} anh can quat (cache bo qua: --all de quat lai het)")

    if args.dry_run:
        for fid, rel, p in todo:
            mark = "OK " if p.exists() else "THIEU FILE"
            log(f"  flower {fid:>4} | {mark} | {rel}")
        return

    done = flagged = failed = 0
    server_down = False
    for n, (fid, rel, p) in enumerate(todo, 1):
        if not p.exists():
            log(f"  [{n}/{len(todo)}] flower {fid}: THIEU FILE {rel} — bo qua")
            failed += 1
            continue
        try:
            b64 = resize_b64(p)
            raw = ask_vlm([b64], DETECT_PROMPT)
            has, where, conf = parse_answer(raw)
        except Exception as e:
            msg = str(e)
            if "ECONNREFUSED" in msg or "Connection" in msg or "chua co cau hinh" in msg:
                log(f"  [{n}/{len(todo)}] qwen4 NOT RESPOND ({msg}) — dung, chay lai sau")
                server_down = True
                break
            log(f"  [{n}/{len(todo)}] flower {fid}: LOI ({msg}) — bo qua")
            failed += 1
            continue

        cms_con.execute(
            """INSERT INTO wm_scan(flower_id, img, has_wm, wm_where, conf, scanned_ts)
               VALUES (?,?,?,?,?,?)
               ON CONFLICT(flower_id) DO UPDATE SET
                 img=excluded.img, has_wm=excluded.has_wm, wm_where=excluded.wm_where,
                 conf=excluded.conf, scanned_ts=excluded.scanned_ts""",
            (fid, rel, 1 if has else 0, where, conf, int(time.time())),
        )
        cms_con.commit()
        done += 1
        if has:
            flagged += 1
            log(f"  [{n}/{len(todo)}] flower {fid}: ⚠ WM ({conf:.2f}) {where[:80]}")
        else:
            log(f"  [{n}/{len(todo)}] flower {fid}: sach")

    log(f"wm_detect: XONG — {done} da quat, {flagged} bi flag, {failed} loi"
        + (" (qwen4 down — chay lai phan con lai)" if server_down else ""))
    flower_con.close()
    cms_con.close()
    if server_down:
        sys.exit(1)


if __name__ == "__main__":
    main()
