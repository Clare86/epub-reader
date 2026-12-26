// Reader UI: library screen, TOC sidebar, chapter / whole-story views,
// automatic position saving and named bookmarks.
'use strict';

const $ = (id) => document.getElementById(id);
const LS_SETTINGS = 'epubReader.settings';
const LS_BOOK = 'epubReader.book.';
const THEMES = ['light', 'sepia', 'dark'];
const MAX_RECENT = 40;

// ---------- persistence ----------

function lsGet(key, fallback) {
  try { const v = localStorage.getItem(key); return v ? JSON.parse(v) : fallback; } catch (_) { return fallback; }
}
function lsSet(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch (e) { console.warn('localStorage write failed', e); }
}

const settings = Object.assign({ mode: 'chapter', fontSize: 19, theme: 'light', sidebar: true, lastKey: null },
  lsGet(LS_SETTINGS, {}));
const saveSettings = () => lsSet(LS_SETTINGS, settings);

// Recently opened files are kept in IndexedDB so a book can be reopened
// without picking it again. They never leave the browser.
const idb = {
  _db: null,
  open() {
    if (this._db) return this._db;
    this._db = new Promise((resolve, reject) => {
      const req = indexedDB.open('epub-reader', 1);
      req.onupgradeneeded = () => req.result.createObjectStore('files', { keyPath: 'key' });
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return this._db;
  },
  async tx(mode, fn) {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const t = db.transaction('files', mode);
      const req = fn(t.objectStore('files'));
      t.oncomplete = () => resolve(req && req.result);
      t.onerror = () => reject(t.error);
    });
  },
  put(rec) { return this.tx('readwrite', s => s.put(rec)); },
  get(key) { return this.tx('readonly', s => s.get(key)); },
  del(key) { return this.tx('readwrite', s => s.delete(key)); },
  all() { return this.tx('readonly', s => s.getAll()); },
  keys() { return this.tx('readonly', s => s.getAllKeys()); },
};

// Browsers may clear a site's storage when disk space runs low (and Safari
// after weeks without a visit) unless it's marked persistent. Ask once a
// book has been opened; browsers that decide by themselves answer silently.
function keepStorage() {
  if (!navigator.storage || !navigator.storage.persist) return;
  navigator.storage.persisted()
    .then(kept => kept || navigator.storage.persist())
    .catch(() => {});
}

// ---------- state ----------

const state = {
  book: null,
  data: null,        // {title, author, pos, bookmarks}
  chapter: 0,        // chapter shown in chapter mode
  rendered: null,    // 'chapter' | 'whole'
  pos: null,         // last computed {ch, p}
  tocLinks: [],      // [{a, spineIndex, depth}] in document order
  words: null,       // word count per spine item, once counted
  search: null,      // {book, items}: paragraph text for searching
};

const scroller = $('scroller');
const content = $('content');

// ---------- library ----------

function showError(msg) {
  const el = $('open-error');
  el.textContent = msg;
  el.hidden = !msg;
}

// ---------- history ----------

// Every book ever opened has an entry in localStorage (position, bookmarks,
// when it was last opened), so the history is built from those. Only the
// most recent MAX_RECENT files are kept in IndexedDB; older entries need
// the file picking again to reopen.
function historyEntries() {
  const out = [];
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    if (!k || !k.startsWith(LS_BOOK)) continue;
    const data = lsGet(k, null);
    if (!data || data.hidden || !data.title) continue;
    out.push({ key: k.slice(LS_BOOK.length), data, opened: data.opened || (data.pos && data.pos.at) || 0 });
  }
  return out.sort((a, b) => b.opened - a.opened);
}

function formatWhen(ts) {
  if (!ts) return '';
  const d = new Date(ts), now = new Date();
  const time = d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  if (d.toDateString() === now.toDateString()) return `Today ${time}`;
  const y = new Date(now); y.setDate(now.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return `Yesterday ${time}`;
  return d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: d.getFullYear() === now.getFullYear() ? undefined : 'numeric' });
}

async function renderHistory(ul, filter = '') {
  let stored = new Set();
  try { stored = new Set(await idb.keys()); } catch (e) { console.warn(e); }
  const q = filter.trim().toLowerCase();
  const all = historyEntries();
  const items = q ? all.filter(h => `${h.data.title} ${h.data.author}`.toLowerCase().includes(q)) : all;
  ul.textContent = '';
  for (const h of items) {
    const { data } = h;
    const li = document.createElement('li');
    if (state.book && state.book.key === h.key) li.classList.add('current');
    const main = document.createElement('div');
    main.className = 'r-main';
    const bits = [data.author || 'Unknown author', formatWhen(h.opened)];
    if (data.pos && data.pos.pct != null) bits.push(`${Math.round(data.pos.pct * 100)}% read`);
    const n = data.bookmarks ? data.bookmarks.length : 0;
    if (n) bits.push(`${n} bookmark${n > 1 ? 's' : ''}`);
    if (!stored.has(h.key)) bits.push('pick file to reopen');
    main.innerHTML = '<div class="r-title"></div><div class="r-sub"></div>';
    main.firstChild.textContent = data.title;
    main.lastChild.textContent = bits.filter(Boolean).join(' · ');
    main.title = data.fileName ? `File: ${data.fileName}` : '';
    main.addEventListener('click', () => openRecord(h.key));
    const rm = document.createElement('button');
    rm.textContent = 'Forget';
    rm.title = 'Remove from history. Your position and bookmarks come back if you open the book again.';
    rm.addEventListener('click', async () => {
      lsSet(LS_BOOK + h.key, Object.assign(data, { hidden: true }));
      await idb.del(h.key).catch(() => {});
      renderHistory(ul, filter);
    });
    li.append(main);
    if (!li.classList.contains('current')) li.append(rm);
    ul.append(li);
  }
  return all.length;
}

async function refreshRecent() {
  const total = await renderHistory($('recent'), $('recent-filter').value);
  $('recent-wrap').hidden = total === 0;
  $('recent-filter').hidden = total < 8;
}

async function openRecord(key) {
  if (state.book && state.book.key === key) return;
  const rec = await idb.get(key).catch(() => null);
  if (rec) { await openFile(rec.file, rec.name); return; }
  const data = lsGet(LS_BOOK + key, {});
  const msg = `“${data.title || 'That book'}” isn't stored in the browser any more. Choose ${data.fileName ? `“${data.fileName}”` : 'its file'} to reopen it; your place is kept.`;
  showError(msg);
  if (state.book) toast(msg);
  $('file-input').click();
}

// If an earlier version saved this book under a different key, move its
// place, bookmarks and stored file to the current key.
async function migrateKeys(book) {
  for (const old of book.oldKeys || []) {
    const data = lsGet(LS_BOOK + old, null);
    if (!data) continue;
    lsSet(LS_BOOK + book.key, mergeBook(lsGet(LS_BOOK + book.key, null), data));
    localStorage.removeItem(LS_BOOK + old);
    await idb.del(old).catch(() => {});
    if (settings.lastKey === old) settings.lastKey = book.key;
  }
}

// In a book whose files are divided into chapters, places saved by earlier
// versions count paragraphs through the whole file. Converted ones, and new
// ones, are marked with split.
async function convertPlaces(book, data) {
  if (!book.split) return;
  for (const place of [data.pos, ...data.bookmarks]) {
    if (place && !place.split) Object.assign(place, await book.fromFilePosition(place), { split: true });
  }
}

async function openFile(file, name) {
  showError('');
  let book;
  try {
    book = await EpubBook.open(file);
  } catch (e) {
    console.error(e);
    const msg = `Could not open ${name || file.name || 'that file'}: ${e.message}`;
    showError(msg);
    if (state.book) toast(msg);
    return;
  }
  if (state.book) closeBook({ keepLast: true });
  state.book = book;
  state.file = file;
  window.currentBook = book; // handy for debugging in the console

  await migrateKeys(book);
  const author = book.meta.authors.join(', ');
  state.data = Object.assign({ bookmarks: [], pos: null }, lsGet(LS_BOOK + book.key, {}),
    { title: book.meta.title, author, opened: Date.now(), fileName: name || file.name || '' });
  delete state.data.hidden;
  await convertPlaces(book, state.data);
  persistBook();

  settings.lastKey = book.key;
  saveSettings();
  try {
    await idb.put({ key: book.key, title: book.meta.title, author, file, name: name || file.name || '', size: file.size, opened: Date.now() });
    // Keep only the most recent files; older books stay in the history.
    const recs = await idb.all();
    recs.sort((a, b) => b.opened - a.opened).slice(MAX_RECENT).forEach(r => idb.del(r.key));
  } catch (e) { console.warn('Could not store file in IndexedDB', e); }
  keepStorage();

  document.title = `${book.meta.title} – EPUB Reader`;
  $('book-title').textContent = book.meta.title;
  $('book-author').textContent = author;
  $('library').hidden = true;
  $('reader').hidden = false;
  if (!(history.state && history.state.reader)) history.pushState({ reader: true }, '');
  state.words = null;
  state.search = null;
  $('search-input').value = '';
  runSearch();
  buildToc();
  renderBookmarks();
  if (!$('hist-panel').hidden) renderHistory($('hist-list'), $('hist-filter').value);

  const pos = state.data.pos;
  await show(settings.mode, pos ? { ch: pos.ch, p: pos.p } : { ch: 0, p: 0 });
  highlightToc(pos ? pos.ch : 0, { reveal: true });
  if (pos && (pos.ch || pos.p)) toast(`Resumed at ${book.spine[pos.ch] ? book.spine[pos.ch].title : 'saved position'}`);
  countChapterWords();
}

function closeBook({ keepLast = false } = {}) {
  if (!state.book) return;
  savePosition();
  for (const p of state.book._imageUrls.values()) p.then(u => u && URL.revokeObjectURL(u));
  state.book = null;
  state.data = null;
  state.rendered = null;
  content.textContent = '';
  if (!keepLast) {
    settings.lastKey = null;
    saveSettings();
    document.title = 'EPUB Reader';
    $('reader').hidden = true;
    $('library').hidden = false;
    refreshRecent();
  }
}

function persistBook() {
  if (state.book) lsSet(LS_BOOK + state.book.key, state.data);
}

// ---------- backup ----------

// Reading data (settings, positions, bookmarks, history) can be saved to a
// JSON file and restored, e.g. after clearing site data. The stored EPUB
// files themselves aren't included; after a restore they're picked again.
const BACKUP_APP = 'epub-reader';

function exportData() {
  savePosition();
  const books = {};
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    if (k && k.startsWith(LS_BOOK)) { const d = lsGet(k, null); if (d) books[k.slice(LS_BOOK.length)] = d; }
  }
  const { lastKey, ...prefs } = settings;
  const json = JSON.stringify({ app: BACKUP_APP, version: 1, exported: new Date().toISOString(), settings: prefs, books }, null, 1);
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([json], { type: 'application/json' }));
  a.download = `epub-reader-backup-${new Date().toISOString().slice(0, 10)}.json`;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  const n = Object.keys(books).length;
  backupMessage(`Exported ${n} book${n === 1 ? '' : 's'}.`);
}

// Combine a book's saved data with the same book's data from a backup:
// the newer position wins, and bookmarks from both are kept.
function mergeBook(local, incoming) {
  if (!local) return incoming;
  const newer = (incoming.opened || 0) > (local.opened || 0) ? incoming : local;
  const out = Object.assign({}, newer === local ? incoming : local, newer);
  const at = (d) => (d.pos && d.pos.at) || 0;
  out.pos = at(incoming) > at(local) ? incoming.pos : local.pos;
  const marks = new Map();
  for (const b of [...(incoming.bookmarks || []), ...(local.bookmarks || [])]) if (b && b.id && !marks.has(b.id)) marks.set(b.id, b);
  for (const b of newer.bookmarks || []) if (b && b.id) marks.set(b.id, b); // keep the newer rename
  out.bookmarks = [...marks.values()].sort((a, b) => a.ch - b.ch || a.p - b.p);
  return out;
}

async function importData(file) {
  let data;
  try { data = JSON.parse(await file.text()); } catch (_) { data = null; }
  if (!data || data.app !== BACKUP_APP || !data.books || typeof data.books !== 'object') {
    backupMessage(`${file.name} isn't an EPUB Reader backup.`, true);
    return;
  }
  let books = 0, marks = 0;
  for (const [key, incoming] of Object.entries(data.books)) {
    if (!incoming || typeof incoming !== 'object') continue;
    const current = state.book && state.book.key === key;
    const merged = mergeBook(current ? state.data : lsGet(LS_BOOK + key, null), incoming);
    if (current) await convertPlaces(state.book, merged);
    lsSet(LS_BOOK + key, merged);
    if (current) { state.data = merged; renderBookmarks(); }
    books++;
    marks += (incoming.bookmarks || []).length;
  }
  if (data.settings && typeof data.settings === 'object') {
    const { lastKey, ...prefs } = data.settings;
    Object.assign(settings, prefs);
    saveSettings();
    applyAppearance();
    setSidebar(settings.sidebar);
  }
  refreshRecent();
  if (!$('hist-panel').hidden) renderHistory($('hist-list'), $('hist-filter').value);
  let stored = new Set();
  try { stored = new Set(await idb.keys()); } catch (_) {}
  const missing = Object.keys(data.books).some(k => !stored.has(k));
  backupMessage(`Restored ${books} book${books === 1 ? '' : 's'} and ${marks} bookmark${marks === 1 ? '' : 's'}.` +
    (missing ? ' Books marked “pick file to reopen” need their file choosing once.' : ''));
}

function backupMessage(msg, isError = false) {
  if (state.book) { toast(msg); return; }
  const el = $('backup-msg');
  el.textContent = msg;
  el.className = isError ? 'error' : '';
  el.hidden = false;
}

// ---------- TOC ----------

function buildToc() {
  const nav = $('toc');
  nav.textContent = '';
  state.tocLinks = [];
  const build = (items, depth) => {
    const ol = document.createElement('ol');
    for (const t of items) {
      const li = document.createElement('li');
      const a = document.createElement('a');
      const label = document.createElement('span');
      label.className = 'toc-label';
      label.textContent = t.label;
      a.append(label);
      a.href = '#';
      if (t.spineIndex < 0) a.classList.add('dead');
      const parent = t.children.length > 0;
      a.addEventListener('click', (e) => {
        e.preventDefault();
        // A part with no page of its own just opens or closes.
        if (t.spineIndex < 0) { if (parent) setTocOpen(li, li.classList.contains('collapsed')); return; }
        if (parent) setTocOpen(li, true);
        goTo({ ch: t.spineIndex, id: t.frag ? `c${t.spineIndex}-${t.frag}` : null });
        if (window.matchMedia('(max-width: 760px)').matches) setSidebar(false);
      });
      li.append(a);
      state.tocLinks.push({ a, li, spineIndex: t.spineIndex, depth });
      if (parent) {
        const toggle = document.createElement('button');
        toggle.className = 'toc-toggle';
        toggle.addEventListener('click', () => setTocOpen(li, li.classList.contains('collapsed')));
        li.prepend(toggle);
        li.append(build(t.children, depth + 1));
      }
      ol.append(li);
    }
    return ol;
  };
  const tree = build(state.book.toc, 0);
  const nested = state.book.toc.some(t => t.children.length);
  nav.classList.toggle('nested', nested);
  if (nested) {
    // Parts start closed; the one being read is opened once the position is known.
    const bar = document.createElement('div');
    bar.className = 'toc-bar small';
    for (const [text, open] of [['Expand all', true], ['Collapse all', false]]) {
      const b = document.createElement('button');
      b.textContent = text;
      b.addEventListener('click', () => {
        nav.querySelectorAll('li.has-children').forEach(li => setTocOpen(li, open));
        if (state.pos) highlightToc(state.pos.ch);
      });
      bar.append(b);
    }
    nav.append(bar);
    tree.querySelectorAll('li').forEach(li => { if (li.querySelector(':scope > ol')) { li.classList.add('has-children'); setTocOpen(li, false); } });
  }
  nav.append(tree);
}

function setTocOpen(li, open) {
  li.classList.toggle('collapsed', !open);
  const t = li.querySelector(':scope > .toc-toggle');
  t.setAttribute('aria-expanded', open);
  t.setAttribute('aria-label', open ? 'Collapse' : 'Expand');
  t.title = open ? 'Hide chapters' : 'Show chapters';
  if (state.pos && li.isConnected) highlightToc(state.pos.ch);
}

// Counts the words in every spine item, then labels each contents entry
// with the words from its file up to the next entry at the same or a
// higher level (so a part's count includes its chapters). Entries that
// share a file with a sibling (anchors within one file) get no count,
// since the file can't be split between them.
async function countChapterWords() {
  const book = state.book;
  const parts = await Promise.all(book.spine.map((_, i) => book.chapterHtml(i)));
  if (state.book !== book) return;
  state.words = parts.map(c => c.words);
  const links = state.tocLinks;
  // Where each entry starts: its own file, or for a part with no page of
  // its own, its first chapter's file.
  const starts = links.map((l, i) => {
    if (l.spineIndex >= 0) return l.spineIndex;
    for (let j = i + 1; j < links.length && links[j].depth > l.depth; j++) if (links[j].spineIndex >= 0) return links[j].spineIndex;
    return -1;
  });
  links.forEach((l, i) => {
    const s = l.spineIndex;
    if (s < 0) return;
    let end = book.spine.length;
    for (let j = i + 1; j < links.length; j++) {
      const o = links[j], os = starts[j];
      if (o.depth > l.depth || os < 0) continue;
      if (os === s) { if (o.depth === l.depth) return; continue; }
      if (os > s) { end = os; break; }
    }
    if (links.some((o, j) => j < i && o.depth === l.depth && o.spineIndex === s)) return;
    l.words = state.words.slice(s, end).reduce((a, b) => a + b, 0);
  });
  // A part with no page of its own totals its chapters (innermost first).
  for (const l of [...links].reverse()) {
    if (l.spineIndex >= 0 || !l.li.classList.contains('has-children')) continue;
    const kids = links.filter(o => o.li.parentElement.closest('li') === l.li);
    if (kids.every(o => o.words != null)) l.words = kids.reduce((a, o) => a + o.words, 0);
  }
  for (const l of links) {
    if (!l.words) continue;
    const span = document.createElement('span');
    span.className = 'toc-words';
    span.textContent = l.words.toLocaleString();
    span.title = `${l.words.toLocaleString()} words`;
    l.a.append(span);
  }
  if (state.rendered === 'chapter') updateChapterNav();
  onScroll(); // recalculate progress by words
}

// Highlights the entry for chapter ch: an exact match (the deepest, so a
// part's first chapter wins over the part), else the nearest one before it.
// If that entry is inside a closed part, the part is marked instead.
// reveal opens the parts around it.
function highlightToc(ch, { reveal = false } = {}) {
  let best = null;
  for (const l of state.tocLinks) {
    if (l.spineIndex === ch) { if (!best || best.spineIndex !== ch || l.depth > best.depth) best = l; continue; }
    if (l.spineIndex >= 0 && l.spineIndex < ch && (!best || (best.spineIndex !== ch && l.spineIndex >= best.spineIndex))) best = l;
  }
  let shown = best;
  for (let li = best && best.li.parentElement.closest('li'); li; li = li.parentElement.closest('li')) {
    if (!li.classList.contains('collapsed')) continue;
    if (reveal) setTocOpen(li, true);
    else shown = state.tocLinks.find(l => l.li === li);
  }
  for (const l of state.tocLinks) {
    l.a.classList.toggle('current', l === best && l === shown);
    l.a.classList.toggle('contains-current', l === shown && l !== best);
  }
  if (shown && !$('toc').hidden) {
    const r = shown.a.getBoundingClientRect(), pr = $('toc').getBoundingClientRect();
    if (r.top < pr.top || r.bottom > pr.bottom) shown.a.scrollIntoView({ block: 'center' });
  }
}

// ---------- rendering ----------

function sectionHtml(i, html) {
  return `<section class="chapter" data-ch="${i}">${html}</section>`;
}

async function show(mode, target) {
  const book = state.book;
  settings.mode = mode;
  saveSettings();
  $('mode-chapter').classList.toggle('active', mode === 'chapter');
  $('mode-whole').classList.toggle('active', mode === 'whole');
  $('chapter-nav').hidden = mode !== 'chapter';

  if (mode === 'whole') {
    if (state.rendered !== 'whole') {
      setStatus('Loading whole story…');
      const parts = await Promise.all(book.spine.map((_, i) => book.chapterHtml(i)));
      if (state.book !== book) return;
      content.innerHTML = parts.map((c, i) => sectionHtml(i, c.html)).join('');
      state.rendered = 'whole';
    }
  } else {
    const ch = clamp(target.ch, 0, book.spine.length - 1);
    if (state.rendered !== 'chapter' || state.chapter !== ch) {
      const c = await book.chapterHtml(ch);
      if (state.book !== book) return;
      content.innerHTML = sectionHtml(ch, c.html);
      state.rendered = 'chapter';
      state.chapter = ch;
      updateChapterNav();
      // Warm the cache for the next chapter.
      if (ch + 1 < book.spine.length) book.chapterHtml(ch + 1);
    }
  }
  scrollToTarget(target);
  onScroll();
}

function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v | 0)); }

function scrollToTarget({ ch, p, id }) {
  const section = content.querySelector(`.chapter[data-ch="${ch}"]`);
  if (!section) return;
  let el = id ? document.getElementById(id) : null;
  if (!el && p) el = section.querySelector(`[data-p="${p}"]`);
  if (!el) el = section;
  const top = el.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;
  scroller.scrollTop = el === section && state.rendered === 'chapter' ? 0 : Math.max(0, top - 12);
  return el;
}

async function goTo(target, { flash = false } = {}) {
  await show(settings.mode, target);
  if (flash) {
    const section = content.querySelector(`.chapter[data-ch="${target.ch}"]`);
    const el = section && (target.id ? document.getElementById(target.id) : section.querySelector(`[data-p="${target.p}"]`));
    if (el) { el.classList.remove('flash'); void el.offsetWidth; el.classList.add('flash'); }
  }
}

function updateChapterNav() {
  const n = state.book.spine.length;
  $('btn-prev').disabled = state.chapter <= 0;
  $('btn-next').disabled = state.chapter >= n - 1;
  const words = state.words && state.words[state.chapter];
  $('chapter-label').textContent = `${state.chapter + 1} / ${n}` + (words ? ` · ${words.toLocaleString()} words` : '');
}

// ---------- position tracking ----------

// Finds the paragraph at the top of the reading area.
function currentPosition() {
  const r = scroller.getBoundingClientRect();
  const cr = content.getBoundingClientRect();
  const x = Math.max(cr.left, r.left) + Math.min(cr.width, r.width) / 2;
  let firstSection = null;
  for (let dy = 6; dy < r.height; dy += 10) {
    const hit = document.elementFromPoint(x, r.top + dy);
    if (!hit || !content.contains(hit)) continue;
    const section = hit.closest('.chapter');
    if (!section) continue;
    // Gaps between paragraphs hit the container; keep probing downwards,
    // but not past the start of the next chapter.
    if (firstSection && section !== firstSection) break;
    firstSection = section;
    const pEl = hit.closest('[data-p]');
    if (pEl) return { ch: +section.dataset.ch, p: +pEl.dataset.p, el: pEl };
  }
  if (firstSection) return { ch: +firstSection.dataset.ch, p: 0, el: null };
  // Fallback: first section whose bottom is below the top of the viewport.
  for (const s of content.querySelectorAll('.chapter')) {
    if (s.getBoundingClientRect().bottom > r.top) return { ch: +s.dataset.ch, p: 0, el: null };
  }
  return null;
}

// Words read out of the book's total. The point read up to is a line that
// moves from the top of the view to the bottom as you scroll from the start
// of the page to the end, so the last chapter reaches 100%. Until words are
// counted, chapters count equally.
function progressFraction(pos) {
  const max = scroller.scrollHeight - scroller.clientHeight;
  const f = max > 0 ? scroller.scrollTop / max : 1;
  let ch = pos.ch, within = f;
  if (state.rendered === 'whole') {
    if (!state.words) return f;
    const line = scroller.getBoundingClientRect().top + scroller.clientHeight * f;
    for (const sec of content.querySelectorAll('.chapter')) {
      const r = sec.getBoundingClientRect();
      if (r.bottom < line) continue;
      ch = +sec.dataset.ch;
      within = r.height ? Math.min(1, Math.max(0, (line - r.top) / r.height)) : 1;
      break;
    }
  }
  const w = state.words;
  const total = w ? w.reduce((a, b) => a + b, 0) : 0;
  if (!total) return (ch + within) / state.book.spine.length;
  const before = w.slice(0, ch).reduce((a, b) => a + b, 0);
  return (before + within * w[ch]) / total;
}

let scrollQueued = false, saveTimer = null;
function onScroll() {
  if (scrollQueued || !state.book) return;
  scrollQueued = true;
  setTimeout(() => {
    scrollQueued = false;
    if (!state.book) return;
    const pos = currentPosition();
    if (!pos) return;
    pos.pct = progressFraction(pos);
    state.pos = pos;
    $('progress-bar').style.width = `${(pos.pct * 100).toFixed(2)}%`;
    const title = state.book.spine[pos.ch].title;
    setStatus(title, Math.round(pos.pct * 100));
    highlightToc(pos.ch);
    clearTimeout(saveTimer);
    saveTimer = setTimeout(savePosition, 400);
  }, 60);
}

function savePosition() {
  clearTimeout(saveTimer);
  if (!state.book || !state.pos) return;
  const { ch, p, pct } = state.pos;
  state.data.pos = { ch, p, pct, at: Date.now() };
  if (state.book.split) state.data.pos.split = true;
  persistBook();
}

// The percentage has its own span so a long chapter title is cut short
// instead of hiding it.
function setStatus(t, pct) {
  $('status').textContent = t ? `\u00a0· ${t}` : '';
  $('status-pct').textContent = pct != null ? `\u00a0· ${pct}%` : '';
}

let toastTimer = null;
function toast(msg) {
  const t = $('toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 2200);
}

// ---------- bookmarks ----------

function addBookmark(name) {
  const pos = currentPosition();
  if (!pos) return;
  const chTitle = state.book.spine[pos.ch].title;
  const snippet = pos.el ? pos.el.textContent.replace(/\s+/g, ' ').trim().slice(0, 140) : '';
  state.data.bookmarks.push({
    id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
    name: (name || '').trim() || chTitle,
    ch: pos.ch, p: pos.p, snippet, created: Date.now(),
    ...(state.book.split && { split: true }),
  });
  state.data.bookmarks.sort((a, b) => a.ch - b.ch || a.p - b.p);
  persistBook();
  renderBookmarks();
  toast('Bookmark added');
}

function renderBookmarks() {
  const list = $('bm-list');
  list.textContent = '';
  const bms = state.data.bookmarks;
  $('bm-count').textContent = bms.length ? `(${bms.length})` : '';
  $('bm-empty').hidden = bms.length > 0;
  for (const bm of bms) {
    const li = document.createElement('li');
    const main = document.createElement('div');
    main.className = 'bm-main';
    const nameEl = document.createElement('div');
    nameEl.className = 'bm-name';
    nameEl.textContent = bm.name;
    const where = document.createElement('div');
    where.className = 'bm-where';
    const ch = state.book.spine[bm.ch];
    where.textContent = ch ? ch.title : `Section ${bm.ch + 1}`;
    main.append(nameEl, where);
    if (bm.snippet) {
      const sn = document.createElement('div');
      sn.className = 'bm-snippet';
      sn.textContent = `“${bm.snippet}”`;
      main.append(sn);
    }
    main.addEventListener('click', () => {
      goTo({ ch: bm.ch, p: bm.p }, { flash: true });
      if (window.matchMedia('(max-width: 760px)').matches) setSidebar(false);
    });

    const rename = document.createElement('button');
    rename.textContent = 'Rename';
    rename.addEventListener('click', () => {
      const input = document.createElement('input');
      input.type = 'text';
      input.value = bm.name;
      nameEl.replaceWith(input);
      input.focus();
      input.select();
      const done = (commit) => {
        if (commit && input.value.trim()) { bm.name = input.value.trim(); persistBook(); }
        renderBookmarks();
      };
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') done(true);
        else if (e.key === 'Escape') done(false);
        e.stopPropagation();
      });
      input.addEventListener('blur', () => done(true));
      input.addEventListener('click', (e) => e.stopPropagation());
    });
    const del = document.createElement('button');
    del.textContent = 'Delete';
    del.addEventListener('click', () => {
      state.data.bookmarks = state.data.bookmarks.filter(b => b !== bm);
      persistBook();
      renderBookmarks();
    });
    li.append(main, rename, del);
    list.append(li);
  }
}

// ---------- about this book ----------

const ABOUT_ORDER = ['Summary', 'Series', 'Number in series', 'Author', 'Fandom', 'Relationships', 'Ship Type',
  'Characters', 'Additional Tags', 'Tags', 'Rating', 'My Rating', 'Status', 'Reading Status', 'Chapters', 'Words', 'Length',
  'Published', 'Date', 'Updated', 'Modified', 'Language', 'Source', 'Story URL', 'Chapter sources'];

function languageName(code) {
  try { return new Intl.DisplayNames(undefined, { type: 'language' }).of(code) || code; } catch (_) { return code; }
}

function formatSize(bytes) {
  if (bytes < 1024) return `${bytes} bytes`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function aboutRow(dl, label, build) {
  const dt = document.createElement('dt');
  dt.textContent = label;
  const dd = document.createElement('dd');
  build(dd);
  dl.append(dt, dd);
}

async function openAbout() {
  const book = state.book;
  if (!book) return;
  $('about-title').textContent = book.meta.title;
  $('about-author').textContent = book.meta.authors.join(', ');

  const cover = $('about-cover');
  cover.hidden = true;
  if (book.coverPath) book._imageUrl(book.coverPath).then(url => { if (url) { cover.src = url; cover.hidden = false; } });

  const dl = $('about-fields');
  dl.textContent = '';
  // Title and author are already in the heading; show the summary first.
  const fields = book.metadataFields().filter(f => f.label !== 'Title' && !(f.label === 'Author' && f.values.join(', ') === book.meta.authors.join(', ')));
  // Story details first, technical identifiers last; others keep their file order.
  const rank = (f) => {
    const i = ABOUT_ORDER.indexOf(f.label);
    if (i >= 0) return i;
    return /identifier|sort|made with|contributor|publisher|file created/i.test(f.label) ? 1000 : 500;
  };
  fields.sort((a, b) => rank(a) - rank(b));
  for (const f of fields) {
    if (f.label === 'Language') f.values = f.values.map(languageName);
    if (f.label === 'Number in series') f.values = f.values.map(v => String(parseFloat(v) || v));
  }
  for (const f of fields) {
    aboutRow(dl, f.label, (dd) => {
      if (f.kind === 'tags') {
        dd.className = 'tags';
        for (const v of f.values) {
          const span = document.createElement('span');
          span.className = 'tag';
          span.textContent = v;
          dd.append(span);
        }
      } else if (f.kind === 'html') {
        dd.className = 'html';
        dd.innerHTML = f.values.map(sanitizeFragment).join('');
      } else if (f.kind === 'link') {
        f.values.forEach((v, i) => {
          const a = document.createElement('a');
          a.href = v;
          a.textContent = v;
          a.target = '_blank';
          a.rel = 'noopener noreferrer';
          if (i) dd.append(document.createElement('br'));
          dd.append(a);
        });
      } else {
        dd.textContent = f.values.join(', ');
      }
    });
  }

  // Facts about the file itself.
  const fileFacts = [
    ['File', [state.data.fileName, state.file ? formatSize(state.file.size) : ''].filter(Boolean).join(' · ')],
    ['EPUB version', book.version],
    ['Contents entries', String(book.toc.length)],
    ['Saved under', book.key],
  ];
  for (const [label, value] of fileFacts) if (value) aboutRow(dl, label, dd => { dd.textContent = value; dd.classList.add('muted'); });

  const stats = $('about-stats');
  const n = book.spine.length;
  stats.textContent = `${n} section${n > 1 ? 's' : ''} · counting words…`;
  $('about').showModal();
  $('about').scrollTop = 0;
  const parts = await Promise.all(book.spine.map((_, i) => book.chapterHtml(i)));
  if (state.book !== book) return;
  const words = parts.reduce((sum, c) => sum + c.words, 0);
  stats.textContent = `${n} section${n > 1 ? 's' : ''} · ${words.toLocaleString()} words (counted here)`;
}

// ---------- search ----------

// Matching ignores case and accents and treats curly and straight quotes
// (and dashes) alike. Folding keeps one character per character, so match
// positions in the folded text are positions in the original text too.
const MAX_RESULTS = 1000;
const FOLD_MAP = { '‘': "'", '’': "'", '‚': "'", '′': "'", '“': '"', '”': '"', '„': '"',
  '–': '-', '—': '-', '‐': '-', '‑': '-', ' ': ' ' };
function fold(s) {
  let out = '';
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code < 128) { out += code >= 65 && code <= 90 ? String.fromCharCode(code + 32) : s[i]; continue; }
    let f = FOLD_MAP[s[i]];
    if (!f) {
      f = s[i].normalize('NFD')[0].toLowerCase();
      if (f.length !== 1) f = s[i];
    }
    out += f;
  }
  return out;
}

// The text of every paragraph in the book, built on the first search.
async function searchIndex() {
  const book = state.book;
  if (state.search && state.search.book === book) return state.search.items;
  const parts = await Promise.all(book.spine.map((_, i) => book.chapterHtml(i)));
  const items = [];
  const tpl = document.createElement('template');
  parts.forEach((c, ch) => {
    tpl.innerHTML = c.html;
    for (const el of tpl.content.querySelectorAll('[data-p]')) {
      const text = el.textContent;
      if (text.trim()) items.push({ ch, p: +el.dataset.p, text, folded: fold(text) });
    }
  });
  tpl.innerHTML = '';
  if (state.book === book) state.search = { book, items };
  return items;
}

function searchPattern(query) {
  const words = fold(query).trim().split(/\s+/).filter(Boolean);
  if (!words.length || words.join(' ').length < 2) return null;
  return new RegExp(words.map(w => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s+'), 'g');
}

let searchSeq = 0;
async function runSearch() {
  const seq = ++searchSeq;
  const book = state.book;
  const list = $('search-results'), status = $('search-status');
  const re = searchPattern($('search-input').value);
  if (!book || !re) { list.textContent = ''; status.hidden = true; clearSearchHighlight(); return; }
  if (!state.search || state.search.book !== book) { status.textContent = 'Searching…'; status.hidden = false; }
  const items = await searchIndex();
  if (seq !== searchSeq || state.book !== book) return;

  const hits = [];
  let total = 0;
  const chapters = new Set();
  for (const it of items) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(it.folded))) {
      total++;
      chapters.add(it.ch);
      if (hits.length < MAX_RESULTS) hits.push({ ch: it.ch, p: it.p, text: it.text, start: m.index, end: m.index + m[0].length });
      if (!m[0].length) re.lastIndex++;
    }
  }

  const c = chapters.size;
  status.textContent = !total ? 'No matches.'
    : `${total.toLocaleString()} match${total > 1 ? 'es' : ''} in ${c} chapter${c > 1 ? 's' : ''}` +
      (total > hits.length ? `. Showing the first ${hits.length.toLocaleString()}; add words to narrow it down.` : '');
  status.hidden = false;
  list.textContent = '';
  let lastCh = -1;
  for (const h of hits) {
    if (h.ch !== lastCh) {
      lastCh = h.ch;
      const head = document.createElement('li');
      head.className = 'sr-ch';
      head.textContent = book.spine[h.ch].title;
      list.append(head);
    }
    const li = document.createElement('li');
    const btn = document.createElement('button');
    btn.append(snippet(h));
    btn.addEventListener('click', () => {
      list.querySelectorAll('button.active').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      showSearchHit(h);
    });
    li.append(btn);
    list.append(li);
  }
}

// A short piece of the paragraph around the match, cut at word boundaries.
function snippet({ text, start, end }) {
  let a = Math.max(0, start - 50), b = Math.min(text.length, end + 80);
  if (a > 0) { const sp = text.indexOf(' ', a); if (sp > -1 && sp < start) a = sp + 1; }
  if (b < text.length) { const sp = text.lastIndexOf(' ', b); if (sp > end) b = sp; }
  const frag = document.createDocumentFragment();
  const tidy = (s) => s.replace(/\s+/g, ' ');
  frag.append((a > 0 ? '…' : '') + tidy(text.slice(a, start)));
  const mark = document.createElement('mark');
  mark.textContent = tidy(text.slice(start, end));
  frag.append(mark, tidy(text.slice(end, b)) + (b < text.length ? '…' : ''));
  return frag;
}

function clearSearchHighlight() {
  if (window.CSS && CSS.highlights) CSS.highlights.delete('search');
}

// Goes to the paragraph, then highlights the matched words and scrolls them
// into view. Browsers without the CSS highlight API flash the paragraph.
async function showSearchHit(h) {
  if (window.matchMedia('(max-width: 760px)').matches) setSidebar(false);
  const hasHighlights = window.CSS && CSS.highlights && window.Highlight;
  await goTo({ ch: h.ch, p: h.p }, { flash: !hasHighlights });
  if (!hasHighlights) return;
  const section = content.querySelector(`.chapter[data-ch="${h.ch}"]`);
  const el = section && section.querySelector(`[data-p="${h.p}"]`);
  if (!el) return;
  const range = document.createRange();
  let offset = 0, startSet = false;
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  for (let node; (node = walker.nextNode());) {
    const len = node.data.length;
    if (!startSet && h.start < offset + len) { range.setStart(node, h.start - offset); startSet = true; }
    if (startSet && h.end <= offset + len) { range.setEnd(node, h.end - offset); break; }
    offset += len;
  }
  if (!startSet) return;
  CSS.highlights.set('search', new Highlight(range));
  const r = range.getBoundingClientRect(), sr = scroller.getBoundingClientRect();
  if (r.top < sr.top || r.bottom > sr.bottom - 40) scroller.scrollTop += r.top - sr.top - sr.height / 3;
}

function openSearch() {
  setSidebar(true);
  setTab('search');
  $('search-input').focus();
  $('search-input').select();
}

// ---------- chrome ----------

function setSidebar(open) {
  settings.sidebar = open;
  saveSettings();
  $('reader').classList.toggle('no-sidebar', !open);
}

function setTab(which) {
  $('tab-toc').classList.toggle('active', which === 'toc');
  $('tab-bm').classList.toggle('active', which === 'bm');
  $('tab-hist').classList.toggle('active', which === 'hist');
  $('tab-search').classList.toggle('active', which === 'search');
  $('toc').hidden = which !== 'toc';
  $('bm-panel').hidden = which !== 'bm';
  $('hist-panel').hidden = which !== 'hist';
  $('search-panel').hidden = which !== 'search';
  if (which === 'hist') renderHistory($('hist-list'), $('hist-filter').value);
  if (which === 'toc' && state.pos) highlightToc(state.pos.ch);
}

function applyAppearance() {
  document.documentElement.dataset.theme = settings.theme;
  $('theme-name').textContent = settings.theme[0].toUpperCase() + settings.theme.slice(1);
  document.documentElement.style.setProperty('--font-size', settings.fontSize + 'px');
  // Phones colour the status bar to match.
  document.querySelector('meta[name="theme-color"]').content = getComputedStyle(document.documentElement).getPropertyValue('--bg').trim();
}

async function switchMode(mode) {
  if (!state.book || mode === state.rendered) return;
  const pos = currentPosition() || { ch: state.chapter, p: 0 };
  await show(mode, { ch: pos.ch, p: pos.p });
}

async function stepChapter(delta) {
  if (!state.book) return;
  const ch = (state.rendered === 'chapter' ? state.chapter : (state.pos ? state.pos.ch : 0)) + delta;
  if (ch < 0 || ch >= state.book.spine.length) return;
  await goTo({ ch, p: 0 });
}

// ---------- wiring ----------

$('file-input').addEventListener('change', (e) => {
  const f = e.target.files[0];
  if (f) openFile(f);
  e.target.value = '';
});
$('dropzone').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); $('file-input').click(); }
});

let dragDepth = 0;
window.addEventListener('dragenter', (e) => {
  if (!e.dataTransfer || !Array.from(e.dataTransfer.types).includes('Files')) return;
  dragDepth++;
  $('drop-overlay').hidden = false;
});
window.addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; $('drop-overlay').hidden = true; } });
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => {
  e.preventDefault();
  dragDepth = 0;
  $('drop-overlay').hidden = true;
  const f = Array.from(e.dataTransfer.files).find(f => /\.epub$/i.test(f.name)) || e.dataTransfer.files[0];
  if (f) openFile(f);
});

$('btn-sidebar').addEventListener('click', () => { setMenu(false); setSidebar(!settings.sidebar); });

// On narrow screens the topbar controls live in a ⋯ menu. Text size and
// theme leave it open so they can be pressed repeatedly; everything else
// closes it.
function setMenu(open) {
  $('reader').classList.toggle('menu-open', open);
  $('btn-menu').setAttribute('aria-expanded', open);
}
$('btn-menu').addEventListener('click', (e) => {
  e.stopPropagation();
  setMenu(!$('reader').classList.contains('menu-open'));
});
$('controls').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (b && !['btn-font-down', 'btn-font-up', 'btn-theme'].includes(b.id)) setMenu(false);
});
document.addEventListener('click', (e) => {
  if ($('reader').classList.contains('menu-open') && !e.target.closest('#controls, #btn-menu')) setMenu(false);
});
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') setMenu(false); });
$('mode-chapter').addEventListener('click', () => switchMode('chapter'));
$('mode-whole').addEventListener('click', () => switchMode('whole'));
$('btn-prev').addEventListener('click', () => stepChapter(-1));
$('btn-next').addEventListener('click', () => stepChapter(1));
// Going back closes the book (see popstate below), so the history entry
// added on opening it doesn't linger.
$('btn-close').addEventListener('click', () => (history.state && history.state.reader) ? history.back() : closeBook());

// A phone's back gesture (or the browser's Back button) closes whatever is on
// top first (the about box, the menu, the sidebar on a phone) and then the
// book, instead of leaving the app.
window.addEventListener('popstate', () => {
  if (!state.book) return;
  if ($('about').open) $('about').close();
  else if ($('reader').classList.contains('menu-open')) setMenu(false);
  else if (settings.sidebar && window.matchMedia('(max-width: 760px)').matches) setSidebar(false);
  else { closeBook(); return; }
  history.pushState({ reader: true }, '');
});
$('btn-open').addEventListener('click', () => $('file-input').click());
$('btn-about').addEventListener('click', openAbout);
$('about-close').addEventListener('click', () => $('about').close());
// Clicking the dimmed backdrop (outside the dialog box) closes it.
$('about').addEventListener('click', (e) => { if (e.target === $('about')) $('about').close(); });
$('btn-bookmark').addEventListener('click', () => {
  addBookmark('');
  // On a phone the sidebar would cover the page; the toast is enough.
  if (window.matchMedia('(max-width: 760px)').matches) return;
  setSidebar(true);
  setTab('bm');
});
$('bm-form').addEventListener('submit', (e) => {
  e.preventDefault();
  addBookmark($('bm-name').value);
  $('bm-name').value = '';
});
$('tab-toc').addEventListener('click', () => setTab('toc'));
$('tab-bm').addEventListener('click', () => setTab('bm'));
$('tab-hist').addEventListener('click', () => setTab('hist'));
$('tab-search').addEventListener('click', openSearch);
let searchTimer = null;
$('search-input').addEventListener('input', () => { clearTimeout(searchTimer); searchTimer = setTimeout(runSearch, 250); });
$('search-form').addEventListener('submit', (e) => { e.preventDefault(); clearTimeout(searchTimer); runSearch(); });
$('hist-filter').addEventListener('input', () => renderHistory($('hist-list'), $('hist-filter').value));
$('recent-filter').addEventListener('input', refreshRecent);
document.querySelectorAll('.btn-export').forEach(b => b.addEventListener('click', exportData));
document.querySelectorAll('.btn-import').forEach(b => b.addEventListener('click', () => $('import-input').click()));
$('import-input').addEventListener('change', (e) => {
  const f = e.target.files[0];
  if (f) importData(f);
  e.target.value = '';
});
$('btn-font-up').addEventListener('click', () => { settings.fontSize = Math.min(32, settings.fontSize + 1); keepPlace(); });
$('btn-font-down').addEventListener('click', () => { settings.fontSize = Math.max(12, settings.fontSize - 1); keepPlace(); });
$('btn-theme').addEventListener('click', () => {
  settings.theme = THEMES[(THEMES.indexOf(settings.theme) + 1) % THEMES.length];
  saveSettings();
  applyAppearance();
});

// Changing the font size reflows everything, so re-anchor on the same paragraph.
function keepPlace() {
  const pos = currentPosition();
  saveSettings();
  applyAppearance();
  if (pos) scrollToTarget(pos);
}

scroller.addEventListener('scroll', onScroll, { passive: true });
window.addEventListener('resize', onScroll);

content.addEventListener('click', (e) => {
  const a = e.target.closest('a[data-target]');
  if (!a) return;
  e.preventDefault();
  const [ch, frag] = a.dataset.target.split('#');
  goTo({ ch: +ch, id: frag ? `c${ch}-${frag}` : null }, { flash: true });
});

document.addEventListener('keydown', (e) => {
  if (!state.book || e.metaKey || e.ctrlKey || e.altKey || $('about').open) return;
  if (e.target.closest && e.target.closest('input, textarea')) return;
  if (e.key === 'ArrowRight' && state.rendered === 'chapter') stepChapter(1);
  else if (e.key === 'ArrowLeft' && state.rendered === 'chapter') stepChapter(-1);
  else if (e.key === 'b') $('btn-bookmark').click();
  else if (e.key === 't') setSidebar(!settings.sidebar);
  else if (e.key === 'o') $('file-input').click();
  else if (e.key === 'i' && !$('about').open) openAbout();
  else if (e.key === '/') openSearch();
  else return;
  e.preventDefault();
});

window.addEventListener('pagehide', savePosition);
document.addEventListener('visibilitychange', () => { if (document.hidden) savePosition(); });

// ---------- installable app ----------

// The service worker (sw.js) keeps the app's files for offline use. Browsers
// don't allow one on file:// pages (the Dock launcher), which work as before.
if ('serviceWorker' in navigator && location.protocol !== 'file:') {
  const hadWorker = !!navigator.serviceWorker.controller;
  navigator.serviceWorker.register('sw.js').then((reg) => {
    // A new version installed alongside the running one: offer to switch.
    const offer = () => { if (reg.waiting && navigator.serviceWorker.controller) $('update-bar').hidden = false; };
    offer();
    reg.addEventListener('updatefound', () => {
      const w = reg.installing;
      w.addEventListener('statechange', () => { if (w.state === 'installed') offer(); });
    });
    $('btn-update').addEventListener('click', () => {
      savePosition();
      if (reg.waiting) reg.waiting.postMessage('update'); else location.reload();
    });
    // Installed apps can stay open for days; look for updates on returning to it.
    document.addEventListener('visibilitychange', () => { if (!document.hidden) reg.update().catch(() => {}); });
  }).catch(e => console.warn('Service worker not registered', e));
  // Reload once the new version takes over (not on the very first install).
  navigator.serviceWorker.addEventListener('controllerchange', () => { if (hadWorker) location.reload(); });
}

// ---------- sample books ----------

// Books shipped in samples/ (from Standard Ebooks). They're fetched from this
// site only when chosen, then kept like any other opened book.
if (location.protocol !== 'file:') {
  $('samples').hidden = false;
  for (const btn of document.querySelectorAll('.sample')) {
    btn.addEventListener('click', async () => {
      const url = btn.dataset.file;
      const name = url.split('/').pop();
      btn.disabled = true;
      btn.classList.add('loading');
      try {
        const res = await fetch(url);
        if (!res.ok) throw new Error(`the server answered ${res.status}`);
        await openFile(new File([await res.blob()], name, { type: 'application/epub+zip' }), name);
      } catch (e) {
        showError(`Couldn't load the sample book: ${e.message}. Check your connection and try again.`);
      } finally {
        btn.disabled = false;
        btn.classList.remove('loading');
      }
    });
  }
}

// ---------- start ----------

applyAppearance();
setSidebar(settings.sidebar);
refreshRecent();
// A book shared from another Android app (see receiveShare in sw.js) waits
// in the cache. Returns false if there wasn't one.
async function openShared() {
  history.replaceState(history.state, '', location.pathname); // so a reload doesn't look again
  if (!window.caches) return false;
  const res = await caches.match('book', { cacheName: 'shared-file' });
  if (!res) return false;
  const blob = await res.blob();
  await caches.delete('shared-file');
  const name = decodeURIComponent(res.headers.get('X-File-Name') || 'Shared book.epub');
  await openFile(new File([blob], name, { type: 'application/epub+zip' }), name);
  return true;
}

function reopenLast() {
  // Reopen the book that was open when the tab was closed.
  if (settings.lastKey) idb.get(settings.lastKey).then(rec => rec && openFile(rec.file, rec.name)).catch(() => {});
}

if (new URLSearchParams(location.search).has('shared')) {
  openShared().then(found => { if (!found) reopenLast(); }).catch(reopenLast);
} else {
  reopenLast();
}
