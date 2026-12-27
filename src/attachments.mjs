// Images and audio on disk, named by their content. A file name or path from outside never gets in here.
import { mkdirSync, writeFileSync, readFileSync, unlinkSync, existsSync, lstatSync } from 'node:fs';
import { join } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';

export const ATTACHMENT_LIMITS = Object.freeze({ maxImages: 4, imageMaxBytes: 3145728, audioMaxBytes: 8388608, audioMaxSeconds: 260, messageMaxBytes: 8388608 });
const attachmentError = (status, message) => Object.assign(new Error(message), { status });
// What stands in for an image or a recording that is not sent itself.
export const mediaText = ({ kind, description }) => `[${kind === 'image' ? '图片' : '语音'}${description ? `：${description}` : ''}]`;
const bad = () => { throw attachmentError(400, '附件类型或内容不正确'); };
const types = { 'image/jpeg': ['image','jpg'], 'image/png': ['image','png'], 'image/webp': ['image','webp'], 'audio/wav': ['audio','wav'] };
// Removes APP1 segments (camera data, position) without decoding the image.
function stripJpegAPP1(bytes) {
  if (bytes.length < 4 || bytes[0] !== 255 || bytes[1] !== 216) return bad();
  const chunks = [bytes.subarray(0, 2)]; let offset = 2;
  while (offset < bytes.length) {
    const start = offset;
    if (bytes[offset++] !== 255) return bad();
    while (bytes[offset] === 255) offset++;
    const marker = bytes[offset++];
    if (marker === 0xd9) { chunks.push(bytes.subarray(start)); return Buffer.concat(chunks); }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { chunks.push(bytes.subarray(start,offset)); continue; }
    if (marker === 0x00 || marker === 0xd8) return bad();
    if (offset + 2 > bytes.length) return bad();
    const size = bytes.readUInt16BE(offset);
    if (size < 2 || offset + size > bytes.length) return bad();
    if (marker !== 0xe1) chunks.push(bytes.subarray(start, offset + size));
    offset += size;
    if (marker === 0xda) {
      // Scan entropy bytes without decoding: FF00 is stuffed data; restart markers stay in place.
      // Other markers end this scan, allowing APP1 removal between progressive JPEG scans too.
      const scanStart = offset;
      let boundary = -1;
      for (let cursor=offset;cursor<bytes.length-1;cursor++) {
        if (bytes[cursor] !== 255) continue;
        let next=cursor+1;
        while (bytes[next] === 255) next++;
        if (bytes[next] === 0 || (bytes[next] >= 0xd0 && bytes[next] <= 0xd7)) { cursor=next; continue; }
        boundary=cursor;break;
      }
      if (boundary < 0) return bad();
      chunks.push(bytes.subarray(scanStart,boundary));offset=boundary;
    }
  }
  return bad();
}
// Checks the content itself, whatever type was claimed.
function inspectAttachment(bytes, mime) {
  if (!types[mime]) return bad();
  let seconds;
  if (mime === 'image/jpeg') bytes = stripJpegAPP1(bytes);
  if (mime === 'image/png' && !(bytes.length >= 33 && bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])) && bytes.toString('ascii',12,16) === 'IHDR' && bytes.readUInt32BE(16) && bytes.readUInt32BE(20))) return bad();
  if (mime === 'image/webp' && !(bytes.length >= 20 && bytes.toString('ascii',0,4) === 'RIFF' && bytes.toString('ascii',8,12) === 'WEBP' && bytes.readUInt32LE(4) + 8 === bytes.length && ['VP8 ','VP8L','VP8X'].includes(bytes.toString('ascii',12,16)))) return bad();
  if (mime === 'audio/wav') {
    if (bytes.length < 44 || bytes.toString('ascii',0,4) !== 'RIFF' || bytes.toString('ascii',8,12) !== 'WAVE' || bytes.readUInt32LE(4) + 8 !== bytes.length) return bad();
    let fmt, dataSize = 0;
    for (let offset = 12; offset + 8 <= bytes.length;) {
      const tag = bytes.toString('ascii',offset,offset+4), size = bytes.readUInt32LE(offset+4), start = offset+8;
      if (start + size > bytes.length) return bad();
      if (tag === 'fmt ') {
        if (size < 16) return bad();
        fmt = { pcm: bytes.readUInt16LE(start), channels: bytes.readUInt16LE(start+2), rate: bytes.readUInt32LE(start+4), byteRate: bytes.readUInt32LE(start+8), block: bytes.readUInt16LE(start+12), bits: bytes.readUInt16LE(start+14) };
      }
      if (tag === 'data') dataSize += size;
      offset = start + size + (size % 2);
    }
    if (!fmt || fmt.pcm !== 1 || ![1,2].includes(fmt.channels) || !fmt.rate || ![8,16,24,32].includes(fmt.bits) || fmt.block !== fmt.channels * fmt.bits / 8 || fmt.byteRate !== fmt.rate * fmt.block || !dataSize || dataSize % fmt.block) return bad();
    seconds = dataSize / fmt.byteRate;
    if (seconds > ATTACHMENT_LIMITS.audioMaxSeconds) throw attachmentError(413, '音频超过时长上限');
  }
  return { bytes, seconds, kind: types[mime][0], extension: types[mime][1] };
}
// Stop retaining chunks immediately at the raw limit, including chunked requests.
export function readAttachment(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0, chunks = [];
    const cleanup = () => { req.off('data', data); req.off('end', end); req.off('aborted', aborted); req.off('error', aborted); };
    const aborted = () => { cleanup(); chunks = []; req.once('error', () => {}); reject(attachmentError(400, '附件上传中断')); };
    const data = chunk => {
      size += chunk.length;
      if (size > limit) { cleanup(); chunks = []; req.once('error', () => {}); req.pause(); reject(attachmentError(413, '附件超过大小上限')); }
      else chunks.push(chunk);
    };
    const end = () => { cleanup(); resolve(Buffer.concat(chunks, size)); };
    if (Number(req.headers['content-length']) > limit) { req.once('error', () => {}); req.pause(); return reject(attachmentError(413, '附件超过大小上限')); }
    req.on('data', data); req.on('end', end); req.on('aborted', aborted); req.on('error', aborted);
  });
}
export function createAttachmentStore(db, dataDir, now) {
  const get = id => typeof id === 'string' && /^att_[a-f0-9]{32}$/.test(id) ? db.prepare('SELECT * FROM attachments WHERE id=?').get(id) : undefined;
  const metadata = row => ({ id: row.id, kind: row.kind, mime: row.mime, bytes: row.bytes, ...(row.seconds === null ? {} : { seconds: row.seconds }) });
  const forMessage = id => db.prepare('SELECT * FROM attachments WHERE message_id=? ORDER BY position,rowid').all(id);
  const forRequest = id => id ? db.prepare('SELECT * FROM attachments WHERE request_id=? ORDER BY position,rowid').all(id) : [];
  function file(row) {
    if (!/^attachments\/\d{4}-\d{2}\/[a-f0-9]{64}\.(jpg|png|webp|wav)$/.test(row.relative_path)) throw attachmentError(404, '附件不可用');
    let path = dataDir;
    for (const part of row.relative_path.split('/')) { path = join(path, part); if (existsSync(path) && lstatSync(path).isSymbolicLink()) throw attachmentError(404, '附件不可用'); }
    return path;
  }
  function cleanup() {
    const expired = db.prepare('SELECT * FROM attachments WHERE message_id IS NULL AND request_id IS NULL AND created_at <= ?').all(new Date(Date.parse(now()) - 86400000).toISOString());
    for (const row of expired) {
      if (!db.prepare('SELECT 1 FROM attachments WHERE relative_path=? AND id<>?').get(row.relative_path,row.id)) {
        try { unlinkSync(file(row)); } catch (error) { if (error.code !== 'ENOENT') throw error; }
      }
      db.prepare('DELETE FROM attachments WHERE id=? AND message_id IS NULL AND request_id IS NULL').run(row.id);
    }
  }
  function upload(raw, mime) {
    cleanup();
    const checked = inspectAttachment(raw, mime), hash = createHash('sha256').update(checked.bytes).digest('hex');
    const old = db.prepare('SELECT * FROM attachments WHERE sha256=? AND message_id IS NULL AND request_id IS NULL').get(hash);
    if (old) return metadata(old);
    const row = { id: 'att_' + randomBytes(16).toString('hex'), kind: checked.kind, mime, bytes: checked.bytes.length, seconds: checked.seconds ?? null,
      sha256: hash, relative_path: `attachments/${now().slice(0,7)}/${hash}.${checked.extension}` };
    const path = file(row); mkdirSync(join(path, '..'), { recursive: true });
    if (!existsSync(path)) writeFileSync(path, checked.bytes, { flag: 'wx', mode: 0o600 });
    db.prepare('INSERT INTO attachments(id,kind,mime,bytes,seconds,sha256,relative_path,created_at) VALUES(?,?,?,?,?,?,?,?)').run(row.id,row.kind,row.mime,row.bytes,row.seconds,hash,row.relative_path,now());
    return metadata(row);
  }
  function validate(ids, requestId, capabilities) {
    if (!Array.isArray(ids) || ids.length > 4 || new Set(ids).size !== ids.length) throw attachmentError(400, '附件组合不正确');
    const rows = ids.map(get);
    if (rows.some(row => !row || ((row.message_id !== null || row.request_id !== null) && row.request_id !== requestId))) throw attachmentError(400, '附件不存在或已用于其他消息');
    if (rows.length && (rows.some(row => row.kind !== rows[0].kind) || (rows[0].kind === 'audio' && rows.length !== 1))) throw attachmentError(400, '图片和音频不能混发');
    if (rows.some(row => !capabilities?.[row.kind])) throw attachmentError(409, '附件功能不可用');
    if (rows.reduce((n,row)=>n+row.bytes,0)>ATTACHMENT_LIMITS.messageMaxBytes) throw attachmentError(413, '单条消息的附件超过大小上限');
    return rows;
  }
  const reserve = (ids, requestId) => { for (const [position,id] of ids.entries()) db.prepare('UPDATE attachments SET request_id=?,position=? WHERE id=?').run(requestId,position,id); };
  const bind = (requestId, messageId) => { if (requestId) db.prepare('UPDATE attachments SET message_id=? WHERE request_id=?').run(messageId,requestId); };
  const describe = (row, text) => db.prepare('UPDATE attachments SET description=? WHERE id=?').run(text,row.id);
  const decorate = message => {
    const rows = message.id ? forMessage(message.id) : forRequest(message.request_id);
    return rows.length ? { ...message, attachments: rows.map(metadata) } : message;
  };
  const media = rows => rows.map(row => ({ kind: row.kind, mime: row.mime, ...(row.seconds===null?{}:{seconds:row.seconds}), data: readFileSync(file(row)).toString('base64'),
    ...(row.description ? { description: row.description } : {}) }));
  return { get, metadata, forMessage, forRequest, file, cleanup, upload, validate, reserve, bind, describe, decorate, media };
}
