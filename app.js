'use strict';

/* ========================= 游戏定义 ========================= */
const D3 = window.D3Core;
const K8 = window.KL8;
const $ = (id) => document.getElementById(id);
const pad2 = (n) => String(n).padStart(2, '0');
const zoneOf = (n) => Math.floor((n - 1) / 10);

const DEF_W = { fLong: 25, f10: 15, f5: 15, omit: 20, struct: 25 };

/* ---------- 双算法并行（3D）----------
 * 两套权重同时跑，分别入库，看谁更容易命中。
 * 存储键是 (game, play, issue)，所以把算法名编码进 play：k6@hot / k6@cold。
 * 这样不用改表结构、不用动 Supabase。
 *   hot  = 只看近 10 期频次（追热）：380期回测 13.95%，四段 12.6/16.8/14.7/11.6
 *   cold = 冷号反向 + 遗漏回补    ：240期回测 14.58%，同期对照 
 * 两者 z 值均 < 1.96，统计上都不显著，只能靠真实记录慢慢比。
 * --------------------------------------------------- */
const ALGOS = {
  hot: {
    key: 'hot',
    name: '追热',
    desc: '只看近 10 期频次',
    win: 15,
    weights: { fLong: 0, f10: 100, f5: 0, omit: 0, struct: 0 },
  },
  cold: {
    key: 'cold',
    name: '冷号',
    desc: '冷号反向 + 遗漏回补',
    win: 200,
    weights: { fLong: -50, f10: 0, f5: 0, omit: 100, struct: 0 },
  },
};
const ALGO_KEYS = Object.keys(ALGOS);
// 老数据没有 @ 标记，它们的权重并不是 ALGOS.hot，不能混进任何一套算法的战绩里
const isTagged = (play) => String(play).indexOf('@') >= 0;
const algoOf = (play) => {
  const s = String(play);
  const i = s.indexOf('@');
  return i < 0 ? 'legacy' : s.slice(i + 1);
};
const basePlay = (play) => String(play).split('@')[0];
const playId = (k, algo) => `k${k}@${algo}`;

// 每个游戏可选的分析窗口（0 = 全部）
const WIN_OPTS = { fc3d: [100, 200, 300, 0], kl8: [15, 30, 50, 0] };
const WIN_DEF = { fc3d: 200, kl8: 50 };
const winLabel = (w) => (w === 0 ? '全部' : `近 ${w} 期`);

const GAMES = {
  fc3d: {
    key: 'fc3d',
    name: '福彩3D',
    logo: '3D',
    core: D3,
    ks: [6, 5, 4, 3],
    playDefault: 'k6',
    num: (r) => r.d,
    seqOf: (row) => row.d,
    fmt: (n) => String(n),
    hotMax: 2,
    warmMax: 6,
  },
  kl8: {
    key: 'kl8',
    name: '快乐8',
    logo: '8',
    core: K8,
    ks: [10, 8, 6, 4],
    playDefault: 'k10',
    num: (r) => r.n,
    seqOf: (row) => row.n,
    fmt: (n) => pad2(n),
    hotMax: 1,
    warmMax: 6,
  },
};

const WEIGHT_DEFS = [
  { key: 'fLong', name: '长周期频次' },
  { key: 'f10', name: '近10频次' },
  { key: 'f5', name: '近5动量' },
  { key: 'omit', name: '遗漏回补' },
  { key: 'struct', name: '结构欠出' },
];

/* ========================= 状态 ========================= */
const state = {
  game: 'fc3d',
  draws: { fc3d: [], kl8: [] },
  source: { fc3d: '', kl8: '' },
  preds: [],
  store: null,
  busy: false,
  g: {
    fc3d: { window: 200, structWin: 15, hotMax: 2, warmMax: 6, weights: { ...DEF_W } },
    kl8: { window: 50, structWin: 15, hotMax: 1, warmMax: 6, weights: { ...DEF_W } },
  },
  play: { fc3d: 'k6', kl8: 'k10' },
};

const G = () => GAMES[state.game];
const GS = () => state.g[state.game];

/* ========================= 计算 ========================= */
function cfgFor(game) {
  const g = state.g[game];
  return {
    weights: GAMES[game].core.normalize(g.weights),
    structWin: g.structWin,
    hotMax: g.hotMax,
    warmMax: g.warmMax,
  };
}

const seqAll = (game) => state.draws[game].map(GAMES[game].seqOf);

function seqWindow(game) {
  const s = seqAll(game);
  const w = state.g[game].window;
  return w > 0 ? s.slice(-w) : s;
}

function scoredFor(game) {
  return GAMES[game].core.computeScores(seqWindow(game), cfgFor(game));
}

function pickFor(game, order, k) {
  if (game === 'kl8') return K8.pick(order, k);
  return order.slice(0, k).sort((a, b) => a - b);
}

/* ========================= 小工具 ========================= */
let toastTimer = null;
function toast(msg, ms) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), ms || 1700);
}

function copyText(text) {
  const done = () => toast('已复制：' + text);
  if (navigator.clipboard && window.isSecureContext) {
    navigator.clipboard.writeText(text).then(done).catch(() => fallback(text, done));
  } else {
    fallback(text, done);
  }
}

function fallback(text, done) {
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  try { document.execCommand('copy'); done(); } catch (e) { toast('复制失败'); }
  document.body.removeChild(ta);
}

const el = (html) => {
  const d = document.createElement('div');
  d.innerHTML = html.trim();
  return d.firstElementChild;
};

/* ========================= 通用渲染 ========================= */
function renderHeader() {
  const g = G();
  document.body.dataset.game = state.game;
  $('logo').textContent = g.logo;

  const rows = state.draws[state.game];
  if (rows.length) {
    const last = rows[rows.length - 1];
    const first = rows[0];
    // 云端部署时可能只剩镜像里的旧缓存，过期了必须显眼提示
    const stale = Math.floor((Date.now() - new Date(last.date + 'T23:59:59+08:00').getTime()) / 86400000);
    $('meta').textContent =
      `${g.name} · ${first.issue} – ${last.issue} · 共 ${rows.length} 期 · 最新 ${last.issue}（${last.date}）`
      + (stale >= 1 ? ` · ⚠ 数据已 ${stale} 天未更新` : '');
  } else {
    $('meta').textContent = `${g.name} · 加载中…`;
  }

  const src = state.source[state.game];
  const st = $('sourceTag');
  st.textContent = src === 'live' ? '实时数据' : src === 'mem' ? '服务端缓存' : '本地缓存';
  st.className = 'tag ' + (src === 'live' ? 'live' : 'cache');

  const db = $('storeTag');
  if (state.store) {
    const fb = state.store.fellBack;
    db.textContent = fb
      ? '本地 SQLite（Supabase 失联）'
      : (state.store.mode === 'supabase' ? 'Supabase' : '本地 SQLite');
    db.className = 'tag db' + (fb ? ' warn' : '');
    db.title = fb
      ? ('Supabase 连不上，已自动改用本地 predictions.db 保存。原因：' + (state.store.reason || '未知'))
      : (state.store.mode === 'supabase' ? state.store.url : '未配置 Supabase，数据存本地');
  }
}

function renderWeights() {
  const g = GS();
  const box = $('weights');
  // 3D 的「长周期频次」默认取负值（冷号加分），滑块必须能表达负范围
  const negOk = state.game === 'fc3d';
  const rangeOf = (key) => (negOk && key === 'fLong'
    ? { min: -100, max: 60 }
    : { min: 0, max: 60 });
  const sig = state.game + ':' + (negOk ? 'n' : 'p');
  if (box.dataset.sig !== sig) {
    box.dataset.sig = sig;
    box.innerHTML = WEIGHT_DEFS.map((it) => {
      const r = rangeOf(it.key);
      return `
      <div class="wrow">
        <div class="top"><span>${it.name}</span><b data-w="${it.key}">0%</b></div>
        <input type="range" min="${r.min}" max="${r.max}" step="1" value="${g.weights[it.key]}" data-key="${it.key}">
      </div>`;
    }).join('');
    box.querySelectorAll('input[type="range"]').forEach((inp) => {
      inp.addEventListener('input', (e) => {
        state.g[state.game].weights[e.target.dataset.key] = Number(e.target.value);
        renderWeights();
        scheduleRender();
      });
    });
  }
  box.querySelectorAll('input[type="range"]').forEach((inp) => {
    const v = String(g.weights[inp.dataset.key]);
    if (inp.value !== v) inp.value = v;
  });
  const norm = G().core.normalize(g.weights);
  WEIGHT_DEFS.forEach((it) => {
    const b = box.querySelector(`b[data-w="${it.key}"]`);
    if (b) b.textContent = Math.round(norm[it.key] * 100) + '%';
  });
}

function syncControls() {
  const g = GS();
  const opts = WIN_OPTS[state.game];
  if (!opts.includes(g.window)) g.window = WIN_DEF[state.game];
  const sel = $('windowSel');
  if (sel.dataset.game !== state.game) {
    sel.innerHTML = opts.map((w) => `<option value="${w}">${winLabel(w)}</option>`).join('');
    sel.dataset.game = state.game;
  }
  sel.value = String(g.window);
  $('structSel').value = String(g.structWin);
  $('hotIn').value = g.hotMax;
  $('warmIn').value = g.warmMax;
}

/* ========================= 上期结算 ========================= */
const CN_NUM = ['', '一', '二', '三', '四', '五', '六', '七', '八', '九', '十'];
const playLabel = (game, k) => (game === 'fc3d' ? `${k} 码` : `选${CN_NUM[k] || k}`);
const settleId = (game) => 'settle' + (game === 'fc3d' ? '3d' : 'Kl8');

// 3D 组选6 单注 173 元；快乐8 用核心里的官方固定奖表
const P3D_ZUXUAN6 = 173;

function settleLast(game) {
  const draws = state.draws[game];
  if (!draws.length) return null;
  const ks = GAMES[game].ks;

  // 优先看「最近一期有真实预测记录、并且已经开奖」的期，
  // 而不是单纯的最新一期——否则隔了几天没打开，就看不到自己上次预测的结果了。
  const byIssue = {};
  state.preds.forEach((p) => {
    if (p.game !== game || p.source === 'backfill') return;
    (byIssue[p.issue] = byIssue[p.issue] || []).push(p);
  });
  let target = null;
  for (let i = draws.length - 1; i >= 0; i--) {
    const iss = String(draws[i].issue);
    if (byIssue[iss] && byIssue[iss].length >= ks.length) { target = draws[i]; break; }
  }

  const latest = draws[draws.length - 1];
  const draw = target || latest;
  const idx = draws.findIndex((d) => String(d.issue) === String(draw.issue));
  let rows, mode;
  if (target) {
    rows = byIssue[String(target.issue)].slice();
    mode = 'live';
  } else {
    // 完全没有历史记录时，用最新一期开奖前的数据重算一遍（回放，不写库）
    const pre = seqAll(game).slice(0, draws.length - 1);
    const w = state.g[game].window;
    rows = buildAllPredictions(game, w > 0 ? pre.slice(-w) : pre, String(latest.issue), 'replay');
    mode = 'replay';
  }
  const issue = String(draw.issue);
  rows.sort((a, b) => {
    const dk = ks.indexOf(kOf(a.play)) - ks.indexOf(kOf(b.play));
    return dk || (algoOf(a.play) > algoOf(b.play) ? 1 : algoOf(a.play) < algoOf(b.play) ? -1 : 0);
  });

  // 定位推荐不入库，这里用该期开奖前的数据回放一遍做对照
  let posTops = null;
  if (game === 'fc3d') {
    const pre = seqAll(game).slice(0, idx);
    const w = state.g.fc3d.window;
    const cfg = cfgFor('fc3d');
    posTops = [0, 1, 2].map((pos) => D3.computePosScores(w > 0 ? pre.slice(-w) : pre, pos, cfg).slice(0, 3).map((r) => r.d));
  }

  return {
    issue, date: draw.date, draw, rows, mode, posTops,
    gap: draws.length - 1 - idx,
    latestIssue: String(latest.issue),
  };
}

function posReplay(s) {
  if (!s.posTops) return null;
  const dr = s.draw.d;
  const [a, b, c] = s.posTops;
  const ok = [a.includes(dr[0]), b.includes(dr[1]), c.includes(dr[2])];
  const direct = a[0] === dr[0] && b[0] === dr[1] && c[0] === dr[2];
  return { tops: s.posTops, ok, direct, cost: 56, win: (direct ? 1040 : 0) + (ok.every(Boolean) ? 1040 : 0) };
}

function settleRows(game, s) {
  const out = [];
  if (game === 'fc3d') {
    const dr = s.draw.d;
    const distinct = dr[0] !== dr[1] && dr[1] !== dr[2] && dr[0] !== dr[2];
    for (const r of s.rows) {
      const k = kOf(r.play);
      const pool = new Set(r.numbers);
      const hit = dr.filter((x) => pool.has(x)).length;
      const covered = dr.every((x) => pool.has(x));
      const bets = D3.comb(k, 3);
      out.push({
        r, k, bets, cost: bets * 2, hit, cap: 3, algo: algoOf(r.play),
        win: distinct && covered ? P3D_ZUXUAN6 : 0,
        note: distinct ? '' : '组三形态，组选6不覆盖',
      });
    }
  } else {
    const set = new Set(s.draw.n);
    for (const r of s.rows) {
      const k = kOf(r.play);
      const hit = r.numbers.filter((n) => set.has(n)).length;
      out.push({
        r, k, bets: 1, cost: 2, hit, cap: k, note: '', algo: algoOf(r.play),
        win: (K8.PRIZE[k] && K8.PRIZE[k][hit]) || 0,
      });
    }
  }
  return out;
}

function cumulative(game) {
  const map = {};
  state.draws[game].forEach((d) => { map[String(d.issue)] = d; });
  const byIssue = {};
  state.preds.forEach((p) => {
    if (p.game !== game || p.source === 'backfill' || !map[p.issue]) return;
    (byIssue[p.issue] = byIssue[p.issue] || []).push(p);
  });
  const issues = Object.keys(byIssue);
  if (!issues.length) return null;
  let cost = 0, win = 0;
  issues.forEach((issue) => {
    settleRows(game, { draw: map[issue], rows: byIssue[issue] }).forEach((x) => {
      cost += x.cost;
      win += x.win;
    });
  });
  return { n: issues.length, cost, win };
}

// 两套算法各自的累计战绩（只算已开奖、有真实记录的期数）
function algoTotals(game) {
  if (game !== 'fc3d') return null;
  const map = {};
  state.draws[game].forEach((d) => { map[String(d.issue)] = d; });
  const out = {};
  ALGO_KEYS.forEach((a) => { out[a] = { n: 0, cost: 0, win: 0, hit: 0, full: 0, issues: new Set() }; });
  state.preds.forEach((p) => {
    if (p.game !== game || p.source === 'backfill') return;
    const d = map[p.issue];
    if (!d) return;
    if (!isTagged(p.play)) return;          // 无算法标记的老记录不计入任何一方
    const a = algoOf(p.play);
    if (!out[a]) return;
    const rows = settleRows(game, { draw: d, rows: [p] });
    rows.forEach((x) => {
      out[a].n++;
      out[a].cost += x.cost;
      out[a].win += x.win;
      out[a].hit += x.hit;
      if (x.hit === x.cap) out[a].full++;
      if (x.hit === x.cap - 1) out[a].near = (out[a].near || 0) + 1;
      out[a].issues.add(p.issue);
    });
  });
  ALGO_KEYS.forEach((a) => { out[a].issueCount = out[a].issues.size; delete out[a].issues; });
  return out;
}

function renderSettle(game) {
  const box = $(settleId(game));
  const meta = $('settleMeta' + (game === 'fc3d' ? '3d' : 'Kl8'));
  const s = settleLast(game);
  if (!s) {
    box.innerHTML = '<div class="empty-tip">还没有开奖数据</div>';
    meta.textContent = '';
    return;
  }
  const rows = settleRows(game, s);
  const isDual = game === 'fc3d' && rows.some((x) => isTagged(x.r.play));
  const algoUsed = isDual ? ALGO_KEYS : [null];
  const groups = algoUsed.map((a) => ({
    algo: a,
    list: a ? rows.filter((x) => x.algo === a) : rows.filter((x) => !isTagged(x.r.play)),
  })).filter((g) => g.list.length);
  const cost = rows.reduce((a, x) => a + x.cost, 0);
  const win = rows.reduce((a, x) => a + x.win, 0);
  const profit = win - cost;
  const cum = cumulative(game);
  const pr = game === 'fc3d' ? posReplay(s) : null;

  const balls = game === 'fc3d'
    ? s.draw.d.map((x) => `<span class="sball">${x}</span>`).join('')
    : s.draw.n.slice().sort((a, b) => a - b)
      .map((x) => `<span class="sball sm">${String(x).padStart(2, '0')}</span>`).join('');

  meta.textContent = (s.mode === 'live' ? '真实记录' : '回放（用开奖前数据重算）')
    + (s.gap > 0 ? ` · 距今 ${s.gap} 期（最新 ${s.latestIssue}）` : '');

  const rowHtml = (x) => {
    const pf = x.win - x.cost;
    const nums = x.r.numbers.map((n) => (game === 'kl8' ? String(n).padStart(2, '0') : n))
      .join(game === 'kl8' ? ' ' : '');
    return `<tr>
      <td>${playLabel(game, x.k)}</td>
      <td class="mono">${nums}</td>
      <td>${game === 'fc3d' ? `组选6复式 · ${x.bets} 注` : '单式 · 1 注'}</td>
      <td>${x.cost}</td>
      <td>${x.hit}/${x.cap}</td>
      <td>${x.win ? `<b class="win">${x.win}</b>` : '—'}</td>
      <td class="${pf > 0 ? 'win' : pf < 0 ? 'loss' : ''}">${pf > 0 ? '+' + pf : pf}</td>
    </tr>`;
  };

  const body = groups.map((g) => {
    const gc = g.list.reduce((a, x) => a + x.cost, 0);
    const gw = g.list.reduce((a, x) => a + x.win, 0);
    const gp = gw - gc;
    const head = g.algo ? `<tr class="algo-row"><td colspan="7">
        <b>${ALGOS[g.algo].name}</b> <span class="algo-desc">${ALGOS[g.algo].desc}</span>
        <span class="algo-sum">投入 ${gc} · 中奖 ${gw} · 盈亏 <b class="${gp > 0 ? 'win' : gp < 0 ? 'loss' : ''}">${gp > 0 ? '+' + gp : gp}</b></span>
      </td></tr>` : '';
    return head + g.list.map(rowHtml).join('');
  }).join('');

  // 两套算法谁赢
  let dualNote = '';
  if (isDual && groups.length === 2) {
    const stat = groups.map((g) => {
      const gc = g.list.reduce((a, x) => a + x.cost, 0);
      const gw = g.list.reduce((a, x) => a + x.win, 0);
      const hit = g.list.reduce((a, x) => a + x.hit, 0);
      return { algo: g.algo, profit: gw - gc, hit, win: gw };
    });
    const best = stat.slice().sort((a, b) => (b.profit - a.profit) || (b.hit - a.hit))[0];
    dualNote = `<div class="dual-note">本期：<b>${ALGOS[best.algo].name}</b> 胜出`
      + stat.map((x) => ` · ${ALGOS[x.algo].name} 命中 ${x.hit} 个/盈亏 ${x.profit > 0 ? '+' + x.profit : x.profit}`).join('')
      + '</div>';
  }

  // 累计对比表（哪套算法更容易命中，看这里）
  let dualTotal = '';
  if (game === 'fc3d') {
    const tot = algoTotals(game);
    const any = ALGO_KEYS.some((a) => tot[a].issueCount > 0);
    if (any) {
      const order = ALGO_KEYS.slice().sort((a, b) => (tot[b].win - tot[b].cost) - (tot[a].win - tot[a].cost));
      dualTotal = `<div class="dual-total">
        <div class="dt-title">两套算法累计对比 <span>（同一天同一期，各买各的）</span></div>
        <table class="dual-table">
          <thead><tr>
            <th>算法</th><th>期数</th><th>投入</th><th>中奖</th><th>盈亏</th><th>总命中</th><th>差一个就全中</th>
          </tr></thead>
          <tbody>${order.map((a) => {
            const t = tot[a];
            const pf = t.win - t.cost;
            return `<tr>
              <td><b>${ALGOS[a].name}</b><div class="dt-desc">${ALGOS[a].desc}</div></td>
              <td>${t.issueCount}</td>
              <td>${t.cost}</td>
              <td>${t.win}</td>
              <td class="${pf > 0 ? 'win' : pf < 0 ? 'loss' : ''}">${pf > 0 ? '+' + pf : pf}</td>
              <td>${t.hit}</td>
              <td>${t.near || 0}</td>
            </tr>`;
          }).join('')}</tbody>
        </table>
        <div class="dt-hint">期数太少时任何差距都可能是运气，至少要看 20 期以上再下结论。</div>
      </div>`;
    }
  }

  const zusan = game === 'fc3d' && rows.some((x) => x.note);
  box.innerHTML = `
    <div class="settle-head">
      <div class="settle-issue"><b>第 ${s.issue} 期</b><span>${s.date || ''}</span></div>
      <div class="settle-draw">${balls}</div>
    </div>
    <div class="table-wrap">
      <table class="settle-table">
        <thead><tr>
          <th>玩法</th><th>号码</th><th>投注方式</th><th>投入(元)</th><th>号码命中</th><th>中奖(元)</th><th>盈亏</th>
        </tr></thead>
        <tbody>${body}</tbody>
      </table>
    </div>
    ${dualNote}
    <div class="settle-sum">
      <div><span>合计投入</span><b>${cost} 元</b></div>
      <div><span>合计中奖</span><b class="${win ? 'win' : ''}">${win} 元</b></div>
      <div><span>本期盈亏</span><b class="${profit > 0 ? 'win' : profit < 0 ? 'loss' : ''}">${profit > 0 ? '+' + profit : profit} 元</b></div>
      ${cum ? `<div><span>累计（${cum.n} 期真实记录）</span><b class="${cum.win - cum.cost > 0 ? 'win' : cum.win - cum.cost < 0 ? 'loss' : ''}">${cum.win - cum.cost > 0 ? '+' + (cum.win - cum.cost) : cum.win - cum.cost} 元</b></div>` : ''}
    </div>
    ${dualTotal}
    ${pr ? `
    <div class="pos-replay">
      <div class="pr-title">定位回放 · 每位前 3 名 <span>（直选单式 1 注 2 元 + 直选复式 27 注 54 元）</span></div>
      <div class="pr-row">
        ${['百位', '十位', '个位'].map((nm, i) => `
          <span class="pr-item ${pr.ok[i] ? 'ok' : 'no'}">
            ${nm} <b>${pr.tops[i].join('')}</b>
            <i>开奖 ${s.draw.d[i]}</i>
            <em>${pr.ok[i] ? '中' : '未中'}</em>
          </span>`).join('')}
      </div>
      <div class="pr-sum">
        直选单式：${pr.direct ? '<b class="win">命中 1040 元</b>' : '未中'}
        <span class="dot">·</span>
        直选复式：覆盖 ${pr.ok.filter(Boolean).length}/3 位，${pr.win ? `<b class="win">中 1040 元</b>` : '奖金 0 元'}
        <span class="dot">·</span>
        投入 ${pr.cost} 元
        <span class="dot">·</span>
        盈亏 <b class="${pr.win - pr.cost > 0 ? 'win' : pr.win - pr.cost < 0 ? 'loss' : ''}">${pr.win - pr.cost > 0 ? '+' + (pr.win - pr.cost) : pr.win - pr.cost} 元</b>
      </div>
    </div>` : ''}
    <p class="note">
      ${game === 'fc3d'
        ? '3D 按组选6复式折算：k 个号展开 C(k,3) 注、每注 2 元，命中则中 1 注组选6（173 元）。开奖为组三或豹子形态时组选6不覆盖，奖金为 0。'
        : '快乐8 按单式 1 注 2 元折算，奖金取官方固定奖；选十中十、选九中九为浮动奖，这里按封顶值（500 万 / 25 万）计。'}
      ${zusan ? '<br>本期开奖为<b>组三</b>形态（含重复数字），组选6复式不覆盖这类号码，因此即使数字全在池内也不中奖。' : ''}
      ${s.gap > 0 ? `<br>这期之后还有 <b>${s.gap}</b> 期没有预测记录（程序当时没运行），那几期不参与任何统计。` : ''}
      <br><span class="variance-note">${varianceNote(game)}</span>
    </p>`;
}

// 说明当前玩法的波动有多大 —— 用来区分"运气差"和"方法失效"
function varianceNote(game) {
  if (game === 'fc3d') {
    const p = randomFullRate('fc3d', 6) * 100;
    const n = Math.ceil(Math.log(0.05) / Math.log(1 - p / 100));
    return `6 码组选6 全中概率 ${p.toFixed(1)}%，平均约 ${n} 期才中 1 次；`
      + `连续 10 期不中的概率仍有 ${(Math.pow(1 - p / 100, 10) * 100).toFixed(0)}%。短期连输是常态，不是方法失灵。`;
  }
  return `快乐8 各玩法返奖率都是 57%，差别只在波动：选十标准差约 1675，选四约 5.3。`
    + `选十的中十概率只有 ${fmtRate(randomFullRate('kl8', 10))}，几乎不可能开出来；`
    + `选四则持续小额来回，更容易看清真实返奖率。`;
}

/* ========================= 累计盈亏曲线 ========================= */
function plId(game) { return 'plBox' + (game === 'fc3d' ? '3d' : 'Kl8'); }

function plReal(game) {
  const map = {};
  state.draws[game].forEach((d) => { map[String(d.issue)] = d; });
  const byIssue = {};
  state.preds.forEach((p) => {
    if (p.game !== game || p.source === 'backfill' || !map[p.issue]) return;
    (byIssue[p.issue] = byIssue[p.issue] || []).push(p);
  });
  let cost = 0, win = 0;
  return Object.keys(byIssue).sort().map((issue) => {
    const rows = settleRows(game, { draw: map[issue], rows: byIssue[issue] });
    const c = rows.reduce((a, x) => a + x.cost, 0);
    const w = rows.reduce((a, x) => a + x.win, 0);
    cost += c; win += w;
    return { issue, cost: c, win: w, totalCost: cost, totalWin: win, profit: win - cost };
  });
}

function plBacktest(game, n) {
  const draws = state.draws[game];
  if (draws.length < 2) return [];
  const start = Math.max(1, draws.length - n);
  const wn = state.g[game].window;
  const all = draws.map((r) => (game === 'fc3d' ? r.d : r.n));
  let cost = 0, win = 0;
  const out = [];
  for (let i = start; i < draws.length; i++) {
    const seq = wn > 0 ? all.slice(Math.max(0, i - wn), i) : all.slice(0, i);
    const preds = buildPredictions(game, seq, draws[i].issue, 'backtest');
    const rows = settleRows(game, { draw: draws[i], rows: preds });
    const c = rows.reduce((a, x) => a + x.cost, 0);
    const w = rows.reduce((a, x) => a + x.win, 0);
    cost += c; win += w;
    out.push({ issue: String(draws[i].issue), cost: c, win: w, totalCost: cost, totalWin: win, profit: win - cost });
  }
  return out;
}

function plGet(game, mode) {
  if (mode !== 'bt') return plReal(game);
  state._plc = state._plc || {};
  const key = `${game}|${JSON.stringify(state.g[game])}`;
  if (!state._plc[key]) state._plc[key] = plBacktest(game, 60);
  return state._plc[key];
}

function plSvg(pts) {
  const W = 900, H = 250, L = 58, R = 18, T = 18, B = 32;
  const iw = W - L - R, ih = H - T - B;
  const vals = pts.map((p) => p.profit);
  let lo = Math.min.apply(null, [0].concat(vals));
  let hi = Math.max.apply(null, [0].concat(vals));
  if (lo === hi) { lo -= 10; hi += 10; }
  const pad = (hi - lo) * 0.14;
  lo -= pad; hi += pad;
  const X = (i) => (pts.length <= 1 ? L + iw / 2 : L + (iw * i) / (pts.length - 1));
  const Y = (v) => T + ih - (ih * (v - lo)) / (hi - lo);

  let g = '';
  for (let k = 0; k <= 4; k++) {
    const v = lo + ((hi - lo) * k) / 4;
    const y = Y(v);
    g += `<line x1="${L}" y1="${y}" x2="${W - R}" y2="${y}" class="tgrid"/>`;
    g += `<text x="${L - 8}" y="${y + 3.5}" class="tylab" text-anchor="end">${Math.round(v)}</text>`;
  }
  g += `<line x1="${L}" y1="${Y(0)}" x2="${W - R}" y2="${Y(0)}" class="tzero"/>`;
  if (pts.length > 1) {
    g += `<polyline class="tline" points="${pts.map((p, i) => `${X(i)},${Y(p.profit)}`).join(' ')}"/>`;
  }
  pts.forEach((p, i) => {
    const c = p.profit > 0 ? ' up' : p.profit < 0 ? ' down' : '';
    g += `<circle cx="${X(i)}" cy="${Y(p.profit)}" r="3" class="pl-dot${c}"/>`;
  });
  const idxs = pts.length <= 2 ? pts.map((_, i) => i)
    : [0, Math.floor((pts.length - 1) / 2), pts.length - 1];
  idxs.forEach((i) => {
    const anchor = i === 0 && pts.length > 1 ? 'start' : i === pts.length - 1 && pts.length > 1 ? 'end' : 'middle';
    g += `<text x="${X(i)}" y="${H - 9}" class="txlab" text-anchor="${anchor}">${String(pts[i].issue).slice(-3)}</text>`;
  });
  const last = pts[pts.length - 1];
  if (last) {
    const cls = last.profit > 0 ? 'win' : last.profit < 0 ? 'loss' : '';
    g += `<text x="${X(pts.length - 1)}" y="${Y(last.profit) - 9}" class="pl-last ${cls}" text-anchor="end">${last.profit > 0 ? '+' : ''}${last.profit}</text>`;
  }
  return `<svg viewBox="0 0 ${W} ${H}" class="trend-svg" preserveAspectRatio="xMidYMid meet">${g}</svg>`;
}

function plTheory(game) {
  if (game === 'fc3d') {
    const wins = (D3.comb(6, 3) + D3.comb(5, 3) + D3.comb(4, 3) + D3.comb(3, 3)) * 6 / 1000;
    return (wins * P3D_ZUXUAN6) / 70;
  }
  const ks = GAMES.kl8.ks;
  return ks.reduce((a, k) => a + K8.ev(k), 0) / (ks.length * 2);
}

function renderPL(game) {
  const box = $(plId(game));
  if (!box) return;
  const sfx = game === 'fc3d' ? '3d' : 'Kl8';
  const mode = state.plMode || 'real';
  ['plReal' + sfx, 'plBt' + sfx].forEach((id) => {
    const el = $(id);
    if (el) el.classList.toggle('on', (id.indexOf('Real') > 0) === (mode === 'real'));
  });

  const pts = plGet(game, mode);
  if (!pts.length) {
    box.innerHTML = `<div class="empty-tip">${mode === 'bt'
      ? '历史数据不足，无法回测。'
      : '还没有已开奖的真实记录。今晚开奖后这里才开始累计；也可以点上面的「回测 60 期」先看看曲线。'}</div>`;
    return;
  }
  const last = pts[pts.length - 1];
  const per = pts.map((p, i) => p.profit - (i ? pts[i - 1].profit : 0));
  const best = Math.max.apply(null, per);
  const worst = Math.min.apply(null, per);
  const cls = (v) => (v > 0 ? 'win' : v < 0 ? 'loss' : '');
  const sg = (v) => (v > 0 ? '+' : '') + v;

  box.innerHTML = `
    <div class="pl-sum">
      <div><span>期数</span><b>${pts.length}</b></div>
      <div><span>总投入</span><b>${last.totalCost} 元</b></div>
      <div><span>总中奖</span><b>${last.totalWin} 元</b></div>
      <div><span>累计盈亏</span><b class="${cls(last.profit)}">${sg(last.profit)} 元</b></div>
      <div><span>单期最佳</span><b class="win">${sg(best)}</b></div>
      <div><span>单期最差</span><b class="loss">${worst}</b></div>
    </div>
    <div class="chart-head">
      <div class="chart-title">${mode === 'bt' ? '回测' : '累计'}盈亏走势（近 ${pts.length} 期）</div>
      <div class="chart-hint">横轴开奖期号，纵轴累计盈亏（元）；虚线为盈亏平衡线</div>
    </div>
    <div class="trend-box">${plSvg(pts)}</div>
    <p class="note">${mode === 'bt'
      ? '回测：用每期开奖前的数据、按当前规则重算，<b>不写入数据库</b>，也不进历史准度统计。它只反映规则本身的长期表现，不代表未来收益。'
      : '只统计数据库里真实存在且已开奖的预测记录，没预测过的期数不会出现。'}
      <br>样本返奖率 <b>${last.totalCost ? (last.totalWin / last.totalCost * 100).toFixed(1) : '0.0'}%</b>
      · 这套玩法的理论返奖率约 <b>${(plTheory(game) * 100).toFixed(1)}%</b>（长期应该贴着理论值，短期波动很正常）。
      <br><span class="variance-note">${randomBenchNote(game)}</span></p>`;
}

// 算法与"闭眼随机选"的实测对照 —— 这行是判断算法有没有用的唯一标准
function randomBenchNote(game) {
  const k = game === 'fc3d' ? 6 : 10;
  const p = randomFullRate(game, k) * 100;
  const hit = game === 'fc3d' ? 1.80 : 2.50;   // 随机选 6 码 / 选十 的期望命中
  return `随机基准：闭眼选 ${k} 个，${game === 'fc3d' ? '6 码' : '选十'}平均命中 ${hit.toFixed(2)} 个、全中概率 ${fmtRate(p / 100)}。`
    + `240 期滚动回测显示本算法的中奖率落在随机的 5%–95% 区间内（即<b>没有统计优势</b>）——这不是缺陷，`
    + `任何选号算法面对独立随机开奖都不可能超过随机期望。上方曲线贴近理论返奖率才是正常表现。`;
}

/* ========================= 推理过程 ========================= */
const pct = (x) => (x * 100).toFixed(1) + '%';

function stepHtml(no, title, body) {
  return `<div class="rs-step">
    <span class="rs-no">${no}</span>
    <div class="rs-body"><div class="rs-t">${title}</div><p>${body}</p></div>
  </div>`;
}

function pickRowHtml(num, label, reason) {
  return `<div class="rs-pick"><span class="rs-chip ${label}">${num}</span><span class="rs-txt">${reason}</span></div>`;
}

function topBy(arr, key, n, desc) {
  const c = [...arr].sort((a, b) => (desc ? b[key] - a[key] : a[key] - b[key]));
  return c.slice(0, n);
}

function renderReasoning3d(scored) {
  const g = GS();
  const cfg = cfgFor('fc3d');
  const seq = seqWindow('fc3d');
  const draws = state.draws.fc3d;
  const st = D3.structShares(seq.slice(-cfg.structWin));
  const nLong = seq.length;
  const n10 = Math.min(10, seq.length);
  const n5 = Math.min(5, seq.length);
  const top = scored.slice(0, 6);
  const d0 = draws[Math.max(0, draws.length - seq.length)] || draws[0];
  const d1 = draws[draws.length - 1];

  const hot = topBy(scored, 'fLong', 3, true);
  const cold = topBy(scored, 'fLong', 3, false);
  const dry = topBy(scored, 'om', 3, true);
  const rebound = scored.filter((r) => r.om >= 4 && r.om <= 9).sort((a, b) => a.d - b.d);
  const shortRoute = st.route.indexOf(Math.min(...st.route));
  const wn = cfg.weights;

  const why = (r) => {
    const cand = [
      { v: r.so, t: `遗漏 ${r.om} 期，处在回补区间` },
      { v: r.ss, t: `${r.d % 3} 路号近 ${cfg.structWin} 期偏少` },
      { v: r.sLong, t: `窗口内出现 ${r.fLong} 次` },
      { v: r.s10, t: `近 ${n10} 期出现 ${r.f10} 次` },
      { v: r.sf5, t: `近 ${n5} 期出现 ${r.f5} 次` },
    ].sort((a, b) => b.v - a.v);
    return cand[0].t + '；' + cand[1].t;
  };

  $('reasonMeta3d').textContent =
    `基于最近 ${seq.length} 期 · 更新于 ${new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}`;

  $('reason3d').innerHTML =
    stepHtml(1, '取数与统计口径',
      `分析窗口取最近 <b>${seq.length}</b> 期（${d0.date} 至 ${d1.date}），结构对比只用其中最近 <b>${cfg.structWin}</b> 期。` +
      `窗口内每个数字的理论出现次数约 <b>${(seq.length * 0.3).toFixed(0)}</b> 次。`) +
    stepHtml(2, '热号与冷号',
      `窗口 ${nLong} 期内出现最多的是 ${hot.map((r) => `<b>${r.d}</b>（${r.fLong} 次）`).join('、')}；` +
      `最少的是 ${cold.map((r) => `<b>${r.d}</b>（${r.fLong} 次）`).join('、')}。理论均值 ${(nLong * 0.3).toFixed(1)} 次。`) +
    stepHtml(3, '遗漏分布',
      `当前遗漏最久的是 ${dry.map((r) => `<b>${r.d}</b>（${r.om} 期）`).join('、')}。` +
      `模型认为遗漏 6 期附近回补价值最高，落在 4–9 期区间的有 ${rebound.length ? rebound.map((r) => r.d).join('、') : '暂无'}。`) +
    stepHtml(4, '结构偏差',
      `近 ${cfg.structWin} 期：奇数 ${pct(st.odd)}（理论 50%）、大数 ${pct(st.big)}（50%）、` +
      `0/1/2 路分别 ${st.route.map(pct).join(' / ')}（各 33.3%）。` +
      `其中 <b>${shortRoute} 路</b>偏少，模型会给该路号码加分。`) +
    stepHtml(5, '加权结论',
      `按当前权重（长周期 <b>${Math.round(wn.fLong * 100)}%</b>、近10 <b>${Math.round(wn.f10 * 100)}%</b>、` +
      `近5 <b>${Math.round(wn.f5 * 100)}%</b>、遗漏 <b>${Math.round(wn.omit * 100)}%</b>、结构 <b>${Math.round(wn.struct * 100)}%</b>）加权后，` +
      `前 6 名是 ${top.map((r) => `<b>${r.d}</b>`).join('、')}。`) +
    `<div class="rs-picks">${top.map((r) => pickRowHtml(r.d, r.label, why(r))).join('')}</div>`;
}

function renderReasoningKl8(scored) {
  const g = GS();
  const cfg = cfgFor('kl8');
  const seq = seqWindow('kl8');
  const draws = state.draws.kl8;
  const st = K8.structShares(seq.slice(-cfg.structWin));
  const nLong = seq.length;
  const n10 = Math.min(10, seq.length);
  const n5 = Math.min(5, seq.length);
  const w = cfg.weights;

  const order = scored.map((r) => r.n);
  const picks = K8.pick(order, 10);
  const byN = {};
  scored.forEach((r) => { byN[r.n] = r; });

  const d0 = draws[Math.max(0, draws.length - seq.length)] || draws[0];
  const d1 = draws[draws.length - 1];
  const hot = topBy(scored, 'fLong', 3, true);
  const cold = topBy(scored, 'fLong', 3, false);
  const dry = topBy(scored, 'om', 3, true);
  const rebound = scored.filter((r) => r.om >= 5 && r.om <= 10).sort((a, b) => a.n - b.n);
  const zoneMin = st.zone.indexOf(Math.min(...st.zone));
  const zonesUsed = new Set(picks.map(zoneOf)).size;
  const bigCount = picks.filter((n) => n >= 41).length;
  const oddCount = picks.filter((n) => n % 2 === 1).length;

  const why = (r) => {
    const z = zoneOf(r.n);
    const cand = [
      { v: r.so, t: `遗漏 ${r.om} 期，处在回补区间` },
      { v: r.ss, t: `${z * 10 + 1}–${z * 10 + 10} 区近 ${cfg.structWin} 期偏少` },
      { v: r.sLong, t: `窗口内出现 ${r.fLong} 次` },
      { v: r.s10, t: `近 ${n10} 期出现 ${r.f10} 次` },
      { v: r.sf5, t: `近 ${n5} 期出现 ${r.f5} 次` },
    ].sort((a, b) => b.v - a.v);
    return cand[0].t;
  };

  $('reasonMetaKl8').textContent =
    `基于最近 ${seq.length} 期 · 更新于 ${new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}`;

  $('reasonKl8').innerHTML =
    stepHtml(1, '取数与统计口径',
      `分析窗口取最近 <b>${seq.length}</b> 期（${d0.date} 至 ${d1.date}），结构对比只用其中最近 <b>${cfg.structWin}</b> 期。` +
      `窗口内每个号码的理论出现次数约 <b>${(seq.length * 0.25).toFixed(1)}</b> 次。`) +
    stepHtml(2, '热号与冷号',
      `窗口 ${nLong} 期内出现最多的是 ${hot.map((r) => `<b>${String(r.n).padStart(2, '0')}</b>（${r.fLong} 次）`).join('、')}；` +
      `最少的是 ${cold.map((r) => `<b>${String(r.n).padStart(2, '0')}</b>（${r.fLong} 次）`).join('、')}。理论均值 ${(nLong * 0.25).toFixed(1)} 次。`) +
    stepHtml(3, '遗漏分布',
      `当前遗漏最久的是 ${dry.map((r) => `<b>${String(r.n).padStart(2, '0')}</b>（${r.om} 期）`).join('、')}。` +
      `模型认为遗漏 7 期附近回补价值最高，落在 5–10 期区间的有 ${rebound.length ? rebound.slice(0, 12).map((r) => String(r.n).padStart(2, '0')).join('、') : '暂无'}。`) +
    stepHtml(4, '结构偏差',
      `近 ${cfg.structWin} 期：奇数 ${pct(st.odd)}（理论 50%）、大数 ${pct(st.big)}（50%）、` +
      `0/1/2 路分别 ${st.route.map(pct).join(' / ')}。区间上 <b>${zoneMin * 10 + 1}–${zoneMin * 10 + 10} 区</b>出号最少，模型会给该区加分。`) +
    stepHtml(5, '组合约束',
      `按权重（长周期 <b>${Math.round(w.fLong * 100)}%</b>、近10 <b>${Math.round(w.f10 * 100)}%</b>、` +
      `近5 <b>${Math.round(w.f5 * 100)}%</b>、遗漏 <b>${Math.round(w.omit * 100)}%</b>、结构 <b>${Math.round(w.struct * 100)}%</b>）排序后，` +
      `再施加选号约束：单区最多 3 个、至少覆盖 ${Math.ceil(10 * 0.6)} 个区、大数占比 30%–70%。` +
      `最终选十组合覆盖 <b>${zonesUsed}</b>/8 个区，大数 <b>${bigCount}</b> 个、奇数 <b>${oddCount}</b> 个。`) +
    `<div class="rs-picks two">${picks.map((n) => pickRowHtml(String(n).padStart(2, '0'), byN[n].label, why(byN[n]))).join('')}</div>`;
}

/* ========================= 定位分析（百/十/个） ========================= */
const POS_NAME = ['百位', '十位', '个位'];

function miniTrendSvg(vals, issues, avg) {
  const W = 320, H = 132, L = 22, R = 6, T = 10, B = 20;
  const iw = W - L - R, ih = H - T - B;
  const n = vals.length, yMax = 9;
  const X = (i) => (n <= 1 ? L + iw / 2 : L + (iw * i) / (n - 1));
  const Y = (v) => T + ih - (ih * v) / yMax;
  let g = '';
  [0, 3, 6, 9].forEach((v) => {
    g += `<line x1="${L}" y1="${Y(v)}" x2="${W - R}" y2="${Y(v)}" class="tgrid"/>`;
    g += `<text x="${L - 6}" y="${Y(v) + 3.5}" class="tylab" text-anchor="end">${v}</text>`;
  });
  if (avg != null) g += `<line x1="${L}" y1="${Y(avg)}" x2="${W - R}" y2="${Y(avg)}" class="texpect"/>`;
  if (n > 1) {
    g += `<polyline class="tline" points="${vals.map((v, i) => `${X(i)},${Y(v)}`).join(' ')}"/>`;
  }
  vals.forEach((v, i) => {
    g += `<circle cx="${X(i)}" cy="${Y(v)}" r="2.6" class="tdot"/>`;
    if (n <= 14) g += `<text x="${X(i)}" y="${Y(v) - 6}" class="tvlab" text-anchor="middle">${v}</text>`;
  });
  if (n) {
    g += `<text x="${L}" y="${H - 5}" class="txlab" text-anchor="start">${String(issues[0]).slice(-3)}</text>`;
    g += `<text x="${W - R}" y="${H - 5}" class="txlab" text-anchor="end">${String(issues[n - 1]).slice(-3)}</text>`;
  }
  return `<svg viewBox="0 0 ${W} ${H}" class="trend-svg" preserveAspectRatio="xMidYMid meet">${g}</svg>`;
}

function renderPositions3d() {
  const seq = seqWindow('fc3d');
  const cfg = cfgFor('fc3d');
  const draws = state.draws.fc3d;
  if (!seq.length) return;

  $('posMeta3d').textContent =
    `窗口 ${seq.length} 期 · 每位每个数字理论出现 ${(seq.length / 10).toFixed(1)} 次`;

  const tops = [];
  for (let pos = 0; pos < 3; pos++) {
    const rows = D3.computePosScores(seq, pos, cfg);
    const top3 = rows.slice(0, 3);
    tops.push(top3.map((r) => r.d));

    const tail = seq.slice(-24);
    const vals = tail.map((r) => r[pos]);
    const issues = draws.slice(-24).map((r) => r.issue);
    const recent = seq.slice(-10).map((r) => r[pos]);

    const sw = seq.slice(-cfg.structWin).map((r) => r[pos]);
    const nw = sw.length || 1;
    const oddPct = sw.filter((x) => x % 2 === 1).length / nw;
    const bigPct = sw.filter((x) => x >= 5).length / nw;

    const hot = topBy(rows, 'fLong', 2, true);
    const cold = topBy(rows, 'fLong', 2, false);
    const dry = topBy(rows, 'om', 1, true)[0];

    const why = top3.map((r) => {
      const cand = [
        { v: r.so, t: `遗漏 ${r.om} 期` },
        { v: r.sLong, t: `窗口内 ${r.fLong} 次` },
        { v: r.ss, t: '结构偏少' },
        { v: r.s10, t: `近10期 ${r.f10} 次` },
        { v: r.sf5, t: `近5期 ${r.f5} 次` },
      ].sort((a, b) => b.v - a.v);
      return `<li><b>${r.d}</b><span>${cand[0].t}；${cand[1].t}</span></li>`;
    }).join('');

    $('posCard' + pos).innerHTML = `
      <div class="pos-head">
        <b>${POS_NAME[pos]}</b>
        <span class="pos-top3">${top3.map((r) => r.d).join(' · ')}</span>
      </div>
      <div class="pos-chart">${miniTrendSvg(vals, issues, 4.5)}</div>
      <div class="pos-recent">近 10 期 <em>${recent.join(' ')}</em></div>
      <ul class="pos-why">${why}</ul>
      <div class="pos-stat">最热 ${hot.map((r) => `${r.d}(${r.fLong})`).join(' ')} · 最冷 ${cold.map((r) => `${r.d}(${r.fLong})`).join(' ')} · 最久遗漏 ${dry.d}(${dry.om}期)</div>
      <div class="pos-stat">近 ${cfg.structWin} 期 奇 ${pct(oddPct)} / 大 ${pct(bigPct)}（理论各 50%）· 虚线为理论均值 4.5</div>`;
  }

  const direct = tops.map((t) => t[0]);
  $('posSum').innerHTML = `
    <div class="ps-item"><span>直选参考（每位第 1 名）</span><b class="ps-code">${direct.join(' ')}</b></div>
    <div class="ps-item"><span>定位复式 3×3×3</span><b>百 ${tops[0].join('')} / 十 ${tops[1].join('')} / 个 ${tops[2].join('')}</b></div>
    <div class="ps-item"><span>组合注数</span><b>27 注（每位 3 个号）</b></div>`;
}

/* ========================= 3D 视图 ========================= */

// 两套算法的当前推荐（各自用自己的窗口和权重，互不影响）
function dualRecs3d() {
  const seq = seqAll('fc3d');
  const out = {};
  for (const key of ALGO_KEYS) {
    const A = ALGOS[key];
    const cfg = {
      weights: D3.normalize(A.weights),
      structWin: state.g.fc3d.structWin,
      hotMax: state.g.fc3d.hotMax,
      warmMax: state.g.fc3d.warmMax,
    };
    const scored = D3.computeScores(seq.slice(-A.win), cfg);
    out[key] = { order: scored.map((r) => r.d), scored };
  }
  return out;
}

function renderDual3d() {
  const box = $('dualGrid3d');
  if (!box) return;
  const d = dualRecs3d();
  box.innerHTML = ALGO_KEYS.map((key) => {
    const A = ALGOS[key];
    const order = d[key].order;
    const chips = order.slice(0, 6).sort((a, b) => a - b);
    const byNum = {};
    d[key].scored.forEach((r) => { byNum[r.d] = r; });
    return `<div class="dual-card">
      <div class="dc-head"><b>${A.name}</b><span>${A.desc} · 近${A.win}期</span></div>
      <div class="rc-chips">${chips.map((x) => `<span class="chip ${byNum[x].label}">${x}</span>`).join('')}</div>
      <div class="dc-rows">
        ${[5, 4, 3].map((k) => `<div><span>${k} 码</span><b class="mono">${order.slice(0, k).sort((a, b) => a - b).join(' ')}</b></div>`).join('')}
      </div>
      <div class="dc-foot" data-copy="${chips.join(' ')}">点击复制 6 码</div>
    </div>`;
  }).join('');
  box.querySelectorAll('.dc-foot').forEach((el) => {
    el.addEventListener('click', () => copyText(el.dataset.copy));
  });
}

function render3D(scored) {
  const order = scored.map((r) => r.d);
  const byNum = {};
  scored.forEach((r) => { byNum[r.d] = r; });

  $('recGrid3d').innerHTML = [6, 5, 4, 3].map((k, i) => {
    const codes = order.slice(0, k).sort((a, b) => a - b);
    const rate = Math.pow(k / 10, 3) * 100;
    const zu6 = D3.comb(k, 3);
    const zu3 = k * (k - 1);
    return `
      <div class="rec-card${i === 0 ? ' first' : ''}" data-codes="${codes.join(' ')}" title="点击复制">
        <div class="rc-head">
          <span class="rc-title">${k} 码</span>
          <span class="rc-rate">覆盖 ${rate.toFixed(1)}%</span>
        </div>
        <div class="rc-chips">${codes.map((d) => `<span class="chip ${byNum[d].label}">${d}</span>`).join('')}</div>
        <div class="rc-cost">组六 <b>${zu6}</b> 注 / ${zu6 * 2} 元<br>组三 <b>${zu3}</b> 注 / ${zu3 * 2} 元</div>
      </div>`;
  }).join('');
  bindRecCards('recGrid3d');

  const c6 = order.slice(0, 6);
  const odd = c6.filter((d) => d % 2 === 1).length;
  const big = c6.filter((d) => d >= 5).length;
  const rc = [0, 0, 0];
  c6.forEach((d) => rc[d % 3]++);
  $('recFoot3d').innerHTML =
    `6 码形态：奇 <b>${odd}</b> / 偶 <b>${6 - odd}</b> · 大 <b>${big}</b> / 小 <b>${6 - big}</b>` +
    ` · 0路 <b>${rc[0]}</b> · 1路 <b>${rc[1]}</b> · 2路 <b>${rc[2]}</b>`;

  renderAttr('attrBox3d', allSeq3d(), [
    { title: '奇偶', ideal: 0.5, rows: [
      { label: '奇', pick: (d) => d % 2 === 1, cls: 'fill-hot' },
      { label: '偶', pick: (d) => d % 2 === 0, cls: 'fill-cold' }] },
    { title: '大小', ideal: 0.5, rows: [
      { label: '大', pick: (d) => d >= 5, cls: 'fill-hot' },
      { label: '小', pick: (d) => d < 5, cls: 'fill-cold' }] },
    { title: '012 路', ideal: 1 / 3, rows: [
      { label: '0路', pick: (d) => d % 3 === 0, cls: 'fill-hot' },
      { label: '1路', pick: (d) => d % 3 === 1, cls: 'fill-warm' },
      { label: '2路', pick: (d) => d % 3 === 2, cls: 'fill-cold' }] },
  ]);

  const last10 = state.draws.fc3d.slice(-10).reverse();
  $('recent3d').innerHTML = last10.map((r) => {
    const oddN = r.d.filter((d) => d % 2 === 1).length;
    const bigN = r.d.filter((d) => d >= 5).length;
    const rc2 = [0, 0, 0];
    r.d.forEach((d) => rc2[d % 3]++);
    return `<div class="rrow">
      <span class="iss">${r.issue}</span>
      <span class="digits">${r.d.map((d) => `<span>${d}</span>`).join('')}</span>
      <span class="shape">${oddN}奇${3 - oddN}偶 · ${bigN}大${3 - bigN}小 · ${rc2.join(':')}</span>
    </div>`;
  }).join('');

  $('tableHint3d').textContent =
    `分析窗口 ${GS().window === 0 ? '全部' : '近' + GS().window + '期'} · 结构窗口 近${GS().structWin}期`;
  $('scoreBody3d').innerHTML = scored.map((r) => `
    <tr>
      <td>${r.rank}</td>
      <td><span class="dnum ${r.label}">${r.d}</span></td>
      <td>${r.d % 3} 路</td>
      <td>${r.d >= 5 ? '大' : '小'}</td>
      <td>${r.d % 2 ? '奇' : '偶'}</td>
      <td>${r.f5}</td><td>${r.f10}</td><td>${r.fLong}</td><td>${r.om}</td>
      <td><span class="badge ${r.label}">${{ hot: '热', warm: '温', cold: '冷' }[r.label]}</span></td>
      <td><div class="score-cell">
        <div class="track"><i class="fill-${r.label}" style="width:${r.score.toFixed(1)}%"></i></div>
        <em>${r.score.toFixed(1)}</em>
      </div></td>
    </tr>`).join('');

  renderReasoning3d(scored);
  renderPositions3d();
}

function allSeq3d() {
  return state.draws.fc3d.map((r) => r.d);
}

/* ========================= 快乐8 视图 ========================= */
function renderKl8(scored) {
  const order = scored.map((r) => r.n);
  const byNum = {};
  scored.forEach((r) => { byNum[r.n] = r; });

  $('recGridKl8').innerHTML = [10, 8, 6, 4].map((k, i) => {
    const picks = K8.pick(order, k);
    const rate = K8.anyPrize(k) * 100;
    return `
      <div class="rec-card${i === 0 ? ' first' : ''}" data-codes="${picks.map(pad2).join(' ')}" title="点击复制">
        <div class="rc-head">
          <span class="rc-title">选${k} · ${k} 码</span>
          <span class="rc-rate">中奖率 ${rate.toFixed(1)}%</span>
        </div>
        <div class="rc-chips">${picks.map((n) => `<span class="chip ${byNum[n].label}">${pad2(n)}</span>`).join('')}</div>
        <div class="rc-cost">单注 <b>2</b> 元 · 期望回报 <b>${K8.ev(k).toFixed(2)}</b> 元</div>
      </div>`;
  }).join('');
  bindRecCards('recGridKl8');

  const top = K8.pick(order, 10);
  const zc = new Set(top.map(zoneOf)).size;
  const big = top.filter((n) => n >= 41).length;
  const odd = top.filter((n) => n % 2 === 1).length;
  $('recFootKl8').innerHTML =
    `选十组合形态：覆盖区间 <b>${zc}</b>/8 · 大数 <b>${big}</b> / 小数 <b>${10 - big}</b>` +
    ` · 奇数 <b>${odd}</b> / 偶数 <b>${10 - odd}</b>`;

  let html = '';
  for (let z = 0; z < 8; z++) {
    const lo = z * 10 + 1, hi = z * 10 + 10;
    html += `<div class="mlabel">${pad2(lo)}-${hi}</div>`;
    for (let n = lo; n <= hi; n++) {
      const r = byNum[n];
      const tip = `${pad2(n)} · 遗漏${r.om} · 窗口内${r.fLong}次 · 评分${r.score.toFixed(1)}`;
      html += `<div class="ball ${r.label}" title="${tip}"><b>${pad2(n)}</b><i>${r.om}</i></div>`;
    }
  }
  $('matrix').innerHTML = html;

  renderAttr('attrBoxKl8', state.draws.kl8.map((r) => r.n), [
    { title: '奇偶', ideal: 0.5, rows: [
      { label: '奇', pick: (d) => d % 2 === 1, cls: 'fill-hot' },
      { label: '偶', pick: (d) => d % 2 === 0, cls: 'fill-cold' }] },
    { title: '大小', ideal: 0.5, rows: [
      { label: '大', pick: (d) => d >= 41, cls: 'fill-hot' },
      { label: '小', pick: (d) => d < 41, cls: 'fill-cold' }] },
    { title: '012 路', ideal: 1 / 3, rows: [
      { label: '0路', pick: (d) => d % 3 === 0, cls: 'fill-hot' },
      { label: '1路', pick: (d) => d % 3 === 1, cls: 'fill-warm' },
      { label: '2路', pick: (d) => d % 3 === 2, cls: 'fill-cold' }] },
  ], 20);

  const seg = state.draws.kl8.slice(-10).map((r) => r.n);
  const cnt = new Array(8).fill(0);
  for (const dr of seg) for (const n of dr) cnt[zoneOf(n)]++;
  const avg = cnt.map((c) => c / (seg.length || 1));
  const maxV = Math.max(4, ...avg) * 1.05;
  $('zoneBox').innerHTML = avg.map((v, z) => {
    const cls = v >= 3.2 ? 'hot' : (v >= 2 ? 'warm' : 'cold');
    return `<div class="bar-row">
      <span class="bl">${pad2(z * 10 + 1)}-${z * 10 + 10}</span>
      <div class="bar-track">
        <i class="fill-${cls}" style="width:${(v / maxV * 100).toFixed(1)}%"></i>
        <span class="meanline" style="left:${(2.5 / maxV * 100).toFixed(1)}%"></span>
      </div>
      <span class="bv">${v.toFixed(2)}</span>
    </div>`;
  }).join('');

  renderReasoningKl8(scored);
}

/* ========================= 通用：属性占比 ========================= */
function renderAttr(targetId, seq, dims, perDraw) {
  const n = perDraw || 3;
  const windows = [10, 30, 100].filter((w) => w <= seq.length);
  $(targetId).innerHTML = dims.map((dim) => `
    <div class="attr-group">
      <div class="ag-title">${dim.title}</div>
      ${windows.map((w) => {
        const seg = seq.slice(-w);
        const total = seg.length * n;
        const parts = dim.rows.map((r) => {
          let c = 0;
          for (const dr of seg) for (const d of dr) if (r.pick(d)) c++;
          return { cls: r.cls, val: c / total };
        });
        return `<div class="attr-row">
          <span class="al">近${w}</span>
          <div class="stack">
            ${parts.map((p) => `<i class="${p.cls}" style="width:${(p.val * 100).toFixed(2)}%"></i>`).join('')}
            <span class="ideal" style="left:${(dim.ideal * 100).toFixed(2)}%"></span>
          </div>
          <span class="av">${parts.map((p) => Math.round(p.val * 100)).join('/')}</span>
        </div>`;
      }).join('')}
    </div>`).join('');
}

function bindRecCards(id) {
  $(id).querySelectorAll('.rec-card').forEach((card) => {
    card.addEventListener('click', () => copyText(card.dataset.codes));
  });
}

/* ========================= 预测：生成与存储 ========================= */
function kOf(play) {
  return Number(String(play).replace('k', '').split('@')[0]);
}

// 按指定算法生成一副预测（不改动 state.g，避免污染用户手动调过的滑块）
function buildPredictions(game, seq, issue, source, algo) {
  const core = GAMES[game].core;
  const g = state.g[game];
  let cfg;
  let win = null;
  if (algo && ALGOS[algo]) {
    const A = ALGOS[algo];
    cfg = { weights: core.normalize(A.weights), structWin: g.structWin, hotMax: g.hotMax, warmMax: g.warmMax };
    win = A.win;
  } else {
    cfg = cfgFor(game);
  }
  const useSeq = win ? seq.slice(-win) : seq;
  const scored = core.computeScores(useSeq, cfg);
  const order = scored.map(GAMES[game].num);
  return GAMES[game].ks.map((k) => ({
    game,
    play: algo ? playId(k, algo) : ('k' + k),
    issue: String(issue),
    numbers: game === 'kl8' ? K8.pick(order, k) : order.slice(0, k).sort((a, b) => a - b),
    params: { weights: cfg.weights, structWin: g.structWin, algo: algo || 'custom', win: win || g.window },
    source,
  }));
}

// 3D 同时产出两套算法；快乐8 仍用当前权重
function buildAllPredictions(game, seq, issue, source) {
  if (game !== 'fc3d') return buildPredictions(game, seq, issue, source, null);
  const out = [];
  for (const key of ALGO_KEYS) {
    out.push(...buildPredictions(game, seq, issue, source, key));
  }
  return out;
}

async function savePredictions(rows) {
  const r = await fetch('/api/predictions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ rows }),
  });
  const j = await r.json();
  if (!r.ok) throw new Error(j.error || ('HTTP ' + r.status));
  return j;
}

function nextIssue(game) {
  const rows = state.draws[game];
  if (!rows.length) return null;
  const last = Number(rows[rows.length - 1].issue);
  return String(last + 1).padStart(6, '0');
}

/* 每期开奖时刻（本地时间）：
 * 3D 每天 21:15，快乐8 每天 21:30。
 * 官网数据通常滞后几分钟，所以过了开奖点就再也拿不到"开奖前的预测"了 ——
 * 这时写进去的其实是开奖后补的票，会污染准度统计，必须拒绝。
 */
const DRAW_AT = { fc3d: [21, 15], kl8: [21, 30] };

// 返回「下一期」的开奖时刻；拿不到日期就返回 null（视为可记录）
function nextDrawAt(game) {
  const rows = state.draws[game];
  if (!rows.length) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(rows[rows.length - 1].date || '');
  if (!m) return null;
  const [h, mm] = DRAW_AT[game];
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + 1, h, mm, 0, 0);
}

// 现在是否已经过了下一期的开奖时刻（过了就不许再记）
function drawAlreadyPassed(game) {
  const t = nextDrawAt(game);
  return !!t && Date.now() >= t.getTime();
}

function fmtHM(d) {
  return d ? `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}` : '';
}

async function recordLive(force, silent) {
  const game = state.game;
  if (!state.draws[game].length) return null;
  const issue = nextIssue(game);
  // 开奖时间已过 → 这一期已经开出，现在写进去就是「开奖后补的票」，
  // 会污染历史准度统计，一律拒绝。
  if (drawAlreadyPassed(game)) {
    if (!silent) {
      toast(`第 ${issue} 期已在 ${fmtHM(nextDrawAt(game))} 开奖，现在记录等于事后补票，已拒绝。等下一期开奖后再来。`, 3200);
    }
    return null;
  }
  const need = game === 'fc3d' ? GAMES.fc3d.ks.length * ALGO_KEYS.length : GAMES[game].ks.length;
  const have = state.preds.filter((p) => p.game === game && p.issue === issue).length;
  const exists = have >= need;
  // 自动记录时当期已存在就跳过；手动点「开始预测」则覆盖（每期只保留一条）
  if (exists && !force) {
    if (!silent) toast(`${issue} 期已经预测过，点「开始预测」可覆盖`);
    return null;
  }
  const list = buildAllPredictions(game, seqWindow(game), issue, 'live');
  try {
    await savePredictions(list);
    await loadPredictions();
    render();
    if (!silent) {
      toast(`${exists ? '已覆盖' : '已记录'} ${issue} 期预测（${GAMES[game].name}${game === 'fc3d' ? ' · 两套算法' : ''}）`, 2200);
    }
    return list;
  } catch (e) {
    if (!silent) toast('保存失败：' + e.message, 2600);
    return null;
  }
}

/* ========================= 历史准度 ========================= */
function drawTrend(box, points, opt) {
  const n = points.length;
  if (!n) {
    box.innerHTML = '<div class="empty-tip">还没有已结算的预测<br>每晚开奖后自动结算，第二天这里就会出现曲线</div>';
    return;
  }
  const W = 900, H = 240;
  const pad = { l: 44, r: 20, t: 18, b: 40 };
  const iw = W - pad.l - pad.r;
  const ih = H - pad.t - pad.b;
  const yMax = opt.yMax || 3;
  const X = (i) => (n === 1 ? pad.l + iw / 2 : pad.l + (iw * i) / (n - 1));
  const Y = (v) => pad.t + ih - (ih * v) / yMax;

  let g = '';
  for (let v = 0; v <= yMax; v++) {
    g += `<line x1="${pad.l}" y1="${Y(v)}" x2="${W - pad.r}" y2="${Y(v)}" class="tgrid"/>`;
    g += `<text x="${pad.l - 10}" y="${Y(v) + 4}" class="tylab" text-anchor="end">${v}</text>`;
  }
  if (opt.expect != null) {
    g += `<line x1="${pad.l}" y1="${Y(opt.expect)}" x2="${W - pad.r}" y2="${Y(opt.expect)}" class="texpect"/>`;
    g += `<text x="${W - pad.r - 4}" y="${Y(opt.expect) - 7}" class="texplab" text-anchor="end">理论期望 ${opt.expect.toFixed(2)}</text>`;
  }
  if (n > 1) {
    g += `<polyline class="tline" points="${points.map((p, i) => `${X(i)},${Y(p.hit)}`).join(' ')}"/>`;
  }
  points.forEach((p, i) => {
    g += `<circle cx="${X(i)}" cy="${Y(p.hit)}" r="4.5" class="tdot"/>`;
    g += `<text x="${X(i)}" y="${Y(p.hit) - 11}" class="tvlab" text-anchor="middle">${p.hit}</text>`;
  });
  const step = Math.max(1, Math.ceil(n / 12));
  points.forEach((p, i) => {
    if (i % step && i !== n - 1) return;
    g += `<text x="${X(i)}" y="${H - 14}" class="txlab" text-anchor="middle">${String(p.issue).slice(-3)}</text>`;
  });

  box.innerHTML = `<svg viewBox="0 0 ${W} ${H}" class="trend-svg" preserveAspectRatio="xMidYMid meet">${g}</svg>`;
}

function hitsOf(game, numbers, draw) {
  // 按「开奖号有几个落在预测集合里」计，3D 开出 200 这种重复数字时也按 3 个位置算
  const actual = GAMES[game].seqOf(draw);
  const pool = new Set(numbers);
  let h = 0;
  for (const x of actual) if (pool.has(x)) h++;
  return h;
}

// 随机选 k 个号码"全中"的概率，用于跟算法实际表现做对照
// 3D：三个不同数字都落在 k 码内 → C(k,3)/C(10,3) 的等价形式 k(k-1)(k-2)/1000
// 快乐8：80 选 20，随机选 k 个全部命中 → C(20,k)/C(80,k)
function randomFullRate(game, k) {
  if (game === 'fc3d') return (k * (k - 1) * (k - 2)) / 1000;
  let p = 1;
  for (let i = 0; i < k; i++) p *= (20 - i) / (80 - i);
  return p;
}

// 极小概率不要显示成 0.00%，改用有效数字
function fmtRate(p) {
  const v = p * 100;
  if (v === 0) return '0%';
  if (v < 0.01) return v.toExponential(1) + '%';
  if (v < 1) return v.toFixed(3) + '%';
  return v.toFixed(2) + '%';
}

// 纯随机基准：用来判断"算法到底有没有优势"
function renderHistory() {
  const game = state.game;
  const g = GAMES[game];

  const playSel = $('playSel');
  const want = state.play[game];
  const opts = g.ks.map((k) => `<option value="k${k}">${game === 'kl8' ? '选' + k : k + ' 码'}</option>`).join('');
  if (playSel.dataset.for !== game) {
    playSel.innerHTML = opts;
    playSel.dataset.for = game;
  }
  playSel.value = want;

  const drawMap = {};
  state.draws[game].forEach((r) => { drawMap[r.issue] = r; });

  // 只认真实预测：历史回填出来的记录不算数
  const mine = state.preds.filter((p) => p.game === game && p.source !== 'backfill');
  const settled = [];
  let pending = 0;
  mine.forEach((p) => {
    const d = drawMap[p.issue];
    if (!d) { if (basePlay(p.play) === want) pending++; return; }
    settled.push({ ...p, hit: hitsOf(game, p.numbers, d), k: kOf(p.play), draw: d });
  });

  const cur = settled.filter((s) => basePlay(s.play) === want);
  const k = kOf(want);
  // 3D 最多只能命中 3 个开奖数字，快乐8 上限就是选了几个
  const cap = game === 'fc3d' ? 3 : k;
  const nS = cur.length;
  const avg = nS ? cur.reduce((a, b) => a + b.hit, 0) / nS : 0;
  const full = cur.filter((s) => s.hit === cap).length;
  const fullRate = nS ? full / nS : 0;

  // 纯随机基准：用来判断"算法到底有没有优势"
  const randAvg = game === 'fc3d' ? 3 * (k / 10) : k * 0.25;          // 随机选 k 个的期望命中
  const randFull = randomFullRate(game, k);                            // 随机选 k 个的全中概率
  const edge = nS ? avg - randAvg : null;                              // 算法相对随机的命中优势
  const edgeFull = nS ? fullRate - randFull : null;

  $('statGrid').innerHTML = `
    <div class="stat-card hl">
      <div class="sc-label">本玩法已结算</div>
      <div class="sc-value">${nS}</div>
      <div class="sc-sub">期</div>
    </div>
    <div class="stat-card">
      <div class="sc-label">平均命中</div>
      <div class="sc-value">${nS ? avg.toFixed(2) : '—'}</div>
      <div class="sc-sub">${nS ? `随机基准 ${randAvg.toFixed(2)} · 差 ${edge >= 0 ? '+' : ''}${edge.toFixed(2)}` : '还没有开奖数据'}</div>
    </div>
    <div class="stat-card">
      <div class="sc-label">全中次数</div>
      <div class="sc-value">${nS ? full : '—'}</div>
      <div class="sc-sub">${nS ? `实际 ${(fullRate * 100).toFixed(2)}% · 随机 ${fmtRate(randFull)} · 差 ${edgeFull >= 0 ? '+' : ''}${(edgeFull * 100).toFixed(2)}pp` : '还没有开奖数据'}</div>
    </div>
    <div class="stat-card">
      <div class="sc-label">待开奖</div>
      <div class="sc-value">${pending}</div>
      <div class="sc-sub">已记录未结算</div>
    </div>`;

  // 命中走势（按时间正序）
  const chrono = settled
    .filter((s) => basePlay(s.play) === want)
    .sort((a, b) => (a.issue > b.issue ? 1 : -1))
    .slice(-24);
  const expectHits = game === 'fc3d' ? 3 * (k / 10) : k * 0.25;
  drawTrend($('trendBox'), chrono.map((s) => ({ issue: s.issue, hit: s.hit })), {
    yMax: cap,
    expect: chrono.length >= 3 ? expectHits : null,
  });
  $('trendTitle').textContent = `${game === 'kl8' ? '选' + k : k + ' 码'} 每期命中走势`;
  $('trendHint').textContent = nS
    ? `最近 ${chrono.length} 期 · 纵轴为命中个数（满分 ${cap}）· 虚线为理论期望 ${expectHits.toFixed(2)}`
    : '';

  // 各玩法汇总
  $('playStatBody').innerHTML = settled.length ? g.ks.map((kk) => {
    const list = settled.filter((s) => s.k === kk);
    const c2 = game === 'fc3d' ? 3 : kk;
    const n = list.length;
    const a = n ? list.reduce((x, y) => x + y.hit, 0) / n : 0;
    const f = list.filter((s) => s.hit === c2).length;
    const best = n ? Math.max(...list.map((s) => s.hit)) : 0;
    return `<tr>
      <td><b>${game === 'kl8' ? '选' + kk : kk + '码'}</b></td>
      <td>${n}</td>
      <td>${a.toFixed(2)} / ${c2}</td>
      <td>${f}</td>
      <td>${(n ? f / n * 100 : 0).toFixed(2)}%</td>
      <td>${n ? best : '—'}</td>
    </tr>`;
  }).join('') : '<tr><td colspan="6" style="color:var(--muted)">暂无数据</td></tr>';

  // 明细
  const detail = cur.sort((a, b) => (b.issue > a.issue ? 1 : -1)).slice(0, 24);
  $('detailBody').innerHTML = detail.length ? detail.map((s) => {
    const res = s.hit === cap ? '<span class="badge ok">全中</span>'
      : s.hit >= Math.ceil(cap / 2) ? '<span class="badge mid">过半</span>'
      : s.hit > 0 ? '<span class="badge no">部分</span>'
      : '<span class="badge no">未中</span>';
    const pred = s.numbers.map(g.fmt).join(' ');
    const act = g.seqOf(s.draw).map(g.fmt).join(' ');
    return `<tr>
      <td class="mono">${s.issue}</td>
      <td><b>${s.hit}</b>/${cap}</td>
      <td>${res}</td>
      <td><span class="trunc mono" title="${pred}">${pred}</span></td>
      <td><span class="trunc mono" title="${act}">${act}</span></td>
    </tr>`;
  }).join('') : '<tr><td colspan="5" style="color:var(--muted)">还没有已结算的预测</td></tr>';

  const pendingAll = mine.filter((p) => !drawMap[p.issue]).length;
  const fbNote = state.store && state.store.fellBack
    ? `<br><b style="color:#b4531f">⚠ Supabase 连不上，预测记录目前存在本机 predictions.db 里。</b>`
      + `换台电脑/手机访问是看不到这些记录的。原因：${(state.store.reason || '未知').slice(0, 80)}`
    : '';
  $('historyNote').innerHTML =
    `共 <b>${mine.length}</b> 条真实预测记录（${settled.length} 条已结算，${pendingAll} 条待开奖）。` +
    `存储：<b>${state.store ? (state.store.mode === 'supabase' ? 'Supabase' : '本地 SQLite') : '未知'}</b>。` +
    `每次打开页面会在开奖前自动记录当期预测，开奖后自动结算；只有真正记录过的期数才会出现在这里，不会补造历史。`
    + fbNote;
}

/* ========================= 主渲染 ========================= */
let rafId = null;
function scheduleRender() {
  if (rafId) return;
  rafId = requestAnimationFrame(() => { rafId = null; render(); });
}

function render() {
  const game = state.game;
  if (!state.draws[game].length) { renderHeader(); return; }
  const scored = scoredFor(game);

  document.querySelectorAll('#tabs .tab').forEach((t) => {
    t.classList.toggle('active', t.dataset.game === game);
  });
  $('view-fc3d').hidden = game !== 'fc3d';
  $('view-kl8').hidden = game !== 'kl8';

  renderHeader();
  renderWeights();
  syncControls();
  if (game === 'fc3d') { render3D(scored); renderDual3d(); } else renderKl8(scored);
  renderSettle(game);
  renderPL(game);
  renderHistory();
}

/* ========================= 数据加载 ========================= */
async function loadDraws(game, force) {
  try {
    const r = await fetch(`/api/draws?game=${game}&n=500${force ? '&force=1' : ''}`, { cache: 'no-store' });
    const j = await r.json();
    if (!r.ok) throw new Error(j.error || ('HTTP ' + r.status));
    state.draws[game] = j.rows || [];
    state.source[game] = j.source || 'file';
  } catch (e) {
    state.source[game] = 'file';
    console.warn(game, '取数失败', e);
  }
}

async function loadPredictions() {
  try {
    const r = await fetch('/api/predictions', { cache: 'no-store' });
    const j = await r.json();
    if (!r.ok) throw new Error(j.error || ('HTTP ' + r.status));
    state.preds = j.rows || [];
    state.store = j.store || null;
  } catch (e) {
    console.warn('预测记录读取失败', e);
    state.preds = [];
  }
}

async function boot(force) {
  const btn = $('refreshBtn');
  if (state.busy) return;
  state.busy = true;
  btn.disabled = true;
  btn.textContent = '加载中…';

  await Promise.all([loadDraws('fc3d', force), loadDraws('kl8', force)]);
  await loadPredictions();
  render();

  // 静默记录本期预测（开奖时间已过的期一律不写，避免事后补票污染统计）
  for (const game of ['fc3d', 'kl8']) {
    const rows = state.draws[game];
    if (!rows.length) continue;
    if (drawAlreadyPassed(game)) continue;
    const issue = nextIssue(game);
    const need = game === 'fc3d' ? GAMES.fc3d.ks.length * ALGO_KEYS.length : GAMES[game].ks.length;
    const have = state.preds.filter((p) => p.game === game && p.issue === issue).length;
    if (have >= need) continue;
    const list = buildAllPredictions(game, seqWindow(game), issue, 'live');
    try {
      await savePredictions(list);
    } catch (e) {
      console.warn('自动记录失败', e);
    }
  }
  await loadPredictions();
  render();

  state.busy = false;
  btn.disabled = false;
  btn.textContent = '刷新数据';
}

/* ========================= 事件 ========================= */
function bind() {
  $('tabs').addEventListener('click', (e) => {
    const t = e.target.closest('.tab');
    if (!t) return;
    state.game = t.dataset.game;
    scheduleRender();
  });

  $('windowSel').addEventListener('change', (e) => {
    GS().window = Number(e.target.value);
    scheduleRender();
  });
  $('structSel').addEventListener('change', (e) => {
    GS().structWin = Number(e.target.value);
    scheduleRender();
  });
  $('hotIn').addEventListener('change', (e) => {
    const g = GS();
    g.hotMax = G().core.clamp(Number(e.target.value) || 0, 0, 12);
    if (g.hotMax >= g.warmMax) g.warmMax = g.hotMax + 1;
    $('warmIn').value = g.warmMax;
    scheduleRender();
  });
  $('warmIn').addEventListener('change', (e) => {
    const g = GS();
    g.warmMax = G().core.clamp(Number(e.target.value) || 1, g.hotMax + 1, 20);
    e.target.value = g.warmMax;
    scheduleRender();
  });
  $('playSel').addEventListener('change', (e) => {
    state.play[state.game] = e.target.value;
    renderHistory();
  });

  // 盈亏曲线：真实记录 / 回测 切换
  [['plReal3d', 'real'], ['plBt3d', 'bt'], ['plRealKl8', 'real'], ['plBtKl8', 'bt']].forEach(([id, m]) => {
    const el = $(id);
    if (!el) return;
    el.addEventListener('click', () => {
      if (state.plMode === m) return;
      state.plMode = m;
      render();
    });
  });

  // 每个游戏各自的「开始预测」按钮：重算并覆盖当期记录
  [['predict3d', 'fc3d'], ['predictKl8', 'kl8']].forEach(([id, game]) => {
    $(id).addEventListener('click', async () => {
      if (state.busy) return;
      if (state.game !== game) {
        state.game = game;
        render();
      }
      state.busy = true;
      $(id).disabled = true;
      try {
        await recordLive(true, false);
      } finally {
        state.busy = false;
        $(id).disabled = false;
      }
    });
  });
  $('resetBtn').addEventListener('click', () => {
    const g = GS();
    g.window = 200;
    g.structWin = 15;
    g.weights = { ...DEF_W };
    g.hotMax = GAMES[state.game].hotMax;
    g.warmMax = GAMES[state.game].warmMax;
    renderWeights();
    syncControls();
    scheduleRender();
    toast('已恢复默认参数');
  });
  $('refreshBtn').addEventListener('click', () => boot(true));
}

bind();
boot(false);
