importScripts(...['00-namespace', 'normalize', 'bank', 'matcher', 'solver']
  .map(name => chrome.runtime.getURL(`quiz/core/${name}.js`)));

const bankKey = 'quizBank';
let bankIndex;
let bankWrites = Promise.resolve();
const validBankEntry = entry => {
      if (entry.type === 'fill') return entry.blanks?.length > 0 && entry.blanks.length <= 26 && entry.blanks.every(value => value.trim());
      if (entry.type === 'short') return Boolean(entry.text?.trim());
      if (entry.type === 'judge') return Boolean(CXCore.judgeValueOf(entry.choice?.[0] || entry.text) ||
        /^(?:A|B)$/i.test(entry.choice?.[0] || entry.text || ''));
      if (entry.type === 'single' || entry.type === 'multiple') {
        const answer = entry.choice || [];
        if (!(entry.type === 'single' ? answer.length === 1 : answer.length > 0 && answer.length <= 26)) return false;
        const values = answer.map(value => CXCore.normalizeOptionText(entry.options?.find(option => option.key === value)?.text || value));
        return new Set(values).size === answer.length && values.every(value => value &&
          (!entry.options?.length || entry.options.filter(option => CXCore.normalizeOptionText(option.text) === value).length === 1));
      }
      return ['any', 'unknown'].includes(entry.type) && Boolean(entry.text?.trim());
    };
async function pendingImport(action, id, data) {
  const db = await new Promise((resolve, reject) => {
    const request = indexedDB.open('xxt-bank-imports', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('pending').createIndex('until', 'until');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction('pending', 'readwrite');
      const store = tx.objectStore('pending');
      let result;
      tx.oncomplete = () => resolve(result);
      tx.onabort = () => reject(tx.error);
      if (action === 'put') {
        store.put(data, id);
        const expired = store.index('until').openKeyCursor(IDBKeyRange.upperBound(Date.now()));
        expired.onsuccess = () => {
          const cursor = expired.result;
          if (cursor) { store.delete(cursor.primaryKey); cursor.continue(); }
        };
      } else if (action === 'delete') store.delete(id);
      else store.get(id).onsuccess = event => { result = event.target.result; };
    });
  } finally { db.close(); }
}

async function quizAction(tabId, message) {
  if (message.type === 'bankImport') {
    if (message.importId) {
      if (!/^[a-f0-9-]{36}$/i.test(message.importId)) return { ok: false, reason: "stale" };

      const write = bankWrites.then(async () => {
        const pending = await pendingImport('get', message.importId);
        if (!pending || pending.until < Date.now()) return { ok: false, reason: 'stale' };
        try { await chrome.storage.local.set({ [bankKey]: pending.entries }); }
        catch (error) { return { ok: false, reason: /quota/i.test(error.message) ? 'quota' : 'storage' }; }
        bankIndex = CXCore.buildIndex(pending.entries);
        await pendingImport('delete', message.importId).catch(() => {});
        return { ok: true, count: pending.entries.length };
      });
      bankWrites = write.catch(() => {});
      return write;
    }
    const input = Array.isArray(message.bank) ? message.bank : message.bank?.entries;
    if (!Array.isArray(input) || !input.length) return { ok: false, reason: 'format' };
    const issues = [];
    const entries = input.flatMap((raw, index) => {
      const entry = CXCore.normalizeBankEntry(raw, index);
      if (entry && validBankEntry(entry)) return [entry];
      issues.push(raw?.importLine ? 'CSV 第 ' + raw.importLine + ' 行' : '第 ' + (index + 1) + ' 条');
      return [];
    });
    if (!entries.length) return { ok: false, reason: 'format', issues: issues.slice(0, 15) };
    const importId = crypto.randomUUID();
    try {
      await pendingImport('put', importId, { entries, until: Date.now() + 300000 });
    } catch (error) { return { ok: false, reason: error.name === 'QuotaExceededError' ? 'previewQuota' : 'previewStorage' }; }
    return { ok: true, importId, count: entries.length, skipped: issues.length, issues: issues.slice(0, 15),
      conflicts: buildPractice(entries, entries.length, false).filter(question => question.conflict).length };
  }
  if (!bankIndex) {
    const stored = await chrome.storage.local.get(bankKey);
    bankIndex ||= CXCore.buildIndex(stored[bankKey] || []);
  }
  const index = bankIndex;
  if (!index.entries.length) return { ok: false, reason: 'bank' };
  const frames = await siteFrames(tabId);
  const groups = await Promise.all(frames.map(async frame => {
    const questions = await send(tabId, frame, { type: 'quizRead' });
    const items = await Promise.all((questions || []).map(async question => ({
      question, answer: await CXCore.solve(question, { index, settings: { exactOnly: true } })
    })));
    return { frame, items, responded: Array.isArray(questions) };
  }));
  const all = groups.flatMap(group => group.items);
  const matches = groups.map(({ frame, items }) => ({
    frame, items: items.filter(({ answer }) => answer.status === 'ok' && answer.source === 'bank-exact')
  }));
  return {
    ok: true, total: all.length, lossyEntries: index.entries.filter(entry => entry.lossyStem).length,
    responded: groups.filter(group => group.responded).length,
    missingFrames: groups.filter(group => !group.responded).length,
    conflicts: all.filter(item => item.answer.status === 'conflict').map(({ question, answer }) => ({
      stem: question.rawStem || question.stem, sources: answer.sources
    })),
    matches: matches.flatMap(({ items }) => items.map(({ question, answer }) => ({
      type: question.type,
      stem: question.rawStem || question.stem,
      answer: answer.choice?.map(key => {
        const option = question.options.find(item => item.key === key);
        return option ? `${key}. ${option.text}` : key;
      }).join('、') || answer.blanks?.join(' / ') || answer.text
    })))
  };
}
