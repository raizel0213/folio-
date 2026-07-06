/**
 * app.js — Folio PWA application logic.
 *
 * Architecture:
 *   State    — plain JS object, mutated only via setState()
 *   Renderer — PDF.js for PDFs, epub.js for EPUBs
 *   Storage  — IndexedDB via idb-keyval (loaded from CDN) for recent files + bookmarks
 *   UI       — direct DOM manipulation, no framework
 */

'use strict';

// ── CDN libraries (loaded via <script> in index.html) ─────────────────────
// pdfjsLib        — Mozilla PDF.js
// ePub            — epub.js
// idbKeyval       — IndexedDB key-value store

// ── State ─────────────────────────────────────────────────────────────────

const state = {
  doc:          null,    // PDFDocumentProxy or ePub Book
  docType:      null,    // 'pdf' | 'epub'
  docName:      '',
  totalPages:   0,
  currentPage:  1,
  zoom:         1.0,
  theme:        'dark',
  sidebarOpen:  false,
  sidebarTab:   'toc',   // 'toc' | 'bookmarks'
  searchOpen:   false,
  searchQuery:  '',
  searchMatches:[],
  searchIndex:  -1,
  bookmarks:    [],      // [{page, label}]
  toc:          [],
  rendering:    false,
  epubRendition: null,
};

// ── DOM refs ───────────────────────────────────────────────────────────────

const $ = id => document.getElementById(id);
const dom = {
  app:         $('app'),
  toolbar:     $('toolbar'),
  docTitle:    $('doc-title'),
  pageInfo:    $('page-info'),
  sidebar:     $('sidebar'),
  sidebarOverlay: $('sidebar-overlay'),
  sidebarContent: $('sidebar-content'),
  viewerWrap:  $('viewer-wrap'),
  pdfViewer:   $('pdf-viewer'),
  epubViewer:  $('epub-viewer'),
  dropZone:    $('drop-zone'),
  searchBar:   $('search-bar'),
  searchInput: $('search-input'),
  searchCount: $('search-count'),
  themeMenu:   $('theme-menu'),
  zoomLevel:   $('zoom-level'),
  tocPanel:    $('toc-panel'),
  bmPanel:     $('bm-panel'),
};

// ── PDF.js setup ───────────────────────────────────────────────────────────

pdfjsLib.GlobalWorkerOptions.workerSrc =
  'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';

// ── IndexedDB storage ──────────────────────────────────────────────────────

const DB_BM_KEY  = name => `folio_bm_${name}`;
const DB_PG_KEY  = name => `folio_pg_${name}`;
const DB_RECENT  = 'folio_recent';

async function saveBookmarks() {
  try {
    await idbKeyval.set(DB_BM_KEY(state.docName), state.bookmarks);
  } catch (_) {}
}

async function loadBookmarks() {
  try {
    state.bookmarks = await idbKeyval.get(DB_BM_KEY(state.docName)) || [];
  } catch (_) { state.bookmarks = []; }
}

async function saveProgress() {
  if (!state.docName) return;
  try {
    await idbKeyval.set(DB_PG_KEY(state.docName), {
      page: state.currentPage,
      zoom: state.zoom,
    });
  } catch (_) {}
}

async function loadProgress() {
  try {
    return await idbKeyval.get(DB_PG_KEY(state.docName)) || null;
  } catch (_) { return null; }
}

async function addToRecent(name) {
  try {
    let recent = await idbKeyval.get(DB_RECENT) || [];
    recent = [name, ...recent.filter(r => r !== name)].slice(0, 20);
    await idbKeyval.set(DB_RECENT, recent);
  } catch (_) {}
}

// ── Document loading ───────────────────────────────────────────────────────

async function openFile(file) {
  const name = file.name;
  const ext  = name.split('.').pop().toLowerCase();

  if (!['pdf', 'epub'].includes(ext)) {
    alert(`Folio supports PDF and EPUB files.\n"${name}" is not supported.`);
    return;
  }

  // Reset state
  state.doc         = null;
  state.docType     = ext;
  state.docName     = name;
  state.currentPage = 1;
  state.zoom        = 1.0;
  state.toc         = [];
  state.bookmarks   = [];
  state.searchMatches = [];
  state.searchIndex   = -1;

  showViewer();
  dom.docTitle.textContent = name.replace(/\.[^.]+$/, '');
  dom.pageInfo.textContent = 'Loading…';

  await loadBookmarks();
  await addToRecent(name);

  const buf = await file.arrayBuffer();

  if (ext === 'pdf') {
    await openPDF(buf);
  } else {
    await openEPUB(buf);
  }

  // Restore reading progress
  const progress = await loadProgress();
  if (progress) {
    state.zoom = progress.zoom;
    if (ext === 'pdf') {
      await goToPage(progress.page, false);
    }
  }

  renderBookmarksList();
}

// ── PDF ────────────────────────────────────────────────────────────────────

async function openPDF(arrayBuffer) {
  const loadingTask = pdfjsLib.getDocument({ data: arrayBuffer });
  state.doc       = await loadingTask.promise;
  state.totalPages = state.doc.numPages;

  // Extract TOC
  const outline = await state.doc.getOutline();
  state.toc = outline ? flattenOutline(outline) : [];
  renderTOC();

  dom.pdfViewer.classList.remove('hidden');
  dom.epubViewer.classList.add('hidden');

  await renderCurrentPage();
}

function flattenOutline(items, depth = 0) {
  const result = [];
  for (const item of items) {
    result.push({ title: item.title, dest: item.dest, depth });
    if (item.items && item.items.length) {
      result.push(...flattenOutline(item.items, depth + 1));
    }
  }
  return result;
}

async function renderCurrentPage() {
  if (state.rendering || !state.doc) return;
  state.rendering = true;

  const page    = await state.doc.getPage(state.currentPage);
  const vp      = page.getViewport({ scale: state.zoom * devicePixelRatio });
  const cssW    = vp.width  / devicePixelRatio;
  const cssH    = vp.height / devicePixelRatio;

  // Reuse or create canvas
  let wrap = dom.pdfViewer.querySelector('.pdf-page-wrap');
  if (!wrap) {
    wrap = document.createElement('div');
    wrap.className = 'pdf-page-wrap';
    dom.pdfViewer.innerHTML = '';
    dom.pdfViewer.appendChild(wrap);
  }

  let canvas = wrap.querySelector('canvas');
  if (!canvas) {
    canvas = document.createElement('canvas');
    wrap.appendChild(canvas);
  }

  canvas.width  = vp.width;
  canvas.height = vp.height;
  canvas.style.width  = cssW + 'px';
  canvas.style.height = cssH + 'px';
  wrap.style.width  = cssW + 'px';
  wrap.style.height = cssH + 'px';

  const ctx = canvas.getContext('2d');
  await page.render({ canvasContext: ctx, viewport: vp }).promise;

  state.rendering = false;
  updatePageInfo();
  highlightSearchOnPage();
}

async function goToPage(n, save = true) {
  if (!state.doc) return;
  const target = Math.max(1, Math.min(n, state.totalPages));
  if (target === state.currentPage && state.doc) {
    return;
  }
  state.currentPage = target;
  await renderCurrentPage();
  if (save) saveProgress();
}

// ── EPUB ───────────────────────────────────────────────────────────────────

async function openEPUB(arrayBuffer) {
  if (state.epubRendition) {
    try { state.epubRendition.destroy(); } catch (_) {}
  }

  const book = ePub(arrayBuffer);
  state.doc  = book;
  await book.ready;

  // TOC
  await book.loaded.navigation;
  state.toc = (book.navigation.toc || []).map(item => ({
    title: item.label.trim(),
    href:  item.href,
    depth: 0,
  }));
  renderTOC();

  state.totalPages = book.spine.items.length;

  dom.epubViewer.classList.remove('hidden');
  dom.pdfViewer.classList.add('hidden');

  const rendition = book.renderTo(dom.epubViewer, {
    width:  '100%',
    height: '100%',
    spread: 'none',
  });
  state.epubRendition = rendition;

  // Apply theme to EPUB iframe
  applyEpubTheme(rendition);

  rendition.on('relocated', location => {
    state.currentPage = location.start.index + 1;
    updatePageInfo();
    saveProgress();
  });

  await rendition.display();
  updatePageInfo();
}

function applyEpubTheme(rendition) {
  const themes = {
    dark:  { body: { background: '#1a1a1e', color: '#e8e8f0' } },
    light: { body: { background: '#f5f5f7', color: '#1a1a2e' } },
    sepia: { body: { background: '#1c1710', color: '#e8dfc8' } },
  };
  rendition.themes.register('folio', themes[state.theme] || themes.dark);
  rendition.themes.select('folio');
}

// ── Search ─────────────────────────────────────────────────────────────────

let searchDebounce = null;

function onSearchInput() {
  clearTimeout(searchDebounce);
  searchDebounce = setTimeout(runSearch, 300);
}

async function runSearch() {
  const q = dom.searchInput.value.trim();
  state.searchQuery   = q;
  state.searchMatches = [];
  state.searchIndex   = -1;

  if (!q || !state.doc || state.docType !== 'pdf') {
    dom.searchCount.textContent = '';
    return;
  }

  // Search all pages
  const results = [];
  for (let p = 1; p <= state.totalPages; p++) {
    const page    = await state.doc.getPage(p);
    const content = await page.getTextContent();
    const text    = content.items.map(i => i.str).join(' ');
    const lower   = text.toLowerCase();
    const qLow    = q.toLowerCase();
    let idx = 0;
    while ((idx = lower.indexOf(qLow, idx)) !== -1) {
      results.push({ page: p, offset: idx });
      idx++;
    }
  }

  state.searchMatches = results;
  if (results.length > 0) {
    state.searchIndex = 0;
    await goToPage(results[0].page, false);
  }
  updateSearchCount();
}

function nextMatch() {
  if (!state.searchMatches.length) return;
  state.searchIndex = (state.searchIndex + 1) % state.searchMatches.length;
  goToPage(state.searchMatches[state.searchIndex].page, false);
  updateSearchCount();
}

function prevMatch() {
  if (!state.searchMatches.length) return;
  state.searchIndex = (state.searchIndex - 1 + state.searchMatches.length) % state.searchMatches.length;
  goToPage(state.searchMatches[state.searchIndex].page, false);
  updateSearchCount();
}

function updateSearchCount() {
  const { searchMatches: m, searchIndex: i } = state;
  if (!state.searchQuery) {
    dom.searchCount.textContent = '';
  } else if (m.length === 0) {
    dom.searchCount.textContent = 'No matches';
  } else {
    dom.searchCount.textContent = `${i + 1} / ${m.length}`;
  }
}

function highlightSearchOnPage() {
  // PDF.js text layer highlight would require a text layer render pass.
  // For the prototype, matches are indicated in the count only.
  // Full highlight is Phase 2 work.
}

// ── Zoom ───────────────────────────────────────────────────────────────────

async function setZoom(z) {
  state.zoom = Math.max(0.25, Math.min(4.0, z));
  dom.zoomLevel.textContent = Math.round(state.zoom * 100) + '%';
  if (state.docType === 'pdf') await renderCurrentPage();
}

// ── Bookmarks ──────────────────────────────────────────────────────────────

function toggleBookmark() {
  const p   = state.currentPage;
  const idx = state.bookmarks.findIndex(b => b.page === p);
  if (idx >= 0) {
    state.bookmarks.splice(idx, 1);
  } else {
    state.bookmarks.push({ page: p, label: `Page ${p}` });
    state.bookmarks.sort((a, b) => a.page - b.page);
  }
  saveBookmarks();
  renderBookmarksList();
  updateBmButton();
}

function renderBookmarksList() {
  const panel = dom.bmPanel;
  if (!state.bookmarks.length) {
    panel.innerHTML = '<p class="empty-msg">No bookmarks yet.<br>Press ★ to bookmark the current page.</p>';
    return;
  }
  panel.innerHTML = state.bookmarks.map(bm => `
    <div class="bm-item" data-page="${bm.page}">
      <span>📄</span>
      <span>${bm.label}</span>
      <button class="bm-del" data-page="${bm.page}" title="Remove">×</button>
    </div>
  `).join('');

  panel.querySelectorAll('.bm-item').forEach(el => {
    el.addEventListener('click', e => {
      if (e.target.classList.contains('bm-del')) return;
      goToPage(+el.dataset.page);
      closeSidebarMobile();
    });
  });
  panel.querySelectorAll('.bm-del').forEach(btn => {
    btn.addEventListener('click', () => {
      state.bookmarks = state.bookmarks.filter(b => b.page !== +btn.dataset.page);
      saveBookmarks();
      renderBookmarksList();
      updateBmButton();
    });
  });
}

function updateBmButton() {
  const bmBtn = $('bm-btn');
  if (!bmBtn) return;
  const isBookmarked = state.bookmarks.some(b => b.page === state.currentPage);
  bmBtn.textContent  = isBookmarked ? '★' : '☆';
  bmBtn.title        = isBookmarked ? 'Remove bookmark' : 'Add bookmark';
  bmBtn.classList.toggle('active', isBookmarked);
}

// ── TOC ────────────────────────────────────────────────────────────────────

function renderTOC() {
  const panel = dom.tocPanel;
  if (!state.toc.length) {
    panel.innerHTML = '<p class="empty-msg">No table of contents.</p>';
    return;
  }
  panel.innerHTML = state.toc.map((item, idx) => `
    <div class="toc-item" data-idx="${idx}" title="${item.title}">
      <span class="toc-indent" style="width:${item.depth * 16}px"></span>
      <span>${item.title}</span>
    </div>
  `).join('');

  panel.querySelectorAll('.toc-item').forEach(el => {
    el.addEventListener('click', async () => {
      const item = state.toc[+el.dataset.idx];
      if (state.docType === 'pdf' && item.dest) {
        try {
          const dest = await state.doc.getDestination(item.dest);
          const ref  = await state.doc.getPageIndex(dest[0]);
          await goToPage(ref + 1);
        } catch (_) {}
      } else if (state.docType === 'epub' && item.href && state.epubRendition) {
        await state.epubRendition.display(item.href);
      }
      closeSidebarMobile();
    });
  });
}

// ── Theme ──────────────────────────────────────────────────────────────────

function setTheme(t) {
  state.theme = t;
  document.documentElement.dataset.theme = t === 'dark' ? '' : t;
  try { localStorage.setItem('folio_theme', t); } catch (_) {}
  dom.themeMenu.querySelectorAll('.theme-opt').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.theme === t);
  });
  if (state.docType === 'epub' && state.epubRendition) {
    applyEpubTheme(state.epubRendition);
  }
}

// ── Sidebar ────────────────────────────────────────────────────────────────

function toggleSidebar() {
  state.sidebarOpen = !state.sidebarOpen;
  const isMobile = window.innerWidth <= 640;
  if (isMobile) {
    dom.sidebar.classList.toggle('open', state.sidebarOpen);
    dom.sidebarOverlay.classList.toggle('visible', state.sidebarOpen);
  } else {
    dom.sidebar.classList.toggle('hidden', !state.sidebarOpen);
  }
}

function closeSidebarMobile() {
  if (window.innerWidth <= 640) {
    state.sidebarOpen = false;
    dom.sidebar.classList.remove('open');
    dom.sidebarOverlay.classList.remove('visible');
  }
}

function switchTab(tab) {
  state.sidebarTab = tab;
  dom.sidebarContent.querySelectorAll('.panel').forEach(p => {
    p.classList.toggle('active', p.id === tab + '-panel');
  });
  document.querySelectorAll('.stab').forEach(b => {
    b.classList.toggle('active', b.dataset.tab === tab);
  });
}

// ── UI state helpers ───────────────────────────────────────────────────────

function showViewer() {
  dom.dropZone.classList.add('hidden');
  dom.pdfViewer.classList.remove('hidden');
  // Sidebar open by default on desktop
  if (window.innerWidth > 640) {
    state.sidebarOpen = true;
    dom.sidebar.classList.remove('hidden');
  }
}

function updatePageInfo() {
  if (state.docType === 'pdf') {
    dom.pageInfo.textContent = `${state.currentPage} / ${state.totalPages}`;
    updateBmButton();
  } else {
    dom.pageInfo.textContent = `Section ${state.currentPage} / ${state.totalPages}`;
    updateBmButton();
  }
  dom.zoomLevel.textContent = Math.round(state.zoom * 100) + '%';
}

// ── Keyboard shortcuts ─────────────────────────────────────────────────────

document.addEventListener('keydown', async e => {
  const tag = document.activeElement?.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA') return;

  const ctrl = e.ctrlKey || e.metaKey;

  if (ctrl && e.key === 'f') { e.preventDefault(); openSearch(); return; }
  if (ctrl && e.key === '=') { e.preventDefault(); await setZoom(state.zoom + 0.1); return; }
  if (ctrl && e.key === '-') { e.preventDefault(); await setZoom(state.zoom - 0.1); return; }
  if (ctrl && e.key === '0') { e.preventDefault(); await setZoom(1.0); return; }
  if (ctrl && e.key === 'b') { e.preventDefault(); toggleBookmark(); return; }

  if (e.key === 'ArrowRight' || e.key === 'j') await nextPage();
  if (e.key === 'ArrowLeft'  || e.key === 'k') await prevPage();
  if (e.key === 'Home') await goToPage(1);
  if (e.key === 'End')  await goToPage(state.totalPages);
  if (e.key === 'Escape') { closeSearch(); dom.themeMenu.classList.add('hidden'); }
  if (e.key === 'F3' && !e.shiftKey) nextMatch();
  if (e.key === 'F3' &&  e.shiftKey) prevMatch();
});

async function nextPage() {
  if (state.docType === 'pdf') {
    await goToPage(state.currentPage + 1);
  } else if (state.epubRendition) {
    await state.epubRendition.next();
  }
}

async function prevPage() {
  if (state.docType === 'pdf') {
    await goToPage(state.currentPage - 1);
  } else if (state.epubRendition) {
    await state.epubRendition.prev();
  }
}

// ── Search UI ──────────────────────────────────────────────────────────────

function openSearch() {
  state.searchOpen = true;
  dom.searchBar.classList.remove('hidden');
  dom.searchInput.focus();
  dom.searchInput.select();
}

function closeSearch() {
  state.searchOpen = false;
  dom.searchBar.classList.add('hidden');
  dom.searchInput.value = '';
  state.searchQuery   = '';
  state.searchMatches = [];
  dom.searchCount.textContent = '';
}

// ── Drag & drop ────────────────────────────────────────────────────────────

function setupDragDrop() {
  ['dragenter','dragover'].forEach(evt => {
    dom.dropZone.addEventListener(evt, e => {
      e.preventDefault();
      dom.dropZone.classList.add('drag-over');
    });
  });

  ['dragleave','drop'].forEach(evt => {
    dom.dropZone.addEventListener(evt, e => {
      e.preventDefault();
      dom.dropZone.classList.remove('drag-over');
      if (evt === 'drop' && e.dataTransfer.files[0]) {
        openFile(e.dataTransfer.files[0]);
      }
    });
  });
}

// ── Touch gestures ─────────────────────────────────────────────────────────

function setupTouch() {
  let startX = 0, startY = 0;

  dom.viewerWrap.addEventListener('touchstart', e => {
    startX = e.touches[0].clientX;
    startY = e.touches[0].clientY;
  }, { passive: true });

  dom.viewerWrap.addEventListener('touchend', async e => {
    const dx = e.changedTouches[0].clientX - startX;
    const dy = e.changedTouches[0].clientY - startY;
    // Horizontal swipe > 60px and dominant axis
    if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 1.5) {
      if (dx < 0) await nextPage();
      else        await prevPage();
    }
  }, { passive: true });
}

// ── Service Worker ─────────────────────────────────────────────────────────

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  });
}

// ── Init ───────────────────────────────────────────────────────────────────

function init() {
  // Restore theme
  try {
    const saved = localStorage.getItem('folio_theme') || 'dark';
    setTheme(saved);
  } catch (_) { setTheme('dark'); }

  // File input
  $('file-input').addEventListener('change', e => {
    if (e.target.files[0]) openFile(e.target.files[0]);
    e.target.value = '';
  });

  // Toolbar buttons
  $('sidebar-btn').addEventListener('click', toggleSidebar);
  $('bm-btn').addEventListener('click', toggleBookmark);
  $('search-btn').addEventListener('click', openSearch);

  $('prev-btn').addEventListener('click', prevPage);
  $('next-btn').addEventListener('click', nextPage);

  $('zoom-out-btn').addEventListener('click', () => setZoom(state.zoom - 0.1));
  $('zoom-in-btn').addEventListener('click',  () => setZoom(state.zoom + 0.1));

  $('theme-btn').addEventListener('click', e => {
    e.stopPropagation();
    dom.themeMenu.classList.toggle('hidden');
  });

  document.addEventListener('click', () => dom.themeMenu.classList.add('hidden'));

  // Theme options
  dom.themeMenu.querySelectorAll('.theme-opt').forEach(btn => {
    btn.addEventListener('click', e => {
      e.stopPropagation();
      setTheme(btn.dataset.theme);
      dom.themeMenu.classList.add('hidden');
    });
  });

  // Sidebar tabs
  document.querySelectorAll('.stab').forEach(btn => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  // Mobile sidebar overlay
  dom.sidebarOverlay.addEventListener('click', () => {
    state.sidebarOpen = false;
    dom.sidebar.classList.remove('open');
    dom.sidebarOverlay.classList.remove('visible');
  });

  // Search
  dom.searchInput.addEventListener('input', onSearchInput);
  dom.searchInput.addEventListener('keydown', e => {
    if (e.key === 'Enter')      { e.shiftKey ? prevMatch() : nextMatch(); }
    if (e.key === 'Escape')     { closeSearch(); }
  });
  $('search-next-btn').addEventListener('click', nextMatch);
  $('search-prev-btn').addEventListener('click', prevMatch);
  $('search-close-btn').addEventListener('click', closeSearch);

  // Desktop open button
  $('open-btn').addEventListener('click', () => $('file-input').click());

  // Initial UI state
  dom.sidebar.classList.add('hidden');
  dom.pdfViewer.classList.add('hidden');
  dom.epubViewer.classList.add('hidden');

  switchTab('toc');
  setupDragDrop();
  setupTouch();

  dom.zoomLevel.textContent = '100%';
}

document.addEventListener('DOMContentLoaded', init);
