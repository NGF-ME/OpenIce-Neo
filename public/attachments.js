// Attachments: prepare images and audio in the browser, upload them, and show them inside
// messages. A classic script shared by the chat page and the history page; it only defines
// globalThis.OpenIceAttachments and touches nothing until called.
globalThis.OpenIceAttachments = (() => {
  const IMAGE_EDGE = 1600;          // longest side after compression, in pixels
  const JPEG_QUALITY = 0.85;
  const AUDIO_RATE = 16000;         // 16 kHz, mono, 16-bit PCM WAV

  const pad = value => String(value).padStart(2, '0');
  function formatSeconds(total) {
    const seconds = Math.max(0, Math.round(total));
    return `${Math.floor(seconds / 60)}:${pad(seconds % 60)}`;
  }

  // Re-encoding through a canvas also drops what the camera wrote into the file (place, device).
  async function prepareImage(file, { maxBytes }) {
    let bitmap;
    try { bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' }); }
    catch { throw new Error('这张图打不开，换成 JPG 或 PNG 试试'); }
    const scale = Math.min(1, IMAGE_EDGE / Math.max(bitmap.width, bitmap.height));
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d');
    context.fillStyle = '#ffffff';            // transparent areas become white, not black
    context.fillRect(0, 0, width, height);
    context.drawImage(bitmap, 0, 0, width, height);
    bitmap.close?.();
    const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', JPEG_QUALITY));
    if (!blob) throw new Error('这张图打不开，换成 JPG 或 PNG 试试');
    if (blob.size > maxBytes) throw new Error('这张图压缩后还是太大，换成 JPG 或 PNG 试试');
    return { kind: 'image', mime: 'image/jpeg', blob, bytes: blob.size, width, height, name: file.name };
  }

  async function prepareAudio(file, { maxSeconds, maxBytes }) {
    const Live = globalThis.AudioContext || globalThis.webkitAudioContext;
    if (!Live || !globalThis.OfflineAudioContext) throw new Error('这个浏览器处理不了音频');
    const live = new Live();
    let decoded;
    try { decoded = await live.decodeAudioData(await file.arrayBuffer()); }
    catch { throw new Error('这个音频的格式不支持'); }
    finally { live.close?.(); }
    if (decoded.duration > maxSeconds) {
      throw new Error(`音频最长 ${formatSeconds(maxSeconds)}，这一段有 ${formatSeconds(decoded.duration)}`);
    }
    // An offline context with one channel at 16 kHz does both the resampling and the downmix.
    const offline = new OfflineAudioContext(1, Math.max(1, Math.ceil(decoded.duration * AUDIO_RATE)), AUDIO_RATE);
    const source = offline.createBufferSource();
    source.buffer = decoded;
    source.connect(offline.destination);
    source.start();
    const rendered = await offline.startRendering();
    const bytes = wav(rendered.getChannelData(0), AUDIO_RATE);
    if (bytes.byteLength > maxBytes) throw new Error('这一段音频太大了');
    const blob = new Blob([bytes], { type: 'audio/wav' });
    return { kind: 'audio', mime: 'audio/wav', blob, bytes: blob.size, seconds: decoded.duration, name: file.name };
  }

  // A 44-byte RIFF/WAVE header followed by little-endian 16-bit samples.
  function wav(samples, rate) {
    const dataBytes = samples.length * 2;
    const view = new DataView(new ArrayBuffer(44 + dataBytes));
    const text = (offset, value) => { for (let i = 0; i < value.length; i++) view.setUint8(offset + i, value.charCodeAt(i)); };
    text(0, 'RIFF');
    view.setUint32(4, 36 + dataBytes, true);
    text(8, 'WAVE');
    text(12, 'fmt ');
    view.setUint32(16, 16, true);             // fmt chunk size
    view.setUint16(20, 1, true);              // PCM
    view.setUint16(22, 1, true);              // mono
    view.setUint32(24, rate, true);
    view.setUint32(28, rate * 2, true);       // byte rate
    view.setUint16(32, 2, true);              // block align
    view.setUint16(34, 16, true);             // bits per sample
    text(36, 'data');
    view.setUint32(40, dataBytes, true);
    for (let i = 0; i < samples.length; i++) {
      const sample = Math.max(-1, Math.min(1, samples[i]));
      view.setInt16(44 + i * 2, sample < 0 ? sample * 0x8000 : sample * 0x7fff, true);
    }
    return view.buffer;
  }

  // The upload goes through the page's own api() so the token and the 401 dialog work as for chat.
  async function upload(item, api) {
    const response = await api('/api/attachments', { method: 'POST', body: item.blob, headers: { 'Content-Type': item.mime } });
    const saved = await response.json();
    if (typeof saved?.id !== 'string') throw new Error('上传的回执不对');
    const seconds = saved.seconds ?? item.seconds;
    return { id: saved.id, kind: saved.kind || item.kind, mime: saved.mime || item.mime, bytes: saved.bytes ?? item.bytes,
      ...(seconds != null ? { seconds } : {}) };
  }

  function uploadProblem(error, item) {
    if (error.message.includes('口令')) return '需要访问口令';
    if (error.httpStatus === 413) return '太大了，传不上去';
    if (error.httpStatus === 400) return item.kind === 'audio' ? '这个音频的格式不支持' : '格式不对，换成 JPG 或 PNG 试试';
    if (error.httpStatus === 409) return '现在发不了附件';
    if (error.httpStatus) return error.message || '上传失败';
    return '连接中断，没传上去';
  }

  // Attachments are fetched with the token and shown through object URLs; each one is counted by the
  // rows that show it and released when the last of them goes.
  function createStore(fetchBlob) {
    const entries = new Map();
    const settle = entry => entry.url.then(url => URL.revokeObjectURL(url), () => {});
    return {
      acquire(id) {
        let entry = entries.get(id);
        if (!entry) {
          entry = { refs: 0, url: fetchBlob(id).then(blob => URL.createObjectURL(blob)) };
          entries.set(id, entry);
          entry.url.catch(() => { if (entries.get(id) === entry) entries.delete(id); });
        }
        entry.refs++;
        return entry.url;
      },
      // A file just uploaded from this page: no need to fetch it back.
      adopt(id, blob) {
        if (!entries.has(id)) entries.set(id, { refs: 0, url: Promise.resolve(URL.createObjectURL(blob)) });
      },
      release(id) {
        const entry = entries.get(id);
        if (!entry || --entry.refs > 0) return;
        entries.delete(id);
        settle(entry);
      },
      size: () => entries.size
    };
  }

  const ids = attachments => (Array.isArray(attachments) ? attachments : [])
    .map(item => typeof item === 'string' ? item : item?.id).filter(id => typeof id === 'string');

  // Fill `holder` with the attachments of one message; answers the ids it now holds.
  function render(holder, attachments, store, open) {
    holder.replaceChildren();
    const shown = [];
    for (const item of Array.isArray(attachments) ? attachments : []) {
      if (typeof item?.id !== 'string') continue;
      if (item.kind === 'image') {
        const thumb = document.createElement('button');
        thumb.type = 'button';
        thumb.className = 'thumb';
        thumb.setAttribute('aria-label', '看大图');
        const image = document.createElement('img');
        image.alt = '图片';
        thumb.append(image);
        const missing = text => { thumb.classList.add('missing'); thumb.textContent = text; };
        image.addEventListener('error', () => missing('图片打不开'));
        store.acquire(item.id).then(url => {
          image.src = url;
          thumb.addEventListener('click', () => open(url));
        }, () => missing('图片取不到'));
        holder.append(thumb);
      } else if (item.kind === 'audio') {
        const audio = document.createElement('audio');
        audio.controls = true;
        audio.preload = 'metadata';
        store.acquire(item.id).then(url => { audio.src = url; }, () => {
          const missing = document.createElement('span');
          missing.className = 'missing';
          missing.textContent = '音频取不到';
          audio.replaceWith(missing);
        });
        holder.append(audio);
      } else continue;
      shown.push(item.id);
    }
    return shown;
  }

  // One full-screen viewer per page: Esc, or a click anywhere but the picture, closes it.
  function viewer(dialog) {
    const picture = dialog.querySelector('img');
    dialog.addEventListener('click', event => { if (event.target !== picture) dialog.close(); });
    dialog.addEventListener('close', () => picture.removeAttribute('src'));
    return url => {
      picture.src = url;
      if (!dialog.open) dialog.showModal();
    };
  }

  return { IMAGE_EDGE, JPEG_QUALITY, AUDIO_RATE, formatSeconds, prepareImage, prepareAudio, wav, upload, uploadProblem,
    createStore, ids, render, viewer };
})();
