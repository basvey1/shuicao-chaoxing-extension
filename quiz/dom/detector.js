// src/dom/detector.js · 页面类型判定（URL + DOM 双判据）、版本能力表、题目抽取
// 依据: docs/research/02-dom-selectors.md §2/§6、docs/CONTRACTS.md A6
// 思路来源: CodFrm/cxmooc-tools src/mooc/chaoxing/platform.ts（URL 分流）与 question.ts（题干/题型/选项解析）
// 思路来源: luoyu-0/chaoxingAuto extension/chapter-test.js:28（.TiMu 嵌套过滤）、:47-48（#answertype 映射）
// 思路来源: 14790897/chaoxing-quest src/content-script/index.ts:64-71（div.questionLi + 属性 data + h3.mark_name）
(function (global) {
  "use strict";

  var NS = (global.CXDom = global.CXDom || {});

  function sel() {
    return NS.SELECTORS || {};
  }

  function group(version) {
    var table = sel();
    return table[version] || table.v1 || {};
  }

  // CXCore 只在 content 侧装配时存在；缺失时给一个最小兜底，避免为拿不到规范化就崩掉
  function normalizeQuestion(raw) {
    var core = global.CXCore;
    if (core && typeof core.normalizeQuestion === "function") {
      try {
        return core.normalizeQuestion(raw);
      } catch (e) {
        /* 落到下面的兜底 */
      }
    }
    return String(raw == null ? "" : raw)
      .replace(/<[^>]*>/g, " ")
      .replace(/\u00a0/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }

  // DOM 探测：URL 判不出确定版本时的唯一依据（A25）。顺序=可靠性，先隐藏域再题块再目录
  function probeByDom(doc) {
    var m = NS.firstMatch(doc, (sel().mooc2 || {}).typeField);
    if (m) return { version: "mooc2", selector: m.selector };
    m = NS.firstMatch(doc, (sel().v1 || {}).questionBlock);
    if (m) return { version: "v1", selector: m.selector };
    m = NS.firstMatch(doc, (sel().catalog || {}).nextBtn) || NS.firstMatch(doc, (sel().catalog || {}).catalogItem);
    if (m) return { version: "catalog", selector: m.selector };
    return null;
  }

  // A30：题目是否直接长在当前文档里（.TiMu / .questionLi / #answertype*）。返回命中的选择器或 null
  function hasQuestionDom(doc) {
    var table = sel();
    var list = [].concat((table.mooc2 || {}).questionBlock || [], (table.v1 || {}).questionBlock || [], (table.mooc2 || {}).typeField || []);
    var seen = {};
    for (var i = 0; i < list.length; i++) {
      var s = NS.applyTemplate(list[i], { id: "" });
      if (!s || seen[s]) continue;
      seen[s] = true;
      var m = NS.safeQuery(doc, s);
      if (m) return { selector: list[i], el: m };
    }
    return null;
  }

  // A30：catalog 帧只升 fill（题目长在章节页顶层时也能识别/诊断），submit 永远保持 false
  function applyCatalogFillUpgrade(doc, result) {
    if (!result || result.version !== "catalog") return result;
    var q = hasQuestionDom(doc);
    if (!q) return result;
    var table = sel();
    var mooc2Blocks = (table.mooc2 || {}).questionBlock || [];
    var mooc2Fields = (table.mooc2 || {}).typeField || [];
    // 命中的是哪一套题块选择器 → 抽取时用对应的组（#answertype*/div.questionLi 属 mooc2，.TiMu 属 v1）
    var qVersion = mooc2Blocks.indexOf(q.selector) !== -1 || mooc2Fields.indexOf(q.selector) !== -1 ? "mooc2" : "v1";
    result.caps = capabilities("catalog", { hasQuestions: true });
    result.hasQuestions = true;
    result.questionDom = q.selector;
    result.questionDomVersion = qVersion;
    result.matchedBy = (result.matchedBy || "") + "+dom-questions:" + q.selector;
    return result;
  }

  function capsOf(version, allowExamSubmit) {
    var caps = (NS.VERSION_CAPS || {})[version] || { fill: false, submit: false };
    return {
      fill: !!caps.fill,
      submit: version === "exam" ? !!allowExamSubmit && !!caps.fill : !!caps.submit
    };
  }

  // A25：/ananas/modules/work 这类内嵌作业 URL 判不出题型 → kind 由 URL 决定，version 由 DOM 决定
  function detectPage(doc, opts) {
    var allowExamSubmit = !!(opts && opts.allowExamSubmit);
    var url = NS.docUrl(doc);
    var byUrl = NS.classifyUrl(url, { allowExamSubmit: allowExamSubmit });
    var result = {
      kind: byUrl.kind,
      version: byUrl.version,
      navigate: byUrl.navigate,
      caps: { fill: byUrl.caps.fill, submit: byUrl.caps.submit },
      matchedBy: "url:" + byUrl.version
    };
    // A25：媒体任务点（video/audio/pdf）永远不可动作，不做 DOM 探测、不猜题型
    if (byUrl.kind === "media") return result;
    // URL 已给出确定版本 → 不再探测 DOM（catalog 例外：A30 只升 fill，不动 kind/version/navigate）
    if (byUrl.kind !== "unknown" && byUrl.version !== "unknown") return applyCatalogFillUpgrade(doc, result);

    // URL 判不出（/ananas/modules/work 内嵌作业、about:blank、参数被改写、file:// 预览……）→ DOM 兜底
    var probe = probeByDom(doc);
    if (!probe) {
      // 内嵌作业 URL 但 DOM 还没渲染：kind 仍为 work、version unknown、caps 全 false（不可动作，只可诊断）
      return result;
    }
    result.version = probe.version;
    result.matchedBy = "dom:" + probe.selector;
    result.caps = capsOf(probe.version, allowExamSubmit);
    var kindOfVersion = probe.version === "exam" ? "exam" : probe.version === "catalog" ? "catalog" : "work";
    if (byUrl.kind === "unknown" || byUrl.kind === "work") result.kind = kindOfVersion;
    result.navigate = !!(NS.VERSION_NAVIGATE || {})[probe.version];
    return applyCatalogFillUpgrade(doc, result);
  }

  // A6 版本能力表；考试交卷默认 false，只有用户显式打开才置 true
  function capabilities(version, opts) {
    var caps = (NS.VERSION_CAPS || {})[version] || { fill: false, submit: false };
    var allowExamSubmit = !!(opts && opts.allowExamSubmit);
    // A30：catalog 帧按 DOM 升级 —— 仅当调用方确认 DOM 里有题目时把 fill 升为 true；
    // submit **永远** 保持原值（catalog 恒为 false）：绝不能在章节页交卷。
    var catalogFill = version === "catalog" && !!(opts && opts.hasQuestions === true);
    return {
      fill: catalogFill ? true : !!caps.fill,
      submit: version === "exam" ? !!allowExamSubmit && !!caps.fill : !!caps.submit
    };
  }

  function stemText(block, g) {
    var m = NS.firstMatch(block, g.stem);
    if (m) return NS.textOf(m.el);
    var t = NS.firstMatch(block, g.stemTitle);
    return t ? NS.textOf(t.el) : "";
  }

  function typeFromBadge(block, g) {
    var m = NS.firstMatch(block, g.typeBadge);
    var t = m ? NS.textOf(m.el) : "";
    return typeFromLabel(t);
  }

  function typeFromLabel(label) {
    var t = String(label || "").replace(/\s+/g, "");
    if (!t) return null;
    if (/多选/.test(t)) return "multiple";
    if (/单选/.test(t)) return "single";
    if (/判断/.test(t)) return "judge";
    if (/填空/.test(t)) return "fill";
    if (/简答|问答|论述|名词解释|计算|分析/.test(t)) return "short";
    return null;
  }

  function typeFromStem(rawStem) {
    var t = String(rawStem || "");
    var m = /【([^】]{1,8})】/.exec(t) || /[（(]([^）)]{1,8})[）)]/.exec(t);
    return m ? typeFromLabel(m[1]) : null;
  }

  function qidOf(block, g) {
    try {
      if (typeof block.getAttribute === "function") {
        var d = block.getAttribute("data");
        if (d && /^\d+$/.test(d)) return d;
      }
    } catch (e) {
      /* ignore */
    }
    var host = NS.firstMatch(block, g.qidHost);
    if (host) {
      try {
        var q = host.el.getAttribute("qid");
        if (q) return q;
      } catch (e) {
        /* ignore */
      }
    }
    var field = NS.safeQuery(block, "input[id^=answertype]");
    if (field) {
      var id = "";
      try {
        id = field.getAttribute("id") || "";
      } catch (e) {
        id = "";
      }
      var m = /answertype(\d+)/.exec(id);
      if (m) return m[1];
    }
    return "";
  }

  function typeFieldOf(block, g, qid) {
    var list = g.typeField || [];
    for (var i = 0; i < list.length; i++) {
      var s = NS.applyTemplate(list[i], { id: qid || "" });
      var el = NS.safeQuery(block, s) || (qid ? NS.safeQuery(block.ownerDocument || block, s) : null);
      if (el) return el;
    }
    return null;
  }

  function typeFromField(el) {
    if (!el) return null;
    var v = "";
    try {
      v = el.getAttribute("value") != null ? String(el.getAttribute("value")) : String(el.value || "");
    } catch (e) {
      v = "";
    }
    if (!v) return null;
    var map = NS.TYPE_BY_ANSWERTYPE || {};
    return Object.prototype.hasOwnProperty.call(map, v) ? map[v] : null;
  }

  function inputValueOf(el) {
    if (!el) return "";
    try {
      if (typeof el.value === "string" && el.value) return el.value;
    } catch (e) {
      /* ignore */
    }
    var inner = NS.safeQuery(el, "input");
    if (inner) {
      try {
        return typeof inner.value === "string" ? inner.value : "";
      } catch (e) {
        return "";
      }
    }
    return "";
  }

  function dataValueOf(el) {
    if (!el) return "";
    try {
      if (typeof el.getAttribute === "function") {
        var d = el.getAttribute("data");
        if (d) return String(d);
      }
    } catch (e) {
      /* ignore */
    }
    return "";
  }

  function optionKeyOf(el, index, g) {
    var m = NS.firstMatch(el, g.optionKey);
    var raw = m ? NS.textOf(m.el) : "";
    var letter = /([A-Za-z])/.exec(raw);
    if (letter) return letter[1].toUpperCase();
    var dv = dataValueOf(el);
    if (/^[A-Za-z]$/.test(dv)) return dv.toUpperCase();
    var keys = NS.OPTION_KEYS || "ABCDEFGH";
    return keys.charAt(index) || String(index + 1);
  }

  function optionTextOf(el, g) {
    var m = NS.firstMatch(el, g.optionText);
    if (m) {
      var t = NS.textOf(m.el);
      if (t) return t;
    }
    return NS.textOf(el);
  }

  // 判断题：把 DOM 顺序归一到「A=正确, B=错误」
  function orderJudgeEls(els, version) {
    if (!els.length) return els;
    var yes = null;
    var no = null;
    var i;
    if (version === "mooc2") {
      for (i = 0; i < els.length; i++) {
        var dv = String(dataValueOf(els[i])).toLowerCase();
        var inner = NS.firstMatch(els[i], (group(version).optionValue || []));
        if (inner) {
          var innerData = String(dataValueOf(inner.el)).toLowerCase();
          if (innerData) dv = innerData;
        }
        if (dv === "true" && yes === null) yes = els[i];
        if (dv === "false" && no === null) no = els[i];
      }
    } else {
      for (i = 0; i < els.length; i++) {
        var iv = String(inputValueOf(els[i])).toLowerCase();
        if (iv === "true" && yes === null) yes = els[i];
        else if (iv && iv !== "true" && no === null) no = els[i];
      }
    }
    if (yes && no) {
      var rest = [];
      for (i = 0; i < els.length; i++) {
        if (els[i] !== yes && els[i] !== no) rest.push(els[i]);
      }
      return [yes, no].concat(rest);
    }
    return els;
  }

  function countBlankSlots(block, g) {
    var slots = NS.allMatches(block, g.blankSlot || []);
    if (slots.length) return slots.length;
    var inputs = NS.allMatches(block, g.blankInput || []);
    if (inputs.length) return inputs.length;
    return 0;
  }

  function filterTopLevel(blocks, selector) {
    var flat = [];
    for (var i = 0; i < blocks.length; i++) {
      var inner = NS.safeQueryAll(blocks[i], selector);
      if (inner && inner.length) {
        // 内部还有同构块 → 它是外层容器，跳过
        continue;
      }
      flat.push(blocks[i]);
    }
    return flat.length ? flat : blocks;
  }

  // 抽取一页的全部题目；顺序稳定（DOM 顺序），解析不出题型的记 unknown 由 solve 跳过
  function extractQuestions(doc, kind) {
    var page = NS.resolvePage(doc, kind);
    // A30：catalog 帧按 DOM 升级 fill 后，题块要按真实题块组（v1/mooc2）抽取，否则永远 0 题
    var questionVersion = page.version === "catalog" && page.hasQuestions && page.questionDomVersion ? page.questionDomVersion : page.version;
    page.questionVersion = questionVersion;
    var g = group(questionVersion);
    var blocks = NS.allMatches(doc, g.questionBlock || []);
    if (questionVersion === "v1" && blocks.length && (g.questionBlock || []).length) {
      blocks = filterTopLevel(blocks, g.questionBlock[0]);
    }

    var questions = [];
    for (var i = 0; i < blocks.length; i++) {
      var block = blocks[i];
      try {
        questions.push(buildQuestion(block, g, page, i));
      } catch (e) {
        questions.push({
          index: i,
          type: "unknown",
          rawStem: "",
          stem: "",
          options: [],
          optionEls: [],
          blanks: 0,
          qid: "",
          version: page.version,
          element: block
        });
      }
    }
    return questions;
  }

  function buildQuestion(block, g, page, index) {
    var rawStem = stemText(block, g);
    var qid = qidOf(block, g);
    var typeEl = typeFieldOf(block, g, qid);
    var type = typeFromField(typeEl);
    if (!type) type = typeFromBadge(block, g);
    if (!type) type = typeFromStem(rawStem);

    var optionEls = NS.allMatches(block, g.optionEl || g.optionItem || []);
    if (type === "judge") optionEls = orderJudgeEls(optionEls, page.version);

    var slots = countBlankSlots(block, g);
    var textareas = NS.allMatches(block, g.textarea || []);

    if (!type) {
      // 隐藏域/徽标/题干都没有题型时的结构性推断（research/02 §2-§3：填空/简答落在 textarea）
      if (optionEls.length) type = optionEls.length === 1 ? "single" : "unknown";
      else if (slots) type = "fill";
      else if (textareas.length) type = "short";
      else type = "unknown";
    }

    var options = [];
    if (type === "judge") {
      options = (NS.JUDGE_OPTIONS || []).map(function (o) {
        return { key: o.key, text: o.text };
      });
    } else if (type === "single" || type === "multiple" || (type === "unknown" && optionEls.length)) {
      for (var k = 0; k < optionEls.length; k++) {
        options.push({ key: optionKeyOf(optionEls[k], k, g), text: optionTextOf(optionEls[k], g) });
      }
    }

    var blanks = 0;
    if (type === "fill") blanks = slots || textareas.length || 1;
    else if (type === "short") blanks = 1;

    return {
      index: index,
      type: type,
      rawStem: rawStem,
      stem: normalizeQuestion(rawStem),
      options: options,
      optionEls: optionEls.slice(0, options.length || optionEls.length),
      blanks: blanks,
      qid: qid,
      // A30：catalog 升级帧里，题目本身的组是 v1/mooc2（fill 时 filler 要按这个组取控件）
      version: page.questionVersion || page.version,
      element: block
    };
  }

  // 提交前题量核对：页面自报题量 vs 抽到的题数（research/02 §2 #totalQuestionNum）
  function totalQuestionNum(doc, kind) {
    var page = NS.resolvePage(doc, kind);
    var g = group(page.version);
    var m = NS.firstMatch(doc, g.totalNum || []);
    if (!m) return 0;
    var v = 0;
    try {
      v = parseInt(m.el.getAttribute("value") || m.el.value || NS.textOf(m.el), 10);
    } catch (e) {
      v = 0;
    }
    return isNaN(v) ? 0 : v;
  }

  NS.detectPage = detectPage;
  NS.capabilities = capabilities;
  NS.extractQuestions = extractQuestions;
  NS.totalQuestionNum = totalQuestionNum;
  NS.normalizeQuestion = normalizeQuestion;
  NS.typeFromLabel = typeFromLabel;
  NS.typeFromStem = typeFromStem;
  NS.qidOf = qidOf;
})(typeof globalThis !== "undefined" ? globalThis : self);
