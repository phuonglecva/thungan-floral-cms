# thungan-floral-cms

CMS cho landing page **Thu Ngân Floral** — quản lý thông tin shop + catalog hoa,
publish trực tiếp lên site tĩnh (`catalog.js` + ảnh watermark).

Repo này tách rời repo site (`thungan-floral-site`) — chứa **code CMS**, không chứa
dữ liệu (SQLite, ảnh upload, mật khẩu).

## Cấu trúc

```
cms.js            Backend CMS (Node, không dependency ngoài node:sqlite) — được
                  require bởi serve-floral.js của site, serve tại /admin + /api/cms/*
admin/            UI /admin (HTML/CSS/JS thuần, theo brand kit: wine #7A1620 / cream #F8E9D0)
export_catalog.py Publisher: flowers.db + cms.db → catalog.js + ảnh watermark ≤1000px
seed_cms.py       Tạo cms.db + seed dữ liệu ban đầu (idempotent)
.env.example      Mẫu biến môi trường (copy thành .env, KHÔNG commit .env)
```

## Dữ liệu (KHÔNG commit)

- `cms.db` — SQLite (WAL): settings, catalog_overrides, catalog_manual, history,
  publish_log, cms_auth. Tự backup `cms.db.bak-<ts>` trước mỗi lần ghi (~20 bản giữ lại).
- `uploads/` — ảnh mẫu thêm tay upload qua CMS.
- `cms.db` **không** chứa khóa riêng tư; flowers.db + media nằm ở repo khác
  (`zalo-flower-sync/`) và chỉ được đọc, CMS không bao giờ ghi.

## Biến môi trường (xem `.env.example`)

| Biến | Mặc định | Ghi chú |
|---|---|---|
| `CMS_PASSWORD` | — | Mật khẩu admin. Chỉ seed vào `cms_auth` khi bảng còn trống (lần chạy đầu). Không bao giờ ghi đè mật khẩu đã đổi trong DB. **GitHub: đặt làm Secret.** |
| `SITE_REPO` | `../thungan-floral-site` | Repo site: brand/, frontend/, backend/pipeline/config.json |
| `FLOWERS_DB` | đọc `config.json` của repo site | flowers.db thật |
| `MEDIA_DIR` | đọc `config.json` | thư mục media gốc |
| `BRAND_DIR` / `FRONTEND_DIR` | `SITE_REPO/brand`, `SITE_REPO/frontend` | |
| `WEBROOT` | `../frontend-v1` | Web root production — publish copy `catalog.js` + `images/` vào đây |

## Chạy

CMS không chạy độc lập — nó là module được `serve-floral.js` (pm2 `thungan-floral-site`,
port 8091) require:

```js
cms = require('thungan-floral-cms/cms.js');   // trong serve-floral.js
```

Lần chạy đầu trên máy mới:

```bash
cp .env.example .env   # điền CMS_PASSWORD (+ đường dẫn nếu khác mặc định)
python3 seed_cms.py    # tạo cms.db + seed (bỏ qua nếu đã có cms.db)
```

## Luồng publish

1. **"Lưu"** trong CMS → ghi ngay vào `cms.db` (chưa lên site).
2. **"Lên site"** → `POST /api/cms/publish` → spawn `export_catalog.py`
   (env: FLOWERS_DB, MEDIA_DIR, BRAND_DIR, FRONTEND_DIR) → ghi
   `SITE_REPO/frontend/catalog.js` + `images/` → copy sang `WEBROOT` (frontend-v1).
   Có lock (chỉ 1 job), ghi `publish_log` + snapshot `history` (rollback được).

## Bảo mật

- Login: scrypt + session cookie + CSRF token + rate-limit.
- Mật khẩu chỉ nằm ở `cms.db` (hash) và env/GitHub Secret — không bao giờ commit.
- Repo này public nên KHÔNG chứa: `cms.db`, `.env`, `uploads/`, keys, dữ liệu khách.
