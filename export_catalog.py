#!/usr/bin/env python3
"""
Thu Ngân Floral — export catalog: flowers.db + cms.db → frontend/catalog.js + ảnh có watermark.

Bản hợp nhất (canonical) — thay thế bản cũ trong zalo-flower-sync/. Override thủ công
KHÔNG còn hardcode trong file này: đọc từ cms.db cùng thư mục (bảng catalog_overrides,
catalog_manual) do CMS /admin quản lý.

Output (FRONTEND_DIR, mặc định frontend/ của repo):
  catalog.js        window.CATALOG = [{id, name, type, price, unit, img}, ...]  (mới nhất trước)
  images/p<id>.webp thumbnail ≤1000px cạnh dài, giữ màu gốc, watermark chữ ký v7
                    góc trên-trái ~85% (mẫu hoa từ flowers.db)
  images/m<id>.webp thumbnail của mẫu thêm tay (catalog_manual)

Quy tắc dữ liệu:
  - Chỉ lấy is_sale=1 có ≥1 ảnh đã download (kind='image'), TRỪ khi có override img
    (cho phép vào catalog dù DB không có ảnh, vd 499 chỉ có video).
  - Override catalog_overrides: cột NULL = không ghi đè; hidden=1 → ẩn khỏi catalog.
  - Mẫu thêm tay (catalog_manual) xếp trước cùng, bỏ qua dedup, luôn có ảnh upload.
  - Dedup theo (tên lõi không số/giá, giá) — giữ bản posted_ts mới nhất.
  - Giá: ưu tiên giá niêm yết trong tên/caption ("320k/50 bông"); fallback price_vnd.
  - Type: keyword tên → keyword caption/vlm_note → cột flower_type → "khác".
  - Ảnh chính: media.id nhỏ nhất đã download; override img ghi đè; ảnh clean đã duyệt
    (uploads/clean/, gỡ watermark bên thứ ba) ghi đè nếu mới hơn override img.
  - flowers.db và cms.db chỉ ĐỌC (mode=ro) — exporter không bao giờ ghi 2 DB này.

Đường dẫn: qua env FLOWERS_DB / MEDIA_DIR / BRAND_DIR / FRONTEND_DIR (cms.js truyền
khi publish; standalone thì fallback repo site lân cận). Override img + media.local_path
giải tương đối theo MEDIA_DIR (vd 'media/...', 'frames/...'). Ảnh manual lưu
'uploads/<file>' tương đối theo thư mục repo CMS này.

Chạy:  python3 export_catalog.py            # export bình thường
       python3 export_catalog.py --review   # chỉ in bảng review, không ghi file
"""
import json
import os
import re
import sqlite3
import sys
import tempfile
import unicodedata
from pathlib import Path

from PIL import Image

HERE = Path(__file__).resolve().parent          # thungan-floral-cms
SITE_REPO = Path(os.environ.get("SITE_REPO") or HERE.parent / "thungan-floral-site")

CMS_DB = HERE / "cms.db"
DB = Path(os.environ.get("FLOWERS_DB") or SITE_REPO / "backend" / "data" / "flowers.db")
MEDIA_DIR = Path(os.environ.get("MEDIA_DIR") or DB.parent)
BRAND = Path(os.environ.get("BRAND_DIR") or SITE_REPO / "brand")
FRONTEND = Path(os.environ.get("FRONTEND_DIR") or SITE_REPO / "frontend")
OUT = FRONTEND
IMG_OUT = FRONTEND / "images"
SIG_WINE = BRAND / "signature-thungan-floral-v7.png"        # mực wine → nền sáng
SIG_CREAM = BRAND / "signature-thungan-floral-v7-cream.png" # mực kem → nền tối

THUMB_MAX = 1000
THUMB_Q = 80
WM_SCALE = 0.24   # chiều rộng watermark = 24% chiều rộng thumb
WM_MARGIN = 0.03  # lề = 3% chiều rộng thumb
WM_ALPHA = 0.85

IMG_PREFIX = "images/"  # prefix trong catalog.js ( served từ frontend/images/)

# --- Chuẩn hoá tiếng Việt để so khớp ---------------------------------------
def deaccent(s):
    s = unicodedata.normalize("NFD", s or "")
    s = "".join(c for c in s if unicodedata.category(c) != "Mn")
    s = s.replace("ư", "u").replace("ơ", "o")  # NFD không tách ư/ơ → map tay
    return re.sub(r"đ", "d", s, flags=re.IGNORECASE).lower()

EMOJI_RE = re.compile(
    "[\U0001F000-\U0001FAFF\U00002600-\U000027BF\U0001F1E6-\U0001F1FF"
    "\U00002B00-\U00002BFF\uFE0F\u2705\u2764\u2757\u2728\u2B50\u2795\u2796\u2797]+"
)

# Cắt tên tại token giá đầu tiên: "#165", "260k", "160.000", "-140k"
PRICE_CUT_RE = re.compile(r"\s*[:#]\s*\d|\s+\d[\d.,]*\s*(k|K)\b|\s*-\s*\d+\s*(k|K)\b")

# Các cụm rác hay dính ở cuối tên lô
FILLER_PATTERNS = [
    r"nhà\s*vườn\s*vừa\s*cắt\s*hoa\s*về", r"nhà\s*em\s*mới\s*cắt\s*về",
    r"mới\s*cắt\s*về", r"vừa\s*cắt", r"đã\s*về\s*rồi", r"đã\s*về",
    r"hnay\s*e\s*về\s*hàng", r"siêu\s*tươi", r"siêu\s*vip", r"loại\s*vip",
    r"to\s*đẹp\s*quá", r"to\s*đẹp", r"đẹp\s*quá\s*ạ", r"đẹp\s*quá",
    r"cực\s*xinh\s*ạ", r"cực\s*xinh", r"tươi\s*đẹp\s*nha\s*các\s*bác\s*ơi",
    r"tươi\s*đẹp", r"nha\s*các\s*bác\s*ơi", r"cứng\s*cáp\s*ạ",
    r"hàng\s*cty\s*vip", r"cty\s*vip", r"hàng\s*đẹp", r"hang\s*dep",
    r"hôm\s*nay\s*ạ", r"loại\s*\d",
]
FILLER_RES = [re.compile(p, re.IGNORECASE) for p in FILLER_PATTERNS]

def clean_name(raw, caption):
    """Tên hiển thị: lấy dòng đầu, cắt giá, bỏ filler, gọn dấu câu."""
    text = (raw or "").strip()
    if len(text) < 4:
        text = (caption or "").strip().split("\n")[0].strip()
    text = EMOJI_RE.sub(" ", text)
    text = re.sub(r"\s+", " ", text).strip()
    m = PRICE_CUT_RE.search(text)
    if m:
        text = text[: m.start()]
    for r in FILLER_RES:
        text = r.sub(" ", text)
    text = re.sub(r"\s+", " ", text).strip(" ,;:-–—.")
    if text:
        text = text[0].upper() + text[1:]
    return text

# --- Suy loại hoa -----------------------------------------------------------
TYPE_LABELS = {
    "cuc": "cúc", "hoa_ly": "hoa ly", "lan": "lan", "hong": "hồng",
    "thuoc_duoc": "thược dược", "dong_tien": "đồng tiền", "tulip": "tulip",
    "tu_cau": "tú cầu", "dao": "đào", "thong": "thông", "mao_luong": "mao lương",
    "chuoi_dieu": "chuối điểu", "thuy_chau": "thuý châu", "khac": "khác",
    "lay_on": "lay ơn",
}

# Keyword loại hoa, thứ tự ưu tiên: từ nhiều tiếng trước, loại dễ nhầm trước
# (loa kèn/kèn = ly trước hồng; thông/đan mạch trước đào; mao lương trước hồng...)
TYPE_KEYWORDS = [
    (r"\bdan\s*mach\b|\bthong\b|\btung\b", "thong"),
    (r"\bloa\s*ken\b|\bken\b", "hoa_ly"),
    (r"\bhoa\s*ly\b|\bly\b|\bsamatha\b|\bsamtha\b|\bisabella\b|\bfroretta\b", "hoa_ly"),
    (r"\bcuc\b|\bhoa\s*mi\b|\btu\s*kieu\b", "cuc"),
    (r"\blan\b", "lan"),
    (r"\bmao\s*luong\b", "mao_luong"),
    (r"\bphang\b|\bgladiolus\b", "lay_on"),
    (r"\bthuoc\s*duoc\b", "thuoc_duoc"),
    (r"\bdong\s*tien\b", "dong_tien"),
    (r"\btu\s*ylip\b|\btulip\b|\btu\s*yp\b|\btuy\s*lip\b", "tulip"),
    (r"\btu\s*cau\b", "tu_cau"),
    (r"\bthuy\s*chau\b", "thuy_chau"),
    (r"\bdao\b", "dao"),
    (r"\bhoa?\s*hong\b|\bhong\b", "hong"),
    (r"\bchuoi\s*dieu\b|\bchuoi\b", "chuoi_dieu"),
]
TYPE_RES = [(re.compile(p), TYPE_LABELS[t]) for p, t in TYPE_KEYWORDS]

def infer_type(name, caption, vlm_note, db_type):
    name_d = deaccent(name or "")
    hay = " ".join(deaccent(x or "") for x in (name, caption, vlm_note))
    # 1) keyword trong TÊN trước — tên ghi đúng loại, caption hay nhắc loại khác
    #    (vd "Mao lương trắng, hồng công ty" → mao lương, không phải hồng)
    for rx, label in TYPE_RES:
        if rx.search(name_d):
            return label
    # 2) keyword trong caption/vlm
    for rx, label in TYPE_RES:
        if rx.search(hay):
            return label
    # 3) cột flower_type của DB — chỉ dùng khi không có keyword nào
    #    (một số dòng db_type sai: thông→"đào", ly→"tulip", loa kèn→"hồng")
    t = (db_type or "").strip().lower()
    if "họa mi" in t or "hoa mi" in t:
        return TYPE_LABELS["cuc"]
    if t in TYPE_LABELS.values():
        return t
    return TYPE_LABELS["khac"]

# --- Trích giá --------------------------------------------------------------
UNIT_MAP = {
    "bông": "bông", "bong": "bông", "b": "bông",
    "cành": "cành", "canh": "cành", "c": "cành",
    "bó": "bó", "bo": "bó", "chiếc": "chiếc", "chiec": "chiếc",
    "cây": "cây", "cay": "cây", "tai": "tai", "quả": "quả",
}
# Giá lô: "320k/50 bông", "230k/30b", "85k/bó", "110k/1bó", "#165 /1 bó", "350k /10c"
# Số lượng dạng khoảng "19-20b" → giá/bó (xem parse_price)
BUNDLE_RE = re.compile(
    r"(\d+(?:[.,]\d+)?)\s*(k|K|000)?\s*/\s*(\d+(?:\s*-\s*\d+)?)?\s*(bông|bong|cành|canh|bó|bo|chiếc|chiec|cây|cay|tai|quả|b|c)?\b"
)
# Giá trần: "260k", "-140k", "#165", "/ 90 k"
BARE_RE = re.compile(r"(?<![.\d])(\d+(?:[.,]\d+)?)(k|K|000)?")
# Số trần bị theo bởi từ đơn vị = số lượng, không phải giá ("1 tai", "35 bó", "10c")
QTY_AFTER_RE = re.compile(r"^\s*(tai|t|bong|bo|canh|c|chiec|cay|qua|cm|bông|bó|cành|cây|quả)\b", re.I)

def to_vnd(num_str, has_k):
    if re.fullmatch(r"\d{1,3}(?:\.\d{3})+", num_str):  # "150.000" — dấu chấm ngăn nghìn
        num_str = num_str.replace(".", "")
    v = float(num_str.replace(",", ".")) if "," in num_str else float(num_str)
    if has_k or v < 1000:
        v *= 1000
    return int(v)

def parse_price(texts, price_vnd, db_unit, ftype):
    """Trả về (price, unit) hoặc (None, None). Ưu tiên giá niêm yết trong text
    (tên trước, caption sau), quét MỌI match — bỏ qua số lượng ("1 tai", "35 bó")."""
    for text in texts:
        if not text:
            continue
        for m in BUNDLE_RE.finditer(text):
            num, has_k, qty, unitword = m.groups()
            price = to_vnd(num, bool(has_k))
            if not (10_000 <= price <= 5_000_000):
                continue
            uw = UNIT_MAP.get((unitword or "").lower())
            if qty and "-" in qty:
                return price, "bó"  # "80k/19-20b" — lô khoảng số cành → tính theo bó
            if qty and int(qty) >= 2:
                u = uw or db_unit or ("cành" if ftype == "hoa ly" else "bông")
                return price, f"{qty} {u}"
            return price, uw or db_unit or "bó"
        for m in BARE_RE.finditer(text):
            num, has_k = m.groups()
            after = text[m.end():]
            if not has_k and QTY_AFTER_RE.match(after):
                continue  # số lượng đi kèm đơn vị ("1 tai", "35 bó", "10c")
            if re.match(r"\s*[-–]\s*\d", after):
                continue  # khoảng đo ("55-60cm", "3-4tai", "1m2-1m4") — không phải giá
            price = to_vnd(num, bool(has_k))
            if not has_k and price < 30_000:
                continue  # số trần < 30 không có k → khả năng cao là số lượng
            if 10_000 <= price <= 5_000_000:
                return price, db_unit or "bó"
    if price_vnd and 10_000 <= price_vnd <= 5_000_000:
        return price_vnd, db_unit or "bó"
    return None, None

# --- Dedup key ---------------------------------------------------------------
NUM_TOKEN_RE = re.compile(r"\b\d+(?:[.,]\d+)?\s*(?:k|K)?\b(?:\s*(?:tai|t|c|b|quả|qua|cm|bông|bong|canh|cành|bó|bo|chiếc|chiec|cây|cay))?\b")
KEY_DROP_RE = re.compile(
    r"\b(hang\s*dep|to|vip|cty|hnay|hom\s*nay|moi|nha|em|va|la|cac|loai|dep|xinh|tuoi|quá|qa|ạ|a|ơi|oi|nha|luon|lẫn|lan)\b"
)

def dedup_key(name, price):
    s = deaccent(name)
    s = re.sub(r"[^a-z0-9\s]", " ", s)
    s = NUM_TOKEN_RE.sub(" ", s)
    s = KEY_DROP_RE.sub(" ", s)
    s = re.sub(r"\s+", " ", s).strip()
    return f"{s}|{price}"

# --- Giải đường dẫn ảnh (thay config.media_path của repo site) ----------------
def media_path(rel):
    """Resolve media.local_path (vd 'media/<group>/<date>/<file>.jpg') theo MEDIA_DIR.

    DB lưu local_path bắt đầu bằng tên thư mục media; nếu MEDIA_DIR được đổi tên
    khác thì mới fallback về MEDIA_DIR.parent. Nhận absolute path thì trả nguyên.
    """
    p = Path(str(rel))
    if p.is_absolute():
        return p
    parts = p.parts
    if parts and parts[0] == MEDIA_DIR.name:
        return MEDIA_DIR.joinpath(*parts[1:])
    return MEDIA_DIR.parent / p

# --- Watermark + thumbnail ----------------------------------------------------
def make_thumb(src_path, out_path):
    im = Image.open(src_path).convert("RGB")
    im.thumbnail((THUMB_MAX, THUMB_MAX), Image.LANCZOS)
    w, h = im.size
    # Chọn mực theo độ sáng vùng góc trên-trái
    region = im.crop((0, 0, max(1, w // 3), max(1, h // 6)))
    lum = sum(region.convert("L").getdata()) / (region.size[0] * region.size[1])
    sig = Image.open(SIG_CREAM if lum < 140 else SIG_WINE).convert("RGBA")
    sw = int(w * WM_SCALE)
    sig = sig.resize((sw, max(1, int(sw * sig.height / sig.width))), Image.LANCZOS)
    alpha = sig.getchannel("A").point(lambda a: int(a * WM_ALPHA))
    sig.putalpha(alpha)
    im = im.convert("RGBA")
    im.alpha_composite(sig, (int(w * WM_MARGIN), int(w * WM_MARGIN)))
    im.convert("RGB").save(out_path, "WEBP", quality=THUMB_Q, method=5)

# --- CMS (cms.db — chỉ đọc) ---------------------------------------------------
def load_cms():
    """Trả về (overrides, manual, clean). cms.db chưa có → rỗng, export chạy bình thường.

    clean: {flower_id: 'uploads/clean/p<id>.<ext>'} — ảnh đã gỡ watermark bên thứ ba
    và được duyệt tay trong /admin (bảng clean_imgs).
    """
    if not CMS_DB.exists():
        return {}, [], {}
    con = sqlite3.connect(f"file:{CMS_DB}?mode=ro", uri=True)
    con.row_factory = sqlite3.Row
    overrides = {r["flower_id"]: dict(r) for r in con.execute("SELECT * FROM catalog_overrides")}
    # ASC vì main() prepend từng mẫu vào đầu catalog → mẫu mới nhất đứng đầu cùng
    manual = [dict(r) for r in con.execute("SELECT * FROM catalog_manual ORDER BY created_ts ASC, id ASC")]
    try:
        clean = {r["flower_id"]: dict(r) for r in con.execute("SELECT * FROM clean_imgs")}
    except sqlite3.OperationalError:
        clean = {}   # DB cũ chưa có bảng clean_imgs
    con.close()
    return overrides, manual, clean

# --- Main ---------------------------------------------------------------------
def main():
    review_only = "--review" in sys.argv
    overrides, manual, clean = load_cms()

    db = sqlite3.connect(f"file:{DB}?mode=ro", uri=True)
    db.row_factory = sqlite3.Row
    # Mẫu có override img được phép vào catalog dù DB không có ảnh nào (vd 499 chỉ có video)
    ov_img_ids = [i for i, ov in overrides.items() if ov.get("img") and not ov.get("hidden")]
    override_ids = ",".join(str(i) for i in ov_img_ids) or "-1"
    rows = db.execute(
        """
        SELECT f.*, (SELECT COUNT(*) FROM media m WHERE m.flower_id=f.id AND m.downloaded=1 AND m.kind='image') AS n_img,
               (SELECT m.local_path FROM media m WHERE m.flower_id=f.id AND m.downloaded=1 AND m.kind='image' ORDER BY m.id LIMIT 1) AS main_img,
               (SELECT m.vlm_note FROM media m WHERE m.flower_id=f.id AND m.vlm_note IS NOT NULL AND m.vlm_note != '' ORDER BY m.id LIMIT 1) AS vlm_note
        FROM flowers f
        WHERE f.is_sale=1 AND (f.id IN (SELECT DISTINCT flower_id FROM media WHERE downloaded=1 AND kind='image')
                               OR f.id IN (%s))
        ORDER BY f.posted_ts DESC, f.id DESC
        """ % override_ids
    ).fetchall()

    catalog, review_lines, skipped, hidden = [], [], [], []
    seen = {}
    expect_imgs = set()
    for r in rows:
        ov = overrides.get(r["id"], {})
        if ov.get("hidden"):
            hidden.append(f"  id={r['id']}: đang ẩn trong CMS")
            continue
        name = clean_name(r["flower_name"], r["caption"])
        if len(name) < 3:
            skipped.append(f"  id={r['id']}: tên không xác định được")
            continue
        ftype = infer_type(name, r["caption"], r["vlm_note"], r["flower_type"])
        price, unit = parse_price(
            [r["flower_name"], r["caption"], r["price_text"]], r["price_vnd"], r["unit"], ftype
        )
        if ov.get("name") is not None:
            name = ov["name"]
        if ov.get("type") is not None:
            ftype = ov["type"]
        if ov.get("price") is not None:
            price = ov["price"]
        if ov.get("unit") is not None:
            unit = ov["unit"]
        if price is None:
            skipped.append(f"  id={r['id']} [{name}]: không trích được giá")
            continue

        key = dedup_key(name, price)
        if key in seen:
            review_lines.append(f"  dedup: id={r['id']} [{name}] {price} ← gộp vào id={seen[key]}")
            continue

        seen[key] = r["id"]
        rel_img = f"{IMG_PREFIX}p{r['id']}.webp"
        expect_imgs.add(f"p{r['id']}.webp")
        catalog.append({"id": r["id"], "name": name, "type": ftype, "price": price, "unit": unit, "img": rel_img})
        note = f" | note: {ov['note']}" if ov.get("note") else ""
        review_lines.append(
            f"  id={r['id']:>3} | {name[:44]:44} | {ftype:12} | {price:>8,} | {unit:10} | {r['n_img']} ảnh | {rel_img}{note}"
        )

    # --- Mẫu thêm tay (catalog_manual): xếp trước cùng, bỏ qua dedup -----------
    n_manual = 0
    for m in manual:
        if m.get("hidden"):
            hidden.append(f"  manual {m['id']}: đang ẩn trong CMS")
            continue
        src = HERE / m["img"]
        if not src.exists():
            skipped.append(f"  manual {m['id']}: thiếu ảnh {m['img']}")
            continue
        rel_img = f"{IMG_PREFIX}{m['id']}.webp"
        expect_imgs.add(f"{m['id']}.webp")
        catalog.insert(0, {
            "id": m["id"], "name": m["name"], "type": m["type"],
            "price": m["price"], "unit": m["unit"], "img": rel_img,
        })
        n_manual += 1
        review_lines.append(
            f"  manual {m['id']:>4} | {m['name'][:44]:44} | {m['type']:12} | {m['price']:>8,} | {m['unit']:10} | upload | {rel_img}"
        )

    print(f"== REVIEW ({len(catalog)} mẫu — {n_manual} thêm tay, {len(skipped)} bỏ qua, {len(hidden)} ẩn) ==")
    print("\n".join(review_lines))
    if hidden:
        print("\n== ĐANG ẨN ==")
        print("\n".join(hidden))
    if skipped:
        print("\n== SKIPPED ==")
        print("\n".join(skipped))
    if review_only:
        return

    # --- Ghi ảnh + catalog.js (atomic) ----------------------------------------
    os.makedirs(IMG_OUT, exist_ok=True)
    made = 0
    for item in catalog:
        dst = IMG_OUT / os.path.basename(item["img"])
        tmp = dst.with_suffix(".webp.tmp")
        if str(item["id"]).startswith("m"):
            src = HERE / next(m["img"] for m in manual if m["id"] == item["id"])
        else:
            ov = overrides.get(item["id"], {})
            row = next(r for r in rows if r["id"] == item["id"])
            # Ảnh nguồn thumb: ảnh clean đã duyệt (đã gỡ watermark bên thứ ba, review
            # trong /admin) thắng nếu tồn tại và không cũ hơn override img (người dùng
            # đổi ảnh sau đó); không có clean → override img; không → main_img.
            cl = clean.get(item["id"])
            cl_p = (HERE / cl["img"]) if cl else None
            if cl_p and cl_p.exists() and cl["created_ts"] >= int(ov.get("updated_ts") or 0):
                src = cl_p
            elif ov.get("img"):
                src = media_path(ov["img"])
            else:
                src = media_path(row["main_img"])
        make_thumb(str(src), str(tmp))
        os.replace(tmp, dst)
        made += 1

    out_js = OUT / "catalog.js"
    fd, tmp_js = tempfile.mkstemp(dir=str(OUT), suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write("// Auto-generated by export_catalog.py — DON'T EDIT BY HAND\n")
            f.write("window.CATALOG = ")
            json.dump(catalog, f, ensure_ascii=False, indent=None, separators=(",", ":"))
            f.write(";\n")
        os.replace(tmp_js, out_js)
    except BaseException:
        if os.path.exists(tmp_js):
            os.unlink(tmp_js)
        raise

    # Dọn thumb cũ không còn trong catalog (chỉ碰 các file do exporter sinh ra)
    removed = 0
    if IMG_OUT.exists():
        for p in IMG_OUT.iterdir():
            if re.fullmatch(r"(p|m)\d+\.webp", p.name) and p.name not in expect_imgs:
                p.unlink()
                removed += 1

    print(f"\nOK: {made} thumbs → {IMG_OUT}" + (f" (dọn {removed} thumb cũ)" if removed else ""))
    print(f"OK: catalog.js ({len(catalog)} items) → {out_js}")

if __name__ == "__main__":
    main()