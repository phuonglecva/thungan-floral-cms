// Admin Thu Ngân Floral — UI logic (không build step, plain JS).
// Nói chuyện với /api/* trong cms.js: login → csrf → CRUD + publish + history.
'use strict';

// ── State ────────────────────────────────────────────────────────────────────
const S = {
  csrf: null,
  tab: 'overview',
  ov: null,          // GET /api/cms/overview
  cat: null,         // GET /api/cms/catalog
  publishing: false,
  modalCleanup: null,
};

// ── Helpers ──────────────────────────────────────────────────────────────────
const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
));

const fmtVND = (n) => (n === null || n === undefined || n === '' ? '—'
  : Number(n).toLocaleString('vi-VN') + ' ₫');

const fmtTs = (ts) => (ts ? new Date(ts * 1000).toLocaleString('vi-VN', {
  hour: '2-digit', minute: '2-digit', day: '2-digit', month: '2-digit', year: 'numeric',
}) : '—');

const fmtDay = (ts) => (ts ? new Date(ts * 1000).toLocaleDateString('vi-VN', {
  day: '2-digit', month: '2-digit', year: 'numeric',
}) : '—');
const fmtTime = (ts) => (ts ? new Date(ts * 1000).toLocaleTimeString('vi-VN', {
  hour: '2-digit', minute: '2-digit',
}) : '—');

// Ảnh: override img 'uploads/…' → /uploads/…; còn lại → /sync-media/…
const UPLOAD_PREFIX = 'uploads/';
const imgUrl = (p) => (!p ? null
  : p.startsWith(UPLOAD_PREFIX) ? '/uploads/' + p.slice(UPLOAD_PREFIX.length)
    : '/sync-media/' + p);

// cleanName — phản chiếu export_catalog.py (dòng đầu, cắt giá, bỏ filler, hoa đầu)
const EMOJI_RE = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{1F1E6}-\u{1F1FF}\u{2B00}-\u{2BFF}\uFE0F\u2705\u2764\u2757\u2728\u2B50\u2795\u2796\u2797]+/gu;
const PRICE_CUT_RE = /\s*[:#]\s*\d|\s+\d[\d.,]*\s*(?:k|K)\b|\s*-\s*\d+\s*(?:k|K)\b/;
const FILLERS = [
  /nhà\s*vườn\s*vừa\s*cắt\s*hoa\s*về/gi, /nhà\s*em\s*mới\s*cắt\s*về/gi,
  /mới\s*cắt\s*về/gi, /vừa\s*cắt/gi, /đã\s*về\s*rồi/gi, /đã\s*về/gi,
  /hnay\s*e\s*về\s*hàng/gi, /siêu\s*tươi/gi, /siêu\s*vip/gi, /loại\s*vip/gi,
  /to\s*đẹp\s*quá/gi, /to\s*đẹp/gi, /đẹp\s*quá\s*ạ/gi, /đẹp\s*quá/gi,
  /cực\s*xinh\s*ạ/gi, /cực\s*xinh/gi, /tươi\s*đẹp\s*nha\s*các\s*bác\s*ơi/gi,
  /tươi\s*đẹp/gi, /nha\s*các\s*bác\s*ơi/gi, /cứng\s*cáp\s*ạ/gi,
  /hàng\s*cty\s*vip/gi, /cty\s*vip/gi, /hàng\s*đẹp/gi, /hang\s*dep/gi,
  /hôm\s*nay\s*ạ/gi, /loại\s*\d/gi,
];

function cleanName(raw, caption) {
  let text = String(raw || '').trim();
  if (text.length < 4) text = String(caption || '').trim().split('\n')[0].trim();
  text = text.replace(EMOJI_RE, ' ').replace(/\s+/g, ' ').trim();
  const m = PRICE_CUT_RE.exec(text);
  if (m) text = text.slice(0, m.index);
  for (const r of FILLERS) text = text.replace(r, ' ');
  text = text.replace(/\s+/g, ' ').trim()
    .replace(/^[\s,;:\-–—.]+/, '').replace(/[\s,;:\-–—.]+$/, '');
  return text ? text[0].toUpperCase() + text.slice(1) : text;
}

const flowerName = (f) => (f.override && f.override.name) || cleanName(f.name, f.caption) || ('Hoa #' + f.id);
const flowerType = (f) => (f.override && f.override.type) || f.dbType || 'khác';
const flowerPrice = (f) => (f.override && f.override.price !== null && f.override.price !== undefined)
  ? f.override.price : f.priceVnd;
const isLowConf = (f) => f.confidence !== null && f.confidence !== undefined && f.confidence < 0.72;
const isUnpublished = (f) => !!(f.override && S.ov && S.ov.lastPublish && f.override.updatedTs > S.ov.lastPublish);

// ── API ──────────────────────────────────────────────────────────────────────
async function api(method, path, body) {
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (method !== 'GET' && S.csrf) headers['x-csrf-token'] = S.csrf;
  const r = await fetch(path, {
    method,
    headers,
    credentials: 'same-origin',
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  let data = null;
  try { data = await r.json(); } catch { /* ignore */ }
  if (!r.ok) {
    const err = new Error((data && data.error) || ('Lỗi ' + r.status));
    err.status = r.status;
    throw err;
  }
  return data;
}

function toast(msg, kind) {
  const t = $('#toast');
  t.textContent = msg;
  t.className = 'toast' + (kind ? ' ' + kind : '');
  t.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { t.hidden = true; }, kind === 'err' ? 6000 : 3500);
}

// ── Modal ────────────────────────────────────────────────────────────────────
function openModal(html) {
  $('#modalBox').innerHTML = html;
  $('#modal').hidden = false;
}
function closeModal() {
  $('#modal').hidden = true;
  $('#modalBox').innerHTML = '';
  if (S.modalCleanup) { S.modalCleanup(); S.modalCleanup = null; }
}
$('#modal').addEventListener('click', (e) => { if (e.target === $('#modal')) closeModal(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('#modal').hidden) closeModal(); });

function fileToBase64(file) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(',')[1] || '');
    r.onerror = () => reject(new Error('Không đọc được file'));
    r.readAsDataURL(file);
  });
}

async function uploadFile(file) {
  if (!file) throw new Error('Chưa chọn ảnh');
  if (file.size > 10 * 1024 * 1024) throw new Error('Ảnh > 10MB');
  if (!/^image\/(jpeg|png|webp)$/.test(file.type)) throw new Error('Chỉ nhận JPG/PNG/WEBP');
  const data = await fileToBase64(file);
  return api('POST', '/api/cms/upload', { data });
}

// ── Login / boot ─────────────────────────────────────────────────────────────
function showLogin(msg) {
  $('#login').hidden = false;
  $('#app').hidden = true;
  if (msg) { $('#loginErr').textContent = msg; $('#loginErr').hidden = false; }
  $('#loginPass').focus();
}

function showApp() {
  $('#login').hidden = true;
  $('#app').hidden = false;
  $('#loginErr').hidden = true;
}

$('#loginForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = $('#loginBtn');
  btn.disabled = true; btn.textContent = 'Đang đăng nhập…';
  try {
    const r = await api('POST', '/api/login', { password: $('#loginPass').value });
    S.csrf = r.csrf;
    $('#loginPass').value = '';
    await boot();
  } catch (err) {
    showLogin(err.message);
  } finally {
    btn.disabled = false; btn.textContent = 'Đăng nhập';
  }
});

$('#btnLogout').addEventListener('click', async () => {
  try { await api('POST', '/api/logout'); } catch { /* ignore */ }
  location.reload();
});

async function boot() {
  try {
    const ov = await api('GET', '/api/cms/overview');
    S.csrf = ov.csrf;
    S.ov = ov;
    showApp();
    updateBadge();
    switchTab(tabFromHash());
  } catch (e) {
    if (e.status === 401) showLogin();
    else { showLogin('Lỗi: ' + e.message); }
  }
}

function updateBadge() {
  const n = S.ov ? S.ov.unpublished : 0;
  const b = $('#unpubBadge');
  b.textContent = n;
  b.hidden = !n;
}

// ── Tabs ─────────────────────────────────────────────────────────────────────
$('#tabs').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-tab]');
  if (b) switchTab(b.dataset.tab);
});

const TABS = ['overview', 'shop', 'catalog', 'history'];
const tabFromHash = () => {
  const t = location.hash.slice(1);
  return TABS.includes(t) ? t : 'overview';
};

function switchTab(tab) {
  S.tab = tab;
  $$('#tabs button').forEach((b) => b.classList.toggle('on', b.dataset.tab === tab));
  TABS.forEach((t) => { $('#tab-' + t).hidden = t !== tab; });
  // Deep-link: ghi tab hiện tại vào URL (push history để nút back/forward chạy được).
  if (location.hash.slice(1) !== tab) location.hash = tab;
  if (tab === 'overview') renderOverview();
  if (tab === 'shop') renderShop();
  if (tab === 'catalog') loadCatalog();
  if (tab === 'history') loadHistory();
}

// Back/forward hoặc sửa tay hash -> chuyển tab tương ứng (không loop: S.tab đã khớp).
window.addEventListener('hashchange', () => {
  if ($('#app').hidden) return; // đang ở màn login, bỏ qua
  const t = tabFromHash();
  if (S.tab !== t) switchTab(t);
});

// ── Tổng quan ────────────────────────────────────────────────────────────────
async function renderOverview() {
  const pane = $('#tab-overview');
  if (!S.ov) {
    pane.innerHTML = '<p class="empty">Đang tải…</p>';
    try { S.ov = await api('GET', '/api/cms/overview'); S.csrf = S.ov.csrf; } catch (e) {
      if (e.status === 401) return showLogin();
      pane.innerHTML = '<p class="empty">Lỗi: ' + esc(e.message) + '</p>'; return;
    }
  }
  updateBadge();
  const ov = S.ov;
  const pub = ov.lastPublishRow;
  const un = ov.unpublished || 0;
  pane.innerHTML = `
    <h2>Tổng quan</h2>
    <p class="sub">Bức tranh tổng quan — sửa cửa hàng áp dụng ngay, danh mục cần bấm "⬆ Lên site".</p>
    <div class="stats">
      <div class="stat ${un ? 'hot' : ''}"><b>${un}</b><span>thay đổi chưa lên site</span></div>
      <div class="stat"><b class="mid">${fmtDay(ov.lastPublish)}</b><span>lên site gần nhất · ${fmtTime(ov.lastPublish)}</span></div>
      <div class="stat"><b>${pub && pub.status === 'ok' && pub.items_count != null ? pub.items_count : '—'}</b><span>mẫu trên site lần cuối</span></div>
      <div class="stat"><b class="mid ${pub ? (pub.status === 'ok' ? 'ok' : 'err') : ''}">${pub ? (pub.status === 'ok' ? 'OK' : 'Lỗi') : 'Chưa chạy'}</b><span>kết quả lần lên cuối</span></div>
    </div>
    ${un ? '<p class="note">Có <b>' + un + '</b> thay đổi danh mục chưa lên site — bấm <b>⬆ Lên site</b> trên thanh trên để export.</p>' : ''}
    <div class="section">
      <h3>Hoạt động gần đây</h3>
      ${ov.history.length ? '<div class="hist">' + ov.history.map(histRow).join('') + '</div>'
        : '<p class="empty">Chưa có hoạt động nào.</p>'}
    </div>`;
  wireHistoryRows(pane);
}

// ── Cửa hàng (settings) ──────────────────────────────────────────────────────
const SHOP_FIELDS = [
  ['name', 'Tên shop', 'input'],
  ['tagline', 'Khẩu hiệu', 'input'],
  ['phone', 'Số điện thoại', 'input'],
  ['address', 'Địa chỉ', 'input'],
  ['zalo', 'Link Zalo', 'input'],
  ['messenger', 'Link Messenger', 'input'],
  ['hours', 'Giờ mở cửa (trống = luôn mở)', 'input'],
  ['notice', 'Thông báo', 'textarea'],
];

async function renderShop() {
  const pane = $('#tab-shop');
  if (!S.ov) {
    pane.innerHTML = '<p class="empty">Đang tải…</p>';
    try { S.ov = await api('GET', '/api/cms/overview'); S.csrf = S.ov.csrf; } catch (e) {
      if (e.status === 401) return showLogin();
      pane.innerHTML = '<p class="empty">Lỗi: ' + esc(e.message) + '</p>'; return;
    }
  }
  const sh = S.ov.settings.shop || {};
  const ship = S.ov.settings.ship || { origin: { label: '', address: '', lat: 0, lon: 0 }, tiers: [], cachePath: '' };
  const disp = S.ov.settings.display || {};

  pane.innerHTML = `
    <h2>Cửa hàng</h2>
    <p class="sub">Thông tin shop áp dụng <b>ngay</b> khi lưu (site đọc /api/shop).</p>

    <div class="section">
      <h3>Thông tin shop</h3>
      <form id="shopForm">
        <div class="grid2">
          ${SHOP_FIELDS.filter((f) => f[2] !== 'textarea').map(([k, label, type]) => `
            <label class="f">${esc(label)}
              <input type="${type === 'textarea' ? 'text' : 'text'}" name="${k}" value="${esc(sh[k] ?? '')}" ${k === 'address' ? 'required' : ''}>
            </label>`).join('')}
        </div>
        ${SHOP_FIELDS.filter((f) => f[2] === 'textarea').map(([k, label]) => `
          <label class="f">${esc(label)}
            <textarea name="${k}" rows="2">${esc(sh[k] ?? '')}</textarea>
          </label>`).join('')}
        <div class="row-actions"><button class="btn solid" type="submit">Lưu thông tin shop</button></div>
      </form>
    </div>

    <div class="section">
      <h3>Phí ship</h3>
      <p class="muted" style="margin-top:0">Dùng cho site + bot trả lời khách. Mức cuối để trống "km tối đa" = khoảng còn lại.</p>
      <form id="shipForm">
        <div class="grid2">
          <label class="f">Nhãn điểm lấy hàng
            <input type="text" id="shipLabel" value="${esc(ship.origin?.label ?? '')}">
          </label>
          <label class="f">Địa chỉ điểm lấy hàng *
            <input type="text" id="shipAddr" value="${esc(ship.origin?.address ?? '')}" required>
          </label>
          <label class="f">Vĩ độ (lat) *
            <input type="number" step="any" id="shipLat" value="${esc(ship.origin?.lat ?? '')}" required>
          </label>
          <label class="f">Kinh độ (lon) *
            <input type="number" step="any" id="shipLon" value="${esc(ship.origin?.lon ?? '')}" required>
          </label>
        </div>
        <div class="f">Các mức phí</div>
        <div class="tiers" id="tierRows"></div>
        <div class="row-actions" style="margin-bottom:14px">
          <button class="btn small" type="button" id="tierAdd">＋ Thêm mức phí</button>
        </div>
        <label class="f">Đường dẫn cache (~/.cache, trống = mặc định)
          <input type="text" id="shipCache" value="${esc(ship.cachePath ?? '')}">
        </label>
        <div class="row-actions"><button class="btn solid" type="submit">Lưu phí ship</button></div>
      </form>
    </div>

    <div class="section">
      <h3>Hiển thị</h3>
      <form id="dispForm">
        <label class="f" style="max-width:220px">Số mẫu mỗi trang trang chủ (1–100)
          <input type="number" name="pageSize" min="1" max="100" value="${esc(disp.pageSize ?? 12)}">
        </label>
        <div class="row-actions"><button class="btn solid" type="submit">Lưu</button></div>
      </form>
    </div>`;

  // tiers editor
  const tierRows = $('#tierRows');
  const addTier = (t) => {
    const row = document.createElement('div');
    row.className = 'tier-row';
    row.innerHTML = `
      <input type="number" step="any" class="t-km" placeholder="km tối đa (trống = ∞)">
      <input type="number" step="1" class="t-fee" placeholder="Phí (₫)" required>
      <button type="button" class="btn danger small t-del">✕</button>`;
    row.querySelector('.t-km').value = t.maxKm === null || t.maxKm === undefined ? '' : t.maxKm;
    row.querySelector('.t-fee').value = t.fee ?? '';
    row.querySelector('.t-del').addEventListener('click', () => row.remove());
    tierRows.appendChild(row);
  };
  (ship.tiers || []).forEach(addTier);
  if (!(ship.tiers || []).length) addTier({ maxKm: null, fee: '' });
  $('#tierAdd').addEventListener('click', () => addTier({ maxKm: null, fee: '' }));

  $('#shopForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const values = {};
    for (const [k] of SHOP_FIELDS) values[k] = e.target.elements[k].value;
    try {
      await api('PUT', '/api/cms/settings', { scope: 'shop', values });
      toast('Đã lưu thông tin shop — site cập nhật ngay', 'ok');
      await refreshOverview();
    } catch (err) { toast(err.message, 'err'); }
  });

  $('#shipForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const tiers = $$('#tierRows .tier-row').map((r) => ({
      maxKm: r.querySelector('.t-km').value.trim() === '' ? null : Number(r.querySelector('.t-km').value),
      fee: Number(r.querySelector('.t-fee').value),
    }));
    const shipVal = {
      origin: {
        label: $('#shipLabel').value.trim(),
        address: $('#shipAddr').value.trim(),
        lat: Number($('#shipLat').value),
        lon: Number($('#shipLon').value),
      },
      tiers,
      cachePath: $('#shipCache').value.trim(),
    };
    try {
      await api('PUT', '/api/cms/settings', { scope: 'ship', values: { ship: shipVal } });
      toast('Đã lưu phí ship', 'ok');
      await refreshOverview();
    } catch (err) { toast(err.message, 'err'); }
  });

  $('#dispForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api('PUT', '/api/cms/settings', { scope: 'display', values: { pageSize: Number(e.target.elements.pageSize.value) } });
      toast('Đã lưu hiển thị', 'ok');
      await refreshOverview();
    } catch (err) { toast(err.message, 'err'); }
  });
}

async function refreshOverview() {
  try {
    S.ov = await api('GET', '/api/cms/overview');
    S.csrf = S.ov.csrf;
    updateBadge();
  } catch (e) { if (e.status === 401) showLogin(); }
}

// ── Danh mục ─────────────────────────────────────────────────────────────────
const CAT_FILTER = { q: '', type: '', state: 'all', wm: 'all', page: 1 };
const CAT_SEL = new Set();      // key dòng đã chọn: 'f:<flower_id>' | 'm:<manual_id>'
const CAT_PAGE_SIZE = 24;
let CAT_ITEMS = [];             // danh sách đã lọc + phân trang của lần render cuối (để select-all/bulk)
let CAT_FILTERED_ALL = [];      // toàn bộ kết quả lọc (cross-page) — cho "Chọn tất cả"
let CAT_VIEW = 'grid';          // 'grid' | 'rows' — mỗi hoa 1 dòng; nhớ qua localStorage
try { CAT_VIEW = localStorage.getItem('tnf_cat_view') === 'rows' ? 'rows' : 'grid'; } catch (e) { /* private mode */ }

async function loadCatalog() {
  const pane = $('#tab-catalog');
  pane.innerHTML = '<p class="empty">Đang tải danh mục…</p>';
  try {
    const [cat, ov] = await Promise.all([
      api('GET', '/api/cms/catalog'),
      S.ov ? Promise.resolve(S.ov) : api('GET', '/api/cms/overview'),
    ]);
    S.cat = cat;
    if (!S.ov) { S.ov = ov; S.csrf = ov.csrf; updateBadge(); }
    renderCatalog();
    resumeWmPolling();
  } catch (e) {
    if (e.status === 401) return showLogin();
    pane.innerHTML = '<p class="empty">Lỗi: ' + esc(e.message) + '</p>';
  }
}

function renderCatalog() {
  const pane = $('#tab-catalog');
  const cat = S.cat;
  const types = [...new Set(cat.flowers.map(flowerType))].sort((a, b) => a.localeCompare(b, 'vi'));

  pane.innerHTML = `
    <h2>Danh mục hoa</h2>
    <p class="sub">${cat.flowers.length} hoa đang bán từ Zalo · ${cat.manual.length} mẫu thêm tay · ${cat.overridesCount} override.
      Sửa xong nhớ bấm <b>⬆ Lên site</b>.</p>
    <div class="toolbar">
      <input type="search" id="catQ" placeholder="Tìm tên, mô tả, mã hoa…" value="${esc(CAT_FILTER.q)}">
      <select id="catType">
        <option value="">Tất cả loại</option>
        ${types.map((t) => `<option value="${esc(t)}" ${CAT_FILTER.type === t ? 'selected' : ''}>${esc(t)}</option>`).join('')}
      </select>
      <select id="catState">
        <option value="all" ${CAT_FILTER.state === 'all' ? 'selected' : ''}>Tất cả</option>
        <option value="vis" ${CAT_FILTER.state === 'vis' ? 'selected' : ''}>Đang hiện</option>
        <option value="hid" ${CAT_FILTER.state === 'hid' ? 'selected' : ''}>Đã ẩn</option>
      </select>
      <select id="catWm" title="Lọc theo trạng thái watermark">
        <option value="all" ${CAT_FILTER.wm === 'all' ? 'selected' : ''}>Watermark: tất cả</option>
        <option value="flagged" ${CAT_FILTER.wm === 'flagged' ? 'selected' : ''}>⚠ Có watermark</option>
        <option value="clean" ${CAT_FILTER.wm === 'clean' ? 'selected' : ''}>✓ Đã gỡ sạch</option>
        <option value="unscanned" ${CAT_FILTER.wm === 'unscanned' ? 'selected' : ''}>Chưa quét</option>
      </select>
      <button class="btn" id="btnWmScan" title="Dùng VLM quét watermark bên thứ ba trên toàn bộ ảnh (không tắt qwen4)">🔍 Quét watermark</button>
      <span class="wm-stat" id="wmStat"></span>
      <button class="btn" id="viewTog" title="Đổi kiểu xem: lưới / mỗi hoa 1 dòng">${CAT_VIEW === 'rows' ? '▦ Lưới' : '☰ Dòng'}</button>
      <label class="check selall" title="Chọn toàn bộ kết quả lọc (kể cả các trang khác)">
        <input type="checkbox" id="selAll"> Chọn tất cả
      </label>
      <button class="btn solid" id="btnAddManual">＋ Thêm mẫu</button>
    </div>
    <div class="selbar" id="catSelBar" hidden>
      <span id="selCount"></span>
      <span class="sp"></span>
      <button class="btn small" id="bulkHide">🙈 Ẩn khỏi site</button>
      <button class="btn small" id="bulkShow">👁 Hiện trên site</button>
      <button class="btn small" id="selClear">Bỏ chọn</button>
    </div>
    <div class="grid" id="catGrid"></div>
    <div class="pager" id="catPager"></div>`;

  $('#catQ').addEventListener('input', (e) => { CAT_FILTER.q = e.target.value; CAT_FILTER.page = 1; renderGrid(); });
  $('#catType').addEventListener('change', (e) => { CAT_FILTER.type = e.target.value; CAT_FILTER.page = 1; renderGrid(); });
  $('#catState').addEventListener('change', (e) => { CAT_FILTER.state = e.target.value; CAT_FILTER.page = 1; renderGrid(); });
  $('#catWm').addEventListener('change', (e) => { CAT_FILTER.wm = e.target.value; CAT_FILTER.page = 1; renderGrid(); });
  $('#btnWmScan').addEventListener('click', () => startWmScan(false));
  updateWmStat();
  $('#btnAddManual').addEventListener('click', () => openManualModal(null));
  $('#selAll').addEventListener('change', (e) => {
    if (e.target.checked) CAT_FILTERED_ALL.forEach((it) => CAT_SEL.add(it.key));
    else CAT_SEL.clear();
    paintSelection();
  });
  $('#selClear').addEventListener('click', () => { CAT_SEL.clear(); paintSelection(); });
  $('#bulkHide').addEventListener('click', () => bulkHidden(1));
  $('#bulkShow').addEventListener('click', () => bulkHidden(0));
  $('#viewTog').addEventListener('click', () => {
    CAT_VIEW = CAT_VIEW === 'rows' ? 'grid' : 'rows';
    try { localStorage.setItem('tnf_cat_view', CAT_VIEW); } catch (e) { /* ignore */ }
    $('#viewTog').textContent = CAT_VIEW === 'rows' ? '▦ Lưới' : '☰ Dòng';
    renderGrid();
  });
  renderGrid();
}

// Gom mẫu tay + hoa Zalo thành 1 danh sách áp cùng bộ lọc (mẫu tay đứng trước, như cũ)
function filterCatalogItems() {
  const cat = S.cat;
  const q = CAT_FILTER.q.trim().toLowerCase();
  const items = [];
  for (const m of cat.manual) {
    const hid = !!m.hidden;
    if (CAT_FILTER.type && m.type !== CAT_FILTER.type) continue;
    if (CAT_FILTER.state === 'vis' && hid) continue;
    if (CAT_FILTER.state === 'hid' && !hid) continue;
    if (CAT_FILTER.wm !== 'all') continue;   // mẫu tay không thuộc phạm vi quét watermark
    if (q && !(String(m.name).toLowerCase().includes(q) || String(m.type).toLowerCase().includes(q))) continue;
    items.push({ kind: 'm', key: 'm:' + m.id });
  }
  for (const f of cat.flowers) {
    const ov = f.override;
    const hid = !!(ov && ov.hidden);
    if (CAT_FILTER.type && flowerType(f) !== CAT_FILTER.type) continue;
    if (CAT_FILTER.state === 'vis' && hid) continue;
    if (CAT_FILTER.state === 'hid' && !hid) continue;
    if (CAT_FILTER.wm === 'flagged' && !(f.wm && f.wm.hasWm && !f.clean)) continue;
    if (CAT_FILTER.wm === 'clean' && !f.clean) continue;
    if (CAT_FILTER.wm === 'unscanned' && f.wm) continue;
    if (q && !(flowerName(f).toLowerCase().includes(q) ||
      String(f.caption || '').toLowerCase().includes(q) ||
      String(f.id) === q.replace('#', ''))) continue;
    items.push({ kind: 'f', key: 'f:' + f.id });
  }
  return items;
}

function renderGrid() {
  const grid = $('#catGrid');
  const cat = S.cat;

  const filtered = filterCatalogItems();
  CAT_FILTERED_ALL = filtered;

  const pages = Math.max(1, Math.ceil(filtered.length / CAT_PAGE_SIZE));
  if (CAT_FILTER.page > pages) CAT_FILTER.page = pages;
  if (CAT_FILTER.page < 1) CAT_FILTER.page = 1;
  const start = (CAT_FILTER.page - 1) * CAT_PAGE_SIZE;
  const items = filtered.slice(start, start + CAT_PAGE_SIZE);
  CAT_ITEMS = items;

  const rows = items.map((it) => {
    const info = catInfo(it);
    if (!info) return '';
    return CAT_VIEW === 'rows' ? rowHtml(info) : cardHtml(info);
  });

  grid.className = CAT_VIEW === 'rows' ? 'rows' : 'grid';
  grid.innerHTML = rows.join('') || '<p class="empty">Không có hoa khớp bộ lọc.</p>';
  grid.onclick = (e) => {
    const act = e.target.closest('.wm-act');
    if (act) { if (!act.disabled) wmAction(act.dataset.wmAct, act); return; } // nút WM → không mở modal sửa
    if (e.target.closest('.card-check')) return; // chọn dòng → không mở modal sửa
    const c = e.target.closest('.card, .row');
    if (!c) return;
    if (c.dataset.mid) openManualModal(c.dataset.mid);
    else if (c.dataset.id) openFlowerModal(Number(c.dataset.id));
  };

  renderPager(filtered.length, pages);
  paintSelection();
}

// info chung cho 1 dòng (dùng cho cả view lưới lẫn view dòng)
function catInfo(it) {
  const cat = S.cat;
  if (it.kind === 'm') {
    const m = cat.manual.find((x) => x.id === it.key.slice(2));
    if (!m) return null;
    return {
      key: it.key,
      hidden: !!m.hidden,
      cls: m.hidden ? 'is-hidden' : '',
      dataAttr: `data-mid="${esc(m.id)}"`,
      img: imgUrl(m.img) ? `<img src="${esc(imgUrl(m.img))}" alt="" loading="lazy">` : '<div class="no-img">chưa có ảnh</div>',
      name: m.name,
      meta: `<span class="chip">${esc(m.type)}</span><span class="price">${fmtVND(m.price)}</span><span class="unit">/ ${esc(m.unit)}</span>`,
      tags: `<span class="tag t-manual">thêm tay</span>${m.hidden ? '<span class="tag t-hidden">đang ẩn</span>' : ''}`,
    };
  }
  const f = cat.flowers.find((x) => x.id === Number(it.key.slice(2)));
  if (!f) return null;
  const ov = f.override;
  const hidden = !!(ov && ov.hidden);
  const ovImg = ov && ov.img ? imgUrl(ov.img) : null;
  const fullImg = f.mainImg ? imgUrl(f.mainImg) : null;
  // Card ưu tiên thumb watermark nhẹ (images/p<id>.webp); chưa có thumb (mới, chưa publish) → onerror về ảnh gốc
  const thumb = !ovImg && fullImg ? `/images/p${f.id}.webp` : null;
  const img = ovImg || fullImg;
  const tags = [];
  if (ov) tags.push('<span class="tag t-edit">đã sửa</span>');
  if (hidden) tags.push('<span class="tag t-hidden">đang ẩn</span>');
  if (isLowConf(f)) tags.push('<span class="tag t-ai">AI ' + esc(f.confidence) + '</span>');
  if (isUnpublished(f)) tags.push('<span class="tag t-unpub">chưa lên site</span>');
  // Watermark: flag / đã gỡ sạch / job đang chạy
  const wj = f.wmJob;
  const wjActive = wj && WM_ACTIVE_STATUSES.includes(wj.status);
  if (f.wm && f.wm.hasWm && !f.clean) {
    tags.push(`<span class="tag t-wm" title="${esc(wmWhereText(f.wm))}">⚠ WM</span>`);
  } else if (f.clean) {
    tags.push('<span class="tag t-clean" title="Đã gỡ watermark bên thứ ba — ảnh này sẽ dùng khi lên site">✓ WM sạch</span>');
  }
  tags.push('<span class="tag">' + f.nImg + ' ảnh</span>');
  // Nút hành động WM (bấm vào không mở modal sửa — grid.onclick bắt riêng)
  let wmAct = '';
  if (f.wm && f.wm.hasWm && !f.clean) {
    if (wjActive) {
      wmAct = `<button class="btn small wm-act" type="button" disabled>⏳ đang gỡ…</button>`;
    } else if (wj && wj.status === 'done') {
      wmAct = `<button class="btn small wm-act" type="button" data-wm-act="review" data-wm-id="${wj.id}" data-wm-fid="${f.id}">🔍 Duyệt kết quả</button>`;
    } else if (wj && wj.status === 'failed') {
      wmAct = `<button class="btn small wm-act" type="button" data-wm-act="remove" data-wm-id="${f.id}" title="${esc(wj.err || 'job thất bại')}">🔁 Chạy lại</button>`;
    } else {
      wmAct = `<button class="btn small wm-act" type="button" data-wm-act="remove" data-wm-id="${f.id}" title="Qwen Edit gỡ watermark (tắt qwen4 tạm thời, tự bật lại)">✨ Gỡ watermark</button>`;
    }
  }
  return {
    key: it.key,
    hidden,
    cls: hidden ? 'is-hidden' : '',
    wmAct,
    dataAttr: `data-id="${f.id}"`,
    img: img ? `<img src="${esc(thumb || img)}" alt="" loading="lazy"${thumb ? ` onerror="this.onerror=null;this.src='${esc(img)}'"` : ''}>` : '<div class="no-img">chưa có ảnh</div>',
    name: flowerName(f),
    meta: `<span class="chip">${esc(flowerType(f))}</span><span class="price">${fmtVND(flowerPrice(f))}</span><span class="unit">/ ${esc((ov && ov.unit) || f.unit || 'bó')}</span>`,
    tags: tags.join(''),
  };
}

function cardHtml(o) {
  return `
    <div class="card ${o.cls}${CAT_SEL.has(o.key) ? ' sel' : ''}" ${o.dataAttr} title="Bấm để sửa">
      <label class="card-check" title="Chọn dòng này"><input type="checkbox" data-key="${esc(o.key)}" ${CAT_SEL.has(o.key) ? 'checked' : ''}></label>
      <div class="card-img">${o.img}</div>
      <div class="card-body">
        <div class="card-name">${esc(o.name)}</div>
        <div class="card-meta">${o.meta}</div>
        <div class="badges">${o.tags}</div>
        ${o.wmAct || ''}
      </div>
    </div>`;
}

function rowHtml(o) {
  return `
    <div class="row ${o.cls}${CAT_SEL.has(o.key) ? ' sel' : ''}" ${o.dataAttr} title="Bấm để sửa">
      <label class="card-check" title="Chọn dòng này"><input type="checkbox" data-key="${esc(o.key)}" ${CAT_SEL.has(o.key) ? 'checked' : ''}></label>
      <div class="row-img">${o.img}</div>
      <div class="row-name">${esc(o.name)}</div>
      <div class="row-meta">${o.meta}</div>
      <div class="badges">${o.tags}${o.wmAct || ''}</div>
    </div>`;
}

// Checkbox đổi trạng thái → chỉ paint lại, không re-render grid
document.addEventListener('change', (e) => {
  const box = e.target.closest('#catGrid .card-check input');
  if (!box) return;
  if (box.checked) CAT_SEL.add(box.dataset.key);
  else CAT_SEL.delete(box.dataset.key);
  paintSelection();
});

function paintSelection() {
  // Đồng bộ checkbox trong grid + class .sel (kể cả khi select-all)
  document.querySelectorAll('#catGrid .card, #catGrid .row').forEach((c) => {
    const box = c.querySelector('.card-check input');
    if (!box) return;
    const on = CAT_SEL.has(box.dataset.key);
    box.checked = on;
    c.classList.toggle('sel', on);
  });
  // Selbar
  const bar = $('#catSelBar');
  const n = CAT_SEL.size;
  bar.hidden = n === 0;
  document.body.classList.toggle('selbar-on', n > 0);
  if (n) {
    const nF = [...CAT_SEL].filter((k) => k.startsWith('f:')).length;
    const nM = n - nF;
    $('#selCount').innerHTML = `Đã chọn <b>${n}</b> dòng${nM ? ` (${nF} hoa · ${nM} mẫu tay)` : ''}`;
  }
  // "Chọn tất cả" — checked/indeterminate theo toàn bộ kết quả lọc
  const all = $('#selAll');
  if (all) {
    const total = CAT_FILTERED_ALL.length;
    const picked = CAT_FILTERED_ALL.filter((it) => CAT_SEL.has(it.key)).length;
    all.checked = total > 0 && picked === total;
    all.indeterminate = picked > 0 && picked < total;
    all.closest('.selall').title = total ? `Chọn toàn bộ ${total} kết quả lọc` : 'Không có kết quả nào';
  }
}

function renderPager(total, pages) {
  const pager = $('#catPager');
  if (!total || pages <= 1) { pager.innerHTML = total ? `<span class="pg-info">${total} kết quả</span>` : ''; return; }
  const cur = CAT_FILTER.page;
  // Số trang: luôn có 1, cuối, và cửa sổ quanh trang hiện tại
  const nums = new Set([1, pages, cur - 1, cur, cur + 1]);
  const list = [...nums].filter((n) => n >= 1 && n <= pages).sort((a, b) => a - b);
  let html = `<button class="pg" data-pg="${cur - 1}" ${cur <= 1 ? 'disabled' : ''} title="Trang trước">‹</button>`;
  let prev = 0;
  for (const n of list) {
    if (n - prev > 1) html += '<span class="pg-gap">…</span>';
    html += `<button class="pg${n === cur ? ' cur' : ''}" data-pg="${n}">${n}</button>`;
    prev = n;
  }
  html += `<button class="pg" data-pg="${cur + 1}" ${cur >= pages ? 'disabled' : ''} title="Trang sau">›</button>`;
  html += `<span class="pg-info">Trang ${cur}/${pages} · ${total} kết quả</span>`;
  pager.innerHTML = html;
  pager.onclick = (e) => {
    const b = e.target.closest('.pg[data-pg]');
    if (!b || b.disabled) return;
    const p = Number(b.dataset.pg);
    if (!Number.isFinite(p) || p === cur) return;
    CAT_FILTER.page = p;
    renderGrid();
    $('#catGrid').scrollIntoView({ block: 'start', behavior: 'smooth' });
  };
}

// Bulk ẩn/hiện các dòng đã chọn (cross-page)
async function bulkHidden(hidden) {
  const flowers = [...CAT_SEL].filter((k) => k.startsWith('f:')).map((k) => Number(k.slice(2)));
  const manual = [...CAT_SEL].filter((k) => k.startsWith('m:')).map((k) => k.slice(2));
  if (!flowers.length && !manual.length) return toast('Chưa chọn dòng nào', 'err');
  const act = hidden ? 'Ẩn khỏi site' : 'Hiện trên site';
  if (!confirm(`${act} ${CAT_SEL.size} dòng đã chọn? (thay đổi áp dụng ngay — nhớ "⬆ Lên site" để đẩy ra site)`)) return;
  try {
    const r = await api('POST', '/api/cms/bulk-hidden', { flowers, manual, hidden });
    toast(`Đã ${hidden ? 'ẩn' : 'hiện'} ${r.changed} dòng — nhớ "⬆ Lên site"`, 'ok');
    CAT_SEL.clear();
    await Promise.all([refreshOverview(), loadCatalog()]);
  } catch (e) {
    if (e.status === 401) return showLogin();
    return toast(e.message, 'err');
  }
}

// ── Watermark: quét VLM → gỡ bằng Qwen Edit → duyệt tay ────────────────────────
// Quét: wm_detect.py chạy detached trên qwen4 (:8082) — không tắt gì cả.
// Gỡ: job Qwen Edit qua gpu_swap.sh (tắt qwen4 tạm thời) + watcher tự wake lại session.
const WM_ACTIVE_STATUSES = ['queued', 'stopping_qwen4', 'starting_comfy', 'running', 'stopping_comfy', 'restarting_qwen4'];
const WM = { scan: null };          // wm-scan-status gần nhất {running, scanned, flagged, flaggedOpen}
let WM_SCAN_POLL = null;
let WM_JOB_POLL = null;

const wmWhereText = (ws) => (ws && ws.where ? 'Watermark ở: ' + ws.where : 'VLM phát hiện có watermark');

// ── Phase 0: quét ─────────────────────────────────────────────────────────────
async function startWmScan(all) {
  try {
    await api('POST', '/api/cms/wm-scan', all ? { all: true } : {});
    toast(all ? 'Bắt đầu quét lại toàn bộ watermark…' : 'Bắt đầu quét watermark…', 'ok');
    pollWmScan();
  } catch (e) {
    if (e.status === 401) return showLogin();
    toast(e.message, 'err');
  }
}

function pollWmScan() {
  clearInterval(WM_SCAN_POLL);
  const tick = async () => {
    let st;
    try { st = await api('GET', '/api/cms/wm-scan-status'); } catch { return; }
    WM.scan = st;
    updateWmStat();
    if (!st.running) {
      clearInterval(WM_SCAN_POLL); WM_SCAN_POLL = null;
      toast(`Quét xong: ${st.flagged}/${st.scanned} ảnh có watermark` + (st.flaggedOpen ? ` · ${st.flaggedOpen} chờ gỡ` : ''), st.flagged ? 'err' : 'ok');
      if (S.tab === 'catalog') await loadCatalog();
    }
  };
  tick();
  WM_SCAN_POLL = setInterval(tick, 4000);
}

// Dòng thống kê + nút trong toolbar danh mục
function updateWmStat() {
  const stat = $('#wmStat');
  const btn = $('#btnWmScan');
  if (!stat || !btn) return;
  const flowers = S.cat ? S.cat.flowers : [];
  const total = flowers.length;
  const scanned = flowers.filter((f) => f.wm).length;
  const flagged = flowers.filter((f) => f.wm && f.wm.hasWm).length;
  const open = flowers.filter((f) => f.wm && f.wm.hasWm && !f.clean).length;
  const running = !!(WM.scan && WM.scan.running);
  if (running) {
    btn.disabled = true;
    btn.textContent = '⏳ Đang quét…';
    stat.innerHTML = `Đã quét <b>${WM.scan.scanned}</b>/${total} · <b>${WM.scan.flagged}</b> bị flag`;
    return;
  }
  btn.disabled = false;
  btn.textContent = '🔍 Quét watermark';
  if (!total) { stat.innerHTML = ''; return; }
  stat.innerHTML = `Đã quét <b>${scanned}</b>/${total} · <b class="${flagged ? 'wm-bad' : ''}">${flagged}</b> bị flag`
    + (open ? ` · ${open} chờ gỡ` : '')
    + (scanned >= total ? ` · <button class="btn link" id="wmRescan" title="Quét lại toàn bộ kể cả ảnh đã sạch">↻ Quét lại hết</button>` : '');
  const rs = $('#wmRescan');
  if (rs) rs.onclick = () => startWmScan(true);
}

// ── Phase 1: job gỡ watermark ─────────────────────────────────────────────────
async function startWmJob(flowerId) {
  try {
    const r = await api('POST', '/api/cms/wm-job', { flower_id: flowerId });
    toast(`Đã launch job gỡ watermark #${flowerId} — qwen4 tạm tắt, xong tự bật lại + tự wake phiên làm việc`, 'ok');
    pollWmJob(r.job.id);
  } catch (e) {
    if (e.status === 401) return showLogin();
    toast(e.message, 'err');
  }
}

function pollWmJob(jobId) {
  clearInterval(WM_JOB_POLL);
  const tick = async () => {
    let data;
    try { data = await api('GET', '/api/cms/wm-job/' + jobId); } catch { return; }
    const job = data.job;
    if (job.status === 'done') {
      clearInterval(WM_JOB_POLL); WM_JOB_POLL = null;
      openWmReview(job);
      return;
    }
    if (job.status === 'failed') {
      clearInterval(WM_JOB_POLL); WM_JOB_POLL = null;
      toast('Job gỡ watermark thất bại: ' + (job.err || 'xem render.log'), 'err');
      if (S.tab === 'catalog') await loadCatalog();
    }
  };
  tick();
  WM_JOB_POLL = setInterval(tick, 6000);
}

// Khi (re)load danh mục: tiếp tục poll nếu còn job active / đợt quét đang chạy
function resumeWmPolling() {
  if (!WM_JOB_POLL && S.cat) {
    const active = S.cat.flowers.filter((f) => f.wmJob && WM_ACTIVE_STATUSES.includes(f.wmJob.status));
    if (active.length) pollWmJob(active[0].wmJob.id);
  }
  api('GET', '/api/cms/wm-scan-status').then((st) => {
    WM.scan = st;
    updateWmStat();
    if (st.running && !WM_SCAN_POLL) pollWmScan();
  }).catch(() => { /* ignore */ });
}

function wmAction(kind, el) {
  if (kind === 'remove') return startWmJob(Number(el.dataset.wmId));
  if (kind === 'review') return openWmReviewById(Number(el.dataset.wmId));
}

// ── Review: so sánh trước/sau + cảnh báo lệch màu ─────────────────────────────
async function openWmReviewById(jobId) {
  let job;
  try { job = (await api('GET', '/api/cms/wm-job/' + jobId)).job; } catch (e) {
    if (e.status === 401) return showLogin();
    return toast(e.message, 'err');
  }
  if (job.status !== 'done' || !job.resultImg) return toast('Job chưa có kết quả', 'err');
  openWmReview(job);
}

function openWmReview(job) {
  const f = S.cat && S.cat.flowers.find((x) => x.id === job.flowerId);
  const name = f ? flowerName(f) : 'Hoa #' + job.flowerId;
  const beforeUrl = imgUrl(job.srcImg);
  openModal(`
    <div class="modal-head">
      <h3>🔍 Duyệt kết quả gỡ watermark <span class="muted" style="font-size:14px">${esc(name)}</span></h3>
      <button class="modal-x" id="mClose" title="Đóng">✕</button>
    </div>
    <p class="muted" style="margin:4px 0 10px">Job <code>${esc(job.jobName)}</code> · seed ${job.seed} · ${fmtTs(job.updatedTs)}.
      Model generative nên màu có thể đổi — so kỹ rồi mới chọn.</p>
    <div class="wm-compare">
      <figure><figcaption>Trước (gốc)</figcaption><img src="${esc(beforeUrl)}" alt="Ảnh gốc"></figure>
      <figure><figcaption>Sau (đã gỡ)</figcaption><img src="${esc(job.resultUrl)}" alt="Ảnh kết quả"></figure>
    </div>
    <p class="wm-delta" id="wmDelta">⏳ Đang tính độ lệch màu…</p>
    <div class="row-actions">
      <button class="btn solid" id="wmUse">✅ Dùng ảnh này</button>
      <button class="btn" id="wmRerun">🔁 Chạy lại (seed mới)</button>
      <button class="btn" id="wmKeep">↩ Giữ bản gốc</button>
    </div>`);
  $('#mClose').addEventListener('click', closeModal);

  wmColorDelta(beforeUrl, job.resultUrl).then((d) => {
    const el = $('#wmDelta');
    if (!el) return;
    if (d === null) { el.textContent = 'Không tính được độ lệch màu (lỗi tải ảnh) — tự soi nhé.'; return; }
    const v = d.toFixed(1);
    if (d < 6) el.innerHTML = `✅ Độ lệch màu không đáng kể (Δ≈${v}) — yên tâm dùng.`;
    else if (d < 15) el.innerHTML = `⚠️ Lệch màu nhẹ (Δ≈${v}) — soi kỹ vùng hoa/nền trước khi dùng.`;
    else el.innerHTML = `🚨 Lệch màu MẠNH (Δ≈${v}) — cân nhắc <b>Giữ bản gốc</b> hoặc chạy lại.`;
  });

  $('#wmUse').addEventListener('click', async () => {
    try {
      await api('POST', '/api/cms/wm-approve', { job_id: job.id });
      closeModal();
      toast('Đã duyệt — ảnh sạch sẽ được dùng khi "⬆ Lên site"', 'ok');
      await loadCatalog();
    } catch (e) { if (e.status === 401) return showLogin(); toast(e.message, 'err'); }
  });
  $('#wmRerun').addEventListener('click', () => {
    closeModal();
    startWmJob(job.flowerId);   // seed mới random phía server
  });
  $('#wmKeep').addEventListener('click', async () => {
    try {
      await api('POST', '/api/cms/wm-reject', { job_id: job.id });
      closeModal();
      toast('Đã giữ bản gốc — job được đánh dấu từ chối', 'ok');
      await loadCatalog();
    } catch (e) { if (e.status === 401) return showLogin(); toast(e.message, 'err'); }
  });
}

// Độ lệch màu trung bình (0–255) giữa 2 ảnh, vẽ nhỏ xuống canvas 64×64
function wmColorDelta(srcA, srcB) {
  const load = (src) => new Promise((resolve, reject) => {
    const im = new Image();
    im.onload = () => resolve(im);
    im.onerror = reject;
    im.src = src;
  });
  return Promise.all([load(srcA), load(srcB)]).then(([a, b]) => {
    const N = 64;
    const ca = document.createElement('canvas'); ca.width = ca.height = N;
    const cb = document.createElement('canvas'); cb.width = cb.height = N;
    const xa = ca.getContext('2d', { willReadFrequently: true });
    const xb = cb.getContext('2d', { willReadFrequently: true });
    xa.drawImage(a, 0, 0, N, N);
    xb.drawImage(b, 0, 0, N, N);
    const da = xa.getImageData(0, 0, N, N).data;
    const db = xb.getImageData(0, 0, N, N).data;
    let sum = 0;
    for (let i = 0; i < da.length; i += 4) {
      sum += (Math.abs(da[i] - db[i]) + Math.abs(da[i + 1] - db[i + 1]) + Math.abs(da[i + 2] - db[i + 2])) / 3;
    }
    return sum / (N * N);
  }).catch(() => null);
}

// ── Modal sửa hoa (override) ─────────────────────────────────────────────────
async function openFlowerModal(id) {
  let data;
  try { data = await api('GET', '/api/cms/flower/' + id); } catch (e) {
    if (e.status === 401) return showLogin();
    return toast(e.message, 'err');
  }
  const f = data.flower;
  if (!f) return toast('Không tìm thấy hoa #' + id, 'err');
  const ov = data.override;
  const images = data.media.filter((m) => m.downloaded && m.kind === 'image' && m.local_path);
  const name = cleanName(f.flower_name, f.caption) || ('Hoa #' + id);

  let selImg = (ov && ov.img) || (images[0] && images[0].local_path) || null;

  const vlmNotes = [...new Set(data.media.map((m) => m.vlm_note).filter(Boolean))].slice(0, 4);

  openModal(`
    <div class="modal-head">
      <h3>${esc(name)} <span class="muted" style="font-size:14px">#${id}</span></h3>
      <button class="modal-x" id="mClose" title="Đóng">✕</button>
    </div>
    ${vlmNotes.length ? `<div class="vlm-box"><b>AI nhận diện:</b><br>${vlmNotes.map(esc).join('<br>')}</div>` : ''}
    ${images.length ? `
      <div class="f">Ảnh từ Zalo — bấm để chọn ảnh đại diện</div>
      <div class="gallery" id="gallery">
        ${images.map((m) => `
          <div class="g-item" data-path="${esc(m.local_path)}">
            <img src="/sync-media/${esc(m.local_path)}" alt="" loading="lazy">
            ${m.vlm_note ? `<div class="g-vlm">${esc(m.vlm_note)}</div>` : ''}
            <button type="button" class="g-use">Dùng ảnh này</button>
          </div>`).join('')}
      </div>` : '<p class="muted">Hoa này chưa có ảnh nào tải được — có thể tải ảnh lên bên dưới.</p>'}
    <div class="img-pick">
      <div class="prev" id="imgPrev"></div>
      <div>
        <div class="f" style="margin-bottom:6px">Ảnh đại diện</div>
        <div class="row-actions">
          <button class="btn small" type="button" id="btnUploadImg">📁 Tải ảnh lên</button>
          <input type="file" id="fileImg" accept="image/jpeg,image/png,image/webp" hidden>
        </div>
        <p class="muted" id="imgPath" style="font-size:12px;word-break:break-all;margin:6px 0 0"></p>
      </div>
    </div>
    <form id="ovForm">
      <div class="grid2">
        <label class="f">Tên hiển thị
          <input type="text" name="name" value="${esc((ov && ov.name) || '')}" placeholder="${esc(name)}" maxlength="120">
        </label>
        <label class="f">Loại hoa
          <input type="text" name="type" value="${esc((ov && ov.type) || '')}" placeholder="${esc(f.flower_type || 'khác')}" maxlength="40">
        </label>
        <label class="f">Giá (₫, để trống = giá gốc ${f.price_vnd != null ? fmtVND(f.price_vnd) : '—'})
          <input type="number" name="price" min="1000" max="5000000" step="1" value="${ov && ov.price != null ? ov.price : ''}">
        </label>
        <label class="f">Đơn vị
          <input type="text" name="unit" value="${esc((ov && ov.unit) || '')}" placeholder="${esc(f.unit || 'bó')}" maxlength="20">
        </label>
      </div>
      <label class="f">Ghi chú (hiển thị cho admin, ≤500 ký tự)
        <textarea name="note" rows="2" maxlength="500">${esc((ov && ov.note) || '')}</textarea>
      </label>
      <label class="check"><input type="checkbox" name="hidden" ${ov && ov.hidden ? 'checked' : ''}> Ẩn khỏi site</label>
      <div class="row-actions">
        <button class="btn solid" type="submit">Lưu</button>
        ${ov ? '<button class="btn danger" type="button" id="btnDelOv">Khôi phục mặc định (xoá override)</button>' : ''}
      </div>
    </form>`);

  $('#mClose').addEventListener('click', closeModal);

  const prev = $('#imgPrev');
  const pathEl = $('#imgPath');
  const paintSel = () => {
    const url = imgUrl(selImg);
    prev.innerHTML = url ? `<img src="${esc(url)}" alt="">` : '<div class="no-img">chưa chọn</div>';
    pathEl.textContent = selImg || '';
    $$('#gallery .g-item').forEach((g) => g.classList.toggle('sel', g.dataset.path === selImg));
  };
  paintSel();

  if (images.length) {
    $('#gallery').addEventListener('click', (e) => {
      const g = e.target.closest('.g-item');
      if (!g) return;
      selImg = g.dataset.path;
      paintSel();
    });
  }

  $('#btnUploadImg').addEventListener('click', () => $('#fileImg').click());
  $('#fileImg').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    try {
      const r = await uploadFile(file);
      selImg = r.img;
      paintSel();
      toast('Đã tải ảnh lên', 'ok');
    } catch (err) { toast(err.message, 'err'); }
    e.target.value = '';
  });

  $('#ovForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const el = e.target.elements;
    const payload = {
      name: el.name.value.trim() || null,
      type: el.type.value.trim() || null,
      price: el.price.value.trim() === '' ? null : Number(el.price.value),
      unit: el.unit.value.trim() || null,
      note: el.note.value.trim() || null,
      hidden: el.hidden.checked ? 1 : 0,
      img: selImg,
    };
    try {
      await api('PUT', '/api/cms/flower/' + id + '/override', payload);
      toast('Đã lưu hoa #' + id + ' — nhớ "⬆ Lên site"', 'ok');
      closeModal();
      await Promise.all([refreshOverview(), loadCatalog()]);
    } catch (err) { toast(err.message, 'err'); }
  });

  const del = $('#btnDelOv');
  if (del) {
    del.addEventListener('click', async () => {
      if (!confirm('Xoá override — hoa này sẽ về trạng thái AI gốc?')) return;
      try {
        await api('DELETE', '/api/cms/flower/' + id + '/override');
        toast('Đã xoá override', 'ok');
        closeModal();
        await Promise.all([refreshOverview(), loadCatalog()]);
      } catch (err) { toast(err.message, 'err'); }
    });
  }
}

// ── Modal thêm/sửa mẫu tay ──────────────────────────────────────────────────
async function openManualModal(mid) {
  let m = null;
  if (mid) {
    m = (S.cat && S.cat.manual.find((x) => x.id === mid)) || null;
    if (!m) return toast('Không tìm thấy mẫu ' + mid, 'err');
  }
  let selImg = (m && m.img) || null;

  openModal(`
    <div class="modal-head">
      <h3>${mid ? 'Sửa mẫu ' + esc(mid) : 'Thêm mẫu hoa mới'}</h3>
      <button class="modal-x" id="mClose" title="Đóng">✕</button>
    </div>
    <div class="img-pick">
      <div class="prev" id="imgPrev"></div>
      <div>
        <div class="f" style="margin-bottom:6px">Ảnh ${mid ? '' : '* (bắt buộc)'}</div>
        <div class="row-actions">
          <button class="btn small" type="button" id="btnUploadImg">📁 Tải ảnh lên</button>
          <input type="file" id="fileImg" accept="image/jpeg,image/png,image/webp" hidden>
        </div>
        <p class="muted" id="imgPath" style="font-size:12px;word-break:break-all;margin:6px 0 0"></p>
      </div>
    </div>
    <form id="manForm">
      <div class="grid2">
        <label class="f">Tên mẫu *
          <input type="text" name="name" value="${esc(m?.name ?? '')}" required maxlength="120">
        </label>
        <label class="f">Loại hoa *
          <input type="text" name="type" value="${esc(m?.type ?? '')}" required maxlength="40">
        </label>
        <label class="f">Giá (₫) *
          <input type="number" name="price" min="1000" max="5000000" step="1" value="${m?.price ?? ''}" required>
        </label>
        <label class="f">Đơn vị
          <input type="text" name="unit" value="${esc(m?.unit ?? 'bó')}" maxlength="20">
        </label>
      </div>
      <label class="f">Ghi chú
        <textarea name="note" rows="2" maxlength="500">${esc(m?.note ?? '')}</textarea>
      </label>
      ${mid ? `<label class="check"><input type="checkbox" name="hidden" ${m.hidden ? 'checked' : ''}> Ẩn khỏi site</label>` : ''}
      <div class="row-actions">
        <button class="btn solid" type="submit">${mid ? 'Lưu' : 'Thêm mẫu'}</button>
        ${mid ? '<button class="btn danger" type="button" id="btnDelMan">Xoá mẫu</button>' : ''}
      </div>
    </form>`);

  $('#mClose').addEventListener('click', closeModal);
  const prev = $('#imgPrev');
  const pathEl = $('#imgPath');
  const paintSel = () => {
    const url = imgUrl(selImg);
    prev.innerHTML = url ? `<img src="${esc(url)}" alt="">` : '<div class="no-img">chưa chọn</div>';
    pathEl.textContent = selImg || '';
  };
  paintSel();

  $('#btnUploadImg').addEventListener('click', () => $('#fileImg').click());
  $('#fileImg').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    try {
      const r = await uploadFile(file);
      selImg = r.img;
      paintSel();
      toast('Đã tải ảnh lên', 'ok');
    } catch (err) { toast(err.message, 'err'); }
    e.target.value = '';
  });

  $('#manForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const el = e.target.elements;
    const base = {
      name: el.name.value.trim(),
      type: el.type.value.trim(),
      price: Number(el.price.value),
      unit: el.unit.value.trim() || 'bó',
      note: el.note.value.trim() || null,
    };
    try {
      if (mid) {
        await api('PUT', '/api/cms/manual/' + mid, { ...base, img: selImg, hidden: el.hidden ? (el.hidden.checked ? 1 : 0) : 0 });
      } else {
        if (!selImg) throw new Error('Cần tải ảnh lên cho mẫu mới');
        await api('POST', '/api/cms/manual', { ...base, img: selImg });
      }
      toast(mid ? 'Đã lưu mẫu ' + mid : 'Đã thêm mẫu — nhớ "⬆ Lên site"', 'ok');
      closeModal();
      await Promise.all([refreshOverview(), loadCatalog()]);
    } catch (err) { toast(err.message, 'err'); }
  });

  const del = $('#btnDelMan');
  if (del) {
    del.addEventListener('click', async () => {
      if (!confirm('Xoá mẫu ' + mid + '?')) return;
      try {
        await api('DELETE', '/api/cms/manual/' + mid);
        toast('Đã xoá mẫu', 'ok');
        closeModal();
        await Promise.all([refreshOverview(), loadCatalog()]);
      } catch (err) { toast(err.message, 'err'); }
    });
  }
}

// ── Lên site ─────────────────────────────────────────────────────────────────
$('#btnPublish').addEventListener('click', async () => {
  if (S.publishing) return;
  if (!confirm('Chạy export, đưa thay đổi danh mục lên site? (mất ~1–2 phút)')) return;
  const btn = $('#btnPublish');
  S.publishing = true;
  btn.disabled = true;
  btn.textContent = '⏳ Đang lên site…';
  try {
    const r = await api('POST', '/api/cms/publish');
    toast('Đã lên site — ' + (r.items != null ? r.items + ' mẫu' : 'OK'), 'ok');
    await refreshOverview();
    if (S.tab === 'catalog') await loadCatalog();
    if (S.tab === 'history') await loadHistory();
  } catch (e) {
    toast(e.message + (e.stderr ? ' — ' + e.stderr.slice(0, 200) : ''), 'err');
  } finally {
    S.publishing = false;
    btn.disabled = false;
    btn.textContent = '⬆ Lên site';
  }
});

// ── Lịch sử ──────────────────────────────────────────────────────────────────
const SCOPE_LABEL = { override: 'override hoa', manual: 'mẫu thêm tay', settings: 'cài đặt', publish: 'lên site' };
const ACTION_LABEL = { create: 'tạo', update: 'sửa', delete: 'xoá', publish: 'lên site', fail: 'lên site lỗi', rollback: 'hoàn tác' };

function histDesc(h) {
  const p = h.payload || {};
  const before = p.before, after = p.after || {};
  if (h.scope === 'override') return 'hoa #' + (after.flower_id ?? (before && before.flower_id) ?? '?');
  if (h.scope === 'manual') return 'mẫu ' + (after.id || (before && before.id) || '?') + (after.name ? ' “' + after.name + '”' : '');
  if (h.scope === 'settings') {
    const keys = Object.keys(after && Object.keys(after).length ? after : (before || {}));
    return keys.length ? 'khoá: ' + keys.join(', ') : '';
  }
  if (h.scope === 'publish') return after && after.items != null ? after.items + ' mẫu' : '';
  if (h.action === 'rollback') return 'về trước hành động #' + (after && after.rolledBack);
  return '';
}

function histRow(h) {
  const canRollback = ['override', 'manual', 'settings'].includes(h.scope) && h.action !== 'rollback';
  return `
    <div class="hist-row" data-hid="${h.id}">
      <span class="hist-time">${fmtTs(h.ts)}</span>
      <span class="hist-what"><b>${esc(SCOPE_LABEL[h.scope] || h.scope)}</b> · ${esc(ACTION_LABEL[h.action] || h.action)}${histDesc(h) ? ' — ' + esc(histDesc(h)) : ''}</span>
      ${canRollback ? `<button class="btn small btn-rollback" data-hid="${h.id}">⟲ Hoàn tác</button>` : ''}
    </div>`;
}

function wireHistoryRows(root) {
  root.querySelectorAll('.btn-rollback').forEach((b) => {
    b.addEventListener('click', async () => {
      const hid = Number(b.dataset.hid);
      if (!confirm('Hoàn tác hành động #' + hid + '? Dữ liệu sẽ quay về trước khi đổi.')) return;
      try {
        await api('POST', '/api/cms/rollback', { historyId: hid });
        toast('Đã hoàn tác #' + hid, 'ok');
        await refreshOverview();
        if (S.tab === 'history') await loadHistory();
        else if (S.tab === 'overview') await renderOverview();
      } catch (e) { toast(e.message, 'err'); }
    });
  });
}

async function loadHistory() {
  const pane = $('#tab-history');
  pane.innerHTML = '<h2>Lịch sử</h2><p class="sub">100 hành động gần nhất — hoàn tác được override/mẫu/cài đặt.</p><p class="empty">Đang tải…</p>';
  try {
    const r = await api('GET', '/api/cms/history');
    pane.innerHTML = `
      <h2>Lịch sử</h2>
      <p class="sub">100 hành động gần nhất — hoàn tác được override/mẫu/cài đặt.</p>
      ${r.history.length ? '<div class="hist">' + r.history.map(histRow).join('') + '</div>' : '<p class="empty">Chưa có gì.</p>'}`;
    wireHistoryRows(pane);
  } catch (e) {
    if (e.status === 401) return showLogin();
    pane.innerHTML = '<p class="empty">Lỗi: ' + esc(e.message) + '</p>';
  }
}

// ── Đổi mật khẩu ─────────────────────────────────────────────────────────────
$('#btnPass').addEventListener('click', () => {
  openModal(`
    <div class="modal-head">
      <h3>Đổi mật khẩu</h3>
      <button class="modal-x" id="mClose" title="Đóng">✕</button>
    </div>
    <form id="passForm">
      <label class="f">Mật khẩu hiện tại
        <input type="password" name="current" required autocomplete="current-password">
      </label>
      <label class="f">Mật khẩu mới (≥ 8 ký tự)
        <input type="password" name="next" required autocomplete="new-password" minlength="8">
      </label>
      <div class="row-actions"><button class="btn solid" type="submit">Đổi mật khẩu</button></div>
    </form>`);
  $('#mClose').addEventListener('click', closeModal);
  $('#passForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const el = e.target.elements;
    try {
      await api('POST', '/api/cms/password', { current: el.current.value, next: el.next.value });
      toast('Đổi mật khẩu thành công — nhớ kỹ mật khẩu mới', 'ok');
      closeModal();
    } catch (err) { toast(err.message, 'err'); }
  });
});

// ── Start ────────────────────────────────────────────────────────────────────
boot();