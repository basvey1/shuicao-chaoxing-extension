// 职责: 精确匹配 + 2-gram 倒排召回 + containment 过滤 + top-k 编辑距离精排（绝不对全库算编辑距离）。
// 思路来源: docs/research/01 第 1 节匹配键取舍表（编辑距离只做重排、containment=|A∩B|/min 做召回）；aglorice/new_xxt my_xxt/findAnswer.py（difflib 相似度取最相似选项）
(function (global) {
  "use strict";
  const NS = (global.CXCore = global.CXCore || {});

  const DEFAULT_TOP_K = 20;        // 契约: 精排候选上限 20
  const MAX_CANDIDATES = 600;      // 倒排命中的候选上限，防常见 bigram 撑爆召回
  const DEFAULT_MIN_CONTAINMENT = 0.45;
  const LONG_TEXT_LIMIT = 300;     // 超长题干放弃编辑距离（O(m·n) 代价），只用 bigram 指标

  // 复合权重: containment 抗截断/加前缀，bagDice 抗顺序调整，editSim 抗错字
  const W_CONTAINMENT = 0.45;
  const W_BAG = 0.3;
  const W_EDIT = 0.25;

  function num(v, dft, lo, hi) {
    let n = typeof v === "number" ? v : parseFloat(v);
    if (!isFinite(n)) n = dft;
    if (typeof lo === "number" && n < lo) n = lo;
    if (typeof hi === "number" && n > hi) n = hi;
    return n;
  }

  function matchExact(index, stem) {
    try {
      if (!index || !(index.exact instanceof Map)) return null;
      const key = NS.normalizeQuestion(stem);
      if (!key) return null;
      const entry = index.exact.get(key);
      return entry && typeof entry === "object" ? entry : null;
    } catch (err) {
      return null;
    }
  }

  // 同题干多题型时按题型取（exact 表每题干只留首条）
  function matchExactTyped(index, stem, type) {
    try {
      if (!index) return null;
      const key = NS.normalizeQuestion(stem);
      if (!key) return null;
      if (index.exactByType instanceof Map && typeof type === "string") {
        const hit = index.exactByType.get(key + (NS.TYPE_SEP || "\u0001") + type);
        if (hit && typeof hit === "object") return hit;
      }
      return null;
    } catch (err) {
      return null;
    }
  }

  // 两行滚动 DP 的 Levenshtein（入参为码点数组，保证与 Array.from 口径一致）
  function levenshtein(a, b) {
    const n = a.length;
    const m = b.length;
    if (n === 0) return m;
    if (m === 0) return n;
    let prev = new Array(m + 1);
    let cur = new Array(m + 1);
    for (let j = 0; j <= m; j++) prev[j] = j;
    for (let i = 1; i <= n; i++) {
      cur[0] = i;
      const ca = a[i - 1];
      for (let j = 1; j <= m; j++) {
        const cost = ca === b[j - 1] ? 0 : 1;
        let v = prev[j - 1] + cost;
        const del = prev[j] + 1;
        if (del < v) v = del;
        const ins = cur[j - 1] + 1;
        if (ins < v) v = ins;
        cur[j] = v;
      }
      const swap = prev;
      prev = cur;
      cur = swap;
    }
    return prev[m];
  }

  function bigramSet(chars) {
    const set = new Set();
    for (let i = 0; i + 1 < chars.length; i++) set.add(chars[i] + chars[i + 1]);
    return set;
  }

  function charCounts(chars) {
    const m = new Map();
    for (let i = 0; i < chars.length; i++) {
      const c = chars[i];
      m.set(c, (m.get(c) || 0) + 1);
    }
    return m;
  }

  function bagDice(qCounts, qLen, eChars) {
    if (!qLen || !eChars.length) return 0;
    const eCounts = charCounts(eChars);
    let inter = 0;
    qCounts.forEach(function (cnt, c) {
      const other = eCounts.get(c);
      if (other) inter += Math.min(cnt, other);
    });
    return (2 * inter) / (qLen + eChars.length);
  }

  function matchFuzzy(index, stem, opts) {
    try {
      const o = opts && typeof opts === "object" ? opts : {};
      const topK = Math.round(num(o.topK, DEFAULT_TOP_K, 1, 100));
      const minContainment = num(o.minContainment, DEFAULT_MIN_CONTAINMENT, 0, 1);
      const minScore = num(o.minScore, 0, 0, 1);
      if (!index || !Array.isArray(index.entries) || !index.entries.length) return null;
      if (!(index.inverted instanceof Map)) return null;
      const q = NS.normalizeQuestion(stem);
      if (!q) return null;
      const qChars = Array.from(q);
      const qGrams = NS.charBigrams(q);      // 已去重
      const qSet = new Set(qGrams);
      if (!qSet.size) return null;
      const qCounts = charCounts(qChars);

      // 1) 2-gram 倒排召回: idx -> 命中的 bigram 数
      const hits = new Map();
      for (let i = 0; i < qGrams.length; i++) {
        const set = index.inverted.get(qGrams[i]);
        if (!set || typeof set.forEach !== "function") continue;
        set.forEach(function (idx) {
          if (typeof idx !== "number" || idx < 0 || idx >= index.entries.length) return;
          hits.set(idx, (hits.get(idx) || 0) + 1);
        });
      }
      if (!hits.size) return null;

      // 2) 候选截断: 只保留命中 bigram 最多的前 MAX_CANDIDATES，避免全库精排
      let pairs = Array.from(hits.entries());
      if (pairs.length > MAX_CANDIDATES) {
        pairs.sort(function (a, b) { return b[1] - a[1]; });
        pairs = pairs.slice(0, MAX_CANDIDATES);
      }

      // 3) containment 过滤（= |A∩B| / min(|A|,|B|)，抗截断与加前后缀）
      const pool = [];
      for (let i = 0; i < pairs.length; i++) {
        const entry = index.entries[pairs[i][0]];
        if (!entry || typeof entry.stem !== "string" || !entry.stem) continue;
        const eChars = Array.from(entry.stem);
        if (!eChars.length) continue;
        const eGrams = bigramSet(eChars);
        let common = 0;
        qSet.forEach(function (g) { if (eGrams.has(g)) common += 1; });
        const denom = Math.min(qSet.size, eGrams.size);
        if (!denom) continue;
        const containment = common / denom;
        if (containment < minContainment) continue;
        pool.push({ entry: entry, eChars: eChars, containment: containment });
      }
      if (!pool.length) return null;

      // 4) 只对 containment 前 topK 算编辑距离/复合分
      pool.sort(function (a, b) { return b.containment - a.containment; });
      const top = pool.slice(0, topK);
      let best = null;
      let runnerUp = 0;
      for (let i = 0; i < top.length; i++) {
        const cand = top[i];
        const eChars = cand.eChars;
        const maxLen = Math.max(qChars.length, eChars.length);
        let editSim;
        if (!maxLen) editSim = 1;
        else if (maxLen > LONG_TEXT_LIMIT) editSim = cand.containment;
        else editSim = 1 - levenshtein(qChars, eChars) / maxLen;
        const score =
          W_CONTAINMENT * cand.containment +
          W_BAG * bagDice(qCounts, qChars.length, eChars) +
          W_EDIT * editSim;
        if (!best || score > best.score) {
          if (best) runnerUp = Math.max(runnerUp, best.score);
          best = { entry: cand.entry, score: score };
        } else if (score > runnerUp) {
          runnerUp = score;
        }
      }
      if (!best) return null;
      if (best.score < minScore) return null;
      return { entry: best.entry, score: best.score, runnerUpScore: runnerUp };
    } catch (err) {
      return null;
    }
  }

  NS.matchExact = matchExact;
  NS.matchExactTyped = matchExactTyped;
  NS.matchFuzzy = matchFuzzy;
  NS.levenshtein = levenshtein;
})(typeof globalThis !== "undefined" ? globalThis : self);
