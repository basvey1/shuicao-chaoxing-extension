'use strict';
const assistNode = id => document.getElementById(id);
let assistSettings, assistJob, assistUndo;
let assistGeneration = 0;
const assistStatus = message => { assistNode('assist-status').textContent = message; };
const ocrAsset = name => chrome.runtime.getURL('vendor/ocr/' + name);
const originPermission = origin => {
  const address = new URL(origin);
  return address.protocol + '//' + address.hostname + '/*';
};

async function localOcr(image, signal) {
  signal.throwIfAborted();
  let worker;
  let timer, abort;
  let stopped = false;
  let rawWorker;
  const NativeWorker = globalThis.Worker;
  const ready = new Promise((resolve, reject) => {
    const stop = error => {
      stopped = true;
      rawWorker?.terminate();
      void worker?.terminate();
      reject(error);
    };
    abort = () => stop(signal.reason);
    timer = setTimeout(() => stop(new Error('本地 OCR 超时')), 45000);
    signal.addEventListener('abort', abort, { once: true });
    const finish = fn => value => {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      fn(value);
    };
    globalThis.Worker = class extends NativeWorker {
      constructor(...args) { super(...args); rawWorker = this; }
    };
    let startup;
    try {
      startup = Tesseract.createWorker(['chi_sim', 'eng'], 1, {
        workerPath: ocrAsset('worker.min.js'), workerBlobURL: false,
        corePath: ocrAsset('tesseract-core-lstm.wasm.js'), langPath: ocrAsset('').replace(/\/$/, ''),
        cacheMethod: 'none', gzip: false, errorHandler: error => finish(reject)(error)
      });
    } finally { globalThis.Worker = NativeWorker; }
    startup.then(async value => {
      worker = value;
      if (stopped) return;
      const { data } = await worker.recognize(image);
      finish(resolve)({ text: data.text, confidence: data.confidence });
    }).catch(finish(reject));
  });
  try { return await ready; } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', abort);
    rawWorker?.terminate();
    void worker?.terminate();
  }
}

async function configureAssist() {
  const chosen = { cloud: assistNode('cloud').checked,
    ocr: assistNode('remote-ocr').checked, mock: assistNode('mock').checked };
  if (!chosen.cloud && !chosen.ocr) return chosen;
  const origin = serviceOrigin(assistNode('service').value);
  const provider = assistNode('provider').value.trim();
  if (!origin || !assistNode('authorize').checked) {
    chosen.warning = '缺少服务地址或本次授权，继续使用本地功能。';
    return chosen;
  }
  if (chosen.ocr && !provider) {
    chosen.ocr = false;
    chosen.warning = '未填写模型或 OCR 接收方，相应功能已关闭。';
    if (!chosen.cloud) return chosen;
  }
  const token = assistNode('access').value;
  if (!await chrome.permissions.request({ origins: [originPermission(origin)] })) {
    chosen.warning = '浏览器未授予服务访问权限，继续使用本地功能。';
    return chosen;
  }
  return { ...chosen, origin, token };
}

function describeServiceConsent() {
  const origin = serviceOrigin(assistNode('service').value.trim());
  const endpoint = origin && origin + '/v1/model/suggest';
  const confirmed = recipientInfo && recipientInfo.endpoint === endpoint && recipientInfo.ocr;
  const node = assistNode('consent');
  if (node) node.textContent = '练习服务：' + (origin || '未配置') + '。OCR 上游：' +
    (confirmed || '未确认') + '。云题库发送题干与选项；远程 OCR 发送题图。';
}

async function remoteCall(path, payload, signal) {
  const settings = assistSettings;
  const { origin, token } = settings;
  const checkAccess = async () => {
    signal.throwIfAborted();
    const granted = await chrome.permissions.contains({ origins: [originPermission(origin)] });
    signal.throwIfAborted();
    if (!granted || settings !== assistSettings || !assistNode('authorize').checked) {
      const error = new Error('服务访问权限或发送同意已撤回，请重新授权。');
      error.denied = true;
      throw error;
    }
  };
  for (let retry = 0; retry < 2; retry++) {
    await checkAccess();
    const response = await fetch(origin + path, {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...(token && { Authorization: 'Bearer ' + token }) },
      body: JSON.stringify(payload), redirect: 'error', credentials: 'omit',
      signal: AbortSignal.any([signal, AbortSignal.timeout(8000)])
    });
    if (response.status === 401 || response.status === 403) {
      const error = new Error('服务拒绝访问，题库权限可能已撤回。');
      error.denied = true;
      throw error;
    }
    if (response.status === 429 && !retry) {
      const wait = Number(response.headers.get('Retry-After') || 0);
      if (!Number.isFinite(wait) || wait > 2) throw new Error('服务达到查询上限，可稍后重试。');
      await new Promise((resolve, reject) => {
        const abort = () => { clearTimeout(timer); reject(signal.reason); };
        const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve(); }, Math.max(750, wait * 1000));
        if (signal.aborted) abort();
        else signal.addEventListener('abort', abort, { once: true });
      });
      continue;
    }
    if (!response.ok) throw new Error(response.status === 429 ? '服务达到查询上限，可稍后重试。' : '服务暂不可用。');
    const data = await boundedJson(response);
    await checkAccess();
    return data;
  }
}

function serviceOrigin(value) {
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.username && !url.password &&
      url.pathname === '/' && !url.search && !url.hash) return url.origin;
  } catch { /* Empty or invalid address keeps network access disabled. */ }
}

function mockSearch(query) {
  const stem = CXCore.normalizeQuestion('一个字节包含多少位？');
  return { matches: query.type === 'fill' && query.stem === stem ?
    [{ type: 'fill', values: ['8'], matchType: 'exact', source: '本地模拟题库', version: 'mock-v1' }] : [] };
}

async function practiceImage(question) {
  const image = holder.querySelector('img');
  if (question.image && image?.src === question.image) return question.image;
  const region = holder.querySelector('#prompt-region');
  const bounds = region?.getBoundingClientRect();
  if (!bounds?.width || !bounds.height) return;
  const scale = Math.min(2, Math.sqrt(4000000 / (bounds.width * bounds.height)));
  const canvas = document.createElement('canvas');
  canvas.width = Math.ceil(bounds.width * scale);
  canvas.height = Math.ceil(bounds.height * scale);
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.scale(scale, scale);
  ctx.fillStyle = 'white';
  ctx.fillRect(0, 0, bounds.width, bounds.height);
  const localCanvas = region.querySelector('canvas');
  if (localCanvas) {
    const rect = localCanvas.getBoundingClientRect();
    ctx.drawImage(localCanvas, rect.left - bounds.left, rect.top - bounds.top, rect.width, rect.height);
  }
  const source = region.querySelector('img');
  if (source?.complete && source.naturalWidth) {
    const rect = source.getBoundingClientRect();
    ctx.drawImage(source, rect.left - bounds.left, rect.top - bounds.top, rect.width, rect.height);
  }
  if (localCanvas || source?.naturalWidth) return canvas.toDataURL('image/png');
}

function validateSuggestion(question, result) {
  if (result?.type !== question.type || !Array.isArray(result.values) ||
    result.values.some(value => typeof value !== 'string' || !value.trim() || value.length > 8000)) return null;
  let values = result.values;
  if (['single', 'multiple', 'judge'].includes(question.type)) {
    if (!question.options.length) return null;
    values = values.map(value => {
      if (question.type === 'judge') {
        if (/^(?:a|1|true|对|正确|√)$/i.test(value.trim())) return '正确';
        if (/^(?:b|0|false|错|错误|×)$/i.test(value.trim())) return '错误';
      }
      const exact = question.options.filter(option => option.trim() === value.trim());
      if (exact.length === 1) return exact[0];
      const normalized = CXCore.normalizeOptionText(value);
      if (!normalized) return null;
      const matches = question.options.filter(option => CXCore.normalizeOptionText(option) === normalized);
      return matches.length === 1 ? matches[0] : null;
    });
    if (values.some(value => !value) || new Set(values).size !== values.length || !values.length ||
      (question.type !== 'multiple' && values.length !== 1)) return null;
  } else if (values.length !== (question.blanks || 1)) return null;
  return { values, source: String(result.source || '题库').slice(0, 100), version: String(result.version || '').slice(0, 80) };
}

function extractImagePrompt(text) {
  const lines = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const start = lines.findIndex(line => /^A\s*[.、:：)）]\s*\S/i.test(line));
  if (start < 1) return { stem: text, options: [] };
  const options = [];
  for (const line of lines.slice(start)) {
    const choice = /^([A-Z])\s*[.、:：)）]\s*(\S.*)$/i.exec(line);
    if (!choice || choice[1].toUpperCase() !== String.fromCharCode(65 + options.length)) {
      return { stem: text, options: [] };
    }
    options.push(choice[2]);
  }
  return options.length > 1 ? { stem: lines.slice(0, start).join('\n'), options } : { stem: text, options: [] };
}

async function assistQuestion() {
  assistJob?.abort();
  assistUndo = undefined;
  assistNode('assist-undo').disabled = true;
  if (!assistSettings || !attempt || attempt.result) return;
  const controller = assistJob = new AbortController();
  const { signal } = controller;
  const question = attempt.questions[index];
  const target = index;
  const version = inputVersion;
  const attemptId = attempt.attemptId;
  let revision;
  const current = () => !signal.aborted && attempt?.attemptId === attemptId &&
    inputVersion === version && index === target && !attempt.result &&
    (revision == null || attempt.drafts[target].revision === revision);
  await writes;
  if (!current()) return;
  const draft = attempt.drafts[target];
  revision = draft.revision;
  if (draft.values.some(value => value.trim()) && !draft.source) {
    return assistStatus('本题已有手动草稿，跳过自动填答。');
  }
  let stem = assistNode('stem').textContent.trim();
  let warning = assistSettings.warning || '';
  assistStatus('正在识别并查询本题…');
  try {
    if (!stem) {
      const image = await practiceImage(question);
      if (!current()) return;
      if (!image || image.length > 3000000) return assistStatus('练习题图片未加载或超出大小限制。');
      let output;
      try { output = await localOcr(image, signal); } catch (error) {
        if (signal.aborted) throw error;
        warning = '本地 OCR 不可用。';
      }
      if ((!output?.text || !Number.isFinite(output.confidence) || output.confidence < 65) &&
        assistSettings.origin && assistSettings.ocr) {
        output = await remoteCall('/v1/ocr', { image }, signal);
      }
      if (!current()) return;
      if (typeof output?.text !== 'string' || !output.text.trim() ||
        !Number.isFinite(output.confidence) || output.confidence < 65 || output.confidence > 100) {
        return assistStatus(warning || '识别置信度不足，已跳过。');
      }
      stem = output.text.slice(0, 8000);
      const extracted = !question.options.length && ['single', 'multiple'].includes(question.type)
        ? extractImagePrompt(stem) : {stem, options: []};
      const { attempt: updated, stale } = await practice('recognizedOptions', {
        index: target, revision, options: extracted.options, stem: extracted.stem
      });
      if (!current() || stale || updated?.result) return;
      adopt(updated);
      revision = updated.drafts[target].revision;
      stem = extracted.stem;
      render();
      assistNode('stem').textContent = stem;
      refreshModelQuestion();
    }
    if (!stem) return assistStatus('没有可读取的题干，已跳过。');
    const options = [...holder.querySelectorAll('input[type=radio], input[type=checkbox]')].map(field => field.value);
    const rendered = { ...question, options };
    if (!question.stem && options.length) {
      const labels = new Set(options.map(CXCore.normalizeOptionText));
      const lines = stem.split(/\r?\n/);
      while (lines.length > 1) {
        const tail = lines.at(-1).trim().replace(/^[A-Z][.、:：)）]\s*/i, '');
        if (tail && !labels.has(CXCore.normalizeOptionText(tail))) break;
        lines.pop();
      }
      stem = lines.join('\n').trim();
    }
    const payload = { type: question.type, stem: CXCore.normalizeQuestion(stem), options: options.map(CXCore.normalizeOptionText), blanks: question.blanks };
    if (!payload.stem) return assistStatus('无法归一化题干，已跳过。');
    const local = !question.stem ? await practice('lookup', { query: payload }) :
      { conflict: question.conflict, matches: question.matches.map(match => ({ ...match, type: question.type })) };
    if (!current()) return;
    if (local.conflict) {
      if (!question.stem) await practice('lookupConflict', { index: target, revision });
      return assistStatus('本地题库的候选答案冲突，已跳过填答。');
    }
    let matches = local.matches;
    let verifiedReference = matches.length === 1;
    if (!current()) return;
    if (!matches.length && assistSettings.mock) {
      matches = mockSearch(payload).matches;
      verifiedReference = matches.length === 1;
    }
    if (!matches.length && assistSettings.cloud && assistSettings.origin && navigator.onLine) {
      try {
        const result = await remoteCall('/v1/questions/search', payload, signal);
        if (!Array.isArray(result?.matches) || result.matches.length > 25 || result.matches.some(match =>
          !match || match.type !== question.type || typeof match.source !== 'string' ||
          typeof match.version !== 'string' || !Array.isArray(match.values))) throw new Error('云题库返回格式无效。');
        matches = result.matches;
        if (result.unverifiedLegacy > 0) warning = "云题库有旧记录缺少原始题干，需重新导入后才能精确匹配。";
      }
      catch (error) {
        warning = navigator.onLine ? error.message : '当前离线，继续使用本地题库。';
        if (error.denied) return assistStatus(warning);
      }
      if (!Array.isArray(matches)) { matches = []; warning ||= '云题库返回格式无效。'; }
      verifiedReference = matches.length === 1 && matches[0]?.matchType === 'exact';
    }
    if (!current()) return;
    if (matches.length > 1) {
      const sources = [...new Set(matches.map(match => String(match?.source || '题库').slice(0, 80)))];
      return assistStatus('匹配答案存在冲突，已跳过。来源：' + sources.join('、'));
    }
    if (!current()) return;
    const answer = validateSuggestion(rendered, matches[0]);
    if (!answer) return assistStatus(warning || (matches.length ? '答案结构或选项无法核对，已跳过。' : '未找到可用答案。'));
    const source = [answer.source, answer.version].filter(Boolean).join(' · ').slice(0, 200);
    if (!await save(answer.values, source, version, { source, verified: verifiedReference }, signal, {revision})) return;
    revision++;
    if (!current() || attempt.drafts[target].source !== source) return;
    assistUndo = { attemptId, revision, index: target, version, values: draft.values, source: draft.source, reference: draft.reference };
    render();
    if (!attempt.questions[target].stem) assistNode('stem').textContent = stem;
    assistNode('assist-undo').disabled = false;
    assistStatus([warning, `已填入可编辑草稿 · ${source}`].filter(Boolean).join(' '));
  } catch (error) {
    if (current()) {
      assistStatus(!navigator.onLine ? '当前离线，可恢复在线后重试。' :
        error?.name === 'TimeoutError' ? '服务超时，可稍后重新查询。' :
          error?.message || '识别或查询不可用，已跳过。');
    }
  }
}

assistNode('assist-start').onclick = async () => {
  if (!attempt || attempt.result) return assistStatus('请先打开尚未交卷的练习。');
  const generation = ++assistGeneration;
  const attemptId = attempt.attemptId;
  assistNode('assist-start').disabled = true;
  assistNode('assist-stop').disabled = false;
  try {
    const configured = await configureAssist();
    if (generation !== assistGeneration || attempt?.attemptId !== attemptId || attempt.result) return;
    assistSettings = configured;
    if (navigator.onLine === false && assistSettings.origin) {
      assistSettings.warning = '当前离线，继续使用本地题库与 OCR。';
    }
    assistNode('assist-stop').disabled = assistNode('assist-retry').disabled = false;
    void assistQuestion();
  } catch {
    if (generation !== assistGeneration) return;
    assistNode('assist-start').disabled = false;
    assistNode('assist-stop').disabled = true;
    assistStatus('无法启动辅助，请核对服务设置。');
  }
};
function describeConsent() {
  describeServiceConsent();
  assistNode('authorize').checked = false;
}
assistNode('service').addEventListener('input', describeConsent);
assistNode('provider').addEventListener('input', describeConsent);
for (const id of ['cloud', 'remote-ocr']) {
  assistNode(id).addEventListener('change', () => { assistNode('authorize').checked = false; });
}
assistNode('assist-stop').onclick = () => {
  invalidateModelQuestion();
  assistGeneration++;
  assistJob?.abort();
  assistSettings = undefined;
  assistNode('assist-start').disabled = false;
  assistNode('assist-stop').disabled = assistNode('assist-retry').disabled = true;
  assistStatus('辅助已停止。');
};
function invalidateRemoteAssist() {
  assistGeneration++;
  assistJob?.abort();
  if (assistSettings) assistSettings = { mock: assistSettings.mock };
  assistNode('assist-start').disabled = false;
  assistNode('assist-stop').disabled = !assistSettings;
  assistStatus('远程授权已失效。可继续使用本地功能，重新开始辅助可授权远程访问。');
}
for (const id of ['service', 'provider', 'access', 'cloud', 'remote-ocr', 'authorize']) {
  assistNode(id).addEventListener('input', () => {
    if (id !== 'authorize') assistNode('authorize').checked = false;
    if (id !== 'authorize' || !assistNode('authorize').checked) invalidateRemoteAssist();
  });
}
chrome.permissions.onRemoved.addListener(invalidateRemoteAssist);
assistNode('assist-retry').onclick = () => void assistQuestion();
window.addEventListener('online', () => {
  if (assistSettings?.origin && attempt && !attempt.result) assistStatus('网络已恢复，可点击「重新查询本题」。');
});
window.addEventListener('offline', () => {
  if (assistSettings && attempt && !attempt.result) assistStatus('当前离线，可继续使用本地题库与 OCR。');
});
assistNode('assist-undo').onclick = async () => {
  if (!assistUndo || assistUndo.attemptId !== attempt?.attemptId || assistUndo.index !== index || assistUndo.version !== inputVersion) return;
  assistJob?.abort();
  if (!await save(assistUndo.values, assistUndo.source, ++inputVersion, assistUndo.reference || {}, undefined, assistUndo)) return;
  assistUndo = undefined;
  assistNode('assist-undo').disabled = true;
  render();
  assistStatus('本次填答已撤销。');
};
