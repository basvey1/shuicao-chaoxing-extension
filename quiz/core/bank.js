// 职责: 题库索引构建（精确 Map + 题型精确表 + 2-gram 倒排 + 长度表）与增量追加。
// 思路来源: docs/research/01 第 1 节（规范化题干做一级主键 + 2-gram 倒排做二级召回）；aglorice/new_xxt my_xxt/findAnswer.py（题目 id 全等 + 选项文本相似度）
(function (global) {
  "use strict";
  const NS = (global.CXCore = global.CXCore || {});

  // 精确键与题型的分隔符: 同一题干在不同题型下可共存（调研 §1 "同题干多题型存为多 type 子记录"）
  const TYPE_SEP = "\u0001";
  // 条目题型表，含 "any"（A21: 无 options/无题型的来源，答案以 text 给出，题型由页面决定）
  const ENTRY_TYPES = ["single", "multiple", "judge", "fill", "short", "any", "unknown"];

  function toStr(v) {
    return v === null || v === undefined ? "" : String(v);
  }

  function coerceType(v) {
    const t = toStr(v).toLowerCase();
    return ENTRY_TYPES.indexOf(t) >= 0 ? t : "unknown";
  }

  // 答案值域归一: 允许 "AC" / "A,C" / ["A","C"] / 选项文本数组
  function coerceList(v) {
    if (Array.isArray(v)) {
      return v.map(toStr).filter(function (x) { return x !== ""; });
    }
    if (typeof v === "string") {
      const t = v.trim();
      if (!t) return [];
      if (/^[A-Ha-h]{2,8}$/.test(t)) return t.toUpperCase().split("");
      return t.split(/[,，、;；\/|\n\r\t]+/).map(function (x) { return x.trim(); }).filter(function (x) { return x !== ""; });
    }
    return [];
  }

  function normEntry(raw, fallbackIndex) {
    if (!raw || typeof raw !== "object") return null;
    const original = raw.rawStem || raw.stem || raw.topic;
    const stem = NS.normalizeQuestion(original);
    if (!stem) return null;
    const entry = {
      id: raw.id !== undefined && raw.id !== null ? toStr(raw.id) : "idx-" + fallbackIndex,
      stem: stem,
      type: coerceType(raw.type)
    };
    entry.rawStem = toStr(original);
    entry.normalizeVersion = NS.NORMALIZE_VERSION;
    if (raw.lossyStem || (raw.normalizeVersion && raw.normalizeVersion !== NS.NORMALIZE_VERSION && !raw.rawStem) ||
      (!raw.rawStem && raw.id && raw.stem === stem && /^[\p{L}\p{N}]+$/u.test(stem))) entry.lossyStem = true;
    if (raw.caseSensitive === true || raw.caseSensitive === "true") entry.caseSensitive = true;
    if (Array.isArray(raw.options)) entry.options = raw.options.slice(0, 26).map((value, idx) => ({
      key: toStr(value?.key || String.fromCharCode(65 + idx)),
      text: toStr(value?.text ?? value)
    })).filter(option => option.text);
    const choice = coerceList(raw.choice);
    if (choice.length) entry.choice = choice;
    const blanks = Array.isArray(raw.blanks) ? raw.blanks.map(toStr) :
      typeof raw.blanks === "string" && raw.blanks ? raw.blanks.split(/[,，、;；\/|\n\r\t]/).map(value => value.trim()) : [];
    if (blanks.length) entry.blanks = blanks;
    if (typeof raw.text === "string" && raw.text.trim() !== "") entry.text = raw.text;
    if (typeof raw.source === "string") entry.source = raw.source;
    if (typeof raw.updatedAt === "number" && isFinite(raw.updatedAt)) entry.updatedAt = raw.updatedAt;
    return entry;
  }

  function ensureShape(index) {
    if (!index || typeof index !== "object") return null;
    if (!(index.exact instanceof Map)) index.exact = new Map();
    if (!(index.exactCandidates instanceof Map)) index.exactCandidates = new Map();
    if (!(index.exactByType instanceof Map)) index.exactByType = new Map();
    if (!(index.inverted instanceof Map)) index.inverted = new Map();
    if (!Array.isArray(index.lens)) index.lens = [];
    if (!Array.isArray(index.entries)) index.entries = [];
    return index;
  }

  function addEntry(index, raw) {
    const idx0 = ensureShape(index);
    if (!idx0) return null;
    const pos = idx0.entries.length;
    const entry = normEntry(raw, pos);
    if (!entry) return null;
    idx0.entries.push(entry);
    idx0.lens.push(Array.from(entry.stem).length);
    if (!idx0.exact.has(entry.stem)) idx0.exact.set(entry.stem, entry);
    if (!idx0.exactCandidates.has(entry.stem)) idx0.exactCandidates.set(entry.stem, []);
    idx0.exactCandidates.get(entry.stem).push(entry);
    const typed = entry.stem + TYPE_SEP + entry.type;
    if (!idx0.exactByType.has(typed)) idx0.exactByType.set(typed, entry);
    const grams = NS.charBigrams(entry.stem);
    for (let i = 0; i < grams.length; i++) {
      const g = grams[i];
      let set = idx0.inverted.get(g);
      if (!set) {
        set = new Set();
        idx0.inverted.set(g, set);
      }
      set.add(pos);
    }
    return entry;
  }

  function buildIndex(entries) {
    const index = {
      exact: new Map(),
      exactByType: new Map(),
      inverted: new Map(),
      lens: [],
      entries: [],
      normalizeVersion: NS.NORMALIZE_VERSION
    };
    const list = Array.isArray(entries) ? entries : [];
    for (let i = 0; i < list.length; i++) addEntry(index, list[i]);
    return index;
  }

  function size(index) {
    return index && Array.isArray(index.entries) ? index.entries.length : 0;
  }

  NS.normalizeBankEntry = normEntry;
  NS.buildIndex = buildIndex;
  NS.addEntry = addEntry;
  NS.size = size;
  NS.TYPE_SEP = TYPE_SEP;
})(typeof globalThis !== "undefined" ? globalThis : self);
