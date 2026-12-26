'use strict';

const { uuid } = require('./checklist-sharing');

// The installed Mac bridge has a 4 MiB JSON limit. Stage only one short-lived
// transfer per lawyer. A restart discards partial data, never a saved version.
function createAssembler() {
  const transfers = new Map();
  const chunkSize = 2800000;
  const fail = () => { throw Object.assign(new Error('Загрузите файл заново. Получены не все части.'), { status:409 }); };
  return function assemble(actor, body, session) {
    const { uploadId, index, parts, base64, case_id, slot, name, path, mime } = body;
    if (!uuid(uploadId) || !Number.isInteger(parts) || parts < 2 || parts > 6 ||
        !Number.isInteger(index) || index < 0 || index >= parts ||
        typeof base64 !== 'string' || !base64.length || base64.length > chunkSize ||
        (index < parts - 1 && base64.length !== chunkSize)) fail();
    const key = JSON.stringify([session, uploadId, parts, case_id, slot, name, path, mime]);
    if (key.length > 3000) fail();
    if (index === 0) {
      if (!transfers.has(actor) && transfers.size >= 4) {
        throw Object.assign(new Error('Другие файлы ещё передаются. Повторите через минуту.'), { status:429 });
      }
      clearTimeout(transfers.get(actor)?.timer);
      const timer = setTimeout(() => transfers.delete(actor), 120000);
      timer.unref();
      transfers.set(actor, { key, chunks:[], timer });
    }
    const current = transfers.get(actor);
    if (!current || current.key !== key || index !== current.chunks.length) fail();
    current.chunks.push(base64);
    if (index < parts - 1) return null;
    clearTimeout(current.timer);
    transfers.delete(actor);
    return { name, path, mime, base64:current.chunks.join('') };
  };
}

module.exports = { createAssembler };
