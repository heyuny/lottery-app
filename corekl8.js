/* =========================================================
 * 快乐8 分析核心（纯函数，无 DOM 依赖）
 * 80 个号，每期摇 20 个；玩法 选一 ~ 选十
 * ========================================================= */
(function (root) {
  'use strict';

  const c01 = (x) => Math.max(0, Math.min(1, x));
  const zs = (x, m, s) => (x - m) / s;
  const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
  const zoneOf = (n) => Math.floor((n - 1) / 10);

  const BASE_ZONE = 10 / 80;
  const BASE_ODD = 40 / 80;
  const BASE_BIG = 40 / 80;
  const BASE_ROUTE = [26 / 80, 27 / 80, 27 / 80];

  /* 官方奖金表（单注 2 元） */
  const PRIZE = {
    10: { 10: 5000000, 9: 8000, 8: 720, 7: 80, 6: 5, 5: 3, 0: 2 },
    9: { 9: 250000, 8: 2000, 7: 225, 6: 22, 5: 5, 4: 3, 0: 2 },
    8: { 8: 50000, 7: 800, 6: 80, 5: 10, 4: 3, 0: 2 },
    7: { 7: 8500, 6: 300, 5: 30, 4: 4, 0: 2 },
    6: { 6: 2880, 5: 30, 4: 10, 3: 3 },
    5: { 5: 1000, 4: 20, 3: 3 },
    4: { 4: 93, 3: 5, 2: 3 },
    3: { 3: 52, 2: 3 },
    2: { 2: 19 },
    1: { 1: 4.5 },
  };

  /* ---------------- 基础统计 ---------------- */
  function omission(seq) {
    const om = new Array(81).fill(0);
    for (let d = 1; d <= 80; d++) {
      let o = 0, found = false;
      for (let i = seq.length - 1; i >= 0; i--) {
        if (seq[i].indexOf(d) !== -1) { found = true; break; }
        o++;
      }
      om[d] = found ? o : seq.length;
    }
    return om;
  }

  function freqOf(seq) {
    const f = new Array(81).fill(0);
    for (let i = 0; i < seq.length; i++) {
      const dr = seq[i];
      for (let j = 0; j < dr.length; j++) f[dr[j]]++;
    }
    return f;
  }

  function structShares(seq) {
    const total = seq.length * 20 || 1;
    const zone = new Array(8).fill(0);
    const route = [0, 0, 0];
    let odd = 0, big = 0;
    for (let i = 0; i < seq.length; i++) {
      const dr = seq[i];
      for (let j = 0; j < dr.length; j++) {
        const n = dr[j];
        zone[zoneOf(n)]++;
        route[n % 3]++;
        if (n % 2) odd++;
        if (n >= 41) big++;
      }
    }
    return {
      zone: zone.map((x) => x / total),
      route: route.map((x) => x / total),
      odd: odd / total,
      big: big / total,
      total,
    };
  }

  function normalize(weights) {
    const keys = Object.keys(weights);
    let sum = 0;
    for (const k of keys) sum += weights[k] || 0;
    const out = {};
    if (sum <= 0) {
      for (const k of keys) out[k] = 1 / keys.length;
      return out;
    }
    for (const k of keys) out[k] = (weights[k] || 0) / sum;
    return out;
  }

  function labelOf(om, hotMax, warmMax) {
    if (om <= hotMax) return 'hot';
    if (om <= warmMax) return 'warm';
    return 'cold';
  }

  /** 样本不足时按比例缩放理论均值与标准差（用于近10/近5这类固定窗） */
  function statScale(n, baseN, mean, sd) {
    const r = Math.max(1, Math.min(n, baseN)) / baseN;
    return { m: mean * r, s: sd * Math.sqrt(r) };
  }

  /** 长周期频次：直接吃整个分析窗口，窗口变了结果才会变 */
  function longScale(n, mean30, sd30) {
    const r = Math.max(1, n) / 30;
    return { m: mean30 * r, s: sd30 * Math.sqrt(r) };
  }

  /* ---------------- 评分 ---------------- */
  function computeScores(seq, cfg) {
    const w = cfg.weights;
    const om = omission(seq);
    const win10 = seq.slice(-10), win5 = seq.slice(-5);
    const fLong = freqOf(seq), f10 = freqOf(win10), f5 = freqOf(win5);
    const st = structShares(seq.slice(-cfg.structWin));
    const ML = longScale(seq.length, 7.5, 2.3717);
    const M10 = statScale(win10.length, 10, 2.5, 1.3693);
    const M5 = statScale(win5.length, 5, 1.25, 0.9682);

    const rows = [];
    for (let n = 1; n <= 80; n++) {
      const sLong = c01((zs(fLong[n], ML.m, ML.s) + 2) / 4);
      const s10 = c01((zs(f10[n], M10.m, M10.s) + 2) / 4);
      const sm = c01((zs(f5[n], M5.m, M5.s) + 2) / 4);
      const so = Math.exp(-Math.pow(om[n] - 7, 2) / (2 * 5 * 5));

      const dev = [
        (BASE_ZONE - st.zone[zoneOf(n)]) / BASE_ZONE,
        n % 2 ? (BASE_ODD - st.odd) / BASE_ODD : (st.odd - BASE_ODD) / BASE_ODD,
        n >= 41 ? (BASE_BIG - st.big) / BASE_BIG : (st.big - BASE_BIG) / BASE_BIG,
        (BASE_ROUTE[n % 3] - st.route[n % 3]) / BASE_ROUTE[n % 3],
      ];
      let acc = 0;
      for (const v of dev) acc += clamp(v, -1, 1);
      const ss = (acc / 4 + 1) / 2;

      const total = w.fLong * sLong + w.f10 * s10 + w.f5 * sm + w.omit * so + w.struct * ss;
      rows.push({
        n, score: total * 100,
        f5: f5[n], f10: f10[n], fLong: fLong[n], om: om[n],
        sLong, s10, sf5: sm, so, ss,
        label: labelOf(om[n], cfg.hotMax, cfg.warmMax),
      });
    }
    rows.sort((a, b) => (b.score - a.score) || (a.n - b.n));
    for (let i = 0; i < rows.length; i++) rows[i].rank = i + 1;
    return rows;
  }

  function orderOf(seq, cfg) {
    return computeScores(seq, cfg).map((r) => r.n);
  }

  /**
   * 取 k 个号：单区最多 3 个、覆盖区数 >= 0.6k、大数占比 30%~70%
   */
  function pick(order, k) {
    const minZones = Math.ceil(k * 0.6);
    const minBig = Math.ceil(k * 0.3);
    const maxBig = Math.floor(k * 0.7);
    const chosen = [];
    const zcount = new Array(8).fill(0);
    let big = 0;
    for (let idx = 0; idx < order.length && chosen.length < k; idx++) {
      const n = order[idx];
      const z = zoneOf(n);
      const addBig = n >= 41 ? 1 : 0;
      const slots = k - chosen.length - 1;
      if (zcount[z] >= 3) continue;
      if (big + addBig > maxBig) continue;
      if (big + addBig + slots < minBig) continue;
      const zonesNow = zcount.filter((c) => c > 0).length + (zcount[z] === 0 ? 1 : 0);
      if (zonesNow + slots < minZones) continue;
      chosen.push(n);
      zcount[z]++;
      big += addBig;
    }
    return chosen.sort((a, b) => a - b);
  }

  /* ---------------- 组合数学 ---------------- */
  function lgamma(x) {
    const g = [76.18009172947146, -86.50532032941677, 24.01409824083091,
      -1.231739572450155, 0.1208650973866179e-2, -0.5395239384953e-5];
    let y = x;
    let tmp = x + 5.5;
    tmp -= (x + 0.5) * Math.log(tmp);
    let ser = 1.000000000190015;
    for (let j = 0; j < 6; j++) ser += g[j] / ++y;
    return -tmp + Math.log(2.5066282746310005 * ser / x);
  }

  function lnC(n, k) {
    if (k < 0 || k > n) return -Infinity;
    return lgamma(n + 1) - lgamma(k + 1) - lgamma(n - k + 1);
  }

  const LN_TOTAL = lnC(80, 20);

  /** 选 k 个号，命中 m 个的概率 */
  function hyper(k, m) {
    if (m < 0 || m > k || 20 - m > 80 - k) return 0;
    return Math.exp(lnC(k, m) + lnC(80 - k, 20 - m) - LN_TOTAL);
  }

  function hitDist(k) {
    const d = [];
    for (let m = 0; m <= k; m++) d.push(hyper(k, m));
    return d;
  }

  function ev(k) {
    const tbl = PRIZE[k] || {};
    const d = hitDist(k);
    let s = 0;
    for (let m = 0; m <= k; m++) s += d[m] * (tbl[m] || 0);
    return s;
  }

  function anyPrize(k) {
    const tbl = PRIZE[k] || {};
    const d = hitDist(k);
    let s = 0;
    Object.keys(tbl).forEach((m) => { s += d[Number(m)]; });
    return s;
  }

  /* ---------------- 回测 ---------------- */
  function backtest(seq, cfg, ks, start) {
    const from = start == null ? 40 : start;
    const res = {};
    ks.forEach((k) => { res[k] = { hits: 0, n: 0, dist: new Array(k + 1).fill(0) }; });
    for (let i = from; i < seq.length; i++) {
      const order = orderOf(seq.slice(0, i), cfg);
      const actual = seq[i];
      for (const k of ks) {
        const chosen = pick(order, k);
        let h = 0;
        for (const n of chosen) if (actual.indexOf(n) !== -1) h++;
        res[k].hits += h;
        res[k].n++;
        res[k].dist[h]++;
      }
    }
    return res;
  }

  const api = {
    c01, zs, clamp, zoneOf,
    BASE_ZONE, BASE_ODD, BASE_BIG, BASE_ROUTE, PRIZE,
    omission, freqOf, structShares, normalize, labelOf,
    computeScores, orderOf, pick,
    hyper, hitDist, ev, anyPrize, lgamma, lnC,
    backtest,
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.KL8 = api;
})(typeof window !== 'undefined' ? window : globalThis);
