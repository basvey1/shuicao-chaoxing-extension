// 职责: 为 core 纯逻辑层建立全局命名空间 CXCore（只建命名空间，不含任何业务逻辑）。
(function (global) {
  "use strict";
  const NS = (global.CXCore = global.CXCore || {});
  NS.__namespace = "CXCore";
})(typeof globalThis !== "undefined" ? globalThis : self);
