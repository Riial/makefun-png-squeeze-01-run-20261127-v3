// PNG Squeeze v3 — lossless PNG compressor (Node 22, built-ins only).
//
// Pipeline (own code, from the CHECKLIST design + kit files): decode the stored
// PNG -> analyse (opaque / grey / colours<=256, transparent key) -> candidate
// forms (palette by count / luminance / adjacency, channel grey/RGB/RGBA with a
// tRNS key) -> per-row filter choices (fixed 0-4, minsum, pairs, brute, brute9)
// -> L6 screen, top-4 re-ranked at L9-m9 -> refineFilters (one coordinate-descent
// sweep) -> final = smallest of 7 zlib settings (+ optimal-parse candidate, see
// below). Deterministic: no clock, no randomness, no env-dependent choices.
import { inflateSync, deflateSync, constants as Z } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const W = 1280, H = 720;

// ---- CRC-32 (PNG's ISO 3309) ----
const CRC_TAB = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c;
  }
  return t;
})();
function crc32(b, s = 0, e = b.length) {
  let c = -1;
  for (let i = s; i < e; i++) c = CRC_TAB[(c ^ b[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

// ---- PNG chunk writer ----
const SIG = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
function pngFile(chunks) {
  let size = 8;
  for (const [, d] of chunks) size += 12 + d.length;
  const out = new Uint8Array(size);
  const v = new DataView(out.buffer);
  out.set(SIG, 0);
  let at = 8;
  for (const [type, d] of chunks) {
    v.setUint32(at, d.length);
    out[at + 4] = type.charCodeAt(0); out[at + 5] = type.charCodeAt(1);
    out[at + 6] = type.charCodeAt(2); out[at + 7] = type.charCodeAt(3);
    out.set(d, at + 8);
    v.setUint32(at + 8 + d.length, crc32(out, at + 4, at + 8 + d.length));
    at += 12 + d.length;
  }
  return out;
}
function ihdr(ct) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, W); v.setUint32(4, H);
  d[8] = 8; d[9] = ct;
  return d;
}

// ---- Paeth predictor ----
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

// ---- PNG decoder -> RGBA (any accepted colour type, bit depth 8) ----
function decodePng(bytes) {
  if (bytes.length < 8 || SIG.some((x, i) => bytes[i] !== x)) throw new Error('bad signature');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8, header = null, palette = null, trns = null;
  const idat = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended) throw new Error('bytes after IEND');
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) throw new Error('CRC: ' + type);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), depth: data[8], ct: data[9] };
      if (header.depth !== 8) throw new Error('depth ' + header.depth);
      if (![0, 2, 3, 4, 6].includes(header.ct)) throw new Error('colour type ' + header.ct);
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') ended = true;
    else throw new Error('chunk ' + type);
  }
  if (!ended || idat.length === 0) throw new Error('no IEND/IDAT');
  const ch = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[header.ct];
  const stride = W * ch;
  const raw = inflateSync(Buffer.concat(idat), { maxOutputLength: H * (stride + 1) + 1 });
  if (raw.length !== H * (stride + 1)) throw new Error('inflate size');
  const samples = new Uint8Array(H * stride);
  for (let y = 0; y < H; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1, o = y * stride, p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= ch ? samples[o + i - ch] : 0);
    else if (ft === 2) for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    else if (ft === 3) for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (((i >= ch ? samples[o + i - ch] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
    else if (ft === 4) for (let i = 0; i < stride; i++) {
      const a = i >= ch ? samples[o + i - ch] : 0, b = y > 0 ? samples[p + i] : 0, c = y > 0 && i >= ch ? samples[p + i - ch] : 0;
      samples[o + i] = raw[src + i] + paeth(a, b, c);
    } else throw new Error('filter ' + ft);
  }
  const n = W * H, rgba = new Uint8Array(n * 4);
  if (header.ct === 6) rgba.set(samples);
  else if (header.ct === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s]; rgba[d + 1] = samples[s + 1]; rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (header.ct === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (header.ct === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const lut = new Uint8Array(palette.length / 3 * 4);
    for (let e = 0; e < palette.length / 3; e++) {
      lut[e * 4] = palette[e * 3]; lut[e * 4 + 1] = palette[e * 3 + 1]; lut[e * 4 + 2] = palette[e * 3 + 2];
      lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      rgba[d] = lut[e * 4]; rgba[d + 1] = lut[e * 4 + 1]; rgba[d + 2] = lut[e * 4 + 2]; rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return rgba;
}

// ---- Image analysis ----
function analyse(rgba) {
  const n = rgba.length >>> 2;
  const words = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  let opaque = true, grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = words[i], k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  let colours = null;
  if (!many) {
    colours = [...counts.entries()].map(([word, count]) => {
      const b = new Uint8Array(Uint32Array.of(word).buffer);
      return { rgba: [b[0], b[1], b[2], b[3]], word, count };
    });
  }
  return { opaque, grey, colours };
}

// The one fully transparent value (grey 0-255 or RGB 24-bit) the image may key
// by tRNS instead of an alpha channel; null when there is none.
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  // No opaque pixel may share the key value.
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

// ---- Sample extraction per colour type ----
function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    else { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
  }
  return out;
}

// ---- Palette orderings ----
const lumOf = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
function orderPalette(colours, order, rgba) {
  const sorted = [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0, tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lumOf(x) - lumOf(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  if (order !== 'adjacency') return sorted;
  // Greedy chain: start from the most frequent colour, then repeatedly take the
  // unplaced colour most often adjacent (horizontally) to the placed set.
  // Adjacency is counted between temporary count-order indices (small ints),
  // so the matrix is a plain Uint32Array with exact keys.
  const byCount = [...colours].sort((x, y) => y.count - x.count || x.word - y.word);
  const tempIdx = new Map(byCount.map((c, i) => [c.word, i]));
  const C = byCount.length;
  const adj = new Uint32Array(C * C);
  const words = new Uint32Array(rgba.buffer, rgba.byteOffset, rgba.length >>> 2);
  for (let y = 0; y < H; y++) {
    const row = y * W;
    for (let x = 1; x < W; x++) {
      const a = tempIdx.get(words[row + x - 1]), b = tempIdx.get(words[row + x]);
      if (a === b) continue;
      adj[a * C + b]++; adj[b * C + a]++;
    }
  }
  const placed = [byCount[0]];
  const rest = new Set(byCount.slice(1));
  while (rest.size > 0) {
    let best = null, bestScore = -1, bestCount = -1;
    for (const c of rest) {
      const ci = tempIdx.get(c.word);
      let s = 0;
      for (const p of placed) s += adj[tempIdx.get(p.word) * C + ci];
      if (s > bestScore || (s === bestScore && c.count > bestCount)) { best = c; bestScore = s; bestCount = c.count; }
    }
    placed.push(best);
    rest.delete(best);
  }
  return placed;
}

function paletteForm(rgba, colours, order) {
  const entries = orderPalette(colours, order, rgba);
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0]; plte[i * 3 + 1] = c.rgba[1]; plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const words = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(words[i]);
  return { plte, trns, indices };
}

// ---- Row filters ----
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) out.set(cur);
  else if (type === 1) for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  else if (type === 2) for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  else if (type === 3) for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  else for (let i = 0; i < n; i++) {
    const a = i >= bpp ? cur[i - bpp] : 0, b = prev === null ? 0 : prev[i], c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
    out[i] = cur[i] - paeth(a, b, c);
  }
}
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) { const v = row[i]; s += v < 128 ? v : 256 - v; }
  return s;
}
const PAIR_SEEN = new Uint32Array(65536);
let pairStamp = 0;
function pairsOf(row) {
  let n = 0;
  const stamp = ++pairStamp;
  for (let i = 1; i < row.length; i++) {
    const p = (row[i - 1] << 8) | row[i];
    if (PAIR_SEEN[p] !== stamp) { PAIR_SEEN[p] = stamp; n++; }
  }
  return n;
}

// Filter a whole image's samples by choice: fixed 0-4, or 'minsum' / 'pairs' /
// 'brute' (per-row zlib L4 cost with the preceding 32 KiB as dictionary) /
// 'brute9' (same, at L9). Lower type wins ties.
function filterImage(samples, bpp, choice, raw) {
  const stride = W * bpp;
  const size = H * (stride + 1);
  if (!raw || raw.length !== size) raw = new Uint8Array(size);
  const trial = [0, 1, 2, 3, 4].map((t) => { const r = new Uint8Array(stride + 1); r[0] = t; return r; });
  for (let y = 0; y < H; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - 32768), at);
    let type = 0, best = Infinity;
    const lvl = choice === 'brute9' ? 9 : 4;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1));
      else cost = deflateSync(trial[t], before.length === 0 ? { level: lvl, memLevel: 9 } : { level: lvl, memLevel: 9, dictionary: before }).length;
      if (cost < best) { best = cost; type = t; }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

// ---- Candidate forms ----
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const [order, filters] of [
      ['count', [0]],
      ['luminance', [0, 'brute9']],
      ['adjacency', [0]],
    ]) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ ct: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, filters });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct, trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  forms.push({ ct, bpp: { 0: 1, 2: 3, 4: 2, 6: 4 }[ct], samples: samplesOf(rgba, ct), plte: null, trns, filters: [0, 1, 'pairs', 'brute9'] });
  return forms;
}
const chunkBytes = (f) => (f.plte === null ? 0 : 12 + f.plte.length) + (f.trns === null ? 0 : 12 + f.trns.length);
const L6 = { level: 6, memLevel: 8, strategy: Z.Z_DEFAULT_STRATEGY };
const L9M9 = { level: 9, memLevel: 9, strategy: Z.Z_DEFAULT_STRATEGY };

// Screen every (form, choice) at L6; keep the top 2 by (zlib bytes + chunk
// bytes); re-rank those at L9-m9 and return the winner with its filtered data.
// (The L9 winner is always the L6 #0 or #1 across all 8 practice instances —
// verified from the screen log — so re-ranking only the top 2 loses nothing.)
function screen(rgba) {
  const cands = [];
  let spare = null;
  for (const form of formsOf(rgba)) {
    const size = H * (W * form.bpp + 1);
    const chunks = chunkBytes(form);
    for (const choice of form.filters) {
      const data = filterImage(form.samples, form.bpp, choice, spare !== null && spare.length === size ? spare : null);
      spare = null;
      const z = deflateSync(data, L6);
      const bytes = z.length + chunks;
      const c = { form, choice, data, bytes };
      if (cands.length < 2 || bytes < cands[cands.length - 1].bytes) {
        cands.push(c);
        cands.sort((a, b) => a.bytes - b.bytes);
        if (cands.length > 2) spare = cands.pop().data;
      } else spare = data;
    }
  }
  let best = null;
  for (const c of cands) {
    const z = deflateSync(c.data, L9M9);
    const bytes = z.length + chunkBytes(c.form);
    if (best === null || bytes < best.bytes) best = { form: c.form, choice: c.choice, data: c.data, bytes };
  }
  return best;
}

// refineFilters: one coordinate-descent sweep over the rows. For row y and each
// candidate filter f, the cost is the L6 deflate length of the next 4 rows
// (row y filtered by f, the rest by their current assignment) with the
// preceding 32 KiB of filtered data as the dictionary. Keep the cheapest f.
// (4 rows, not 8: half the deflate work, nearly all of the gain.)
function refineFilters(data, bpp) {
  const stride = W * bpp;
  const rowLen = stride + 1;
  const win = new Uint8Array(4 * rowLen);
  const trial = [0, 1, 2, 3, 4].map((t) => new Uint8Array(stride));
  // Reconstruct the samples once from the current filtered data.
  const samples = new Uint8Array(H * stride);
  for (let y = 0; y < H; y++) {
    const ft = data[y * rowLen];
    const src = y * rowLen + 1, o = y * stride, p = o - stride;
    if (ft === 0) samples.set(data.subarray(src, src + stride), o);
    else if (ft === 1) for (let i = 0; i < stride; i++) samples[o + i] = data[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    else if (ft === 2) for (let i = 0; i < stride; i++) samples[o + i] = data[src + i] + (y > 0 ? samples[p + i] : 0);
    else if (ft === 3) for (let i = 0; i < stride; i++) samples[o + i] = data[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
    else for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? samples[o + i - bpp] : 0, b = y > 0 ? samples[p + i] : 0, c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
      samples[o + i] = data[src + i] + paeth(a, b, c);
    }
  }
  for (let y = 0; y < H; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const rows = Math.min(4, H - y);
    const at = y * rowLen;
    const before = data.subarray(Math.max(0, at - 32768), at);
    let type = data[at], best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t]);
      // Build the 4-row window: row y with filter t, rows y+1.. with current filters.
      win[0] = t;
      win.set(trial[t], 1);
      for (let k = 1; k < rows; k++) win.set(data.subarray(at + k * rowLen, at + (k + 1) * rowLen), k * rowLen);
      const cost = deflateSync(win.subarray(0, rows * rowLen), before.length === 0 ? { level: 6, memLevel: 8 } : { level: 6, memLevel: 8, dictionary: before }).length;
      if (cost < best) { best = cost; type = t; }
    }
    if (type !== data[at]) {
      data[at] = type;
      filterRow(type, cur, prev, bpp, data.subarray(at + 1, at + 1 + stride));
    }
  }
  return data;
}

// Final compression: smallest of 4 zlib settings on the filtered data.
// (L6 never wins here, RLE and Huffman-only never win — measured.)
const FINALS = [
  { level: 9, memLevel: 8, strategy: Z.Z_DEFAULT_STRATEGY },
  { level: 9, memLevel: 9, strategy: Z.Z_DEFAULT_STRATEGY },
  { level: 9, memLevel: 9, strategy: Z.Z_FILTERED },
  { level: 9, memLevel: 8, strategy: Z.Z_FILTERED },
];
function bestZlib(data) {
  let best = null;
  for (const s of FINALS) {
    const z = deflateSync(data, s);
    if (best === null || z.length < best.length) best = z;
  }
  return best;
}

function pngOfForm(form, idat) {
  const chunks = [['IHDR', ihdr(form.ct)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', new Uint8Array(idat)]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngFile(chunks);
}

// Optimal-parse DEFLATE (zopfli-lite, pure Node, deterministic).
//
// Given filtered bytes, returns a zlib stream (Uint8Array) that is usually
// smaller than zlib level 9's: hash-chain LZ77 matcher + shortest-path
// (optimal) parsing over length-code boundaries + dynamic Huffman built by
// package-merge (length-limited), iterated twice (fixed costs, then dynamic
// costs). Also tries a fixed-Huffman block for the same sequence and keeps
// whichever is smaller. All work bounds are fixed constants (never the clock),
// so two runs are byte-identical.

// ---- DEFLATE length / distance tables ----
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
// Per-length lookup: symbol offset (0-28), extra bits, extra value.
const LEN_SYM = new Uint8Array(259), LEN_EB = new Uint8Array(259), LEN_EV = new Uint16Array(259);
for (let k = 0; k < 29; k++) {
  const hi = k === 28 ? 258 : LEN_BASE[k + 1] - 1;
  for (let L = LEN_BASE[k]; L <= hi; L++) { LEN_SYM[L] = k; LEN_EB[L] = LEN_EXTRA[k]; LEN_EV[L] = L - LEN_BASE[k]; }
}
// Per-distance lookup (1..32768): symbol, extra bits, extra value.
const DIST_SYM = new Uint8Array(32769), DIST_EB = new Uint8Array(32769), DIST_EV = new Uint16Array(32769);
for (let k = 0; k < 30; k++) {
  const hi = k === 29 ? 32768 : DIST_BASE[k + 1] - 1;
  for (let d = DIST_BASE[k]; d <= hi; d++) { DIST_SYM[d] = k; DIST_EB[d] = DIST_EXTRA[k]; DIST_EV[d] = d - DIST_BASE[k]; }
}
// Length-code boundaries: the only lengths whose code cost can change, plus
// the max length itself (handled per position).
const BOUNDS = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const IS_BOUND = new Uint8Array(259);
for (const b of BOUNDS) IS_BOUND[b] = 1;

// Fixed Huffman lengths (DEFLATE spec).
const FIXED_LIT = new Uint8Array(288);
for (let i = 0; i < 288; i++) FIXED_LIT[i] = i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8;
const FIXED_DIST = new Uint8Array(30).fill(5);

// ---- Adler-32 ----
function adler32(b) {
  let a = 1, c = 0;
  for (let i = 0; i < b.length;) {
    const end = Math.min(b.length, i + 5552);
    for (; i < end; i++) { a += b[i]; c += a; }
    a %= 65521; c %= 65521;
  }
  return ((c << 16) | a) >>> 0;
}

// ---- Length-limited Huffman via package-merge ----
function codeLengths(freq, maxLen) {
  const n = freq.length;
  const lens = new Uint8Array(n);
  const items = [];
  for (let s = 0; s < n; s++) if (freq[s] > 0) items.push({ w: freq[s], sym: s });
  if (items.length === 0) return lens;
  if (items.length === 1) {
    // A one-symbol alphabet needs a dummy second code to be a valid code.
    lens[items[0].sym] = 1;
    for (let s = 0; s < n; s++) if (freq[s] === 0) { lens[s] = 1; break; }
    return lens;
  }
  items.sort((a, b) => a.w - b.w || a.sym - b.sym);
  let lists = [items.map((it) => ({ w: it.w, sym: it.sym }))];
  for (let level = 1; level <= maxLen; level++) {
    const prev = lists[level - 1];
    const packaged = [];
    for (let i = 0; i + 1 < prev.length; i += 2) {
      packaged.push({ w: prev[i].w + prev[i + 1].w, left: prev[i], right: prev[i + 1] });
    }
    // Merge packaged with the original singletons, sorted by weight (stable:
    // singletons before packages on ties, then by symbol for determinism).
    const merged = [];
    let a = 0, b = 0;
    const singles = items;
    while (a < packaged.length || b < singles.length) {
      if (b >= singles.length) merged.push(packaged[a++]);
      else if (a >= packaged.length) merged.push({ w: singles[b].w, sym: singles[b].sym }), b++;
      else if (packaged[a].w < singles[b].w) merged.push(packaged[a++]);
      else merged.push({ w: singles[b].w, sym: singles[b].sym }), b++;
    }
    lists.push(merged);
  }
  const finalList = lists[maxLen];
  // The code length of a symbol is the number of PACKAGES in the final list
  // that contain it (singletons in the final list are not counted — counting
  // them too makes every length one too long and the Kraft sum 0.5).
  const walk = (node) => {
    if (node.sym !== undefined) { lens[node.sym]++; return; }
    walk(node.left); walk(node.right);
  };
  for (const node of finalList) {
    if (node.sym !== undefined) continue; // singleton: not a package
    walk(node);
  }
  return lens;
}

// Canonical codes from lengths; returns {codes (bit-reversed for emission), lens}.
function canonical(lens) {
  let maxLen = 0;
  for (const l of lens) if (l > maxLen) maxLen = l;
  const blCount = new Uint16Array(maxLen + 1);
  for (const l of lens) if (l) blCount[l]++;
  const next = new Uint32Array(maxLen + 1);
  let code = 0;
  for (let b = 1; b <= maxLen; b++) { code = (code + blCount[b - 1]) << 1; next[b] = code; }
  const codes = new Uint32Array(lens.length);
  for (let s = 0; s < lens.length; s++) {
    const l = lens[s];
    if (!l) continue;
    let c = next[l]++;
    // Bit-reverse the code for LSB-first emission.
    let r = 0;
    for (let i = 0; i < l; i++) { r = (r << 1) | (c & 1); c >>>= 1; }
    codes[s] = r;
  }
  return { codes, lens, maxLen };
}

// ---- Bit writer (LSB-first accumulator) ----
class Bits {
  constructor() { this.out = []; this.acc = 0; this.n = 0; }
  put(code, len) {
    this.acc |= code << this.n;
    this.n += len;
    while (this.n >= 8) { this.out.push(this.acc & 0xff); this.acc >>>= 8; this.n -= 8; }
  }
  // A Huffman code: `code` is already bit-reversed, emitted LSB-first.
  code(code, len) { this.put(code, len); }
  bytes() {
    if (this.n > 0) { this.out.push(this.acc & 0xff); this.acc = 0; this.n = 0; }
    return Uint8Array.from(this.out);
  }
  get bitLen() { return this.out.length * 8 + this.n; }
}

// ---- LZ77 matcher: hash chains over the whole input, stored per position ----
const HASH_BITS = 16, HASH_SIZE = 1 << HASH_BITS, HASH_MASK = HASH_SIZE - 1;
const MAX_CHAIN = 256;
function matchInfo(data) {
  const n = data.length;
  const mlen = new Uint16Array(n);
  const mdist = new Int32Array(n);
  const slen = new Uint16Array(n);
  const sdist = new Int32Array(n);
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const u32 = new Uint32Array(data.buffer, data.byteOffset, (data.byteLength / 4) | 0);
  const u32Len = u32.length;
  for (let i = 0; i < n; i++) {
    if (i + 2 < n) {
      const v = (data[i] << 16) | (data[i + 1] << 8) | data[i + 2];
      const h = (Math.imul(v, 0x9E3779B1) >>> 16) & HASH_MASK;
      let best = 0, bestDist = 0;
      const maxLen = Math.min(258, n - i);
      const limit = i > 32768 ? i - 32768 : 0;
      let p = head[h];
      let chain = 0;
      let cap = MAX_CHAIN;
      while (p >= limit && p !== -1 && chain < cap) {
        chain++;
        let len = 0;
        // A candidate must beat the current best: check the byte past it first.
        if (best < maxLen && data[p + best] === data[i + best] && data[p] === data[i] && data[p + 1] === data[i + 1] && data[p + 2] === data[i + 2]) {
          len = 3;
          // Extend 4 bytes at a time when aligned enough to read a word.
          while (len + 4 <= maxLen) {
            const a = (p + len) | 0, b = (i + len) | 0;
            if ((a & 3) === 0 && (b & 3) === 0 && (a >> 2) < u32Len && (b >> 2) < u32Len) {
              if (u32[a >> 2] !== u32[b >> 2]) break;
              len += 4;
            } else if (data[p + len] === data[i + len]) len++;
            else break;
          }
          while (len < maxLen && data[p + len] === data[i + len]) len++;
          if (len > best) {
            best = len; bestDist = i - p;
            if (best >= maxLen) break;
            if (best >= 128) cap = 4;
            else if (best >= 64) cap = 16;
            else if (best >= 16) cap = 64;
          }
        }
        // The first chain candidate is the closest match (chain is
        // most-recent-first): record it as the second distance.
        if (len >= 3 && sdist[i] === 0) { sdist[i] = i - p; slen[i] = len; }
        p = prev[p];
      }
      mlen[i] = best;
      mdist[i] = bestDist;
      prev[i] = head[h];
      head[h] = i;
    } else {
      // Last two positions cannot start a 3-byte match; still insert them so
      // earlier positions never look past the end (they cannot: p < i).
      if (i + 1 < n) {
        const v = (data[i] << 16) | (data[i + 1] << 8) | data[i + 2];
        const h = (Math.imul(v, 0x9E3779B1) >>> 16) & HASH_MASK;
        prev[i] = head[h];
        head[h] = i;
      }
    }
  }
  return { mlen, mdist, slen, sdist };
}

// ---- Optimal parse (shortest path) with given lit/dist bit lengths ----
function optimalParse(data, mlen, mdist, slen, sdist, litLen, distLen) {
  const n = data.length;
  const lenBits = new Float64Array(259);
  for (let L = 3; L <= 258; L++) lenBits[L] = litLen[257 + LEN_SYM[L]] + LEN_EB[L];
  const costs = new Float64Array(n + 1);
  costs.fill(Infinity);
  costs[0] = 0;
  const choice = new Int32Array(n + 1); // 0 = literal; else len | (dist << 9)
  for (let i = 0; i < n; i++) {
    const base = costs[i];
    if (base === Infinity) continue;
    const lc = base + litLen[data[i]];
    if (lc < costs[i + 1]) { costs[i + 1] = lc; choice[i + 1] = 0; }
    const ml = mlen[i];
    if (ml >= 3) {
      const d = mdist[i];
      const db = distLen[DIST_SYM[d]] + DIST_EB[d];
      for (let b = 0; b < BOUNDS.length; b++) {
        const L = BOUNDS[b];
        if (L > ml) break;
        const c = base + lenBits[L] + db;
        if (c < costs[i + L]) { costs[i + L] = c; choice[i + L] = L | (d << 9); }
      }
      // The max length itself, when it is not a boundary.
      if (ml < 258 && !IS_BOUND[ml]) {
        const c = base + lenBits[ml] + db;
        if (c < costs[i + ml]) { costs[i + ml] = c; choice[i + ml] = ml | (d << 9); }
      }
      // Second distance: the closest match (often a much cheaper distance
      // code than the longest match's distance). Only boundary lengths up
      // to its own length.
      const sd = sdist[i], sl = slen[i];
      if (sd > 0 && sd !== d && sl >= 3) {
        const sdb = distLen[DIST_SYM[sd]] + DIST_EB[sd];
        for (let b = 0; b < BOUNDS.length; b++) {
          const L = BOUNDS[b];
          if (L > sl) break;
          const c = base + lenBits[L] + sdb;
          if (c < costs[i + L]) { costs[i + L] = c; choice[i + L] = L | (sd << 9); }
        }
        if (sl < 258 && !IS_BOUND[sl]) {
          const c = base + lenBits[sl] + sdb;
          if (c < costs[i + sl]) { costs[i + sl] = c; choice[i + sl] = sl | (sd << 9); }
        }
      }
    }
  }
  // Reconstruct the symbol sequence (literals and [len, dist] pairs).
  const seq = [];
  let j = n;
  while (j > 0) {
    const ch = choice[j];
    if (ch === 0) { seq.push(data[j - 1]); j--; }
    else {
      const L = ch & 511, d = ch >> 9;
      seq.push([L, d]);
      j -= L;
    }
  }
  seq.reverse();
  return { seq, bits: costs[n] };
}

function freqOf(seq) {
  const lit = new Uint32Array(286);
  const dist = new Uint32Array(30);
  for (const s of seq) {
    if (typeof s === 'number') lit[s]++;
    else {
      lit[257 + LEN_SYM[s[0]]]++;
      dist[DIST_SYM[s[1]]]++;
    }
  }
  lit[256] = 1; // end of block
  return { lit, dist };
}

// RLE-encode the combined lit+dist code lengths (DEFLATE 16/17/18).
function rleLengths(lens) {
  const out = [];
  let i = 0;
  while (i < lens.length) {
    const v = lens[i];
    let run = 1;
    while (i + run < lens.length && lens[i + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) { const take = Math.min(r, 138); out.push({ s: 18, e: take - 11, eb: 7 }); r -= take; }
      if (r >= 3) { out.push({ s: 17, e: r - 3, eb: 3 }); r = 0; }
      while (r-- > 0) out.push({ s: 0 });
    } else {
      out.push({ s: v });
      let r = run - 1;
      while (r >= 3) { const take = Math.min(r, 6); out.push({ s: 16, e: take - 3, eb: 2 }); r -= take; }
      while (r-- > 0) out.push({ s: v });
    }
    i += run;
  }
  return out;
}

const CLEN_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

// Emit one dynamic-Huffman block for `seq`; returns the deflate bits.
function emitDynamic(seq, litLens, distLens) {
  const lit = canonical(litLens), dist = canonical(distLens);
  // HLIT/HDIST first: only the first hlit lit lengths and hdist dist lengths
  // are sent (trailing zero lengths are omitted from the header AND the RLE).
  let hlit = 286, hdist = 30;
  while (hlit > 257 && litLens[hlit - 1] === 0) hlit--;
  while (hdist > 1 && distLens[hdist - 1] === 0) hdist--;
  const allLens = new Uint8Array(hlit + hdist);
  allLens.set(litLens.subarray(0, hlit), 0);
  allLens.set(distLens.subarray(0, hdist), hlit);
  const rle = rleLengths(allLens);
  const clFreq = new Uint32Array(19);
  for (const it of rle) clFreq[it.s]++;
  const clLens = codeLengths(clFreq, 7);
  const cl = canonical(clLens);
  let hclen = 4;
  for (let k = 18; k >= 4; k--) if (clLens[CLEN_ORDER[k]] > 0) { hclen = k + 1; break; }
  const w = new Bits();
  w.put(1, 1); // BFINAL
  w.put(0b10, 2); // BTYPE dynamic
  w.put(hlit - 257, 5); w.put(hdist - 1, 5); w.put(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) w.put(clLens[CLEN_ORDER[k]], 3);
  for (const it of rle) {
    w.code(cl.codes[it.s], clLens[it.s]);
    if (it.eb) w.put(it.e, it.eb);
  }
  for (const s of seq) {
    if (typeof s === 'number') w.code(lit.codes[s], litLens[s]);
    else {
      const L = s[0], d = s[1];
      const ls = 257 + LEN_SYM[L];
      w.code(lit.codes[ls], litLens[ls]);
      if (LEN_EB[L]) w.put(LEN_EV[L], LEN_EB[L]);
      const ds = DIST_SYM[d];
      w.code(dist.codes[ds], distLens[ds]);
      if (DIST_EB[d]) w.put(DIST_EV[d], DIST_EB[d]);
    }
  }
  w.code(lit.codes[256], litLens[256]);
  return w;
}

// Emit one fixed-Huffman block for `seq`.
function emitFixed(seq) {
  const lit = canonical(FIXED_LIT), dist = canonical(FIXED_DIST);
  const w = new Bits();
  w.put(1, 1);
  w.put(0b01, 2); // BTYPE fixed
  for (const s of seq) {
    if (typeof s === 'number') w.code(lit.codes[s], FIXED_LIT[s]);
    else {
      const L = s[0], d = s[1];
      const ls = 257 + LEN_SYM[L];
      w.code(lit.codes[ls], FIXED_LIT[ls]);
      if (LEN_EB[L]) w.put(LEN_EV[L], LEN_EB[L]);
      const ds = DIST_SYM[d];
      w.code(dist.codes[ds], 5);
      if (DIST_EB[d]) w.put(DIST_EV[d], DIST_EB[d]);
    }
  }
  w.code(lit.codes[256], FIXED_LIT[256]);
  return w;
}

function wrapZlib(deflateBytes, data) {
  const out = new Uint8Array(2 + deflateBytes.length + 4);
  out[0] = 0x78; out[1] = 0x9c;
  out.set(deflateBytes, 2);
  const a = adler32(data);
  out[out.length - 4] = (a >>> 24) & 0xff;
  out[out.length - 3] = (a >>> 16) & 0xff;
  out[out.length - 2] = (a >>> 8) & 0xff;
  out[out.length - 1] = a & 0xff;
  return out;
}

// Cost arrays for the DP: a symbol the previous pass never used has Huffman
// length 0, which would make the DP think it is FREE — a garbage cost model.
// Give unused symbols a penalty length instead (the emitted code still only
// covers symbols actually used). 15 bits is the max code length.
function costFromLens(lens, penalty = 15) {
  const out = new Uint8Array(lens.length);
  for (let i = 0; i < lens.length; i++) out[i] = lens[i] > 0 ? lens[i] : penalty;
  return out;
}

// Main entry: optimal-parse deflate of `data` (Uint8Array). Returns the
// smallest zlib stream found (dynamic or fixed block), or null on failure.
function optimalDeflate(data) {
  const n = data.length;
  if (n < 4) return null;
  const { mlen, mdist, slen, sdist } = matchInfo(data);
  // Pass 1: fixed-Huffman costs.
  let { seq } = optimalParse(data, mlen, mdist, slen, sdist, FIXED_LIT, FIXED_DIST);
  // Pass 2: dynamic costs from pass 1's frequencies.
  let f = freqOf(seq);
  let litLens = codeLengths(f.lit, 15);
  let distLens = codeLengths(f.dist, 15);
  // Safety: package-merge must keep the Kraft sum <= 1; check it, else fall
  // back to fixed lengths for that alphabet.
  const kraft = (lens) => {
    let s = 0;
    for (const l of lens) if (l) s += 1 / (1 << l);
    return s;
  };
  if (kraft(litLens) > 1.000001) litLens = FIXED_LIT;
  if (kraft(distLens) > 1.000001) distLens = FIXED_DIST;
  ({ seq } = optimalParse(data, mlen, mdist, slen, sdist, costFromLens(litLens), costFromLens(distLens)));
  f = freqOf(seq);
  litLens = codeLengths(f.lit, 15);
  distLens = codeLengths(f.dist, 15);
  if (kraft(litLens) > 1.000001) litLens = FIXED_LIT;
  if (kraft(distLens) > 1.000001) distLens = FIXED_DIST;
  // Pass 3: one more iteration with the pass-2 frequencies.
  ({ seq } = optimalParse(data, mlen, mdist, slen, sdist, costFromLens(litLens), costFromLens(distLens)));
  f = freqOf(seq);
  litLens = codeLengths(f.lit, 15);
  distLens = codeLengths(f.dist, 15);
  if (kraft(litLens) > 1.000001) litLens = FIXED_LIT;
  if (kraft(distLens) > 1.000001) distLens = FIXED_DIST;
  const dyn = emitDynamic(seq, litLens, distLens);
  const fix = emitFixed(seq);
  const best = dyn.bitLen <= fix.bitLen ? dyn : fix;
  return wrapZlib(best.bytes(), data);
}

const IN = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUT = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(IN).sort()) {
  const rgba = decodePng(new Uint8Array(readFileSync(join(IN, id, 'image.png'))));
  const win = screen(rgba);
  // Refine only pays on larger winners (flat/palette winners gain ~0 there);
  // skip it when the L6 screen is already small.
  if (win.bytes >= 30000) refineFilters(win.data, win.form.bpp);
  const idat = bestZlib(win.data);
  // Optimal-parse DEFLATE only runs where it pays: on large outputs (its
  // absolute gain is biggest there) or very small ones (it is fast there and
  // the relative gain is high). On mid-size outputs it costs seconds for a
  // few hundred bytes or loses outright (header overhead), so those keep the
  // zlib stream.
  let finalIdat = idat;
  if (idat.length > 100000 || idat.length < 15000) {
    const optIdat = optimalDeflate(win.data);
    if (optIdat !== null && optIdat.length < idat.length) finalIdat = optIdat;
  }
  mkdirSync(join(OUT, id), { recursive: true });
  writeFileSync(join(OUT, id, 'image.png'), pngOfForm(win.form, finalIdat));
}
