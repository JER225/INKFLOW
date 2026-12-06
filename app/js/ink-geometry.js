/**
 * ink-geometry.js
 * 主动式手写笔低延迟几何核心：
 * 1. 压感曲线映射与 EMA 平滑滤波
 * 2. 二阶贝塞尔曲线中点拟合（消除折线锯齿）
 * 3. 变宽笔画闭合矢量轮廓生成（同时用于 Canvas Path2D 与 pdf-lib 矢量导出）
 * 4. 整笔擦除（Whole-Stroke Eraser）线段级空间碰撞检测（高速划过不漏擦）
 */
(function (global) {
  'use strict';

  const f2 = (n) => Number(n).toFixed(2);

  /**
   * 将硬件压感 [0..1] 转换为自然笔触宽度倍率
   */
  function mapPressureFactor(pressure, isHighlighter) {
    const p = Number.isFinite(pressure) && pressure > 0 ? Math.min(1, Math.max(0.02, pressure)) : 0.5;
    if (isHighlighter) {
      // 荧光高亮笔保持平稳宽扁笔锋，仅轻微随力度浮动
      return 0.88 + 0.22 * p;
    }
    // 钢笔/中性笔：轻触纤细（~0.38x），重按饱满（~1.28x）
    return 0.36 + 0.92 * Math.pow(p, 0.76);
  }

  /**
   * 对原始采样点做去噪与压感平滑，并生成二阶贝塞尔加密平滑脊线
   */
  function smoothSpinePoints(rawPoints, baseWidth, isHighlighter) {
    const n = rawPoints.length;
    if (n === 0) return [];
    if (n === 1) {
      const pt = rawPoints[0];
      const r = (baseWidth * mapPressureFactor(pt.p, isHighlighter)) * 0.5;
      return [{ x: pt.x, y: pt.y, r: Math.max(0.45, r) }];
    }

    // 1. 过滤极近抖动点 + EMA 平滑压感
    const filtered = [];
    let smoothP = rawPoints[0].p > 0 ? rawPoints[0].p : 0.5;
    filtered.push({
      x: rawPoints[0].x,
      y: rawPoints[0].y,
      p: smoothP,
    });

    for (let i = 1; i < n; i++) {
      const cur = rawPoints[i];
      const prev = filtered[filtered.length - 1];
      const dx = cur.x - prev.x;
      const dy = cur.y - prev.y;
      const distSq = dx * dx + dy * dy;
      const rawP = cur.p > 0 ? cur.p : smoothP;
      smoothP = smoothP * 0.42 + rawP * 0.58;

      if (distSq >= 0.16 || i === n - 1) {
        filtered.push({
          x: cur.x,
          y: cur.y,
          p: smoothP,
        });
      }
    }

    if (filtered.length === 1) {
      const pt = filtered[0];
      const r = (baseWidth * mapPressureFactor(pt.p, isHighlighter)) * 0.5;
      return [{ x: pt.x, y: pt.y, r: Math.max(0.45, r) }];
    }

    if (filtered.length === 2) {
      const a = filtered[0];
      const b = filtered[1];
      const dist = Math.hypot(b.x - a.x, b.y - a.y);
      const steps = Math.max(2, Math.min(10, Math.ceil(dist / 2.0)));
      const out = [];
      for (let s = 0; s <= steps; s++) {
        const t = s / steps;
        const p = a.p + (b.p - a.p) * t;
        const r = (baseWidth * mapPressureFactor(p, isHighlighter)) * 0.5;
        out.push({
          x: a.x + (b.x - a.x) * t,
          y: a.y + (b.y - a.y) * t,
          r: Math.max(0.45, r),
        });
      }
      return out;
    }

    // 2. 二阶贝塞尔中点插值（Midpoint Quadratic Bezier Fitting）
    const spine = [];
    const pushNode = (x, y, p) => {
      const r = Math.max(0.42, (baseWidth * mapPressureFactor(p, isHighlighter)) * 0.5);
      if (spine.length > 0) {
        const last = spine[spine.length - 1];
        if ((x - last.x) * (x - last.x) + (y - last.y) * (y - last.y) < 0.09) {
          last.r = (last.r + r) * 0.5;
          return;
        }
      }
      spine.push({ x, y, r });
    };

    // 起点到第一个中点
    const p0 = filtered[0];
    const p1 = filtered[1];
    const mid01X = (p0.x + p1.x) * 0.5;
    const mid01Y = (p0.y + p1.y) * 0.5;
    const mid01P = (p0.p + p1.p) * 0.5;
    pushNode(p0.x, p0.y, p0.p);
    pushNode((p0.x + mid01X) * 0.5, (p0.y + mid01Y) * 0.5, (p0.p + mid01P) * 0.5);

    // 中间各段二阶贝塞尔平滑细分
    for (let i = 1; i < filtered.length - 1; i++) {
      const prev = filtered[i - 1];
      const ctrl = filtered[i];
      const next = filtered[i + 1];

      const startX = (prev.x + ctrl.x) * 0.5;
      const startY = (prev.y + ctrl.y) * 0.5;
      const startP = (prev.p + ctrl.p) * 0.5;

      const endX = (ctrl.x + next.x) * 0.5;
      const endY = (ctrl.y + next.y) * 0.5;
      const endP = (ctrl.p + next.p) * 0.5;

      const approxLen =
        Math.hypot(ctrl.x - startX, ctrl.y - startY) +
        Math.hypot(endX - ctrl.x, endY - ctrl.y);
      const steps = Math.max(2, Math.min(12, Math.ceil(approxLen / 1.8)));

      for (let s = 0; s <= steps; s++) {
        const t = s / steps;
        const inv = 1 - t;
        const bx = inv * inv * startX + 2 * inv * t * ctrl.x + t * t * endX;
        const by = inv * inv * startY + 2 * inv * t * ctrl.y + t * t * endY;
        const bp = inv * inv * startP + 2 * inv * t * ctrl.p + t * t * endP;
        pushNode(bx, by, bp);
      }
    }

    // 最后一个中点到终点
    const lastPrev = filtered[filtered.length - 2];
    const lastPt = filtered[filtered.length - 1];
    const lastMidX = (lastPrev.x + lastPt.x) * 0.5;
    const lastMidY = (lastPrev.y + lastPt.y) * 0.5;
    const lastMidP = (lastPrev.p + lastPt.p) * 0.5;
    pushNode((lastMidX + lastPt.x) * 0.5, (lastMidY + lastPt.y) * 0.5, (lastMidP + lastPt.p) * 0.5);
    pushNode(lastPt.x, lastPt.y, lastPt.p);

    return spine;
  }

  /**
   * 由平滑脊线生成闭合圆头变宽轮廓点列（仅使用 M/Q/L/Z，兼容 Path2D 与 pdf-lib）
   */
  function buildOutlinePolygon(spine) {
    const m = spine.length;
    if (m === 0) return [];

    // 单点圆点
    if (m === 1) {
      const c = spine[0];
      const ring = [];
      const segs = 14;
      for (let i = 0; i < segs; i++) {
        const ang = (i / segs) * Math.PI * 2;
        ring.push({
          x: c.x + Math.cos(ang) * c.r,
          y: c.y + Math.sin(ang) * c.r,
        });
      }
      return ring;
    }

    const left = [];
    const right = [];
    let lastNx = 0;
    let lastNy = -1;

    for (let i = 0; i < m; i++) {
      let tx, ty;
      if (i === 0) {
        tx = spine[1].x - spine[0].x;
        ty = spine[1].y - spine[0].y;
      } else if (i === m - 1) {
        tx = spine[m - 1].x - spine[m - 2].x;
        ty = spine[m - 1].y - spine[m - 2].y;
      } else {
        tx = spine[i + 1].x - spine[i - 1].x;
        ty = spine[i + 1].y - spine[i - 1].y;
      }

      const len = Math.hypot(tx, ty);
      let nx = lastNx;
      let ny = lastNy;
      if (len > 1e-4) {
        nx = -ty / len;
        ny = tx / len;
        lastNx = nx;
        lastNy = ny;
      }

      const pt = spine[i];
      left.push({ x: pt.x + nx * pt.r, y: pt.y + ny * pt.r });
      right.push({ x: pt.x - nx * pt.r, y: pt.y - ny * pt.r });
    }

    const outline = [];

    // 起点半圆帽（从 right[0] 绕过笔尖背面到 left[0]）
    const start = spine[0];
    const startAngle = Math.atan2(right[0].y - start.y, right[0].x - start.x);
    const capSteps = 6;
    for (let s = 0; s <= capSteps; s++) {
      const ang = startAngle + (s / capSteps) * Math.PI;
      outline.push({
        x: start.x + Math.cos(ang) * start.r,
        y: start.y + Math.sin(ang) * start.r,
      });
    }

    // 左侧边缘向前推进
    for (let i = 1; i < m; i++) {
      outline.push(left[i]);
    }

    // 终点半圆帽（从 left[m-1] 绕过笔锋前缘到 right[m-1]）
    const end = spine[m - 1];
    const endAngle = Math.atan2(left[m - 1].y - end.y, left[m - 1].x - end.x);
    for (let s = 1; s < capSteps; s++) {
      const ang = endAngle + (s / capSteps) * Math.PI;
      outline.push({
        x: end.x + Math.cos(ang) * end.r,
        y: end.y + Math.sin(ang) * end.r,
      });
    }

    // 右侧边缘反向闭合
    for (let i = m - 1; i >= 1; i--) {
      outline.push(right[i]);
    }

    return outline;
  }

  /**
   * 将轮廓点列转为平滑二阶贝塞尔闭合 SVG Path 字符串
   * 可选 transformFn(x, y) => [tx, ty] 用于旋转/裁剪框 PDF 空间精准映射
   */
  function polygonToSmoothSvgPath(outline, transformFn) {
    const len = outline.length;
    if (len < 3) return '';

    const mapPt = transformFn
      ? (p) => transformFn(p.x, p.y)
      : (p) => [p.x, p.y];

    const pts = outline.map(mapPt);
    const mid0X = (pts[len - 1][0] + pts[0][0]) * 0.5;
    const mid0Y = (pts[len - 1][1] + pts[0][1]) * 0.5;

    const parts = [`M ${f2(mid0X)} ${f2(mid0Y)}`];
    for (let i = 0; i < len; i++) {
      const curr = pts[i];
      const next = pts[(i + 1) % len];
      const mx = (curr[0] + next[0]) * 0.5;
      const my = (curr[1] + next[1]) * 0.5;
      parts.push(`Q ${f2(curr[0])} ${f2(curr[1])} ${f2(mx)} ${f2(my)}`);
    }
    parts.push('Z');
    return parts.join(' ');
  }

  /**
   * 为一条 stroke 构建运行态几何缓存（spine、bbox、svgPath、Path2D）
   */
  function compileStrokeGeometry(stroke) {
    const spine = smoothSpinePoints(
      stroke.points || [],
      stroke.width || 3.5,
      Boolean(stroke.isHighlighter)
    );
    const outline = buildOutlinePolygon(spine);
    const svgPath = polygonToSmoothSvgPath(outline, null);

    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (let i = 0; i < spine.length; i++) {
      const s = spine[i];
      if (s.x - s.r < minX) minX = s.x - s.r;
      if (s.y - s.r < minY) minY = s.y - s.r;
      if (s.x + s.r > maxX) maxX = s.x + s.r;
      if (s.y + s.r > maxY) maxY = s.y + s.r;
    }
    if (!Number.isFinite(minX)) {
      minX = minY = maxX = maxY = 0;
    }

    stroke._spine = spine;
    stroke._outline = outline;
    stroke._svgPath = svgPath;
    stroke._path2d = svgPath && typeof Path2D !== 'undefined' ? new Path2D(svgPath) : null;
    stroke._bbox = { minX, minY, maxX, maxY };
    return stroke;
  }

  /**
   * 点到线段最短距离平方
   */
  function pointToSegmentDistSq(px, py, ax, ay, bx, by) {
    const vx = bx - ax;
    const vy = by - ay;
    const wx = px - ax;
    const wy = py - ay;
    const lenSq = vx * vx + vy * vy;
    if (lenSq <= 1e-6) {
      return wx * wx + wy * wy;
    }
    let t = (wx * vx + wy * vy) / lenSq;
    if (t < 0) t = 0;
    else if (t > 1) t = 1;
    const dx = px - (ax + t * vx);
    const dy = py - (ay + t * vy);
    return dx * dx + dy * dy;
  }

  /**
   * 两线段 (A1-A2) 与 (B1-B2) 之间的最短距离平方
   */
  function segmentToSegmentDistSq(a1x, a1y, a2x, a2y, b1x, b1y, b2x, b2y) {
    // 判断是否直接相交
    const ccw = (p1x, p1y, p2x, p2y, p3x, p3y) =>
      (p3y - p1y) * (p2x - p1x) > (p2y - p1y) * (p3x - p1x);
    if (
      ccw(a1x, a1y, b1x, b1y, b2x, b2y) !== ccw(a2x, a2y, b1x, b1y, b2x, b2y) &&
      ccw(a1x, a1y, a2x, a2y, b1x, b1y) !== ccw(a1x, a1y, a2x, a2y, b2x, b2y)
    ) {
      return 0;
    }

    return Math.min(
      pointToSegmentDistSq(a1x, a1y, b1x, b1y, b2x, b2y),
      pointToSegmentDistSq(a2x, a2y, b1x, b1y, b2x, b2y),
      pointToSegmentDistSq(b1x, b1y, a1x, a1y, a2x, a2y),
      pointToSegmentDistSq(b2x, b2y, a1x, a1y, a2x, a2y)
    );
  }

  /**
   * 整笔擦除碰撞检测：橡皮擦移动轨迹线段 (x1,y1)->(x2,y2) 是否擦碰到目标笔画
   */
  function hitTestStrokeSegment(stroke, x1, y1, x2, y2, eraserRadius) {
    if (!stroke._spine || !stroke._bbox) {
      compileStrokeGeometry(stroke);
    }
    const bbox = stroke._bbox;
    const sweepMinX = Math.min(x1, x2) - eraserRadius;
    const sweepMaxX = Math.max(x1, x2) + eraserRadius;
    const sweepMinY = Math.min(y1, y2) - eraserRadius;
    const sweepMaxY = Math.max(y1, y2) + eraserRadius;

    if (
      sweepMaxX < bbox.minX ||
      sweepMinX > bbox.maxX ||
      sweepMaxY < bbox.minY ||
      sweepMinY > bbox.maxY
    ) {
      return false;
    }

    const spine = stroke._spine;
    if (spine.length === 0) return false;
    if (spine.length === 1) {
      const c = spine[0];
      const thresh = c.r + eraserRadius;
      return pointToSegmentDistSq(c.x, c.y, x1, y1, x2, y2) <= thresh * thresh;
    }

    for (let i = 0; i < spine.length - 1; i++) {
      const a = spine[i];
      const b = spine[i + 1];
      const thresh = Math.max(a.r, b.r) + eraserRadius;
      if (
        segmentToSegmentDistSq(x1, y1, x2, y2, a.x, a.y, b.x, b.y) <=
        thresh * thresh
      ) {
        return true;
      }
    }
    return false;
  }

  global.InkGeometry = {
    mapPressureFactor,
    smoothSpinePoints,
    buildOutlinePolygon,
    polygonToSmoothSvgPath,
    compileStrokeGeometry,
    hitTestStrokeSegment,
  };
})(window);
