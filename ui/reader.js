// Trình đọc trong app kiểu Apple Books (M5, E7).
// Khung chung: toàn màn hình, thanh trên/dưới tự ẩn (chạm giữa / di chuột lên mép để hiện), mục lục,
// tìm trong sách, bảng "Aa", nhớ vị trí đọc. Bốn bộ máy hiển thị:
//   foliate – EPUB/MOBI/AZW3/FB2 (foliate-js)      comic – CBZ/CBR, từng trang do Rust phục vụ
//   pdf     – pdf.js, tải theo HTTP Range           text  – TXT
import { h, fold, debounce } from './ui-kit.js';

const FOLIATE = './vendor/foliate-js/';
const PDFJS = new URL('./vendor/foliate-js/vendor/pdfjs/', import.meta.url).href;

// ------------------------------------------------------------------ tuỳ chọn đọc (nhớ trên máy, theo từng cuốn)
// Mỗi cuốn nhớ riêng phông, cỡ chữ, màu nền, sáng/tối, lề… vì mỗi bản dàn chữ to nhỏ khác nhau.
// `readerPrefs` giữ bộ tuỳ chọn dùng gần nhất: cuốn chưa chỉnh lần nào (và sách ngoài thư viện) mở theo bộ này.
// `readerPrefsByBook` = { [id sách]: { p: tuỳ chọn, t: lần chỉnh gần nhất } }, chỉ giữ PER_BOOK_MAX cuốn mới nhất.
const PREF_KEY = 'readerPrefs';
const BOOK_PREF_KEY = 'readerPrefsByBook';
const PER_BOOK_MAX = 300;
const DEFAULTS = {
  theme: 'auto', fontScale: 100, font: 'publisher', lineHeight: 1.5, margin: 'normal', justify: true, flow: 'paginated', phoneFlow: 'scrolled',
  comicLayout: 'auto', comicFit: 'page', comicDir: 'ltr', comicScroll: false, pdfFlow: 'scrolled', pdfZoom: 1, pageTurn: 'flip', pdfFit: 'width', pdfCrop: true,
};
const readJson = (k) => { try { const v = JSON.parse(localStorage.getItem(k) || '{}'); return v && typeof v === 'object' ? v : {}; } catch { return {}; } };
const writeJson = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* bỏ qua */ } };
const loadPrefs = (bookId) => ({ ...DEFAULTS, ...readJson(PREF_KEY), ...(bookId >= 0 ? readJson(BOOK_PREF_KEY)[bookId]?.p : null) });
const savePrefs = (p, bookId) => {
  writeJson(PREF_KEY, p);
  if (!(bookId >= 0)) return;
  const all = readJson(BOOK_PREF_KEY);
  all[bookId] = { p, t: Date.now() };
  const ids = Object.keys(all);
  if (ids.length > PER_BOOK_MAX) ids.sort((a, b) => (all[b].t || 0) - (all[a].t || 0)).slice(PER_BOOK_MAX).forEach((id) => delete all[id]);
  writeJson(BOOK_PREF_KEY, all);
};

const THEMES = {
  white: { label: 'Trắng', bg: '#ffffff', fg: '#1d1d1f', ui: 'light' },
  sepia: { label: 'Sepia', bg: '#f8f1e3', fg: '#4f3f2f', ui: 'light' },
  gray: { label: 'Xám', bg: '#4b4b4f', fg: '#ececee', ui: 'dark' },
  night: { label: 'Đêm', bg: '#121212', fg: '#c8c8cb', ui: 'dark' },
};
const FONTS = {
  publisher: { label: 'Gốc', css: null },
  serif: { label: 'Serif', css: 'Charter, "Iowan Old Style", Georgia, "Times New Roman", serif' },
  sans: { label: 'Sans', css: '"Segoe UI Variable Text", "Segoe UI", system-ui, sans-serif' },
};
const MARGINS = { narrow: '4%', normal: '7%', wide: '12%' };

const reduceMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
const appDark = () => (document.documentElement.dataset.theme || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light')) === 'dark';
const themeOf = (p) => THEMES[p.theme] || (appDark() ? THEMES.night : THEMES.white);
const pct = (f) => Math.round((f || 0) * 100) + '%';
const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
// Màu đánh dấu trích đoạn (vàng ngân hạnh là mặc định).
const NOTE_COLORS = { gold: '#e8b64c', pink: '#f28bb4', green: '#7fc97f', blue: '#7ab8e8', purple: '#b79ae0' };
const noteColor = (c) => NOTE_COLORS[c] || NOTE_COLORS.gold;
const parsePage = (loc) => { const m = /^page:(\d+)$/.exec(loc || ''); return m ? +m[1] : null; };

// Biểu tượng vẽ bằng SVG (ký tự ⌕ hiển thị quá nhỏ trên iPad). Cỡ theo font-size của nút: 1.15em.
const ICONS = {
  search: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><circle cx="10.5" cy="10.5" r="6.5"/><path d="M15.5 15.5 21 21"/></svg>',
  bookmark: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linejoin="round"><path d="M6 3.5h12v17l-6-4.5-6 4.5z"/></svg>',
  list: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M8 6h13M8 12h13M8 18h13"/><circle cx="3.5" cy="6" r="1" fill="currentColor"/><circle cx="3.5" cy="12" r="1" fill="currentColor"/><circle cx="3.5" cy="18" r="1" fill="currentColor"/></svg>',
};
const icon = (name) => { const t = document.createElement('template'); t.innerHTML = ICONS[name]; const el = t.content.firstChild; el.classList.add('r-ic'); el.setAttribute('aria-hidden', 'true'); return el; };

// ------------------------------------------------------------------ điểm vào
let current = null;
export const readerOpen = () => !!current;

/**
 * Mở sách trong trình đọc. `ctx`: { call, toast, fail, modal, bookBase(book) → URL gốc của book://,
 * onClose(changed), onDelete(book) → Promise<bool>,
 * bookmarks?: bool (có lệnh bookmark_list/add/remove), notes?: bool (có lệnh note_list/add/update/remove), mobile?: bool (iPad/iPhone: bỏ mục chỉ có trên máy tính),
 * leftHand?: bool (iPhone: nhóm nút nhanh dồn về góc dưới trái),
 * phone?: bool (điện thoại: kiểu đọc lưu riêng – mặc định cuộn liền mạch như Apple Books) }.
 */
export async function openReader(id, ctx) {
  if (current) await current.close(false);
  let info;
  try { info = await ctx.call('reader_info', { id }); } catch (e) { ctx.fail(e); return; }
  if (info.engine === 'external') {
    try { await ctx.call('open_external', { id }); ctx.toast(`${info.book.format.toUpperCase()} chưa đọc được trong app – đã mở bằng ứng dụng mặc định.`); }
    catch (e) { ctx.fail(e); }
    return;
  }
  current = new Reader(info, ctx);
  await current.open();
}

// ------------------------------------------------------------------ khung trình đọc
class Reader {
  constructor(info, ctx) {
    this.info = info; this.book = info.book; this.ctx = ctx;
    this.prefs = loadPrefs(this.book.id);
    this.base = ctx.bookBase(this.book);
    this.loc = { fraction: info.progress || 0, locator: info.locator };
    this.changed = false;
    this.chrome = true;
    this.save = debounce(() => this.flush(), 1200);
  }

  async open() {
    const b = this.book;
    this.stage = h('div', { class: 'r-stage', 'aria-label': 'Nội dung sách' });
    this.titleEl = h('div', { class: 'r-title' }, h('b', {}, b.title),
      h('span', {}, b.id < 0 ? 'Ngoài thư viện – không lưu vị trí đọc' : b.authors || ''));
    this.slider = h('input', { type: 'range', min: 0, max: 1, step: 0.0001, value: 0, 'aria-label': 'Vị trí trong sách', class: 'r-slider' });
    this.posLeft = h('span', { class: 'r-pos' });
    this.posRight = h('span', { class: 'r-pos right' });
    this.nextVolBtn = h('button', { class: 'r-btn pill', hidden: true, onclick: () => this.openVolume(this.info.next) });
    this.preview = h('div', { class: 'r-preview', hidden: true });
    const btn = (label, title, onclick, extra = {}) => h('button', { class: 'r-btn', title, 'aria-label': title, onclick, ...extra }, label);
    this.marks = [];
    this.tocTab = 'toc';
    this.tocBtn = btn(this.ctx.bookmarks ? icon('list') : '☰', this.ctx.bookmarks ? 'Mục lục và dấu trang (T)' : 'Mục lục (T)', () => this.togglePanel('toc'));
    this.searchBtn = btn(icon('search'), 'Tìm trong sách (Ctrl+F)', () => this.togglePanel('search'), { class: 'r-btn r-search-btn' });
    this.markBtn = this.ctx.bookmarks && b.id >= 0 ? btn(icon('bookmark'), 'Đánh dấu trang này', () => this.toggleMark(), { class: 'r-btn r-mark-btn', 'aria-pressed': 'false' }) : null;
    const backBtn = btn('‹ Thư viện', 'Quay lại thư viện (Esc)', () => this.close(), { class: 'r-btn text' });
    const styleBtn = btn('Aa', 'Giao diện đọc', () => this.togglePanel('style'));
    this.ttsBtn = btn('🔊', 'Đọc thành tiếng', () => this.toggleTts());
    // Nút Đánh dấu thường trực trên thanh công cụ: đường dự phòng chắc chắn khi sự kiện chọn chữ
    // trong iframe (Android WebView) không tới được app — bấm là app tự đọc đoạn đang chọn.
    this.hlBtn = this.ctx.notes && b.id >= 0
      ? btn(h('span', { class: 'r-hl-label' }, h('span', { 'aria-hidden': 'true' }, '🖍'), h('span', { class: 'r-hl-text' }, 'Đánh dấu')),
        'Đánh dấu đoạn đang bôi chọn', () => this.markSelection(), { class: 'r-btn pill r-hl-btn' }) : null;
    const moreBtn = btn('⋯', 'Thêm', (e) => this.moreMenu(e));
    // Cầm máy tay trái: đánh dấu trang, mục lục, tìm, Aa ở góc trái; quay lại và "Thêm" sang phải.
    this.leftGroup = this.ctx.leftHand ? h('div', { class: 'r-group' }, this.markBtn, this.tocBtn, this.searchBtn, styleBtn, this.hlBtn, this.ttsBtn)
      : h('div', { class: 'r-group' }, backBtn, this.tocBtn);
    this.rightGroup = this.ctx.leftHand ? h('div', { class: 'r-group' }, moreBtn, backBtn)
      : h('div', { class: 'r-group' }, this.markBtn, this.searchBtn, this.ttsBtn, styleBtn, this.hlBtn, moreBtn);
    this.markSide = this.ctx.leftHand ? 'left' : 'right';
    this.top = h('header', { class: 'r-top' + (this.ctx.leftHand ? ' left-hand' : '') }, this.leftGroup, this.titleEl, this.rightGroup);
    this.bottom = h('footer', { class: 'r-bottom' }, this.preview,
      h('div', { class: 'r-row' }, this.posLeft, this.nextVolBtn, this.posRight), this.slider);
    this.panel = h('aside', { class: 'r-panel', hidden: true, role: 'dialog' });
    this.pop = h('div', { class: 'r-pop', hidden: true, role: 'dialog', 'aria-label': 'Giao diện đọc' });
    this.endCard = h('div', { class: 'r-end', hidden: true });
    this.spinner = h('div', { class: 'r-loading' }, h('div', { class: 'r-spin' }), h('div', {}, 'Đang mở sách…'));
    this.selBar = h('div', { class: 'r-selbar', hidden: true, role: 'toolbar', 'aria-label': 'Đánh dấu trích đoạn' });
    this.noteBox = h('div', { class: 'r-notebox', hidden: true, role: 'dialog', 'aria-label': 'Ghi chú' });
    this.flipShade = h('div', { class: 'r-flip-shade', 'aria-hidden': 'true' });
    this.root = h('div', { class: 'reader', role: 'application', 'aria-label': 'Trình đọc: ' + b.title },
      this.stage, this.flipShade, this.spinner, this.top, this.bottom, this.panel, this.pop, this.endCard, this.selBar, this.noteBox);
    this.notes = [];
    this.injectNoteCss();
    this.attachSwipe(this.stage);
    document.body.append(this.root);
    document.body.classList.add('reading');
    this.applyTheme();

    this.onKey = (e) => this.key(e);
    document.addEventListener('keydown', this.onKey, true);
    this.onMove = (e) => this.mouse(e);
    this.root.addEventListener('mousemove', this.onMove);
    this.onUnload = () => this.flush();
    addEventListener('beforeunload', this.onUnload);
    this.slider.addEventListener('input', () => { this.engine?.seek(+this.slider.value, false); this.showPreview(); });
    this.slider.addEventListener('change', () => { this.engine?.seek(+this.slider.value, true); this.preview.hidden = true; });
    this.slider.addEventListener('mousemove', (e) => this.hoverPreview(e));
    this.slider.addEventListener('mouseleave', () => { if (!this.slider.matches(':active')) this.preview.hidden = true; });
    this.media = matchMedia('(prefers-color-scheme: dark)');
    this.onScheme = () => { if (this.prefs.theme === 'auto') this.applyPrefs(false); };
    this.media.addEventListener('change', this.onScheme);

    const Engine = { foliate: FoliateEngine, comic: ComicEngine, pdf: PdfEngine, text: TextEngine }[this.info.engine];
    this.engine = new Engine(this);
    try {
      await this.engine.open(this.info.locator, this.info.progress);
    } catch (e) {
      console.error(e);
      this.spinner.replaceChildren(h('div', { class: 'r-error' }, h('h3', {}, 'Không mở được sách này'), h('p', {}, String(e?.message || e)),
        h('div', { class: 'r-actions' }, h('button', { class: 'btn', onclick: () => this.openExternal() }, 'Mở bằng ứng dụng mặc định'),
          h('button', { class: 'btn primary', onclick: () => this.close() }, 'Quay lại thư viện'))));
      this.setChrome(true);
      return;
    }
    this.spinner.remove();
    if (this.markBtn) {
      try { this.marks = await this.ctx.call('bookmark_list', { id: b.id }); } catch (e) { console.warn('bookmark_list', e); }
      this.updateMark();
    }
    if (this.ctx.notes && b.id >= 0) {
      try { this.notes = await this.ctx.call('note_list', { id: b.id }); } catch (e) { console.warn('note_list', e); }
      this.engine.applyNotes?.(this.notes);
    }
    if (!this.engine.hasToc?.() && !this.markBtn && !this.ctx.notes) this.tocBtn.hidden = true;
    if (!this.engine.search) this.searchBtn.hidden = true;
    this.updateNextVol();
    this.startSelectionWatch();
    // Thống kê đọc: cứ 30 giây đang mở sách ghi một nhịp (đồng bộ theo thiết bị+ngày).
    let device = localStorage.getItem('statsDevice');
    if (!device) { device = 'dev-' + Math.random().toString(36).slice(2, 10); localStorage.setItem('statsDevice', device); }
    this.statTimer = setInterval(() => {
      if (document.visibilityState !== 'visible') return;
      const d = new Date();
      const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      this.ctx.call('stat_tick', { device, day, seconds: 30 }).catch(() => {});
    }, 30000);
    this.setChrome(true);
    this.autoHide(2500);
  }

  // ---------------------------------------------------------------- vị trí
  relocate({ fraction, locator, left, right, atEnd }) {
    this.loc = { fraction: clamp(fraction || 0, 0, 1), locator };
    if (!this.slider.matches(':active')) this.slider.value = this.engine.sliderValue?.() ?? this.loc.fraction;
    this.posLeft.textContent = left || '';
    this.posRight.textContent = right ?? pct(this.loc.fraction);
    this.atEnd = !!atEnd;
    this.updateNextVol();
    this.updateMark();
    if (!atEnd) this.endCard.hidden = true;
    this.changed = true;
    this.save();
  }

  async flush() {
    if (!this.changed) return;
    this.changed = false;
    try {
      const status = await this.ctx.call('save_position', { id: this.book.id, locator: this.loc.locator ?? null, progress: this.loc.fraction });
      this.book.read_status = status;
    } catch (e) { console.warn('save_position', e); }
  }

  // ---------------------------------------------------------------- đánh dấu trang
  /** Các dấu trang nằm trong trang đang hiện. */
  marksHere() {
    return this.marks.filter((m) => {
      if (this.engine.onPage && /^epubcfi\(/.test(m.locator || '')) return this.engine.onPage(m.locator);
      if (parsePage(m.locator) != null) return m.locator === this.loc.locator;
      return Math.abs(m.progress - this.loc.fraction) < 0.002;
    });
  }
  updateMark() {
    if (!this.markBtn) return;
    const on = this.marksHere().length > 0;
    this.markBtn.classList.toggle('on', on);
    this.markBtn.setAttribute('aria-pressed', on ? 'true' : 'false');
    this.markBtn.title = this.markBtn.ariaLabel = on ? 'Bỏ đánh dấu trang này' : 'Đánh dấu trang này';
  }
  async toggleMark() {
    const here = this.marksHere();
    try {
      if (here.length) {
        for (const m of here) await this.ctx.call('bookmark_remove', { bookmark: m.id });
        this.marks = this.marks.filter((m) => !here.includes(m));
        this.ctx.toast('Đã bỏ đánh dấu trang.');
      } else {
        const label = this.posLeft.textContent || pct(this.loc.fraction);
        const m = await this.ctx.call('bookmark_add', { id: this.book.id, locator: this.loc.locator ?? null, progress: this.loc.fraction, label });
        this.marks = [...this.marks, m].sort((a, b) => a.progress - b.progress);
        this.ctx.toast('Đã đánh dấu trang.');
      }
    } catch (e) { this.ctx.fail(e); }
    this.updateMark();
    if (!this.panel.hidden && this.panel.dataset.kind === 'toc') this.renderToc();
    this.autoHide(2500);
  }
  goToMark(m) {
    if (/^epubcfi\(/.test(m.locator || '')) this.engine.goTo(m.locator);
    else this.engine.seek(m.progress, true);
    this.closeOverlays();
  }

  updateNextVol() {
    const n = this.info.next;
    this.nextVolBtn.hidden = !(n && this.atEnd);
    if (n) this.nextVolBtn.textContent = `Vol tiếp: ${n.title} ›`;
  }

  /** Bấm "sau" khi đã ở trang cuối: hiện thẻ kết thúc (gợi ý vol kế tiếp – E7-15). */
  showEnd() {
    const n = this.info.next, p = this.info.series_pos;
    this.endCard.replaceChildren(h('div', { class: 'r-end-box' },
      h('div', { class: 'r-end-mark' }, '✓'),
      h('h3', {}, 'Đã đọc hết'),
      h('p', {}, this.book.title + (p ? ` · vol ${p[0]}/${p[1]}` : '')),
      h('div', { class: 'r-actions' },
        n ? h('button', { class: 'btn primary', onclick: () => this.openVolume(n) }, `Đọc tiếp: ${n.title}`) : null,
        h('button', { class: 'btn', onclick: () => this.close() }, 'Về thư viện'),
        h('button', { class: 'btn link', onclick: () => { this.endCard.hidden = true; } }, 'Ở lại'))));
    this.endCard.hidden = false;
    this.endCard.querySelector('.btn')?.focus();
  }

  next() {
    if (!this.endCard.hidden && this.info.next) return this.openVolume(this.info.next);
    if (this.atEnd) return this.showEnd();
    this.pageTurnFx(1);
    return this.engine.next();
  }
  prev() { this.endCard.hidden = true; this.pageTurnFx(-1); return this.engine.prev(); }

  /** Hiệu ứng chuyển trang: lật (gấp mép + bóng quét) hoặc trượt, theo hướng. Chỉ chạy ở chế độ trang;
   *  lật nhanh liên tục thì khởi động lại hiệu ứng ngay, không xếp hàng chờ nên không kẹt trang. */
  pageTurnFx(dir) {
    const mode = this.prefs.pageTurn;
    if (mode === 'none' || reduceMotion() || this.engine?.paged?.() === false) return;
    const rtl = this.engine.dir?.() === 'rtl';
    const forward = rtl ? dir < 0 : dir > 0;
    const cls = (mode === 'slide' ? 'turn-slide-' : 'turn-flip-') + (forward ? 'next' : 'prev');
    this.root.classList.remove('turn-flip-next', 'turn-flip-prev', 'turn-slide-next', 'turn-slide-prev');
    void this.root.offsetWidth; // ép reflow để animation chạy lại từ đầu
    this.root.classList.add(cls);
    clearTimeout(this.flipT);
    this.flipT = setTimeout(() => this.root.classList.remove(cls), 380);
  }

  /** Vuốt ngang để lật trang (điện thoại/máy tính bảng). Bôi chọn chữ thì không lật. */
  attachSwipe(el, doc) {
    let sx = 0, sy = 0, t = 0;
    el.addEventListener('touchstart', (e) => { const c = e.changedTouches[0]; sx = c.clientX; sy = c.clientY; t = Date.now(); }, { passive: true });
    el.addEventListener('touchend', (e) => {
      const c = e.changedTouches[0], dx = c.clientX - sx, dy = c.clientY - sy;
      if (Date.now() - t > 600 || Math.abs(dx) < 56 || Math.abs(dx) < Math.abs(dy) * 1.6) return;
      if (!this.pop.hidden || !this.panel.hidden || !this.noteBox.hidden) return;
      if ((doc || document).getSelection?.()?.toString()) return;
      if (this.engine?.paged?.() === false) return;
      const rtl = this.engine.dir?.() === 'rtl';
      (dx < 0) !== rtl ? this.next() : this.prev();
    }, { passive: true });
  }

  async openVolume(v) {
    if (!v) return;
    const ctx = this.ctx;
    await this.close(false);
    await openReader(v.id, ctx);
  }

  // ---------------------------------------------------------------- thanh điều khiển tự ẩn
  /** Đang bôi chọn đoạn văn (thanh đánh dấu đang hiện) hoặc hộp ghi chú/dịch đang mở:
   *  thanh công cụ trên/dưới phải ở nguyên, không đường nào được tự ẩn. */
  selecting() { return !this.selBar?.hidden || !this.noteBox?.hidden; }
  setChrome(on) {
    if (!on && this.selecting()) on = true;
    this.chrome = on;
    this.root.classList.toggle('chrome-hidden', !on);
    if (!on) { this.preview.hidden = true; }
  }
  autoHide(ms = 2200) {
    clearTimeout(this.hideT);
    if (this.selecting()) return;
    this.hideT = setTimeout(() => {
      if (this.selecting() || !this.panel.hidden || !this.pop.hidden || this.root.matches(':hover .r-top, :hover .r-bottom') || this.slider.matches(':active')) return;
      this.setChrome(false);
    }, ms);
  }
  toggleChrome() {
    if (this.selecting()) { this.setChrome(true); clearTimeout(this.hideT); return; }
    this.setChrome(!this.chrome); if (this.chrome) this.autoHide(3500);
  }
  /** Đưa nút đánh dấu trang sang mép bên người dùng vừa chạm/bấm (nửa trái → góc trái, nửa phải → góc phải).
   *  Chỉ là di chuyển DOM đồng bộ, chạy trước khi thanh hiện ra nên nút xuất hiện đúng bên ngay khung hình đầu. */
  placeMark(xFrac) {
    if (!this.markBtn || !(xFrac >= 0 && xFrac <= 1)) return;
    const side = xFrac < 0.5 ? 'left' : 'right';
    if (side === this.markSide) return;
    this.markSide = side;
    if (side === 'left') this.leftGroup.prepend(this.markBtn); else this.rightGroup.append(this.markBtn);
  }
  mouse(e) {
    const y = e.clientY, H = innerHeight;
    if (y < 70 || y > H - 90) { if (!this.chrome) { this.placeMark(e.clientX / innerWidth); this.setChrome(true); } clearTimeout(this.hideT); }
    else if (this.chrome && this.panel.hidden && this.pop.hidden && !this.selecting()) this.autoHide(1500);
  }
  /** Chạm/bấm trong trang: mép trái/phải lật trang, giữa hiện/ẩn thanh điều khiển. */
  tap(xFrac) {
    if (Date.now() - (this.noteClickedAt || 0) < 350) return; // vừa bấm vào highlight
    if (!this.selBar.hidden) return; // đang bôi chọn: chạm nhầm không ẩn thanh đánh dấu, không lật trang
    if (!this.pop.hidden || !this.panel.hidden) { this.closeOverlays(); return; }
    this.placeMark(xFrac);
    if (this.engine.paged?.() !== false && xFrac < 0.28) { this.engine.dir?.() === 'rtl' ? this.next() : this.prev(); return; }
    if (this.engine.paged?.() !== false && xFrac > 0.72) { this.engine.dir?.() === 'rtl' ? this.prev() : this.next(); return; }
    this.toggleChrome();
  }
  closeOverlays() { this.panel.hidden = true; this.pop.hidden = true; this.root.classList.remove('panel-open'); this.autoHide(); }

  // ---------------------------------------------------------------- phím tắt
  key(e) {
    if (!this.root.isConnected) return;
    if (document.querySelector('#modal-root')?.children.length) return;
    const typing = /INPUT|SELECT|TEXTAREA/.test(e.target.tagName) && e.target.type !== 'range';
    const k = e.key, ctrl = e.ctrlKey || e.metaKey;
    const stop = () => { e.preventDefault(); e.stopPropagation(); };
    if (k === 'Escape') {
      stop();
      if (!this.selBar.hidden) this.hideSelection();
      else if (!this.endCard.hidden) this.endCard.hidden = true;
      else if (!this.pop.hidden || !this.panel.hidden) this.closeOverlays();
      else if (typing) e.target.blur();
      else this.close();
      return;
    }
    if (k === 'F11') { stop(); this.fullscreen(); return; }
    if (ctrl && k.toLowerCase() === 'f') { stop(); if (this.engine.search) this.togglePanel('search', true); return; }
    if (ctrl && (k === '=' || k === '+')) { stop(); this.zoom(+1); return; }
    if (ctrl && k === '-') { stop(); this.zoom(-1); return; }
    if (ctrl && k === '0') { stop(); this.zoom(0); return; }
    // Không chặn phím tới ô nhập/vùng cuộn: bộ bắt phím của app tự bỏ qua khi trình đọc đang mở.
    if (typing) return;
    if (this.engine.ownsKey?.(e)) return;
    const rtl = this.engine.dir?.() === 'rtl';
    if (k === 'ArrowRight') { stop(); rtl ? this.prev() : this.next(); }
    else if (k === 'ArrowLeft') { stop(); rtl ? this.next() : this.prev(); }
    else if (k === 'PageDown' || (k === ' ' && !e.shiftKey) || k === 'ArrowDown' && this.engine.paged?.() !== false) { stop(); this.next(); }
    else if (k === 'PageUp' || (k === ' ' && e.shiftKey) || k === 'ArrowUp' && this.engine.paged?.() !== false) { stop(); this.prev(); }
    else if (k === 'Home') { stop(); this.engine.seek(+this.slider.min, true); }
    else if (k === 'End') { stop(); this.engine.seek(+this.slider.max, true); }
    else if (k.toLowerCase() === 't' && this.engine.hasToc?.()) { stop(); this.togglePanel('toc'); }
    else if (k === 'Delete') { stop(); this.deleteBook(); }
  }

  zoom(d) {
    const p = this.prefs;
    if (this.info.engine === 'pdf') p.pdfZoom = d === 0 ? 1 : clamp(+(p.pdfZoom * (d > 0 ? 1.15 : 1 / 1.15)).toFixed(3), 0.4, 5);
    else if (this.info.engine === 'comic') { p.comicFit = d > 0 ? 'width' : 'page'; }
    else p.fontScale = d === 0 ? 100 : clamp(p.fontScale + d * 10, 60, 250);
    this.applyPrefs();
  }

  async fullscreen() {
    try {
      if (window.__TAURI__) await this.ctx.call('toggle_fullscreen');
      else if (document.fullscreenElement) await document.exitFullscreen();
      else await this.root.requestFullscreen();
    } catch (e) { console.warn(e); }
  }

  // ---------------------------------------------------------------- giao diện
  applyTheme() {
    const t = themeOf(this.prefs);
    this.root.style.setProperty('--r-bg', t.bg);
    this.root.style.setProperty('--r-fg', t.fg);
    this.root.dataset.ui = t.ui;
    this.root.dataset.theme = this.prefs.theme === 'auto' ? (appDark() ? 'night' : 'white') : this.prefs.theme;
    this.root.classList.toggle('no-motion', reduceMotion());
  }
  /** Áp tuỳ chọn; `persist` = người đọc vừa chỉnh → ghi lại cho riêng cuốn này. */
  applyPrefs(persist = true) {
    if (persist) savePrefs(this.prefs, this.book.id);
    this.applyTheme();
    this.engine?.apply(this.prefs);
    if (!this.pop.hidden) this.renderStyle();
  }

  togglePanel(which, force) {
    if (which === 'style') {
      this.panel.hidden = true; this.root.classList.remove('panel-open');
      this.pop.hidden = force != null ? !force : !this.pop.hidden;
      if (!this.pop.hidden) { this.renderStyle(); this.setChrome(true); clearTimeout(this.hideT); }
      return;
    }
    this.pop.hidden = true;
    const open = force ?? (this.panel.hidden || this.panel.dataset.kind !== which);
    this.panel.hidden = !open;
    this.root.classList.toggle('panel-open', open);
    if (!open) return this.autoHide();
    this.panel.dataset.kind = which;
    this.setChrome(true); clearTimeout(this.hideT);
    which === 'toc' ? this.renderToc() : this.renderSearch();
  }

  renderToc() {
    if (this.ctx.notes && this.tocTab === 'notes') return this.renderNotes();
    if (this.markBtn && (this.tocTab === 'marks' || !this.engine.hasToc?.())) return this.renderMarks();
    const items = this.engine.toc?.() || [];
    const curHref = this.engine.currentTocHref?.();
    const list = (arr, depth) => h('ol', { class: 'r-toc' + (depth ? ' sub' : '') }, ...arr.map((it) => h('li', {},
      h('button', { class: 'r-toc-item' + (it.href === curHref ? ' current' : ''), 'aria-current': it.href === curHref ? 'true' : null,
        onclick: () => { this.engine.goTo(it.href); this.closeOverlays(); } }, h('span', {}, it.label || '—'), it.page != null ? h('span', { class: 'muted' }, String(it.page)) : null),
      it.subitems?.length ? list(it.subitems, depth + 1) : null)));
    this.panel.replaceChildren(this.tocHead('Mục lục'),
      h('div', { class: 'r-panel-body' }, items.length ? list(items, 0) : h('p', { class: 'muted pad-s' }, 'Sách này không có mục lục.')));
    this.panel.querySelector('.current')?.scrollIntoView({ block: 'center' });
  }

  /** Đầu ngăn mục lục: có dấu trang thì thêm hai thẻ "Mục lục | Dấu trang". */
  tocHead(title) {
    const close = h('button', { class: 'r-btn', 'aria-label': 'Đóng', onclick: () => this.closeOverlays() }, '✕');
    const tabs = [];
    if (this.engine.hasToc?.()) tabs.push(['toc', 'Mục lục']);
    if (this.markBtn) tabs.push(['marks', `Dấu trang (${this.marks.length})`]);
    if (this.ctx.notes) tabs.push(['notes', `Ghi chú (${this.notes.length})`]);
    if (tabs.length < 2) return h('div', { class: 'r-panel-head' }, h('b', {}, title), close);
    if (!tabs.some(([k]) => k === this.tocTab)) this.tocTab = tabs[0][0];
    const tab = (k, label) => h('button', { role: 'radio', 'aria-checked': this.tocTab === k ? 'true' : 'false', onclick: () => { this.tocTab = k; this.renderToc(); } }, label);
    return h('div', { class: 'r-panel-head' }, h('div', { class: 'r-seg r-tabs', role: 'radiogroup' }, ...tabs.map(([k, l]) => tab(k, l))), close);
  }

  renderMarks() {
    const here = new Set(this.marksHere());
    const del = (m) => h('button', { class: 'r-btn r-mark-del', 'aria-label': 'Xoá dấu trang', onclick: async (e) => {
      e.stopPropagation();
      try { await this.ctx.call('bookmark_remove', { bookmark: m.id }); this.marks = this.marks.filter((x) => x !== m); } catch (err) { this.ctx.fail(err); }
      this.updateMark(); this.renderToc();
    } }, '✕');
    const items = this.marks.map((m) => h('li', { class: 'r-mark-row' },
      h('button', { class: 'r-toc-item' + (here.has(m) ? ' current' : ''), onclick: () => this.goToMark(m) },
        h('span', {}, m.label || '—'), h('span', { class: 'muted' }, pct(m.progress))), del(m)));
    this.panel.replaceChildren(this.tocHead('Dấu trang'),
      h('div', { class: 'r-panel-body' }, items.length ? h('ol', { class: 'r-toc' }, ...items)
        : h('p', { class: 'muted pad-s' }, 'Chưa có dấu trang. Bấm biểu tượng dấu trang ở thanh dưới để đánh dấu trang đang đọc.')));
  }

  renderSearch() {
    const input = h('input', { type: 'search', placeholder: 'Tìm trong sách (có/không dấu)…', value: this.lastQuery || '', 'aria-label': 'Tìm trong sách' });
    const status = h('div', { class: 'muted small pad-s' });
    const results = h('div', { class: 'r-results' });
    const run = async () => {
      const q = input.value.trim();
      this.lastQuery = q;
      const token = (this.searchToken = {});
      results.replaceChildren();
      this.engine.clearSearch?.();
      if (q.length < 2) { status.textContent = q ? 'Gõ ít nhất 2 ký tự.' : ''; return; }
      status.textContent = 'Đang tìm…';
      let n = 0;
      try {
        for await (const r of this.engine.search(q)) {
          if (token !== this.searchToken) return;
          if (r.progress != null) { status.textContent = `Đang tìm… ${pct(r.progress)}`; continue; }
          results.append(h('div', { class: 'r-res-group' }, r.label || ''));
          for (const it of r.items) {
            n++;
            results.append(h('button', { class: 'r-res', onclick: () => this.engine.goTo(it.target, true) },
              h('span', {}, it.pre), h('mark', {}, it.match), h('span', {}, it.post)));
          }
          if (n >= 500) break;
        }
        if (token === this.searchToken) status.textContent = n ? `${n >= 500 ? '500+' : n} kết quả` : 'Không tìm thấy.';
      } catch (e) { status.textContent = 'Lỗi tìm: ' + (e?.message || e); }
    };
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); run(); } });
    input.addEventListener('input', debounce(run, 450));
    this.panel.replaceChildren(h('div', { class: 'r-panel-head' }, h('b', {}, 'Tìm trong sách'), h('button', { class: 'r-btn', 'aria-label': 'Đóng', onclick: () => { this.engine.clearSearch?.(); this.closeOverlays(); } }, '✕')),
      h('div', { class: 'r-search' }, input), status, h('div', { class: 'r-panel-body' }, results));
    setTimeout(() => input.focus(), 0);
    if (this.lastQuery) run();
  }

  renderStyle() {
    const p = this.prefs, eng = this.info.engine;
    const seg = (key, opts) => h('div', { class: 'r-seg', role: 'radiogroup' }, ...opts.map(([v, label, title]) =>
      h('button', { role: 'radio', 'aria-checked': String(p[key] === v), title: title || label, onclick: () => { p[key] = v; this.applyPrefs(); } }, label)));
    const themes = h('div', { class: 'r-themes', role: 'radiogroup', 'aria-label': 'Màu nền' },
      ...[['auto', 'Tự động', null], ...Object.entries(THEMES).map(([k, t]) => [k, t.label, t])].map(([k, label, t]) =>
        h('button', { role: 'radio', 'aria-checked': String(p.theme === k), title: label, 'aria-label': label, class: 'r-swatch ' + k,
          style: t ? `background:${t.bg};color:${t.fg}` : null, onclick: () => { p.theme = k; this.applyPrefs(); } }, 'Aa')));
    const rows = [h('div', { class: 'r-pop-row' }, themes)];
    if (eng === 'foliate' || eng === 'text') {
      rows.push(h('div', { class: 'r-pop-row r-size' },
        h('button', { class: 'r-btn big', 'aria-label': 'Chữ nhỏ hơn', onclick: () => this.zoom(-1) }, h('span', { style: 'font-size:13px' }, 'A')),
        h('span', { class: 'r-size-val' }, p.fontScale + '%'),
        h('button', { class: 'r-btn big', 'aria-label': 'Chữ lớn hơn', onclick: () => this.zoom(+1) }, h('span', { style: 'font-size:21px' }, 'A'))),
      h('div', { class: 'r-pop-row' }, h('label', {}, 'Phông'), seg('font', Object.entries(FONTS).map(([k, f]) => [k, f.label]))),
      h('div', { class: 'r-pop-row' }, h('label', {}, 'Giãn dòng'), seg('lineHeight', [[1.3, 'Hẹp'], [1.5, 'Vừa'], [1.8, 'Rộng']])),
      h('div', { class: 'r-pop-row' }, h('label', {}, 'Lề'), seg('margin', [['narrow', 'Hẹp'], ['normal', 'Vừa'], ['wide', 'Rộng']])),
      h('div', { class: 'r-pop-row' }, h('label', {}, 'Căn đều'), seg('justify', [[true, 'Bật'], [false, 'Tắt']])));
      if (eng === 'foliate' && !this.engine.fixed) rows.push(h('div', { class: 'r-pop-row' }, h('label', {}, 'Kiểu đọc'), seg(this.flowKey(), [['paginated', 'Lật trang'], ['scrolled', 'Cuộn']])),
        h('div', { class: 'r-pop-row' }, h('label', {}, 'Chuyển trang'), seg('pageTurn', [['flip', 'Lật'], ['slide', 'Trượt'], ['none', 'Không']])));
    } else if (eng === 'comic') {
      rows.push(h('div', { class: 'r-pop-row' }, h('label', {}, 'Kiểu đọc'), seg('comicScroll', [[false, 'Lật trang'], [true, 'Cuộn dọc', 'Cuộn dọc liên tục (webtoon)']])));
      if (!p.comicScroll) rows.push(h('div', { class: 'r-pop-row' }, h('label', {}, 'Số trang'), seg('comicLayout', [['auto', 'Tự động'], ['single', '1 trang'], ['double', '2 trang']])),
        h('div', { class: 'r-pop-row' }, h('label', {}, 'Vừa'), seg('comicFit', [['page', 'Trang'], ['width', 'Chiều rộng']])));
      rows.push(h('div', { class: 'r-pop-row' }, h('label', {}, 'Hướng'), seg('comicDir', [['ltr', 'Trái → phải'], ['rtl', 'Phải → trái', 'Manga']])),
        h('div', { class: 'r-pop-row' }, h('label', {}, 'Chuyển trang'), seg('pageTurn', [['flip', 'Lật'], ['slide', 'Trượt'], ['none', 'Không']])));
    } else if (eng === 'pdf') {
      rows.push(h('div', { class: 'r-pop-row' }, h('label', {}, 'Kiểu đọc'), seg('pdfFlow', [['scrolled', 'Cuộn'], ['paginated', 'Từng trang']])),
        h('div', { class: 'r-pop-row' }, h('label', {}, 'Chuyển trang'), seg('pageTurn', [['flip', 'Lật'], ['slide', 'Trượt'], ['none', 'Không']])),
        h('div', { class: 'r-pop-row' }, h('label', {}, 'Vừa khung'), seg('pdfFit', [['width', 'Chiều ngang'], ['page', 'Cả trang']])),
        h('div', { class: 'r-pop-row' }, h('label', {}, 'Cắt lề trắng'), seg('pdfCrop', [[true, 'Bật'], [false, 'Tắt']])),
        h('div', { class: 'r-pop-row r-size' },
          h('button', { class: 'r-btn big', 'aria-label': 'Thu nhỏ', onclick: () => this.zoom(-1) }, '−'),
          h('button', { class: 'r-btn text', onclick: () => this.zoom(0), title: 'Vừa khung (Ctrl+0)' }, Math.round(p.pdfZoom * 100) + '%'),
          h('button', { class: 'r-btn big', 'aria-label': 'Phóng to', onclick: () => this.zoom(+1) }, '+')));
    }
    this.pop.replaceChildren(...rows);
  }

  moreMenu(e) {
    const r = e.currentTarget.getBoundingClientRect();
    const items = [
      this.info.prev ? { label: `‹ Vol trước: ${this.info.prev.title}`, run: () => this.openVolume(this.info.prev) } : null,
      this.info.next ? { label: `Vol sau: ${this.info.next.title} ›`, run: () => this.openVolume(this.info.next) } : null,
      this.ctx.mobile ? null : { label: 'Toàn màn hình (F11)', run: () => this.fullscreen() },
      this.ctx.mobile ? null : { label: 'Mở bằng ứng dụng mặc định', run: () => this.openExternal() },
      this.ctx.notes && this.book.id >= 0 ? { label: '✎ Ghi chú trang này', run: () => this.openNoteEditor(null, { locator: this.engine.noteLocator?.() ?? this.loc.locator ?? null, excerpt: '' }) } : null,
      this.book.id < 0 ? null : { label: 'Đánh dấu đã đọc', run: async () => { await this.ctx.call('set_read_status', { ids: [this.book.id], status: 'read' }).catch(this.ctx.fail); this.changed = false; this.ctx.toast('Đã đánh dấu đã đọc.'); } },
      this.book.id < 0 ? null : '-',
      this.book.id < 0 ? null : { label: 'Xoá vào Thùng rác… (Delete)', danger: true, run: () => this.deleteBook() },
    ].filter(Boolean);
    const m = h('div', { class: 'menu r-menu', role: 'menu' }, ...items.map((it) => it === '-' ? h('hr') :
      h('button', { role: 'menuitem', class: it.danger ? 'danger' : '', onclick: () => { m.remove(); it.run(); } }, it.label)));
    this.root.append(m);
    // Thanh điều khiển ở đáy (iPad/iPhone): mở menu lên phía trên nút.
    m.style.top = (r.bottom + 6 + m.offsetHeight > innerHeight - 8 ? Math.max(8, r.top - 6 - m.offsetHeight) : r.bottom + 6) + 'px';
    m.style.left = Math.max(8, Math.min(r.right - m.offsetWidth, innerWidth - m.offsetWidth - 8)) + 'px';
    clearTimeout(this.hideT);
    const off = (ev) => { if (!m.contains(ev.target)) { m.remove(); removeEventListener('pointerdown', off, true); } };
    setTimeout(() => addEventListener('pointerdown', off, true), 0);
  }

  async openExternal() {
    try { await this.ctx.call('open_external', { id: this.book.id }); } catch (e) { this.ctx.fail(e); }
  }

  /** Xoá sách đang đọc (E7-14): xác nhận → Thùng rác → về thư viện. */
  async deleteBook() {
    if (this.book.id < 0) return this.ctx.toast('Sách này không nằm trong thư viện – không xoá từ đây.');
    await this.flush();
    if (await this.ctx.onDelete(this.book)) await this.close(true, true);
  }

  /** Điện thoại lưu kiểu đọc riêng (`phoneFlow`, mặc định cuộn) để không kế thừa 'Lật trang' đã lưu từ trước. */
  flowKey() { return this.ctx.phone ? 'phoneFlow' : 'flow'; }
  flow() { return this.prefs[this.flowKey()]; }

  // ---------------------------------------------------------------- slider + xem trước trang
  showPreview() {
    const label = this.engine.previewLabel?.(+this.slider.value);
    if (!label) return;
    this.preview.hidden = false;
    if (label !== this.lastPreview) this.preview.replaceChildren(...this.engine.previewContent?.(+this.slider.value) || [h('span', {}, label)]);
    this.lastPreview = label;
    const r = this.slider.getBoundingClientRect(), f = (+this.slider.value - +this.slider.min) / ((+this.slider.max - +this.slider.min) || 1);
    this.preview.style.left = clamp(r.left + f * r.width - this.preview.offsetWidth / 2, 8, innerWidth - this.preview.offsetWidth - 8) + 'px';
  }
  hoverPreview(e) {
    if (this.slider.matches(':active')) return;
    const r = this.slider.getBoundingClientRect(), f = clamp((e.clientX - r.left) / r.width, 0, 1);
    const v = +this.slider.min + f * (+this.slider.max - +this.slider.min);
    const label = this.engine.previewLabel?.(v);
    if (!label) return;
    this.preview.hidden = false;
    if (label !== this.lastPreview) this.preview.replaceChildren(...this.engine.previewContent?.(v) || [h('span', {}, label)]);
    this.lastPreview = label;
    this.preview.style.left = clamp(e.clientX - this.preview.offsetWidth / 2, 8, innerWidth - this.preview.offsetWidth - 8) + 'px';
  }


  // ---------------------------------------------------------------- ghi chú + trích đoạn
  injectNoteCss() {
    if (document.getElementById('r-note-css')) return;
    const st = document.createElement('style');
    st.id = 'r-note-css';
    st.textContent = `
      .r-selbar{position:absolute;z-index:60;left:50%;transform:translateX(-50%);
        /* Điện thoại/iPad: thanh công cụ nằm ở đáy (tiến độ --rb + hàng nút --rt) nên hàng Đánh dấu
           phải nằm TRÊN cả hai hàng đó, không chồng lên hàng nút như bản 0.1.7 (bottom:82px).
           Nền đặc tuyệt đối: bản 0.1.9 chữ sách xuyên qua hàng này trên POCO. */
        bottom:calc(var(--rb, 82px) + var(--rt, 0px) + 8px + env(safe-area-inset-bottom,0px));
        display:flex;gap:5px;align-items:center;justify-content:center;flex-wrap:nowrap;overflow:hidden;
        width:max-content;max-width:calc(100vw - 16px);box-sizing:border-box;
        padding:8px 10px;border-radius:16px;background:#071426;border:1px solid rgba(232,182,76,.65);box-shadow:0 10px 30px rgba(0,0,0,.55)}
      .r-selbar .cap{flex:none;color:#f7ecd2;font-size:13px;font-weight:600;white-space:nowrap}
      .r-hl-btn{white-space:nowrap;font-size:12.5px}
      .r-hl-label{display:inline-flex;align-items:center;gap:4px}
      .r-selbar[hidden],.r-notebox[hidden]{display:none}
      .r-selbar .dot{width:30px;height:30px;flex:none;border-radius:50%;border:2px solid rgba(255,255,255,.35);cursor:pointer;padding:0}
      .r-selbar .dot:active{transform:scale(.9)}
      .r-selbar button.lbl{flex:none;background:#10283f;border:1px solid rgba(247,236,210,.35);border-radius:10px;color:#f7ecd2;font:inherit;font-size:13px;cursor:pointer;padding:7px 8px;min-height:38px;white-space:nowrap}
      .r-selbar button.x{width:36px;padding:7px 0;font-size:15px}
      @media (max-width:640px){
        .r-selbar{left:8px;right:8px;width:auto;max-width:none;transform:none;justify-content:space-between;gap:3px;padding:7px 8px}
        .r-selbar .cap{font-size:12.5px}
        .r-selbar .dot{width:28px;height:28px}
        .r-selbar button.lbl{font-size:12.5px;padding:6px;min-height:36px}
        .r-selbar button.x{width:32px;padding:6px 0}
      }
      .r-notebox{position:absolute;z-index:61;left:50%;top:50%;transform:translate(-50%,-50%);width:min(440px,92vw);
        background:#0b2138;color:#f7ecd2;border:1px solid rgba(232,182,76,.5);border-radius:18px;padding:16px;
        box-shadow:0 24px 60px rgba(0,0,0,.55);display:flex;flex-direction:column;gap:10px}
      .r-notebox .ex{border-left:3px solid #e8b64c;padding:2px 0 2px 10px;font-style:italic;opacity:.92;max-height:110px;overflow:auto}
      .r-notebox textarea{width:100%;box-sizing:border-box;min-height:84px;resize:vertical;border-radius:12px;border:1px solid rgba(247,236,210,.3);
        background:rgba(255,255,255,.06);color:inherit;font:inherit;padding:10px}
      .r-notebox .row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
      .r-notebox .dot{width:24px;height:24px;border-radius:50%;border:2px solid transparent;cursor:pointer;padding:0}
      .r-notebox .dot[aria-checked="true"]{border-color:#f7ecd2;transform:scale(1.12)}
      .r-notebox .btn{border:1px solid rgba(247,236,210,.35);background:rgba(255,255,255,.07);color:inherit;border-radius:10px;padding:8px 14px;cursor:pointer;font:inherit}
      .r-notebox .btn.primary{background:linear-gradient(180deg,#f0c96a,#dfa93c);color:#14263f;border-color:transparent;font-weight:600}
      .r-notebox .btn.danger{color:#ff9d9d;margin-right:auto}
      .r-notebox .btn[aria-pressed="true"]{background:rgba(232,182,76,.28);border-color:#e8b64c}
      .r-note-row{display:flex;align-items:stretch;gap:2px}
      .r-note-row .r-toc-item{flex:1;text-align:left}
      .r-note-ex{display:block;font-style:italic;opacity:.85}
      .r-note-txt{display:block;margin-top:2px}
      .r-note-pin{flex:none;background:none;border:0;cursor:pointer;font-size:16px;padding:0 6px;opacity:.45;filter:grayscale(1)}
      .r-note-pin.on{opacity:1;filter:none}
      .r-flip-shade{position:absolute;inset:0;pointer-events:none;z-index:5;opacity:0}
      .reader.turn-flip-next .r-stage,.reader.turn-flip-prev .r-stage{transform-origin:50% 50%}
      .reader.turn-flip-next .r-stage{animation:rFlipNext .34s ease-out}
      .reader.turn-flip-prev .r-stage{animation:rFlipPrev .34s ease-out}
      .reader.turn-slide-next .r-stage{animation:rSlideNext .28s ease-out}
      .reader.turn-slide-prev .r-stage{animation:rSlidePrev .28s ease-out}
      .reader.turn-flip-next .r-flip-shade{background:linear-gradient(90deg,transparent 55%,rgba(0,0,0,.28) 82%,rgba(255,240,200,.20));animation:rShade .34s ease-out}
      .reader.turn-flip-prev .r-flip-shade{background:linear-gradient(270deg,transparent 55%,rgba(0,0,0,.28) 82%,rgba(255,240,200,.20));animation:rShade .34s ease-out}
      @keyframes rFlipNext{0%{transform:perspective(1400px) rotateY(7deg) translateX(14px);opacity:.55}100%{transform:none;opacity:1}}
      @keyframes rFlipPrev{0%{transform:perspective(1400px) rotateY(-7deg) translateX(-14px);opacity:.55}100%{transform:none;opacity:1}}
      @keyframes rSlideNext{0%{transform:translateX(46px);opacity:.4}100%{transform:none;opacity:1}}
      @keyframes rSlidePrev{0%{transform:translateX(-46px);opacity:.4}100%{transform:none;opacity:1}}
      @keyframes rShade{0%{opacity:1}100%{opacity:0}}
      .pdf-text{position:absolute;inset:0;overflow:hidden;line-height:1;text-align:initial;user-select:text;-webkit-user-select:text}
      .pdf-text span{user-select:text;-webkit-user-select:text}
      .txt-col,.txt-col p{user-select:text;-webkit-user-select:text}
      .pdf-text span{position:absolute;color:transparent;white-space:pre;transform-origin:0 0;cursor:text}
      .pdf-text ::selection{background:rgba(232,182,76,.45)}
      .pdf-hl{position:absolute;border-radius:3px;pointer-events:auto;cursor:pointer;mix-blend-mode:multiply}
    `;
    document.head.append(st);
  }

  /** Thanh đánh dấu cố định ở đáy màn hình đọc (trên thanh điều khiển dưới): bôi chọn là hiện,
   *  giữ nguyên tới khi bấm chấm màu/Note/Dịch/✕ hoặc bỏ chọn hẳn. Không nổi theo đoạn chọn nữa
   *  vì trên Android nó bị thanh chọn chữ gốc che / đẩy khỏi mép màn hình. */
  showSelection({ excerpt, locator }) {
    if (!this.ctx.notes || this.book.id < 0 || !excerpt?.trim()) return false;
    const sel = { excerpt: excerpt.trim(), locator };
    // Người đọc vừa đóng/lưu đúng đoạn này: vòng kiểm tra định kỳ không được bật lại thanh.
    if (this.selDismissed === sel.excerpt + '\u0000' + (sel.locator || '')) return true;
    clearTimeout(this.selHideT);
    if (!this.selBar.hidden && this.pendingSel?.excerpt === sel.excerpt && this.pendingSel?.locator === sel.locator) return true;
    this.pendingSel = sel;
    const dots = Object.entries(NOTE_COLORS).map(([c, hex]) =>
      h('button', { class: 'dot', style: `background:${hex}`, title: 'Đánh dấu', 'aria-label': 'Đánh dấu màu ' + c,
        onpointerdown: (e) => e.preventDefault(),
        onclick: () => this.saveNote({ ...this.pendingSel, note: '', color: c }) }));
    this.selBar.replaceChildren(h('span', { class: 'cap' }, 'Đánh dấu:'), ...dots,
      h('button', { class: 'lbl', onpointerdown: (e) => e.preventDefault(),
        onclick: () => { const d = this.pendingSel; this.hideSelection(); this.openNoteEditor(null, d); } }, '✎ Note'),
      h('button', { class: 'lbl', onpointerdown: (e) => e.preventDefault(),
        onclick: () => { const d = this.pendingSel; this.hideSelection(); this.translateSel(d.excerpt); } }, '🌐 Dịch'),
      h('button', { class: 'lbl x', title: 'Đóng', 'aria-label': 'Đóng thanh đánh dấu', onpointerdown: (e) => e.preventDefault(),
        onclick: () => this.hideSelection() }, '✕'));
    this.selBar.hidden = false;
    this.root.classList.add('sel-open');
    clearTimeout(this.hideT);
    this.setChrome(true); // thanh công cụ trên/dưới hiện lại và ở nguyên suốt lúc bôi chọn
    return true;
  }
  /** Dự phòng chắc chắn (0.1.8): sự kiện selectionchange/touchend trong iframe EPUB trên
   *  Android WebView có thể không tới được app (ảnh chụp thật 31/12: đoạn đã chọn xanh,
   *  menu gốc Android hiện, mà hàng Đánh dấu không hiện). Nên khi trình đọc đang mở, cứ
   *  500ms tự đọc selection của document đang hiện; có chữ chọn là hiện hàng Đánh dấu. */
  startSelectionWatch() {
    clearInterval(this.selWatchT);
    this.selWatchT = setInterval(() => {
      if (this.closed || document.visibilityState !== 'visible' || !this.noteBox?.hidden) return;
      let found = false;
      try { found = !!this.engine?.pollSelection?.(); } catch (e) { console.warn('pollSelection', e); }
      if (!found) { this.selDismissed = null; this.hideSelectionSoon(); }
    }, 500);
  }
  /** Nút Đánh dấu thường trực: đọc ngay đoạn đang chọn; chưa chọn thì nhắc bôi chọn trước. */
  markSelection() {
    this.setChrome(true); clearTimeout(this.hideT);
    if (!this.selBar.hidden && this.pendingSel) return;
    this.selDismissed = null; // bấm nút là muốn hiện lại kể cả đoạn vừa đóng
    let found = false;
    try { found = !!this.engine?.pollSelection?.(); } catch (e) { console.warn('pollSelection', e); }
    if (!found || this.selBar.hidden) this.ctx.toast('Bôi chọn đoạn văn trước, rồi bấm Đánh dấu.');
  }
  hideSelection() {
    clearTimeout(this.selHideT);
    if (this.pendingSel) this.selDismissed = this.pendingSel.excerpt + '\u0000' + (this.pendingSel.locator || '');
    this.selBar.hidden = true; this.pendingSel = null; this.root?.classList.remove('sel-open');
    if (this.noteBox?.hidden) this.autoHide(2500); // xong việc chọn: thanh công cụ tự ẩn lại như cũ
  }
  /** Bỏ chọn thì ẩn sau một nhịp ngắn: kéo tay nắm trên Android selection có thể rỗng thoáng qua,
   *  ẩn ngay là mất thanh giữa lúc đang chỉnh đoạn chọn. */
  hideSelectionSoon() {
    if (this.selBar.hidden) return;
    clearTimeout(this.selHideT);
    this.selHideT = setTimeout(() => this.hideSelection(), 900);
  }

  async saveNote({ locator, excerpt, note, color }) {
    try {
      const n = await this.ctx.call('note_add', {
        id: this.book.id, locator: locator ?? null, progress: this.loc.fraction,
        excerpt: excerpt || '', note: note || '', color: color || 'gold',
      });
      this.notes = [...this.notes, n];
      this.sortNotes();
      this.engine.applyNotes?.(this.notes);
      this.hideSelection();
      this.ctx.toast(note ? 'Đã lưu ghi chú.' : 'Đã đánh dấu đoạn này.');
      if (!this.panel.hidden && this.tocTab === 'notes') this.renderNotes();
    } catch (e) { this.ctx.fail(e); }
  }
  sortNotes() { this.notes.sort((a, b) => (b.pinned - a.pinned) || (a.progress - b.progress) || (a.created_at - b.created_at)); }

  /** Hộp sửa ghi chú: note có sẵn, hoặc bản nháp từ đoạn bôi chọn / trang hiện tại. */
  openNoteEditor(note, draft) {
    this.noteClickedAt = Date.now();
    let color = note?.color || draft?.color || 'gold';
    let pinned = !!note?.pinned;
    const area = h('textarea', { placeholder: 'Viết ghi chú…', 'aria-label': 'Nội dung ghi chú' });
    area.value = note?.note || '';
    const excerpt = note?.excerpt || draft?.excerpt || '';
    const dots = h('div', { class: 'row', role: 'radiogroup', 'aria-label': 'Màu đánh dấu' },
      ...Object.entries(NOTE_COLORS).map(([c, hex]) => h('button', {
        class: 'dot', style: `background:${hex}`, role: 'radio', 'aria-checked': String(c === color), 'aria-label': 'Màu ' + c,
        onclick: (e) => { color = c; [...dots.children].forEach((d) => d.setAttribute('aria-checked', String(d === e.currentTarget))); },
      })));
    const pinBtn = h('button', { class: 'btn', 'aria-pressed': String(pinned), onclick: () => { pinned = !pinned; pinBtn.setAttribute('aria-pressed', String(pinned)); pinBtn.textContent = pinned ? '📌 Đã ghim' : '📌 Ghim'; } },
      pinned ? '📌 Đã ghim' : '📌 Ghim');
    const close = () => { this.noteBox.hidden = true; this.noteBox.replaceChildren(); this.autoHide(2500); };
    const save = async () => {
      try {
        if (note) {
          const u = await this.ctx.call('note_update', { uid: note.uid, note: area.value, color, pinned });
          if (u) this.notes = this.notes.map((x) => (x.uid === u.uid ? u : x));
        } else {
          const n = await this.ctx.call('note_add', {
            id: this.book.id, locator: draft?.locator ?? null, progress: this.loc.fraction,
            excerpt, note: area.value, color,
          });
          if (pinned) { const u = await this.ctx.call('note_update', { uid: n.uid, note: area.value, color, pinned }); this.notes.push(u || n); }
          else this.notes.push(n);
        }
        this.sortNotes();
        this.engine.applyNotes?.(this.notes);
        close();
        this.ctx.toast('Đã lưu ghi chú.');
        if (!this.panel.hidden && this.tocTab === 'notes') this.renderNotes();
      } catch (e) { this.ctx.fail(e); }
    };
    const del = note ? h('button', { class: 'btn danger', onclick: async () => {
      try {
        await this.ctx.call('note_remove', { uid: note.uid });
        this.notes = this.notes.filter((x) => x.uid !== note.uid);
        this.engine.applyNotes?.(this.notes);
        close();
        this.ctx.toast('Đã xoá ghi chú.');
        if (!this.panel.hidden && this.tocTab === 'notes') this.renderNotes();
      } catch (e) { this.ctx.fail(e); }
    } }, 'Xoá') : null;
    this.noteBox.replaceChildren(
      h('b', {}, note ? 'Ghi chú' : 'Ghi chú mới'),
      excerpt ? h('div', { class: 'ex', style: `border-color:${noteColor(color)}` }, excerpt) : null,
      area,
      h('div', { class: 'row' }, dots, pinBtn),
      h('div', { class: 'row' }, del,
        h('button', { class: 'btn', onclick: close }, 'Huỷ'),
        h('button', { class: 'btn primary', onclick: save }, 'Lưu')));
    this.noteBox.hidden = false;
    setTimeout(() => area.focus(), 0);
  }

  renderNotes() {
    this.sortNotes();
    const rows = this.notes.map((n) => h('li', { class: 'r-note-row' },
      h('button', { class: 'r-toc-item', onclick: () => this.goToNote(n) },
        h('span', { style: `border-left:3px solid ${noteColor(n.color)};padding-left:8px;display:block` },
          n.excerpt ? h('span', { class: 'r-note-ex' }, n.excerpt.length > 140 ? n.excerpt.slice(0, 140) + '…' : n.excerpt) : null,
          n.note ? h('span', { class: 'r-note-txt' }, n.note) : null,
          !n.excerpt && !n.note ? h('span', {}, 'Đánh dấu') : null),
        h('span', { class: 'muted' }, pct(n.progress))),
      h('button', { class: 'r-note-pin' + (n.pinned ? ' on' : ''), title: n.pinned ? 'Bỏ ghim' : 'Ghim lên đầu',
        'aria-label': n.pinned ? 'Bỏ ghim' : 'Ghim lên đầu',
        onclick: async () => {
          try {
            const u = await this.ctx.call('note_update', { uid: n.uid, note: n.note, color: n.color, pinned: !n.pinned });
            if (u) this.notes = this.notes.map((x) => (x.uid === u.uid ? u : x));
            this.renderNotes();
          } catch (e) { this.ctx.fail(e); }
        } }, '📌'),
      h('button', { class: 'r-btn r-mark-del', 'aria-label': 'Sửa ghi chú', onclick: () => this.openNoteEditor(n) }, '✎'),
      n.excerpt ? h('button', { class: 'r-btn r-mark-del', 'aria-label': 'Chia sẻ ảnh quote', title: 'Chia sẻ ảnh quote', onclick: () => this.quoteImage(n) }, '🖼') : null));
    this.panel.replaceChildren(this.tocHead('Ghi chú'),
      h('div', { class: 'r-panel-body' },
        h('div', { class: 'pad-s' }, h('button', { class: 'btn', onclick: () => this.openNoteEditor(null, { locator: this.engine.noteLocator?.() ?? this.loc.locator ?? null, excerpt: '' }) }, '✎ Ghi chú trang này')),
        rows.length ? h('ol', { class: 'r-toc' }, ...rows)
          : h('p', { class: 'muted pad-s' }, 'Chưa có ghi chú. Bôi chọn một đoạn văn rồi chọn màu để đánh dấu, hoặc bấm ✎ Note để ghi chú kèm trích đoạn. Ghim 📌 để đưa ghi chú quan trọng lên đầu.')));
  }

  goToNote(n) {
    this.closeOverlays();
    const loc = n.locator || '';
    if (/^epubcfi\(/.test(loc)) this.engine.goTo(loc);
    else if (loc.startsWith('pdf:')) this.engine.seek(+loc.split(':')[1] || 0, true);
    else if (parsePage(loc) != null) this.engine.seek(parsePage(loc), true);
    else if (loc.startsWith('scroll:')) this.engine.seek(+loc.slice(7) || 0, true);
    else this.engine.seek(n.progress, true);
  }


  // ---------------------------------------------------------------- đọc thành tiếng + dịch
  /** Dịch đoạn bôi chọn Anh↔Việt. Nguồn chính Google Translate (endpoint gtx, CORS mở);
   *  dự phòng MyMemory. Bản cũ chỉ dùng MyMemory và không kiểm tra responseStatus:
   *  hết quota ngày (429) hoặc đoạn >500 byte thì translatedText chứa câu báo lỗi
   *  tiếng Anh, người dùng thấy "không dịch được" mà không rõ vì sao. */
  async translateSel(text) {
    const clean = String(text || '').replace(/\s+/g, ' ').trim();
    if (!clean) return;
    const isVi = /[àáâãèéêìíòóôõùúýăđêôơưạảấầẩẫậắằẳẵặẹẻẽếềểễệỉịọỏốồổỗộớờởỡợụủứừửữựỳỵỷỹ]/i.test(clean);
    const from = isVi ? 'vi' : 'en', to = isVi ? 'en' : 'vi';
    const box = (body, retry = false) => {
      this.noteBox.replaceChildren(
        h('b', {}, isVi ? 'Dịch Việt → Anh' : 'Dịch Anh → Việt'),
        h('div', { class: 'ex' }, clean.length > 400 ? clean.slice(0, 400) + '…' : clean),
        body,
        h('div', { class: 'row' },
          retry ? h('button', { class: 'btn', onclick: () => this.translateSel(clean) }, 'Thử lại') : null,
          h('button', { class: 'btn primary', onclick: () => { this.noteBox.hidden = true; this.autoHide(2500); } }, 'Đóng')));
      this.noteBox.hidden = false;
    };
    box(h('p', {}, 'Đang dịch…'));
    const fetchJson = async (url) => {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 15000);
      try {
        const r = await fetch(url, { signal: ctrl.signal });
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return await r.json();
      } finally { clearTimeout(timer); }
    };
    // Chia đoạn dài theo câu để không vượt giới hạn từng nguồn.
    const chunks = (maxBytes) => {
      const enc = new TextEncoder(), out = [];
      let cur = '';
      for (const part of clean.split(/(?<=[.!?…])\s+/)) {
        let rest = part;
        while (enc.encode(rest).length > maxBytes) {
          let cut = rest.length;
          while (cut > 1 && enc.encode(rest.slice(0, cut)).length > maxBytes) cut = Math.floor(cut * 0.9);
          const space = rest.lastIndexOf(' ', cut);
          if (space > cut * 0.5) cut = space;
          if (cur) { out.push(cur); cur = ''; }
          out.push(rest.slice(0, cut).trim());
          rest = rest.slice(cut).trim();
        }
        if (cur && enc.encode(cur + ' ' + rest).length > maxBytes) { out.push(cur); cur = rest; }
        else cur = cur ? cur + ' ' + rest : rest;
      }
      if (cur) out.push(cur);
      return out.filter(Boolean);
    };
    const viaGoogle = async () => {
      const parts = [];
      for (const chunk of chunks(1200)) {
        const url = 'https://translate.googleapis.com/translate_a/single?client=gtx'
          + `&sl=${from}&tl=${to}&dt=t&q=${encodeURIComponent(chunk)}`;
        const j = await fetchJson(url);
        const translated = Array.isArray(j?.[0]) ? j[0].map((seg) => seg?.[0] || '').join('') : '';
        if (!translated.trim()) throw new Error('Google không trả bản dịch');
        parts.push(translated.trim());
      }
      return parts.join(' ');
    };
    const viaMyMemory = async () => {
      const parts = [];
      for (const chunk of chunks(450)) {
        const url = 'https://api.mymemory.translated.net/get'
          + `?q=${encodeURIComponent(chunk)}&langpair=${from}%7C${to}`;
        const j = await fetchJson(url);
        const status = Number(j?.responseStatus);
        const translated = j?.responseData?.translatedText || '';
        if (status !== 200 || !translated.trim() || /MYMEMORY WARNING/i.test(translated)) {
          throw new Error(status === 429 ? 'MyMemory hết lượt dịch miễn phí hôm nay' : 'MyMemory trả mã ' + (status || '?'));
        }
        parts.push(translated.trim());
      }
      return parts.join(' ');
    };
    try {
      const cacheKey = 'tr2:' + from + '|' + to + ':' + clean.slice(0, 300);
      let out = localStorage.getItem(cacheKey), source = 'bộ nhớ đệm';
      if (!out) {
        try { out = await viaGoogle(); source = 'Google Translate'; }
        catch { out = await viaMyMemory(); source = 'MyMemory'; }
        if (out) try { localStorage.setItem(cacheKey, out); } catch { /* đầy bộ nhớ đệm */ }
      }
      let dict = null;
      if (!isVi && /^[A-Za-z][A-Za-z'-]{1,30}$/.test(clean)) {
        try {
          const d = await fetchJson('https://api.dictionaryapi.dev/api/v2/entries/en/' + encodeURIComponent(clean.toLowerCase()));
          const m = d?.[0]?.meanings?.[0];
          if (m) dict = h('p', {}, h('i', {}, m.partOfSpeech + ': '), m.definitions?.[0]?.definition || '');
        } catch { /* không có mục từ */ }
      }
      box(h('div', {},
        h('p', { style: 'font-size:1.08em' }, out),
        dict,
        h('p', { style: 'opacity:.65;font-size:.85em' }, 'Nguồn: ' + source)));
    } catch (e) {
      const offline = !navigator.onLine;
      box(h('p', {}, offline
        ? 'Máy đang mất mạng nên chưa dịch được. Kết nối mạng rồi bấm Thử lại nhé.'
        : 'Chưa dịch được lúc này (cả Google Translate và MyMemory đều không trả kết quả). Bấm Thử lại sau ít phút nhé.'), true);
    }
  }

  toggleTts() {
    if (!('speechSynthesis' in window)) return this.ctx.toast('Máy này không có giọng đọc hệ thống.');
    if (this.ttsOn) return this.stopTts();
    this.openTtsPanel();
  }
  openTtsPanel() {
    let rate = +(localStorage.getItem('ttsRate') || 1);
    let sleep = 0;
    const rateRow = h('div', { class: 'row', role: 'radiogroup', 'aria-label': 'Tốc độ đọc' },
      ...[0.8, 1, 1.25, 1.5].map((r) => h('button', { class: 'btn', 'aria-pressed': String(r === rate),
        onclick: (e) => { rate = r; localStorage.setItem('ttsRate', r); [...rateRow.children].forEach((b) => b.setAttribute('aria-pressed', String(b === e.currentTarget))); } }, r + 'x')));
    const sleepRow = h('div', { class: 'row', role: 'radiogroup', 'aria-label': 'Hẹn giờ ngủ' },
      ...[[0, 'Tắt'], [15, '15 phút'], [30, '30 phút'], [60, '60 phút'], [-1, 'Hết chương']].map(([v, l]) =>
        h('button', { class: 'btn', 'aria-pressed': String(v === sleep),
          onclick: (e) => { sleep = v; [...sleepRow.children].forEach((b) => b.setAttribute('aria-pressed', String(b === e.currentTarget))); } }, l)));
    this.noteBox.replaceChildren(
      h('b', {}, '🔊 Đọc thành tiếng'),
      h('p', { class: 'muted' }, 'Dùng giọng hệ thống của máy (ưu tiên giọng tiếng Việt nếu có). Nội dung sách không gửi lên máy chủ của app; một số giọng hệ thống có thể dùng dịch vụ online của hãng máy.'),
      h('div', {}, 'Tốc độ'), rateRow,
      h('div', {}, 'Hẹn giờ ngủ tự dừng'), sleepRow,
      h('div', { class: 'row' },
        h('button', { class: 'btn', onclick: () => { this.noteBox.hidden = true; this.autoHide(2500); } }, 'Huỷ'),
        h('button', { class: 'btn primary', onclick: () => { this.noteBox.hidden = true; this.startTts(rate, sleep); } }, '▶ Đọc từ trang này')));
    this.noteBox.hidden = false;
  }
  async startTts(rate, sleepMin) {
    const paras = await this.engine.ttsText?.().catch(() => null);
    if (!paras?.length) return this.ctx.toast('Trang này không có chữ để đọc (truyện tranh/PDF scan).');
    this.stopTts();
    this.ttsOn = true;
    this.ttsBtn.textContent = '⏹';
    const voices = speechSynthesis.getVoices();
    const vi = voices.find((v) => /^vi/i.test(v.lang));
    clearTimeout(this.ttsSleepT);
    if (sleepMin > 0) this.ttsSleepT = setTimeout(() => this.stopTts(), sleepMin * 60000);
    let i = 0;
    const speakNext = () => {
      if (!this.ttsOn) return;
      if (i >= paras.length) {
        if (sleepMin === -1) return this.stopTts();
        // Hết trang/chương hiện tại: lật trang rồi đọc tiếp.
        const before = this.loc.fraction;
        this.next();
        setTimeout(async () => {
          if (!this.ttsOn) return;
          if (Math.abs(this.loc.fraction - before) < 0.00001) return this.stopTts();
          const next = await this.engine.ttsText?.().catch(() => null);
          if (!next?.length) return this.stopTts();
          paras.splice(0, paras.length, ...next);
          i = 0;
          speakNext();
        }, 700);
        return;
      }
      const u = new SpeechSynthesisUtterance(paras[i++]);
      u.rate = rate;
      if (vi) { u.voice = vi; u.lang = vi.lang; } else u.lang = 'vi-VN';
      u.onend = speakNext;
      u.onerror = () => this.stopTts();
      speechSynthesis.speak(u);
    };
    speakNext();
    this.ctx.toast('Đang đọc — bấm ⏹ để dừng.');
  }
  stopTts() {
    this.ttsOn = false;
    clearTimeout(this.ttsSleepT);
    try { speechSynthesis.cancel(); } catch { /* không có TTS */ }
    if (this.ttsBtn) this.ttsBtn.textContent = '🔊';
  }


  // ---------------------------------------------------------------- ảnh quote sống ảo
  /** Tạo ảnh quote từ trích đoạn: 3 mẫu (biển đêm / giấy sáng / tối giản), vuông 1:1 hoặc dọc 4:5,
   *  lưu PNG / chia sẻ hệ thống / sao chép ảnh + caption. */
  quoteImage(note) {
    let template = 'night', ratio = '4:5', showNote = !!note.note, signature = localStorage.getItem('quoteSig') || '';
    const preview = h('canvas', { style: 'width:min(320px,76vw);border-radius:14px;box-shadow:0 16px 40px rgba(0,0,0,.45)' });
    const draw = () => this.drawQuote(preview, note, { template, ratio, showNote, signature });
    const segRow = (opts, get, set) => {
      const row = h('div', { class: 'row', role: 'radiogroup' },
        ...opts.map(([v, l]) => h('button', { class: 'btn', 'aria-pressed': String(get() === v),
          onclick: (e) => { set(v); [...row.children].forEach((b) => b.setAttribute('aria-pressed', String(b === e.currentTarget))); draw(); } }, l)));
      return row;
    };
    const sigInput = h('input', { type: 'text', placeholder: 'Tên/chữ ký của bạn (tuỳ chọn)', value: signature,
      style: 'width:100%;box-sizing:border-box;border-radius:10px;border:1px solid rgba(247,236,210,.3);background:rgba(255,255,255,.06);color:inherit;font:inherit;padding:9px',
      oninput: (e) => { signature = e.target.value; localStorage.setItem('quoteSig', signature); draw(); } });
    const blob = () => new Promise((res) => preview.toBlob(res, 'image/png'));
    const caption = () => `“${note.excerpt}”\n— ${this.book.title}${this.book.authors ? ' · ' + this.book.authors : ''}\n#sach #trichdan #docsach`;
    this.noteBox.replaceChildren(
      h('b', {}, '🖼 Ảnh quote'),
      h('div', { style: 'display:flex;justify-content:center' }, preview),
      segRow([['night', '🌌 Biển đêm'], ['paper', '📜 Giấy sáng'], ['minimal', '◐ Tối giản']], () => template, (v) => { template = v; }),
      segRow([['1:1', 'Vuông 1:1'], ['4:5', 'Dọc 4:5']], () => ratio, (v) => { ratio = v; }),
      note.note ? h('label', { style: 'display:flex;gap:8px;align-items:center' },
        h('input', { type: 'checkbox', checked: showNote, onchange: (e) => { showNote = e.target.checked; draw(); } }), 'Hiện ghi chú của tôi') : null,
      sigInput,
      h('div', { class: 'row' },
        h('button', { class: 'btn', onclick: async () => {
          const b = await blob();
          const file = new File([b], 'quote.png', { type: 'image/png' });
          if (navigator.canShare?.({ files: [file] })) await navigator.share({ files: [file], text: caption() }).catch(() => {});
          else {
            const a = h('a', { href: URL.createObjectURL(b), download: 'quote.png' });
            document.body.append(a); a.click(); a.remove();
            this.ctx.toast('Đã lưu ảnh quote PNG.');
          }
        } }, '📤 Chia sẻ / Lưu PNG'),
        h('button', { class: 'btn', onclick: async () => {
          try { await navigator.clipboard.write([new ClipboardItem({ 'image/png': await blob() })]); this.ctx.toast('Đã sao chép ảnh.'); }
          catch { this.ctx.toast('Máy này không sao chép ảnh được — dùng Lưu PNG nhé.'); }
        } }, 'Sao chép ảnh'),
        h('button', { class: 'btn', onclick: async () => { await navigator.clipboard.writeText(caption()); this.ctx.toast('Đã sao chép caption.'); } }, 'Sao chép caption'),
        h('button', { class: 'btn primary', onclick: () => { this.noteBox.hidden = true; this.autoHide(2500); } }, 'Đóng')));
    this.noteBox.hidden = false;
    draw();
  }

  drawQuote(canvas, note, { template, ratio, showNote, signature }) {
    const W = 1080, H = ratio === '1:1' ? 1080 : 1350;
    canvas.width = W; canvas.height = H;
    const ctx = canvas.getContext('2d');
    const night = template === 'night', paper = template === 'paper';
    if (night) {
      const g = ctx.createLinearGradient(0, 0, 0, H);
      g.addColorStop(0, '#0d2745'); g.addColorStop(0.62, '#071426'); g.addColorStop(1, '#040d1a');
      ctx.fillStyle = g; ctx.fillRect(0, 0, W, H);
      // Sao + vệt vàng ngân hạnh
      let seed = 42;
      const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
      for (let i = 0; i < 220; i++) {
        ctx.globalAlpha = 0.25 + rnd() * 0.75;
        ctx.fillStyle = rnd() > 0.85 ? '#f0c96a' : '#ffffff';
        ctx.beginPath(); ctx.arc(rnd() * W, rnd() * H * 0.82, rnd() * 2.2 + 0.6, 0, 7); ctx.fill();
      }
      ctx.globalAlpha = 1;
      ctx.strokeStyle = 'rgba(232,182,76,.75)'; ctx.lineWidth = 3;
      ctx.strokeRect(46, 46, W - 92, H - 92);
    } else if (paper) {
      ctx.fillStyle = '#f8f1e3'; ctx.fillRect(0, 0, W, H);
      ctx.strokeStyle = '#c9a45c'; ctx.lineWidth = 3; ctx.strokeRect(46, 46, W - 92, H - 92);
    } else {
      ctx.fillStyle = '#111318'; ctx.fillRect(0, 0, W, H);
    }
    const fg = paper ? '#4f3f2f' : '#f7ecd2';
    const accent = paper ? '#a86e00' : '#e8b64c';
    ctx.textAlign = 'center';
    ctx.fillStyle = accent;
    ctx.font = '120px Georgia, serif';
    ctx.fillText('“', W / 2, 210);
    // Trích đoạn: tự co chữ tới khi vừa khung.
    const text = note.excerpt.trim();
    let size = 58, lines = [];
    const wrap = (font) => {
      ctx.font = font;
      const words = text.split(/\s+/), out = [];
      let line = '';
      for (const w of words) {
        const t = line ? line + ' ' + w : w;
        if (ctx.measureText(t).width > W - 240 && line) { out.push(line); line = w; } else line = t;
      }
      if (line) out.push(line);
      return out;
    };
    while (size > 26) {
      lines = wrap(`italic ${size}px Georgia, "Times New Roman", serif`);
      if (lines.length * size * 1.45 < H * 0.52) break;
      size -= 4;
    }
    ctx.fillStyle = fg;
    ctx.font = `italic ${size}px Georgia, "Times New Roman", serif`;
    let y = H * 0.30;
    for (const line of lines) { ctx.fillText(line, W / 2, y); y += size * 1.45; }
    y += 26;
    ctx.fillStyle = accent;
    ctx.fillRect(W / 2 - 60, y, 120, 3);
    y += 64;
    ctx.fillStyle = fg;
    ctx.font = '600 40px Georgia, serif';
    ctx.fillText(this.book.title, W / 2, y);
    if (this.book.authors) { y += 52; ctx.font = '34px Georgia, serif'; ctx.globalAlpha = 0.85; ctx.fillText(this.book.authors, W / 2, y); ctx.globalAlpha = 1; }
    if (showNote && note.note) {
      y += 74; ctx.font = 'italic 34px Georgia, serif'; ctx.fillStyle = accent;
      const nl = wrap('italic 34px Georgia, serif');
      // wrap() dùng text trích đoạn; ghi chú ngắn nên vẽ trực tiếp, cắt nếu dài.
      ctx.fillText(note.note.length > 90 ? note.note.slice(0, 90) + '…' : note.note, W / 2, y);
    }
    if (signature) {
      ctx.font = 'italic 36px Georgia, serif'; ctx.fillStyle = accent;
      ctx.fillText('— ' + signature, W / 2, H - 96);
    }
  }

  // ---------------------------------------------------------------- đóng
  async close(notify = true, deleted = false) {
    if (this.closed) return;
    this.closed = true;
    this.stopTts?.();
    clearInterval(this.selWatchT);
    clearInterval(this.statTimer);
    clearTimeout(this.hideT);
    if (!deleted) await this.flush();
    document.removeEventListener('keydown', this.onKey, true);
    removeEventListener('beforeunload', this.onUnload);
    this.media.removeEventListener('change', this.onScheme);
    try { this.engine?.destroy(); } catch (e) { console.warn(e); }
    this.root.remove();
    document.body.classList.remove('reading');
    if (current === this) current = null;
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    if (notify) this.ctx.onClose?.();
  }
}

// ------------------------------------------------------------------ foliate: EPUB/MOBI/AZW3/FB2
function foliateCSS(p, t) {
  const font = FONTS[p.font]?.css;
  const force = p.theme !== 'white' && !(p.theme === 'auto' && !appDark());
  return `
    @namespace epub "http://www.idpf.org/2007/ops";
    html { color-scheme: ${t.ui}; font-size: ${p.fontScale}% !important; -webkit-text-size-adjust: none; }
    html, body { background: transparent !important; color: ${t.fg} !important; }
    ${force ? `body *:not(a):not(img):not(svg):not(svg *) { color: inherit !important; background-color: transparent !important; border-color: currentColor; }
    a:link, a:visited { color: ${t.ui === 'dark' ? '#8ab4f8' : '#7a4d1e'} !important; }` : ''}
    ${font ? `body, p, div, span, li, blockquote, dd, dt, td, th, h1, h2, h3, h4, h5, h6 { font-family: ${font} !important; }` : ''}
    p, li, blockquote, dd { line-height: ${p.lineHeight} !important; text-align: ${p.justify ? 'justify' : 'start'}; hyphens: auto; widows: 2; orphans: 2; }
    [align="left"] { text-align: left; } [align="right"] { text-align: right; } [align="center"] { text-align: center; }
    img, svg { max-width: 100%; height: auto; }
    pre { white-space: pre-wrap !important; }
    aside[epub|type~="footnote"], aside[epub|type~="endnote"], aside[epub|type~="note"], aside[epub|type~="rearnote"] { display: none; }
  `;
}

const LAZY_FORMATS = new Set(['mobi', 'azw', 'azw3', 'prc']);

let CFI = null;
class FoliateEngine {
  constructor(r) { this.r = r; }

  async open(locator) {
    await import(FOLIATE + 'view.js');
    CFI ??= await import(FOLIATE + 'epubcfi.js').catch(() => null);
    const url = this.r.base + 'file', name = this.r.book.file_name.toLowerCase();
    let file;
    // MOBI/AZW đọc theo bản ghi nên đọc lười qua Range được – file truyện tranh vài trăm MB mở ngay.
    // EPUB/FB2 vẫn tải cả file (zip.js và trình phân tích FB2 cần File thật).
    const size = LAZY_FORMATS.has(this.r.book.format) ? await remoteSize(url) : null;
    if (size) file = new RemoteFile(url, size, name);
    else {
      const res = await fetch(url);
      if (!res.ok) throw new Error(await res.text() || res.statusText);
      const blob = await res.blob();
      file = new File([blob], name, { type: blob.type });
    }
    const view = (this.view = document.createElement('foliate-view'));
    view.setAttribute('autohide-cursor', '');
    this.r.stage.append(view);
    await view.open(file);
    this.fixed = view.isFixedLayout;
    const book = view.book;
    book.transformTarget?.addEventListener('data', ({ detail }) => {
      detail.data = Promise.resolve(detail.data).catch((e) => { console.warn('Không tải được', detail.name, e); return ''; });
    });
    view.addEventListener('load', (e) => this.onLoad(e.detail));
    // Đánh dấu trích đoạn: foliate vẽ highlight qua overlayer khi annotation được thêm.
    const { Overlayer } = await import(FOLIATE + 'overlayer.js').catch(() => ({}));
    view.addEventListener('draw-annotation', (e) => {
      if (Overlayer) e.detail.draw(Overlayer.highlight, { color: noteColor(e.detail.annotation.color) });
    });
    view.addEventListener('create-overlay', () => this.applyNotes(this.r.notes));
    view.addEventListener('show-annotation', (e) => {
      const n = this.r.notes.find((x) => x.locator === e.detail.value);
      if (n) this.r.openNoteEditor(n);
    });
    view.addEventListener('relocate', (e) => this.onRelocate(e.detail));
    view.addEventListener('external-link', (e) => { e.preventDefault(); });
    this.apply(this.r.prefs);
    const cfi = locator && /^epubcfi\(/.test(locator) ? locator : null;
    await view.init({ lastLocation: cfi, showTextStart: !cfi });
    if (!this.last) this.onRelocate(view.lastLocation || { fraction: 0 });
  }

  onLoad({ doc, index }) {
    doc.addEventListener('keydown', (e) => this.r.key(e));
    this.r.attachSwipe(doc, doc);
    // Bôi chọn đoạn văn → thanh Đánh dấu / Note. Chờ chuột/ngón tay thả ra mới hiện.
    const check = () => setTimeout(() => { if (!this.checkSelection(doc, index)) this.r.hideSelectionSoon(); }, 30);
    doc.addEventListener('mouseup', check);
    doc.addEventListener('touchend', check);
    // Kéo tay nắm mở rộng/thu hẹp đoạn chọn (Android): cập nhật theo selectionchange, không chờ touchend.
    doc.addEventListener('selectionchange', debounce(check, 180));
    doc.addEventListener('keyup', (e) => { if (e.shiftKey) check(); });
    doc.addEventListener('click', (e) => {
      if (e.defaultPrevented || e.target.closest?.('a[href]')) return;
      if (doc.getSelection()?.toString()) return;
      const w = doc.defaultView;
      // Toạ độ trong iframe → tỉ lệ theo khung nhìn của chính iframe (trang hiện tại).
      const frame = w.frameElement?.getBoundingClientRect();
      const x = frame ? (frame.left + e.clientX * (frame.width / w.innerWidth)) : e.clientX;
      const stage = this.r.stage.getBoundingClientRect();
      this.r.tap((x - stage.left) / stage.width);
    });
    doc.addEventListener('wheel', (e) => { if (this.r.flow() === 'paginated' && !this.fixed && Math.abs(e.deltaY) > 20) { e.preventDefault(); e.deltaY > 0 ? this.r.next() : this.r.prev(); } }, { passive: false });
  }

  onRelocate(d) {
    this.last = d;
    const loc = d.location, time = d.time, page = d.pageItem?.label;
    let left = d.tocItem?.label || '';
    if (page) left = (left ? left + ' · ' : '') + 'Trang ' + page;
    else if (loc?.total) left = (left ? left + ' · ' : '') + `Vị trí ${loc.current + 1}/${loc.total}`;
    const mins = Math.round(time?.section || 0);
    const right = pct(d.fraction) + (mins > 0 ? ` · còn ~${mins} phút trong chương` : '');
    this.r.relocate({ fraction: d.fraction, locator: d.cfi, left, right, atEnd: d.fraction >= 0.999 });
  }

  apply(p) {
    const view = this.view, t = themeOf(p);
    if (!view?.renderer) return;
    view.renderer.setStyles?.(foliateCSS(p, t));
    if (!this.fixed) {
      view.renderer.setAttribute('flow', this.r.flow());
      // Chế độ cuộn trên iPad/điện thoại: cuộn liền qua các chương (không dừng ở cuối chương).
      if (this.r.ctx.mobile) view.renderer.setAttribute('continuous', ''); else view.renderer.removeAttribute('continuous');
      view.renderer.setAttribute('gap', MARGINS[p.margin] || '7%');
      view.renderer.setAttribute('margin', '56px');
      view.renderer.setAttribute('max-inline-size', '720px');
      view.renderer.setAttribute('max-column-count', '2');
      if (reduceMotion()) view.renderer.removeAttribute('animated'); else view.renderer.setAttribute('animated', '');
    } else view.renderer.setAttribute('zoom', 'fit-page');
  }

  paged() { return this.fixed || this.r.flow() === 'paginated'; }
  dir() { return this.view?.book?.dir; }
  next() { return this.view.next(); }
  prev() { return this.view.prev(); }
  seek(f, commit) { if (commit) this.view.goToFraction(clamp(f, 0, 1)); }
  previewLabel(f) { return pct(f); }
  hasToc() { return !!this.view?.book?.toc?.length; }
  toc() { return this.view.book.toc; }
  currentTocHref() { return this.last?.tocItem?.href; }
  goTo(target, select) { return select ? this.view.select(target) : this.view.goTo(target); }
  /** Dấu trang `cfi` có nằm trong trang đang hiện không (CFI của trang là một khoảng start..end). */
  onPage(cfi) {
    const cur = this.last?.cfi;
    if (!CFI || !cur || !cfi || !/^epubcfi\(/.test(cfi)) return false;
    try {
      const a = CFI.collapse(cfi);
      return CFI.compare(a, CFI.collapse(cur)) >= 0 && CFI.compare(a, CFI.collapse(cur, true)) <= 0;
    } catch { return cfi === cur; }
  }

  async *search(q) {
    for await (const r of this.view.search({ query: q, matchCase: false, matchDiacritics: false, matchWholeWords: false, locales: 'und' })) {
      if (r === 'done') return;
      if (r.progress != null && !r.subitems) { yield { progress: r.progress }; continue; }
      if (r.subitems) yield { label: r.label, items: r.subitems.map((s) => ({ target: s.cfi, pre: s.excerpt.pre, match: s.excerpt.match, post: s.excerpt.post })) };
    }
  }
  clearSearch() { this.view?.clearSearch(); }

  checkSelection(doc, index) {
    const sel = doc.getSelection?.();
    const text = sel?.toString().trim();
    if (!text || !sel.rangeCount) return false;
    const range = sel.getRangeAt(0);
    let cfi = null;
    try { cfi = this.view.getCFI(index, range); } catch { /* sách fixed-layout */ }
    return this.r.showSelection({ excerpt: text, locator: cfi });
  }
  /** Đọc selection từ mọi document foliate đang giữ (chương hiện tại + chương kề ở chế độ
   *  cuộn liền mạch) — không phụ thuộc listener gắn ở onLoad của document nào. */
  pollSelection() {
    const contents = this.view?.renderer?.getContents?.() || [];
    for (const { doc, index } of contents) {
      if (doc && this.checkSelection(doc, index)) return true;
    }
    return false;
  }

  /** Vẽ lại toàn bộ highlight ghi chú; xoá những cái đã bị xoá/đổi màu. */
  applyNotes(notes) {
    if (!this.view) return;
    this.applied ??= new Map();
    const want = new Map((notes || []).filter((n) => /^epubcfi\(/.test(n.locator || '')).map((n) => [n.uid, n]));
    for (const [uid, old] of this.applied) {
      if (!want.has(uid) || want.get(uid).color !== old.color) {
        this.view.deleteAnnotation?.({ value: old.locator });
        this.applied.delete(uid);
      }
    }
    for (const n of want.values()) {
      if (!this.applied.has(n.uid)) {
        this.applied.set(n.uid, n);
        this.view.addAnnotation({ value: n.locator, color: n.color, uid: n.uid }).catch(() => {});
      }
    }
  }
  noteLocator() { return this.last?.cfi ?? null; }
  ttsText() {
    const docs = this.view?.renderer?.getContents?.() || [];
    const out = [];
    for (const { doc } of docs) {
      for (const el of doc.querySelectorAll('p, h1, h2, h3, li, blockquote')) {
        const t = el.innerText?.trim();
        if (t && t.length > 1) out.push(t);
      }
    }
    return out.slice(0, 400);
  }

  destroy() { this.view?.close(); this.view?.remove(); }
}

// ------------------------------------------------------------------ truyện tranh: CBZ/CBR (E7-08, E7-09)
class ComicEngine {
  constructor(r) { this.r = r; this.i = 0; this.cache = new Map(); }

  async open(locator, progress) {
    const res = await fetch(this.r.base + 'pages');
    if (!res.ok) throw new Error(await res.text() || res.statusText);
    this.count = (await res.json()).count;
    this.r.slider.min = 0; this.r.slider.max = Math.max(0, this.count - 1); this.r.slider.step = 1;
    const p = parsePage(locator);
    this.i = clamp(p ?? Math.round((progress || 0) * (this.count - 1)), 0, this.count - 1);
    this.r.stage.classList.add('comic');
    this.onClick = (e) => { const s = this.r.stage.getBoundingClientRect(); this.r.tap((e.clientX - s.left) / s.width); };
    this.r.stage.addEventListener('click', this.onClick);
    this.onResize = debounce(() => { if (!this.scroll) this.show(this.i); }, 120);
    addEventListener('resize', this.onResize);
    this.apply(this.r.prefs);
  }

  url(i) { return this.r.base + 'page/' + i; }
  img(i) {
    const el = h('img', { class: 'c-page', alt: `Trang ${i + 1}`, draggable: 'false', decoding: 'async', src: this.url(i) });
    el.onerror = () => el.replaceWith(h('div', { class: 'c-page c-broken' }, `Không đọc được trang ${i + 1}`));
    return el;
  }
  preload(i) {
    for (const j of [i + 1, i + 2, i + 3, i - 1]) {
      if (j < 0 || j >= this.count || this.cache.has(j)) continue;
      const im = new Image(); im.decoding = 'async'; im.src = this.url(j); this.cache.set(j, im);
      if (this.cache.size > 24) this.cache.delete(this.cache.keys().next().value);
    }
  }

  apply(p) {
    const wasScroll = this.scroll;
    this.scroll = !!p.comicScroll;
    this.r.stage.dataset.fit = p.comicFit;
    this.r.stage.dataset.dir = p.comicDir;
    if (this.scroll) { if (!wasScroll || !this.list) this.buildScroll(); }
    else { this.teardownScroll(); this.show(this.i); }
  }

  double() {
    const L = this.r.prefs.comicLayout;
    if (L === 'single') return false;
    if (L === 'double') return true;
    const s = this.r.stage;
    return s.clientWidth > s.clientHeight * 1.15 && this.r.prefs.comicFit === 'page';
  }
  /** Trang mở đầu của "cặp" chứa trang i (trang bìa đứng một mình). */
  spreadStart(i) { return !this.double() || i === 0 ? i : (i % 2 === 1 ? i : i - 1); }
  spread(i) {
    if (!this.double() || i === 0) return [i];
    const a = this.spreadStart(i);
    return a + 1 < this.count ? [a, a + 1] : [a];
  }

  show(i) {
    i = clamp(i, 0, this.count - 1);
    const pages = this.spread(i);
    this.i = pages[0];
    const ordered = this.r.prefs.comicDir === 'rtl' ? [...pages].reverse() : pages;
    const spread = h('div', { class: 'c-spread' + (pages.length > 1 ? ' two' : '') }, ...ordered.map((j) => this.img(j)));
    this.r.stage.replaceChildren(spread);
    this.r.stage.scrollTop = 0;
    this.preload(pages[pages.length - 1]);
    this.report(pages);
  }

  report(pages) {
    const last = pages[pages.length - 1];
    const label = pages.length > 1 ? `Trang ${pages[0] + 1}–${last + 1} / ${this.count}` : `Trang ${pages[0] + 1} / ${this.count}`;
    const fraction = this.count > 1 ? last / (this.count - 1) : 1;
    this.r.relocate({ fraction, locator: 'page:' + pages[0], left: label, right: pct(fraction), atEnd: last >= this.count - 1 });
  }

  next() {
    if (this.scroll) return this.r.stage.scrollBy({ top: this.r.stage.clientHeight * 0.85, behavior: reduceMotion() ? 'auto' : 'smooth' });
    const pages = this.spread(this.i), n = pages[pages.length - 1] + 1;
    if (n < this.count) this.show(n);
  }
  prev() {
    if (this.scroll) return this.r.stage.scrollBy({ top: -this.r.stage.clientHeight * 0.85, behavior: reduceMotion() ? 'auto' : 'smooth' });
    if (this.i <= 0) return;
    this.show(this.spreadStart(this.i - 1));
  }
  seek(v, commit) {
    const i = clamp(Math.round(v), 0, this.count - 1);
    if (this.scroll) { if (commit) this.list.children[i]?.scrollIntoView(); return; }
    if (commit || this.count < 400) this.show(i);
  }
  sliderValue() { return this.i; }
  previewLabel(v) { return `Trang ${Math.round(v) + 1}`; }
  previewContent(v) { const i = Math.round(v); return [h('img', { src: this.url(i), alt: '', class: 'r-thumb' }), h('span', {}, `Trang ${i + 1} / ${this.count}`)]; }
  paged() { return !this.scroll; }
  noteLocator() { return 'page:' + this.i; }
  dir() { return this.r.prefs.comicDir; }
  ownsKey(e) { return this.scroll && ['ArrowDown', 'ArrowUp'].includes(e.key); }

  // Cuộn dọc liên tục (webtoon): ảnh tải lười, theo dõi trang đang xem.
  buildScroll() {
    const list = (this.list = h('div', { class: 'c-scroll' }));
    for (let j = 0; j < this.count; j++) {
      const ph = h('div', { class: 'c-slot', 'data-i': j });
      list.append(ph);
    }
    this.r.stage.replaceChildren(list);
    this.io = new IntersectionObserver((ents) => {
      for (const en of ents) if (en.isIntersecting && !en.target.firstChild) { en.target.append(this.img(+en.target.dataset.i)); en.target.classList.add('loaded'); }
    }, { root: this.r.stage, rootMargin: '200% 0px' });
    [...list.children].forEach((c) => this.io.observe(c));
    this.onScroll = () => {
      const mid = this.r.stage.getBoundingClientRect().top + this.r.stage.clientHeight * 0.4;
      let cur = this.i;
      for (const c of list.children) { const rc = c.getBoundingClientRect(); if (rc.top <= mid && rc.bottom > mid) { cur = +c.dataset.i; break; } }
      if (cur !== this.i || !this.reported) { this.i = cur; this.reported = true; this.report([cur]); }
    };
    this.r.stage.addEventListener('scroll', this.onScroll, { passive: true });
    setTimeout(() => { list.children[this.i]?.scrollIntoView(); this.onScroll(); }, 0);
  }
  teardownScroll() {
    this.io?.disconnect(); this.io = null;
    if (this.onScroll) this.r.stage.removeEventListener('scroll', this.onScroll);
    this.onScroll = null; this.list = null; this.reported = false;
  }

  destroy() {
    this.teardownScroll();
    this.r.stage.removeEventListener('click', this.onClick);
    removeEventListener('resize', this.onResize);
    this.cache.clear();
  }
}

// ------------------------------------------------------------------ đọc file theo khúc (HTTP Range)
const RANGE_PIECE = 32 * 1024 * 1024; // khớp MAX_RANGE phía Rust: một phản hồi không quá 32 MB

/** Đọc byte [begin, end) của url, chia thành nhiều yêu cầu ≤ 32 MB; thử lại một lần nếu lỗi mạng/đọc. */
async function fetchRange(url, begin, end) {
  const out = new Uint8Array(end - begin);
  for (let p = begin; p < end;) {
    const to = Math.min(end, p + RANGE_PIECE);
    let buf;
    for (let attempt = 0; ; attempt++) {
      try {
        const r = await fetch(url, { headers: { Range: `bytes=${p}-${to - 1}` } });
        if (r.status !== 206 && r.status !== 200) throw new Error(await r.text() || r.statusText);
        buf = new Uint8Array(await r.arrayBuffer());
        if (r.status === 200) buf = buf.subarray(p, to); // máy chủ bỏ qua Range
        break;
      } catch (e) { if (attempt >= 1) throw e; }
    }
    if (!buf.length) throw new Error('Đọc file trả về rỗng');
    out.set(buf.subarray(0, to - p), p - begin);
    p += Math.min(buf.length, to - p);
  }
  return out;
}

/** Tổng dung lượng file (qua yêu cầu Range 1 byte); null nếu máy chủ không hỗ trợ Range. */
async function remoteSize(url) {
  const r = await fetch(url, { headers: { Range: 'bytes=0-0' } });
  if (!r.ok) throw new Error(await r.text() || r.statusText);
  await r.arrayBuffer();
  const total = +(r.headers.get('Content-Range') || '').split('/')[1];
  return r.status === 206 && total > 0 ? total : null;
}

/**
 * "File" ảo đọc lười qua HTTP Range: đủ cho foliate (name, type, size, slice(a, b).arrayBuffer()).
 * Lần đọc nhỏ (đầu bản ghi, bảng chỉ mục) đi qua bộ đệm khối 64 KB; lần đọc lớn (ảnh) tải thẳng, không giữ lại.
 */
class RemoteFile {
  static BLOCK = 64 * 1024;
  static MAX_BLOCKS = 512; // ~32 MB đệm
  constructor(url, size, name, type = '') {
    Object.assign(this, { url, size, name, type });
    this.blocks = new Map(); // chỉ số khối → Promise<Uint8Array>
  }
  block(i) {
    let p = this.blocks.get(i);
    if (p) { this.blocks.delete(i); this.blocks.set(i, p); return p; } // đưa về cuối (mới dùng)
    const B = RemoteFile.BLOCK;
    p = fetchRange(this.url, i * B, Math.min(this.size, (i + 1) * B));
    p.catch(() => this.blocks.delete(i));
    this.blocks.set(i, p);
    while (this.blocks.size > RemoteFile.MAX_BLOCKS) this.blocks.delete(this.blocks.keys().next().value);
    return p;
  }
  async read(start, end) {
    if (end <= start) return new Uint8Array(0);
    const B = RemoteFile.BLOCK;
    if (end - start > 4 * B) return fetchRange(this.url, start, end);
    const first = Math.floor(start / B), last = Math.floor((end - 1) / B);
    const parts = await Promise.all(Array.from({ length: last - first + 1 }, (_, k) => this.block(first + k)));
    if (parts.length === 1) return parts[0].slice(start - first * B, end - first * B);
    const out = new Uint8Array(end - start);
    parts.forEach((a, k) => {
      const off = (first + k) * B, from = Math.max(start, off), to = Math.min(end, off + a.length);
      out.set(a.subarray(from - off, to - off), from - start);
    });
    return out;
  }
  // foliate nhận ra "file" nhờ có arrayBuffer(); MOBI không gọi tới (chỉ dùng slice).
  arrayBuffer() { return this.slice().arrayBuffer(); }
  slice(start = 0, end = this.size) {
    const clampPos = (x) => (x < 0 ? Math.max(0, this.size + x) : Math.min(x, this.size));
    const s = clampPos(start), e = clampPos(end ?? this.size);
    return { size: Math.max(0, e - s), arrayBuffer: () => this.read(s, e).then((a) => a.buffer.byteLength === a.length ? a.buffer : a.slice().buffer) };
  }
}

// ------------------------------------------------------------------ PDF (E7-10): pdf.js + HTTP Range
let pdfjsPromise = null;
async function pdfjs() {
  pdfjsPromise ||= import(FOLIATE + 'vendor/pdfjs/pdf.mjs').then((m) => {
    const lib = m?.getDocument ? m : globalThis.pdfjsLib;
    lib.GlobalWorkerOptions.workerSrc = PDFJS + 'pdf.worker.mjs';
    return lib;
  });
  return pdfjsPromise;
}

class PdfEngine {
  constructor(r) { this.r = r; this.i = 0; this.rendered = new Map(); this.sizes = []; }

  async open(locator, progress) {
    const lib = (this.lib = await pdfjs());
    const url = this.r.base + 'file';
    // Khúc đầu cho biết tổng dung lượng; phần còn lại pdf.js tự xin theo Range khi cần.
    const head = await fetch(url, { headers: { Range: 'bytes=0-262143' } });
    if (!head.ok) throw new Error(await head.text() || head.statusText);
    const first = new Uint8Array(await head.arrayBuffer());
    const total = +(head.headers.get('Content-Range') || '').split('/')[1];
    const common = { cMapUrl: PDFJS + 'cmaps/', cMapPacked: true, standardFontDataUrl: PDFJS + 'standard_fonts/', isEvalSupported: false, enableXfa: false };
    let task;
    if (head.status === 206 && total > first.length) {
      const transport = new lib.PDFDataRangeTransport(total, first);
      // pdf.js có thể xin một khối > 32 MB (ảnh trang lớn) – fetchRange tự chia nhỏ rồi trả về một lần.
      // Giới hạn số yêu cầu chạy cùng lúc: pdf.js có thể xin hàng nghìn khúc một lượt (vd. đọc hết cây trang).
      let warned = false, active = 0;
      const queue = [];
      const pump = () => {
        while (active < 6 && queue.length) {
          const [begin, end] = queue.shift();
          active++;
          fetchRange(url, begin, end).then((buf) => transport.onDataRange(begin, buf)).catch((e) => {
            console.error('PDF range', begin, end, e);
            if (!warned) { warned = true; this.r.ctx.fail('Không đọc được một phần file PDF: ' + (e?.message || e)); }
          }).finally(() => { active--; pump(); });
        }
      };
      transport.requestDataRange = (begin, end) => { queue.push([begin, end]); pump(); };
      task = lib.getDocument({ ...common, range: transport, rangeChunkSize: 1 << 20, disableAutoFetch: true, disableStream: true });
    } else {
      task = lib.getDocument({ ...common, data: first });
    }
    this.doc = await task.promise;
    this.count = this.doc.numPages;
    const p1 = await this.doc.getPage(1);
    const vp = p1.getViewport({ scale: 1 });
    this.base = { w: vp.width, h: vp.height };
    this.sizes = Array.from({ length: this.count }, () => null);
    this.sizes[0] = this.base;
    this.r.slider.min = 0; this.r.slider.max = Math.max(0, this.count - 1); this.r.slider.step = 1;
    const p = parsePage(locator);
    this.i = clamp(p ?? Math.round((progress || 0) * (this.count - 1)), 0, this.count - 1);
    this.r.stage.classList.add('pdf');
    this.onClick = (e) => { const s = this.r.stage.getBoundingClientRect(); this.r.tap((e.clientX - s.left) / s.width); };
    this.r.stage.addEventListener('click', this.onClick);
    this.onWheel = (e) => { if (e.ctrlKey) { e.preventDefault(); this.r.zoom(e.deltaY < 0 ? 1 : -1); } else if (!this.scrolled() && Math.abs(e.deltaY) > 30 && this.fitsVertically()) { e.preventDefault(); e.deltaY > 0 ? this.r.next() : this.r.prev(); } };
    this.r.stage.addEventListener('wheel', this.onWheel, { passive: false });
    this.onResize = debounce(() => this.layout(), 150);
    addEventListener('resize', this.onResize);
    // Kéo tay nắm chọn chữ PDF: selectionchange cho biết trang qua .pdf-text chứa điểm neo.
    this.onSelChange = debounce(() => {
      const sel = getSelection();
      const node = sel?.anchorNode;
      const textEl = node?.nodeType === 1 ? node.closest?.('.pdf-text') : node?.parentElement?.closest?.('.pdf-text');
      if (textEl && this.r.stage.contains(textEl)) this.checkSelection(textEl.parentElement, +textEl.dataset.i);
      else if (!sel?.toString().trim()) this.r.hideSelectionSoon();
    }, 180);
    document.addEventListener('selectionchange', this.onSelChange);
    this.attachPinch();
    this.outline = await this.loadOutline().catch(() => []);
    this.apply(this.r.prefs);
  }

  scrolled() { return this.r.prefs.pdfFlow === 'scrolled'; }

  /** Chụm hai ngón phóng to/thu nhỏ; chạm đúp về vừa khung (hoặc phóng 2x). Khi đã phóng,
   *  kéo cuộn xem phần còn lại bằng cuộn gốc của khung. */
  attachPinch() {
    const stage = this.r.stage;
    let dist = 0, baseZoom = 1, lastTap = 0;
    const d2 = (t) => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
    stage.addEventListener('touchstart', (e) => {
      if (e.touches.length === 2) { dist = d2(e.touches); baseZoom = this.r.prefs.pdfZoom; }
    }, { passive: true });
    stage.addEventListener('touchmove', (e) => {
      if (e.touches.length === 2 && dist > 0) {
        e.preventDefault();
        const z = clamp(baseZoom * (d2(e.touches) / dist), 0.5, 5);
        if (this.wrap) this.wrap.style.transform = `scale(${z / this.r.prefs.pdfZoom})`;
        this.pinchZoom = z;
      }
    }, { passive: false });
    stage.addEventListener('touchend', (e) => {
      if (this.pinchZoom != null && e.touches.length < 2) {
        this.r.prefs.pdfZoom = +this.pinchZoom.toFixed(3);
        this.pinchZoom = null;
        if (this.wrap) this.wrap.style.transform = '';
        this.r.applyPrefs();
        return;
      }
      if (e.touches.length === 0 && e.changedTouches.length === 1 && !getSelection().toString()) {
        const now = Date.now();
        if (now - lastTap < 320) {
          this.r.prefs.pdfZoom = this.r.prefs.pdfZoom > 1.05 ? 1 : 2;
          this.r.applyPrefs();
          lastTap = 0;
        } else lastTap = now;
      }
    }, { passive: true });
  }
  fitsVertically() { return this.r.stage.scrollHeight <= this.r.stage.clientHeight + 2; }
  size(j) { return this.sizes[j] || this.base; }

  apply() { this.layout(); }

  /** Khung nội dung sau cắt lề (điểm PDF, gốc trên-trái); chưa biết thì ước lượng theo trang đã đo. */
  cropOf(j) {
    if (!this.r.prefs.pdfCrop) return null;
    return this.crops?.get(j) || this.cropEst || null;
  }
  dispSize(j) {
    const sz = this.size(j), c = this.cropOf(j);
    return c ? { w: c.w, h: c.h } : sz;
  }

  /** Đo khung chữ của trang từ text layer để cắt lề trắng (PDF Letter đọc trên điện thoại chữ to hơn).
   *  Chỉ cắt tối đa 18% mỗi phía; trang scan không có chữ thì giữ nguyên. */
  async measureCrop(page, j) {
    this.crops ??= new Map();
    if (this.crops.has(j)) return this.crops.get(j);
    const vp = page.getViewport({ scale: 1 });
    let box = null;
    try {
      const tc = await page.getTextContent();
      let x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9;
      for (const it of tc.items) {
        if (!it.str?.trim()) continue;
        const [, , , , e, f] = it.transform;
        const hgt = it.height || Math.abs(it.transform[3]) || 10;
        x0 = Math.min(x0, e); x1 = Math.max(x1, e + (it.width || 0));
        y0 = Math.min(y0, vp.height - f - hgt); y1 = Math.max(y1, vp.height - f + hgt * 0.35);
      }
      if (x1 > x0 && y1 > y0) {
        const pad = 16, mx = vp.width * 0.18, my = vp.height * 0.18;
        const cx0 = clamp(x0 - pad, 0, mx), cy0 = clamp(y0 - pad, 0, my);
        const cx1 = clamp(x1 + pad, vp.width - mx, vp.width), cy1 = clamp(y1 + pad, vp.height - my, vp.height);
        if (cx1 - cx0 > vp.width * 0.5 && cy1 - cy0 > vp.height * 0.5) box = { x: cx0, y: cy0, w: cx1 - cx0, h: cy1 - cy0 };
      }
    } catch { /* không đo được thì không cắt */ }
    this.crops.set(j, box);
    if (box && !this.cropEst) this.cropEst = box;
    return box;
  }

  /** Chiều rộng hiển thị (CSS px) của trang j: mặc định vừa chiều ngang lấp khung điện thoại,
   *  chọn "Cả trang" thì thu cả trang vào một màn hình. */
  cssWidth(j) {
    const s = this.r.stage, sz = this.dispSize(j), z = this.r.prefs.pdfZoom;
    const availW = s.clientWidth - (this.r.ctx.phone ? 12 : 48);
    const availH = s.clientHeight - (this.scrolled() ? 16 : 24);
    const fitW = Math.min(availW, 1100);
    const w = this.scrolled() || this.r.prefs.pdfFit === 'width' ? fitW : Math.min(availW, availH * (sz.w / sz.h));
    return Math.max(120, w * z);
  }

  layout() {
    if (!this.doc) return;
    this.io?.disconnect();
    for (const { task } of this.rendered.values()) task?.cancel?.();
    this.rendered.clear();
    const keep = this.i;
    const wrap = (this.wrap = h('div', { class: 'pdf-pages' + (this.scrolled() ? ' scrolled' : ' single') }));
    if (this.scrolled()) {
      for (let j = 0; j < this.count; j++) wrap.append(this.slot(j));
      this.r.stage.replaceChildren(wrap);
      this.io = new IntersectionObserver((ents) => { for (const en of ents) if (en.isIntersecting) this.render(+en.target.dataset.i); }, { root: this.r.stage, rootMargin: '220% 0px' });
      [...wrap.children].forEach((c) => this.io.observe(c));
      if (this.onScroll) this.r.stage.removeEventListener('scroll', this.onScroll);
      this.onScroll = () => this.trackScroll();
      this.r.stage.addEventListener('scroll', this.onScroll, { passive: true });
      wrap.children[keep]?.scrollIntoView({ block: 'start' });
      this.trackScroll(true);
    } else {
      if (this.onScroll) { this.r.stage.removeEventListener('scroll', this.onScroll); this.onScroll = null; }
      this.r.stage.replaceChildren(wrap);
      this.showPage(keep);
    }
  }

  slot(j) {
    const w = this.cssWidth(j), sz = this.dispSize(j);
    return h('div', { class: 'pdf-page', 'data-i': j, style: `width:${w}px;height:${(w * sz.h) / sz.w}px` }, h('span', { class: 'pdf-num' }, String(j + 1)));
  }

  async render(j) {
    const el = this.wrap?.children[this.scrolled() ? j : 0];
    if (!el || this.rendered.has(j)) return;
    const entry = { task: null };
    this.rendered.set(j, entry);
    try {
      const page = await this.doc.getPage(j + 1);
      const vp1 = page.getViewport({ scale: 1 });
      if (!this.sizes[j]) { this.sizes[j] = { w: vp1.width, h: vp1.height }; }
      const crop = this.r.prefs.pdfCrop ? await this.measureCrop(page, j) : null;
      const dw = crop ? crop.w : vp1.width, dh = crop ? crop.h : vp1.height;
      const w = this.cssWidth(j), hgt = (w * dh) / dw;
      el.style.width = w + 'px'; el.style.height = hgt + 'px';
      const dpr = Math.min(devicePixelRatio || 1, 2);
      let scale = (w / dw) * dpr;
      const maxPx = 16e6; // giới hạn điểm ảnh mỗi trang để RAM không phình
      if (dw * dh * scale * scale > maxPx) scale = Math.sqrt(maxPx / (dw * dh));
      const vp = page.getViewport({ scale, offsetX: crop ? -crop.x * scale : 0, offsetY: crop ? -crop.y * scale : 0 });
      const canvas = h('canvas', { width: Math.floor(dw * scale), height: Math.floor(dh * scale), 'aria-label': `Trang ${j + 1}` });
      entry.task = page.render({ canvas, canvasContext: canvas.getContext('2d'), viewport: vp });
      await entry.task.promise;
      if (this.rendered.get(j) !== entry) return;
      el.replaceChildren(canvas);
      el.classList.add('done');
      this.textLayer(page, el, j, w, hgt, crop).catch(() => {});
      this.paintHighlights(el, j);
      this.evict(j);
    } catch (e) {
      if (e?.name !== 'RenderingCancelledException') { console.warn('PDF trang', j + 1, e); el.replaceChildren(h('span', { class: 'pdf-num' }, `Không vẽ được trang ${j + 1}`)); }
      this.rendered.delete(j);
    }
  }

  /** Giữ tối đa ~10 trang đã vẽ quanh vị trí đang đọc, giải phóng canvas ở xa. */
  evict(center) {
    if (!this.scrolled() || this.rendered.size <= 10) return;
    const far = [...this.rendered.keys()].sort((a, b) => Math.abs(b - center) - Math.abs(a - center));
    for (const j of far.slice(0, this.rendered.size - 10)) {
      this.rendered.get(j)?.task?.cancel?.();
      this.rendered.delete(j);
      const el = this.wrap.children[j];
      if (el) { el.classList.remove('done'); el.replaceChildren(h('span', { class: 'pdf-num' }, String(j + 1))); }
    }
  }

  trackScroll(force) {
    const s = this.r.stage, mid = s.getBoundingClientRect().top + s.clientHeight * 0.35;
    // Tìm nhị phân trang đầu tiên có mép dưới vượt qua vạch 35% khung nhìn (các trang xếp dọc).
    const kids = this.wrap.children;
    let lo = 0, hi = kids.length - 1, cur = kids.length - 1;
    while (lo <= hi) {
      const m = (lo + hi) >> 1;
      if (kids[m].getBoundingClientRect().bottom >= mid) { cur = m; hi = m - 1; } else lo = m + 1;
    }
    if (cur !== this.i || force) { this.i = cur; this.report(); }
  }

  showPage(j) {
    this.i = clamp(j, 0, this.count - 1);
    this.rendered.forEach(({ task }) => task?.cancel?.());
    this.rendered.clear();
    this.wrap.replaceChildren(this.slot(this.i));
    this.r.stage.scrollTop = 0;
    this.render(this.i);
    // Tải trước trang kế.
    if (this.i + 1 < this.count) this.doc.getPage(this.i + 2).catch(() => {});
    this.report();
  }

  report() {
    const f = this.count > 1 ? this.i / (this.count - 1) : 1;
    const ch = this.chapterOf(this.i);
    this.r.relocate({ fraction: f, locator: 'page:' + this.i, left: (ch ? ch + ' · ' : '') + `Trang ${this.i + 1} / ${this.count}`, right: pct(f), atEnd: this.i >= this.count - 1 });
  }

  next() {
    if (this.scrolled()) return this.r.stage.scrollBy({ top: this.r.stage.clientHeight * 0.9, behavior: reduceMotion() ? 'auto' : 'smooth' });
    if (!this.fitsVertically() && this.r.stage.scrollTop + this.r.stage.clientHeight < this.r.stage.scrollHeight - 4) return this.r.stage.scrollBy({ top: this.r.stage.clientHeight * 0.9 });
    if (this.i + 1 < this.count) this.showPage(this.i + 1);
  }
  prev() {
    if (this.scrolled()) return this.r.stage.scrollBy({ top: -this.r.stage.clientHeight * 0.9, behavior: reduceMotion() ? 'auto' : 'smooth' });
    if (this.i > 0) this.showPage(this.i - 1);
  }
  seek(v, commit) {
    const j = clamp(Math.round(v), 0, this.count - 1);
    if (!commit) return;
    if (this.scrolled()) { this.wrap.children[j]?.scrollIntoView({ block: 'start' }); this.i = j; this.report(); }
    else this.showPage(j);
  }
  sliderValue() { return this.i; }
  previewLabel(v) { const j = Math.round(v); const ch = this.chapterOf(j); return (ch ? ch + ' · ' : '') + `Trang ${j + 1}`; }
  paged() { return !this.scrolled(); }
  ownsKey(e) { return this.scrolled() && ['ArrowDown', 'ArrowUp'].includes(e.key); }

  async loadOutline() {
    const out = await this.doc.getOutline();
    if (!out?.length) return [];
    const resolve = async (dest) => {
      try {
        const d = typeof dest === 'string' ? await this.doc.getDestination(dest) : dest;
        if (!d) return null;
        return typeof d[0] === 'number' ? d[0] : await this.doc.getPageIndex(d[0]);
      } catch { return null; }
    };
    const walk = async (items, depth) => Promise.all(items.map(async (it) => {
      const page = it.dest ? await resolve(it.dest) : null;
      return { label: it.title, href: page, page: page != null ? page + 1 : null, subitems: depth < 4 && it.items?.length ? await walk(it.items, depth + 1) : [] };
    }));
    const tree = await walk(out, 0);
    const flat = [];
    const fl = (arr) => arr.forEach((x) => { if (x.href != null) flat.push(x); fl(x.subitems); });
    fl(tree);
    this.flat = flat.sort((a, b) => a.href - b.href);
    return tree;
  }
  chapterOf(j) { let c = null; for (const x of this.flat || []) { if (x.href <= j) c = x.label; else break; } return c; }
  hasToc() { return !!this.outline?.length; }
  toc() { return this.outline; }
  currentTocHref() { let c = null; for (const x of this.flat || []) { if (x.href <= this.i) c = x.href; else break; } return c; }
  goTo(target) { if (typeof target === 'number') this.seek(target, true); }

  async *search(q) {
    const fq = fold(q);
    for (let j = 0; j < this.count; j++) {
      const page = await this.doc.getPage(j + 1);
      const tc = await page.getTextContent();
      const text = tc.items.map((it) => it.str + (it.hasEOL ? '\n' : '')).join('');
      // fold giữ nguyên độ dài với tiếng Việt (bỏ dấu kết hợp sau NFD), nên ánh xạ vị trí qua NFD.
      const nfd = text.normalize('NFD');
      const map = [];
      let folded = '';
      for (let k = 0; k < nfd.length; k++) { const c = nfd[k]; if (/\p{M}/u.test(c)) continue; folded += fold(c); map.push(k); }
      const items = [];
      let at = folded.indexOf(fq);
      while (at >= 0 && items.length < 50) {
        const s = map[at], e = (map[at + fq.length - 1] ?? s) + 1;
        const pre = nfd.slice(Math.max(0, s - 40), s), post = nfd.slice(e, e + 60);
        items.push({ target: j, pre: '…' + pre.normalize('NFC').replace(/\s+/g, ' '), match: nfd.slice(s, e).normalize('NFC'), post: post.normalize('NFC').replace(/\s+/g, ' ') + '…' });
        at = folded.indexOf(fq, at + fq.length);
      }
      if (items.length) yield { label: `Trang ${j + 1}`, items };
      if (j % 10 === 9) yield { progress: (j + 1) / this.count };
    }
  }

  /** Lớp chữ trong suốt trên canvas để bôi chọn trích đoạn như sách chữ. PDF scan ảnh thì không có chữ. */
  async textLayer(page, el, j, w, hgt, crop) {
    if (!this.lib?.TextLayer) return;
    const dw = crop ? crop.w : page.getViewport({ scale: 1 }).width;
    const scale = w / dw;
    const vp = page.getViewport({ scale, offsetX: crop ? -crop.x * scale : 0, offsetY: crop ? -crop.y * scale : 0 });
    const div = h('div', { class: 'pdf-text', 'data-i': j });
    div.style.setProperty('--scale-factor', vp.scale);
    el.append(div);
    const tl = new this.lib.TextLayer({ textContentSource: page.streamTextContent(), container: div, viewport: vp });
    await tl.render();
    const check = () => setTimeout(() => { if (!this.checkSelection(el, j)) this.r.hideSelectionSoon(); }, 30);
    div.addEventListener('mouseup', check);
    div.addEventListener('touchend', check);
  }

  checkSelection(el, j) {
    const sel = getSelection();
    const text = sel?.toString().trim();
    if (!text || !sel.rangeCount || !el.contains(sel.anchorNode)) return false;
    const rect = sel.getRangeAt(0).getBoundingClientRect();
    const box = el.getBoundingClientRect();
    const f = (v) => clamp(v, 0, 1).toFixed(4);
    // Lưu theo tỉ lệ trang gốc (chưa cắt) để bật/tắt cắt lề highlight vẫn khớp.
    const sz = this.size(j), c = this.cropOf(j);
    const fx = (px) => c ? (c.x + ((px - box.left) / box.width) * c.w) / sz.w : (px - box.left) / box.width;
    const fy = (py) => c ? (c.y + ((py - box.top) / box.height) * c.h) / sz.h : (py - box.top) / box.height;
    const locator = `pdf:${j}:${f(fx(rect.left))},${f(fy(rect.top))},${f(fx(rect.right))},${f(fy(rect.bottom))}`;
    return this.r.showSelection({ excerpt: text, locator });
  }
  pollSelection() {
    const sel = getSelection();
    const node = sel?.anchorNode;
    const textEl = node?.nodeType === 1 ? node.closest?.('.pdf-text') : node?.parentElement?.closest?.('.pdf-text');
    if (!textEl || !this.r.stage.contains(textEl)) return false;
    return this.checkSelection(textEl.parentElement, +textEl.dataset.i);
  }

  /** Vẽ highlight ghi chú của trang j theo vùng tỉ lệ đã lưu; bấm vào mở ghi chú. */
  paintHighlights(el, j) {
    el.querySelectorAll('.pdf-hl').forEach((x) => x.remove());
    for (const n of this.r.notes || []) {
      const m = /^pdf:(\d+):([\d.]+),([\d.]+),([\d.]+),([\d.]+)$/.exec(n.locator || '');
      if (!m || +m[1] !== j) continue;
      const sz = this.size(j), c = this.cropOf(j);
      const px = (v) => c ? ((v * sz.w - c.x) / c.w) * 100 : v * 100;
      const py = (v) => c ? ((v * sz.h - c.y) / c.h) * 100 : v * 100;
      const hl = h('div', { class: 'pdf-hl', title: n.note || n.excerpt || 'Ghi chú',
        style: `left:${px(+m[2])}%;top:${py(+m[3])}%;width:${px(+m[4]) - px(+m[2])}%;height:${py(+m[5]) - py(+m[3])}%;background:${noteColor(n.color)}55`,
        onclick: (e) => { e.stopPropagation(); this.r.openNoteEditor(n); } });
      el.append(hl);
    }
  }
  applyNotes() {
    if (!this.wrap) return;
    [...this.wrap.children].forEach((el) => {
      const j = this.scrolled() ? +el.dataset.i : this.i;
      if (el.classList.contains('done')) this.paintHighlights(el, j);
    });
  }
  noteLocator() { return 'page:' + this.i; }
  async ttsText() {
    const page = await this.doc.getPage(this.i + 1);
    const tc = await page.getTextContent();
    let text = '';
    for (const item of tc.items) text += item.str + (item.hasEOL ? '\n' : ' ');
    return text.split(/\n\s*\n|(?<=[.!?…])\s+(?=[A-ZÀ-Ỹ“"])/).map((s) => s.trim()).filter((s) => s.length > 1);
  }

  destroy() {
    this.io?.disconnect();
    this.rendered.forEach(({ task }) => task?.cancel?.());
    this.r.stage.removeEventListener('click', this.onClick);
    this.r.stage.removeEventListener('wheel', this.onWheel);
    if (this.onScroll) this.r.stage.removeEventListener('scroll', this.onScroll);
    removeEventListener('resize', this.onResize);
    if (this.onSelChange) document.removeEventListener('selectionchange', this.onSelChange);
    this.doc?.destroy();
  }
}

// ------------------------------------------------------------------ TXT
class TextEngine {
  constructor(r) { this.r = r; }
  async open(locator, progress) {
    const res = await fetch(this.r.base + 'file');
    if (!res.ok) throw new Error(await res.text() || res.statusText);
    const buf = await res.arrayBuffer();
    let text;
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(buf); } catch { text = new TextDecoder('windows-1258').decode(buf); }
    this.col = h('article', { class: 'txt-col' }, ...text.split(/\r?\n\s*\r?\n/).slice(0, 20000).map((para) => h('p', {}, para.trim())));
    this.r.stage.classList.add('text');
    this.r.stage.replaceChildren(this.col);
    this.apply(this.r.prefs);
    this.onScroll = () => this.report();
    this.r.stage.addEventListener('scroll', this.onScroll, { passive: true });
    this.onClick = (e) => { if (!getSelection().toString()) this.r.toggleChrome(); };
    this.r.stage.addEventListener('click', this.onClick);
    const check = () => setTimeout(() => { if (!this.pollSelection()) this.r.hideSelectionSoon(); }, 30);
    this.r.stage.addEventListener('mouseup', check);
    this.r.stage.addEventListener('touchend', check);
    this.onSelChange = debounce(check, 180);
    document.addEventListener('selectionchange', this.onSelChange);
    const f = locator?.startsWith('scroll:') ? +locator.slice(7) : progress || 0;
    setTimeout(() => { this.seek(f); this.report(); }, 0);
  }
  max() { return Math.max(1, this.r.stage.scrollHeight - this.r.stage.clientHeight); }
  report() { const f = this.r.stage.scrollTop / this.max(); this.r.relocate({ fraction: f, locator: 'scroll:' + f.toFixed(5), left: '', right: pct(f), atEnd: f >= 0.995 }); }
  apply(p) {
    const font = FONTS[p.font]?.css || FONTS.serif.css;
    Object.assign(this.col.style, { fontSize: (p.fontScale / 100) * 19 + 'px', fontFamily: font, lineHeight: p.lineHeight, textAlign: p.justify ? 'justify' : 'start', paddingInline: MARGINS[p.margin] });
  }
  paged() { return false; }
  pollSelection() {
    const sel = getSelection(), text = sel?.toString().trim();
    if (!text || !sel.rangeCount) return false;
    return this.r.showSelection({ excerpt: text, locator: 'scroll:' + (this.r.stage.scrollTop / this.max()).toFixed(5) });
  }
  noteLocator() { return 'scroll:' + (this.r.stage.scrollTop / this.max()).toFixed(5); }
  ttsText() {
    const top = this.r.stage.scrollTop;
    return [...this.col.children].filter((el) => el.offsetTop + el.offsetHeight >= top)
      .map((el) => el.innerText.trim()).filter(Boolean).slice(0, 200);
  }
  next() { this.r.stage.scrollBy({ top: this.r.stage.clientHeight * 0.9, behavior: 'smooth' }); }
  prev() { this.r.stage.scrollBy({ top: -this.r.stage.clientHeight * 0.9, behavior: 'smooth' }); }
  seek(f) { this.r.stage.scrollTop = clamp(f, 0, 1) * this.max(); }
  previewLabel(f) { return pct(f); }
  ownsKey(e) { return ['ArrowDown', 'ArrowUp'].includes(e.key); }
  destroy() { this.r.stage.removeEventListener('scroll', this.onScroll); this.r.stage.removeEventListener('click', this.onClick); if (this.onSelChange) document.removeEventListener('selectionchange', this.onSelChange); }
}
