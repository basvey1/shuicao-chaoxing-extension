(() => {
  function questions() {
    return CXDom.extractQuestions(document).filter(question =>
      question.element.getClientRects().length && getComputedStyle(question.element).visibility === 'visible');
  }

  function summarize(question) {
    return {
      index: question.index, qid: question.qid, type: question.type,
      stem: question.stem, rawStem: question.rawStem, options: question.options,
      blanks: question.blanks
    };
  }

  function review(question) {
    const text = question.element.innerText;
    const fields = [...text.matchAll(/(?:^|\n)\s*(正确答案|参考答案|答案解析|试题解析|解析)\s*[：:]\s*([\s\S]*?)(?=\n\s*(?:正确答案|参考答案|答案解析|试题解析|解析|我的答案|得分)\s*[：:]|$)/g)];
    return {
      ...summarize(question),
      correct: fields.find(field => field[1].endsWith('答案'))?.[2].trim() || '',
      analysis: fields.find(field => field[1].endsWith('解析'))?.[2].trim() || ''
    };
  }

  chrome.runtime.onMessage.addListener((message, sender, respond) => {
    if (sender.id !== chrome.runtime.id) return;
    if (message.type === 'quizRead') {
      respond(questions().map(summarize));
    } else if (message.type === 'reviewRead') {
      respond(questions().map(review));
    }
  });
})();
