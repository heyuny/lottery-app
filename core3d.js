/* =========================================================
 * 福彩 3D 分析核心（纯函数，无 DOM 依赖）
 * 浏览器中挂到 window.D3Core；Node 中可直接用 vm 载入做校验
 * ========================================================= */
(function (root) {
  'use strict';

  const c01 = (x) => Math.max(0, Math.min(1, x));
  const zs = (x, m, s) => (x - m) / s;
  const clamp = (x, a, b) => Math.max(a, Math.min(b, x));

  /** 每个号码当前遗漏期数 */
  function omission(seq) {
    const om = new Array(10).fill(0);
    for (let d = 0; d < 10; d++) {
      let o = 0, found = false;
      for (let i = seq.length - 1; i >= 0; i--) {
        if (seq[i].indexOf(d) !== -1) { found = true; break; }
        o++;
      }
      om[d] = found ? o : seq.length;
    }
    return om;
  }

  /** 序列中各号码出现次数 */
  function freqOf(seq) {
    const f = new Array(10).fill(0);
    for (let i = 0; i < seq.length; i++) {
      const dr = seq[i];
      f[dr[0]]++; f[dr[1]]++; f[dr[2]]++;
    }
    return f;
  }

  /** 奇数 / 大数 / 各路 占比 */
  function structShares(seq) {
    const n = seq.length * 3 || 1;
    let odd = 0, big = 0;
    const route = [0, 0, 0];
    for (let i = 0; i < seq.length; i++) {
      const dr = seq[i];
      for (let j = 0; j < 3; j++) {
        const d = dr[j];
        if (d % 2 === 1) odd++;
        if (d >= 5) big++;
        route[d % 3]++;
      }
    }
    return { odd: odd / n, big: big / n, route: route.map((x) => x / n), n };
  }

  /** 权重归一化；和为 0 时均分 */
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

  /**
   * 长周期频次：直接吃整个分析窗口，均值与标准差按 n/30 缩放。
   * 这样把窗口从 100 改成 300，长周期这一项才会真的变。
   */
  function longScale(n, mean30, sd30) {
    const r = Math.max(1, n) / 30;
    return { m: mean30 * r, s: sd30 * Math.sqrt(r) };
  }

  /**
   * 综合评分
   * @param {number[][]} seq  历史序列（按时间正序，每项 [d1,d2,d3]）
   * @param {object} cfg      {weights:{fLong,f10,f5,omit,struct}, structWin, hotMax, warmMax}
   * @returns 按分数降序的数组，含 d/score/各分项/排名/冷热标签
   */
  function computeScores(seq, cfg) {
    const w = cfg.weights;
    const om = omission(seq);
    const win10 = seq.slice(-10), win5 = seq.slice(-5);
    const fLong = freqOf(seq), f10 = freqOf(win10), f5 = freqOf(win5);
    const st = structShares(seq.slice(-cfg.structWin));
    const ML = longScale(seq.length, 9, 2.51);
    const M10 = statScale(win10.length, 10, 3, 1.45);
    const M5 = statScale(win5.length, 5, 1.5, 1.02);

    const rows = [];
    for (let d = 0; d < 10; d++) {
      // 频次分：长周期（整个窗口）/ 近10 / 近5
      const sLong = c01((zs(fLong[d], ML.m, ML.s) + 2) / 4);
      const s10 = c01((zs(f10[d], M10.m, M10.s) + 2) / 4);
      const sm = c01((zs(f5[d], M5.m, M5.s) + 2) / 4);
      // 遗漏回补：遗漏 6 期附近价值最高，刚出与极冷都降权
      const so = Math.exp(-Math.pow(om[d] - 6, 2) / (2 * 4.5 * 4.5));
      // 结构欠出：该号所在的 奇偶 / 大小 / 012路 近期是否偏少
      const dev = [
        d % 2 === 1 ? (0.5 - st.odd) / 0.5 : (st.odd - 0.5) / 0.5,
        d >= 5 ? (0.5 - st.big) / 0.5 : (st.big - 0.5) / 0.5,
        (1 / 3 - st.route[d % 3]) / (1 / 3),
      ];
      let acc = 0;
      for (const v of dev) acc += clamp(v, -1, 1);
      const ss = (acc / 3 + 1) / 2;

      const total = w.fLong * sLong + w.f10 * s10 + w.f5 * sm + w.omit * so + w.struct * ss;
      rows.push({
        d, score: total * 100,
        f5: f5[d], f10: f10[d], fLong: fLong[d], om: om[d],
        sLong, s10, sf5: sm, so, ss,
        label: labelOf(om[d], cfg.hotMax, cfg.warmMax),
      });
    }
    rows.sort((a, b) => (b.score - a.score) || (a.d - b.d));
    for (let i = 0; i < rows.length; i++) rows[i].rank = i + 1;
    return rows;
  }

  /**
   * 单定位（百/十/个）评分：只看该位的历史号码。
   * 单一位上每个数字的理论概率是 0.1（不是整体 0.3），
   * 所以理论均值、标准差、遗漏回补峰值都按 0.1 重新设。
   * @param {number[][]} seq  历史序列（正序）
   * @param {number} pos      0=百位 1=十位 2=个位
   */
  function computePosScores(seq, pos, cfg) {
    const w = cfg.weights;
    const series = seq.map((r) => r[pos]);
    const om = new Array(10).fill(0);
    for (let d = 0; d < 10; d++) {
      let o = 0, found = false;
      for (let i = series.length - 1; i >= 0; i--) {
        if (series[i] === d) { found = true; break; }
        o++;
      }
      om[d] = found ? o : series.length;
    }
    const cnt = (arr) => {
      const c = new Array(10).fill(0);
      for (let i = 0; i < arr.length; i++) c[arr[i]]++;
      return c;
    };
    const fLong = cnt(series), f10 = cnt(series.slice(-10)), f5 = cnt(series.slice(-5));
    const sw = series.slice(-cfg.structWin);
    const nw = sw.length || 1;
    let oddN = 0, bigN = 0;
    for (let i = 0; i < sw.length; i++) {
      if (sw[i] % 2 === 1) oddN++;
      if (sw[i] >= 5) bigN++;
    }
    const odd = oddN / nw, big = bigN / nw;

    // 单一位：30 期均值 3、标准差 1.64（0.1 概率的二项分布）
    const ML = longScale(series.length, 3, 1.64);
    const M10 = statScale(series.length, 10, 1, 0.95);
    const M5 = statScale(series.length, 5, 0.5, 0.67);

    const rows = [];
    for (let d = 0; d < 10; d++) {
      const sLong = c01((zs(fLong[d], ML.m, ML.s) + 2) / 4);
      const s10 = c01((zs(f10[d], M10.m, M10.s) + 2) / 4);
      const sm = c01((zs(f5[d], M5.m, M5.s) + 2) / 4);
      // 单一位平均 10 期才出一次，回补峰值放到 10 期
      const so = Math.exp(-Math.pow(om[d] - 10, 2) / (2 * 6 * 6));
      const dev = [
        d % 2 === 1 ? (0.5 - odd) / 0.5 : (odd - 0.5) / 0.5,
        d >= 5 ? (0.5 - big) / 0.5 : (big - 0.5) / 0.5,
      ];
      let acc = 0;
      for (const v of dev) acc += clamp(v, -1, 1);
      const ss = (acc / 2 + 1) / 2;
      const total = w.fLong * sLong + w.f10 * s10 + w.f5 * sm + w.omit * so + w.struct * ss;
      rows.push({
        d, score: total * 100,
        f5: f5[d], f10: f10[d], fLong: fLong[d], om: om[d],
        sLong, s10, sf5: sm, so, ss,
        label: labelOf(om[d], cfg.hotMax, cfg.warmMax),
      });
    }
    rows.sort((a, b) => (b.score - a.score) || (a.d - b.d));
    for (let i = 0; i < rows.length; i++) rows[i].rank = i + 1;
    return rows;
  }

  function orderOf(seq, cfg) {
    return computeScores(seq, cfg).map((r) => r.d);
  }

  /**
   * 逐期滚动回测：用第 i 期之前的数据选码，检查第 i 期 3 个号是否全在池内
   */
  function backtest(seq, cfg, start) {
    const from = start == null ? 30 : start;
    const res = {};
    for (let k = 3; k <= 8; k++) res[k] = { hit: 0, n: 0 };
    for (let i = from; i < seq.length; i++) {
      const order = orderOf(seq.slice(0, i), cfg);
      for (let k = 3; k <= 8; k++) {
        const pool = {};
        for (let j = 0; j < k; j++) pool[order[j]] = 1;
        const dr = seq[i];
        const all = (pool[dr[0]] === 1) && (pool[dr[1]] === 1) && (pool[dr[2]] === 1);
        res[k].n++;
        if (all) res[k].hit++;
      }
    }
    return res;
  }

  function comb(n, k) {
    let r = 1;
    for (let i = 1; i <= k; i++) r = (r * (n - k + i)) / i;
    return Math.round(r);
  }

  const api = {
    c01, zs, clamp,
    omission, freqOf, structShares, normalize, labelOf,
    computeScores, computePosScores, orderOf, backtest, comb,
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.D3Core = api;
})(typeof window !== 'undefined' ? window : globalThis);
