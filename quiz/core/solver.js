// 职责: 策略链裁决（精确 → 模糊 → 缓存 → LLM）与 A1 五态降级白名单；任何路径都不向外抛异常。
// 思路来源: docs/research/01 第 5 节分层策略 + 第 3 节"失败语义要显式区分"；
// 反例剔除: chaoxing-script-ai 在 AI 失败时兜底硬编码 ['A']/['对']，chaoxing-quest 把 error 与 data.length===0 揉进同一分支。
(function (global) {
  "use strict";
  const NS = (global.CXCore = global.CXCore || {});

  const STATUSES = ["ok", "miss", "network_error", "rate_limited", "low_confidence", "type_mismatch"];
  const SOURCES = ["bank-exact", "bank-fuzzy", "llm", "none"];
  const QUESTION_TYPES = ["single", "multiple", "judge", "fill", "short", "unknown"];
  // A21: 题库条目允许 type === "any"（答案以 text 给出，题型由页面决定）；页面题型不含 any
  const ENTRY_TYPES = ["single", "multiple", "judge", "fill", "short", "any", "unknown"];
  const TYPE_SEP = "\u0001";

  // A1: 只有 miss 允许降级到下一层
  const DEGRADABLE = { miss: true, network_error: false, rate_limited: false, low_confidence: false, type_mismatch: false };

  // A24: 判断题答案值域 —— **本项目里唯一定义处**（其它文件必须复用导出的 JUDGE_VALUE_MAP / judgeValueOf）。
  // 键是 normalizeJudgeToken 归一后的形式（NFKC → 去全部空白含全角空格/\xa0/零宽 → 小写），值是"对/错"桶。
  // 正向 → A(正确): 对 √ 对的 正确 是 true T 1；反向 → B(错误): 错 × 错的 错误 否 false F 0。
  // 思路来源: aglorice/new_xxt my_xxt/api.py 把 "错" 归一成 false；值域来自 dist/bank-data/cxtk-bank.json 实测答案分布。
  const JUDGE_VALUE_MAP = Object.freeze({
    "对": "true", "√": "true", "✓": "true", "对的": "true", "正确": "true", "是": "true",
    "true": "true", "t": "true", "1": "true", "yes": "true", "y": "true", "right": "true",
    "错": "false", "×": "false", "✗": "false", "错的": "false", "错误": "false", "否": "false",
    "false": "false", "f": "false", "0": "false", "no": "false", "n": "false", "wrong": "false", "x": "false"
  });

  const JUDGE_WS = /[\s\u00a0\u3000\u200b\u2007\u202f]+/g;

  function normalizeJudgeToken(v) {
    let s = toStr(v).replace(JUDGE_WS, "");
    if (!s) return "";
    if (typeof s.normalize === "function") s = s.normalize("NFKC").replace(JUDGE_WS, "");
    return s.toLowerCase();
  }

  // 返回 "true" | "false" | null（null = 不在值域内，调用方必须继续走等值比较，不许猜）
  function judgeValueOf(v) {
    const t = normalizeJudgeToken(v);
    if (!t) return null;
    return Object.prototype.hasOwnProperty.call(JUDGE_VALUE_MAP, t) ? JUDGE_VALUE_MAP[t] : null;
  }

  function toStr(v) {
    return v === null || v === undefined ? "" : String(v);
  }

  function clamp01(v) {
    const n = typeof v === "number" ? v : parseFloat(v);
    if (!isFinite(n)) return 0;
    if (n < 0) return 0;
    if (n > 1) return 1;
    return n;
  }

  function baseAnswer(type) {
    const t = QUESTION_TYPES.indexOf(type) >= 0 ? type : "unknown";
    return { status: "miss", type: t, confidence: 0, source: "none" };
  }

  function withReason(answer, reason) {
    if (answer && typeof reason === "string") answer.reason = reason;
    return answer;
  }

  // raw 先查（覆盖 "√"/"×" 这类非字母符号），再查 normalizeOptionText 后的形式（覆盖 "对的。" 这类带标点的写法）
  function judgePool(raw, norm) {
    const byRaw = judgeValueOf(raw);
    if (byRaw) return byRaw;
    return norm ? judgeValueOf(norm) : null;
  }

  function splitChoice(value) {
    if (Array.isArray(value)) {
      return value.map(toStr).filter(function (x) { return x !== ""; });
    }
    if (typeof value === "string") {
      const t = value.trim();
      if (!t) return [];
      if (/^[A-Ha-h]{2,8}$/.test(t)) return t.toUpperCase().split("");
      return t.split(/[,，、;；\/|\n\r\t]+/).map(function (x) { return x.trim(); }).filter(function (x) { return x !== ""; });
    }
    return [];
  }

  function asLetter(v) {
    const t = toStr(v).trim();
    return /^[A-Ha-h]$/.test(t) ? t.toUpperCase() : null;
  }

  // 选项文本 → 字母反查（含乱序选项：按文本定位而非按位置）
  function keyOfText(raw, byText, type, options) {
    const norm = NS.normalizeOptionText(raw);
    if (norm && byText.has(norm)) return byText.get(norm);
    const judged = judgePool(raw, norm);
    if (judged && (type === "judge" || byText.size === 0)) {
      for (let i = 0; i < options.length; i++) {
        const optNorm = NS.normalizeOptionText(options[i].text);
        if (judgePool(options[i].text, optNorm) === judged) return String(options[i].key);
      }
      return judged === "true" ? "A" : "B";
    }
    // 包含式兜底: "以上都对" vs "以上选项都正确" 这类改写
    let bestKey = null;
    let bestLen = 0;
    for (let i = 0; i < options.length; i++) {
      const optNorm = NS.normalizeOptionText(options[i].text);
      if (!optNorm || !norm) continue;
      if (optNorm.indexOf(norm) >= 0 || norm.indexOf(optNorm) >= 0) {
        const len = Math.min(optNorm.length, norm.length);
        if (len > bestLen) {
          bestLen = len;
          bestKey = String(options[i].key);
        }
      }
    }
    return bestLen > 0 ? bestKey : null;
  }

  // 题库条目 → 可提交答案；字母或选项文本都能落地（乱序选项靠文本反查）
  function pickByOptions(entry, options) {
    try {
      if (!entry || typeof entry !== "object") return null;
      const opts = [];
      const list = Array.isArray(options) ? options : [];
      for (let i = 0; i < list.length; i++) {
        const o = list[i];
        if (!o || typeof o !== "object" || o.key === undefined || o.key === null) continue;
        opts.push({ key: toStr(o.key).toUpperCase(), text: o.text === undefined || o.text === null ? "" : String(o.text) });
      }
      const type = ENTRY_TYPES.indexOf(entry.type) >= 0 ? entry.type : "unknown";
      const out = { status: "ok", type: type, confidence: 1, source: "none" };
      const blanks = Array.isArray(entry.blanks) ? entry.blanks.map(toStr) : [];
      const text = typeof entry.text === "string" && entry.text.trim() !== "" ? entry.text : "";

      if (type === "fill") {
        if (!blanks.length) return null;
        out.blanks = blanks;
        return out;
      }
      if (type === "short") {
        if (!text) return null;
        out.text = text;
        return out;
      }

      const keySet = new Set();
      const byText = new Map();
      for (let i = 0; i < opts.length; i++) {
        keySet.add(opts[i].key);
        const n = NS.normalizeOptionText(opts[i].text);
        if (n && !byText.has(n)) byText.set(n, opts[i].key);
      }

      const raw = splitChoice(entry.choice);
      if (raw.length) {
        let lettersOk = true;
        const asLetters = [];
        for (let i = 0; i < raw.length; i++) {
          const letter = asLetter(raw[i]);
          if (letter && (keySet.size === 0 || keySet.has(letter))) {
            asLetters.push(letter);
          } else {
            lettersOk = false;
            break;
          }
        }
        if (lettersOk && asLetters.length) {
          out.choice = asLetters;
          return out;
        }
        const byOptionText = [];
        for (let i = 0; i < raw.length; i++) {
          const key = keyOfText(raw[i], byText, type, opts);
          if (!key) return null;
          byOptionText.push(key);
        }
        if (byOptionText.length) {
          out.choice = byOptionText;
          return out;
        }
      }
      if (blanks.length) {
        out.blanks = blanks;
        return out;
      }
      if (text) {
        out.text = text;
        return out;
      }
      return null;
    } catch (err) {
      return null;
    }
  }

  function readQuestion(raw) {
    if (!raw || typeof raw !== "object") return null;
    const stemSource = raw.stem !== undefined && raw.stem !== null ? raw.stem : raw.rawStem;
    const stem = NS.normalizeQuestion(stemSource);
    if (!stem) return null;
    const options = [];
    const list = Array.isArray(raw.options) ? raw.options : [];
    for (let i = 0; i < list.length; i++) {
      const o = list[i];
      if (!o || typeof o !== "object" || o.key === undefined || o.key === null) continue;
      options.push({ key: toStr(o.key).toUpperCase(), text: o.text === undefined || o.text === null ? "" : String(o.text) });
    }
    const blanks = typeof raw.blanks === "number" && isFinite(raw.blanks) && raw.blanks > 0 ? Math.floor(raw.blanks) : 0;
    const type = QUESTION_TYPES.indexOf(raw.type) >= 0 ? raw.type : "unknown";
    return {
      index: typeof raw.index === "number" && isFinite(raw.index) ? raw.index : 0,
      type: type,
      stem: stem,
      options: options,
      blanks: blanks
    };
  }

  function allowedKeys(q) {
    if (q.options.length) {
      const set = new Set();
      for (let i = 0; i < q.options.length; i++) set.add(q.options[i].key);
      return set;
    }
    if (q.type === "judge") return new Set(["A", "B"]);
    return new Set();
  }

  // 结构是否真能填进这道题（不满足就按 miss 处理，交给下一层，绝不猜）
  function fitsQuestion(ans, q) {
    if (!ans || ans.status !== "ok") return false;
    const keys = allowedKeys(q);
    if (q.type === "single" || q.type === "judge") {
      if (!Array.isArray(ans.choice) || ans.choice.length !== 1) return false;
      return keys.size === 0 ? true : keys.has(ans.choice[0]);
    }
    if (q.type === "multiple") {
      if (!Array.isArray(ans.choice) || ans.choice.length < 1) return false;
      const seen = new Set();
      for (let i = 0; i < ans.choice.length; i++) {
        const c = ans.choice[i];
        if (keys.size && !keys.has(c)) return false;
        if (seen.has(c)) return false;
        seen.add(c);
      }
      return true;
    }
    if (q.type === "fill") {
      if (!Array.isArray(ans.blanks) || !ans.blanks.length) return false;
      if (q.blanks > 0 && ans.blanks.length !== q.blanks) return false;
      for (let i = 0; i < ans.blanks.length; i++) {
        if (typeof ans.blanks[i] !== "string" || ans.blanks[i].trim() === "") return false;
      }
      return true;
    }
    if (q.type === "short") {
      return typeof ans.text === "string" && ans.text.trim() !== "";
    }
    return false;
  }

  function coerceAnswer(raw, type, source) {
    if (!raw || typeof raw !== "object") return null;
    let status = typeof raw.status === "string" && STATUSES.indexOf(raw.status) >= 0 ? raw.status : null;
    if (!status) {
      const usable =
        (Array.isArray(raw.choice) && raw.choice.length > 0) ||
        (Array.isArray(raw.blanks) && raw.blanks.length > 0) ||
        (typeof raw.text === "string" && raw.text.trim() !== "");
      status = usable ? "ok" : "miss";
    }
    const answer = {
      status: status,
      type: QUESTION_TYPES.indexOf(raw.type) >= 0 ? raw.type : type,
      confidence: typeof raw.confidence === "number" && isFinite(raw.confidence) ? clamp01(raw.confidence) : (status === "ok" ? 0.5 : 0),
      source: SOURCES.indexOf(raw.source) >= 0 ? raw.source : source
    };
    if (Array.isArray(raw.choice)) answer.choice = raw.choice.map(toStr);
    if (Array.isArray(raw.blanks)) answer.blanks = raw.blanks.map(toStr);
    if (typeof raw.text === "string") answer.text = raw.text;
    if (typeof raw.reason === "string") answer.reason = raw.reason;
    return answer;
  }

  function optionByKey(q, key) {
    for (let i = 0; i < q.options.length; i++) {
      if (q.options[i].key === key) return q.options[i];
    }
    return null;
  }

  // 复用 matcher 的 Levenshtein，不另写一套相似度（A21 次级尝试要求 >=0.9）
  function simOf(a, b) {
    const A = Array.from(toStr(a));
    const B = Array.from(toStr(b));
    const maxLen = Math.max(A.length, B.length);
    if (!maxLen) return 0;
    return 1 - NS.levenshtein(A, B) / maxLen;
  }

  // 答案文本 → 选项字母集合（A21）。返回 { keys, how } 或 null(miss)
  // how: "exact"（规范化等值）/ "judge"（判断题值域归一）/ "similar:0.93"（次级尝试，唯一且 >=0.9）
  function crossTypeKeys(text, q) {
    if (!q.options.length) return null;
    // 注意: needle 是抽掉符号后的形式（normalizeOptionText 只保留 \p{L}\p{N}），
    // 「√」(U+221A) 与「×」(U+00D7) 都会被剥成空串，所以**不能**拿 needle 做值域判定，
    // 也不能让它当早退条件——值域判定必须作用在仅 trim/NFKC/小写后的原文上（A24）。
    const needle = NS.normalizeOptionText(text);
    const optNorms = [];
    for (let i = 0; i < q.options.length; i++) optNorms.push(NS.normalizeOptionText(q.options[i].text));
    // 1) 规范化后的等值比较（沿用 normalizeOptionText；needle 为空时这条路径没有意义，跳过）
    if (needle) {
      const exact = [];
      for (let i = 0; i < q.options.length; i++) {
        if (optNorms[i] && optNorms[i] === needle) exact.push(q.options[i].key);
      }
      if (exact.length) return { keys: exact, how: "exact" };
    }
    // 2) 判断题值域归一（用原文判定，√/×/是/否/对的 才认得出来）→ 映射到页面选项的 key
    if (q.type === "judge") {
      const judged = judgePool(text, needle);
      if (judged) {
        const bucket = [];
        for (let i = 0; i < q.options.length; i++) {
          if (judgePool(q.options[i].text, optNorms[i]) === judged) bucket.push(q.options[i].key);
        }
        if (bucket.length) return { keys: bucket, how: "judge" };
      }
    }
    if (!needle) return null;
    // 3) 次级尝试: 复用 pickByOptions 的"选项文本反查字母"，但要求相似度 >=0.9 且唯一
    const picked = pickByOptions({ stem: "", type: q.type, choice: [text] }, q.options);
    if (!picked || !Array.isArray(picked.choice) || picked.choice.length !== 1) return null;
    const key = picked.choice[0];
    const target = optionByKey(q, key);
    if (!target) return null;
    const sim = simOf(needle, NS.normalizeOptionText(target.text));
    if (sim < 0.9) return null;
    for (let i = 0; i < q.options.length; i++) {
      if (q.options[i].key === key) continue;
      if (simOf(needle, NS.normalizeOptionText(q.options[i].text)) >= 0.9) return null; // 不唯一
    }
    return { keys: [key], how: "similar:" + sim.toFixed(2) };
  }

  // A21: type === "any" —— 答案以文本给出，题型由页面决定（题库来自无 options 的来源，如 cxtk.db）
  function answerFromAnyEntry(entry, q, source, confidence) {
    const text = typeof entry.text === "string" ? entry.text.trim() : "";
    if (!text) return null;
    const answer = {
      status: "ok",
      type: q.type,
      confidence: clamp01(confidence),
      source: SOURCES.indexOf(source) >= 0 ? source : "none"
    };
    // 填空/简答: 直接用文本
    if (q.type === "fill") {
      answer.blanks = [text];
      return fitsQuestion(answer, q) ? answer : null;
    }
    if (q.type === "short") {
      answer.text = text;
      return fitsQuestion(answer, q) ? answer : null;
    }
    if (!q.options.length) return null;
    const hit = crossTypeKeys(text, q);
    if (!hit || !hit.keys.length) return null;
    const keys = hit.keys.slice().sort();
    // 单选/判断命中多个选项 → 不猜（A21）
    if ((q.type === "single" || q.type === "judge") && keys.length > 1) {
      return withReason(
        { status: "low_confidence", type: q.type, confidence: clamp01(confidence), source: answer.source },
        "any-multi-hit-single:" + keys.join(",")
      );
    }
    answer.choice = keys;
    if (hit.how.indexOf("similar:") === 0) {
      const sim = parseFloat(hit.how.slice("similar:".length));
      if (isFinite(sim)) answer.confidence = clamp01(Math.min(answer.confidence, sim));
    }
    return fitsQuestion(answer, q) ? answer : null;
  }

  function answerFromEntry(entry, q, source, confidence) {
    if (entryTypeOf(entry) === "any") return answerFromAnyEntry(entry, q, source, confidence);
    const picked = pickByOptions(entry, q.options);
    if (!picked) return null;
    const answer = {
      status: "ok",
      type: q.type,
      confidence: clamp01(confidence),
      source: SOURCES.indexOf(source) >= 0 ? source : "none"
    };
    if (Array.isArray(picked.choice)) answer.choice = picked.choice;
    if (Array.isArray(picked.blanks)) answer.blanks = picked.blanks;
    if (typeof picked.text === "string") answer.text = picked.text;
    return fitsQuestion(answer, q) ? answer : null;
  }

  function typeMismatchAnswer(q, source, detail) {
    return withReason(
      { status: "type_mismatch", type: q.type, confidence: 0, source: SOURCES.indexOf(source) >= 0 ? source : "none" },
      "type-mismatch:" + detail
    );
  }

  function lowConfidenceAnswer(q, source, score, detail) {
    return withReason(
      { status: "low_confidence", type: q.type, confidence: clamp01(score), source: SOURCES.indexOf(source) >= 0 ? source : "none" },
      "low-confidence:" + detail
    );
  }

  function entryTypeOf(entry) {
    return entry && typeof entry.type === "string" && ENTRY_TYPES.indexOf(entry.type) >= 0 ? entry.type : "unknown";
  }

  // 第一层: 规范化后精确命中；命中但题型不符 → type_mismatch（不降级）
  function exactLayer(index, q) {
    const entry = NS.matchExact(index, q.stem);
    if (!entry) return null;
    const entries = index.exactCandidates?.get(NS.normalizeQuestion(q.stem)) || [entry];
    const typed = entries.filter(candidate => entryTypeOf(candidate) === q.type);
    const candidates = typed.length ? typed : entries.filter(candidate => ["any", "unknown"].includes(entryTypeOf(candidate)));
    const options = values => JSON.stringify(values.map(value => NS.normalizeOptionText(value.text)).sort());
    const answers = new Map();
    const sources = new Set();
    for (const candidate of candidates) {
      if (candidate.lossyStem) continue;
      if (candidate.options?.length && options(candidate.options) !== options(q.options)) continue;
      const mapped = candidate.choice && candidate.options?.length ? {
        ...candidate, choice: candidate.choice.map(key => candidate.options.find(option => option.key === key)?.text || key)
      } : candidate;
      const answer = answerFromEntry(mapped, q, "bank-exact", 1);
      if (!answer) continue;
      const key = JSON.stringify([answer.choice?.slice().sort(), answer.blanks?.map(value => value.trim()), answer.text?.trim()]);
      answers.set(key, answer);
      sources.add(candidate.source || "本地题库");
    }
    if (answers.size > 1) return { status: "conflict", type: q.type, source: "bank-exact", sources: [...sources], confidence: 0 };
    return answers.values().next().value || typeMismatchAnswer(q, "bank-exact", "no-compatible-entry");
  }

  // 第二层: 模糊——阈值与 margin 任一不满足即 low_confidence 跳过（绝不硬猜）
  function fuzzyLayer(index, q, settings) {
    const hit = NS.matchFuzzy(index, q.stem, { topK: 20 });
    if (!hit) return null;
    const threshold = typeof settings.fuzzyThreshold === "number" ? settings.fuzzyThreshold : 0.82;
    const margin = typeof settings.fuzzyMargin === "number" ? settings.fuzzyMargin : 0.05;
    const score = typeof hit.score === "number" && isFinite(hit.score) ? hit.score : 0;
    if (score < threshold) return lowConfidenceAnswer(q, "bank-fuzzy", score, "below-threshold:" + score.toFixed(3));
    const runnerUp = typeof hit.runnerUpScore === "number" && isFinite(hit.runnerUpScore) ? hit.runnerUpScore : 0;
    const gap = score - runnerUp;
    if (runnerUp > 0 && gap < margin) return lowConfidenceAnswer(q, "bank-fuzzy", score, "margin:" + gap.toFixed(3));
    const entry = hit.entry;
    const et = entryTypeOf(entry);
    if (et !== "any" && et !== "unknown" && et !== q.type) return typeMismatchAnswer(q, "bank-fuzzy", "bank-type:" + et);
    return answerFromEntry(entry, q, "bank-fuzzy", score);
  }

  function cacheKeyOf(q) {
    return NS.fnv1a(NS.NORMALIZE_VERSION + "|" + q.type + "|" + q.stem);
  }

  function readCache(cache, key) {
    try {
      if (!cache || !key) return null;
      if (cache instanceof Map) return cache.get(key) || null;
      if (Object.prototype.hasOwnProperty.call(cache, key)) return cache[key];
      return null;
    } catch (err) {
      return null;
    }
  }

  function writeCache(cache, key, answer) {
    try {
      if (!cache || !key) return;
      if (cache instanceof Map) cache.set(key, answer);
      else cache[key] = answer;
    } catch (err) {
      /* 缓存写失败不影响裁决 */
    }
  }

  // 第三层: llmCache 短路（命中即永不重算，调研 §3 成本控制）
  function cacheLayer(cache, q) {
    const key = cacheKeyOf(q);
    const hit = readCache(cache, key);
    if (!hit) return null;
    const answer = coerceAnswer(hit, q.type, "llm");
    if (!answer || answer.status !== "ok" || !fitsQuestion(answer, q)) return null;
    answer.reason = "cache";
    return answer;
  }

  // 第四层: 可选 LLM。配置缺失/未启用 → miss（source none），不发请求也绝不兜底猜答案
  async function llmLayer(q, ctx, settings, cache) {
    const llm = ctx && typeof ctx.llm === "function" ? ctx.llm : null;
    const cfg = settings && settings.llm && typeof settings.llm === "object" ? settings.llm : {};
    if (!settings || settings.llmEnabled !== true || typeof llm !== "function") {
      return withReason(baseAnswer(q.type), "llm-disabled");
    }
    if (!cfg.baseUrl || !cfg.apiKey || !cfg.model) {
      return withReason(baseAnswer(q.type), "llm-not-configured");
    }
    let raw;
    try {
      raw = await llm(q, settings);
    } catch (err) {
      const st = err && typeof err.status === "string" && STATUSES.indexOf(err.status) >= 0 ? err.status : "network_error";
      const answer = { status: st, type: q.type, confidence: 0, source: "llm" };
      const msg = err && err.message ? String(err.message).slice(0, 120) : "llm-throw";
      return withReason(answer, "llm-error:" + st + ":" + msg);
    }
    const answer = coerceAnswer(raw, q.type, "llm");
    if (!answer) return withReason(baseAnswer(q.type), "llm-empty");
    if (answer.status === "ok" && !fitsQuestion(answer, q)) {
      return withReason(baseAnswer(q.type), "llm-shape-mismatch");
    }
    if (answer.status === "ok") writeCache(cache, cacheKeyOf(q), answer);
    return answer;
  }

  async function solve(question, ctx) {
    const type = question && typeof question.type === "string" ? question.type : "unknown";
    try {
      const q = readQuestion(question);
      if (!q) return withReason(baseAnswer(type), "question-unusable");
      if (q.type === "unknown") return withReason(baseAnswer("unknown"), "type-unknown");
      const context = ctx && typeof ctx === "object" ? ctx : {};
      const settings = typeof NS.mergeSettings === "function" ? NS.mergeSettings(context.settings) : (context.settings || {});
      const index = context.index && typeof context.index === "object" ? context.index : null;
      const cache = context.cache && typeof context.cache === "object" ? context.cache : null;

      if (settings.bankEnabled !== false && index) {
        const exact = exactLayer(index, q);
        if (exact && exact.status !== "miss") return exact;
        if (settings.exactOnly) return withReason(baseAnswer(q.type), "bank-exact-miss");
        const fuzzy = fuzzyLayer(index, q, settings);
        if (fuzzy && fuzzy.status !== "miss") return fuzzy;
      }
      const cached = cacheLayer(cache, q);
      if (cached) return cached;
      return await llmLayer(q, context, settings, cache);
    } catch (err) {
      const msg = err && err.message ? String(err.message).slice(0, 120) : "unknown";
      return withReason(baseAnswer(type), "exception:" + msg);
    }
  }

  NS.solve = solve;
  NS.pickByOptions = pickByOptions;
  NS.fitsQuestion = fitsQuestion;
  NS.DEGRADABLE = DEGRADABLE;
  // A24: 判断题值域的唯一对外入口（其它文件/工具必须复用，不得再内联副本）
  NS.JUDGE_VALUE_MAP = JUDGE_VALUE_MAP;
  NS.judgeValueOf = judgeValueOf;
  NS.normalizeJudgeToken = normalizeJudgeToken;
})(typeof globalThis !== "undefined" ? globalThis : self);
