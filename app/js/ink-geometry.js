/**
 * ink-geometry.js (v2 — 超低延迟流式墨水引擎)
 * 专为 Windows 二合一主动式手写笔（HP Elite x2 G8 AES/MPP）深度调优：
 * 1. 1€ Filter（One-Euro 速度自适应低通滤波）：慢速精细书写消除玻璃静电微抖，快速撇捺零滞后
 * 2. Centripetal Catmull-Rom 向心样条插值（α=0.5）：彻底杜绝急转折尖角过冲与折线感
 * 3. 压感 + 笔速混合笔锋动力学 & 入笔防墨团 / 快速抬笔自然出锋（Flick Taper）
 * 4. 变半径外公切线胶囊体（Analytical Bitangent Capsule）：180° 急折不打结，增量渲染 O(1) 耗时
 * 5. 同时保留闭合贝塞尔 SVG 轮廓生成，供荧光笔无叠色渲染与 pdf-lib 矢量 PDF 导出
 */
(function (global) {
  'use strict';

  const f2 = (n) => Number(n).toFixed(2);

  /* =========================================================================
   * 1. One-Euro (1€) 速度自适应滤波器（Casiez et al., CHI 2012）
   * ========================================================================= */
  function alphaFactor(cutoffHz, dtSec) {
    const tau = 1.0 / (2.0 * Math.PI * cutoffHz);
    return 1.0 / (1.0 + tau / dtSec);
  }

  class LowPass1D {
    constructor() {
      this.initialized = false;
      this.hatX = 0;
    }
    filter(x, alpha) {
      if (!this.initialized) {
        this.initialized = true;
        this.hatX = x;
        return x;
      }
      this.hatX = alpha * x + (1.0 - alpha) * this.hatX;
      return this.hatX;
    }
  }

  class OneEuroFilter2D {
    constructor(minCutoff = 3.5, beta = 0.068, dCutoff = 1.0) {
      this.minCutoff = minCutoff;
      this.beta = beta;
      this.dCutoff = dCutoff;
      this.xFilter = new LowPass1D();
      this.yFilter = new LowPass1D();
      this.dxFilter = new LowPass1D();
      this.dyFilter = new LowPass1D();
      this.lastTimeSec = null;
      this.lastSpeed = 0;
    }

    filter(x, y, timeMs) {
      const tSec = (Number.isFinite(timeMs) ? timeMs : performance.now()) * 0.001;
      if (this.lastTimeSec === null) {
        this.lastTimeSec = tSec;
        return {
          x: this.xFilter.filter(x, 1),
          y: this.yFilter.filter(y, 1),
          speed: 0,
          dt: 0.004,
        };
      }

      // 兼容同一帧合并事件的单调微时间步长（约 240Hz = 4.16ms）
      let dt = tSec - this.lastTimeSec;
      if (dt <= 0.0008) dt = 0.004;
      else if (dt > 0.08) dt = 0.08;
      this.lastTimeSec = tSec;

      const prevX = this.xFilter.hatX;
      const prevY = this.yFilter.hatX;
      const rawDx = (x - prevX) / dt;
      const rawDy = (y - prevY) / dt;

      const aDeriv = alphaFactor(this.dCutoff, dt);
      const edx = this.dxFilter.filter(rawDx, aDeriv);
      const edy = this.dyFilter.filter(rawDy, aDeriv);
      const speed = Math.hypot(edx, edy);
      this.lastSpeed = speed;

      const cutoff = this.minCutoff + this.beta * speed;
      const aPos = alphaFactor(cutoff, dt);
      return {
        x: this.xFilter.filter(x, aPos),
        y: this.yFilter.filter(y, aPos),
        speed,
        dt,
      };
    }
  }

  /* =========================================================================
   * 2. 压感 + 笔速混合笔触宽度映射
   * ========================================================================= */
  function mapPressureFactor(pressure, isHighlighter, speedPtPerSec = 0) {
    const p = Number.isFinite(pressure) && pressure > 0 ? Math.min(1, Math.max(0.02, pressure)) : 0.5;
    if (isHighlighter) {
      return 0.90 + 0.18 * p;
    }
    // 真实压感曲线（轻按纤细 0.38x，重按饱满 1.26x）
    const pFactor = 0.38 + 0.88 * Math.pow(p, 0.72);
    // 笔速微调：高速行笔自然收细，转折顿笔微丰满
    const vNorm = Math.min(1, Math.max(0, (speedPtPerSec - 75) / 560));
    const vFactor = 1.0 - 0.20 * vNorm;
    return pFactor * vFactor;
  }

  /* =========================================================================
   * 3. Centripetal Catmull-Rom 向心样条段插值（P1 -> P2）
   * ========================================================================= */
  function evalCentripetalSegment(p0, p1, p2, p3, includeStart) {
    const chord = Math.hypot(p2.x - p1.x, p2.y - p1.y);
    if (chord < 0.05) {
      return includeStart ? [{ x: p2.x, y: p2.y, r: p2.r }] : [];
    }

    const knotDist = (a, b) => Math.pow(Math.max(0.25, Math.hypot(b.x - a.x, b.y - a.y)), 0.5);
    const t0 = 0;
    const t1 = t0 + knotDist(p0, p1);
    const t2 = t1 + knotDist(p1, p2);
    const t3 = t2 + knotDist(p2, p3);

    const steps = Math.max(2, Math.min(16, Math.ceil(chord / 1.05)));
    const out = [];
    const sStart = includeStart ? 0 : 1;

    for (let s = sStart; s <= steps; s++) {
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

      // 三次 Hermite 平滑半径过渡
      const smoothU = u * u * (3 - 2 * u);
      const cr = p1.r + (p2.r - p1.r) * smoothU;

      out.push({ x: cx, y: cy, r: Math.max(0.32, cr) });
    }
    return out;
  }

  function extrapolatePhantomEnd(a, b) {
    return {
      x: a.x * -1 + b.x * 2,
      y: a.y * -1 + b.y * 2,
      r: b.r,
    };
  }

  /* =========================================================================
   * 4. 变半径外公切线胶囊体高速绘制（零折角打结、零延迟）
   * ========================================================================= */
  function drawVariableCapsule(ctx, x1, y1, r1, x2, y2, r2) {
    const dx = x2 - x1;
    const dy = y2 - y1;
    const d = Math.hypot(dx, dy);

    if (d <= Math.abs(r1 - r2) + 1e-3) {
      const bx = r1 >= r2 ? x1 : x2;
      const by = r1 >= r2 ? y1 : y2;
      const br = Math.max(r1, r2);
      ctx.beginPath();
      ctx.arc(bx, by, br, 0, Math.PI * 2);
      ctx.fill();
      return;
    }

    const cosT = Math.max(-1, Math.min(1, (r1 - r2) / d));
    const baseAng = Math.atan2(dy, dx);
    const theta = Math.acos(cosT);
    const a1 = baseAng + theta;
    const a2 = baseAng - theta;

    ctx.beginPath();
    ctx.arc(x1, y1, r1, a1, a2, false);
    ctx.arc(x2, y2, r2, a2, a1, false);
    ctx.closePath();
    ctx.fill();
  }

  /**
   * 在 Canvas 上批量绘制一段脊线胶囊链（单点绘制圆点，多点绘制连续光滑变宽胶囊）
   */
  function renderSpineSegmentCapsules(ctx, nodes, scaleX, scaleY, color) {
    if (!nodes || nodes.length === 0) return;
    ctx.save();
    ctx.fillStyle = color || '#1C1C1E';
    const avgScale = (scaleX + scaleY) * 0.5;

    if (nodes.length === 1) {
      const c = nodes[0];
      ctx.beginPath();
      ctx.arc(c.x * scaleX, c.y * scaleY, Math.max(0.5, c.r * avgScale), 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
      return;
    }

    for (let i = 0; i < nodes.length - 1; i++) {
      const a = nodes[i];
      const b = nodes[i + 1];
      drawVariableCapsule(
        ctx,
        a.x * scaleX,
        a.y * scaleY,
        Math.max(0.4, a.r * avgScale),
        b.x * scaleX,
        b.y * scaleY,
        Math.max(0.4, b.r * avgScale)
      );
    }
    ctx.restore();
  }

  /* =========================================================================
   * 5. 流式增量笔画构建器（StrokeStreamBuilder — O(1) 实时落笔引擎）
   * ========================================================================= */
  class StrokeStreamBuilder {
    constructor(stroke) {
      this.stroke = stroke;
      this.baseWidth = stroke.width || 4.0;
      this.isHighlighter = Boolean(stroke.isHighlighter);
      this.filter2d = new OneEuroFilter2D(
        this.isHighlighter ? 2.6 : 3.5,
        this.isHighlighter ? 0.045 : 0.068,
        1.0
      );
      this.smoothP = 0.5;
      this.hasP = false;
      this.totalLen = 0;
      this.knots = []; // 已滤波控制节点 [{ x, y, r, speed }]
      this.committedSpine = []; // 已定型的样条脊线点
      this.committedKnotIndex = 0; // 已定型至 knots 的索引
    }

    /**
     * 推入一个新采集点，返回本次新定型的脊线片段（供湿墨水缓冲层 O(1) 增量追加绘制）
     */
    pushSample(rawX, rawY, rawPressure, timeMs) {
      const pIn = Number.isFinite(rawPressure) && rawPressure > 0 ? rawPressure : 0.5;
      if (!this.hasP) {
        this.smoothP = pIn;
        this.hasP = true;
      } else {
        this.smoothP = this.smoothP * 0.36 + pIn * 0.64;
      }

      const f = this.filter2d.filter(rawX, rawY, timeMs);
      const kLen = this.knots.length;

      if (kLen > 0) {
        const last = this.knots[kLen - 1];
        const segDist = Math.hypot(f.x - last.x, f.y - last.y);
        // 过滤亚像素驻留微颤，仅更新压感
        if (segDist < 0.28) {
          const updatedR = this._calcRadius(this.smoothP, f.speed, this.totalLen);
          last.r = last.r * 0.5 + updatedR * 0.5;
          last.speed = f.speed;
          return [];
        }
        this.totalLen += segDist;
      }

      const r = this._calcRadius(this.smoothP, f.speed, this.totalLen);
      const knot = { x: f.x, y: f.y, r, speed: f.speed };
      this.knots.push(knot);
      this.stroke.points.push({
        x: rawX,
        y: rawY,
        p: this.smoothP,
      });

      // 当控制点 >= 4 时，可将 [n-3] -> [n-2] 段彻底定型
      const n = this.knots.length;
      if (n >= 4 && this.committedKnotIndex < n - 2) {
        const newlyAdded = [];
        while (this.committedKnotIndex < n - 2) {
          const idx = this.committedKnotIndex; // 定型 knots[idx] -> knots[idx+1]
          const p0 = idx === 0 ? extrapolatePhantomEnd(this.knots[1], this.knots[0]) : this.knots[idx - 1];
          const p1 = this.knots[idx];
          const p2 = this.knots[idx + 1];
          const p3 = this.knots[idx + 2];

          const prevEnd = this.committedSpine.length > 0
            ? this.committedSpine[this.committedSpine.length - 1]
            : null;
          const segNodes = evalCentripetalSegment(p0, p1, p2, p3, prevEnd === null);
          if (prevEnd && segNodes.length > 0 && newlyAdded.length === 0) {
            newlyAdded.push(prevEnd);
          }
          for (let i = 0; i < segNodes.length; i++) {
            this.committedSpine.push(segNodes[i]);
            newlyAdded.push(segNodes[i]);
          }
          this.committedKnotIndex++;
        }
        return newlyAdded;
      }

      return [];
    }

    _calcRadius(p, speed, distFromStart) {
      let baseR = this.baseWidth * mapPressureFactor(p, this.isHighlighter, speed) * 0.5;
      // 入笔前 4pt 轻柔过渡，防止主动笔触屏瞬间起墨团
      if (!this.isHighlighter && distFromStart < 4.2) {
        const entryT = Math.min(1, distFromStart / 4.2);
        baseR *= 0.68 + 0.32 * entryT;
      }
      return Math.max(0.38, baseR);
    }

    /**
     * 生成尚未定型的笔尖活动尾段 + 硬件预测笔尖（getPredictedEvents），确保墨迹紧贴物理笔尖 0 脱节
     */
    buildActiveTipNodes(predictedLogicalPts) {
      const n = this.knots.length;
      if (n === 0) return [];
      if (n === 1) {
        const k0 = this.knots[0];
        if (!predictedLogicalPts || predictedLogicalPts.length === 0) {
          return [{ x: k0.x, y: k0.y, r: k0.r }];
        }
        const tip = predictedLogicalPts[0];
        return [
          { x: k0.x, y: k0.y, r: k0.r },
          { x: (k0.x + tip.x) * 0.5, y: (k0.y + tip.y) * 0.5, r: k0.r * 0.9 },
        ];
      }

      // 构建从 committedKnotIndex 到最新点 + 预测点的临时控制链
      const tempKnots = this.knots.slice(Math.max(0, this.committedKnotIndex - 1));
      const lastK = this.knots[n - 1];

      if (predictedLogicalPts && predictedLogicalPts.length > 0) {
        // 仅取最多 2 个短距预测点，并适度阻尼，既消除屏幕扫描延迟又防止急转弯飞线
        const maxPred = Math.min(2, predictedLogicalPts.length);
        let prevX = lastK.x;
        let prevY = lastK.y;
        for (let i = 0; i < maxPred; i++) {
          const pr = predictedLogicalPts[i];
          const weight = i === 0 ? 0.68 : 0.48;
          const px = prevX + (pr.x - prevX) * weight;
          const py = prevY + (pr.y - prevY) * weight;
          const stepD = Math.hypot(px - prevX, py - prevY);
          if (stepD > 0.3 && stepD < 26) {
            tempKnots.push({
              x: px,
              y: py,
              r: lastK.r * (i === 0 ? 0.88 : 0.74),
            });
            prevX = px;
            prevY = py;
          }
        }
      }

      if (tempKnots.length === 1) {
        return [{ x: tempKnots[0].x, y: tempKnots[0].y, r: tempKnots[0].r }];
      }

      const startIdx = this.committedKnotIndex > 0 ? 1 : 0;
      const out = [];
      if (this.committedSpine.length > 0) {
        out.push(this.committedSpine[this.committedSpine.length - 1]);
      }

      for (let i = startIdx; i < tempKnots.length - 1; i++) {
        const p0 = i === 0 ? extrapolatePhantomEnd(tempKnots[1], tempKnots[0]) : tempKnots[i - 1];
        const p1 = tempKnots[i];
        const p2 = tempKnots[i + 1];
        const p3 =
          i + 2 < tempKnots.length
            ? tempKnots[i + 2]
            : extrapolatePhantomEnd(tempKnots[i], tempKnots[i + 1]);
        const seg = evalCentripetalSegment(p0, p1, p2, p3, out.length === 0);
        for (let s = 0; s < seg.length; s++) out.push(seg[s]);
      }
      return out;
    }

    /**
     * 抬笔收尾：根据末段挥笔速度自动生成自然书法出锋（Flick Taper），并完成整条笔画定型
     */
    finalizeStroke() {
      const n = this.knots.length;
      if (n === 0) return this.stroke;

      // 高速撇/捺/勾抬笔时生成短促自然的顺滑笔锋收尖
      if (!this.isHighlighter && n >= 2) {
        const last = this.knots[n - 1];
        const prev = this.knots[n - 2];
        const tailSpeed = last.speed || 0;
        const dx = last.x - prev.x;
        const dy = last.y - prev.y;
        const d = Math.hypot(dx, dy);

        if (tailSpeed > 125 && d > 0.4) {
          const ux = dx / d;
          const uy = dy / d;
          const flickLen = Math.min(6.2, Math.max(1.8, (tailSpeed - 125) * 0.011));
          const tipNode = {
            x: last.x + ux * flickLen,
            y: last.y + uy * flickLen,
            r: Math.max(0.24, last.r * 0.22),
            speed: tailSpeed,
          };
          this.knots.push(tipNode);
          this.stroke.points.push({
            x: tipNode.x,
            y: tipNode.y,
            p: 0.06,
          });
        }
      }

      // 将剩余所有未定型控制段推入 committedSpine
      const totalK = this.knots.length;
      if (totalK === 1) {
        this.committedSpine = [{ x: this.knots[0].x, y: this.knots[0].y, r: this.knots[0].r }];
      } else {
        while (this.committedKnotIndex < totalK - 1) {
          const idx = this.committedKnotIndex;
          const p0 = idx === 0 ? extrapolatePhantomEnd(this.knots[1], this.knots[0]) : this.knots[idx - 1];
          const p1 = this.knots[idx];
          const p2 = this.knots[idx + 1];
          const p3 =
            idx + 2 < totalK
              ? this.knots[idx + 2]
              : extrapolatePhantomEnd(this.knots[idx], this.knots[idx + 1]);
          const seg = evalCentripetalSegment(p0, p1, p2, p3, this.committedSpine.length === 0);
          for (let s = 0; s < seg.length; s++) {
            this.committedSpine.push(seg[s]);
          }
          this.committedKnotIndex++;
        }
      }

      compileStrokeGeometryFromSpine(this.stroke, this.committedSpine);
      return this.stroke;
    }
  }

  /* =========================================================================
   * 6. 离线脊线重建与闭合轮廓编译（供荧光笔单次填充、橡皮擦检测及 pdf-lib 矢量导出）
   * ========================================================================= */
  function smoothSpinePoints(rawPoints, baseWidth, isHighlighter) {
    const n = rawPoints ? rawPoints.length : 0;
    if (n === 0) return [];
    if (n === 1) {
      const pt = rawPoints[0];
      const r = Math.max(0.4, baseWidth * mapPressureFactor(pt.p, isHighlighter, 0) * 0.5);
      return [{ x: pt.x, y: pt.y, r }];
    }

    const filter2d = new OneEuroFilter2D(isHighlighter ? 2.6 : 3.5, isHighlighter ? 0.045 : 0.068, 1.0);
    const knots = [];
    let smoothP = rawPoints[0].p > 0 ? rawPoints[0].p : 0.5;
    let totalLen = 0;

    for (let i = 0; i < n; i++) {
      const cur = rawPoints[i];
      const pVal = cur.p > 0 ? cur.p : smoothP;
      smoothP = i === 0 ? pVal : smoothP * 0.36 + pVal * 0.64;

      const f = filter2d.filter(cur.x, cur.y, i * 4.2);
      if (knots.length > 0) {
        const prev = knots[knots.length - 1];
        const d = Math.hypot(f.x - prev.x, f.y - prev.y);
        if (d < 0.25 && i < n - 1) continue;
        totalLen += d;
      }

      let r = baseWidth * mapPressureFactor(smoothP, isHighlighter, f.speed) * 0.5;
      if (!isHighlighter && totalLen < 4.2 && n > 3) {
        r *= 0.68 + 0.32 * Math.min(1, totalLen / 4.2);
      }
      knots.push({ x: f.x, y: f.y, r: Math.max(0.26, r) });
    }

    if (knots.length === 1) return [knots[0]];

    const spine = [];
    for (let i = 0; i < knots.length - 1; i++) {
      const p0 = i === 0 ? extrapolatePhantomEnd(knots[1], knots[0]) : knots[i - 1];
      const p1 = knots[i];
      const p2 = knots[i + 1];
      const p3 =
        i + 2 < knots.length
          ? knots[i + 2]
          : extrapolatePhantomEnd(knots[i], knots[i + 1]);
      const seg = evalCentripetalSegment(p0, p1, p2, p3, spine.length === 0);
      for (let s = 0; s < seg.length; s++) spine.push(seg[s]);
    }
    return spine;
  }

  function buildOutlinePolygon(spine) {
    const m = spine.length;
    if (m === 0) return [];

    if (m === 1) {
      const c = spine[0];
      const ring = [];
      const segs = 16;
      for (let i = 0; i < segs; i++) {
        const ang = (i / segs) * Math.PI * 2;
        ring.push({
          x: c.x + Math.cos(ang) * c.r,
          y: c.y + Math.sin(ang) * c.r,
        });
      }
      return ring;
    }

    // 抽稀极近重复点以稳定法向量
    const clean = [spine[0]];
    for (let i = 1; i < m; i++) {
      const prev = clean[clean.length - 1];
      if (Math.hypot(spine[i].x - prev.x, spine[i].y - prev.y) >= 0.35 || i === m - 1) {
        clean.push(spine[i]);
      }
    }
    if (clean.length === 1) {
      const c = clean[0];
      const ring = [];
      for (let i = 0; i < 16; i++) {
        const ang = (i / 16) * Math.PI * 2;
        ring.push({ x: c.x + Math.cos(ang) * c.r, y: c.y + Math.sin(ang) * c.r });
      }
      return ring;
    }

    const k = clean.length;
    const left = [];
    const right = [];
    let lastNx = 0;
    let lastNy = -1;

    for (let i = 0; i < k; i++) {
      let tx, ty;
      if (i === 0) {
        tx = clean[1].x - clean[0].x;
        ty = clean[1].y - clean[0].y;
      } else if (i === k - 1) {
        tx = clean[k - 1].x - clean[k - 2].x;
        ty = clean[k - 1].y - clean[k - 2].y;
      } else {
        tx = clean[i + 1].x - clean[i - 1].x;
        ty = clean[i + 1].y - clean[i - 1].y;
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
      const pt = clean[i];
      left.push({ x: pt.x + nx * pt.r, y: pt.y + ny * pt.r });
      right.push({ x: pt.x - nx * pt.r, y: pt.y - ny * pt.r });
    }

    const outline = [];
    const start = clean[0];
    const startAngle = Math.atan2(right[0].y - start.y, right[0].x - start.x);
    const capSteps = 7;
    for (let s = 0; s <= capSteps; s++) {
      const ang = startAngle + (s / capSteps) * Math.PI;
      outline.push({ x: start.x + Math.cos(ang) * start.r, y: start.y + Math.sin(ang) * start.r });
    }
    for (let i = 1; i < k; i++) outline.push(left[i]);

    const end = clean[k - 1];
    const endAngle = Math.atan2(left[k - 1].y - end.y, left[k - 1].x - end.x);
    for (let s = 1; s < capSteps; s++) {
      const ang = endAngle + (s / capSteps) * Math.PI;
      outline.push({ x: end.x + Math.cos(ang) * end.r, y: end.y + Math.sin(ang) * end.r });
    }
    for (let i = k - 1; i >= 1; i--) outline.push(right[i]);

    return outline;
  }

  function polygonToSmoothSvgPath(outline, transformFn) {
    const len = outline.length;
    if (len < 3) return '';

    const mapPt = transformFn ? (p) => transformFn(p.x, p.y) : (p) => [p.x, p.y];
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
    if (!Number.isFinite(minX)) {
      minX = minY = maxX = maxY = 0;
    }

    stroke._spine = spine;
    stroke._bbox = { minX, minY, maxX, maxY };

    // 荧光笔需要单次 Path2D 非零环绕填充防止叠色；普通钢笔按需延迟生成 SVG（导出 PDF 时才序列化字符串！）
    if (stroke.isHighlighter) {
      const outline = buildOutlinePolygon(spine);
      const svgPath = polygonToSmoothSvgPath(outline, null);
      stroke._outline = outline;
      stroke._svgPath = svgPath;
      stroke._path2d = svgPath && typeof Path2D !== 'undefined' ? new Path2D(svgPath) : null;
    } else {
      stroke._outline = null;
      stroke._svgPath = null;
      stroke._path2d = null;
    }
    return stroke;
  }

  function ensureStrokeOutline(stroke) {
    if (!stroke._spine) {
      compileStrokeGeometry(stroke);
    }
    if (!stroke._outline) {
      stroke._outline = buildOutlinePolygon(stroke._spine || []);
      stroke._svgPath = polygonToSmoothSvgPath(stroke._outline, null);
      stroke._path2d =
        stroke._svgPath && typeof Path2D !== 'undefined' ? new Path2D(stroke._svgPath) : null;
    }
    return stroke._outline;
  }

  function compileStrokeGeometry(stroke) {
    const spine = smoothSpinePoints(
      stroke.points || [],
      stroke.width || 4.0,
      Boolean(stroke.isHighlighter)
    );
    return compileStrokeGeometryFromSpine(stroke, spine);
  }

  /* =========================================================================
   * 7. 整笔擦除线段级碰撞检测
   * ========================================================================= */
  function pointToSegmentDistSq(px, py, ax, ay, bx, by) {
    const vx = bx - ax;
    const vy = by - ay;
    const wx = px - ax;
    const wy = py - ay;
    const lenSq = vx * vx + vy * vy;
    if (lenSq <= 1e-6) return wx * wx + wy * wy;
    let t = (wx * vx + wy * vy) / lenSq;
    if (t < 0) t = 0;
    else if (t > 1) t = 1;
    const dx = px - (ax + t * vx);
    const dy = py - (ay + t * vy);
    return dx * dx + dy * dy;
  }

  function segmentToSegmentDistSq(a1x, a1y, a2x, a2y, b1x, b1y, b2x, b2y) {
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

  function hitTestStrokeSegment(stroke, x1, y1, x2, y2, eraserRadius) {
    if (!stroke._spine || !stroke._bbox) {
      compileStrokeGeometry(stroke);
    }
    const bbox = stroke._bbox;
    if (
      Math.max(x1, x2) + eraserRadius < bbox.minX ||
      Math.min(x1, x2) - eraserRadius > bbox.maxX ||
      Math.max(y1, y2) + eraserRadius < bbox.minY ||
      Math.min(y1, y2) - eraserRadius > bbox.maxY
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
      if (segmentToSegmentDistSq(x1, y1, x2, y2, a.x, a.y, b.x, b.y) <= thresh * thresh) {
        return true;
      }
    }
    return false;
  }

  global.InkGeometry = {
    StrokeStreamBuilder,
    mapPressureFactor,
    smoothSpinePoints,
    buildOutlinePolygon,
    ensureStrokeOutline,
    polygonToSmoothSvgPath,
    compileStrokeGeometry,
    drawVariableCapsule,
    renderSpineSegmentCapsules,
    hitTestStrokeSegment,
  };
})(window);
