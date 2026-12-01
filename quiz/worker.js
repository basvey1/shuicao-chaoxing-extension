importScripts(...['00-namespace', 'normalize', 'bank', 'matcher', 'solver']
  .map(name => chrome.runtime.getURL(`quiz/core/${name}.js`)));

const bankKey = 'quizBank';
let bankIndex;
let bankWrites = Promise.resolve();
const imports = new Map();
const hasBankAnswer = value => Array.isArray(value) ? value.some(item => item != null && String(item) !== '') :
  typeof value === 'string' && /[^\s,，、;；\/|]/.test(value);

async function quizAction(tabId, message) {
  if (message.type === 'bankImport') {
    if (message.importId) {
      const pending = imports.get(message.importId);
      if (!pending || pending.until < Date.now()) return { ok: false, reason: 'stale' };
      imports.delete(message.importId);
      const write = bankWrites.then(async () => {
        try { await chrome.storage.local.set({ [bankKey]: pending.entries }); }
        catch (error) { return { ok: false, reason: /quota/i.test(error.message) ? 'quota' : 'storage' }; }
        bankIndex = pending.index;
        return { ok: true, count: pending.entries.length };
      });
      bankWrites = write.catch(() => {});
      return write;
    }
    const input = Array.isArray(message.bank) ? message.bank : message.bank?.entries;
    if (!Array.isArray(input) || !input.length) return { ok: false, reason: 'format' };
    const index = CXCore.buildIndex(input.filter(entry => entry &&
      (hasBankAnswer(entry.choice) || hasBankAnswer(entry.blanks) || (typeof entry.text === 'string' && entry.text.trim()))));
    const entries = index.entries.filter(entry => {
      if (entry.type === 'fill') return entry.blanks?.length > 0 && entry.blanks.length <= 26;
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
    });
    if (!entries.length) return { ok: false, reason: 'format' };
    for (const [key, value] of imports) if (value.until < Date.now()) imports.delete(key);
    while (imports.size >= 4) imports.delete(imports.keys().next().value);
    const importId = crypto.randomUUID();
    imports.set(importId, { entries, index: CXCore.buildIndex(entries), until: Date.now() + 300000 });
    return { ok: true, importId, count: entries.length, skipped: input.length - entries.length,
      conflicts: buildPractice(entries, entries.length).filter(question => question.matches.length > 1).length };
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
    ok: true, total: all.length, responded: groups.filter(group => group.responded).length,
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
