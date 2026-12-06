/**
 * app.js
 * InkFlow Note 主应用控制器
 * - 严格区分 PointerType：
 *   * pen（主动式手写笔）：唯一允许书写与擦除的输入源；支持压感、贝塞尔平滑、笔身侧键/笔尾橡皮擦瞬时切换
 *   * touch（手指触摸）：绝对禁止书写/擦除；笔离开时支持单指滚动平移、双指捏合缩放；落笔期间启用防手掌误触屏蔽
 *   * mouse（鼠标/触控板）：绝对禁止在画布书写/擦除；支持拖拽平移阅读、滚轮滚动及 Ctrl+滚轮定点缩放
 * - 多页空白笔记（纯白/横线/方格/点阵）+ 本地 PDF 高清导入批注 + 撤销/重做 + 保存(.inknote) + 导出矢量批注 PDF
 */
(function () {
  'use strict';

  const PEN_COLORS = [
    { id: 'black', name: '曜石黑', hex: '#1C1C1E' },
    { id: 'red', name: '朱砂红', hex: '#E53935' },
    { id: 'blue', name: '晴空蓝', hex: '#1E88E5' },
    { id: 'green', name: '松石绿', hex: '#16A34A' },
    { id: 'purple', name: '深紫墨', hex: '#7C3AED' },
  ];

  const HIGHLIGHTER_COLOR = {
    id: 'hl-yellow',
    name: '荧光黄高亮',
    hex: '#FACC15',
  };

  // 三档粗细（分别对应钢笔与荧光高亮笔）
  const SIZE_TIERS = [
    { id: 'fine', label: '细', penWidth: 2.2, hlWidth: 14, dotPx: 5 },
    { id: 'medium', label: '中', penWidth: 4.0, hlWidth: 22, dotPx: 8 },
    { id: 'bold', label: '粗', penWidth: 6.8, hlWidth: 32, dotPx: 12 },
  ];

  const ERASER_RADIUS_LOGICAL = 7.5; // 页面逻辑坐标下的橡皮擦碰撞半径（直径15pt，精准适配28pt横线行距）
  const PALM_SHIELD_MS = 240; // 手写笔活跃后的手掌触控屏蔽窗口(ms)
  const DRAFT_STORAGE_KEY = 'inkflow_autodraft_v1';

  const state = {
    docTitle: '未命名笔记',
    currentFilePath: null,
    defaultPaperStyle: 'ruled',
    defaultPageSize: 'a4',

    // PDF 源状态
    pdfDoc: null,
    sourcePdfBytes: null,

    // 页面模型数组
    pages: [],
    pageDomMap: new Map(), // page.id -> { wrapper, sheet, bgCanvas, hlCanvas, inkCanvas, liveCanvas, renderedScale }

    // 工具状态
    activeTool: 'pen', // 'pen' | 'highlighter' | 'eraser'
    lastDrawingTool: 'pen', // 硬件侧键临时橡皮擦松开后恢复
    hwEraserActive: false,
    penColor: PEN_COLORS[0].hex,
    sizeTierIndex: 1, // 默认中档

    // 视图与主题状态
    zoom: 1.0,
    panX: 0,
    theme: 'light', // 'light' | 'dark'
    darkPaperInDarkMode: false,
    toolbarPosition: 'top', // 'top' | 'bottom'
    focusMode: false,

    // 撤销与重做栈
    undoStack: [],
    redoStack: [],

    // 输入指针追踪
    lastPenTime: -10000,
    activePenSession: null, // 当前笔书写或擦除会话
    touchPointers: new Map(), // pointerId -> { x, y }
    pinchState: null,
    mousePanState: null,

    rerenderTimer: null,
    draftTimer: null,
    strokeIdCounter: 1,
  };

  // DOM 引用
  const dom = {};

  function cacheDom() {
    dom.app = document.getElementById('app');
    dom.viewport = document.getElementById('viewport');
    dom.canvasStage = document.getElementById('canvas-stage');
    dom.pagesContainer = document.getElementById('pages-container');
    dom.addPageBtn = document.getElementById('btn-add-page-bottom');

    dom.toolbar = document.getElementById('floating-toolbar');
    dom.focusRestoreBtn = document.getElementById('btn-exit-focus');

    // 文档按钮
    dom.btnNew = document.getElementById('btn-new-note');
    dom.newPopover = document.getElementById('popover-new-note');
    dom.btnOpen = document.getElementById('btn-open-file');
    dom.openPopover = document.getElementById('popover-open-file');
    dom.btnOpenPdf = document.getElementById('btn-open-pdf');
    dom.btnOpenNote = document.getElementById('btn-open-inknote');
    dom.btnSave = document.getElementById('btn-save-note');
    dom.btnExportPdf = document.getElementById('btn-export-pdf');

    // 工具与调色盘
    dom.colorPalette = document.getElementById('color-palette');
    dom.btnHighlighter = document.getElementById('btn-tool-highlighter');
    dom.btnEraser = document.getElementById('btn-tool-eraser');
    dom.sizeSelector = document.getElementById('size-selector');

    // 撤销重做
    dom.btnUndo = document.getElementById('btn-undo');
    dom.btnRedo = document.getElementById('btn-redo');

    // 视图控制
    dom.btnZoomOut = document.getElementById('btn-zoom-out');
    dom.btnZoomReset = document.getElementById('btn-zoom-reset');
    dom.btnZoomIn = document.getElementById('btn-zoom-in');
    dom.btnPaperCycle = document.getElementById('btn-paper-style');
    dom.btnDockToggle = document.getElementById('btn-dock-pos');
    dom.btnThemeToggle = document.getElementById('btn-theme-toggle');
    dom.btnFocusMode = document.getElementById('btn-focus-mode');

    // 状态胶囊与橡皮擦光标
    dom.statusBadge = document.getElementById('input-status-badge');
    dom.statusDot = document.getElementById('status-dot');
    dom.statusText = document.getElementById('status-text');
    dom.pageIndicator = document.getElementById('page-indicator');
    dom.docTitleBadge = document.getElementById('doc-title-badge');
    dom.eraserCursor = document.getElementById('eraser-cursor');
    dom.toast = document.getElementById('toast-message');

    // 浏览器环境回退隐藏文件选择器
    dom.fileInputPdf = document.getElementById('fallback-input-pdf');
    dom.fileInputNote = document.getElementById('fallback-input-note');
  }

  /* =========================================================================
   * 提示与状态栏更新
   * ========================================================================= */
  let toastTimeout = null;
  function showToast(msg, duration = 2200) {
    if (!dom.toast) return;
    dom.toast.textContent = msg;
    dom.toast.classList.add('visible');
    if (toastTimeout) clearTimeout(toastTimeout);
    toastTimeout = setTimeout(() => {
      dom.toast.classList.remove('visible');
    }, duration);
  }

  let statusResetTimer = null;
  function updateInputStatus(mode, detailText) {
    if (!dom.statusBadge) return;
    dom.statusBadge.dataset.mode = mode;
    dom.statusText.textContent = detailText;
    if (statusResetTimer) clearTimeout(statusResetTimer);
    if (mode !== 'idle') {
      statusResetTimer = setTimeout(() => {
        dom.statusBadge.dataset.mode = 'idle';
        dom.statusText.textContent = '手写笔就绪 · 触控防误触开启';
      }, 1600);
    }
  }

  function updateDocTitle(title) {
    state.docTitle = title || '未命名笔记';
    if (dom.docTitleBadge) {
      dom.docTitleBadge.textContent = state.docTitle;
    }
    if (window.pywebview && window.pywebview.api && window.pywebview.api.set_window_title) {
      window.pywebview.api.set_window_title(state.docTitle).catch(() => {});
    } else {
      document.title = `${state.docTitle} — InkFlow 极简手写笔记`;
    }
  }

  /* =========================================================================
   * 页面模型与多画布分层渲染（背景层 / 荧光正片叠底层 / 钢笔矢量层 / 实时低延迟层）
   * ========================================================================= */
  function createBlankPageModel(paperStyle, sizeKey) {
    const spec = window.PaperTemplates.PAPER_SIZES[sizeKey || state.defaultPageSize] ||
      window.PaperTemplates.PAPER_SIZES.a4;
    return {
      id: `page_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      type: 'paper',
      paperStyle: paperStyle || state.defaultPaperStyle || 'ruled',
      width: spec.width,
      height: spec.height,
      strokes: [],
    };
  }

  function buildPageDom(pageModel, index) {
    const wrapper = document.createElement('div');
    wrapper.className = 'page-wrapper';
    wrapper.dataset.pageId = pageModel.id;

    const sheet = document.createElement('div');
    sheet.className = 'page-sheet';
    sheet.dataset.pageType = pageModel.type;
    sheet.style.width = `${pageModel.width * state.zoom}px`;
    sheet.style.height = `${pageModel.height * state.zoom}px`;

    const bgCanvas = document.createElement('canvas');
    bgCanvas.className = 'layer-canvas bg-canvas';

    const hlCanvas = document.createElement('canvas');
    hlCanvas.className = 'layer-canvas hl-canvas';

    const inkCanvas = document.createElement('canvas');
    inkCanvas.className = 'layer-canvas ink-canvas';

    const liveCanvas = document.createElement('canvas');
    liveCanvas.className = 'layer-canvas live-canvas';

    const pageBadge = document.createElement('div');
    pageBadge.className = 'page-number-tag';
    pageBadge.textContent = `${index + 1}`;

    sheet.appendChild(bgCanvas);
    sheet.appendChild(hlCanvas);
    sheet.appendChild(inkCanvas);
    sheet.appendChild(liveCanvas);
    wrapper.appendChild(sheet);
    wrapper.appendChild(pageBadge);

    const entry = {
      pageModel,
      wrapper,
      sheet,
      bgCanvas,
      hlCanvas,
      inkCanvas,
      liveCanvas,
      pageBadge,
      renderedBgScale: 0,
      renderedInkScale: 0,
      pdfRendering: false,
    };

    state.pageDomMap.set(pageModel.id, entry);
    return entry;
  }

  function refreshPageNumbers() {
    state.pages.forEach((p, idx) => {
      const entry = state.pageDomMap.get(p.id);
      if (entry && entry.pageBadge) {
        entry.pageBadge.textContent = `${idx + 1} / ${state.pages.length}`;
      }
    });
    updateCurrentPageIndicator();
  }

  function getTargetRenderScale() {
    const dpr = window.devicePixelRatio || 1;
    return Math.min(3.5, Math.max(1.25, state.zoom * dpr));
  }

  function resizeInkLayers(entry, renderScale) {
    const { pageModel, hlCanvas, inkCanvas, liveCanvas } = entry;
    const pw = Math.max(1, Math.round(pageModel.width * renderScale));
    const ph = Math.max(1, Math.round(pageModel.height * renderScale));

    if (hlCanvas.width !== pw || hlCanvas.height !== ph) {
      hlCanvas.width = pw;
      hlCanvas.height = ph;
    }
    if (inkCanvas.width !== pw || inkCanvas.height !== ph) {
      inkCanvas.width = pw;
      inkCanvas.height = ph;
    }
    if (liveCanvas.width !== pw || liveCanvas.height !== ph) {
      liveCanvas.width = pw;
      liveCanvas.height = ph;
    }
    entry.renderedInkScale = renderScale;
  }

  function drawStrokePathOnCtx(ctx, stroke, scaleX, scaleY, forceOpaque) {
    if (!stroke._path2d && (!stroke.points || stroke.points.length === 0)) return;
    if (!stroke._path2d) {
      window.InkGeometry.compileStrokeGeometry(stroke);
    }
    if (!stroke._path2d) return;

    ctx.save();
    ctx.scale(scaleX, scaleY);
    ctx.fillStyle = stroke.color || '#1C1C1E';
    ctx.globalAlpha = forceOpaque ? 1.0 : (stroke.isHighlighter ? 0.36 : 1.0);
    ctx.fill(stroke._path2d, 'nonzero');
    ctx.restore();
  }

  function redrawPageStrokes(pageModel) {
    const entry = state.pageDomMap.get(pageModel.id);
    if (!entry) return;

    const targetScale = getTargetRenderScale();
    resizeInkLayers(entry, targetScale);

    const scaleX = entry.inkCanvas.width / pageModel.width;
    const scaleY = entry.inkCanvas.height / pageModel.height;

    const hlCtx = entry.hlCanvas.getContext('2d');
    const inkCtx = entry.inkCanvas.getContext('2d');
    hlCtx.clearRect(0, 0, entry.hlCanvas.width, entry.hlCanvas.height);
    inkCtx.clearRect(0, 0, entry.inkCanvas.width, entry.inkCanvas.height);

    const useDarkPaper =
      pageModel.type === 'paper' && state.theme === 'dark' && state.darkPaperInDarkMode;
    entry.hlCanvas.style.mixBlendMode = useDarkPaper ? 'normal' : 'multiply';

    const strokes = pageModel.strokes || [];
    for (let i = 0; i < strokes.length; i++) {
      const s = strokes[i];
      if (s.isHighlighter) {
        drawStrokePathOnCtx(hlCtx, s, scaleX, scaleY, false);
      } else {
        drawStrokePathOnCtx(inkCtx, s, scaleX, scaleY, true);
      }
    }
  }

  async function renderPageBackground(pageModel, force = false) {
    const entry = state.pageDomMap.get(pageModel.id);
    if (!entry) return;

    const targetScale = getTargetRenderScale();
    if (!force && Math.abs(entry.renderedBgScale - targetScale) < 0.08) {
      return;
    }

    if (pageModel.type === 'pdf' && state.pdfDoc) {
      if (entry.pdfRendering) return;
      entry.pdfRendering = true;
      try {
        const actualScale = await window.PdfService.renderPdfPageToCanvas(
          state.pdfDoc,
          pageModel.pdfPageNumber,
          entry.bgCanvas,
          targetScale
        );
        entry.renderedBgScale = actualScale;
      } catch (err) {
        console.error('PDF 页面渲染异常:', err);
      } finally {
        entry.pdfRendering = false;
      }
    } else {
      const pw = Math.max(1, Math.round(pageModel.width * targetScale));
      const ph = Math.max(1, Math.round(pageModel.height * targetScale));
      entry.bgCanvas.width = pw;
      entry.bgCanvas.height = ph;
      const ctx = entry.bgCanvas.getContext('2d', { alpha: false });
      ctx.save();
      ctx.scale(pw / pageModel.width, ph / pageModel.height);
      const useDarkPaper = state.theme === 'dark' && state.darkPaperInDarkMode;
      window.PaperTemplates.renderPaperCanvas(
        ctx,
        pageModel.width,
        pageModel.height,
        pageModel.paperStyle || 'blank',
        useDarkPaper
      );
      ctx.restore();
      entry.renderedBgScale = targetScale;
    }
  }

  function rebuildAllPagesDom() {
    dom.pagesContainer.innerHTML = '';
    state.pageDomMap.clear();

    const frag = document.createDocumentFragment();
    state.pages.forEach((p, idx) => {
      // 预编译所有恢复的笔迹几何缓存
      (p.strokes || []).forEach((s) => window.InkGeometry.compileStrokeGeometry(s));
      const entry = buildPageDom(p, idx);
      frag.appendChild(entry.wrapper);
    });
    dom.pagesContainer.appendChild(frag);

    refreshPageNumbers();
    scheduleVisiblePagesRender(true);
  }

  function isEntryNearViewport(entry) {
    const vRect = dom.viewport.getBoundingClientRect();
    const sRect = entry.sheet.getBoundingClientRect();
    const buffer = vRect.height * 1.1;
    return sRect.bottom >= vRect.top - buffer && sRect.top <= vRect.bottom + buffer;
  }

  function scheduleVisiblePagesRender(forceBg = false) {
    if (state.rerenderTimer) clearTimeout(state.rerenderTimer);
    state.rerenderTimer = setTimeout(() => {
      state.pages.forEach((p) => {
        const entry = state.pageDomMap.get(p.id);
        if (!entry) return;
        if (isEntryNearViewport(entry) || state.pages.length <= 6) {
          renderPageBackground(p, forceBg);
          if (
            forceBg ||
            Math.abs(entry.renderedInkScale - getTargetRenderScale()) >= 0.08 ||
            entry.inkCanvas.width <= 1
          ) {
            redrawPageStrokes(p);
          }
        }
      });
    }, 60);
  }

  /* =========================================================================
   * 视图缩放与平移控制（保证笔迹与 PDF 页面严格同步缩放对齐）
   * ========================================================================= */
  function applyPanAndZoomStyles() {
    dom.pagesContainer.style.transform = `translate3d(${state.panX}px, 0px, 0px)`;
    state.pages.forEach((p) => {
      const entry = state.pageDomMap.get(p.id);
      if (!entry) return;
      entry.sheet.style.width = `${p.width * state.zoom}px`;
      entry.sheet.style.height = `${p.height * state.zoom}px`;
    });
    if (dom.btnZoomReset) {
      dom.btnZoomReset.textContent = `${Math.round(state.zoom * 100)}%`;
    }
  }

  function clampPanX(nextPanX) {
    const maxPageW = state.pages.reduce((m, p) => Math.max(m, p.width * state.zoom), 600);
    const limit = Math.max(180, maxPageW * 0.65);
    return Math.max(-limit, Math.min(limit, nextPanX));
  }

  /**
   * 以屏幕视口内锚点 (clientX, clientY) 为中心进行无偏移缩放
   */
  function setZoomAnchored(nextZoom, anchorClientX, anchorClientY, immediateSharpen = true) {
    const clampedZoom = Math.min(4.0, Math.max(0.4, nextZoom));
    if (Math.abs(clampedZoom - state.zoom) < 0.001) return;

    const vRect = dom.viewport.getBoundingClientRect();
    const ax = anchorClientX !== undefined ? anchorClientX : vRect.left + vRect.width * 0.5;
    const ay = anchorClientY !== undefined ? anchorClientY : vRect.top + vRect.height * 0.5;

    const relYInViewport = ay - vRect.top;
    const docYBefore = dom.viewport.scrollTop + relYInViewport;
    const ratio = clampedZoom / state.zoom;

    // 水平中心偏移等比保持
    const centerX = vRect.left + vRect.width * 0.5 + state.panX;
    const offsetFromCenter = ax - centerX;
    const newPanX = clampPanX(state.panX - offsetFromCenter * (ratio - 1));

    state.zoom = clampedZoom;
    state.panX = newPanX;
    applyPanAndZoomStyles();

    // 纵向滚动锚定（扣除页面间距微调后精确对齐）
    dom.viewport.scrollTop = Math.max(0, docYBefore * ratio - relYInViewport);

    if (immediateSharpen) {
      scheduleVisiblePagesRender(false);
    }
    updateCurrentPageIndicator();
  }

  function fitZoomToComfortWidth() {
    if (state.pages.length === 0) return;
    const vw = dom.viewport.clientWidth || window.innerWidth;
    const firstW = state.pages[0].width || 595.28;
    const idealZoom = Math.min(1.45, Math.max(0.65, (vw - 96) / firstW));
    state.zoom = Number(idealZoom.toFixed(2));
    state.panX = 0;
    applyPanAndZoomStyles();
    scheduleVisiblePagesRender(true);
  }

  function getCurrentVisiblePageIndex() {
    if (state.pages.length === 0) return 0;
    const vRect = dom.viewport.getBoundingClientRect();
    const midY = vRect.top + vRect.height * 0.42;
    let bestIdx = 0;
    let bestDist = Infinity;

    state.pages.forEach((p, idx) => {
      const entry = state.pageDomMap.get(p.id);
      if (!entry) return;
      const r = entry.sheet.getBoundingClientRect();
      if (midY >= r.top && midY <= r.bottom) {
        bestIdx = idx;
        bestDist = 0;
      } else {
        const d = Math.min(Math.abs(midY - r.top), Math.abs(midY - r.bottom));
        if (d < bestDist) {
          bestDist = d;
          bestIdx = idx;
        }
      }
    });
    return bestIdx;
  }

  function updateCurrentPageIndicator() {
    if (!dom.pageIndicator) return;
    const idx = getCurrentVisiblePageIndex();
    const curPage = state.pages[idx];
    const styleLabel =
      curPage && curPage.type === 'pdf'
        ? 'PDF 页'
        : (window.PaperTemplates.PAPER_STYLES[curPage?.paperStyle]?.name || '笔记');
    dom.pageIndicator.textContent = `第 ${idx + 1} / ${state.pages.length} 页 · ${styleLabel}`;
  }

  /* =========================================================================
   * 撤销（Undo）与重做（Redo）历史命令栈
   * ========================================================================= */
  function pushHistory(cmd) {
    state.undoStack.push(cmd);
    if (state.undoStack.length > 120) {
      state.undoStack.shift();
    }
    state.redoStack.length = 0;
    refreshUndoRedoButtons();
    scheduleAutoDraftSave();
  }

  function refreshUndoRedoButtons() {
    if (dom.btnUndo) dom.btnUndo.disabled = state.undoStack.length === 0;
    if (dom.btnRedo) dom.btnRedo.disabled = state.redoStack.length === 0;
  }

  function performUndo() {
    if (state.undoStack.length === 0) return;
    const cmd = state.undoStack.pop();

    if (cmd.type === 'add_stroke') {
      const page = state.pages.find((p) => p.id === cmd.pageId);
      if (page) {
        page.strokes = page.strokes.filter((s) => s.id !== cmd.stroke.id);
        redrawPageStrokes(page);
      }
    } else if (cmd.type === 'erase_strokes') {
      // 按原顺序恢复整批擦除的笔画
      cmd.removed.forEach((item) => {
        const page = state.pages.find((p) => p.id === item.pageId);
        if (page) {
          const idx = Math.min(item.index, page.strokes.length);
          page.strokes.splice(idx, 0, item.stroke);
        }
      });
      const touchedIds = new Set(cmd.removed.map((r) => r.pageId));
      touchedIds.forEach((pid) => {
        const page = state.pages.find((p) => p.id === pid);
        if (page) redrawPageStrokes(page);
      });
    } else if (cmd.type === 'add_page') {
      const idx = state.pages.findIndex((p) => p.id === cmd.page.id);
      if (idx !== -1) {
        state.pages.splice(idx, 1);
        const entry = state.pageDomMap.get(cmd.page.id);
        if (entry && entry.wrapper.parentNode) {
          entry.wrapper.parentNode.removeChild(entry.wrapper);
        }
        state.pageDomMap.delete(cmd.page.id);
        refreshPageNumbers();
      }
    } else if (cmd.type === 'paper_style') {
      const page = state.pages.find((p) => p.id === cmd.pageId);
      if (page && page.type === 'paper') {
        page.paperStyle = cmd.prevStyle;
        renderPageBackground(page, true);
        updateCurrentPageIndicator();
      }
    }

    state.redoStack.push(cmd);
    refreshUndoRedoButtons();
    scheduleAutoDraftSave();
    showToast('已撤销', 1100);
  }

  function performRedo() {
    if (state.redoStack.length === 0) return;
    const cmd = state.redoStack.pop();

    if (cmd.type === 'add_stroke') {
      const page = state.pages.find((p) => p.id === cmd.pageId);
      if (page) {
        page.strokes.push(cmd.stroke);
        redrawPageStrokes(page);
      }
    } else if (cmd.type === 'erase_strokes') {
      const removeIds = new Set(cmd.removed.map((r) => r.stroke.id));
      const touchedIds = new Set(cmd.removed.map((r) => r.pageId));
      touchedIds.forEach((pid) => {
        const page = state.pages.find((p) => p.id === pid);
        if (page) {
          page.strokes = page.strokes.filter((s) => !removeIds.has(s.id));
          redrawPageStrokes(page);
        }
      });
    } else if (cmd.type === 'add_page') {
      state.pages.push(cmd.page);
      const entry = buildPageDom(cmd.page, state.pages.length - 1);
      dom.pagesContainer.appendChild(entry.wrapper);
      refreshPageNumbers();
      renderPageBackground(cmd.page, true);
      redrawPageStrokes(cmd.page);
    } else if (cmd.type === 'paper_style') {
      const page = state.pages.find((p) => p.id === cmd.pageId);
      if (page && page.type === 'paper') {
        page.paperStyle = cmd.nextStyle;
        renderPageBackground(page, true);
        updateCurrentPageIndicator();
      }
    }

    state.undoStack.push(cmd);
    refreshUndoRedoButtons();
    scheduleAutoDraftSave();
    showToast('已重做', 1100);
  }

  /* =========================================================================
   * 主动式手写笔书写 & 整笔擦除 & 手指触控手势引擎（严格区分 PointerType）
   * ========================================================================= */
  function isHardwarePenEraserEvent(e) {
    // Windows Ink / W3C Pointer Events:
    // button === 5 或 buttons & 32 为主动笔笔尾橡皮擦或擦除侧键；
    // button === 2 或 buttons & 2 为常见 HP 主动笔侧键映射（右键侧键）
    return (
      e.button === 5 ||
      (e.buttons & 32) !== 0 ||
      e.button === 2 ||
      (e.buttons & 2) !== 0
    );
  }

  function findPageEntryAtPoint(clientX, clientY) {
    for (let i = 0; i < state.pages.length; i++) {
      const entry = state.pageDomMap.get(state.pages[i].id);
      if (!entry) continue;
      const rect = entry.sheet.getBoundingClientRect();
      if (
        clientX >= rect.left &&
        clientX <= rect.right &&
        clientY >= rect.top &&
        clientY <= rect.bottom
      ) {
        return { entry, rect };
      }
    }
    return null;
  }

  function clientToLogicalPagePoint(entry, clientX, clientY, pressure) {
    const rect = entry.sheet.getBoundingClientRect();
    const x = (clientX - rect.left) * (entry.pageModel.width / Math.max(1, rect.width));
    const y = (clientY - rect.top) * (entry.pageModel.height / Math.max(1, rect.height));
    const p = typeof pressure === 'number' && pressure > 0 ? pressure : 0.5;
    return { x, y, p };
  }

  function updateEraserCursorVisual(clientX, clientY, visible) {
    if (!dom.eraserCursor) return;
    if (!visible) {
      dom.eraserCursor.classList.remove('active');
      return;
    }
    const diameterPx = Math.max(16, Math.round(ERASER_RADIUS_LOGICAL * 2 * state.zoom));
    dom.eraserCursor.style.width = `${diameterPx}px`;
    dom.eraserCursor.style.height = `${diameterPx}px`;
    dom.eraserCursor.style.transform = `translate3d(${clientX - diameterPx * 0.5}px, ${clientY - diameterPx * 0.5}px, 0)`;
    dom.eraserCursor.classList.add('active');
  }

  function renderLiveStroke(entry, stroke) {
    window.InkGeometry.compileStrokeGeometry(stroke);
    const targetScale = getTargetRenderScale();
    if (entry.renderedInkScale !== targetScale || entry.liveCanvas.width <= 1) {
      resizeInkLayers(entry, targetScale);
    }

    const useDarkPaper =
      entry.pageModel.type === 'paper' && state.theme === 'dark' && state.darkPaperInDarkMode;

    if (stroke.isHighlighter) {
      entry.liveCanvas.style.opacity = '0.36';
      entry.liveCanvas.style.mixBlendMode = useDarkPaper ? 'normal' : 'multiply';
    } else {
      entry.liveCanvas.style.opacity = '1';
      entry.liveCanvas.style.mixBlendMode = 'normal';
    }

    const ctx = entry.liveCanvas.getContext('2d');
    ctx.clearRect(0, 0, entry.liveCanvas.width, entry.liveCanvas.height);

    const scaleX = entry.liveCanvas.width / entry.pageModel.width;
    const scaleY = entry.liveCanvas.height / entry.pageModel.height;
    // 在实时层内部始终以不透明填充闭合轮廓，由 liveCanvas 自身透明度统一叠加，彻底杜绝荧光笔自交叠色发深
    drawStrokePathOnCtx(ctx, stroke, scaleX, scaleY, true);
  }

  function eraseAtSegmentOnEntry(entry, x1, y1, x2, y2, removedAccumulator) {
    const strokes = entry.pageModel.strokes;
    if (!strokes || strokes.length === 0) return false;

    let hitAny = false;
    for (let i = strokes.length - 1; i >= 0; i--) {
      const st = strokes[i];
      if (window.InkGeometry.hitTestStrokeSegment(st, x1, y1, x2, y2, ERASER_RADIUS_LOGICAL)) {
        strokes.splice(i, 1);
        removedAccumulator.unshift({
          pageId: entry.pageModel.id,
          index: i,
          stroke: st,
        });
        hitAny = true;
      }
    }

    if (hitAny) {
      redrawPageStrokes(entry.pageModel);
    }
    return hitAny;
  }

  function onViewportPointerDown(e) {
    // 忽略底部新增页面按钮等交互控件点击
    if (e.target.closest('button, .toolbar-ignore-canvas')) {
      return;
    }

    const pType = e.pointerType;

    /* ---------------- 1. 主动式手写笔 (Pen) -> 唯一允许书写与擦除 ---------------- */
    if (pType === 'pen') {
      e.preventDefault();
      closeAllPopovers();
      state.lastPenTime = performance.now();

      // 若此前存在手指触控，立即清空触控状态（手写笔绝对优先，防手掌误触偏移）
      state.touchPointers.clear();
      state.pinchState = null;

      const hit = findPageEntryAtPoint(e.clientX, e.clientY);
      if (!hit) return;

      const hwEraser = isHardwarePenEraserEvent(e);
      if (hwEraser && !state.hwEraserActive) {
        state.hwEraserActive = true;
        refreshToolbarState();
      }
      const effectiveTool = hwEraser ? 'eraser' : state.activeTool;

      try {
        dom.viewport.setPointerCapture(e.pointerId);
      } catch (_) {}

      const pt = clientToLogicalPagePoint(hit.entry, e.clientX, e.clientY, e.pressure);

      if (effectiveTool === 'eraser') {
        const removed = [];
        eraseAtSegmentOnEntry(hit.entry, pt.x, pt.y, pt.x, pt.y, removed);
        state.activePenSession = {
          pointerId: e.pointerId,
          mode: 'eraser',
          hwTriggered: hwEraser,
          lastEntry: hit.entry,
          lastPt: pt,
          removed,
        };
        updateEraserCursorVisual(e.clientX, e.clientY, true);
        updateInputStatus(
          'pen',
          hwEraser ? '手写笔侧键 · 整笔擦除中' : '手写笔 · 整笔擦除中'
        );
      } else {
        const tier = SIZE_TIERS[state.sizeTierIndex] || SIZE_TIERS[1];
        const isHl = effectiveTool === 'highlighter';
        const stroke = {
          id: `st_${Date.now()}_${state.strokeIdCounter++}`,
          color: isHl ? HIGHLIGHTER_COLOR.hex : state.penColor,
          width: isHl ? tier.hlWidth : tier.penWidth,
          isHighlighter: isHl,
          points: [pt],
        };

        state.activePenSession = {
          pointerId: e.pointerId,
          mode: 'draw',
          entry: hit.entry,
          stroke,
        };
        renderLiveStroke(hit.entry, stroke);
        const pct = Math.round((pt.p || 0.5) * 100);
        updateInputStatus('pen', `手写笔书写 · 压感 ${pct}%`);
      }
      return;
    }

    /* ---------------- 2. 手指触摸 (Touch) -> 仅允许平移滚动与双指缩放 ---------------- */
    if (pType === 'touch') {
      // 手写笔活跃期或刚抬笔瞬间：防手掌误触，直接拦截忽略手指事件
      if (state.activePenSession || performance.now() - state.lastPenTime < PALM_SHIELD_MS) {
        e.preventDefault();
        updateInputStatus('palm', '已拦截手掌误触');
        return;
      }

      e.preventDefault();
      closeAllPopovers();
      try {
        dom.viewport.setPointerCapture(e.pointerId);
      } catch (_) {}

      state.touchPointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

      if (state.touchPointers.size === 1) {
        state.pinchState = null;
        updateInputStatus('touch', '单指触控 · 页面平移滚动 (禁写)');
      } else if (state.touchPointers.size >= 2) {
        const pts = Array.from(state.touchPointers.values());
        const midX = (pts[0].x + pts[1].x) * 0.5;
        const midY = (pts[0].y + pts[1].y) * 0.5;
        const dist = Math.max(12, Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y));
        state.pinchState = { lastMidX: midX, lastMidY: midY, lastDist: dist };
        updateInputStatus('touch', '双指捏合 · 同步缩放平移 (禁写)');
      }
      return;
    }

    /* ---------------- 3. 鼠标 / 触控板 (Mouse) -> 严禁画布书写，仅拖拽浏览 ---------------- */
    if (pType === 'mouse' && (e.button === 0 || e.button === 1)) {
      e.preventDefault();
      closeAllPopovers();
      try {
        dom.viewport.setPointerCapture(e.pointerId);
      } catch (_) {}
      state.mousePanState = {
        pointerId: e.pointerId,
        lastX: e.clientX,
        lastY: e.clientY,
      };
      dom.viewport.classList.add('is-grabbing');
      updateInputStatus('mouse', '鼠标浏览平移 · 仅手写笔可书写');
    }
  }

  function onViewportPointerMove(e) {
    const pType = e.pointerType;

    /* ---------------- 1. 主动式手写笔移动 ---------------- */
    if (pType === 'pen') {
      state.lastPenTime = performance.now();

      // 悬停预览橡皮擦光标
      if (!state.activePenSession) {
        const hoverEraser = state.activeTool === 'eraser' || isHardwarePenEraserEvent(e);
        updateEraserCursorVisual(e.clientX, e.clientY, hoverEraser);
        return;
      }

      if (state.activePenSession.pointerId !== e.pointerId) return;
      e.preventDefault();

      // 获取 240Hz+ 高频合并子帧采样点，杜绝高速书写折角
      const events = typeof e.getCoalescedEvents === 'function' ? e.getCoalescedEvents() : [e];
      const sampleList = events && events.length > 0 ? events : [e];

      if (state.activePenSession.mode === 'draw') {
        const { entry, stroke } = state.activePenSession;
        for (let i = 0; i < sampleList.length; i++) {
          const ev = sampleList[i];
          const pt = clientToLogicalPagePoint(entry, ev.clientX, ev.clientY, ev.pressure);
          stroke.points.push(pt);
        }
        renderLiveStroke(entry, stroke);
        const lastP = stroke.points[stroke.points.length - 1]?.p || 0.5;
        updateInputStatus('pen', `手写笔书写 · 压感 ${Math.round(lastP * 100)}%`);
      } else if (state.activePenSession.mode === 'eraser') {
        updateEraserCursorVisual(e.clientX, e.clientY, true);
        for (let i = 0; i < sampleList.length; i++) {
          const ev = sampleList[i];
          const hit = findPageEntryAtPoint(ev.clientX, ev.clientY);
          if (!hit) continue;
          const curPt = clientToLogicalPagePoint(hit.entry, ev.clientX, ev.clientY, ev.pressure);
          const prevPt =
            state.activePenSession.lastEntry === hit.entry && state.activePenSession.lastPt
              ? state.activePenSession.lastPt
              : curPt;
          eraseAtSegmentOnEntry(
            hit.entry,
            prevPt.x,
            prevPt.y,
            curPt.x,
            curPt.y,
            state.activePenSession.removed
          );
          state.activePenSession.lastEntry = hit.entry;
          state.activePenSession.lastPt = curPt;
        }
      }
      return;
    }

    /* ---------------- 2. 手指触摸手势移动 ---------------- */
    if (pType === 'touch') {
      if (!state.touchPointers.has(e.pointerId)) return;
      if (state.activePenSession || performance.now() - state.lastPenTime < PALM_SHIELD_MS) {
        state.touchPointers.clear();
        state.pinchState = null;
        return;
      }

      e.preventDefault();
      const prev = state.touchPointers.get(e.pointerId);
      const curr = { x: e.clientX, y: e.clientY };
      state.touchPointers.set(e.pointerId, curr);

      if (state.touchPointers.size === 1) {
        const dx = curr.x - prev.x;
        const dy = curr.y - prev.y;
        dom.viewport.scrollTop -= dy;
        state.panX = clampPanX(state.panX + dx);
        applyPanAndZoomStyles();
        updateCurrentPageIndicator();
      } else if (state.touchPointers.size >= 2) {
        const pts = Array.from(state.touchPointers.values());
        const midX = (pts[0].x + pts[1].x) * 0.5;
        const midY = (pts[0].y + pts[1].y) * 0.5;
        const dist = Math.max(12, Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y));

        if (!state.pinchState) {
          state.pinchState = { lastMidX: midX, lastMidY: midY, lastDist: dist };
          return;
        }

        const panDx = midX - state.pinchState.lastMidX;
        const panDy = midY - state.pinchState.lastMidY;
        dom.viewport.scrollTop -= panDy;
        state.panX = clampPanX(state.panX + panDx);

        const ratio = dist / state.pinchState.lastDist;
        setZoomAnchored(state.zoom * ratio, midX, midY, false);

        state.pinchState.lastMidX = midX;
        state.pinchState.lastMidY = midY;
        state.pinchState.lastDist = dist;
      }
      return;
    }

    /* ---------------- 3. 鼠标拖拽平移 ---------------- */
    if (pType === 'mouse' && state.mousePanState && state.mousePanState.pointerId === e.pointerId) {
      e.preventDefault();
      const dx = e.clientX - state.mousePanState.lastX;
      const dy = e.clientY - state.mousePanState.lastY;
      state.mousePanState.lastX = e.clientX;
      state.mousePanState.lastY = e.clientY;
      dom.viewport.scrollTop -= dy;
      state.panX = clampPanX(state.panX + dx);
      applyPanAndZoomStyles();
      updateCurrentPageIndicator();
    }
  }

  function finishPenOrGesturePointer(e) {
    const pType = e.pointerType;

    if (pType === 'pen') {
      state.lastPenTime = performance.now();
      if (state.activePenSession && state.activePenSession.pointerId === e.pointerId) {
        const session = state.activePenSession;
        state.activePenSession = null;

        if (session.mode === 'draw') {
          const { entry, stroke } = session;
          const liveCtx = entry.liveCanvas.getContext('2d');
          liveCtx.clearRect(0, 0, entry.liveCanvas.width, entry.liveCanvas.height);

          window.InkGeometry.compileStrokeGeometry(stroke);
          entry.pageModel.strokes.push(stroke);
          redrawPageStrokes(entry.pageModel);
          pushHistory({
            type: 'add_stroke',
            pageId: entry.pageModel.id,
            stroke,
          });
        } else if (session.mode === 'eraser') {
          if (session.removed && session.removed.length > 0) {
            pushHistory({
              type: 'erase_strokes',
              removed: session.removed,
            });
          }
          if (session.hwTriggered) {
            state.hwEraserActive = false;
            refreshToolbarState();
          }
          if (state.activeTool !== 'eraser') {
            updateEraserCursorVisual(0, 0, false);
          }
        }
      }
      return;
    }

    if (pType === 'touch') {
      const hadPinch = Boolean(state.pinchState);
      state.touchPointers.delete(e.pointerId);
      if (state.touchPointers.size < 2) {
        state.pinchState = null;
        if (hadPinch) {
          // 双指捏合结束（任意一指抬起退出捏合态）即刻触发当前倍率下的 PDF 与矢量笔迹高清重绘
          scheduleVisiblePagesRender(false);
        }
      }
      return;
    }

    if (pType === 'mouse' && state.mousePanState && state.mousePanState.pointerId === e.pointerId) {
      state.mousePanState = null;
      dom.viewport.classList.remove('is-grabbing');
    }
  }

  function onViewportWheel(e) {
    // Windows 精确式触控板双指缩放或 Ctrl+滚轮 -> 定点平滑缩放
    if (e.ctrlKey || e.metaKey) {
      e.preventDefault();
      const factor = Math.exp(-e.deltaY * 0.0028);
      setZoomAnchored(state.zoom * factor, e.clientX, e.clientY, true);
      return;
    }
    if (e.shiftKey && Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
      e.preventDefault();
      state.panX = clampPanX(state.panX - e.deltaY * 0.65);
      applyPanAndZoomStyles();
    } else if (Math.abs(e.deltaX) > 0) {
      e.preventDefault();
      state.panX = clampPanX(state.panX - e.deltaX * 0.65);
      dom.viewport.scrollTop += e.deltaY;
      applyPanAndZoomStyles();
    }
  }

  /* =========================================================================
   * 新建笔记、新增页面、切换纸张、打开 PDF、保存与导出 PDF
   * ========================================================================= */
  function startNewNotebook(paperStyle = 'ruled', sizeKey = 'a4', initialPageCount = 2) {
    state.pdfDoc = null;
    state.sourcePdfBytes = null;
    state.currentFilePath = null;
    state.defaultPaperStyle = paperStyle;
    state.defaultPageSize = sizeKey;
    state.undoStack = [];
    state.redoStack = [];
    refreshUndoRedoButtons();

    state.pages = [];
    for (let i = 0; i < initialPageCount; i++) {
      state.pages.push(createBlankPageModel(paperStyle, sizeKey));
    }

    updateDocTitle('未命名笔记');
    rebuildAllPagesDom();
    dom.viewport.scrollTop = 0;
    fitZoomToComfortWidth();
    scheduleAutoDraftSave();
    showToast(`已新建 ${window.PaperTemplates.PAPER_STYLES[paperStyle]?.name || ''}笔记本`);
  }

  function appendNewPageBelow() {
    // 若在 PDF 中新增页面，跟随最后一页同宽同高，方便紧接讲义书写推导
    const lastPage = state.pages[state.pages.length - 1];
    const newPage = createBlankPageModel(state.defaultPaperStyle, state.defaultPageSize);
    if (lastPage) {
      newPage.width = lastPage.width;
      newPage.height = lastPage.height;
      if (lastPage.type === 'paper' && lastPage.paperStyle) {
        newPage.paperStyle = lastPage.paperStyle;
      }
    }

    state.pages.push(newPage);
    const entry = buildPageDom(newPage, state.pages.length - 1);
    dom.pagesContainer.appendChild(entry.wrapper);
    refreshPageNumbers();
    renderPageBackground(newPage, true);
    redrawPageStrokes(newPage);

    pushHistory({ type: 'add_page', page: newPage });

    // 平滑滚动至新增页顶部
    entry.wrapper.scrollIntoView({ behavior: 'smooth', block: 'center' });
    showToast(`已新增第 ${state.pages.length} 页`);
  }

  function cycleCurrentPagePaperStyle() {
    const idx = getCurrentVisiblePageIndex();
    const page = state.pages[idx];
    if (!page) return;
    if (page.type === 'pdf') {
      showToast('当前页为 PDF 原页，点击底部「新增空白页」可选纸张背景');
      return;
    }
    const order = ['blank', 'ruled', 'grid', 'dotted'];
    const curIdx = order.indexOf(page.paperStyle || 'blank');
    const nextStyle = order[(curIdx + 1) % order.length];
    const prevStyle = page.paperStyle || 'blank';

    page.paperStyle = nextStyle;
    state.defaultPaperStyle = nextStyle;
    renderPageBackground(page, true);
    updateCurrentPageIndicator();

    pushHistory({
      type: 'paper_style',
      pageId: page.id,
      prevStyle,
      nextStyle,
    });
    showToast(`纸张已切换为：${window.PaperTemplates.PAPER_STYLES[nextStyle].name}`);
  }

  async function loadPdfBytesIntoWorkspace(uint8Bytes, fileName, filePath = null) {
    showToast('正在高清解析 PDF 页面…', 4000);
    try {
      const loaded = await window.PdfService.loadPdfFromBytes(uint8Bytes);
      state.pdfDoc = loaded.pdfDoc;
      state.sourcePdfBytes = loaded.preservedBytes;
      state.currentFilePath = null; // 避免覆盖原 PDF，保存进度时引导存为 .inknote
      state.undoStack = [];
      state.redoStack = [];
      refreshUndoRedoButtons();

      state.pages = loaded.pageSpecs.map((spec, idx) => ({
        id: `pdfpage_${idx + 1}_${Date.now()}`,
        type: 'pdf',
        pdfPageNumber: spec.pdfPageNumber,
        width: spec.width,
        height: spec.height,
        strokes: [],
      }));

      const stem = String(fileName || 'PDF 批注').replace(/\.pdf$/i, '');
      updateDocTitle(stem);
      rebuildAllPagesDom();
      dom.viewport.scrollTop = 0;
      fitZoomToComfortWidth();
      scheduleAutoDraftSave();
      showToast(`已载入 PDF（共 ${loaded.numPages} 页），可直接用笔批注`);
    } catch (err) {
      console.error('加载 PDF 失败:', err);
      showToast(`打开 PDF 失败：${err.message || err}`, 3200);
    }
  }

  function serializeNotebookJson(includeEmbeddedPdf = true) {
    const cleanPages = state.pages.map((p) => ({
      id: p.id,
      type: p.type,
      pdfPageNumber: p.pdfPageNumber || null,
      paperStyle: p.paperStyle || 'blank',
      width: p.width,
      height: p.height,
      strokes: (p.strokes || []).map((s) => ({
        id: s.id,
        color: s.color,
        width: s.width,
        isHighlighter: Boolean(s.isHighlighter),
        points: (s.points || []).map((pt) => ({
          x: Number(pt.x.toFixed(2)),
          y: Number(pt.y.toFixed(2)),
          p: Number((pt.p || 0.5).toFixed(3)),
        })),
      })),
    }));

    const payload = {
      format: 'inkflow-note',
      version: 1,
      savedAt: new Date().toISOString(),
      docTitle: state.docTitle,
      defaultPaperStyle: state.defaultPaperStyle,
      defaultPageSize: state.defaultPageSize,
      zoom: state.zoom,
      pages: cleanPages,
      sourcePdfBase64:
        includeEmbeddedPdf && state.sourcePdfBytes
          ? window.PdfService.uint8ToBase64(state.sourcePdfBytes)
          : null,
    };
    return JSON.stringify(payload);
  }

  async function loadNotebookFromJson(jsonText, fileName, filePath = null) {
    try {
      const data = JSON.parse(jsonText);
      if (!data || !Array.isArray(data.pages)) {
        throw new Error('不是有效的 InkFlow 笔记文件');
      }

      if (data.sourcePdfBase64) {
        const pdfBytes = window.PdfService.base64ToUint8(data.sourcePdfBase64);
        const loaded = await window.PdfService.loadPdfFromBytes(pdfBytes);
        state.pdfDoc = loaded.pdfDoc;
        state.sourcePdfBytes = loaded.preservedBytes;
      } else {
        state.pdfDoc = null;
        state.sourcePdfBytes = null;
      }

      state.currentFilePath = filePath || null;
      state.defaultPaperStyle = data.defaultPaperStyle || 'ruled';
      state.defaultPageSize = data.defaultPageSize || 'a4';
      state.undoStack = [];
      state.redoStack = [];
      refreshUndoRedoButtons();

      state.pages = data.pages.map((p, idx) => ({
        id: p.id || `page_restored_${idx}`,
        type: p.type === 'pdf' && state.pdfDoc ? 'pdf' : 'paper',
        pdfPageNumber: p.pdfPageNumber || null,
        paperStyle: p.paperStyle || 'ruled',
        width: Number(p.width) || 595.28,
        height: Number(p.height) || 841.89,
        strokes: (p.strokes || []).map((s, sIdx) => ({
          id: s.id || `st_restored_${idx}_${sIdx}`,
          color: s.color || '#1C1C1E',
          width: Number(s.width) || 4.0,
          isHighlighter: Boolean(s.isHighlighter),
          points: Array.isArray(s.points) ? s.points : [],
        })),
      }));

      const title =
        data.docTitle ||
        String(fileName || '恢复的笔记').replace(/\.(inknote|json)$/i, '');
      updateDocTitle(title);
      rebuildAllPagesDom();
      dom.viewport.scrollTop = 0;
      if (data.zoom && Number.isFinite(data.zoom)) {
        state.zoom = Math.min(3.0, Math.max(0.5, data.zoom));
        state.panX = 0;
        applyPanAndZoomStyles();
        scheduleVisiblePagesRender(true);
      } else {
        fitZoomToComfortWidth();
      }
      showToast(`已打开笔记：${title}`);
    } catch (err) {
      console.error('解析笔记文件失败:', err);
      showToast(`打开笔记失败：${err.message || err}`, 3200);
    }
  }

  function scheduleAutoDraftSave() {
    if (state.draftTimer) clearTimeout(state.draftTimer);
    state.draftTimer = setTimeout(() => {
      try {
        // 仅在无超大 PDF 时缓存至 localStorage（避免超出 5MB 配额）
        const includePdf = !state.sourcePdfBytes || state.sourcePdfBytes.length < 2.2 * 1024 * 1024;
        if (!state.sourcePdfBytes || includePdf) {
          localStorage.setItem(DRAFT_STORAGE_KEY, serializeNotebookJson(includePdf));
        }
      } catch (_) {}
    }, 900);
  }

  async function handleOpenAction(mode = 'any') {
    closeAllPopovers();
    if (window.pywebview && window.pywebview.api) {
      const res = await window.pywebview.api.open_document_dialog(mode);
      if (!res || !res.ok) {
        if (res && res.error) showToast(`打开失败：${res.error}`);
        return;
      }
      if (res.kind === 'pdf') {
        const bytes = window.PdfService.base64ToUint8(res.base64);
        await loadPdfBytesIntoWorkspace(bytes, res.name, res.path);
      } else {
        await loadNotebookFromJson(res.content, res.name, res.path);
      }
      return;
    }

    // 浏览器环境回退
    if (mode === 'inknote') {
      dom.fileInputNote.value = '';
      dom.fileInputNote.click();
    } else {
      dom.fileInputPdf.value = '';
      dom.fileInputPdf.click();
    }
  }

  async function handleSaveNotebook(saveAs = false) {
    closeAllPopovers();
    const jsonStr = serializeNotebookJson(true);
    const suggested = `${state.docTitle || '未命名笔记'}.inknote`;

    if (window.pywebview && window.pywebview.api) {
      const res = await window.pywebview.api.save_notebook(
        jsonStr,
        suggested,
        state.currentFilePath,
        saveAs
      );
      if (res && res.ok) {
        state.currentFilePath = res.path;
        const stem = String(res.name || suggested).replace(/\.(inknote|json)$/i, '');
        updateDocTitle(stem);
        showToast(`已保存进度：${res.name}`);
      } else if (res && res.error) {
        showToast(`保存失败：${res.error}`, 3000);
      }
      return;
    }

    // 浏览器环境触发下载 .inknote
    const blob = new Blob([jsonStr], { type: 'application/json;charset=utf-8' });
    triggerBrowserDownload(blob, suggested);
    showToast(`已导出笔记进度文件：${suggested}`);
  }

  async function handleExportPdf() {
    closeAllPopovers();
    showToast('正在生成高清矢量批注 PDF…', 5000);
    try {
      const outBytes = await window.PdfService.exportAnnotatedPdf(
        state.pages,
        state.sourcePdfBytes
      );
      const suggested = `${state.docTitle || '笔记'}_批注导出.pdf`;

      if (window.pywebview && window.pywebview.api) {
        const b64 = window.PdfService.uint8ToBase64(outBytes);
        const res = await window.pywebview.api.export_pdf(b64, suggested);
        if (res && res.ok) {
          showToast(`已成功导出 PDF：${res.name}`, 2800);
        } else if (res && res.error) {
          showToast(`导出失败：${res.error}`, 3200);
        }
        return;
      }

      const blob = new Blob([outBytes], { type: 'application/pdf' });
      triggerBrowserDownload(blob, suggested);
      showToast(`已导出带批注 PDF：${suggested}`, 2600);
    } catch (err) {
      console.error('导出 PDF 异常:', err);
      showToast(`导出 PDF 失败：${err.message || err}`, 3500);
    }
  }

  function triggerBrowserDownload(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 1500);
  }

  /* =========================================================================
   * 悬浮胶囊工具栏、配色与专注模式 UI 绑定
   * ========================================================================= */
  function buildToolbarPaletteAndSizes() {
    // 5 种常用钢笔墨水色卡
    dom.colorPalette.innerHTML = '';
    PEN_COLORS.forEach((c) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'swatch-btn';
      btn.title = `${c.name}画笔`;
      btn.dataset.hex = c.hex;
      btn.style.setProperty('--swatch-color', c.hex);
      btn.addEventListener('click', () => {
        state.activeTool = 'pen';
        state.lastDrawingTool = 'pen';
        state.penColor = c.hex;
        updateEraserCursorVisual(0, 0, false);
        refreshToolbarState();
      });
      dom.colorPalette.appendChild(btn);
    });

    // 3 档粗细按钮
    dom.sizeSelector.innerHTML = '';
    SIZE_TIERS.forEach((tier, idx) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'size-btn';
      btn.title = `笔刷粗细：${tier.label}`;
      btn.dataset.idx = String(idx);
      const dot = document.createElement('span');
      dot.className = 'size-dot';
      dot.style.width = `${tier.dotPx}px`;
      dot.style.height = `${tier.dotPx}px`;
      btn.appendChild(dot);
      btn.addEventListener('click', () => {
        state.sizeTierIndex = idx;
        refreshToolbarState();
      });
      dom.sizeSelector.appendChild(btn);
    });
  }

  function refreshToolbarState() {
    const effectiveTool = state.hwEraserActive ? 'eraser' : state.activeTool;

    dom.colorPalette.querySelectorAll('.swatch-btn').forEach((btn) => {
      const active = effectiveTool === 'pen' && btn.dataset.hex === state.penColor;
      btn.classList.toggle('active', active);
    });

    dom.btnHighlighter.classList.toggle('active', effectiveTool === 'highlighter');
    dom.btnEraser.classList.toggle('active', effectiveTool === 'eraser');

    dom.sizeSelector.querySelectorAll('.size-btn').forEach((btn) => {
      btn.classList.toggle('active', Number(btn.dataset.idx) === state.sizeTierIndex);
    });
  }

  function setFocusMode(enabled) {
    state.focusMode = Boolean(enabled);
    dom.app.classList.toggle('focus-mode', state.focusMode);
    closeAllPopovers();
    if (state.focusMode) {
      showToast('已进入全屏专注书写模式（按 Esc 或点击右上胶囊恢复工具栏）', 2400);
    }
  }

  function applyTheme(theme) {
    state.theme = theme === 'dark' ? 'dark' : 'light';
    document.documentElement.dataset.theme = state.theme;
    // 若开启暗夜纸张同步刷新纸张背景
    state.pages.forEach((p) => {
      if (p.type === 'paper') {
        renderPageBackground(p, true);
        redrawPageStrokes(p);
      }
    });
  }

  function closeAllPopovers() {
    dom.newPopover?.classList.remove('open');
    dom.openPopover?.classList.remove('open');
  }

  function bindUiEvents() {
    // 屏蔽画布区域的系统右键菜单（保证主动手写笔侧键擦除不弹菜单）
    dom.viewport.addEventListener('contextmenu', (e) => e.preventDefault());

    dom.viewport.addEventListener('pointerdown', onViewportPointerDown);
    dom.viewport.addEventListener('pointermove', onViewportPointerMove);
    dom.viewport.addEventListener('pointerup', finishPenOrGesturePointer);
    dom.viewport.addEventListener('pointercancel', finishPenOrGesturePointer);
    dom.viewport.addEventListener('pointerleave', (e) => {
      if (e.pointerType === 'pen' && !state.activePenSession) {
        updateEraserCursorVisual(0, 0, false);
      }
    });
    dom.viewport.addEventListener('wheel', onViewportWheel, { passive: false });
    dom.viewport.addEventListener('scroll', () => {
      scheduleVisiblePagesRender(false);
      updateCurrentPageIndicator();
    });

    window.addEventListener('resize', () => {
      scheduleVisiblePagesRender(false);
    });

    // 新建笔记气泡菜单
    dom.btnNew.addEventListener('click', (e) => {
      e.stopPropagation();
      dom.openPopover.classList.remove('open');
      dom.newPopover.classList.toggle('open');
    });

    document.querySelectorAll('[data-new-paper]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const paper = btn.dataset.newPaper || 'ruled';
        closeAllPopovers();
        startNewNotebook(paper, state.defaultPageSize, 2);
      });
    });

    // 打开文件气泡菜单（支持打开本地 PDF 或继续编辑 .inknote）
    dom.btnOpen.addEventListener('click', (e) => {
      e.stopPropagation();
      dom.newPopover.classList.remove('open');
      dom.openPopover.classList.toggle('open');
    });
    dom.btnOpenPdf.addEventListener('click', () => handleOpenAction('pdf'));
    dom.btnOpenNote.addEventListener('click', () => handleOpenAction('inknote'));

    // 保存进度 & 导出 PDF
    dom.btnSave.addEventListener('click', () => handleSaveNotebook(false));
    dom.btnExportPdf.addEventListener('click', () => handleExportPdf());

    // 底部新增页面
    dom.addPageBtn.addEventListener('click', () => appendNewPageBelow());

    // 荧光黄高亮笔 & 整笔橡皮擦
    dom.btnHighlighter.addEventListener('click', () => {
      state.activeTool = 'highlighter';
      state.lastDrawingTool = 'highlighter';
      updateEraserCursorVisual(0, 0, false);
      refreshToolbarState();
    });

    dom.btnEraser.addEventListener('click', () => {
      if (state.activeTool === 'eraser') {
        state.activeTool = state.lastDrawingTool || 'pen';
        updateEraserCursorVisual(0, 0, false);
      } else {
        state.activeTool = 'eraser';
      }
      refreshToolbarState();
    });

    // 撤销与重做
    dom.btnUndo.addEventListener('click', performUndo);
    dom.btnRedo.addEventListener('click', performRedo);

    // 缩放与视图切换
    dom.btnZoomOut.addEventListener('click', () => setZoomAnchored(state.zoom / 1.18));
    dom.btnZoomIn.addEventListener('click', () => setZoomAnchored(state.zoom * 1.18));
    dom.btnZoomReset.addEventListener('click', fitZoomToComfortWidth);
    dom.btnPaperCycle.addEventListener('click', cycleCurrentPagePaperStyle);

    dom.btnDockToggle.addEventListener('click', () => {
      state.toolbarPosition = state.toolbarPosition === 'top' ? 'bottom' : 'top';
      dom.app.dataset.dock = state.toolbarPosition;
      showToast(state.toolbarPosition === 'bottom' ? '工具栏已停靠至底部' : '工具栏已停靠至顶部', 1300);
    });

    dom.btnThemeToggle.addEventListener('click', () => {
      applyTheme(state.theme === 'light' ? 'dark' : 'light');
      showToast(state.theme === 'dark' ? '已切换为深色外观' : '已切换为浅色外观', 1300);
    });

    dom.btnFocusMode.addEventListener('click', () => setFocusMode(true));
    dom.focusRestoreBtn.addEventListener('click', () => setFocusMode(false));

    // 点击外部关闭弹出层
    document.addEventListener('pointerdown', (e) => {
      if (!e.target.closest('.popover-panel, #btn-new-note, #btn-open-file')) {
        closeAllPopovers();
      }
    });

    // 浏览器环境文件输入监听
    dom.fileInputPdf.addEventListener('change', async (e) => {
      const f = e.target.files && e.target.files[0];
      if (!f) return;
      const buf = await f.arrayBuffer();
      await loadPdfBytesIntoWorkspace(new Uint8Array(buf), f.name, null);
    });

    dom.fileInputNote.addEventListener('change', async (e) => {
      const f = e.target.files && e.target.files[0];
      if (!f) return;
      if (f.name.toLowerCase().endsWith('.pdf')) {
        const buf = await f.arrayBuffer();
        await loadPdfBytesIntoWorkspace(new Uint8Array(buf), f.name, null);
      } else {
        const text = await f.text();
        await loadNotebookFromJson(text, f.name, null);
      }
    });

    // 支持直接拖放 PDF 或 .inknote 到窗口打开
    window.addEventListener('dragover', (e) => e.preventDefault());
    window.addEventListener('drop', async (e) => {
      e.preventDefault();
      const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      if (!f) return;
      if (f.name.toLowerCase().endsWith('.pdf')) {
        const buf = await f.arrayBuffer();
        await loadPdfBytesIntoWorkspace(new Uint8Array(buf), f.name, null);
      } else if (f.name.toLowerCase().endsWith('.inknote') || f.name.toLowerCase().endsWith('.json')) {
        const text = await f.text();
        await loadNotebookFromJson(text, f.name, null);
      }
    });

    // 键盘快捷键（配合二合一外接键盘高效操作）
    window.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        if (e.shiftKey) performRedo();
        else performUndo();
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') {
        e.preventDefault();
        performRedo();
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        handleSaveNotebook(e.shiftKey);
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'o') {
        e.preventDefault();
        handleOpenAction('pdf');
      } else if (e.key === 'Escape' && state.focusMode) {
        setFocusMode(false);
      } else if (!e.ctrlKey && !e.metaKey && !e.altKey) {
        if (e.key.toLowerCase() === 'e') {
          dom.btnEraser.click();
        } else if (e.key.toLowerCase() === 'h') {
          dom.btnHighlighter.click();
        } else if (e.key.toLowerCase() === 'p') {
          state.activeTool = 'pen';
          state.lastDrawingTool = 'pen';
          updateEraserCursorVisual(0, 0, false);
          refreshToolbarState();
        } else if (e.key === 'Tab') {
          e.preventDefault();
          setFocusMode(!state.focusMode);
        }
      }
    });
  }

  /* =========================================================================
   * 初始化入口（自适应系统深浅色 + 恢复上次草稿或命令行传入文档）
   * ========================================================================= */
  async function init() {
    cacheDom();
    buildToolbarPaletteAndSizes();
    bindUiEvents();

    // 自适应系统深浅色主题
    const mq = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;
    if (mq && mq.matches) {
      applyTheme('dark');
    } else {
      applyTheme('light');
    }
    if (mq && mq.addEventListener) {
      mq.addEventListener('change', (ev) => applyTheme(ev.matches ? 'dark' : 'light'));
    }

    refreshToolbarState();
    refreshUndoRedoButtons();

    // 尝试恢复本地自动草稿，否则默认创建 2 页横线空白笔记本
    let loadedInitial = false;
    try {
      const savedDraft = localStorage.getItem(DRAFT_STORAGE_KEY);
      if (savedDraft) {
        await loadNotebookFromJson(savedDraft, '上次笔记', null);
        loadedInitial = true;
      }
    } catch (_) {}

    if (!loadedInitial) {
      startNewNotebook('ruled', 'a4', 2);
    }

    // 若运行于 pywebview 桌面容器且通过命令行打开了指定 PDF/.inknote，自动加载
    const checkStartupFile = async () => {
      if (window.pywebview && window.pywebview.api && window.pywebview.api.get_startup_file) {
        const res = await window.pywebview.api.get_startup_file();
        if (res && res.ok) {
          if (res.kind === 'pdf') {
            const bytes = window.PdfService.base64ToUint8(res.base64);
            await loadPdfBytesIntoWorkspace(bytes, res.name, res.path);
          } else {
            await loadNotebookFromJson(res.content, res.name, res.path);
          }
        }
      }
    };

    if (window.pywebview && window.pywebview.api) {
      await checkStartupFile();
    } else {
      window.addEventListener('pywebviewready', checkStartupFile, { once: true });
    }
  }

  // 暴露轻量调试测试接口（仅用于自动化端到端功能校验，不影响手写笔严格限制）
  window.__InkFlowApp = {
    getState: () => state,
    startNewNotebook,
    appendNewPageBelow,
    loadPdfBytesIntoWorkspace,
    handleExportPdf,
    serializeNotebookJson,
    loadNotebookFromJson,
    performUndo,
    performRedo,
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
