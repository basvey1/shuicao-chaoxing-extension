// src/dom/selectors.js · 版本化选择器表 + URL 分类 + 风控正则（DOM 层唯一的选择器来源，纯字符串函数可离线测）
// 依据: docs/research/02-dom-selectors.md §1-§5、docs/CONTRACTS.md A5/A6/A8
// 思路来源: CodFrm/cxmooc-tools src/mooc/chaoxing/question.ts|topic.ts|platform.ts（旧版题干/选项/提交两段点击）
// 思路来源: 14790897/chaoxing-quest src/content-script/index.ts（mooc2 .questionLi / h3.mark_name / .answerBg）
// 思路来源: luoyu-0/chaoxingAuto extension/course.js|chapter-test.js（#answertype 题型映射、#workpop/#popok、目录与任务点）
// 思路来源: kukuqi666/chaoxing-script-ai 超星学习通.js（.answer_p / .check_answer / .completeBtn）
// 思路来源: pang-qin/chaoxing-toolkit 学习通脚本.js（URL 路由、#prevNextFocusNext / .nextChapter）
(function (global) {
  "use strict";

  var NS = (global.CXDom = global.CXDom || {});

  // --- A5 风控硬停机正则：原文照抄 docs/CONTRACTS.md A5（证据: chaoxingAuto extension/course.js:43-44）---
  var RISK_TEXT = /操作过于频繁|访问过于频繁|行为异常|账号异常|存在异常操作|风险验证|人机验证|滑动验证|请完成验证|请进行验证|访问受限|禁止访问|账号被封|请先登录|登录已失效/;
  // A16：去掉裸 verify（会把 URL 含 verify 的正常页判成风控并硬停机），只保留有调研证据的具体路径与厂商标识
  var RISK_URL = /antispiderShowVerify\.ac|processVerify\.ac|captcha|geetest|yidun|challenge/i;

  // --- 题型映射：调研实测值（chaoxingAuto extension/chapter-test.js:47-48），不得按别的项目改 ---
  var TYPE_BY_ANSWERTYPE = { "0": "single", "1": "multiple", "3": "judge" };

  // 判断题选项固定为 A=正确 / B=错误（CONTRACTS 1.2）
  var JUDGE_OPTIONS = [
    { key: "A", text: "正确" },
    { key: "B", text: "错误" }
  ];

  var OPTION_KEYS = "ABCDEFGH";

  // A2/A4 白名单：只允许调用这三个页面全局函数（noSubmit 是“暂存”，提交路径不得使用）
  var PAGE_GLOBALS = ["btnBlueSubmit", "submitCheckTimes", "noSubmit"];

  // --- 每个 key 都是「选择器字符串数组」，多候选按序尝试；空数组 = 调研未找到证据，宁缺勿猜 ---
  var SELECTORS = {
    // 旧版作业/测验（/work/doHomeWorkNew）— research/02 §2 旧版、§3、§4
    v1: {
      questionBlock: [".TiMu"],
      stem: [".Zy_TItle > .clearfix", ".Cy_TItle > .clearfix", ".Zy_TItle .clearfix", ".Cy_TItle .clearfix"],
      stemTitle: [".Zy_TItle", ".Cy_TItle"],
      typeBadge: [".Zy_TItle .clearfix em", ".Zy_TItle .colorShallow"],
      optionItem: ["ul.Zy_ulBottom.clearfix li", ".clearfix > ul li", "ul.Zy_ulTk.clearfix li", "ul.Zy_ulTk li"],
      optionText: ["a", "label", "span"],
      optionKey: ["i.fl", "i"],
      optionInput: ["input[type=radio]", "input[type=checkbox]", "input"],
      blankSlot: [".Zy_ulTk .XztiHover1", ".XztiHover1", ".Zy_ulTk li"],
      blankInput: ["input.inp", ".Zy_ulTk input[type=text]", "input[type=text]"],
      textarea: ["textarea"],
      submitBtn: [".Btn_blue_1"],
      confirmBtn: [".bluebtn"],
      tipContent: ["#tipContent"],
      validateLayer: ["#validate"],
      confirmPopup: ["#workpop"],
      confirmPopupContent: ["#popcontent"],
      confirmPopupOk: ["#workpop #popok", "#popok"],
      answerArea: [".Py_answer.clearfix", ".Py_answer"],
      judgeMark: [".fr.dui", ".fr.bandui", ".fr.cuo"],
      jobFinished: [".ans-job-finished"]
    },

    // 新版 mooc2 作业（/mooc2/work/dowork）— research/02 §2 新版、§3
    mooc2: {
      questionBlock: ["div.questionLi", ".questionLi"],
      stem: ["h3.mark_name div", "h3.mark_name"],
      typeBadge: [".colorShallow"],
      answerWrap: [".stem_answer"],
      optionEl: [".stem_answer .answerBg", ".answerBg"],
      optionText: [".answer_p", "span", "label"],
      optionValue: [".num_option", ".num_option_dx"],
      optionInput: ["input[type=radio]", "input[type=checkbox]"],
      qidHost: ["[qid]", "[qtype]"],
      typeField: ["#answertype{id}", "input[id^=answertype]"],
      answerField: ["#answer{id}", "input[id^=answer]"],
      textarea: ["textarea"],
      checkedMark: [".check_answer", ".check_answer_dx"],
      submitBtn: [".completeBtn"],
      totalNum: ["#totalQuestionNum"],
      jobFinished: [".ans-job-finished"]
    },

    // 考试页（/exam/test/reVersionTestStartNew）— research/02 §2 考试页、§7；submitBtn 留空是刻意的
    exam: {
      questionBlock: [".leftContent.TiMu", ".TiMu"],
      stem: [".Cy_TItle.clearfix .clearfix", ".Cy_TItle.clearfix"],
      optionText: [".Cy_ulTop.w-top li div.clearfix a", ".Cy_ulTop.w-top li a"],
      optionInput: [".Cy_ulBottom.clearfix.w-buttom li input", ".Cy_ulBottom li input"],
      paperId: ["#paperId"],
      submitBtn: []
    },

    // 章节学习页 / 任务点容器（studentstudy、/knowledge/cards）— research/02 §5
    catalog: {
      nextBtn: ["#prevNextFocusNext", ".nextChapter"],
      catalogItem: ['li[id^="dct"]'],
      catalogActive: ['li[id^="dct"].active', "li.active"],
      jobIcon: [".ans-job-icon"],
      jobPending: ['.ans-job-icon[aria-label="任务点未完成"]'],
      jobDone: ['.ans-job-icon[aria-label="任务点已完成"]'],
      jobFinished: [".ans-job-finished"],
      attachContainer: [".ans-attach-ct"],
      cardRoot: ["#cardFocus"],
      pageFrame: ["#iframe"],
      jobFrame: ["iframe[jobid]"]
    },

    // 作业列表页：行结构在调研中未确证，故行选择器留空，navigator 只按可见文案匹配，不硬编码 class 链
    workList: {
      row: []
    },

    // 风控可见性探测（research/02 §4、research/03 §1.4）
    risk: {
      dialog: ["#verifyCodeWin", "#validate", "[role=dialog]", ".layui-layer", ".modal", ".vjs-modal-dialog"]
    }
  };

  // 版本 → 能力（A6）。caps 严格只有 fill/submit 两个字段；navigate 是额外的同级字段（见 docs 报告）
  var VERSION_CAPS = {
    v1: { fill: true, submit: true },
    mooc2: { fill: true, submit: true },
    exam: { fill: true, submit: false },
    catalog: { fill: false, submit: false },
    "work-list": { fill: false, submit: false },
    // A25：媒体任务点（video/audio/pdf）永远不可动作，只用于面板诊断显示
    media: { fill: false, submit: false },
    unknown: { fill: false, submit: false }
  };

  var VERSION_NAVIGATE = { v1: true, mooc2: true, exam: false, catalog: true, "work-list": true, media: false, unknown: false };

  // kind → 兜底版本（仅在 URL 与 DOM 都判不出、且调用方只给 kind 字符串时使用）
  var DEFAULT_VERSION_BY_KIND = { work: "v1", exam: "exam", catalog: "catalog", "work-list": "work-list", media: "media" };

  // --- 纯函数 ---

  function classifyUrl(url, opts) {
    var u = typeof url === "string" ? url : "";
    var allowExamSubmit = !!(opts && opts.allowExamSubmit);
    var version = "unknown";
    var kind = "unknown";

    if (u.indexOf("doHomeWorkNew") !== -1) {
      version = "v1";
      kind = "work";
    } else if (u.indexOf("mooc2/work/dowork") !== -1) {
      version = "mooc2";
      kind = "work";
    } else if (u.indexOf("reVersionTestStartNew") !== -1 || u.indexOf("reVersionPaperMarkContentNew") !== -1) {
      version = "exam";
      kind = "exam";
    } else if (u.indexOf("/knowledge/cards") !== -1 || u.indexOf("studentstudy") !== -1 || u.indexOf("visitnodedetail") !== -1) {
      version = "catalog";
      kind = "catalog";
    } else if (u.indexOf("ananas/modules/work") !== -1) {
      // A25：章节页内嵌作业 iframe（/ananas/modules/work/index.html）——URL 判不出题型，
      // version 留给 DOM 决定（detectPage 里有 #answertype* → mooc2、.TiMu → v1）。
      version = "unknown";
      kind = "work";
    } else if (/ananas\/modules\/(video|audio|pdf)/i.test(u)) {
      // A25：媒体任务点只做诊断显示，永远不可动作
      version = "media";
      kind = "media";
    } else if (u.indexOf("/work/list") !== -1 || u.indexOf("work/list") !== -1 || u.indexOf("/exam/test") !== -1) {
      version = "work-list";
      kind = "work-list";
    } else if (u.indexOf("selectWorkQuestionYiPiYue") !== -1) {
      // 已批阅/成绩页：不产生任何写操作
      version = "unknown";
      kind = "unknown";
    }

    var caps = VERSION_CAPS[version] || VERSION_CAPS.unknown;
    var out = { kind: kind, version: version, navigate: !!VERSION_NAVIGATE[version] };
    out.caps = { fill: !!caps.fill, submit: version === "exam" ? !!allowExamSubmit && !!caps.fill : !!caps.submit };
    return out;
  }

  function matchRisk(text, url) {
    var t = typeof text === "string" ? text : "";
    var u = typeof url === "string" ? url : "";
    var mt = RISK_TEXT.exec(t);
    if (mt) return { hit: true, which: "text", matched: mt[0] };
    var mu = RISK_URL.exec(u);
    if (mu) return { hit: true, which: "url", matched: mu[0] };
    return { hit: false, which: null };
  }

  function applyTemplate(selector, vars) {
    var s = typeof selector === "string" ? selector : "";
    var v = vars || {};
    return s.replace(/\{(\w+)\}/g, function (all, name) {
      return Object.prototype.hasOwnProperty.call(v, name) ? String(v[name]) : all;
    });
  }

  // 所有 DOM 查询都必须容错：选择器非法 / 元素缺失都不抛
  function safeQuery(root, selector) {
    if (!root || typeof root.querySelector !== "function" || typeof selector !== "string" || !selector) return null;
    try {
      return root.querySelector(selector);
    } catch (e) {
      return null;
    }
  }

  function safeQueryAll(root, selector) {
    if (!root || typeof root.querySelectorAll !== "function" || typeof selector !== "string" || !selector) return null;
    try {
      return root.querySelectorAll(selector);
    } catch (e) {
      return null;
    }
  }

  // 按序尝试多候选：返回 { el, selector } 或 null（selector 供 matchedBy 记录）
  function firstMatch(root, list) {
    var arr = list && typeof list.length === "number" ? list : [];
    for (var i = 0; i < arr.length; i++) {
      var el = safeQuery(root, arr[i]);
      if (el) return { el: el, selector: arr[i] };
    }
    return null;
  }

  // 取第一个非空候选下的全部节点（返回数组，绝不用“首个非空候选之外的合并”以免重复计数）
  function allMatches(root, list) {
    var arr = list && typeof list.length === "number" ? list : [];
    for (var i = 0; i < arr.length; i++) {
      var nodes = safeQueryAll(root, arr[i]);
      if (nodes && nodes.length) return Array.prototype.slice.call(nodes);
    }
    return [];
  }

  function textOf(el) {
    if (!el) return "";
    try {
      var t = typeof el.textContent === "string" ? el.textContent : "";
      return t.replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim();
    } catch (e) {
      return "";
    }
  }

  function htmlOf(el) {
    if (!el) return "";
    try {
      return typeof el.innerHTML === "string" ? el.innerHTML : textOf(el);
    } catch (e) {
      return "";
    }
  }

  function isVisible(el) {
    if (!el) return false;
    try {
      if (el.hidden) return false;
      if (el.style && (el.style.display === "none" || el.style.visibility === "hidden")) return false;
      if (typeof el.getAttribute === "function") {
        if (el.getAttribute("aria-hidden") === "true") return false;
        if (el.getAttribute("aria-disabled") === "true") return false;
      }
      var win = el.ownerDocument && el.ownerDocument.defaultView;
      if (win && typeof win.getComputedStyle === "function") {
        var cs = win.getComputedStyle(el);
        if (cs && (cs.display === "none" || cs.visibility === "hidden" || cs.opacity === "0")) return false;
      }
      // 祖先 display:none 不会改子元素自身的 computed display，必须再看有没有布局盒
      if (typeof el.getClientRects === "function" && el.getClientRects().length === 0) return false;
      return true;
    } catch (e) {
      return false;
    }
  }

  function docUrl(doc) {
    try {
      if (doc && doc.location && typeof doc.location.href === "string") return doc.location.href;
      if (doc && typeof doc.baseURI === "string") return doc.baseURI;
    } catch (e) {
      /* 跨域 doc 访问 location 会抛，退回空串 */
    }
    return "";
  }

  // kind 可以是 detectPage 的返回对象，也可以是字符串；URL 无法判定时归 unknown
  function resolvePage(doc, kind) {
    if (kind && typeof kind === "object" && typeof kind.version === "string") {
      var caps = kind.caps || (VERSION_CAPS[kind.version] || VERSION_CAPS.unknown);
      var out = {
        kind: kind.kind || "unknown",
        version: kind.version,
        matchedBy: kind.matchedBy || "",
        navigate: typeof kind.navigate === "boolean" ? kind.navigate : !!VERSION_NAVIGATE[kind.version],
        caps: { fill: !!caps.fill, submit: !!caps.submit }
      };
      // A30：catalog 帧按 DOM 升级 fill 时，题块的版本（v1/mooc2）要一起透传，否则抽取仍按 catalog 组走 → 0 题
      if (kind.hasQuestions === true) {
        out.hasQuestions = true;
        out.questionDom = kind.questionDom || "";
        if (typeof kind.questionDomVersion === "string" && kind.questionDomVersion) out.questionDomVersion = kind.questionDomVersion;
      }
      return out;
    }
    if (typeof kind === "string" && kind) {
      var byKind = classifyUrl(docUrl(doc), {});
      if (byKind.kind === kind) return byKind;
      // URL 判不出该 kind（file:// 预览、参数被改写、iframe about:blank 等）时回落到 detector 的 DOM 判定，
      // 绝不默认 v1 —— 否则 extractQuestions(doc, "work") 会在 mooc2 页上拿 .TiMu 静默抽到 0 题。
      // detector.js 在 selectors.js 之后加载，这里只在运行时取用，不构成加载期依赖。
      var byDom = null;
      if (typeof NS.detectPage === "function") {
        try {
          byDom = NS.detectPage(doc);
        } catch (e) {
          byDom = null;
        }
      }
      if (byDom && byDom.kind === kind) return byDom;
      var version =
        byDom && byDom.version && byDom.version !== "unknown"
          ? byDom.version
          : DEFAULT_VERSION_BY_KIND[kind] || "v1";
      var c = VERSION_CAPS[version] || VERSION_CAPS.unknown;
      return {
        kind: kind,
        version: version,
        matchedBy: "kind:" + kind,
        navigate: !!VERSION_NAVIGATE[version],
        caps: { fill: !!c.fill, submit: !!c.submit }
      };
    }
    return classifyUrl(docUrl(doc), {});
  }

  function groupFor(version) {
    return SELECTORS[version] || SELECTORS.v1 || {};
  }

  NS.SELECTORS = SELECTORS;
  NS.RISK_TEXT = RISK_TEXT;
  NS.RISK_URL = RISK_URL;
  NS.TYPE_BY_ANSWERTYPE = TYPE_BY_ANSWERTYPE;
  NS.JUDGE_OPTIONS = JUDGE_OPTIONS;
  NS.OPTION_KEYS = OPTION_KEYS;
  NS.PAGE_GLOBALS = PAGE_GLOBALS;
  NS.VERSION_CAPS = VERSION_CAPS;
  // navigate 能力表也要导出：detector 的 DOM 兜底路径要用它给探测出的版本补 navigate
  NS.VERSION_NAVIGATE = VERSION_NAVIGATE;
  NS.classifyUrl = classifyUrl;
  NS.matchRisk = matchRisk;
  NS.applyTemplate = applyTemplate;
  NS.firstMatch = firstMatch;
  NS.allMatches = allMatches;
  NS.safeQuery = safeQuery;
  NS.safeQueryAll = safeQueryAll;
  NS.textOf = textOf;
  NS.htmlOf = htmlOf;
  NS.isVisible = isVisible;
  NS.docUrl = docUrl;
  NS.resolvePage = resolvePage;
  NS.groupFor = groupFor;
})(typeof globalThis !== "undefined" ? globalThis : self);
