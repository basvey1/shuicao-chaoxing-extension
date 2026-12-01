const practiceTypes = new Set(['single', 'multiple', 'judge', 'fill', 'short']);
const normalizedAnswer = value => String(value ?? '').normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
const judgeAnswer = value => {
  const text = normalizedAnswer(value);
  if (text === 'a' || CXCore.judgeValueOf(value) === 'true') return '正确';
  if (text === 'b' || CXCore.judgeValueOf(value) === 'false') return '错误';
  return '';
};

function practiceKey(question, values) {
  if (!Array.isArray(values)) return '';
  if (question.type === 'judge') return values.length === 1 ? judgeAnswer(values[0]) : '';
  const compare = question.type === "fill" && question.caseSensitive ?
    value => String(value ?? "").normalize("NFKC").trim().replace(/\s+/g, " ") : normalizedAnswer;
  const answer = values.map(["single", "multiple"].includes(question.type) ? CXCore.normalizeOptionText : compare);
  if (!answer.length || answer.some(value => !value)) return '';
  if (question.type === 'fill' && answer.length !== question.blanks) return '';
  if (question.type === 'single' && answer.length !== 1) return '';
  if (question.type === 'short' && answer.length !== 1) return '';
  if (['single', 'multiple'].includes(question.type)) {
    if (new Set(answer).size !== answer.length ||
      (question.options.length && answer.some(value => !question.options.some(option => CXCore.normalizeOptionText(option) === value)))) return '';
    answer.sort();
  }
  return JSON.stringify(answer);
}

function normalizedBank(entries) {
  return entries.map((entry, index) => entry?.normalizeVersion === CXCore.NORMALIZE_VERSION ? entry :
    CXCore.normalizeBankEntry(entry, index)).filter(Boolean);
}

function buildPractice(entries, limit, sampleRandomly = true) {
  entries = normalizedBank(entries);
  const legacyChoices = new Map();
  const optionVersions = new Map();
  const groups = new Map();
  for (const entry of entries) {
    if (!practiceTypes.has(entry.type) || (!entry.lossyStem && !validBankEntry(entry))) continue;
    const options = entry.options?.map(option => CXCore.normalizeOptionText(option.text)).sort();
    const shape = entry.type === 'fill' ? entry.blanks?.length :
      ['single', 'multiple'].includes(entry.type) ? (options?.length ? options : ['legacy']) : null;
    const family = JSON.stringify([entry.type, entry.stem]);
    if (['single', 'multiple'].includes(entry.type)) {
      if (options?.length) {
        if (!optionVersions.has(family)) optionVersions.set(family, []);
        optionVersions.get(family).push(entry);
      }
      else {
        if (!legacyChoices.has(family)) legacyChoices.set(family, []);
        legacyChoices.get(family).push(entry);
      }
    }
    const key = JSON.stringify([entry.type, entry.stem, shape]);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(entry);
  }
  const sample = [...groups.values()].filter(group => {
    const entry = group[0];
    return entry.options?.length || !optionVersions.has(JSON.stringify([entry.type, entry.stem]));
  });
  for (let i = sampleRandomly ? sample.length - 1 : 0; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [sample[i], sample[j]] = [sample[j], sample[i]];
  }
  return sample.slice(0, limit).map(group => {
    const first = group[0];
    const options = first.type === 'judge' ? ['正确', '错误'] : ['single', 'multiple'].includes(first.type) ?
      [...new Set(first.options?.map(item => item.text) || [])] : [];
    const question = { caseSensitive: group.some(entry => entry.caseSensitive), type: first.type, stem: first.rawStem || first.stem, options,
      blanks: first.type === 'fill' ? first.blanks?.length || 1 : 0 };
    const matches = new Map();
    const family = JSON.stringify([first.type, first.stem]);
    const legacy = first.options?.length ? legacyChoices.get(family) || [] : [];
    let uncertain = false;
    for (const entry of [...group, ...legacy]) {
      if (entry.lossyStem || (entry.type === "fill" && !entry.blanks?.every(value => value.trim()))) {
        if (legacy.includes(entry)) uncertain = true;
        continue;
      }
      const values = entry.type === 'fill' ? entry.blanks : entry.type === 'short' ? [entry.text] :
        entry.choice || [entry.text];
      const mapped = values?.map(value => (entry.options?.length ? entry.options : first.options)
        ?.find(option => option.key === value)?.text ?? value);
      const answer = question.type === 'judge' ? [judgeAnswer(mapped?.[0])] : mapped;
      const shape = question.type === 'fill' && answer?.length ? { ...question, blanks: answer.length } : question;
      const key = practiceKey(shape, answer);
      if (legacy.includes(entry) && values?.some(value =>
        new Set((optionVersions.get(family) || group).map(candidate => CXCore.normalizeOptionText(
          candidate.options?.find(option => option.key === value)?.text ?? value
        ))).size > 1)) uncertain = true;
      if (!key && legacy.includes(entry)) uncertain = true;
      if (key && !matches.has(key)) matches.set(key, { values: answer, source: entry.source || '本地题库' });
    }
    question.matches = [...matches.values()];
    question.conflict = uncertain || matches.size > 1;
    question.lossyStem = group.some(entry => entry.lossyStem);
    return question;
  });
}

function openPractice() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('xxt-practice', 3);
    request.onupgradeneeded = event => {
      if (event.oldVersion < 1) request.result.createObjectStore('attempts');
      if (event.oldVersion < 2) request.result.createObjectStore('bankSnapshots');
      if (event.oldVersion < 3) {
        const meta = request.result.createObjectStore('attemptMeta');
        meta.createIndex('deadline', 'deadline');
        const cursor = request.transaction.objectStore('attempts').openCursor();
        cursor.onsuccess = () => {
          const row = cursor.result;
          if (!row) return;
          const attempt = row.value;
          if (attempt?.attemptId) meta.put({ id: attempt.attemptId, deadline: attempt.result ? null : attempt.deadline,
            ended: Boolean(attempt.result), count: attempt.questions.length, created: attempt.created || 0 }, attempt.attemptId);
          row.continue();
        };
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function settlePractice(attempt, now, trigger) {
  if (!attempt || attempt.result) return;
  const expired = attempt.deadline !== null && now >= attempt.deadline;
  if (!expired && trigger !== 'submit') return;
  const rows = attempt.questions.map((question, index) => {
    const draft = attempt.drafts[index];
    const response = practiceKey(question, draft?.values);
    const matches = question.matches.length ? question.matches : draft?.reference?.verified ? [draft.reference] : [];
    if (question.type === 'short') return 'self';
    if (question.conflict || draft?.lookupConflict) return 'conflict';
    if (!matches.length) return 'missing';
    if (matches.length > 1) return 'conflict';
    if (!response) return 'unanswered';
    return response && response === practiceKey(question, matches[0].values) ? 'correct' : 'incorrect';
  });
  attempt.result = { rows, submittedAt: expired ? attempt.deadline : now, reason: expired ? 'deadline' : 'manual',
    recovered: expired && (trigger === 'open' || trigger === 'startup') };
}

async function practiceAction(message) {
  if (message.action === 'lookup') {
    const { type, stem, blanks } = message.query || {};
    const db = await openPractice();
    let quizBank;
    try {
      quizBank = await new Promise((resolve, reject) => {
        const tx = db.transaction(['attempts', 'bankSnapshots']);
        tx.onerror = () => reject(tx.error);
        tx.objectStore('attempts').get(String(message.attemptId || '')).onsuccess = event => {
          const version = event.target.result?.bankVersion;
          if (!version) { resolve([]); return; }
          tx.objectStore('bankSnapshots').get(version).onsuccess = snapshot => resolve(snapshot.target.result || []);
        };
      });
    } finally { db.close(); }
    const { options } = message.query || {};
    const entries = normalizedBank(quizBank).filter(entry => !entry.lossyStem && entry.type === type && entry.stem === stem &&
      (type !== "fill" || entry.blanks?.length === blanks));
    const requestedOptions = JSON.stringify((options || []).slice().sort());
    const questions = buildPractice(entries, entries.length, false).filter(question =>
      !['single', 'multiple'].includes(type) || !question.options.length ||
      JSON.stringify(question.options.map(CXCore.normalizeOptionText).sort()) === requestedOptions);
    const matches = questions.flatMap(item => item.matches);
    const unique = new Map(matches.map(match => [JSON.stringify(type === 'multiple' ?
      match.values.map(CXCore.normalizeOptionText).sort() : match.values), match]));
    return { conflict: questions.some(item => item.conflict) || unique.size > 1, matches: [...unique.values()].map(match => ({ ...match, type, version: "快照" })) };
  }
  let fresh;
  let snapshot;
  if (message.action === 'create') {
    const { quizBank = [] } = await chrome.storage.local.get('quizBank');
    const count = Math.min(50, Math.max(1, Math.floor(Number(message.count) || 10)));
    const questions = buildPractice(quizBank, count);
    if (typeof message.image === 'string' && message.image.length <= 3000000 &&
      /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(message.image) && practiceTypes.has(message.questionType)) {
      snapshot = quizBank;
      const type = message.questionType;
      const options = type === 'judge' ? ['正确', '错误'] : ['single', 'multiple'].includes(type) ?
        [...new Set(String(message.options || '').split(/\r?\n/).map(item => item.trim()).filter(Boolean))].slice(0, 26) : [];
      if (questions.length >= count) questions.pop();
      questions.unshift({ type, image: message.image, stem: '', options, blanks: type === 'fill' ?
        Math.max(1, Math.min(26, Math.floor(Number(message.blanks) || 1))) : 0, matches: [] });
    }
    if (!questions.length) return { error: '请先导入包含受支持题型的本地题库。' };
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(quizBank)));
    const minutes = Number(message.minutes);
    fresh = { attemptId: crypto.randomUUID(), bankVersion: Array.from(new Uint8Array(digest), v => v.toString(16).padStart(2, '0')).join(''),
      questions, drafts: questions.map(() => ({ values: [], revision: 0 })), deadline: Number.isInteger(minutes) &&
        minutes >= 1 && minutes <= 180 ? Date.now() + minutes * 60000 : null };
  }
  const db = await openPractice();
  try {
    const result = await new Promise((resolve, reject) => {
      const tx = db.transaction(snapshot || message.action === 'delete' ? ['attempts', 'bankSnapshots', 'attemptMeta'] : ['attempts', 'attemptMeta'], 'readwrite');
      const store = tx.objectStore('attempts');
      const meta = tx.objectStore('attemptMeta');
      function updateMeta(attempt) {
        meta.put({ id: attempt.attemptId, deadline: attempt.result ? null : attempt.deadline, ended: Boolean(attempt.result),
          count: attempt.questions.length, created: attempt.created || 0 }, attempt.attemptId);
      }
      let response;
      tx.oncomplete = () => resolve(response);
      tx.onabort = () => reject(tx.error);
      const load = id => {
        store.get(id).onsuccess = event => {
          const attempt = event.target.result;
          if (!attempt) { response = { attempt: null }; return; }
          settlePractice(attempt, Date.now(), message.action);
          if (message.action === 'delete' && message.confirmed === true) {
            store.delete(id);
            meta.delete(id);
            meta.getAll().onsuccess = event => {
              const latest = event.target.result.sort((a, b) => b.created - a.created)[0];
              if (latest) store.put(latest.id, 'latest');
              else store.delete('latest');
            };
            const cursor = store.openCursor();
            cursor.onsuccess = () => {
              const row = cursor.result;
              if (!row) { tx.objectStore('bankSnapshots').delete(attempt.bankVersion); return; }
              if (row.value?.bankVersion === attempt.bankVersion) return;
              row.continue();
            };
            response = { ok: true, deleted: id };
            return;
          }
          const draft = Number.isInteger(message.index) && attempt.drafts[message.index];
          const question = draft && attempt.questions[message.index];
          if (!attempt.result && question?.image && message.action === 'recognizedOptions') {
            if (draft.revision !== message.revision) { response = { attempt, stale: true }; return; }
            if (['single', 'multiple'].includes(question.type) && !question.options.length && Array.isArray(message.options)) {
              question.options = [...new Set(message.options.slice(0, 26).map(value => String(value).trim().slice(0, 8000)))].filter(Boolean);
            }
            if (typeof message.stem === 'string') question.recognizedStem = message.stem.slice(0, 8000);
            draft.revision += 1;
          }
          if (attempt.result?.rows[message.index] === 'self' && message.action === 'selfReview' &&
            ['correct', 'partial', 'incorrect', ''].includes(message.value)) {
            attempt.selfReview ||= {};
            attempt.selfReview[message.index] = message.value;
          }
          if (!attempt.result && draft && message.action === 'lookupConflict' && draft.revision === message.revision) {
            draft.lookupConflict = true;
            delete draft.reference;
          }
          if (!attempt.result && draft && message.action === 'draft') {
            if (draft.revision !== message.revision) {
              response = { attempt, stale: true };
              return;
            }
            draft.values = Array.isArray(message.values) ? message.values.slice(0, 26).map(v => String(v).slice(0, 8000)) : [];
            draft.revision += 1;
            draft.source = String(message.source || '').slice(0, 200);
            const referenceValues = message.reference?.values || draft.values;
            if (message.reference && typeof message.reference.source === 'string' &&
              practiceKey(attempt.questions[message.index], referenceValues)) {
              draft.reference = { values: [...referenceValues], source: message.reference.source.slice(0, 200),
                verified: message.reference.verified === true };
            }
            if (message.reference && !message.reference.source) delete draft.reference;
          }
          response = { attempt };
          store.put(attempt, id);
          updateMeta(attempt);
        };
      };
      if (fresh) {
        fresh.created = Date.now();
        if (snapshot) tx.objectStore('bankSnapshots').put(snapshot, fresh.bankVersion);
        store.add(fresh, fresh.attemptId);
        updateMeta(fresh);
        store.put(fresh.attemptId, 'latest');
        response = { attempt: fresh };
      } else if (message.action === 'history') {
        meta.getAll().onsuccess = event => {
          const start = Math.max(0, Number(message.page) || 0) * 30;
          const rows = event.target.result.sort((a, b) => b.created - a.created);
          response = { history: rows.slice(start, start + 30), hasMore: rows.length > start + 30 };
        };
      } else if (typeof message.attemptId === 'string' && /^[a-f\d-]{36}$/i.test(message.attemptId)) load(message.attemptId);
      else store.get('latest').onsuccess = event => {
        if (event.target.result) load(event.target.result);
        else response = { attempt: null };
      };
    });
    if (result?.attempt?.deadline && !result.attempt.result &&
      (fresh || message.action === 'open')) {
      await chrome.alarms.create('practice:' + result.attempt.attemptId, { when: result.attempt.deadline }).catch(() => {});
    }
    if (result?.deleted) await chrome.alarms.clear('practice:' + result.deleted).catch(() => {});
    if (result?.attempt?.result) await chrome.alarms.clear('practice:' + result.attempt.attemptId).catch(() => {});
    return result;
  } finally { db.close(); }
}

chrome.alarms.onAlarm.addListener(alarm => {
  if (alarm.name.startsWith('practice:')) {
    void practiceAction({ action: 'deadline', attemptId: alarm.name.slice(9) }).catch(() => {});
  }
});

chrome.runtime.onStartup.addListener(() => {
  void restorePracticeDeadlines().catch(() => {});
});

async function restorePracticeDeadlines() {
  const db = await openPractice();
  let pending;
  try {
    pending = await new Promise((resolve, reject) => {
      const request = db.transaction('attemptMeta').objectStore('attemptMeta').index('deadline').getAll(IDBKeyRange.lowerBound(1));
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  } finally { db.close(); }
  for (const attempt of pending) {
    if (Date.now() >= attempt.deadline) await practiceAction({ action: 'startup', attemptId: attempt.id });
    else await chrome.alarms.create('practice:' + attempt.id, { when: attempt.deadline }).catch(() => {});
  }
}
