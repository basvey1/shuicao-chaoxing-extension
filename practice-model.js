'use strict';
const model = name => document.getElementById('model-' + name);
let modelRequest, suggestion, modelUndo, modelVersion = 0;
let recipientInfo;
const modelFields = ['mode', 'url', 'id', 'key'];
const serviceFields = ['service', 'provider', 'access', 'authorize', 'cloud', 'remote-ocr'];

function modelSettings() {
  const mode = model('mode').value;
  if (mode === 'off') return {};
  if (mode === 'service') {
    const origin = serviceOrigin(assistNode('service').value.trim());
    return { endpoint: origin && origin + '/v1/model/suggest', key: assistNode('access').value.trim(), mode };
  }
  try {
    const url = new URL(model('url').value.trim());
    if (url.protocol !== 'https:' || url.username || url.password || /[?#]/.test(url.href)) return {};
    const path = url.pathname.replace(/\/+$/, '');
    url.pathname = path.endsWith('/chat/completions') ? path : path + '/chat/completions';
    return { endpoint: url.href, key: model('key').value.trim(), id: model('id').value.trim(), mode };
  } catch { return {}; }
}

function invalidateModelQuestion() {
  modelVersion++;
  modelRequest?.abort();
  modelRequest = undefined;
  model('cancel').disabled = true;
  suggestion = modelUndo = undefined;
  model('apply').disabled = model('undo').disabled = true;
  model('consent').checked = false;
  model('answer').textContent = '';
}

function refreshModelSettings() {
  const config = modelSettings();
  model('recipient').hidden = config.mode !== 'service';
  model('direct').hidden = model('mode').value !== 'direct';
  model('endpoint').textContent = config.endpoint || (model('mode').value === 'off' ? '' : '请填写有效的 HTTPS 地址，去掉账号、查询串和片段。');
  model('status').textContent = config.endpoint && config.key && (config.mode === 'service' || config.id) ? '已配置' : '未配置';
}

function questionPayload() {
  const question = attempt?.questions[index];
  const stem = assistNode('stem')?.textContent.trim();
  if (!question || !stem) return;
  return { type: question.type, stem, options: question.options, blanks: question.blanks };
}

function refreshModelQuestion() {
  const payload = questionPayload();
  const config = modelSettings();
  const recipient = config.mode === 'service' ?
    '\n服务端确认的上游：' + (recipientInfo && recipientInfo.endpoint === config.endpoint && recipientInfo.model || '未确认') : '';
  model('preview').textContent = payload ? (config.endpoint || '未配置端点') + recipient + '\n' +
    JSON.stringify(payload, null, 2) : '请先打开练习并识别题干。';
  model('request').disabled = !payload || Boolean(attempt?.result);
}

async function boundedJson(response, limit = 65536) {
  const reader = response.body?.getReader();
  if (!reader) throw new Error('响应为空。');
  const decoder = new TextDecoder();
  let length = 0, text = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if ((length += value.length) > limit) throw new Error('响应超出大小限制。');
      text += decoder.decode(value, { stream: true });
    }
    return JSON.parse(text + decoder.decode());
  } finally { await reader.cancel().catch(() => {}); }
}

function decodeSuggestion(data, mode) {
  if (mode === 'service') return data;
  const message = data?.choices?.[0]?.message;
  if (message?.refusal) throw new Error('模型拒绝回答。');
  if (typeof message?.content !== 'string' || !message.content.trim()) throw new Error('模型未返回可解析的内容。');
  const raw = message.content.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(raw);
  try { return JSON.parse(fenced?.[1] || raw); }
  catch { throw new Error('模型输出不是有效 JSON。'); }
}

function modelHttp(status, code) {
  if (code === 'upstream_timeout') return '供应商响应超时。';
  if (code === 'model_refused') return '模型拒绝回答。';
  if (code === 'invalid_upstream_response') return '供应商响应无法解析。';
  return ({ 401: '凭据无效，请检查 Key 或服务令牌。', 403: '访问被拒绝，请检查模型或服务权限。',
    404: '地址或模型不存在，请检查端点和模型 ID。', 429: '请求受到限流，请稍后重试。' })[status] ||
    (status >= 500 ? '上游服务暂不可用。' : '服务拒绝了请求，请检查配置。');
}

async function requestModel(test) {
  const output = model(test ? 'status' : 'answer');
  const config = modelSettings();
  if (!config.endpoint || !config.key || (config.mode === 'direct' && !config.id)) return output.textContent = '未配置，请检查地址、模型和凭据。';
  if (!test && !model('consent').checked) return output.textContent = '请先核对发送内容并同意。';
  const payload = test ? { type: 'fill', stem: '固定连接测试：请在唯一空中填写 OK。', options: [], blanks: 1 } : questionPayload();
  if (!payload || (!test && attempt.result)) return;
  if (new TextEncoder().encode(JSON.stringify(payload)).length > 24000) return output.textContent = '题目超出请求大小限制。';
  modelRequest?.abort();
  const controller = modelRequest = new AbortController();
  const version = ++modelVersion;
  const attemptId = attempt?.attemptId, target = index, revision = attempt?.drafts[target]?.revision;
  const questionVersion = inputVersion;
  const current = () => !controller.signal.aborted && modelVersion === version &&
    (test || (attempt?.attemptId === attemptId && index === target && !attempt.result &&
      attempt.drafts[target].revision === revision && inputVersion === questionVersion && model('consent').checked));
  suggestion = undefined;
  model('apply').disabled = true;
  model('cancel').disabled = false;
  output.textContent = '等待主机授权…';
  try {
    const origins = [originPermission(config.endpoint)];
    if (!await chrome.permissions.request({ origins })) throw new Error('浏览器未授予主机权限。');
    if (!current()) return;
    if (!await chrome.permissions.contains({ origins })) throw new Error('主机权限已撤回，请重新授权。');
    if (!current()) return;
    output.textContent = '请求中…';
    let body;
    if (config.mode === 'direct') {
      body = { model: config.id, max_tokens: 768, messages: [
        { role: 'system', content: 'Return one JSON object with type and values (array of strings). Use the exact option text. Do not invent an answer if unsure.' },
        { role: 'user', content: JSON.stringify(payload) }
      ] };
    } else body = payload;
    const response = await fetch(config.endpoint, { method: 'POST', redirect: 'error', credentials: 'omit',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + config.key },
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(12000)]), body: JSON.stringify(body) });
    const data = await boundedJson(response).catch(error => { if (response.ok) throw error; return {}; });
    if (!current()) return;
    if (!await chrome.permissions.contains({ origins })) throw new Error('主机权限已撤回，请重新授权。');
    if (!current()) return;
    if (!response.ok) throw new Error(modelHttp(response.status, data?.code));
    const answer = validateSuggestion(payload, decodeSuggestion(data, config.mode));
    if (!answer) throw new Error('响应的题型、答案数量或选项不符合契约。');
    if (test) {
      if (answer.values[0].trim().toUpperCase() !== 'OK') throw new Error('模型未按固定示例返回 OK。');
      return output.textContent = '测试成功';
    }
    suggestion = { answer, modelId: config.id || String(data.version || '自建服务'), attemptId, target, revision, version };
    output.textContent = '未验证的模型建议 · ' + suggestion.modelId + ' · ' + answer.values.join(' / ');
    model('apply').disabled = false;
  } catch (error) {
    if (current()) {
      const hint = !navigator.onLine ? '当前离线。' : error.name === 'TimeoutError' ? '请求超时。' :
        error instanceof SyntaxError ? '响应无法解析。' : error instanceof TypeError ? '连接失败，请检查 HTTPS 端点和网络。' : error.message;
      output.textContent = '失败：' + hint;
    }
  } finally {
    if (modelRequest === controller) { modelRequest = undefined; model('cancel').disabled = true; }
  }
}

for (const id of modelFields) model(id).addEventListener('input', () => {
  invalidateModelQuestion();
  refreshModelSettings();
  refreshModelQuestion();
});
for (const id of serviceFields) assistNode(id).addEventListener('input', () => {
  if (['service', 'access'].includes(id)) { recipientInfo = undefined; describeServiceConsent(); }
  if (model('mode').value === 'service') { invalidateModelQuestion(); refreshModelSettings(); refreshModelQuestion(); }
});
model('consent').onchange = () => { if (!model('consent').checked) invalidateModelQuestion(); };
model('reveal').onclick = () => {
  const field = model('key');
  field.type = field.type === 'password' ? 'text' : 'password';
  model('reveal').textContent = field.type === 'password' ? '显示 Key' : '隐藏 Key';
};
model('clear').onclick = () => { model('key').value = ''; model('key').dispatchEvent(new Event('input')); };
model('save').onclick = async () => {
  const mode = model('mode').value;
  const config = modelSettings();
  if (mode === 'direct' && (!config.endpoint || !config.id)) {
    model('status').textContent = '请先填写有效的 HTTPS 地址与模型 ID。';
    return;
  }
  try {
    await chrome.storage.local.set({ practiceModelSettings: {
      mode, ...(mode === 'direct' && { url: config.endpoint, id: config.id })
    } });
    model('status').textContent += ' · 已保存非敏感设置';
  } catch { model('status').textContent = '无法保存设置，请重试。'; }
};
model('recipient').onclick = async () => {
  const config = modelSettings();
  if (config.mode !== 'service' || !config.endpoint || !config.key) {
    model('status').textContent = '请先填写自建服务与访问令牌。';
    return;
  }
  const version = modelVersion;
  try {
    const origins = [originPermission(config.endpoint)];
    if (!await chrome.permissions.request({ origins }) || version !== modelVersion) return;
    const response = await fetch(new URL('/v1/recipients', config.endpoint), {
      method: 'POST', headers: {'Content-Type': 'application/json', Authorization: 'Bearer ' + config.key},
      body: '{}', credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(6000)
    });
    const data = response.ok ? await boundedJson(response) : null;
    if (version !== modelVersion || !await chrome.permissions.contains({ origins }) || version !== modelVersion) return;
    const host = value => typeof value === 'string' && /^[a-z0-9.-]{1,253}$/i.test(value) ? value : null;
    recipientInfo = { endpoint: config.endpoint, model: host(data?.model), ocr: host(data?.ocr) };
    model('status').textContent = recipientInfo.model ? '已查询服务端配置。' : '服务端未确认模型上游。';
    refreshModelQuestion();
    describeServiceConsent();
  } catch {
    if (version === modelVersion) model('status').textContent = '无法查询上游，接收方未确认。';
  }
};
model('test').onclick = () => void requestModel(true);
model('request').onclick = () => void requestModel(false);
model('cancel').onclick = () => {
  invalidateModelQuestion();
  model('status').textContent = '请求已取消。';
  model('answer').textContent = '请求已取消。';
};
async function refreshHostPermissions() {
  const select = model('permissions');
  const previous = select.value;
  const { origins = [] } = await chrome.permissions.getAll();
  const hosts = origins.filter(origin => !['https://*.chaoxing.com/*'].includes(origin));
  select.replaceChildren(new Option('请选择主机', ''), ...hosts.map(origin => new Option(origin, origin)));
  if (hosts.includes(previous)) select.value = previous;
}
model('revoke').onclick = async () => {
  const host = model('permissions').value;
  if (!host) return model('status').textContent = '请选择要撤回的主机。';
  invalidateModelQuestion();
  try {
    const origins = [host];
    await chrome.permissions.remove({ origins });
    model('status').textContent = await chrome.permissions.contains({ origins }) ? '该权限仍有效。' : '已撤回所选权限。';
    await refreshHostPermissions();
  } catch { model('status').textContent = '撤回权限失败。'; }
};
chrome.permissions.onAdded.addListener(() => void refreshHostPermissions());
chrome.permissions.onRemoved.addListener(() => void refreshHostPermissions());
void refreshHostPermissions();
model('apply').onclick = async () => {
  const item = suggestion;
  if (!item || item.version !== modelVersion || item.attemptId !== attempt?.attemptId || index !== item.target ||
    attempt.result || attempt.drafts[index].revision !== item.revision || !model('consent').checked) return;
  const previous = attempt.drafts[index];
  const { endpoint } = modelSettings();
  if (!endpoint || !await chrome.permissions.contains({ origins: [originPermission(endpoint)] })) {
    invalidateModelQuestion();
    model('answer').textContent = '主机权限已撤回，请重新授权。';
    return;
  }
  if (item.version !== modelVersion || index !== item.target || attempt?.result ||
    attempt?.drafts[index]?.revision !== item.revision) return;
  const source = ('模型建议 · ' + item.modelId).slice(0, 200);
  model('apply').disabled = true;
  if (!await save(item.answer.values, source, inputVersion, { source, verified: false }, undefined, item)) return;
  if (item.version !== modelVersion || attempt.drafts[index].revision !== item.revision + 1 ||
    attempt.drafts[index].source !== source) return;
  suggestion = undefined;
  modelUndo = { ...item, previous, revision: item.revision + 1 };
  render();
  model('undo').disabled = false;
  model('answer').textContent = '已采纳，可编辑或撤销。';
};
model('undo').onclick = async () => {
  const item = modelUndo;
  if (!item || item.version !== modelVersion || index !== item.target || attempt.drafts[index].revision !== item.revision) return;
  modelUndo = undefined;
  if (!await save(item.previous.values, item.previous.source, inputVersion, item.previous.reference || {}, undefined, item)) return;
  render();
  model('undo').disabled = true;
  model('answer').textContent = '已撤销采纳。';
};
chrome.permissions.onRemoved.addListener(() => {
  recipientInfo = undefined;
  invalidateModelQuestion();
  refreshModelQuestion();
  describeServiceConsent();
  model('status').textContent = '主机权限已变化，请重新授权。';
});
if (location.search === '?settings=model') model('settings').open = true;
void chrome.storage.local.get('practiceModelSettings').then(({ practiceModelSettings: saved }) => {
  for (const id of modelFields.filter(id => id !== 'key')) if (saved?.[id] && !model(id).value.trim().replace(/^off$/, '')) model(id).value = saved[id];
  refreshModelSettings();
  refreshModelQuestion();
});
