// 职责: 题干/选项文本的版本化规范化、2-gram 切分与稳定短 hash（纯函数，无 DOM、无 chrome API）。
// 思路来源: CodFrm/cxmooc-tools src/mooc/chaoxing/question.ts（GetTopic 按第一个 "】" 截断、/（(.+?)分）/ 去分值尾巴）
// 反例剔除: 14790897/chaoxing-quest src/content-script/index.ts 用 questionText.substring(2) 砍题号（题号位数一变即错位）
(function (global) {
  "use strict";
  const NS = (global.CXCore = global.CXCore || {});

  // A9: 规范化规则集版本。参与缓存键与题库 key，规则一改即失效重建，避免全库静默失配。
  const NORMALIZE_VERSION = "n1";

  const NUMBER_PREFIX = /^\s*\d+\s*[.、．)）]\s*/;
  const LEADING_TYPE_TAG = /^\s*【[^】]*】\s*/;
  // 题型标记: 全角/半角括号包裹的题型词（"（单选题）" "(多选题)"），NFKC 后只剩半角括号
  const TYPE_MARK_WORD = /[（(]\s*(?:单选题|多选题|不定项选择题|判断题|填空题|简答题|问答题|论述题|名词解释|材料题|阅读理解|计算题|分析题|单选|多选|判断|填空|简答|问答)\s*[）)]/g;
  // 题型标记出现在题干中/尾部时（"... 下列哪个正确【多选题】"）按内容含题型词才剥离，避免误伤普通方括号内容
  const TYPE_TAG_WORD = /【\s*(?:单选题|多选题|不定项选择题|判断题|填空题|简答题|问答题|论述题|名词解释|材料题|阅读理解|计算题|分析题|单选|多选|判断|填空|简答|问答)[^】]*】/g;
  // 分值尾巴: 契约 /（\d+(\.\d+)?分）/ 的全/半角兼容形式
  const SCORE_PAREN = /[（(]\s*\d+(?:\.\d+)?\s*分\s*[）)]/g;
  // 未闭合的分值尾巴（"以下哪项正确（2分" ）
  const SCORE_TAIL = /[（(]\s*\d+(?:\.\d+)?\s*分\s*[）)]?\s*$/;
  // 只保留 Unicode 字母与数字: 标点/空白/符号一律丢弃（C2 要求标点差异不影响命中）
  const NON_ALNUM = /[^\p{L}\p{N}]+/gu;

  function toStr(v) {
    return v === null || v === undefined ? "" : String(v);
  }

  // 去 HTML 标签 + 常见实体；题干可能取的是 innerHTML（cxmooc 的做法），清洗放在规范化里做
  function removeHtml(s) {
    return s
      .replace(/<!--[\s\S]*?-->/g, " ")
      .replace(/<[^>]*>/g, " ")
      .replace(/&nbsp;|&#160;/gi, " ")
      .replace(/&lt;/gi, "<")
      .replace(/&gt;/gi, ">")
      .replace(/&quot;/gi, '"')
      .replace(/&apos;/gi, "'")
      .replace(/&amp;/gi, "&")
      .replace(/&#x?[0-9a-f]+;/gi, " ");
  }

  function keepAlnum(s) {
    return s.replace(NON_ALNUM, "");
  }

  // cxmooc GetTopic: 题干以题型标记开头时按第一个 "】" 之后截断。
  // 仅当 "【" 之前没有实际正文时才截断，避免误伤题干内部的方括号内容。
  function cutLeadingTypeTag(s) {
    const lb = s.indexOf("【");
    if (lb < 0) return s;
    const rb = s.indexOf("】", lb + 1);
    if (rb < 0) return s;
    if (s.slice(0, lb).trim() !== "") return s;
    return s.slice(rb + 1);
  }

  // 题号前缀可能与题型标记交替出现（"【单选题】1. xxx" / "1、【单选题】xxx"），循环剥离至稳定
  function stripLeadingMarkers(s) {
    let out = s;
    for (let i = 0; i < 4; i++) {
      const before = out;
      out = out.replace(LEADING_TYPE_TAG, "").replace(NUMBER_PREFIX, "");
      if (out === before) break;
    }
    return out;
  }

  function normalizeQuestion(raw) {
    let s = toStr(raw);
    if (!s) return "";
    s = removeHtml(s);
    //  （&nbsp; 实体解码后）/ 全角空格 / 零宽字符显式折叠，不依赖 NFKC 的具体实现
    s = s.replace(/[\u00a0\u3000\u200b\u2007\u202f]/g, " ");
    if (typeof s.normalize === "function") s = s.normalize("NFKC");
    s = cutLeadingTypeTag(s);
    s = stripLeadingMarkers(s);
    s = s.replace(SCORE_PAREN, " ");
    s = s.replace(SCORE_TAIL, " ");
    s = s.replace(TYPE_MARK_WORD, " ");
    s = s.replace(TYPE_TAG_WORD, " ");
    s = keepAlnum(s);
    return s.toLowerCase();
  }

  // 选项文本归一: 保留字母与数字，去掉 "A." 这类选项字母前缀（题库答案常以 "A.内容" 形式存）
  function normalizeOptionText(raw) {
    let s = toStr(raw);
    if (!s) return "";
    s = removeHtml(s);
    s = s.replace(/[\u00a0\u3000\u200b]/g, " ");
    if (typeof s.normalize === "function") s = s.normalize("NFKC");
    s = s.replace(/^\s*[A-Ha-h]\s*[.、．)）:：]\s*/, "");
    s = s.replace(SCORE_PAREN, " ");
    s = keepAlnum(s);
    return s.toLowerCase();
  }

  // 2-gram 集合（去重、保序）。入参先规范化，保证索引与查询用同一口径。
  function charBigrams(s) {
    const text = normalizeQuestion(s);
    if (!text) return [];
    const chars = Array.from(text);
    if (chars.length === 1) return [chars[0]];
    const seen = new Set();
    const out = [];
    for (let i = 0; i + 1 < chars.length; i++) {
      const g = chars[i] + chars[i + 1];
      if (seen.has(g)) continue;
      seen.add(g);
      out.push(g);
    }
    return out;
  }

  // FNV-1a 32 位: 稳定、零依赖、无 crypto 权限要求
  function fnv1a(str) {
    const s = toStr(str);
    let h = 0x811c9dc5;
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
    }
    return (h >>> 0).toString(16).padStart(8, "0");
  }

  // 页面指纹: 契约 2 的公式。调用方传入的 stems 应已是 normalizeQuestion 结果（Question.stem）。
  function pageFingerprint(url, stems) {
    const list = Array.isArray(stems) ? stems : [];
    return fnv1a(toStr(url) + "|" + list.map(toStr).join("\u0001"));
  }

  NS.NORMALIZE_VERSION = NORMALIZE_VERSION;
  NS.normalizeQuestion = normalizeQuestion;
  NS.normalizeOptionText = normalizeOptionText;
  NS.charBigrams = charBigrams;
  NS.fnv1a = fnv1a;
  NS.pageFingerprint = pageFingerprint;
})(typeof globalThis !== "undefined" ? globalThis : self);
