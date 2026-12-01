/**
 * Browser-side image work and job plumbing for the Workers build.
 *
 * The Express app did all image processing on the server with sharp. A
 * free-plan Worker has 10 ms of CPU per request and no native image library,
 * so the browser now does it — before upload, at the same sizes and qualities
 * the server used:
 *
 *   AI copy       ≤1280 px long edge, JPEG q0.88   (prepareImageForAi)
 *   stored photo  ≤700×980, JPEG q0.80             (shrinkStoredPhoto / the scan thumbnail)
 *   card crop     ≤700×980, JPEG q0.82             (cropCardThumbnail)
 *   grid thumb    ≤220×308, JPEG q0.72             (makeGridThumb)
 *   close-up      ≤1280 px, JPEG q0.90, 6% margin  (refineWeakCards)
 *   dHash         9×8 greyscale difference hash    (lib/photo-audit.js perceptualHash)
 *
 * Also here: the photo archive (photos.zip) built from stored photos, live
 * events delivered in the X-App-Events header, NDJSON streams, and the loop
 * that drives resumable server jobs to completion.
 *
 * Classic script (no modules) so it loads exactly like script.js.
 */
(function () {
  'use strict';

  // ── geometry: a line-for-line port of lib/card-crop.js ──────────
  const BOX_SCALE = 1000;

  function isUsableBox(box) {
    if (!Array.isArray(box) || box.length !== 4) return false;
    if (!box.every((v) => Number.isFinite(Number(v)))) return false;
    const [ymin, xmin, ymax, xmax] = box.map(Number);
    if (ymax <= ymin || xmax <= xmin) return false;
    if (Math.min(ymin, xmin) < -20) return false;
    if (Math.max(ymax, xmax) > BOX_SCALE + 20) return false;
    const area = ((ymax - ymin) / BOX_SCALE) * ((xmax - xmin) / BOX_SCALE);
    return area >= 0.0015;
  }

  function boxToRegion(box, width, height, margin = 0.04) {
    if (!isUsableBox(box) || !(width > 0) || !(height > 0)) return null;
    const [ymin, xmin, ymax, xmax] = box.map(Number);
    const padY = ((ymax - ymin) * margin);
    const padX = ((xmax - xmin) * margin);
    const clamp = (v, hi) => Math.max(0, Math.min(hi, v));
    const top = clamp(Math.round(((ymin - padY) / BOX_SCALE) * height), height);
    const left = clamp(Math.round(((xmin - padX) / BOX_SCALE) * width), width);
    const bottom = clamp(Math.round(((ymax + padY) / BOX_SCALE) * height), height);
    const right = clamp(Math.round(((xmax + padX) / BOX_SCALE) * width), width);
    const w = right - left;
    const h = bottom - top;
    if (w < 8 || h < 8) return null;
    return { left, top, width: w, height: h };
  }

  function uprightRotation(reported, size) {
    const r = Number(reported);
    if (Number.isFinite(r)) {
      const normalized = ((Math.round(r / 90) * 90) % 360 + 360) % 360;
      if (r >= -360 && r <= 360) return { degrees: normalized, certain: true };
    }
    const { width, height } = size || {};
    if (width > 0 && height > 0 && width > height) return { degrees: 90, certain: false };
    return { degrees: 0, certain: true };
  }

  /** "fit: inside, withoutEnlargement" — sharp's resize, as dimensions. */
  function fitInside(w, h, maxW, maxH) {
    const scale = Math.min(1, maxW / w, maxH / h);
    return { width: Math.max(1, Math.round(w * scale)), height: Math.max(1, Math.round(h * scale)) };
  }

  // ── decoding and encoding ───────────────────────────────────────

  /**
   * Decode a photo with its EXIF orientation applied (sharp's .rotate()).
   * HEIC and other formats the browser cannot decode throw here; the caller
   * reports them as unreadable, as the server did when conversion failed.
   */
  async function decode(blob) {
    if (typeof createImageBitmap === 'function') {
      try { return await createImageBitmap(blob, { imageOrientation: 'from-image' }); } catch { /* fall back */ }
    }
    const url = URL.createObjectURL(blob);
    try {
      const img = new Image();
      img.decoding = 'async';
      img.src = url;
      await img.decode();
      return img;
    } finally {
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }
  }

  function dims(source) {
    return {
      width: source.naturalWidth || source.videoWidth || source.width,
      height: source.naturalHeight || source.videoHeight || source.height,
    };
  }

  function makeCanvas(w, h) {
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    return c;
  }

  /**
   * Draw `region` of `source`, turned `degrees` clockwise, scaled to fit
   * maxW×maxH without enlarging. Returns a canvas.
   */
  function render(source, { region, degrees = 0, maxW, maxH }) {
    const full = dims(source);
    const r = region || { left: 0, top: 0, width: full.width, height: full.height };
    const quarter = degrees === 90 || degrees === 270;
    const outW0 = quarter ? r.height : r.width;
    const outH0 = quarter ? r.width : r.height;
    const { width, height } = fitInside(outW0, outH0, maxW, maxH);
    const canvas = makeCanvas(width, height);
    const ctx = canvas.getContext('2d');
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.translate(width / 2, height / 2);
    ctx.rotate((degrees * Math.PI) / 180);
    const drawW = quarter ? height : width;
    const drawH = quarter ? width : height;
    ctx.drawImage(source, r.left, r.top, r.width, r.height, -drawW / 2, -drawH / 2, drawW, drawH);
    return canvas;
  }

  function toJpeg(canvas, quality) {
    return new Promise((resolve, reject) => {
      canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('Could not encode the image'))), 'image/jpeg', quality);
    });
  }

  /** 64-char difference hash, matching lib/photo-audit.js's perceptualHash. */
  function dhash(source) {
    const canvas = makeCanvas(9, 8);
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    const d = dims(source);
    ctx.drawImage(source, 0, 0, d.width, d.height, 0, 0, 9, 8);
    const px = ctx.getImageData(0, 0, 9, 8).data;
    const grey = new Array(72);
    for (let i = 0; i < 72; i++) {
      // Rec. 709 luma, as sharp's greyscale().
      grey[i] = 0.2126 * px[i * 4] + 0.7152 * px[i * 4 + 1] + 0.0722 * px[i * 4 + 2];
    }
    let bits = '';
    for (let y = 0; y < 8; y++) {
      for (let x = 0; x < 8; x++) bits += grey[y * 9 + x] > grey[y * 9 + x + 1] ? '1' : '0';
    }
    return bits;
  }

  async function dhashOfBlob(blob) {
    const img = await decode(blob);
    try { return dhash(img); } finally { img.close?.(); }
  }

  /**
   * Everything the scan needs from one photo: the decoded original (kept for
   * crops), the AI copy, and the whole-photo stored photo + thumbnail + hash
   * (used when the photo holds a single card).
   */
  async function preparePhoto(blob) {
    const source = await decode(blob);
    const ai = await toJpeg(render(source, { maxW: 1280, maxH: 1280 }), 0.88);
    return { source, ai };
  }

  /** Stored photo, grid thumbnail and hash for one card. */
  async function cardImages(source, { box = null, rotation, single = false } = {}) {
    let region = null;
    let degrees = 0;
    let quality = 0.8;
    if (!single) {
      const d = dims(source);
      region = boxToRegion(box, d.width, d.height);
      if (region) {
        degrees = uprightRotation(rotation, region).degrees;
        quality = 0.82;
      }
    }
    const photoCanvas = render(source, { region, degrees, maxW: 700, maxH: 980 });
    const photo = await toJpeg(photoCanvas, quality);
    const thumb = await toJpeg(render(photoCanvas, { maxW: 220, maxH: 308 }), 0.72);
    return { photo, thumb, phash: dhash(photoCanvas), cropped: Boolean(region) };
  }

  /** A loose close-up of one card for a second read (refineWeakCards). */
  async function closeUp(source, box) {
    const d = dims(source);
    const region = boxToRegion(box, d.width, d.height, 0.06);
    if (!region) return null;
    return toJpeg(render(source, { region, maxW: 1280, maxH: 1280 }), 0.9);
  }

  // ── live events ─────────────────────────────────────────────────

  function decodeEventsHeader(value) {
    if (!value) return [];
    try {
      const b64 = value.replace(/-/g, '+').replace(/_/g, '/');
      const bin = atob(b64 + '==='.slice((b64.length + 3) % 4));
      const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
      const list = JSON.parse(new TextDecoder().decode(bytes));
      return Array.isArray(list) ? list : [];
    } catch {
      return [];
    }
  }

  let eventSink = () => {};
  function onEvents(fn) { eventSink = fn; }
  function deliver(events) {
    for (const ev of events) {
      try { eventSink(ev); } catch (err) { console.error('event handler', err); }
    }
  }

  /** Replay the events a buffered response carried. */
  function replayFrom(res) {
    deliver(decodeEventsHeader(res.headers.get('X-App-Events')));
  }

  /**
   * POST/GET with a streamed answer: each {"event":…} line is delivered as it
   * arrives, and the final {"status","result"} line is returned.
   */
  async function streamRequest(path, { method = 'POST', body, headers = {} } = {}) {
    const res = await fetch(path, { method, body, headers: { 'X-Stream-Events': '1', ...headers } });
    if (!res.body || !(res.headers.get('content-type') || '').includes('ndjson')) {
      replayFrom(res);
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
      return data;
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let final = null;
    const handle = (line) => {
      if (!line.trim()) return;
      let msg;
      try { msg = JSON.parse(line); } catch { return; }
      if (msg.event) deliver([msg.event]);
      else if ('result' in msg) final = msg;
    };
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let nl;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        handle(buffer.slice(0, nl));
        buffer = buffer.slice(nl + 1);
      }
    }
    handle(buffer);
    if (!final) throw new Error('The server closed the connection before answering');
    const result = final.result && typeof final.result === 'object' ? final.result : { message: final.result };
    if (final.status >= 400) throw new Error(result.error || `Request failed (${final.status})`);
    return result;
  }

  /**
   * Drive a resumable server job until it reports done. Each step's answer
   * is merged into the next request (cursor / offset / tally), and progress
   * events stream in as each step runs.
   */
  async function runJob(path, { body = {}, query = '', maxSteps = 5000, onStep } = {}) {
    let state = { ...body };
    let first = null;
    for (let step = 0; step < maxSteps; step++) {
      const result = await streamRequest(path + query, {
        body: JSON.stringify(state),
        headers: { 'Content-Type': 'application/json' },
      });
      if (!first) first = result;
      onStep?.(result, step);
      if (result.done !== false) return { first, last: result };
      if (result.retryAfterMs) await new Promise((r) => setTimeout(r, Math.min(result.retryAfterMs, 90000)));
      state = { ...state };
      if ('cursor' in result) state.cursor = result.cursor;
      if ('offset' in result) state.offset = result.offset;
      if ('tally' in result) state.tally = result.tally;
    }
    throw new Error('The job did not finish');
  }

  // ── photo archive (was GET /api/portfolio/photos.zip) ───────────

  const CRC_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      t[n] = c >>> 0;
    }
    return t;
  })();

  function crc32(bytes) {
    let c = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  }

  function dosTime(date) {
    const d = date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date();
    const time = (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2);
    const day = ((Math.max(1980, d.getFullYear()) - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
    return { time, day };
  }

  /** A stored (uncompressed) zip — JPEGs do not compress further. */
  function buildZip(files) {
    const enc = new TextEncoder();
    const parts = [];
    const central = [];
    let offset = 0;
    for (const f of files) {
      const name = enc.encode(f.name);
      const data = f.data;
      const crc = crc32(data);
      const { time, day } = dosTime(f.mtime ? new Date(f.mtime) : new Date());
      const local = new DataView(new ArrayBuffer(30));
      local.setUint32(0, 0x04034b50, true);
      local.setUint16(4, 20, true);
      local.setUint16(6, 0x0800, true);
      local.setUint16(8, 0, true);
      local.setUint16(10, time, true);
      local.setUint16(12, day, true);
      local.setUint32(14, crc, true);
      local.setUint32(18, data.length, true);
      local.setUint32(22, data.length, true);
      local.setUint16(26, name.length, true);
      local.setUint16(28, 0, true);
      parts.push(new Uint8Array(local.buffer), name, data);

      const cd = new DataView(new ArrayBuffer(46));
      cd.setUint32(0, 0x02014b50, true);
      cd.setUint16(4, 20, true);
      cd.setUint16(6, 20, true);
      cd.setUint16(8, 0x0800, true);
      cd.setUint16(10, 0, true);
      cd.setUint16(12, time, true);
      cd.setUint16(14, day, true);
      cd.setUint32(16, crc, true);
      cd.setUint32(20, data.length, true);
      cd.setUint32(24, data.length, true);
      cd.setUint16(28, name.length, true);
      cd.setUint32(42, offset, true);
      central.push(new Uint8Array(cd.buffer), name);
      offset += 30 + name.length + data.length;
    }
    const cdSize = central.reduce((n, p) => n + p.length, 0);
    const end = new DataView(new ArrayBuffer(22));
    end.setUint32(0, 0x06054b50, true);
    end.setUint16(8, files.length, true);
    end.setUint16(10, files.length, true);
    end.setUint32(12, cdSize, true);
    end.setUint32(16, offset, true);
    return new Blob([...parts, ...central, new Uint8Array(end.buffer)], { type: 'application/zip' });
  }

  async function downloadPhotoArchive(onProgress) {
    const res = await fetch('/api/portfolio/photos.list');
    const list = await res.json();
    if (!res.ok) throw new Error(list.error || 'Could not list photos');
    const files = [];
    let i = 0;
    const queue = [...list.files];
    const workers = Array.from({ length: 4 }, async () => {
      while (queue.length) {
        const f = queue.shift();
        const r = await fetch(f.url);
        if (r.ok) files.push({ name: f.name, mtime: f.mtime, data: new Uint8Array(await r.arrayBuffer()) });
        onProgress?.(++i, list.files.length);
      }
    });
    await Promise.all(workers);
    files.sort((a, b) => a.name.localeCompare(b.name));
    const blob = buildZip(files);
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = list.filename || 'jackspokemon-photos.zip';
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 5000);
    return files.length;
  }

  window.WorkerTools = {
    isUsableBox, boxToRegion, uprightRotation, fitInside,
    decode, render, toJpeg, dhash, dhashOfBlob, preparePhoto, cardImages, closeUp,
    decodeEventsHeader, onEvents, replayFrom, streamRequest, runJob,
    crc32, buildZip, downloadPhotoArchive,
  };
})();
