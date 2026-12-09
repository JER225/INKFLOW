/**
 * ink-geometry.js (v3 — 精准跟手墨水引擎)
 *
 * v3 相对 v2 的关键修正：
 * 1. 1€ 滤波参数重调：v2 的速度估计截止频率仅 1Hz（时间常数 ~160ms），导致每笔起笔与转折处
 *    滤波过重、墨迹拖后并切圆转角。v3 改为 minCutoff 10Hz / beta 0.4 / dCutoff 8Hz，
 *    慢速时仍能吸收数字化仪微抖，但滞后距离降到亚像素级。
 * 2. 笔画数据只存“滤波后的控制点”（x, y, p, v），实时湿墨水、抬笔落墨、重新打开、导出 PDF
 *    使用完全相同的几何，不再出现“抬笔后笔画轻微跳动/变形”。
 * 3. 取消向前延伸的出锋：笔画严格终止于真实抬笔位置，只在末端收细半径。
 * 4. 自带速度外推笔尖预测（pointerrawupdate 下浏览器不提供 getPredictedEvents）。
 */
(function (global) {
  'use strict';

  const f2 = (n) => Number(n).toFixed(2);

  const FILTER_PRESETS = {
    // v2 旧参数（仅用于兼容旧笔记文件的几何重建，以及基准对比）
    legacy: { minCutoff: 3.5, beta: 0.068, dCutoff: 1.0 },
    legacyHighlighter: { minCutoff: 2.6, beta: 0.045, dCutoff: 1.0 },
    // v3 新参数
    pen: { minCutoff: 10.0, beta: 0.4, dCutoff: 8.0 },
    highlighter: { minCutoff: 7.0, beta: 0.3, dCutoff: 8.0 },
  };

  const PREDICT_LOOKAHEAD_MS = 10; // 预测前视时长（约一帧显示管线延迟）
  const PREDICT_MAX_PT = 4.0; // 预测最大外推距离（页面逻辑 pt），防止急停/急转飞线
  const KNOT_MIN_DIST = 0.2; // 小于该距离的新点视为驻留，只更新压感

  /* =========================================================================
   * 1. One-Euro (1€) 速度自适应滤波器
   * ========================================================================= */
  function alphaFactor(cutoffHz, dtSec) {
    const tau = 1.0 / (2.0 * Math.PI * cutoffHz);
    return 1.0 / (1.0 + tau / dtSec);
  }

  class OneEuroFilter2D {
    constructor(params) {
      this.minCutoff = params.minCutoff;
      this.beta = params.beta;
      this.dCutoff = params.dCutoff;
      this.x = 0;
      this.y = 0;
      this.dx = 0;
      this.dy = 0;
      this.lastTimeSec = null;
      this.speed = 0;
    }

    filter(x, y, timeMs) {
      const tSec = (Number.isFinite(timeMs) ? timeMs : performance.now()) * 0.001;
      if (this.lastTimeSec === null) {
        this.lastTimeSec = tSec;
        this.x = x;
        this.y = y;
        return { x, y, speed: 0 };
      }

      let dt = tSec - this.lastTimeSec;
      if (dt <= 0.0005) dt = 0.004; // 同一时间戳的合并事件按 ~240Hz 处理
      else if (dt > 0.05) dt = 0.05;
      this.lastTimeSec = tSec;

      const rawDx = (x - this.x) / dt;
      const rawDy = (y - this.y) / dt;
      const aD = alphaFactor(this.dCutoff, dt);
      this.dx = aD * rawDx + (1 - aD) * this.dx;
      this.dy = aD * rawDy + (1 - aD) * this.dy;
      this.speed = Math.hypot(this.dx, this.dy);

      const cutoff = this.minCutoff + this.beta * this.speed;
      const a = alphaFactor(cutoff, dt);
      this.x = a * x + (1 - a) * this.x;
      this.y = a * y + (1 - a) * this.y;
      return { x: this.x, y: this.y, speed: this.speed };
    }
  }

  /* =========================================================================
   * 2. 线宽：压感 + 笔速（确定性函数，实时与离线共用）
   * ========================================================================= */
  function mapPressureFactor(pressure, isHighlighter, speedPtPerSec = 0) {
    const p = Number.isFinite(pressure) && pressure > 0 ? Math.min(1, Math.max(0.02, pressure)) : 0.5;
    if (isHighlighter) {
      return 0.9 + 0.18 * p;
    }
    const pFactor = 0.38 + 0.88 * Math.pow(p, 0.72);
    const vNorm = Math.min(1, Math.max(0, (speedPtPerSec - 90) / 600));
    return pFactor * (1.0 - 0.15 * vNorm);
  }

  function knotRadius(baseWidth, isHighlighter, p, v, distFromStart) {
    let r = baseWidth * mapPressureFactor(p, isHighlighter, v) * 0.5;
    // 入笔前 3pt 轻微收细，防止触屏瞬间起墨团
    if (!isHighlighter && distFromStart < 3.0) {
      r *= 0.82 + 0.18 * Math.min(1, distFromStart / 3.0);
    }
    return Math.max(0.35, r);
  }

  /**
   * 末端收锋：仅在轻压抬笔挥出（p 较低且速度较高）时收细末端半径，保留重按顿笔（高 p）的饱满收笔，且绝不越界延伸长度
   */
  function applyEndTaper(knots, isHighlighter) {
    const n = knots.length;
    if (isHighlighter || n < 3) return;
    const lastK = knots[n - 1];
    const tailV = lastK.v || 0;
    const tailP = Number.isFinite(lastK.p) ? lastK.p : 0.5;
    const pRelease = 1 - Math.min(1, Math.max(0, (tailP - 0.22) / 0.36));
    const t = Math.min(1, Math.max(0, (tailV - 150) / 500)) * pRelease;
    if (t <= 0.01) return;
    const factors = [0.42, 0.64, 0.84];
    for (let i = 0; i < factors.length && n - 1 - i >= 1; i++) {
      const k = knots[n - 1 - i];
      k.r = Math.max(0.3, k.r * (1 - t * (1 - factors[i])));
    }
  }

  /* =========================================================================
   * 3. 向心 Catmull-Rom 样条段插值（P1 -> P2），曲线严格穿过每个控制点
   * ========================================================================= */
  function evalCentripetalSegment(p0, p1, p2, p3, includeStart) {
    const chord = Math.hypot(p2.x - p1.x, p2.y - p1.y);
    if (chord < 0.05) {
      return includeStart ? [{ x: p1.x, y: p1.y, r: p1.r }, { x: p2.x, y: p2.y, r: p2.r }] : [{ x: p2.x, y: p2.y, r: p2.r }];
    }

    const knotDist = (a, b) => Math.pow(Math.max(0.25, Math.hypot(b.x - a.x, b.y - a.y)), 0.5);
    const t0 = 0;
    const t1 = t0 + knotDist(p0, p1);
    const t2 = t1 + knotDist(p1, p2);
    const t3 = t2 + knotDist(p2, p3);

    const steps = Math.max(2, Math.min(16, Math.ceil(chord / 1.0)));
    const out = [];

    for (let s = includeStart ? 0 : 1; s <= steps; s++) {
      const u = s / steps;
      const t = t1 + (t2 - t1) * u;

      const a1x = ((t1 - t) / (t1 - t0)) * p0.x + ((t - t0) / (t1 - t0)) * p1.x;
      const a1y = ((t1 - t) / (t1 - t0)) * p0.y + ((t - t0) / (t1 - t0)) * p1.y;
      const a2x = ((t2 - t) / (t2 - t1)) * p1.x + ((t - t1) / (t2 - t1)) * p2.x;
      const a2y = ((t2 - t) / (t2 - t1)) * p1.y + ((t - t1) / (t2 - t1)) * p2.y;
      const a3x = ((t3 - t) / (t3 - t2)) * p2.x + ((t - t2) / (t3 - t2)) * p3.x;
      const a3y = ((t3 - t) / (t3 - t2)) * p2.y + ((t - t2) / (t3 - t2)) * p3.y;

      const b1x = ((t2 - t) / (t2 - t0)) * a1x + ((t - t0) / (t2 - t0)) * a2x;
      const b1y = ((t2 - t) / (t2 - t0)) * a1y + ((t - t0) / (t2 - t0)) * a2y;
      const b2x = ((t3 - t) / (t3 - t1)) * a2x + ((t - t1) / (t3 - t1)) * a3x;
      const b2y = ((t3 - t) / (t3 - t1)) * a2y + ((t - t1) / (t3 - t1)) * a3y;

      const cx = ((t2 - t) / (t2 - t1)) * b1x + ((t - t1) / (t2 - t1)) * b2x;
      const cy = ((t2 - t) / (t2 - t1)) * b1y + ((t - t1) / (t2 - t1)) * b2y;

      const su = u * u * (3 - 2 * u);
      out.push({ x: cx, y: cy, r: Math.max(0.3, p1.r + (p2.r - p1.r) * su) });
    }
    return out;
  }

  function phantom(a, b) {
    return { x: 2 * b.x - a.x, y: 2 * b.y - a.y, r: b.r };
  }

  function buildSpineFromKnots(knots) {
    const n = knots.length;
    if (n === 0) return [];
    if (n === 1) return [{ x: knots[0].x, y: knots[0].y, r: knots[0].r }];
    const spine = [];
    for (let i = 0; i < n - 1; i++) {
      const p0 = i === 0 ? phantom(knots[1], knots[0]) : knots[i - 1];
      const p3 = i + 2 < n ? knots[i + 2] : phantom(knots[i], knots[i + 1]);
      const seg = evalCentripetalSegment(p0, knots[i], knots[i + 1], p3, spine.length === 0);
      for (let s = 0; s < seg.length; s++) spine.push(seg[s]);
    }
    return spine;
  }

  /* =========================================================================
   * 4. 变半径外公切线胶囊体绘制
   * ========================================================================= */
  function drawVariableCapsule(ctx, x1, y1, r1, x2, y2, r2) {
    const dx = x2 - x1;
    const dy = y2 - y1;
    const d = Math.hypot(dx, dy);

    if (d <= Math.abs(r1 - r2) + 1e-3) {
      const big = r1 >= r2;
      ctx.beginPath();
      ctx.arc(big ? x1 : x2, big ? y1 : y2, Math.max(r1, r2), 0, Math.PI * 2);
      ctx.fill();
      return;
    }

    const theta = Math.acos(Math.max(-1, Math.min(1, (r1 - r2) / d)));
    const base = Math.atan2(dy, dx);
    ctx.beginPath();
    ctx.arc(x1, y1, r1, base + theta, base - theta, false);
    ctx.arc(x2, y2, r2, base - theta, base + theta, false);
    ctx.closePath();
    ctx.fill();
  }

  function renderSpineSegmentCapsules(ctx, nodes, scaleX, scaleY, color) {
    if (!nodes || nodes.length === 0) return;
    ctx.save();
    ctx.fillStyle = color || '#1C1C1E';
    const s = (scaleX + scaleY) * 0.5;
    if (nodes.length === 1) {
      const c = nodes[0];
      ctx.beginPath();
      ctx.arc(c.x * scaleX, c.y * scaleY, Math.max(0.5, c.r * s), 0, Math.PI * 2);
      ctx.fill();
    } else {
      for (let i = 0; i < nodes.length - 1; i++) {
        const a = nodes[i];
        const b = nodes[i + 1];
        drawVariableCapsule(
          ctx,
          a.x * scaleX, a.y * scaleY, Math.max(0.4, a.r * s),
          b.x * scaleX, b.y * scaleY, Math.max(0.4, b.r * s)
        );
      }
    }
    ctx.restore();
  }

  /* =========================================================================
   * 5. 流式笔画构建器
   * ========================================================================= */
  class StrokeStreamBuilder {
    constructor(stroke, filterParams) {
      this.stroke = stroke;
      this.stroke.fmt = 3;
      this.baseWidth = stroke.width || 4.0;
      this.isHighlighter = Boolean(stroke.isHighlighter);
      this.filter = new OneEuroFilter2D(
        filterParams || (this.isHighlighter ? FILTER_PRESETS.highlighter : FILTER_PRESETS.pen)
      );
      this.smoothP = 0.5;
      this.hasP = false;
      this.totalLen = 0;
      this.knots = [];
      this.committedSpine = [];
      this.committedKnotIndex = 0;
      this.lastRaw = null;
    }

    /**
     * 推入一个采样点，返回本次新定型的脊线节点（首个节点为衔接点，便于连续绘制）
     */
    pushSample(rawX, rawY, rawPressure, timeMs) {
      this.lastRaw = { x: rawX, y: rawY };
      const pIn = Number.isFinite(rawPressure) && rawPressure > 0 ? rawPressure : this.hasP ? this.smoothP : 0.5;
      this.smoothP = this.hasP ? this.smoothP * 0.3 + pIn * 0.7 : pIn;
      this.hasP = true;

      const f = this.filter.filter(rawX, rawY, timeMs);
      const n0 = this.knots.length;

      if (n0 > 0) {
        const last = this.knots[n0 - 1];
        const d = Math.hypot(f.x - last.x, f.y - last.y);
        if (d < KNOT_MIN_DIST) {
          last.p = this.smoothP;
          last.v = f.speed;
          last.r = knotRadius(this.baseWidth, this.isHighlighter, last.p, last.v, last.dist);
          return [];
        }
        this.totalLen += d;
      }

      const knot = {
        x: f.x,
        y: f.y,
        p: this.smoothP,
        v: f.speed,
        dist: this.totalLen,
        r: knotRadius(this.baseWidth, this.isHighlighter, this.smoothP, f.speed, this.totalLen),
      };
      this.knots.push(knot);

      const n = this.knots.length;
      if (n < 3 || this.committedKnotIndex > n - 3) return [];

      const added = [];
      if (this.committedSpine.length > 0) {
        added.push(this.committedSpine[this.committedSpine.length - 1]);
      }
      while (this.committedKnotIndex <= n - 3) {
        const i = this.committedKnotIndex;
        const K = this.knots;
        const p0 = i === 0 ? phantom(K[1], K[0]) : K[i - 1];
        const seg = evalCentripetalSegment(p0, K[i], K[i + 1], K[i + 2], this.committedSpine.length === 0);
        for (let s = 0; s < seg.length; s++) {
          this.committedSpine.push(seg[s]);
          added.push(seg[s]);
        }
        this.committedKnotIndex++;
      }
      return added;
    }

    /**
     * 基于滤波速度的笔尖外推预测（逻辑坐标）
     */
    ownPrediction() {
      const n = this.knots.length;
      if (n < 3) return null;
      const sp = this.filter.speed;
      if (sp < 30) return null;
      const L = PREDICT_LOOKAHEAD_MS * 0.001;
      let ox = this.filter.dx * L;
      let oy = this.filter.dy * L;
      const len = Math.hypot(ox, oy);
      if (len > PREDICT_MAX_PT) {
        ox *= PREDICT_MAX_PT / len;
        oy *= PREDICT_MAX_PT / len;
      }
      const last = this.knots[n - 1];
      return [{ x: last.x + ox, y: last.y + oy }];
    }

    /**
     * 未定型的笔尖尾段（+ 预测点），仅用于湿墨水实时显示，每次刷新都会被替换
     */
    buildActiveTipNodes(predictedLogicalPts) {
      const K = this.knots;
      const n = K.length;
      if (n === 0) return [];

      const startCtx = Math.max(0, this.committedKnotIndex - 1);
      const chain = K.slice(startCtx);
      const offset = this.committedKnotIndex - startCtx;
      const last = K[n - 1];

      const preds = predictedLogicalPts && predictedLogicalPts.length > 0 ? predictedLogicalPts : this.ownPrediction();
      if (preds) {
        let px = last.x;
        let py = last.y;
        for (let i = 0; i < Math.min(2, preds.length); i++) {
          let ox = preds[i].x - px;
          let oy = preds[i].y - py;
          const d = Math.hypot(ox, oy);
          if (d < 0.3) continue;
          if (d > PREDICT_MAX_PT) {
            ox *= PREDICT_MAX_PT / d;
            oy *= PREDICT_MAX_PT / d;
          }
          px += ox;
          py += oy;
          chain.push({ x: px, y: py, r: last.r * 0.9 });
        }
      }

      if (chain.length - offset < 2) {
        return [{ x: last.x, y: last.y, r: last.r }];
      }

      const out = [];
      for (let i = offset; i < chain.length - 1; i++) {
        const p0 = i === 0 ? phantom(chain[1], chain[0]) : chain[i - 1];
        const p3 = i + 2 < chain.length ? chain[i + 2] : phantom(chain[i], chain[i + 1]);
        const seg = evalCentripetalSegment(p0, chain[i], chain[i + 1], p3, out.length === 0);
        for (let s = 0; s < seg.length; s++) out.push(seg[s]);
      }
      return out;
    }

    /**
     * 抬笔：末点对齐真实抬笔位置 → 末端收细 → 整笔几何定型
     */
    finalizeStroke() {
      const K = this.knots;
      if (K.length > 0 && this.lastRaw) {
        const last = K[K.length - 1];
        const d = Math.hypot(this.lastRaw.x - last.x, this.lastRaw.y - last.y);
        if (d >= KNOT_MIN_DIST) {
          this.totalLen += d;
          K.push({
            x: this.lastRaw.x,
            y: this.lastRaw.y,
            p: last.p,
            v: last.v,
            dist: this.totalLen,
            r: last.r,
          });
        }
      }

      applyEndTaper(K, this.isHighlighter);
      this.stroke.points = K.map((k) => ({ x: k.x, y: k.y, p: k.p, v: k.v }));
      compileStrokeGeometryFromSpine(this.stroke, buildSpineFromKnots(K));
      return this.stroke;
    }
  }

  /* =========================================================================
   * 6. 离线几何（打开文件 / 撤销重做 / 导出 PDF）
   * ========================================================================= */
  function knotsFromStoredPoints(stroke) {
    const pts = stroke.points || [];
    const baseWidth = stroke.width || 4.0;
    const isHl = Boolean(stroke.isHighlighter);
    const knots = [];
    let dist = 0;

    if (stroke.fmt === 3) {
      // v3：存储的就是滤波后的控制点，直接使用
      for (let i = 0; i < pts.length; i++) {
        const pt = pts[i];
        if (i > 0) dist += Math.hypot(pt.x - pts[i - 1].x, pt.y - pts[i - 1].y);
        const v = Number.isFinite(pt.v) ? pt.v : 0;
        knots.push({ x: pt.x, y: pt.y, p: pt.p, v, dist, r: knotRadius(baseWidth, isHl, pt.p, v, dist) });
      }
      applyEndTaper(knots, isHl);
      return knots;
    }

    // 旧格式（v1/v2 保存的原始采样点）：沿用旧滤波参数重建，保证旧笔记外观不变
    const filter = new OneEuroFilter2D(isHl ? FILTER_PRESETS.legacyHighlighter : FILTER_PRESETS.legacy);
    let smoothP = pts.length > 0 && pts[0].p > 0 ? pts[0].p : 0.5;
    for (let i = 0; i < pts.length; i++) {
      const cur = pts[i];
      smoothP = i === 0 ? smoothP : smoothP * 0.36 + (cur.p > 0 ? cur.p : smoothP) * 0.64;
      const f = filter.filter(cur.x, cur.y, i * 4.2);
      if (knots.length > 0) {
        const prev = knots[knots.length - 1];
        const d = Math.hypot(f.x - prev.x, f.y - prev.y);
        if (d < 0.25 && i < pts.length - 1) continue;
        dist += d;
      }
      knots.push({ x: f.x, y: f.y, p: smoothP, v: f.speed, dist, r: knotRadius(baseWidth, isHl, smoothP, f.speed, dist) });
    }
    return knots;
  }

  function buildOutlinePolygon(spine) {
    const m = spine.length;
    if (m === 0) return [];

    const ring = (c) => {
      const out = [];
      for (let i = 0; i < 16; i++) {
        const a = (i / 16) * Math.PI * 2;
        out.push({ x: c.x + Math.cos(a) * c.r, y: c.y + Math.sin(a) * c.r });
      }
      return out;
    };
    if (m === 1) return ring(spine[0]);

    const clean = [spine[0]];
    for (let i = 1; i < m; i++) {
      const prev = clean[clean.length - 1];
      if (Math.hypot(spine[i].x - prev.x, spine[i].y - prev.y) >= 0.35 || i === m - 1) clean.push(spine[i]);
    }
    if (clean.length === 1) return ring(clean[0]);

    const k = clean.length;
    const left = [];
    const right = [];
    let lnx = 0;
    let lny = -1;
    for (let i = 0; i < k; i++) {
      const a = clean[Math.max(0, i - 1)];
      const b = clean[Math.min(k - 1, i + 1)];
      const tx = b.x - a.x;
      const ty = b.y - a.y;
      const len = Math.hypot(tx, ty);
      if (len > 1e-4) {
        lnx = -ty / len;
        lny = tx / len;
      }
      const pt = clean[i];
      left.push({ x: pt.x + lnx * pt.r, y: pt.y + lny * pt.r });
      right.push({ x: pt.x - lnx * pt.r, y: pt.y - lny * pt.r });
    }

    const outline = [];
    const capSteps = 7;
    const st = clean[0];
    const sa = Math.atan2(right[0].y - st.y, right[0].x - st.x);
    for (let s = 0; s <= capSteps; s++) {
      const a = sa + (s / capSteps) * Math.PI;
      outline.push({ x: st.x + Math.cos(a) * st.r, y: st.y + Math.sin(a) * st.r });
    }
    for (let i = 1; i < k; i++) outline.push(left[i]);
    const en = clean[k - 1];
    const ea = Math.atan2(left[k - 1].y - en.y, left[k - 1].x - en.x);
    for (let s = 1; s < capSteps; s++) {
      const a = ea + (s / capSteps) * Math.PI;
      outline.push({ x: en.x + Math.cos(a) * en.r, y: en.y + Math.sin(a) * en.r });
    }
    for (let i = k - 1; i >= 1; i--) outline.push(right[i]);
    return outline;
  }

  function polygonToSmoothSvgPath(outline, transformFn) {
    const len = outline.length;
    if (len < 3) return '';
    const pts = outline.map(transformFn ? (p) => transformFn(p.x, p.y) : (p) => [p.x, p.y]);
    const parts = [`M ${f2((pts[len - 1][0] + pts[0][0]) * 0.5)} ${f2((pts[len - 1][1] + pts[0][1]) * 0.5)}`];
    for (let i = 0; i < len; i++) {
      const c = pts[i];
      const nx = pts[(i + 1) % len];
      parts.push(`Q ${f2(c[0])} ${f2(c[1])} ${f2((c[0] + nx[0]) * 0.5)} ${f2((c[1] + nx[1]) * 0.5)}`);
    }
    parts.push('Z');
    return parts.join(' ');
  }

  function compileStrokeGeometryFromSpine(stroke, spine) {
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
    if (!Number.isFinite(minX)) minX = minY = maxX = maxY = 0;

    stroke._spine = spine;
    stroke._bbox = { minX, minY, maxX, maxY };
    stroke._outline = null;
    stroke._svgPath = null;
    stroke._path2d = null;
    if (stroke.isHighlighter) ensureStrokeOutline(stroke);
    return stroke;
  }

  function ensureStrokeOutline(stroke) {
    if (!stroke._spine) compileStrokeGeometry(stroke);
    if (!stroke._outline) {
      stroke._outline = buildOutlinePolygon(stroke._spine || []);
      stroke._svgPath = polygonToSmoothSvgPath(stroke._outline, null);
      stroke._path2d = stroke._svgPath && typeof Path2D !== 'undefined' ? new Path2D(stroke._svgPath) : null;
    }
    return stroke._outline;
  }

  function compileStrokeGeometry(stroke) {
    return compileStrokeGeometryFromSpine(stroke, buildSpineFromKnots(knotsFromStoredPoints(stroke)));
  }

  /* =========================================================================
   * 7. 整笔擦除碰撞检测
   * ========================================================================= */
  function pointToSegmentDistSq(px, py, ax, ay, bx, by) {
    const vx = bx - ax;
    const vy = by - ay;
    const wx = px - ax;
    const wy = py - ay;
    const lenSq = vx * vx + vy * vy;
    if (lenSq <= 1e-6) return wx * wx + wy * wy;
    let t = (wx * vx + wy * vy) / lenSq;
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    const dx = px - (ax + t * vx);
    const dy = py - (ay + t * vy);
    return dx * dx + dy * dy;
  }

  function segmentToSegmentDistSq(a1x, a1y, a2x, a2y, b1x, b1y, b2x, b2y) {
    const ccw = (p1x, p1y, p2x, p2y, p3x, p3y) => (p3y - p1y) * (p2x - p1x) > (p2y - p1y) * (p3x - p1x);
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

  function hitTestStrokeSegment(stroke, x1, y1, x2, y2, eraserRadius) {
    if (!stroke._spine || !stroke._bbox) compileStrokeGeometry(stroke);
    const bb = stroke._bbox;
    if (
      Math.max(x1, x2) + eraserRadius < bb.minX ||
      Math.min(x1, x2) - eraserRadius > bb.maxX ||
      Math.max(y1, y2) + eraserRadius < bb.minY ||
      Math.min(y1, y2) - eraserRadius > bb.maxY
    ) {
      return false;
    }
    const sp = stroke._spine;
    if (sp.length === 0) return false;
    if (sp.length === 1) {
      const th = sp[0].r + eraserRadius;
      return pointToSegmentDistSq(sp[0].x, sp[0].y, x1, y1, x2, y2) <= th * th;
    }
    for (let i = 0; i < sp.length - 1; i++) {
      const a = sp[i];
      const b = sp[i + 1];
      const th = Math.max(a.r, b.r) + eraserRadius;
      if (segmentToSegmentDistSq(x1, y1, x2, y2, a.x, a.y, b.x, b.y) <= th * th) return true;
    }
    return false;
  }

  global.InkGeometry = {
    FILTER_PRESETS,
    OneEuroFilter2D,
    StrokeStreamBuilder,
    mapPressureFactor,
    buildSpineFromKnots,
    buildOutlinePolygon,
    ensureStrokeOutline,
    polygonToSmoothSvgPath,
    compileStrokeGeometry,
    drawVariableCapsule,
    renderSpineSegmentCapsules,
    hitTestStrokeSegment,
  };
})(window);
