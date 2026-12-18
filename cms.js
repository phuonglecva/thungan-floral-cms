// CMS Thu Ngân Floral — backend dependency-free (node:sqlite + node:crypto).
// Mount trong serve-floral.js: cms.handle(req, res, pathname) trả true nếu đã xử lý.
//
// Nguyên tắc:
//  - cms.db CHỈ ghi qua đây; flowers.db CHỈ ĐỌC (readOnly).
//  - Trước mọi write: snapshot cms.db → cms.db.bak-<ts> (VACUUM INTO, giữ ~20 bản)
//    + ghi history(before/after) để rollback.
//  - Publish = spawn export_catalog.py (ghi frontend/catalog.js + images/), có lock.
//  - Mọi lỗi trong handle() được serve-floral.js bắt — không bao giờ sập site.
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { execFile, spawn } = require('child_process');
const { DatabaseSync } = require('node:sqlite');

// --- .env (gitignored): CMS_PASSWORD, SITE_REPO, FLOWERS_DB, MEDIA_DIR ---------
(function loadEnv() {
  try {
    for (const line of fs.readFileSync(path.join(__dirname, '.env'), 'utf8').split('\n')) {
      const m = /^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*)\s*$/.exec(line);
      if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
    }
  } catch { /* không có .env — dùng env có sẵn (GitHub Actions / pm2) */ }
})();

const HERE = __dirname;                       // thungan-floral-cms
const CMS_DB = path.join(HERE, 'cms.db');
const UPLOADS = path.join(HERE, 'uploads');
const ADMIN_DIR = path.join(HERE, 'admin');
// Repo site (thungan-floral-site): chứa brand/, frontend/, backend/pipeline/config.json
const SITE_REPO = process.env.SITE_REPO
  ? path.resolve(process.env.SITE_REPO)
  : path.resolve(HERE, '..', 'thungan-floral-site');
const PIPELINE_DIR = path.join(SITE_REPO, 'backend', 'pipeline');
const EXPORTER = path.join(HERE, 'export_catalog.py');
const BRAND_DIR = path.join(SITE_REPO, 'brand');
const FRONTEND_DIR = path.join(SITE_REPO, 'frontend');
// Web root production (serve-floral.js :8091 phục vụ đây): sau khi export,
// catalog.js + images/ được copy từ FRONTEND_DIR sang WEBROOT.
const WEBROOT = process.env.WEBROOT
  ? path.resolve(process.env.WEBROOT)
  : path.resolve(SITE_REPO, '..', 'frontend-v1');

// --- Đường dẫn flowers.db / media (đọc backend/pipeline/config.json) ---------
function pipelineConfig() {
  try {
    return JSON.parse(fs.readFileSync(path.join(PIPELINE_DIR, 'config.json'), 'utf8'));
  } catch {
    return {};
  }
}
const PCFG = pipelineConfig();
const FLOWERS_DB = process.env.FLOWERS_DB
  ? path.resolve(process.env.FLOWERS_DB)
  : PCFG.db
    ? path.resolve(SITE_REPO, PCFG.db)
    : path.join(SITE_REPO, 'backend', 'data', 'flowers.db');
const MEDIA_DIR = process.env.MEDIA_DIR
  ? path.resolve(process.env.MEDIA_DIR)
  : PCFG.media
    ? path.resolve(SITE_REPO, PCFG.media)
    : path.dirname(FLOWERS_DB);
const SYNC_BASE = path.dirname(FLOWERS_DB);   // gốc giải override img ('media/...', 'frames/...')

// --- Watermark pipeline (Phase 0: wm_detect.py · Phase 1: Qwen Edit qua gpu_swap) ---
// Job gỡ watermark chạy detached qua gpu_swap.sh (tắt qwen4 → Comfy → bật lại)
// + qwen_watcher.sh để tự wake lại session OpenCode khi qwen4 sống lại.
const COMFY_CLIENT = process.env.COMFY_CLIENT
  ? path.resolve(process.env.COMFY_CLIENT)
  : path.join(os.homedir(), 'wspace', 'comfy-client');
const GPU_SWAP = path.join(COMFY_CLIENT, 'gpu_swap.sh');
const COMFY_JOBS = path.join(COMFY_CLIENT, 'jobs');          // jobs/<NAME>/status.json + render.log
const KOC_TOOLS = process.env.KOC_UTILS
  ? path.resolve(process.env.KOC_UTILS)
  : path.join(os.homedir(), 'wspace', 'koc-utils', 'tools'); // qwen_watcher.sh + watcher_*.json
const WAKE_SESSION_FILE = path.join(KOC_TOOLS, 'wake_session.json'); // {sessionId} — session để wake
const WM_DETECT = path.join(HERE, 'wm_detect.py');
// Prompt Qwen Edit đã duyệt (12/12/2026) — giữ nguyên màu/bố cục, không make-up thêm
const WM_PROMPT = 'Xóa mọi watermark, chữ ký, logo, dòng text của bên thứ ba trên ảnh. '
  + 'Giữ nguyên 100% màu sắc, hình dáng, số lượng hoa, nền và bố cục gốc. '
  + 'Không thêm gì mới, không làm đẹp thêm.';

const SESSION_TTL_MS = 7 * 24 * 3600 * 1000;
const MAX_BODY = 16 * 1024 * 1024;            // upload base64 ≤ ~12MB file
const UPLOAD_MAX = 10 * 1024 * 1024;
const BACKUP_KEEP = 20;
const LOCK_AFTER_FAILS = 10;
const LOCK_MS = 15 * 60 * 1000;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png', '.webp': 'image/webp', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.woff': 'font/woff', '.woff2': 'font/woff2',
  '.md': 'text/markdown; charset=utf-8',
};

// --- DB -------------------------------------------------------------------------
function openCms() {
  const db = new DatabaseSync(CMS_DB);
  db.exec('PRAGMA journal_mode=WAL');
  return db;
}
function openFlowers() {
  if (!fs.existsSync(FLOWERS_DB)) return null;
  return new DatabaseSync(FLOWERS_DB, { readOnly: true });
}

// --- Helpers --------------------------------------------------------------------
const now = () => Math.floor(Date.now() / 1000);

function json(res, code, obj, extraHeaders) {
  const body = JSON.stringify(obj);
  res.writeHead(code, Object.assign({
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
  }, extraHeaders || {}));
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) { reject(Object.assign(new Error('body too large'), { code: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function parseJsonBody(buf) {
  try { return JSON.parse(buf.toString('utf8') || '{}'); } catch { throw Object.assign(new Error('JSON không hợp lệ'), { code: 400 }); }
}

function parseCookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function sendFile(res, file, cacheControl) {
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('404'); }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': cacheControl || 'public, max-age=300',
    });
    res.end(data);
  });
}

// Giải path an toàn trong gốc cho phép (chống ../)
function safeJoin(base, rel) {
  const p = path.normalize(path.join(base, rel));
  return p.startsWith(base + path.sep) ? p : null;
}

// --- Backup + history -----------------------------------------------------------
function backupDb(db) {
  const ts = now();
  const dst = path.join(HERE, `cms.db.bak-${ts}`);
  try {
    db.exec(`VACUUM INTO '${dst.replace(/'/g, "''")}'`);
    // giữ ~BACKUP_KEEP bản mới nhất
    const baks = fs.readdirSync(HERE)
      .filter((f) => /^cms\.bak-\d+$|^cms\.db\.bak-\d+$/.test(f))
      .sort();
    while (baks.length > BACKUP_KEEP) {
      const old = baks.shift();
      try { fs.unlinkSync(path.join(HERE, old)); } catch { /* ignore */ }
    }
  } catch (e) {
    console.error('[cms] backup thất bại:', e.message);
  }
}

function addHistory(db, scope, action, before, after) {
  db.prepare('INSERT INTO history(scope, action, payload, actor, ts) VALUES (?, ?, ?, ?, ?)')
    .run(scope, action, JSON.stringify({ before: before ?? null, after: after ?? null }), 'admin', now());
}

// --- Auth ------------------------------------------------------------------------
const sessions = new Map(); // token -> { csrf, expires }
const loginFails = new Map(); // ip -> { count, lockedUntil }

function scryptHash(password, saltHex) {
  return crypto.scryptSync(password, Buffer.from(saltHex, 'hex'), 64).toString('hex');
}

function getSession(req) {
  const token = parseCookies(req).cms_sess;
  if (!token) return null;
  const s = sessions.get(token);
  if (!s) return null;
  if (s.expires < Date.now()) { sessions.delete(token); return null; }
  s.expires = Date.now() + SESSION_TTL_MS; // sliding
  return { token, ...s };
}

function requireAuth(req, res, needCsrf) {
  const s = getSession(req);
  if (!s) { json(res, 401, { error: 'Chưa đăng nhập' }); return null; }
  if (needCsrf && req.headers['x-csrf-token'] !== s.csrf) {
    json(res, 403, { error: 'CSRF token không hợp lệ — thử tải lại trang' });
    return null;
  }
  return s;
}

function handleLogin(req, res, ip) {
  const fail = loginFails.get(ip) || { count: 0, lockedUntil: 0 };
  if (fail.lockedUntil > Date.now()) {
    const mins = Math.ceil((fail.lockedUntil - Date.now()) / 60000);
    return json(res, 429, { error: `Qu nhiều lần sai — thử lại sau ${mins} phút` });
  }
  const db = openCms();
  let row;
  try { row = db.prepare('SELECT hash, salt FROM cms_auth WHERE id=1').get(); } finally { db.close(); }
  if (!row) return json(res, 500, { error: 'CMS chưa có mật khẩu — đặt CMS_PASSWORD vào .env (hoặc GitHub Secret) rồi khởi động lại' });
  const body = parseJsonBody(req._body);
  const ok = typeof body.password === 'string' &&
    crypto.timingSafeEqual(Buffer.from(scryptHash(body.password, row.salt), 'hex'), Buffer.from(row.hash, 'hex'));
  if (!ok) {
    fail.count += 1;
    if (fail.count >= LOCK_AFTER_FAILS) { fail.lockedUntil = Date.now() + LOCK_MS; fail.count = 0; }
    loginFails.set(ip, fail);
    return json(res, 401, { error: 'Sai mật khẩu' });
  }
  loginFails.delete(ip);
  const token = crypto.randomBytes(32).toString('hex');
  const csrf = crypto.randomBytes(24).toString('hex');
  sessions.set(token, { csrf, expires: Date.now() + SESSION_TTL_MS });
  res.setHeader('Set-Cookie', `cms_sess=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_TTL_MS / 1000}`);
  return json(res, 200, { ok: true, csrf });
}

// --- Settings (shop / ship / display) --------------------------------------------
const SETTINGS_SCHEMA = {
  shop: {
    name: 'string', tagline: 'string', address: 'string', phone: 'string',
    zalo: 'string', messenger: 'string', hours: 'string', notice: 'string',
  },
  ship: {
    ship: 'object',
  },
  display: {
    pageSize: 'int',
  },
};

function validateShip(v) {
  if (!v || typeof v !== 'object') throw Object.assign(new Error('ship phải là object'), { code: 400 });
  const o = v.origin || {};
  if (typeof o.address !== 'string' || !o.address.trim()) throw Object.assign(new Error('origin.address trống'), { code: 400 });
  if (!(typeof o.lat === 'number' && o.lat >= -90 && o.lat <= 90)) throw Object.assign(new Error('origin.lat không hợp lệ'), { code: 400 });
  if (!(typeof o.lon === 'number' && o.lon >= -180 && o.lon <= 180)) throw Object.assign(new Error('origin.lon không hợp lệ'), { code: 400 });
  if (!Array.isArray(v.tiers) || v.tiers.length === 0) throw Object.assign(new Error('tiers phải có ít nhất 1 mức'), { code: 400 });
  for (const t of v.tiers) {
    if (!(t.maxKm === null || (Number.isFinite(t.maxKm) && t.maxKm > 0))) throw Object.assign(new Error('maxKm phải là số > 0 hoặc null'), { code: 400 });
    if (!(Number.isInteger(t.fee) && t.fee >= 0 && t.fee <= 10_000_000)) throw Object.assign(new Error('fee không hợp lệ'), { code: 400 });
  }
  return v;
}

function putSettings(req, res, db) {
  const body = parseJsonBody(req._body);
  const scope = body.scope;
  if (!SETTINGS_SCHEMA[scope]) throw Object.assign(new Error('scope không hợp lệ'), { code: 400 });
  const values = body.values;
  if (!values || typeof values !== 'object') throw Object.assign(new Error('values thiếu'), { code: 400 });

  const before = {};
  const after = {};
  for (const [key, val] of Object.entries(values)) {
    if (!(key in SETTINGS_SCHEMA[scope])) throw Object.assign(new Error(`key không hợp lệ: ${key}`), { code: 400 });
    let v = val;
    if (SETTINGS_SCHEMA[scope][key] === 'int') {
      v = Number(v);
      if (!Number.isInteger(v) || v < 1 || v > 100) throw Object.assign(new Error(`${key} phải là số 1–100`), { code: 400 });
    } else if (SETTINGS_SCHEMA[scope][key] === 'object') {
      v = validateShip(v);
    } else {
      v = String(v ?? '');
      if (v.length > 300) throw Object.assign(new Error(`${key} quá dài (>300)`), { code: 400 });
    }
    const row = db.prepare('SELECT value FROM settings WHERE scope=? AND key=?').get(scope, key);
    before[key] = row ? JSON.parse(row.value) : null;
    after[key] = v;
  }

  backupDb(db);
  const ts = now();
  const up = db.prepare('INSERT INTO settings(scope, key, value, updated_ts) VALUES (?, ?, ?, ?) ' +
    'ON CONFLICT(scope, key) DO UPDATE SET value=excluded.value, updated_ts=excluded.updated_ts');
  db.exec('BEGIN');
  try {
    for (const [key, v] of Object.entries(after)) {
      up.run(scope, key, JSON.stringify(v), ts);
    }
    addHistory(db, 'settings', 'update', before, after);
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  return { ok: true, scope, keys: Object.keys(after) };
}

// --- Catalog: list + chi tiết ------------------------------------------------------
const TYPE_ORDER = null; // sắp theo tên trong UI

// Danh sách cho CMS: cùng điều kiện lọc với export_catalog.py (is_sale=1, có ảnh
// đã tải HOẶC có override img; hidden không loại khỏi list — CMS cần thấy để unhide).
function catalogList(db, flowers) {
  const overrides = new Map();
  for (const r of db.prepare('SELECT * FROM catalog_overrides').all()) overrides.set(r.flower_id, r);
  const manual = db.prepare('SELECT * FROM catalog_manual ORDER BY created_ts DESC, id DESC').all();
  // Watermark: kết quả quét + ảnh clean đã duyệt + job mới nhất (mới ghi đè cũ)
  const wmScan = new Map();
  for (const r of db.prepare('SELECT * FROM wm_scan').all()) wmScan.set(r.flower_id, r);
  const cleanImg = new Map();
  for (const r of db.prepare('SELECT * FROM clean_imgs').all()) cleanImg.set(r.flower_id, r);
  const wmJob = new Map();
  for (const r of db.prepare('SELECT * FROM wm_jobs ORDER BY id').all()) {
    syncWmJob(db, r);   // đồng bộ status.json + result.json trước khi trả UI
    wmJob.set(r.flower_id, r);
  }

  let rows = [];
  if (flowers) {
    const ovImgIds = [...overrides.values()].filter((ov) => ov.img).map((ov) => ov.flower_id);
    const orClause = ovImgIds.length ? ` OR f.id IN (${ovImgIds.join(',')})` : '';
    rows = flowers.prepare(`
      SELECT f.id, f.flower_name, f.flower_type, f.price_vnd, f.price_text, f.unit, f.caption,
             f.posted_ts, f.confidence,
             (SELECT COUNT(*) FROM media m WHERE m.flower_id=f.id AND m.downloaded=1 AND m.kind='image') AS n_img,
             (SELECT m.local_path FROM media m WHERE m.flower_id=f.id AND m.downloaded=1 AND m.kind='image' ORDER BY m.id LIMIT 1) AS main_img,
             (SELECT m.vlm_note FROM media m WHERE m.flower_id=f.id AND m.vlm_note IS NOT NULL AND m.vlm_note != '' ORDER BY m.id LIMIT 1) AS vlm_note
      FROM flowers f
      WHERE f.is_sale=1
        AND (f.id IN (SELECT DISTINCT flower_id FROM media WHERE downloaded=1 AND kind='image')${orClause})
      ORDER BY f.posted_ts DESC, f.id DESC
    `).all();
  }

  return {
    flowers: rows.map((r) => {
      const ov = overrides.get(r.id) || null;
      const ws = wmScan.get(r.id) || null;
      const cl = cleanImg.get(r.id) || null;
      const wj = wmJob.get(r.id) || null;
      return {
        id: r.id,
        name: r.flower_name,
        dbType: r.flower_type,
        priceVnd: r.price_vnd,
        priceText: r.price_text,
        unit: r.unit,
        caption: r.caption,
        postedTs: r.posted_ts,
        confidence: r.confidence,
        nImg: r.n_img,
        mainImg: r.main_img,          // local_path thô (tương đối theo gốc sync) — null nếu chưa có ảnh
        vlmNote: r.vlm_note,
        // Watermark: quét chưa / có bị flag / đã có ảnh clean duyệt rồi
        wm: ws ? { hasWm: !!ws.has_wm, where: ws.wm_where, conf: ws.conf, scannedTs: ws.scanned_ts } : null,
        clean: cl ? cl.img : null,    // 'uploads/clean/p<id>.<ext>' hoặc null
        wmJob: wj ? { id: wj.id, status: wj.status, jobName: wj.job_name } : null,
        override: ov ? {
          name: ov.name, type: ov.type, price: ov.price, unit: ov.unit,
          img: ov.img, hidden: !!ov.hidden, note: ov.note, updatedTs: ov.updated_ts,
        } : null,
      };
    }),
    manual,
    overridesCount: overrides.size,
  };
}

function flowerDetail(db, flowers, id) {
  const ov = db.prepare('SELECT * FROM catalog_overrides WHERE flower_id=?').get(id) || null;
  let flower = null;
  let media = [];
  if (flowers) {
    flower = flowers.prepare('SELECT * FROM flowers WHERE id=?').get(id) || null;
    media = flowers.prepare(`
      SELECT id, kind, local_path, downloaded, vlm_note, vlm_status, size_bytes
      FROM media WHERE flower_id=? ORDER BY id
    `).all(id);
  }
  return { flower, media, override: ov };
}

// --- Override CRUD -------------------------------------------------------------------
function validateOverrideFields(body) {
  const out = {};
  const str = (v, max, label) => {
    if (v === null || v === undefined || v === '') return null;
    const s = String(v).trim();
    if (!s) return null;
    if (s.length > max) throw Object.assign(new Error(`${label} quá dài`), { code: 400 });
    return s;
  };
  out.name = str(body.name, 120, 'Tên');
  out.type = str(body.type, 40, 'Loại hoa');
  out.unit = str(body.unit, 20, 'Đơn vị');
  out.note = str(body.note, 500, 'Ghi chú');
  if (body.price !== null && body.price !== undefined && body.price !== '') {
    out.price = Number(body.price);
    if (!Number.isInteger(out.price) || out.price < 1000 || out.price > 5_000_000) {
      throw Object.assign(new Error('Giá phải là số ≥ 1.000 và ≤ 5.000.000'), { code: 400 });
    }
  } else out.price = null;
  out.hidden = body.hidden ? 1 : 0;
  if (body.img !== undefined) {
    out.img = body.img === null || body.img === '' ? null : String(body.img).trim();
    if (out.img) {
      const base = out.img.startsWith('uploads/') ? HERE : SYNC_BASE;
      const p = safeJoin(base, out.img);
      if (!p || !fs.existsSync(p)) throw Object.assign(new Error('Ảnh không tồn tại: ' + out.img), { code: 400 });
    }
  }
  return out;
}

function putOverride(req, res, db, flowerId) {
  const body = parseJsonBody(req._body);
  const fields = validateOverrideFields(body);
  // img không gửi = giữ nguyên; gửi null = xoá override ảnh
  if (body.img === undefined) {
    const cur = db.prepare('SELECT img FROM catalog_overrides WHERE flower_id=?').get(flowerId);
    fields.img = cur ? cur.img : null;
    fields._imgUnset = true;
  }
  const before = db.prepare('SELECT * FROM catalog_overrides WHERE flower_id=?').get(flowerId) || null;
  const ts = now();

  backupDb(db);
  db.exec('BEGIN');
  try {
    const hasAny = fields.name || fields.type || fields.price !== null || fields.unit || fields.img || fields.note || fields.hidden;
    if (hasAny || before) {
      db.prepare(`
        INSERT INTO catalog_overrides(flower_id, name, type, price, unit, img, hidden, note, updated_ts)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(flower_id) DO UPDATE SET
          name=excluded.name, type=excluded.type, price=excluded.price, unit=excluded.unit,
          img=excluded.img, hidden=excluded.hidden, note=excluded.note, updated_ts=excluded.updated_ts
      `).run(flowerId, fields.name, fields.type, fields.price, fields.unit, fields.img, fields.hidden, fields.note, ts);
    }
    // nếu tất cả field null + hidden=0 + không có override cũ → xoá luôn cho gọn
    if (!hasAny && before) {
      db.prepare('DELETE FROM catalog_overrides WHERE flower_id=?').run(flowerId);
    }
    addHistory(db, 'override', before ? 'update' : 'create', before, { flower_id: flowerId, ...fields });
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  return { ok: true, flowerId };
}

// --- Manual CRUD ----------------------------------------------------------------------
function nextManualId(db) {
  let max = 0;
  for (const r of db.prepare("SELECT id FROM catalog_manual WHERE id LIKE 'm%'").all()) {
    const n = parseInt(r.id.slice(1), 10);
    if (Number.isFinite(n) && n > max) max = n;
  }
  return 'm' + (max + 1);
}

function validateManual(body, { partial }) {
  const out = {};
  const req = (v, label, max) => {
    const s = String(v ?? '').trim();
    if (!s) throw Object.assign(new Error(`${label} không được trống`), { code: 400 });
    if (s.length > max) throw Object.assign(new Error(`${label} quá dài`), { code: 400 });
    return s;
  };
  if (!partial || body.name !== undefined) out.name = req(body.name, 'Tên mẫu', 120);
  if (!partial || body.type !== undefined) out.type = req(body.type, 'Loại hoa', 40);
  if (!partial || body.price !== undefined) {
    out.price = Number(body.price);
    if (!Number.isInteger(out.price) || out.price < 1000 || out.price > 5_000_000) {
      throw Object.assign(new Error('Giá phải là số ≥ 1.000 và ≤ 5.000.000'), { code: 400 });
    }
  }
  if (!partial || body.unit !== undefined) out.unit = req(body.unit || 'bó', 'Đơn vị', 20);
  if (body.img !== undefined) {
    out.img = req(body.img, 'Ảnh', 300);
    if (!out.img.startsWith('uploads/') || !fs.existsSync(safeJoin(HERE, out.img))) {
      throw Object.assign(new Error('Ảnh phải là file đã upload'), { code: 400 });
    }
  }
  if (body.note !== undefined) {
    out.note = body.note === null || body.note === '' ? null : req(body.note, 'Ghi chú', 500);
  }
  if (body.hidden !== undefined) out.hidden = body.hidden ? 1 : 0;
  return out;
}

function postManual(req, res, db) {
  const body = parseJsonBody(req._body);
  const f = validateManual(body, { partial: false });
  const id = nextManualId(db);
  const ts = now();
  backupDb(db);
  db.exec('BEGIN');
  try {
    db.prepare(`INSERT INTO catalog_manual(id, name, type, price, unit, img, hidden, note, created_ts, updated_ts)
                VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`)
      .run(id, f.name, f.type, f.price, f.unit, f.img, f.note, ts, ts);
    addHistory(db, 'manual', 'create', null, { id, ...f });
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  return { ok: true, id };
}

function putManual(req, res, db, id) {
  const body = parseJsonBody(req._body);
  const before = db.prepare('SELECT * FROM catalog_manual WHERE id=?').get(id);
  if (!before) throw Object.assign(new Error('Không tìm thấy mẫu ' + id), { code: 404 });
  const f = validateManual({ ...before, ...body }, { partial: true });
  const ts = now();
  backupDb(db);
  db.exec('BEGIN');
  try {
    // validateManual nhận object merge nên f.note luôn được set; null = xoá ghi chú
    db.prepare(`UPDATE catalog_manual SET name=?, type=?, price=?, unit=?, img=?, hidden=?, note=?, updated_ts=? WHERE id=?`)
      .run(f.name, f.type, f.price, f.unit, f.img, f.hidden ?? before.hidden, f.note ?? null, ts, id);
    addHistory(db, 'manual', 'update', before, { id, ...f });
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  return { ok: true, id };
}

function deleteOverride(req, res, db, flowerId) {
  const before = db.prepare('SELECT * FROM catalog_overrides WHERE flower_id=?').get(flowerId);
  if (!before) throw Object.assign(new Error('Hoa ' + flowerId + ' không có override nào'), { code: 404 });
  backupDb(db);
  db.exec('BEGIN');
  try {
    db.prepare('DELETE FROM catalog_overrides WHERE flower_id=?').run(flowerId);
    addHistory(db, 'override', 'delete', before, { flower_id: flowerId });
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  return { ok: true };
}

// Bulk ẩn/hiện — chọn nhiều dòng trong admin danh mục.
// Chỉ chạm vào cột `hidden` (+ updated_ts), giữ nguyên các field override khác.
// Hoa chưa có override mà "Hiện" → bỏ qua (đang hiện sẵn, khỏi tạo override rác).
function bulkHidden(req, res, db) {
  const body = parseJsonBody(req._body);
  const hidden = body.hidden ? 1 : 0;
  const flowerIds = [...new Set((Array.isArray(body.flowers) ? body.flowers : [])
    .map(Number).filter((n) => Number.isInteger(n) && n > 0))];
  const manualIds = [...new Set((Array.isArray(body.manual) ? body.manual : [])
    .map((s) => String(s).trim()).filter((s) => /^m\d+$/.test(s)))];
  if (!flowerIds.length && !manualIds.length) {
    throw Object.assign(new Error('Chưa chọn dòng nào'), { code: 400 });
  }
  if (flowerIds.length + manualIds.length > 500) {
    throw Object.assign(new Error('Quá nhiều — mỗi lần tối đa 500 dòng'), { code: 400 });
  }

  backupDb(db);
  let changed = 0;
  db.exec('BEGIN');
  try {
    const ts = now();
    const getOv = db.prepare('SELECT * FROM catalog_overrides WHERE flower_id=?');
    const upOv = db.prepare(`
      INSERT INTO catalog_overrides(flower_id, name, type, price, unit, img, hidden, note, updated_ts)
      VALUES (?, NULL, NULL, NULL, NULL, NULL, ?, NULL, ?)
      ON CONFLICT(flower_id) DO UPDATE SET hidden=excluded.hidden, updated_ts=excluded.updated_ts
    `);
    for (const id of flowerIds) {
      const before = getOv.get(id) || null;
      if (before && before.hidden === hidden) continue;   // đã đúng trạng thái
      if (!before && hidden === 0) continue;              // chưa có override = đang hiện
      upOv.run(id, hidden, ts);
      addHistory(db, 'override', before ? 'update' : 'create', before, { flower_id: id, hidden });
      changed++;
    }
    const getM = db.prepare('SELECT * FROM catalog_manual WHERE id=?');
    const upM = db.prepare('UPDATE catalog_manual SET hidden=?, updated_ts=? WHERE id=?');
    for (const id of manualIds) {
      const before = getM.get(id) || null;
      if (!before || before.hidden === hidden) continue;
      upM.run(hidden, ts, id);
      addHistory(db, 'manual', 'update', before, { id, hidden });
      changed++;
    }
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  return { ok: true, changed };
}

function deleteManual(req, res, db, id) {
  const before = db.prepare('SELECT * FROM catalog_manual WHERE id=?').get(id);
  if (!before) throw Object.assign(new Error('Không tìm thấy mẫu ' + id), { code: 404 });
  backupDb(db);
  db.exec('BEGIN');
  try {
    db.prepare('DELETE FROM catalog_manual WHERE id=?').run(id);
    addHistory(db, 'manual', 'delete', before, { id });
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  return { ok: true };
}

// --- Upload (base64 JSON) ---------------------------------------------------------------
const MAGIC = [
  { ext: '.jpg', check: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  { ext: '.png', check: (b) => b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 },
  { ext: '.webp', check: (b) => b.slice(0, 4).toString('latin1') === 'RIFF' && b.slice(8, 12).toString('latin1') === 'WEBP' },
];

function postUpload(req, res, db) {
  const body = parseJsonBody(req._body);
  if (typeof body.data !== 'string') throw Object.assign(new Error('Thiếu data (base64)'), { code: 400 });
  const buf = Buffer.from(body.data, 'base64');
  if (!buf.length) throw Object.assign(new Error('File rỗng'), { code: 400 });
  if (buf.length > UPLOAD_MAX) throw Object.assign(new Error('Ảnh > 10MB'), { code: 413 });
  const m = MAGIC.find((x) => x.check(buf));
  if (!m) throw Object.assign(new Error('Chỉ nhận JPG/PNG/WEBP (đúng định dạng file)'), { code: 400 });
  fs.mkdirSync(UPLOADS, { recursive: true });
  const name = `${now()}-${crypto.randomBytes(4).toString('hex')}${m.ext}`;
  fs.writeFileSync(path.join(UPLOADS, name), buf, { mode: 0o644 });
  return { ok: true, img: `uploads/${name}`, size: buf.length };
}

// --- History + rollback -------------------------------------------------------------------
function rollback(req, res, db) {
  const body = parseJsonBody(req._body);
  const hid = Number(body.historyId);
  const h = db.prepare('SELECT * FROM history WHERE id=?').get(hid);
  if (!h) throw Object.assign(new Error('Không tìm thấy bản ghi lịch sử'), { code: 404 });
  const payload = JSON.parse(h.payload);
  const before = payload.before;
  if (before === null) {
    // hành động create → rollback = xoá
    if (h.scope === 'override') { backupDb(db); db.prepare('DELETE FROM catalog_overrides WHERE flower_id=?').run(payload.after?.flower_id); }
    else if (h.scope === 'manual') { backupDb(db); db.prepare('DELETE FROM catalog_manual WHERE id=?').run(payload.after?.id); }
    else throw Object.assign(new Error('Không thể rollback hành động này'), { code: 400 });
  } else {
    backupDb(db);
    db.exec('BEGIN');
    try {
      if (h.scope === 'override') {
        db.prepare(`INSERT INTO catalog_overrides(flower_id, name, type, price, unit, img, hidden, note, updated_ts)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT(flower_id) DO UPDATE SET name=excluded.name, type=excluded.type, price=excluded.price,
                      unit=excluded.unit, img=excluded.img, hidden=excluded.hidden, note=excluded.note, updated_ts=excluded.updated_ts`)
          .run(before.flower_id, before.name, before.type, before.price, before.unit, before.img, before.hidden, before.note, now());
      } else if (h.scope === 'manual') {
        db.prepare(`UPDATE catalog_manual SET name=?, type=?, price=?, unit=?, img=?, hidden=?, note=?, updated_ts=? WHERE id=?`)
          .run(before.name, before.type, before.price, before.unit, before.img, before.hidden, before.note, now(), before.id);
      } else if (h.scope === 'settings') {
        for (const [key, val] of Object.entries(before)) {
          if (val === null) continue;
          const scope = key === 'ship' ? 'ship' : (key === 'pageSize' ? 'display' : 'shop');
          db.prepare('INSERT INTO settings(scope, key, value, updated_ts) VALUES (?, ?, ?, ?) ' +
            'ON CONFLICT(scope, key) DO UPDATE SET value=excluded.value, updated_ts=excluded.updated_ts')
            .run(scope, key, JSON.stringify(val), now());
        }
      } else throw Object.assign(new Error('Không thể rollback scope này'), { code: 400 });
      addHistory(db, h.scope, 'rollback', payload, { rolledBack: hid });
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
  }
  return { ok: true, rolledBack: hid };
}

// --- Watermark pipeline ---------------------------------------------------------------
// Phase 0: wm_detect.py quét VLM (qwen4 :8082 — không cần gpu_swap).
// Phase 1: job Qwen Edit qua gpu_swap.sh + qwen_watcher.sh (detached, fire-and-forget).
// Review thủ công trong admin → approve copy ảnh vào uploads/clean/ (export dùng làm thumb).

function readJsonSafe(p) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; }
}

function tailLog(jobName, lines = 30) {
  try {
    const txt = fs.readFileSync(path.join(COMFY_JOBS, jobName, 'render.log'), 'utf8').trim();
    if (!txt) return null;
    return txt.split('\n').slice(-lines).join('\n');
  } catch { return null; }
}

// Đồng bộ row wm_jobs với status.json + result.json của job (gọi trước khi trả UI).
// 'approved'/'rejected' là quyết định người dùng — không ghi đè.
function syncWmJob(db, row) {
  if (!row || row.status === 'approved' || row.status === 'rejected') return row;
  const st = readJsonSafe(path.join(COMFY_JOBS, row.job_name, 'status.json'));
  if (!st) return row;                       // chưa launch / chưa có status
  if (st.status === 'done') {
    const res = readJsonSafe(path.join(HERE, row.out_dir, 'result.json'));
    const img = res && Array.isArray(res.images) && res.images[0] ? res.images[0] : null;
    if (img && fs.existsSync(img)) {
      const rel = path.relative(HERE, img).split(path.sep).join('/');
      if (row.status !== 'done' || row.result_img !== rel) {
        db.prepare('UPDATE wm_jobs SET status=?, result_img=?, err=NULL, updated_ts=? WHERE id=?')
          .run('done', rel, now(), row.id);
        row.status = 'done'; row.result_img = rel; row.err = null;
      }
      return row;
    }
    return row;                              // Comfy báo done nhưng chưa thấy file — chờ lượt poll sau
  }
  if (st.status === 'failed') {
    const err = String(st.error || tailLog(row.job_name) || 'job thất bại').slice(0, 500);
    if (row.status !== 'failed') {
      db.prepare('UPDATE wm_jobs SET status=?, err=?, updated_ts=? WHERE id=?').run('failed', err, now(), row.id);
      row.status = 'failed'; row.err = err;
    }
    return row;
  }
  row._live = st.status;                     // queued|stopping_qwen4|starting_comfy|running|...
  return row;
}

function wmJobView(row) {
  return {
    id: row.id,
    flowerId: row.flower_id,
    seed: row.seed,
    jobName: row.job_name,
    status: row._live && !['done', 'failed'].includes(row.status) ? row._live : row.status,
    srcImg: row.src_img,
    outDir: row.out_dir,
    resultImg: row.result_img,
    resultUrl: row.result_img ? '/' + row.result_img : null,
    err: row.err,
    createdTs: row.created_ts,
    updatedTs: row.updated_ts,
  };
}

// --- Phase 0: quét watermark (wm_detect.py detached) --------------------------------
let wmScanRunning = false;

function postWmScan(req, res) {
  if (wmScanRunning) return json(res, 409, { error: 'Đang có đợt quét chạy — chờ hoàn tất rồi quét tiếp' });
  const body = parseJsonBody(req._body);
  const args = [WM_DETECT];
  if (body.all) args.push('--all');
  wmScanRunning = true;
  let child;
  try {
    child = spawn('python3', args, { cwd: HERE, detached: true, stdio: 'ignore' });
  } catch (e) {
    wmScanRunning = false;
    throw Object.assign(new Error('Không spawn được wm_detect.py: ' + e.message), { code: 500 });
  }
  child.on('exit', () => { wmScanRunning = false; });
  child.unref();
  return json(res, 200, { ok: true, pid: child.pid, all: !!body.all });
}

function wmScanStatus(db) {
  const scanned = db.prepare('SELECT COUNT(*) c FROM wm_scan').get().c;
  const flagged = db.prepare('SELECT COUNT(*) c FROM wm_scan WHERE has_wm=1').get().c;
  const open = db.prepare(`
    SELECT COUNT(*) c FROM wm_scan s
    WHERE s.has_wm=1
      AND NOT EXISTS (SELECT 1 FROM clean_imgs c WHERE c.flower_id=s.flower_id)
  `).get().c;
  return { ok: true, running: wmScanRunning, scanned, flagged, flaggedOpen: open };
}

// --- Phase 1: job gỡ watermark (Qwen Edit qua gpu_swap) ------------------------------
function resolveWmSource(db, flowers, flowerId) {
  // Ưu tiên giống export_catalog: override img > main_img (media id nhỏ nhất)
  const ov = db.prepare('SELECT img FROM catalog_overrides WHERE flower_id=?').get(flowerId);
  let rel = ov && ov.img ? ov.img : null;
  if (!rel && flowers) {
    const m = flowers.prepare(
      "SELECT local_path FROM media WHERE flower_id=? AND downloaded=1 AND kind='image' ORDER BY id LIMIT 1"
    ).get(flowerId);
    rel = m ? m.local_path : null;
  }
  if (!rel) throw Object.assign(new Error(`Hoa #${flowerId} chưa có ảnh nào để gỡ watermark`), { code: 400 });
  const base = rel.startsWith('uploads/') ? HERE : SYNC_BASE;
  const abs = safeJoin(base, rel);
  if (!abs || !fs.existsSync(abs)) throw Object.assign(new Error('Ảnh nguồn không tồn tại: ' + rel), { code: 400 });
  return { rel, abs };
}

function postWmJob(req, res, db) {
  const body = parseJsonBody(req._body);
  const flowerId = Number(body.flower_id);
  if (!Number.isInteger(flowerId) || flowerId <= 0) {
    throw Object.assign(new Error('flower_id không hợp lệ'), { code: 400 });
  }
  const active = db.prepare("SELECT job_name FROM wm_jobs WHERE flower_id=? AND status IN ('queued','running')").get(flowerId);
  if (active) throw Object.assign(new Error(`Hoa #${flowerId} đang có job ${active.job_name} chạy — chờ hoàn tất`), { code: 409 });

  const flowers = openFlowers();
  let target;
  try { target = resolveWmSource(db, flowers, flowerId); } finally { flowers?.close(); }

  const seed = Number.isInteger(body.seed) ? body.seed : Math.floor(Math.random() * 2147483647);
  const jobName = `wm-${flowerId}-${now()}`;
  const outRel = path.posix.join('uploads', 'wm', jobName) + '/';
  const outAbs = path.join(HERE, outRel);
  fs.mkdirSync(outAbs, { recursive: true });

  const ts = now();
  const info = db.prepare(
    `INSERT INTO wm_jobs(flower_id, seed, job_name, status, src_img, out_dir, created_ts, updated_ts)
     VALUES (?, ?, ?, 'queued', ?, ?, ?, ?)`
  ).run(flowerId, seed, jobName, target.rel, outRel, ts, ts);
  const jobId = Number(info.lastInsertRowid);

  // Launch detached: gpu_swap.sh tắt qwen4 → make edit-image → bật qwen4 lại.
  // spawn argv array (gpu_swap exec thẳng, không qua shell) — prompt tiếng Việt + space an toàn.
  let gpuErr = null;
  try {
    const gpu = spawn(GPU_SWAP, ['--name', jobName, '--delay', '10', '--', 'make',
      'edit-image',
      `IMAGE=${target.abs}`,
      `QWEN_PROMPT=${WM_PROMPT}`,
      `OUTPUT_DIR=${outAbs}`,
      `SEED=${seed}`,
    ], { cwd: COMFY_CLIENT, detached: true, stdio: 'ignore' });
    gpu.on('error', (e) => { gpuErr = e.message; });
    gpu.unref();

    // Watcher: poll health qwen4, khi sống lại inject prompt vào session OpenCode
    // (sessionId đọc từ wake_session.json — agent tự đọc status.json + result.json).
    const wake = readJsonSafe(WAKE_SESSION_FILE);
    if (wake && wake.sessionId) {
      const cfgFile = path.join(KOC_TOOLS, `watcher_${jobName}.json`);
      fs.writeFileSync(cfgFile, JSON.stringify({
        sessionId: wake.sessionId,
        message: `qwen4 đã live lại. Kiểm tra job gỡ watermark CMS Thu Ngân: `
          + `cat ~/wspace/comfy-client/jobs/${jobName}/status.json rồi xem kết quả `
          + `(/home/phserver/opencode-workspace/first-repo/thungan-floral-cms/${outRel}result.json — nếu có), `
          + `báo cáo kết quả cho user rồi làm tiếp phần còn lại.`,
        jobName,
        fireAfterSec: 0,
      }, null, 2));
      const w = spawn('bash', [path.join(KOC_TOOLS, 'qwen_watcher.sh'), cfgFile], { detached: true, stdio: 'ignore' });
      w.on('error', () => { /* watcher lỗi thì UI vẫn tự poll */ });
      w.unref();
    } else {
      console.warn(`[cms] ${jobName}: thiếu ${WAKE_SESSION_FILE} — không wake được session (UI tự poll job)`);
    }
  } catch (e) {
    gpuErr = e.message;
  }

  backupDb(db);
  addHistory(db, 'wm', 'job', null, { flowerId, jobId, jobName, seed, src: target.rel, launchError: gpuErr || undefined });
  if (gpuErr) {
    db.prepare("UPDATE wm_jobs SET status='failed', err=?, updated_ts=? WHERE id=?").run('Launch thất bại: ' + gpuErr, now(), jobId);
    return json(res, 500, { ok: false, error: 'Không launch được job: ' + gpuErr, jobId });
  }
  return json(res, 200, {
    ok: true,
    job: { id: jobId, flowerId, jobName, status: 'queued', srcImg: target.rel, seed, outDir: outRel },
  });
}

function wmJobsList(db) {
  const rows = db.prepare('SELECT * FROM wm_jobs ORDER BY id DESC LIMIT 50').all();
  for (const r of rows) syncWmJob(db, r);
  return { ok: true, jobs: rows.map(wmJobView) };
}

function wmJobOne(db, id) {
  const row = db.prepare('SELECT * FROM wm_jobs WHERE id=?').get(id);
  if (!row) throw Object.assign(new Error('Không tìm thấy job'), { code: 404 });
  syncWmJob(db, row);
  return { ok: true, job: wmJobView(row) };
}

// --- Review: approve (copy vào uploads/clean/) / reject ------------------------------
function wmDecision(req, res, db, decision) {
  const body = parseJsonBody(req._body);
  const jobId = Number(body.job_id);
  const row = db.prepare('SELECT * FROM wm_jobs WHERE id=?').get(jobId);
  if (!row) throw Object.assign(new Error('Không tìm thấy job'), { code: 404 });
  syncWmJob(db, row);

  if (decision === 'approve') {
    if (row.status !== 'done' || !row.result_img) {
      throw Object.assign(new Error('Job chưa xong hoặc không có ảnh kết quả'), { code: 409 });
    }
    const srcAbs = path.join(HERE, row.result_img);
    if (!fs.existsSync(srcAbs)) throw Object.assign(new Error('File kết quả không tồn tại: ' + row.result_img), { code: 409 });
    const ext = path.extname(srcAbs).toLowerCase() || '.png';
    const cleanRel = path.posix.join('uploads', 'clean', `p${row.flower_id}${ext}`);
    const cleanAbs = path.join(HERE, cleanRel);
    fs.mkdirSync(path.dirname(cleanAbs), { recursive: true });
    fs.copyFileSync(srcAbs, cleanAbs);
    backupDb(db);
    db.prepare(`INSERT INTO clean_imgs(flower_id, img, job_id, created_ts) VALUES (?,?,?,?)
                ON CONFLICT(flower_id) DO UPDATE SET img=excluded.img, job_id=excluded.job_id, created_ts=excluded.created_ts`)
      .run(row.flower_id, cleanRel, jobId, now());
    db.prepare("UPDATE wm_jobs SET status='approved', updated_ts=? WHERE id=?").run(now(), jobId);
    addHistory(db, 'wm', 'approve', null, { flowerId: row.flower_id, jobId, img: cleanRel });
    return json(res, 200, { ok: true, clean: cleanRel });
  }

  backupDb(db);
  db.prepare("UPDATE wm_jobs SET status='rejected', updated_ts=? WHERE id=?").run(now(), jobId);
  addHistory(db, 'wm', 'reject', null, { flowerId: row.flower_id, jobId });
  return json(res, 200, { ok: true });
}

// --- Publish -------------------------------------------------------------------------------
let publishing = false;

function doPublish(req, res) {
  if (publishing) return json(res, 409, { error: 'Đang có job "Lên site" chạy — chờ một chút' });
  publishing = true;
  const ts = now();
  // Lưu ý: callback chạy sau khi route() đã đóng db — phải mở connection riêng,
  // và bọc try/catch để lỗi ghi log không thành uncaughtException (crash site).
  execFile('python3', [EXPORTER], {
    cwd: HERE,
    timeout: 300_000,
    maxBuffer: 10 * 1024 * 1024,
    env: Object.assign({}, process.env, {
      FLOWERS_DB,
      MEDIA_DIR,
      BRAND_DIR: process.env.BRAND_DIR || BRAND_DIR,
      FRONTEND_DIR: process.env.FRONTEND_DIR || FRONTEND_DIR,
    }),
  }, (err, stdout, stderr) => {
    publishing = false;
    const m = /catalog\.js \((\d+) items\)/.exec(stdout || '');
    const count = m ? Number(m[1]) : null;
    const ok = !err;
    // Export xong → copy catalog.js + images/ sang web root production (frontend-v1).
    let copyErr = null;
    if (ok) {
      try {
        fs.mkdirSync(path.join(WEBROOT, 'images'), { recursive: true });
        fs.copyFileSync(path.join(FRONTEND_DIR, 'catalog.js'), path.join(WEBROOT, 'catalog.js'));
        fs.cpSync(path.join(FRONTEND_DIR, 'images'), path.join(WEBROOT, 'images'), { recursive: true });
      } catch (e) {
        copyErr = e.message;
        console.error('[cms] copy sang web root thất bại:', e.message);
      }
    }
    try {
      const db2 = openCms();
      try {
        db2.prepare('INSERT INTO publish_log(ts, status, items_count) VALUES (?, ?, ?)').run(ts, ok ? 'ok' : 'fail', count);
        addHistory(db2, 'publish', ok ? 'publish' : 'fail', null, { items: count, stderr: ok ? undefined : String(stderr || err?.message || '').slice(0, 500) });
      } finally { db2.close(); }
    } catch (e) {
      console.error('[cms] ghi publish_log thất bại:', e.message);
    }
    if (ok) {
      return json(res, 200, { ok: true, items: count, warning: copyErr || undefined });
    }
    return json(res, 500, { ok: false, error: 'Export thất bại', stderr: String(stderr || err?.message || '').slice(0, 800) });
  });
  return undefined; // đã async — không trả json ở đây
}

// --- Password change --------------------------------------------------------------------------
function changePassword(req, res, db) {
  const body = parseJsonBody(req._body);
  const row = db.prepare('SELECT hash, salt FROM cms_auth WHERE id=1').get();
  if (!row) throw Object.assign(new Error('Chưa có mật khẩu'), { code: 500 });
  if (!crypto.timingSafeEqual(Buffer.from(scryptHash(String(body.current || ''), row.salt), 'hex'), Buffer.from(row.hash, 'hex'))) {
    throw Object.assign(new Error('Mật khẩu hiện tại sai'), { code: 400 });
  }
  const next = String(body.next || '');
  if (next.length < 8) throw Object.assign(new Error('Mật khẩu mới ≥ 8 ký tự'), { code: 400 });
  const salt = crypto.randomBytes(16).toString('hex');
  db.prepare('UPDATE cms_auth SET hash=?, salt=?, updated_ts=? WHERE id=1')
    .run(scryptHash(next, salt), salt, now());
  return { ok: true };
}

// --- Static: /admin + uploads + sync-media ------------------------------------------------------
function serveAdmin(pathname, res) {
  let rel = pathname === '/admin' || pathname === '/admin/' ? 'admin.html' : pathname.replace(/^\/admin\/?/, '');
  if (rel.includes('..')) { res.writeHead(403); return res.end('Forbidden'); }
  const file = safeJoin(ADMIN_DIR, rel);
  if (!file) { res.writeHead(403); return res.end('Forbidden'); }
  // HTML luôn no-cache (deploy có hiệu lực ngay); asset giữ 300s + ?v= trong admin.html
  const isHtml = rel.endsWith('.html');
  sendFile(res, file, isHtml ? 'no-cache' : 'public, max-age=300');
}

function serveUploads(pathname, res) {
  const rel = pathname.replace(/^\/uploads\/?/, '');
  const file = safeJoin(UPLOADS, rel);
  if (!file || !fs.existsSync(file)) { res.writeHead(404); return res.end('404'); }
  sendFile(res, file, 'public, max-age=86400');
}

// Ảnh flowers.db / override img ('media/...', 'frames/...') — tương đối theo SYNC_BASE
function serveSyncMedia(pathname, res) {
  const rel = pathname.replace(/^\/sync-media\/?/, '');
  const file = safeJoin(SYNC_BASE, rel);
  if (!file || !fs.existsSync(file) || !fs.statSync(file).isFile()) { res.writeHead(404); return res.end('404'); }
  sendFile(res, file, 'public, max-age=86400');
}

// --- Public /api/shop (site đọc, không cần đăng nhập) ---------------------------------------------
function publicShop(res) {
  const db = openCms();
  try {
    const out = { shop: {}, ship: null, display: {}, ts: now() };
    for (const r of db.prepare("SELECT key, value FROM settings WHERE scope='shop'").all()) {
      out.shop[r.key] = JSON.parse(r.value);
    }
    const shipRow = db.prepare("SELECT value, updated_ts FROM settings WHERE scope='ship' AND key='ship'").get();
    if (shipRow) { out.ship = JSON.parse(shipRow.value); out.shipTs = shipRow.updated_ts; }
    for (const r of db.prepare("SELECT key, value FROM settings WHERE scope='display'").all()) {
      out.display[r.key] = JSON.parse(r.value);
    }
    return json(res, 200, out, { 'Cache-Control': 'no-cache' });
  } finally { db.close(); }
}

// --- Router -------------------------------------------------------------------------------------
function handle(req, res, pathname) {
  const ip = (req.socket.remoteAddress || '?').replace('::ffff:', '');

  // Static & media (public)
  if (pathname === '/admin' || pathname.startsWith('/admin/')) { serveAdmin(pathname, res); return true; }
  if (pathname.startsWith('/uploads/')) { serveUploads(pathname, res); return true; }
  if (pathname.startsWith('/sync-media/')) { serveSyncMedia(pathname, res); return true; }
  if (pathname === '/api/shop') { publicShop(res); return true; }

  // Authenticated JSON API — đọc body trước (cần cho login/ mutations)
  if (!pathname.startsWith('/api/')) return false;

  readBody(req).then((body) => {
    req._body = body;
    route(req, res, pathname, ip);
  }).catch((e) => {
    // socket có thể đã bị destroy (vd body quá lớn) — không ghi vào đó
    if (!res.writableEnded && !res.destroyed) {
      json(res, e.code || 500, { error: e.message || 'Lỗi server' });
    }
  });
  return true;
}

function route(req, res, pathname, ip) {
  const m = req.method;

  // --- public: login/logout ---
  // handleLogin tự gửi response ở mọi nhánh — gọi thẳng, KHÔNG bọc json() ngoài
  // (bọc ngoài sẽ writeHead lần 2 → ERR_HTTP_HEADERS_SENT)
  if (pathname === '/api/login' && m === 'POST') return handleLogin(req, res, ip);
  if (pathname === '/api/logout' && m === 'POST') {
    const s = getSession(req);
    if (s) sessions.delete(s.token);
    res.setHeader('Set-Cookie', 'cms_sess=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0');
    return json(res, 200, { ok: true });
  }

  // --- everything below requires session ---
  const needCsrf = m !== 'GET';
  const sess = requireAuth(req, res, needCsrf);
  if (!sess) return;

  let db;
  try {
    db = openCms();
  } catch (e) {
    return json(res, 500, { error: 'Không mở được cms.db: ' + e.message });
  }

  try {
    // Overview cho trang admin
    if (pathname === '/api/cms/overview' && m === 'GET') {
      const lastPub = db.prepare("SELECT MAX(ts) AS ts FROM publish_log WHERE status='ok'").get().ts;
      let unpublished;
      if (lastPub) {
        unpublished =
          db.prepare('SELECT COUNT(*) c FROM catalog_overrides WHERE updated_ts > ?').get(lastPub).c +
          db.prepare('SELECT COUNT(*) c FROM catalog_manual WHERE updated_ts > ? OR created_ts > ?').get(lastPub, lastPub).c;
      } else {
        unpublished =
          db.prepare('SELECT COUNT(*) c FROM catalog_overrides').get().c +
          db.prepare('SELECT COUNT(*) c FROM catalog_manual').get().c;
      }
      const settings = { shop: {}, ship: null, display: {} };
      for (const r of db.prepare("SELECT scope, key, value FROM settings").all()) {
        const v = JSON.parse(r.value);
        if (r.scope === 'ship') settings.ship = v; else settings[r.scope][r.key] = v;
      }
      const history = db.prepare('SELECT id, scope, action, actor, ts, payload FROM history ORDER BY id DESC LIMIT 15').all()
        .map((h) => ({ id: h.id, scope: h.scope, action: h.action, actor: h.actor, ts: h.ts, payload: JSON.parse(h.payload) }));
      const lastPublishRow = db.prepare('SELECT * FROM publish_log ORDER BY id DESC LIMIT 1').get() || null;
      return json(res, 200, {
        ok: true, csrf: sess.csrf, settings, unpublished, lastPublish: lastPub,
        lastPublishRow, history,
      });
    }

    // Catalog list (flowers.db read-only + cms.db)
    if (pathname === '/api/cms/catalog' && m === 'GET') {
      const flowers = openFlowers();
      try {
        return json(res, 200, catalogList(db, flowers));
      } finally { flowers?.close(); }
    }

    // Chi tiết 1 hoa (gallery + VLM note)
    let mm = pathname.match(/^\/api\/cms\/flower\/(\d+)$/);
    if (mm && m === 'GET') {
      const flowers = openFlowers();
      try {
        return json(res, 200, flowerDetail(db, flowers, Number(mm[1])));
      } finally { flowers?.close(); }
    }

    // Override CRUD
    mm = pathname.match(/^\/api\/cms\/flower\/(\d+)\/override$/);
    if (mm && m === 'PUT') {
      return json(res, 200, putOverride(req, res, db, Number(mm[1])));
    }
    if (mm && m === 'DELETE') {
      return json(res, 200, deleteOverride(req, res, db, Number(mm[1])));
    }

    // Bulk ẩn/hiện nhiều dòng (checkbox trong admin danh mục)
    if (pathname === '/api/cms/bulk-hidden' && m === 'POST') {
      return json(res, 200, bulkHidden(req, res, db));
    }

    // Manual CRUD
    if (pathname === '/api/cms/manual' && m === 'POST') {
      return json(res, 200, postManual(req, res, db));
    }
    mm = pathname.match(/^\/api\/cms\/manual\/(m\d+)$/);
    if (mm && m === 'PUT') {
      return json(res, 200, putManual(req, res, db, mm[1]));
    }
    if (mm && m === 'DELETE') {
      return json(res, 200, deleteManual(req, res, db, mm[1]));
    }

    // Settings
    if (pathname === '/api/cms/settings' && m === 'PUT') {
      return json(res, 200, putSettings(req, res, db));
    }

    // Upload
    if (pathname === '/api/cms/upload' && m === 'POST') {
      return json(res, 200, postUpload(req, res, db));
    }

    // History
    if (pathname === '/api/cms/history' && m === 'GET') {
      const rows = db.prepare('SELECT id, scope, action, actor, ts, payload FROM history ORDER BY id DESC LIMIT 100').all()
        .map((h) => ({ id: h.id, scope: h.scope, action: h.action, actor: h.actor, ts: h.ts, payload: JSON.parse(h.payload) }));
      return json(res, 200, { ok: true, history: rows });
    }
    if (pathname === '/api/cms/rollback' && m === 'POST') {
      return json(res, 200, rollback(req, res, db));
    }

    // Publish (async — trả về sau khi execFile xong; db đã đóng nên doPublish tự mở lại)
    if (pathname === '/api/cms/publish' && m === 'POST') {
      return doPublish(req, res);
    }

    // Đổi mật khẩu
    if (pathname === '/api/cms/password' && m === 'POST') {
      return json(res, 200, changePassword(req, res, db));
    }

    // --- Watermark pipeline ---
    if (pathname === '/api/cms/wm-scan' && m === 'POST') {
      return postWmScan(req, res);
    }
    if (pathname === '/api/cms/wm-scan-status' && m === 'GET') {
      return json(res, 200, wmScanStatus(db));
    }
    if (pathname === '/api/cms/wm-job' && m === 'POST') {
      return postWmJob(req, res, db);
    }
    if (pathname === '/api/cms/wm-jobs' && m === 'GET') {
      return json(res, 200, wmJobsList(db));
    }
    mm = pathname.match(/^\/api\/cms\/wm-job\/(\d+)$/);
    if (mm && m === 'GET') {
      return json(res, 200, wmJobOne(db, Number(mm[1])));
    }
    if (pathname === '/api/cms/wm-approve' && m === 'POST') {
      return wmDecision(req, res, db, 'approve');
    }
    if (pathname === '/api/cms/wm-reject' && m === 'POST') {
      return wmDecision(req, res, db, 'reject');
    }

    return json(res, 404, { error: 'Không tìm thấy endpoint' });
  } catch (e) {
    return json(res, e.code || 500, { error: e.message || 'Lỗi server' });
  } finally {
    db.close();
  }
}

// --- Bootstrap mật khẩu từ env (CMS_PASSWORD) ------------------------------------
// Chỉ seed khi cms_auth TRỐNG (lần chạy đầu / DB mới). Không bao giờ ghi đè
// mật khẩu đã đổi trong DB — đổi mật khẩu qua /api/cms/password.
(function ensureAuthFromEnv() {
  if (!process.env.CMS_PASSWORD) return;
  try {
    const db = openCms();
    try {
      const row = db.prepare('SELECT id FROM cms_auth WHERE id=1').get();
      if (!row) {
        const salt = crypto.randomBytes(16).toString('hex');
        db.prepare('INSERT INTO cms_auth(id, hash, salt, updated_ts) VALUES (1, ?, ?, ?)')
          .run(scryptHash(process.env.CMS_PASSWORD, salt), salt, now());
        console.log('[cms] đã seed mật khẩu admin từ CMS_PASSWORD (env)');
      }
    } finally { db.close(); }
  } catch (e) {
    console.error('[cms] không seed được CMS_PASSWORD:', e.message);
  }
})();

module.exports = { handle };
