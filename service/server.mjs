import { createServer } from 'node:http';
import { readFile, writeFile, rename } from 'node:fs/promises';
import { timingSafeEqual } from 'node:crypto';
import '../quiz/core/normalize.js';

const { normalizeQuestion, normalizeOptionText } = globalThis.CXCore;
const types = new Set(['single', 'multiple', 'judge', 'fill', 'short']);
let config;
try { config = JSON.parse(await readFile(process.env.STUDY_SERVICE_CONFIG || './service-config.json', 'utf8')); }
catch { throw new Error('Cannot read service configuration. Check STUDY_SERVICE_CONFIG and JSON syntax.'); }
if (!config || typeof config !== 'object' || Array.isArray(config) ||
  (config.port !== undefined && (!Number.isInteger(config.port) || config.port < 1 || config.port > 65535)) ||
  (config.bankFile !== undefined && (typeof config.bankFile !== 'string' || !config.bankFile.trim())) ||
  (config.extensionOrigins !== undefined && (!Array.isArray(config.extensionOrigins) ||
    config.extensionOrigins.some(value => typeof value !== 'string' || !/^chrome-extension:\/\/[a-p]{32}$/.test(value)))) ||
  (config.accounts !== undefined && (!Array.isArray(config.accounts) || config.accounts.some(account =>
    !account || typeof account.token !== 'string' || !account.token.trim() || typeof account.bank !== 'string' ||
    !/^[\w-]{1,64}$/.test(account.bank) || ['write', 'model', 'ocr'].some(key =>
      account[key] !== undefined && typeof account[key] !== 'boolean'))))) {
  throw new Error('Invalid service configuration. Check port, bankFile, extensionOrigins and accounts.');
}
class ServiceError extends Error {
  constructor(status, code, entry) { super(code); this.status = status; this.code = code; this.entry = entry; }
}
function httpsService(value) {
  if (typeof value !== 'string' || !URL.canParse(value)) return false;
  const url = new URL(value);
  return url.protocol === 'https:' && !url.username && !url.password;
}
if ((config.model && !httpsService(config.model.url)) || (config.ocrUrl && !httpsService(config.ocrUrl))) {
  throw new Error('Upstream endpoints must use HTTPS.');
}
const bankFile = config.bankFile || './service-bank.json';
let banks;
try { banks = JSON.parse(await readFile(bankFile, 'utf8')); }
catch (error) { if (error.code !== 'ENOENT') throw error; banks = {}; }
let writes = Promise.resolve();
const buckets = new Map();

function equal(left, right) {
  if (typeof right !== 'string' || !right) return false;
  const a = Buffer.from(left), b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

async function jsonBody(req) {
  let length = 0;
  const chunks = [];
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > 8_000_000) {
      req.resume();
      throw new ServiceError(413, 'request_too_large');
    }
    chunks.push(chunk);
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks));
    if (body && typeof body === 'object' && !Array.isArray(body)) return body;
  } catch {}
  throw new ServiceError(400, 'invalid_input');
}

async function upstreamJson(response) {
  if (!response.ok) throw new ServiceError(response.status === 429 ? 429 : 502, 'upstream_http_error');
  const reader = response.body?.getReader();
  if (!reader) throw new ServiceError(502, 'invalid_upstream_response');
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if ((size += value.length) > 65536) throw new ServiceError(502, 'invalid_upstream_response');
      chunks.push(value);
    }
    try { return JSON.parse(Buffer.concat(chunks)); }
    catch { throw new ServiceError(502, 'invalid_upstream_response'); }
  } finally { await reader.cancel().catch(() => {}); }
}

function strings(values, size = 26) {
  return Array.isArray(values) && values.length <= size && values.every(value =>
    typeof value === 'string' && value.length <= 8000);
}

function question(raw) {
  if (!types.has(raw?.type) || typeof raw.stem !== 'string' || raw.stem.length > 8000 || !strings(raw.options)) return null;
  const stem = normalizeQuestion(raw.stem);
  return stem ? { type: raw.type, stem, options: raw.options.map(normalizeOptionText) } : null;
}

function validValues(query, values, blanks) {
  if (!strings(values) || !values.length || values.some(value => !value.trim())) return false;
  if (query.type === 'fill') return blanks === undefined || (Number.isInteger(blanks) && blanks === values.length);
  if (query.type !== 'multiple' && values.length !== 1) return false;
  if (query.type === 'judge') return /^(?:a|b|true|false|正确|错误|对|错|√|×|1|0)$/i.test(values[0].trim());
  if (query.type === 'short') return true;
  const options = query.options.map(normalizeOptionText);
  const keys = values.map(normalizeOptionText);
  return keys.every(key => key && (!options.length || options.filter(option => option === key).length === 1)) &&
    new Set(keys).size === keys.length;
}

const currentBankVersion = globalThis.CXCore.NORMALIZE_VERSION;
function rebuildBank(bank) {
  if (!Array.isArray(bank?.entries)) return { entries: [], unverified: 0 };
  const entries = [];
  let unverified = 0;
  for (const entry of bank.entries) {
    const source = typeof entry.rawStem === 'string' && entry.rawStem.trim() ? entry.rawStem :
      entry.normalizeVersion === currentBankVersion ? entry.stem : '';
    const stem = normalizeQuestion(source);
    if (!stem) { unverified++; continue; }
    entries.push({ ...entry, stem, options: Array.isArray(entry.rawOptions) ?
      entry.rawOptions.map(normalizeOptionText) : entry.options });
  }
  return { entries, unverified };
}
const activeBanks = new Map(Object.entries(banks).map(([id, bank]) => [id, rebuildBank(bank)]));

function importBank(group, body) {
  const work = writes.then(async () => {
    const entries = body.entries.map((entry, index) => {
      const query = question(entry);
      if (!query || !validValues(query, entry.values, entry.blanks) || typeof entry.source !== 'string' || !entry.source.trim()) {
        throw new ServiceError(400, 'invalid_input', index + 1);
      }
      return { ...query, rawStem: entry.stem, rawOptions: entry.options, normalizeVersion: currentBankVersion,
        values: entry.values, source: entry.source.slice(0, 100) };
    });
    const version = new Date().toISOString();
    const updated = { ...banks, [group]: { version, entries } };
    await writeFile(bankFile + '.tmp', JSON.stringify(updated), { mode: 0o600 });
    await rename(bankFile + '.tmp', bankFile);
    banks = updated;
    activeBanks.set(group, rebuildBank(updated[group]));
    return { count: entries.length, version };
  });
  writes = work.catch(() => {});
  return work;
}

async function relayModel(payload, signal) {
  const model = config.model;
  if (!model?.url || !model?.name || !process.env.STUDY_MODEL_KEY) return null;
  const result = await fetch(model.url, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + process.env.STUDY_MODEL_KEY },
    redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(7000)]),
    body: JSON.stringify({ model: model.name, messages: [
      { role: 'system', content: 'Answer the practice question. Return only JSON with type and values (an array of strings). Use exact option text. If unsure, return empty values.' },
      { role: 'user', content: JSON.stringify(payload) }
    ] })
  });
  const data = await upstreamJson(result);
  const message = data?.choices?.[0]?.message;
  if (message?.refusal) throw new ServiceError(422, 'model_refused');
  const content = typeof message?.content === 'string' ? message.content.trim() : '';
  let answer;
  try { answer = JSON.parse(/^\x60\x60\x60(?:json)?\s*([\s\S]*?)\s*\x60\x60\x60$/i.exec(content)?.[1] || content); }
  catch { throw new ServiceError(502, 'invalid_upstream_response'); }
  if (answer?.type !== payload.type || !validValues(payload, answer.values, payload.blanks)) {
    throw new ServiceError(502, 'invalid_upstream_response');
  }
  return { type: answer.type, values: answer.values, version: model.name };
}

createServer(async (req, res) => {
  const origin = req.headers.origin;
  const allowed = (config.extensionOrigins || []).includes(origin);
  const headers = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', Vary: 'Origin' };
  if (allowed) Object.assign(headers, { 'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'POST', 'Access-Control-Allow-Headers': 'authorization, content-type' });
  const defaultCodes = { 400: 'invalid_input', 403: 'permission_denied', 404: 'not_found', 405: 'method_not_allowed',
    413: 'request_too_large', 415: 'unsupported_content_type', 429: 'rate_limited', 500: 'internal_error',
    502: 'invalid_upstream_response', 503: 'service_unavailable', 504: 'upstream_timeout' };
  const reply = (status, body = {}) => { res.writeHead(status, headers); res.end(status === 204 ? '' :
    JSON.stringify(defaultCodes[status] ? { code: defaultCodes[status], ...body } : body)); };
  if (origin && !allowed) return reply(403);
  if (req.method === 'OPTIONS' && allowed) return reply(204);
  if (req.method !== 'POST') return reply(405);
  if (!String(req.headers['content-type'] || '').startsWith('application/json')) return reply(415);
  const token = (req.headers.authorization || '').replace(/^Bearer /, '');
  const account = (config.accounts || []).find(item => equal(token, item.token));
  if (!account || typeof account.bank !== 'string' || !/^[\w-]{1,64}$/.test(account.bank)) return reply(403);
  const now = Date.now();
  const limit = buckets.get(account) || { until: 0, count: 0 };
  if (now >= limit.until) Object.assign(limit, { until: now + 60000, count: 0 });
  buckets.set(account, limit);
  if (++limit.count > 30) {
    headers['Retry-After'] = String(Math.max(1, Math.ceil((limit.until - now) / 1000)));
    return reply(429);
  }
  try {
    const body = await jsonBody(req);
    if (req.url === '/v1/questions/import') {
      if (!account.write) return reply(403);
      if (body.authorized !== true || !Array.isArray(body.entries)) return reply(400);
      return reply(200, await importBank(account.bank, body));
    }
    const controller = new AbortController();
    res.on('close', () => controller.abort());
    if (req.url === '/v1/ocr') {
      if (account.ocr !== true) return reply(403);
      if (!config.ocrUrl || !process.env.STUDY_OCR_KEY) return reply(503);
      if (typeof body.image === 'string' && body.image.length > 3000000) return reply(413);
      if (typeof body.image !== 'string' ||
        !/^data:image\/(png|jpeg|webp);base64,[\w+/=]+$/.test(body.image)) return reply(400);
      const response = await fetch(config.ocrUrl, { method: 'POST', redirect: 'error',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + process.env.STUDY_OCR_KEY },
        body: JSON.stringify({ image: body.image }), signal: AbortSignal.any([controller.signal, AbortSignal.timeout(7000)]) });
      const data = await upstreamJson(response);
      return typeof data?.text === 'string' && Number.isFinite(data.confidence) && data.confidence >= 0 && data.confidence <= 100 ?
        reply(200, { text: data.text.slice(0, 8000), confidence: data.confidence }) : reply(502);
    }
    if (req.url === '/v1/recipients') {
      const hostname = value => value && httpsService(value) ? new URL(value).hostname : null;
      return reply(200, { model: account.model === true ? hostname(config.model?.url) : null,
        ocr: account.ocr === true ? hostname(config.ocrUrl) : null });
    }
    const query = question(body);
    if (!query) return reply(400);
    if (req.url === '/v1/questions/search') {
      const bank = Object.hasOwn(banks, account.bank) ? banks[account.bank] : undefined;
      const matches = (activeBanks.get(account.bank)?.entries || []).filter(entry => entry.type === query.type && entry.stem === query.stem &&
        (query.type !== 'fill' || !Number.isInteger(body.blanks) || entry.values.length === body.blanks) &&
        (!entry.options.length || JSON.stringify([...entry.options].sort()) === JSON.stringify([...query.options].sort())));
      const unique = new Map(matches.map(entry => [JSON.stringify(entry.type === 'multiple' ?
        [...entry.values].sort() : entry.values), entry]));
      return reply(200, { unverifiedLegacy: activeBanks.get(account.bank)?.unverified || 0, matches: [...unique.values()].slice(0, 25).map(entry => ({
        type: entry.type, values: entry.values, source: entry.source, version: bank.version, matchType: 'exact'
      })) });
    }
    if (req.url === '/v1/model/suggest') {
      if (account.model !== true) return reply(403);
      try {
        const answer = await relayModel({ ...query,
          stem: typeof body.rawStem === 'string' && body.rawStem.length <= 8000 ? body.rawStem : body.stem,
          options: strings(body.rawOptions) ? body.rawOptions : body.options,
          ...(Number.isInteger(body.blanks) && body.blanks >= 0 && body.blanks <= 26 && { blanks: body.blanks })
        }, controller.signal);
        return answer ? reply(200, answer) : reply(503);
      } catch (error) {
        if (error instanceof ServiceError) return reply(error.status, { code: error.code, entry: error.entry });
        return reply(error.name === 'TimeoutError' ? 504 : 502);
      }
    }
    return reply(404);
  } catch (error) {
    if (error instanceof ServiceError) return reply(error.status, { code: error.code, entry: error.entry });
    return reply(error.name === 'TimeoutError' ? 504 : 500);
  }
}).listen(config.port || 8787, '127.0.0.1');
