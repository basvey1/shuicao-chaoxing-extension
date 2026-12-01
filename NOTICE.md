# 第三方来源

- `course.js` 的课程章节路径、`.nextChapter` 选择器和「下一节」文字匹配改编自 `DaRin1403/xuexitong-autostudy`，MIT，Copyright (c) 2025 cx-auto-study contributors。[固定版本](https://github.com/DaRin1403/xuexitong-autostudy/tree/12ae23c5ee07e802fa8cc3365ec3b38870d02be1)
- `course.js` 的 `.prev_next.next` 选择器来自 `CodFrm/cxmooc-tools`，MIT。该版本的许可证使用 `Copyright (c) [year] [fullname]` 占位行。[固定版本](https://github.com/CodFrm/cxmooc-tools/tree/2b81f7b55a68ea2ceb6ea0312a6791ebf3ed3dc5)
- `quiz/core/`、`quiz/dom/` 和 `#prevNextFocusNext` 选择器来自用户提供的本地 `chaoxing-auto-answer` 废案（`C:\Users\Lenovo\Desktop\xxt\src`），MIT，Copyright (c) 2026 chaoxing-auto-answer contributors。适配时将题库模式限定为精确题干匹配，并将富文本答案按纯文本转义。
- 静音接播、音频和字幕功能参考 `CodFrm/cxmooc-tools` 和 `DaRin1403/xuexitong-autostudy` 的播放功能。新增实现使用 Edge 提供的原生媒体与字幕轨接口。任务点确认参考废案的 `docs/research/02-dom-selectors.md`。

本目录的 [LICENSE](LICENSE) 保留了对应的版权行和 MIT 授权正文。

## 1.6.0 新增依赖

- [Tesseract.js v7.0.0](https://github.com/naptha/tesseract.js/tree/v7.0.0)，Apache-2.0。采用上游 npm 发布包的 `dist/tesseract.min.js`、`dist/worker.min.js` 及其许可证。发布包包含 MIT 的 buffer、regenerator-runtime、zlib.js，以及 BSD-3-Clause 的 ieee754；`vendor/ocr/` 随包保留对应声明与许可证正文。
- [Tesseract.js Core v7.0.0](https://github.com/naptha/tesseract.js-core/tree/v7.0.0)，Apache-2.0。采用 npm 包中的 `tesseract-core-lstm.wasm.js`、`tesseract-core-lstm.wasm` 和 LICENSE。固定 LSTM 通用版本，使用扩展本地 worker 与 WASM。
- [tessdata_fast 4.1.0](https://github.com/tesseract-ocr/tessdata_fast/tree/4.1.0)，Apache-2.0。采用 `chi_sim.traineddata`（约 2.47 MB）、`eng.traineddata`（约 4.11 MB）及 LICENSE。全部资源位于 `vendor/ocr/`。
- [chaoxingStudy-Helper d514368](https://github.com/myxuebi/chaoxingStudy-Helper/tree/d5143689219ed1518c0635cebf6d71dd4f98421b)，Apache-2.0，发布 v1.1。评估 `main.py` 与本地 ZIP 的图片和题型入口，采用独立练习数据结构与离线 OCR，未复制文件。
- [chaoxing-script 8dbdd74](https://github.com/fysh1010/chaoxing-script/tree/8dbdd7474fb18a425def600add627ee2227dd86a)，MIT，GitHub 无正式发布。评估 `index.js` 的配置与重试及本地快照，沿用本项目配置与标准取消信号，未复制文件。
- [Supabase v1.26.08](https://github.com/supabase/supabase/releases/tag/v1.26.08)，Apache-2.0，评估时仓库 HEAD 为 [c76cbaa](https://github.com/supabase/supabase/tree/c76cbaaeed4247e92a427593c3ba9ce2d893b3ab)。按组织隔离可用 PostgreSQL 行级权限实现，托管会引入部署和资源成本，迁移时需移植题库、身份及策略。首版采用契约兼容的本地文件服务和令牌权限，未复制 SDK 或服务文件。
