/**
 * paper-templates.js
 * 空白笔记纸张背景模板（同时支持 HTML5 Canvas 高分屏绘制与 pdf-lib 纯矢量导出）
 * 支持：blank（纯白）、ruled（横线）、grid（方格）、dotted（点阵）
 */
(function (global) {
  'use strict';

  const PAPER_SIZES = {
    a4: { width: 595.28, height: 841.89, label: 'A4 竖版' },
    tablet32: { width: 720, height: 960, label: '平板舒适版' },
    wide: { width: 841.89, height: 595.28, label: 'A4 横版' },
  };

  const PAPER_STYLES = {
    blank: { id: 'blank', name: '纯白' },
    ruled: { id: 'ruled', name: '横线' },
    grid: { id: 'grid', name: '方格' },
    dotted: { id: 'dotted', name: '点阵' },
  };

  /**
   * 在 HTML5 Canvas 上绘制纸张底纹（坐标系为页面逻辑尺寸 width x height）
   */
  function renderPaperCanvas(ctx, width, height, paperStyle, isDarkPaper) {
    // 纸张底色
    const bgColor = isDarkPaper ? '#1C1E24' : '#FFFFFF';
    ctx.save();
    ctx.fillStyle = bgColor;
    ctx.fillRect(0, 0, width, height);

    if (!paperStyle || paperStyle === 'blank') {
      ctx.restore();
      return;
    }

    const lineColor = isDarkPaper ? 'rgba(165, 180, 205, 0.16)' : 'rgba(100, 128, 168, 0.22)';
    const accentMarginColor = isDarkPaper ? 'rgba(235, 110, 120, 0.22)' : 'rgba(226, 108, 118, 0.28)';
    const dotColor = isDarkPaper ? 'rgba(175, 190, 215, 0.30)' : 'rgba(110, 130, 162, 0.36)';

    if (paperStyle === 'ruled') {
      const topMargin = 64;
      const bottomMargin = 42;
      const spacing = 28;

      ctx.strokeStyle = lineColor;
      ctx.lineWidth = 0.85;
      ctx.beginPath();
      for (let y = topMargin; y <= height - bottomMargin; y += spacing) {
        const py = Math.round(y) + 0.5;
        ctx.moveTo(32, py);
        ctx.lineTo(width - 32, py);
      }
      ctx.stroke();

      // 左侧康奈尔/笔记竖向淡红边线
      ctx.strokeStyle = accentMarginColor;
      ctx.lineWidth = 0.9;
      ctx.beginPath();
      ctx.moveTo(68.5, 28);
      ctx.lineTo(68.5, height - 28);
      ctx.stroke();
    } else if (paperStyle === 'grid') {
      const step = 22;
      const pad = 26;
      ctx.strokeStyle = lineColor;
      ctx.lineWidth = 0.75;
      ctx.beginPath();
      for (let x = pad; x <= width - pad + 0.5; x += step) {
        const px = Math.round(x) + 0.5;
        ctx.moveTo(px, pad);
        ctx.lineTo(px, height - pad);
      }
      for (let y = pad; y <= height - pad + 0.5; y += step) {
        const py = Math.round(y) + 0.5;
        ctx.moveTo(pad, py);
        ctx.lineTo(width - pad, py);
      }
      ctx.stroke();
    } else if (paperStyle === 'dotted') {
      const step = 22;
      const pad = 32;
      const radius = 1.15;
      ctx.fillStyle = dotColor;
      for (let y = pad; y <= height - pad + 0.5; y += step) {
        for (let x = pad; x <= width - pad + 0.5; x += step) {
          ctx.beginPath();
          ctx.arc(x, y, radius, 0, Math.PI * 2);
          ctx.fill();
        }
      }
    }

    ctx.restore();
  }

  /**
   * 在 pdf-lib 页面上绘制纯矢量纸张底纹（导出 PDF 时始终采用标准白底清晰打印配色）
   */
  function drawPaperToPdfPage(pdfPage, PDFLib, width, height, paperStyle) {
    const { rgb } = PDFLib;
    // 白纸底色
    pdfPage.drawRectangle({
      x: 0,
      y: 0,
      width,
      height,
      color: rgb(1, 1, 1),
    });

    if (!paperStyle || paperStyle === 'blank') return;

    const lineRgb = rgb(0.76, 0.82, 0.90);
    const marginRgb = rgb(0.92, 0.68, 0.70);
    const dotRgb = rgb(0.68, 0.73, 0.82);

    if (paperStyle === 'ruled') {
      const topMargin = 64;
      const bottomMargin = 42;
      const spacing = 28;
      for (let yTop = topMargin; yTop <= height - bottomMargin; yTop += spacing) {
        const pdfY = height - yTop;
        pdfPage.drawLine({
          start: { x: 32, y: pdfY },
          end: { x: width - 32, y: pdfY },
          thickness: 0.65,
          color: lineRgb,
          opacity: 0.75,
        });
      }
      pdfPage.drawLine({
        start: { x: 68.5, y: 28 },
        end: { x: 68.5, y: height - 28 },
        thickness: 0.75,
        color: marginRgb,
        opacity: 0.75,
      });
    } else if (paperStyle === 'grid') {
      const step = 22;
      const pad = 26;
      for (let x = pad; x <= width - pad + 0.5; x += step) {
        pdfPage.drawLine({
          start: { x, y: pad },
          end: { x, y: height - pad },
          thickness: 0.55,
          color: lineRgb,
          opacity: 0.7,
        });
      }
      for (let yTop = pad; yTop <= height - pad + 0.5; yTop += step) {
        const pdfY = height - yTop;
        pdfPage.drawLine({
          start: { x: pad, y: pdfY },
          end: { x: width - pad, y: pdfY },
          thickness: 0.55,
          color: lineRgb,
          opacity: 0.7,
        });
      }
    } else if (paperStyle === 'dotted') {
      const step = 22;
      const pad = 32;
      for (let yTop = pad; yTop <= height - pad + 0.5; yTop += step) {
        const pdfY = height - yTop;
        for (let x = pad; x <= width - pad + 0.5; x += step) {
          pdfPage.drawCircle({
            x,
            y: pdfY,
            size: 1.05,
            color: dotRgb,
            opacity: 0.85,
          });
        }
      }
    }
  }

  global.PaperTemplates = {
    PAPER_SIZES,
    PAPER_STYLES,
    renderPaperCanvas,
    drawPaperToPdfPage,
  };
})(window);
