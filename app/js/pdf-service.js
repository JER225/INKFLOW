/**
 * pdf-service.js
 * 负责：
 * 1. 本地 PDF 加载与 PDF.js 高清自适应缩放渲染（双缓冲防闪烁）
 * 2. 使用 pdf-lib 将原 PDF 页面 + 新增空白笔记页 + 压感手写批注（含荧光笔正片叠底）导出为新矢量 PDF
 */
(function (global) {
  'use strict';

  // 配置本地离线打包的 PDF.js Worker
  if (global.pdfjsLib && global.pdfjsLib.GlobalWorkerOptions) {
    global.pdfjsLib.GlobalWorkerOptions.workerSrc = './vendor/pdf.worker.min.js';
  }

  function hexToRgb01(hex) {
    const clean = String(hex || '#1C1C1E').replace('#', '').trim();
    if (clean.length === 3) {
      return {
        r: parseInt(clean[0] + clean[0], 16) / 255,
        g: parseInt(clean[1] + clean[1], 16) / 255,
        b: parseInt(clean[2] + clean[2], 16) / 255,
      };
    }
    const num = parseInt(clean.slice(0, 6), 16);
    if (Number.isNaN(num)) return { r: 0.11, g: 0.11, b: 0.12 };
    return {
      r: ((num >> 16) & 255) / 255,
      g: ((num >> 8) & 255) / 255,
      b: (num & 255) / 255,
    };
  }

  function uint8ToBase64(bytes) {
    let binary = '';
    const chunkSize = 0x8000;
    for (let i = 0; i < bytes.length; i += chunkSize) {
      const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
      binary += String.fromCharCode.apply(null, slice);
    }
    return btoa(binary);
  }

  function base64ToUint8(b64) {
    const bin = atob(b64);
    const len = bin.length;
    const out = new Uint8Array(len);
    for (let i = 0; i < len; i++) {
      out[i] = bin.charCodeAt(i);
    }
    return out;
  }

  /**
   * 加载本地 PDF 二进制数据并返回文档句柄及每页原始逻辑尺寸（1x PDF Point）
   */
  async function loadPdfFromBytes(uint8Bytes) {
    if (!global.pdfjsLib) {
      throw new Error('PDF.js 核心库未加载');
    }
    // 拷贝一份独立字节用于后续保存或 pdf-lib 导出（避免 PDF.js Worker transfer detach ArrayBuffer）
    const preservedBytes = new Uint8Array(uint8Bytes.length);
    preservedBytes.set(uint8Bytes);

    const workerCopy = new Uint8Array(uint8Bytes.length);
    workerCopy.set(uint8Bytes);

    const loadingTask = global.pdfjsLib.getDocument({
      data: workerCopy,
      enableXfa: true,
    });
    const pdfDoc = await loadingTask.promise;
    const pageSpecs = [];

    for (let pageNum = 1; pageNum <= pdfDoc.numPages; pageNum++) {
      const page = await pdfDoc.getPage(pageNum);
      const viewport = page.getViewport({ scale: 1 });
      pageSpecs.push({
        pdfPageNumber: pageNum,
        width: viewport.width,
        height: viewport.height,
        rotation: viewport.rotation || 0,
      });
    }

    return {
      pdfDoc,
      preservedBytes,
      numPages: pdfDoc.numPages,
      pageSpecs,
    };
  }

  /**
   * 将指定 PDF 页高清渲染至目标 Canvas（支持离屏双缓冲无闪烁重绘）
   */
  async function renderPdfPageToCanvas(pdfDoc, pageNumber, targetCanvas, targetScale) {
    const page = await pdfDoc.getPage(pageNumber);
    // 限制单页最大像素尺寸，兼顾 4K 锐度与显存稳定
    const baseViewport = page.getViewport({ scale: 1 });
    const maxDim = Math.max(baseViewport.width, baseViewport.height);
    const safeScale = Math.min(targetScale, 3840 / Math.max(1, maxDim));

    const viewport = page.getViewport({ scale: safeScale });
    const pixelW = Math.max(1, Math.round(viewport.width));
    const pixelH = Math.max(1, Math.round(viewport.height));

    // 使用离屏缓冲绘制完成后一次性拷贝，避免缩放重绘白屏闪烁
    const offscreen = document.createElement('canvas');
    offscreen.width = pixelW;
    offscreen.height = pixelH;
    const offCtx = offscreen.getContext('2d', { alpha: false });
    offCtx.fillStyle = '#FFFFFF';
    offCtx.fillRect(0, 0, pixelW, pixelH);

    await page.render({
      canvasContext: offCtx,
      viewport,
      intent: 'display',
    }).promise;

    targetCanvas.width = pixelW;
    targetCanvas.height = pixelH;
    const dstCtx = targetCanvas.getContext('2d', { alpha: false });
    dstCtx.drawImage(offscreen, 0, 0);
    return safeScale;
  }

  /**
   * 计算从屏幕逻辑页面坐标 (u, v) [左上为原点] 到 pdf-lib drawSvgPath({x:0,y:0}) 空间的精确映射函数
   * 在 pdf-lib 中 drawSvgPath({x:0,y:0}) 内部执行 scale(1, -1)，因此传入 [pdfX, -pdfY] 即落点到精确 PDF 用户坐标 (pdfX, pdfY)
   */
  function createViewportToPdfSvgMapper(pdfPage) {
    const box = pdfPage.getCropBox ? pdfPage.getCropBox() : pdfPage.getMediaBox();
    const bx = box.x || 0;
    const by = box.y || 0;
    const bw = box.width;
    const bh = box.height;
    const rot = (((pdfPage.getRotation().angle || 0) % 360) + 360) % 360;

    return function mapPoint(u, v) {
      let pdfX, pdfY;
      if (rot === 90) {
        pdfX = bx + v;
        pdfY = by + u;
      } else if (rot === 180) {
        pdfX = bx + bw - u;
        pdfY = by + v;
      } else if (rot === 270) {
        pdfX = bx + bw - v;
        pdfY = by + bh - u;
      } else {
        pdfX = bx + u;
        pdfY = by + bh - v;
      }
      return [pdfX, -pdfY];
    };
  }

  /**
   * 导出带手写批注的全新矢量 PDF（返回 Uint8Array）
   * - 若包含源 PDF 页面，完整保留源 PDF 矢量文字、字体与图像
   * - 若包含新建/追加的空白笔记页，自动生成对应纸张底纹（纯白/横线/方格/点阵）
   * - 所有压感笔画与荧光高亮笔均以平滑闭合贝塞尔矢量路径写入，放大任意倍数依然锐利
   */
  async function exportAnnotatedPdf(pages, sourcePdfBytes) {
    const PDFLib = global.PDFLib;
    if (!PDFLib) {
      throw new Error('pdf-lib 库未加载');
    }

    const { PDFDocument, rgb, BlendMode } = PDFLib;
    const outDoc = await PDFDocument.create();
    let srcDoc = null;

    if (sourcePdfBytes && sourcePdfBytes.length > 0) {
      srcDoc = await PDFDocument.load(sourcePdfBytes, { ignoreEncryption: true });
    }

    for (let i = 0; i < pages.length; i++) {
      const pageModel = pages[i];
      let outPage = null;

      if (pageModel.type === 'pdf' && srcDoc && pageModel.pdfPageNumber >= 1) {
        const [copiedPage] = await outDoc.copyPages(srcDoc, [pageModel.pdfPageNumber - 1]);
        outPage = outDoc.addPage(copiedPage);
      } else {
        outPage = outDoc.addPage([pageModel.width, pageModel.height]);
        global.PaperTemplates.drawPaperToPdfPage(
          outPage,
          PDFLib,
          pageModel.width,
          pageModel.height,
          pageModel.paperStyle || 'blank'
        );
      }

      const strokes = pageModel.strokes || [];
      if (strokes.length === 0) continue;

      const mapper = createViewportToPdfSvgMapper(outPage);

      for (let s = 0; s < strokes.length; s++) {
        const stroke = strokes[s];
        const outline = global.InkGeometry.ensureStrokeOutline
          ? global.InkGeometry.ensureStrokeOutline(stroke)
          : stroke._outline;
        if (!outline || outline.length < 3) continue;

        const mappedSvg = global.InkGeometry.polygonToSmoothSvgPath(
          outline,
          mapper
        );
        if (!mappedSvg) continue;

        const c = hexToRgb01(stroke.color);
        const isHl = Boolean(stroke.isHighlighter);

        outPage.drawSvgPath(mappedSvg, {
          x: 0,
          y: 0,
          color: rgb(c.r, c.g, c.b),
          opacity: isHl ? 0.36 : 1.0,
          blendMode: isHl && BlendMode ? BlendMode.Multiply : undefined,
          borderWidth: 0,
        });
      }
    }

    return await outDoc.save();
  }

  global.PdfService = {
    uint8ToBase64,
    base64ToUint8,
    loadPdfFromBytes,
    renderPdfPageToCanvas,
    exportAnnotatedPdf,
  };
})(window);
