// How her old replies look when they are shown to the model again. The stored text, the API and the pages
// keep the original; only this copy changes, so that her own habits of punctuation do not feed themselves.

// Dashes become commas.
const undash = text => text
  .replace(/\s*(?:——|—)+\s*/g, '，').replace(/，{2,}/g, '，').replace(/([。！？…~～])，/g, '$1');

// A leading interjection ("嗯，…") is dropped, unless nothing else would be left.
function dropOpener(text) {
  const rest = text.replace(/^\s*[嗯哼呵啧唔诶欸哎呀啊哦喔嘿]{1,3}(?:[\s，,、。.！!？?～~…—]+)/u, '');
  return rest.trim() ? rest : text;
}

export const showOldReply = text => dropOpener(undash(String(text)));
