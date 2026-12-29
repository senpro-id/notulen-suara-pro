/* Notulen Suara Pro — lapisan versi web (PWA).
   Menggantikan perintah Rust (Tauri) dengan JavaScript, sehingga app.js yang sama
   bisa jalan di browser HP. Hanya mesin Cloud + mikrofon; data disimpan di browser. */
(function () {
'use strict';

// ===== PENGATURAN LISENSI =====
// Kunci publik Ed25519 (32 byte) yang berpasangan dengan tools/private.key
const PUBKEY = [164, 164, 52, 191, 157, 91, 18, 113, 146, 56, 164, 93, 136, 150, 227, 184, 49, 222, 158, 49, 44, 51, 159, 180, 152, 255, 128, 117, 196, 120, 83, 72];
const TRIAL_DAYS = 7;
// Alamat server Pro (folder server-pro). Kosong = paket Pro belum dibuka dan tidak ditampilkan.
const SERVER_PRO = '';

const TEMPLATES = [
  { id: 'umum', nama: 'Umum / Korporat' },
  { id: 'konstruksi', nama: 'Konstruksi / Teknik Sipil' },
  { id: 'kesehatan', nama: 'Kesehatan' },
  { id: 'pendidikan', nama: 'Pendidikan' },
  { id: 'bisnis', nama: 'Bisnis / Keuangan' },
];
const FALLBACK_PROMPT = 'Anda adalah notulis profesional. Susun notulen rapat dalam Bahasa Indonesia baku berformat Markdown ' +
  '(judul, peserta, agenda, pembahasan, keputusan, tindak lanjut beserta penanggung jawab dan tenggat). ' +
  'Jangan mengarang fakta; tulis "perlu konfirmasi" bila data tidak jelas.';

const PROVIDER_BASE = { openai: 'https://api.openai.com/v1', groq: 'https://api.groq.com/openai/v1' };
const GEMINI = 'https://generativelanguage.googleapis.com/v1beta';
const CHUNK_SEC = 600, RATE = 16000, DIRECT_MAX = 24e6;
const DIRECT_EXT = new Set(['flac', 'mp3', 'mp4', 'mpeg', 'mpga', 'm4a', 'ogg', 'wav', 'webm']);

// =====================================================================  FUNGSI MURNI (diuji di Node)
function sttPrompt(glossary) {
  let s = 'Istilah yang sering muncul dalam rapat: ';
  for (const t of String(glossary || '').split('\n').map(x => x.trim()).filter(l => l && !l.startsWith('#'))) {
    if (s.length + t.length + 2 > 600) break;
    s += t + ', ';
  }
  return s.replace(/(, )+$/, '');
}

function cleanRepeats(text) {
  const out = []; let last = '';
  for (const line of text.split('\n')) {
    const key = Array.from(line).map(c => /[\p{L}\p{N}]/u.test(c) ? c.replace(/[A-Z]/, x => x.toLowerCase()) : ' ').join('').split(/\s+/).filter(Boolean).join(' ');
    if (key && key === last) continue;
    out.push(line);
    if (key) last = key;
  }
  return out.join('\n');
}

function buildPrompt(s, meta, transcript, defaultPrompt) {
  const base = (s.prompt || '').trim() ? s.prompt : (defaultPrompt || FALLBACK_PROMPT);
  const gl = String(s.glossary || '').split('\n').map(x => x.trim()).filter(l => l && !l.startsWith('#')).map(l => `- ${l}\n`).join('');
  let m = Object.entries(meta || {}).filter(([, v]) => typeof v === 'string' && v.trim()).map(([k, v]) => `${k}: ${v}\n`).join('');
  if (!m) m = "(tidak diisi, tulis 'perlu konfirmasi')\n";
  return `${base}\n\nGLOSARIUM ISTILAH (acuan ejaan istilah):\n${gl}\n=====\nDATA RAPAT:\n${m}\nTRANSKRIP RAPAT:\n${transcript.trim()}`;
}

// ---------- penyaring hasil Whisper (tebakan saat hening, bahasa asing, kata berulang)
const HALU_PASTI = [ // kredit subtitle & penutup video: tidak pernah diucapkan di rapat
  /amara\.org/i, /\bsub(title|judul|titles)?s?\s*(by|oleh)\b/i, /(thanks|thank you) for watching/i, /terima kasih (sudah|telah|karena telah|untuk) menonton/i,
  /jangan lupa (like|subscribe)/i, /(like|share)[, ]+.*subscribe/i, /blank_audio/i, /^istilah yang sering muncul dalam rapat/i,
];
const HALU_MUNGKIN = new Set(['terima kasih', 'terima kasih banyak', 'terimakasih', 'thank you', 'thank you very much', 'thanks', 'you', 'bye', 'bye bye', 'sampai jumpa', 'selamat menikmati', 'okay', 'ok', 'musik', 'music', 'tepuk tangan', 'applause']);
const normKata = t => String(t || '').toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/).filter(Boolean);
/** Porsi huruf di luar aksara Latin. Huruf Arab boleh dikecualikan (kutipan ayat/doa). */
function porsiAsing(t, bolehArab) {
  const huruf = Array.from(String(t || '')).filter(c => /\p{L}/u.test(c)); if (!huruf.length) return 0;
  return huruf.filter(c => !/\p{Script=Latin}/u.test(c) && !(bolehArab && /\p{Script=Arabic}/u.test(c))).length / huruf.length;
}
/** Frasa yang sama berulang 4x atau lebih berturut-turut diringkas jadi sekali. */
function ringkasUlang(t) { return t.replace(/(?<!\S)((?:[^\s]+[ \n]+){1,7}?[^\s]+)(?:[ \n]+\1){3,}(?!\S)/giu, '$1').replace(/(?<!\S)([^\s\d]+)(?:[ \n]+\1){6,}(?!\S)/giu, '$1'); }
function segmenLolos(g, ketat) {
  const t = (g.text || '').trim(), k = normKata(t); if (!k.length) return false;
  const nsp = g.no_speech_prob == null ? 0 : g.no_speech_prob, lp = g.avg_logprob == null ? 0 : g.avg_logprob, cr = g.compression_ratio == null ? 1 : g.compression_ratio;
  if (HALU_PASTI.some(r => r.test(t))) return false;
  if (porsiAsing(t, !ketat) > 0.3) return false;
  if (HALU_MUNGKIN.has(k.join(' ')) && (nsp > 0.2 || lp < -0.6)) return false;
  if (ketat) return !(nsp > 0.5 || lp < -0.9 || (nsp > 0.3 && lp < -0.6) || cr > 2.4);
  return !(nsp > 0.6 && lp < -0.8);
}
/** Jawaban API -> teks bersih. Jeda lebih dari 2 detik menjadi baris baru. */
function teksDariHasil(d, ketat) {
  if (!d) return '';
  const seg = Array.isArray(d.segments) ? d.segments : [{ text: d.text || '' }];
  let out = '', akhir = null;
  for (const g of seg) {
    if (!segmenLolos(g, ketat)) continue;
    out += (out ? (akhir != null && g.start - akhir > 2 ? '\n' : ' ') : '') + g.text.trim(); akhir = g.end;
  }
  return ringkasUlang(cleanRepeats(out)).trim();
}
const BAHASA_WAJAR = new Set(['id', 'indonesian', 'ms', 'malay', 'jw', 'jv', 'javanese', 'su', 'sundanese', 'en', 'english']);

/** Potongan direkam sedikit bertumpuk agar tak ada kata terputus; kata kembar di sambungan dibuang. */
function sambungTeks(a, b) {
  if (!a || !b) return a || b || '';
  const ka = a.split(/(\s+)/), wa = ka.map(w => normKata(w).join('')).filter(Boolean).slice(-16), kb = b.split(/\s+/).filter(Boolean), wb = kb.map(w => normKata(w).join(''));
  // kata paling ujung boleh terpenggal ("jemb" / "jembatan"), tetapi harus benar-benar penggalan kata yang sama
  for (let n = Math.min(12, wa.length, wb.length); n >= 2; n--) {
    if (wa.slice(-n).join(' ') === wb.slice(0, n).join(' ')) { const sisa = kb.slice(n).join(' '); return sisa ? a + ' ' + sisa : a; }
    const u = wa[wa.length - 1];
    if (wa.length > n && wb.length > n && u.length >= 2 && !/\d/.test(u) && wb[n].startsWith(u) && wa.slice(-n - 1, -1).join(' ') === wb.slice(0, n).join(' ')) return a.replace(/\s*\S+\s*$/, '') + ' ' + kb.slice(n).join(' ');
  }
  return a + '\n\n' + b;
}
/** "Please try again in 7m12.5s" / header retry-after -> milidetik */
function lamaTunggu(header, teks) {
  const h = parseFloat(header); if (h > 0) return h * 1000;
  const m = /try again in\s+(?:(\d+)h)?\s*(?:(\d+)m(?!s))?\s*(?:([\d.]+)(ms|s))?/i.exec(teks || '');
  if (!m) return 0;
  return (+(m[1] || 0) * 3600 + +(m[2] || 0) * 60 + (m[4] === 'ms' ? +m[3] / 1000 : +(m[3] || 0))) * 1000;
}

/** Pendengar suara manusia: mengabaikan hening, dengung AC, dan ketukan. Masukan: audio 16 kHz. */
class Pendengar {
  constructor() { this.lantai = 0.003; this.sisa = new Float32Array(0); }
  dorong(x) { // -> daftar {pcm, suara}
    const a = new Float32Array(this.sisa.length + x.length); a.set(this.sisa); a.set(x, this.sisa.length);
    const N = 480, out = []; let o = 0;
    for (; o + N <= a.length; o += N) { const f = a.slice(o, o + N); out.push({ pcm: f, suara: this.nilai(f) }); }
    this.sisa = a.slice(o); return out;
  }
  nilai(f) {
    let e = 0; for (let i = 0; i < f.length; i++) e += f[i] * f[i];
    const rms = Math.sqrt(e / f.length);
    const ada = rms > Math.max(0.004, this.lantai * 2.5);
    this.lantai = rms < this.lantai ? this.lantai * 0.9 + rms * 0.1 : Math.min(0.02, Math.max(this.lantai, 1e-4) * 1.003);
    return ada ? this.bernada(f) : 0; // 0 = bukan suara, selain itu periode nadanya
  }
  bernada(f) { // ucapan punya nada 75-400 Hz; ketukan & desis tidak
    const M = f.length - 214; let best = 0, nada = 0, e0 = 0;
    for (let i = 0; i < M; i++) e0 += f[i] * f[i];
    for (let l = 40; l <= 213; l += 2) {
      let c = 0, e1 = 0; for (let i = 0; i < M; i++) { c += f[i] * f[i + l]; e1 += f[i + l] * f[i + l]; }
      const r = c / Math.sqrt(e0 * e1 + 1e-12); if (r > best) { best = r; nada = l; }
    }
    return best > 0.55 ? nada : 0;
  }
}
/** Mengumpulkan ucapan utuh (dipotong saat orang berhenti bicara, bukan di tengah kata). */
class PengumpulUcapan {
  constructor(kirim, target) { this.kirim = kirim; this.target = target; this.kosong(); this.pra = []; }
  kosong() { this.buf = []; this.suara = 0; this.diam = 0; this.nada = []; }
  frame(f) {
    if (!this.buf.length) {
      this.pra.push(f.pcm); if (this.pra.length > 10) this.pra.shift();
      if (f.suara) { this.buf = this.pra; this.pra = []; this.suara = 1; this.diam = 0; this.nada = [f.suara]; }
      return;
    }
    this.buf.push(f.pcm);
    if (f.suara) { this.suara++; this.diam = 0; this.nada.push(f.suara); } else this.diam++;
    const dtk = this.buf.length * 0.03, d = this.diam * 0.03;
    if (d >= 1.8 || (dtk >= this.target() && d >= 0.45) || dtk >= 20) this.tutup();
  }
  tutup() {
    const { buf, suara, diam, nada } = this; this.kosong();
    if (suara < 10) return; // kurang dari 0,3 detik suara manusia: bukan ucapan
    // ucapan naik-turun tiap suku kata; dengung mesin/kipas rata terus, dan nadanya tidak pernah berubah
    const tengah = [...nada].sort((x, y) => x - y)[nada.length >> 1];
    if (nada.filter(l => Math.abs(l - tengah) <= tengah * 0.05).length > 0.85 * nada.length) return;
    const keras = buf.map(p => { let e = 0; for (let i = 0; i < p.length; i++) e += p[i] * p[i]; return e; }).slice(10, buf.length - diam).sort((x, y) => x - y);
    if (keras.length > 20 && keras[Math.floor(keras.length * 0.85)] < 4 * keras[Math.floor(keras.length * 0.15)]) return;
    const pakai = buf.slice(0, buf.length - Math.max(0, diam - 10)), out = new Int16Array(pakai.length * 480);
    pakai.forEach((p, k) => { for (let i = 0; i < 480; i++) out[k * 480 + i] = Math.max(-1, Math.min(1, p[i])) * 32767; });
    this.kirim(out, suara * 0.03);
  }
}

// ---------- ZIP tanpa kompresi (cukup untuk .docx)
const CRC_T = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
function crc32(b) { let c = 0xFFFFFFFF; for (let i = 0; i < b.length; i++) c = CRC_T[(c ^ b[i]) & 255] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; }
function zipStore(files) {
  const enc = new TextEncoder(), now = new Date();
  const dt = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
  const tm = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
  const parts = [], cd = []; let off = 0;
  for (const [name, text] of files) {
    const nb = enc.encode(name), data = enc.encode(text), crc = crc32(data);
    const lh = new DataView(new ArrayBuffer(30));
    lh.setUint32(0, 0x04034b50, true); lh.setUint16(4, 20, true); lh.setUint16(6, 0x0800, true); lh.setUint16(8, 0, true);
    lh.setUint16(10, tm, true); lh.setUint16(12, dt, true); lh.setUint32(14, crc, true);
    lh.setUint32(18, data.length, true); lh.setUint32(22, data.length, true); lh.setUint16(26, nb.length, true); lh.setUint16(28, 0, true);
    parts.push(new Uint8Array(lh.buffer), nb, data);
    const ch = new DataView(new ArrayBuffer(46));
    ch.setUint32(0, 0x02014b50, true); ch.setUint16(4, 20, true); ch.setUint16(6, 20, true); ch.setUint16(8, 0x0800, true); ch.setUint16(10, 0, true);
    ch.setUint16(12, tm, true); ch.setUint16(14, dt, true); ch.setUint32(16, crc, true);
    ch.setUint32(20, data.length, true); ch.setUint32(24, data.length, true); ch.setUint16(28, nb.length, true);
    ch.setUint32(42, off, true);
    cd.push(new Uint8Array(ch.buffer), nb);
    off += 30 + nb.length + data.length;
  }
  const cdSize = cd.reduce((a, p) => a + p.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true); end.setUint16(8, files.length, true); end.setUint16(10, files.length, true);
  end.setUint32(12, cdSize, true); end.setUint32(16, off, true);
  const all = [...parts, ...cd, new Uint8Array(end.buffer)];
  const out = new Uint8Array(all.reduce((a, p) => a + p.length, 0)); let o = 0;
  for (const p of all) { out.set(p, o); o += p.length; }
  return out;
}

// ---------- DOCX (port dari docx.rs)
const xesc = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
function dRuns(text, boldAll, size) {
  let out = '';
  text.split('**').forEach((part, i) => {
    if (!part) return;
    const b = boldAll || i % 2 === 1 ? '<w:b/>' : '';
    const sz = size ? `<w:sz w:val="${size}"/>` : '';
    out += `<w:r><w:rPr>${b}${sz}</w:rPr><w:t xml:space="preserve">${xesc(part)}</w:t></w:r>`;
  });
  return out;
}
const dPara = (inner, ppr) => `<w:p><w:pPr>${ppr}</w:pPr>${inner}</w:p>`;
function dTable(rows) {
  const cols = Math.max(1, ...rows.map(r => r.length)), w = Math.floor(9638 / cols);
  const b = n => `<w:${n} w:val="single" w:sz="4" w:space="0" w:color="808080"/>`;
  let x = `<w:tbl><w:tblPr><w:tblW w:w="5000" w:type="pct"/><w:tblBorders>${['top', 'left', 'bottom', 'right', 'insideH', 'insideV'].map(b).join('')}</w:tblBorders></w:tblPr><w:tblGrid>`;
  x += `<w:gridCol w:w="${w}"/>`.repeat(cols) + '</w:tblGrid>';
  rows.forEach((r, i) => {
    x += '<w:tr>';
    for (let c = 0; c < cols; c++) {
      const shade = i === 0 ? '<w:shd w:val="clear" w:color="auto" w:fill="D9E2F3"/>' : '';
      x += `<w:tc><w:tcPr><w:tcW w:w="${w}" w:type="dxa"/>${shade}</w:tcPr>${dPara(dRuns(r[c] || '', i === 0, 20), '')}</w:tc>`;
    }
    x += '</w:tr>';
  });
  return x + '</w:tbl><w:p/>';
}
const isSep = cells => cells.every(c => c && /^[-:]+$/.test(c));
const rowCells = s => s.replace(/^\|+|\|+$/g, '').split('|').map(c => c.trim());
function markdownToDocx(md) {
  let body = ''; let tbl = [];
  for (const line of md.split('\n')) {
    const s = line.trim();
    if (s.startsWith('|')) { const cells = rowCells(s); if (isSep(cells)) continue; tbl.push(cells); continue; }
    if (tbl.length) { body += dTable(tbl); tbl = []; }
    if (!s) continue;
    let t;
    if (s.startsWith('# ')) body += dPara(dRuns(s.slice(2), true, 32), '<w:spacing w:after="200"/><w:jc w:val="center"/>');
    else if (s.startsWith('## ')) body += dPara(dRuns(s.slice(3), true, 26), '<w:keepNext/><w:spacing w:before="240" w:after="80"/>');
    else if (s.startsWith('- ') || s.startsWith('* ')) body += dPara(dRuns('• ' + s.slice(2), false, null), '<w:ind w:left="360" w:hanging="240"/>');
    else body += dPara(dRuns(s, false, null), '<w:spacing w:after="80"/>');
  }
  if (tbl.length) body += dTable(tbl);
  const ns = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"', hd = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
  const doc = `${hd}<w:document ${ns}><w:body>${body}<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1134" w:right="1134" w:bottom="1134" w:left="1134" w:header="708" w:footer="708" w:gutter="0"/></w:sectPr></w:body></w:document>`;
  const styles = `${hd}<w:styles ${ns}><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:cs="Calibri"/><w:sz w:val="22"/><w:lang w:val="id-ID"/></w:rPr></w:rPrDefault></w:docDefaults></w:styles>`;
  const ct = `${hd}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/></Types>`;
  const rels = `${hd}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`;
  const drels = `${hd}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`;
  return zipStore([['[Content_Types].xml', ct], ['_rels/.rels', rels], ['word/document.xml', doc], ['word/_rels/document.xml.rels', drels], ['word/styles.xml', styles]]);
}

// ---------- PDF (port dari pdf.rs)
const PW = 595.28, PH = 841.89, MG = 56.7;
function pdfText(s) {
  let o = '';
  for (const ch of s) {
    const cp = ch.codePointAt(0); let m;
    if (cp === 0x2018 || cp === 0x2019 || cp === 0x02BC) m = 0x27;
    else if (cp === 0x201C || cp === 0x201D) m = 0x22;
    else if (cp === 0x2013 || cp === 0x2014 || cp === 0x2022) m = 0x2D;
    else if (cp === 0x2026) m = 0x2E;
    else if (cp === 0x2265) m = 0x3E;
    else if (cp === 0x2264) m = 0x3C;
    else if (cp === 0xA0 || cp < 0x20) m = 0x20;
    else if (cp < 0x80) m = cp;
    else if (cp >= 0xA1 && cp <= 0xFF) m = cp;
    else m = 0x3F;
    if (m === 0x28 || m === 0x29 || m === 0x5C) o += '\\';
    o += String.fromCharCode(m);
  }
  return o;
}
function pWrap(text, size, avail, bold) {
  const maxc = Math.max(8, Math.floor(avail / (size * (bold ? 0.55 : 0.5))));
  const out = []; let cur = '';
  const cut = word => { const ch = Array.from(word); while (ch.length > maxc) out.push(ch.splice(0, maxc).join('')); return ch.join(''); };
  for (const word of text.split(/\s+/).filter(Boolean)) {
    const wl = Array.from(word).length;
    if (cur === '') cur = wl > maxc ? cut(word) : word;
    else if (Array.from(cur).length + 1 + wl <= maxc) cur += ' ' + word;
    else { out.push(cur); cur = wl > maxc ? cut(word) : word; }
  }
  if (cur !== '' || out.length === 0) out.push(cur);
  return out;
}
function pLayout(md) {
  const out = []; let tbl = [];
  const flush = () => {
    if (!tbl.length) return;
    tbl.forEach((r, i) => out.push({ size: 9, bold: i === 0, indent: 8, text: r.join('  |  ') }));
    out.push({ size: 6, bold: false, indent: 0, text: '' }); tbl = [];
  };
  for (const raw of md.split('\n')) {
    const s = raw.trim();
    if (s.startsWith('|')) { const cells = rowCells(s); if (isSep(cells)) continue; tbl.push(cells); continue; }
    flush();
    if (!s) { out.push({ size: 6, bold: false, indent: 0, text: '' }); continue; }
    if (s.startsWith('# ')) out.push({ size: 17, bold: true, indent: 0, text: s.slice(2) });
    else if (s.startsWith('## ')) out.push({ size: 12.5, bold: true, indent: 0, text: s.slice(3) });
    else if (s.startsWith('- ') || s.startsWith('* ')) out.push({ size: 10, bold: false, indent: 14, text: '- ' + s.slice(2) });
    else out.push({ size: 10, bold: false, indent: 0, text: s });
  }
  flush();
  return out;
}
function pPaginate(lines) {
  const avail = PW - 2 * MG, pages = []; let cur = '', y = PH - MG;
  for (const ln of lines) {
    const lh = ln.size * 1.4;
    for (const w of pWrap(ln.text, ln.size, avail - ln.indent, ln.bold)) {
      if (y - lh < MG) { pages.push(cur); cur = ''; y = PH - MG; }
      y -= lh;
      cur += `BT /${ln.bold ? 'F2' : 'F1'} ${ln.size.toFixed(1)} Tf 1 0 0 1 ${(MG + ln.indent).toFixed(2)} ${y.toFixed(2)} Tm (${pdfText(w)}) Tj ET\n`;
    }
  }
  if (cur !== '' || pages.length === 0) pages.push(cur);
  return pages;
}
function markdownToPdf(md) {
  const pages = pPaginate(pLayout(md)), n = pages.length, objs = [];
  objs.push('<< /Type /Catalog /Pages 2 0 R >>');
  objs.push(`<< /Type /Pages /Kids [ ${pages.map((_, p) => `${5 + 2 * p} 0 R`).join(' ')} ] /Count ${n} >>`);
  objs.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  objs.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>');
  pages.forEach((st, p) => {
    objs.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PW.toFixed(2)} ${PH.toFixed(2)}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${6 + 2 * p} 0 R >>`);
    objs.push(`<< /Length ${st.length} >>\nstream\n${st}\nendstream`);
  });
  let pdf = '%PDF-1.4\n%\xE2\xE3\xCF\xD3\n'; const off = [0];
  objs.forEach((o, i) => { off[i + 1] = pdf.length; pdf += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const xref = pdf.length;
  pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objs.length; i++) pdf += `${String(off[i]).padStart(10, '0')} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  const bytes = new Uint8Array(pdf.length);
  for (let i = 0; i < pdf.length; i++) bytes[i] = pdf.charCodeAt(i) & 255;
  return bytes;
}

const pure = { sttPrompt, cleanRepeats, buildPrompt, markdownToDocx, markdownToPdf, zipStore, crc32, segmenLolos, teksDariHasil, porsiAsing, ringkasUlang, sambungTeks, lamaTunggu, Pendengar, PengumpulUcapan };
if (typeof module !== 'undefined' && module.exports) module.exports = pure;
if (typeof window === 'undefined') return;

// =====================================================================  BAGIAN BROWSER
const ls = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { throw 'Penyimpanan browser penuh atau dimatikan.'; } },
  del(k) { try { localStorage.removeItem(k); } catch { /* abaikan */ } },
};
const nowS = () => Math.floor(Date.now() / 1000);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const J = (k, d) => { try { const v = JSON.parse(ls.get(k)); return v == null ? d : v; } catch { return d; } };

const L = {};
const emit = (n, payload) => (L[n] || []).forEach(f => { try { f({ payload }); } catch { /* abaikan */ } });
const progress = (pct, msg) => emit('progress', { pct, msg });

function download(name, data, type) {
  const a = document.createElement('a');
  a.href = data instanceof Blob ? URL.createObjectURL(data) : URL.createObjectURL(new Blob([data], { type }));
  a.download = name; a.style.display = 'none';
  document.body.appendChild(a); a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 5000);
}

// ---------- template
const tplCache = {};
async function getTemplate(id) {
  if (!TEMPLATES.some(t => t.id === id)) id = 'umum';
  if (tplCache[id]) return tplCache[id];
  const get = async p => { const r = await fetch(p); if (!r.ok) throw new Error(p); return r.text(); };
  try {
    const [prompt, glossary] = await Promise.all([get(`resources/templates/${id}.txt`), get(`resources/glosarium/${id}.txt`)]);
    return (tplCache[id] = { prompt, glossary });
  } catch { return { prompt: FALLBACK_PROMPT, glossary: '' }; }
}

// ---------- pengaturan & API key
const DEF = { engine: 'cloud', stt_provider: 'groq', stt_model: 'whisper-large-v3', llm_provider: 'gemini', llm_model: 'gemini-flash-latest', local_model: 'turbo', template: 'umum', glossary: '', prompt: '', language: 'id', paket: 'gratis' };
async function getSettings() {
  const s = Object.assign({}, DEF, J('nsp_settings', {}));
  s.engine = 'cloud';
  if (!s.glossary || !s.prompt) { const t = await getTemplate(s.template); if (!s.glossary) s.glossary = t.glossary; if (!s.prompt) s.prompt = t.prompt; }
  return s;
}
const getKey = p => { const k = ls.get('nsp_key_' + p); return k && k.trim() ? k : null; };

// ---------- lisensi
function licLoad() {
  const l = J('nsp_lic', {}); let dirty = false;
  if (!l.first_run) { l.first_run = nowS(); dirty = true; }
  if (!l.machine) { l.machine = Array.from(crypto.getRandomValues(new Uint8Array(8))).map(b => b.toString(16).padStart(2, '0')).join('').toUpperCase(); dirty = true; }
  if (l.key == null) { l.key = ''; dirty = true; }
  if (dirty) ls.set('nsp_lic', JSON.stringify(l));
  return l;
}
const b64u = s => { s = s.replace(/-/g, '+').replace(/_/g, '/'); while (s.length % 4) s += '='; return Uint8Array.from(atob(s), c => c.charCodeAt(0)); };
async function verifyKey(key, machine) {
  if (PUBKEY.length !== 32) throw 'Lisensi tidak aktif di versi web.';
  const p = key.trim().split('.');
  if (p.length !== 3 || p[0] !== 'NSP1') throw 'Format kode lisensi tidak valid.';
  let msg, sig; try { msg = b64u(p[1]); sig = b64u(p[2]); } catch { throw 'Kode lisensi rusak.'; }
  let ok = false;
  try {
    const pk = await crypto.subtle.importKey('raw', new Uint8Array(PUBKEY), { name: 'Ed25519' }, false, ['verify']);
    ok = await crypto.subtle.verify({ name: 'Ed25519' }, pk, sig, msg);
  } catch { throw 'Browser ini belum mendukung verifikasi lisensi. Perbarui browser Anda.'; }
  if (!ok) throw 'Tanda tangan lisensi tidak cocok.';
  let pl; try { pl = JSON.parse(new TextDecoder().decode(msg)); } catch { throw 'Isi lisensi rusak.'; }
  if (pl.machine && pl.machine !== machine) throw 'Lisensi ini untuk perangkat lain.';
  if (pl.exp && pl.exp < nowS()) throw 'Lisensi sudah kedaluwarsa.';
  return pl;
}
async function licStatus() {
  const l = licLoad();
  const left = Math.max(0, Math.trunc(((l.first_run + TRIAL_DAYS * 86400) - nowS() + 86399) / 86400));
  if (PUBKEY.length !== 32) return { web: true, licensed: true, name: '', plan: 'web', exp: 0, trial_days_left: TRIAL_DAYS, machine: l.machine };
  try { const p = await verifyKey(l.key, l.machine); return { licensed: true, name: p.name, plan: p.plan, exp: p.exp, jam: p.jam || 0, trial_days_left: left, machine: l.machine }; }
  catch { return { licensed: false, name: '', plan: '', exp: 0, trial_days_left: left, machine: l.machine }; }
}
async function ensureLic() {
  const s = await licStatus();
  if (!(s.licensed || s.trial_days_left > 0)) throw 'Masa percobaan habis. Masukkan kode lisensi di Pengaturan > Lisensi.';
}

// ---------- gudang data (IndexedDB): rekaman & riwayat aman walau halaman tertutup
const TOKO = ['sesi', 'potongan', 'audio', 'rapat'];
let dbJanji = null;
const MEM = Object.fromEntries(TOKO.map(t => [t, new Map()])); // cadangan bila browser menolak IndexedDB
function bukaDb() {
  return dbJanji || (dbJanji = new Promise(ok => {
    try {
      const q = indexedDB.open('nsp', 1);
      q.onupgradeneeded = () => TOKO.forEach(t => q.result.createObjectStore(t, { keyPath: 'k' }));
      q.onsuccess = () => { q.result.onversionchange = () => q.result.close(); ok(q.result); };
      q.onerror = () => ok(null);
    } catch { ok(null); }
  }));
}
async function dbDo(toko, tulis, fn) {
  const db = await bukaDb(); if (!db) return undefined;
  return new Promise((ok, no) => {
    const tx = db.transaction(toko, tulis ? 'readwrite' : 'readonly'), q = fn(tx.objectStore(toko));
    tx.oncomplete = () => ok(q && q.result); tx.onerror = tx.onabort = () => no(tx.error || new Error('Penyimpanan gagal'));
  });
}
const rentang = a => (a ? IDBKeyRange.bound(a, a + '\uffff') : undefined);
const db = {
  async put(t, v) { if (!await bukaDb()) { MEM[t].set(v.k, v); return; } await dbDo(t, true, s => s.put(v)); },
  async get(t, k) { if (!await bukaDb()) return MEM[t].get(k); return dbDo(t, false, s => s.get(k)); },
  async all(t, awalan) { if (!await bukaDb()) return [...MEM[t].values()].filter(v => !awalan || v.k.startsWith(awalan)).sort((a, b) => (a.k < b.k ? -1 : 1)); return dbDo(t, false, s => s.getAll(rentang(awalan))); },
  async keys(t, awalan) { if (!await bukaDb()) return [...MEM[t].keys()].filter(k => !awalan || k.startsWith(awalan)); return dbDo(t, false, s => s.getAllKeys(rentang(awalan))); },
  async del(t, k) { if (!await bukaDb()) { MEM[t].delete(k); return; } await dbDo(t, true, s => s.delete(k)); },
  async delAwalan(t, a) { if (!await bukaDb()) { for (const k of [...MEM[t].keys()]) if (k.startsWith(a)) MEM[t].delete(k); return; } await dbDo(t, true, s => s.delete(rentang(a))); },
};
const kunci = (nama, opsi, fn) => (navigator.locks ? navigator.locks.request(nama, opsi, fn) : fn({}));

// ---------- paket Pro: suara dikirim lewat server pemilik aplikasi, pengguna tidak perlu API key
let proHabis = false;
async function kodePro() {
  if (!SERVER_PRO || proHabis) return null;
  const l = licLoad(); if (!l.key) return null;
  try { const p = await verifyKey(l.key, l.machine); return p.jam > 0 ? l.key : null; } catch { return null; }
}
async function kePro(jalur, kode, opsi) {
  let r, d;
  try { r = await fetch(SERVER_PRO + jalur, Object.assign({}, opsi, { headers: Object.assign({ Authorization: 'Bearer ' + kode }, opsi && opsi.headers) })); d = await r.json(); }
  catch (e) { throw { jenis: 'jaringan', pesan: e && e.name === 'AbortError' ? 'waktu habis' : 'koneksi internet terputus' }; }
  if (r.ok) return d;
  if (d.kode === 'habis' && jalur !== '/notulen' && !/jenis=live/.test(jalur)) proHabis = true;
  throw { jenis: { kuota: 'kuota', habis: 'habis', lisensi: 'atur', tolak: 'tolak' }[d.kode] || 'server', pesan: d.pesan || 'server Pro bermasalah', tunggu: (d.tunggu || 0) * 1000 };
}
const audioPro = (blob, kode, s, live, signal) => kePro(`/audio?jenis=${live ? 'live' : 'utama'}&bahasa=${s.language || 'id'}`, kode, { method: 'POST', body: blob, signal, headers: { 'Content-Type': blob.type || 'audio/webm', 'X-Istilah': encodeURIComponent(live ? '' : sttPrompt(s.glossary)) } });
/** Kunci untuk transkrip: 'pro' bila paket Pro aktif, selain itu API key milik pengguna. */
const kunciStt = async s => ((await kodePro()) ? 'pro' : getKey(s.stt_provider));
async function buatNotulen(set, prompt) {
  const kode = await kodePro();
  if (kode) { try { return (await kePro('/notulen', kode, { method: 'POST', body: prompt, headers: { 'Content-Type': 'text/plain' } })).teks; } catch (e) { if (!getKey(set.llm_provider)) throw `${e.pesan}${e.jenis === 'jaringan' ? ' (Gagal terhubung)' : e.jenis === 'server' || e.jenis === 'kuota' ? ' (503)' : ''}`; } }
  const key = getKey(set.llm_provider); if (!key) throw `API key ${set.llm_provider} belum diisi (Pengaturan).`;
  return chat(set.llm_provider, set.llm_model, key, prompt);
}

// ---------- file & perekaman
const FILES = new Map();
const regFile = (f, name) => { const tok = (name || f.name).replace(/[\\/]/g, '_'); FILES.set(tok, { file: f }); return tok; };
let rec = null, busy = false, cancelFlag = false, curCtl = null;
const IRIS_MS = 30000;    // rekaman disimpan ke perangkat tiap 30 detik
const TUMPUK_MS = 1500;   // potongan bertumpuk 1,5 detik agar tak ada kata terputus
const AUDIO_DISIMPAN = 3; // audio rapat terakhir yang tetap disimpan untuk diunduh
const RAM = new Map();    // potongan yang gagal ditulis karena memori perangkat penuh

function pickFile() {
  return new Promise(resolve => {
    const i = document.createElement('input'); i.type = 'file';
    i.accept = 'audio/*,video/*,.mp3,.m4a,.mp4,.wav,.flac,.ogg,.mkv,.aac,.webm';
    i.onchange = () => resolve(i.files && i.files[0] ? regFile(i.files[0]) : null);
    i.addEventListener('cancel', () => resolve(null));
    i.click();
  });
}
window.addEventListener('dragover', e => e.preventDefault());

// ---------- aliran audio mentah (tetap jalan saat jendela tertutup aplikasi lain, tidak bergantung pada timer browser)
const WORKLET = `registerProcessor('nsp-aliran',class extends AudioWorkletProcessor{constructor(){super();this.b=new Float32Array(4096);this.n=0}
process(i){const c=i[0]&&i[0][0];if(c){for(let k=0;k<c.length;k++){this.b[this.n++]=c[k];if(this.n===4096){this.port.postMessage(this.b.slice());this.n=0}}}return true}})`;
async function bukaAliran(stream, terima) {
  const AC = window.AudioContext || window.webkitAudioContext; if (!AC) return null;
  const ctx = new AC(), src = ctx.createMediaStreamSource(stream), bisu = ctx.createGain(); bisu.gain.value = 0;
  const langkah = ctx.sampleRate / RATE; let pos = 0;
  const olah = x => { // turunkan ke 16 kHz dengan rata-rata
    const out = []; let p = pos;
    for (; p + langkah <= x.length; p += langkah) { const a = Math.floor(p), b = Math.max(a + 1, Math.floor(p + langkah)); let s = 0; for (let i = a; i < b; i++) s += x[i]; out.push(s / (b - a)); }
    pos = Math.max(0, p - x.length); terima(Float32Array.from(out));
  };
  let node;
  try {
    const url = URL.createObjectURL(new Blob([WORKLET], { type: 'text/javascript' }));
    await ctx.audioWorklet.addModule(url); URL.revokeObjectURL(url);
    node = new AudioWorkletNode(ctx, 'nsp-aliran', { channelCount: 1, channelCountMode: 'explicit' }); node.port.onmessage = e => olah(e.data);
  } catch { node = ctx.createScriptProcessor(4096, 1, 1); node.onaudioprocess = e => olah(e.inputBuffer.getChannelData(0).slice()); }
  src.connect(node); node.connect(bisu); bisu.connect(ctx.destination);
  if (ctx.state === 'suspended') ctx.resume().catch(() => { });
  return { tutup() { try { node.disconnect(); src.disconnect(); ctx.close(); } catch { /* abaikan */ } } };
}

// ---------- satu pintu pengiriman suara ke penyedia
async function kirimStt(blob, nama, o) {
  const whisper = /whisper/i.test(o.model), fd = new FormData();
  fd.append('file', blob, nama); fd.append('model', o.model);
  if (o.bahasa && o.bahasa !== 'auto') fd.append('language', o.bahasa);
  fd.append('response_format', whisper ? 'verbose_json' : 'json'); fd.append('temperature', '0'); if (o.prompt) fd.append('prompt', o.prompt);
  let r, teks;
  try {
    r = await fetch(`${o.base}/audio/transcriptions`, { method: 'POST', headers: { Authorization: 'Bearer ' + o.key }, body: fd, signal: o.signal });
    teks = await r.text();
  } catch (e) { throw { jenis: 'jaringan', pesan: e && e.name === 'AbortError' ? 'waktu habis' : 'koneksi internet terputus' }; }
  if (r.ok) { try { return JSON.parse(teks); } catch { return { text: teks }; } }
  let pesan = teks.slice(0, 300); try { pesan = JSON.parse(teks).error.message || pesan; } catch { /* abaikan */ }
  if (r.status === 429) throw { jenis: 'kuota', tunggu: lamaTunggu(r.headers.get('retry-after'), pesan), pesan };
  if (r.status === 401 || r.status === 403) throw { jenis: 'atur', pesan: 'API key ditolak. Periksa API key di Pengaturan.' };
  if (r.status === 404 || (r.status === 400 && /model/i.test(pesan))) throw { jenis: 'atur', pesan: `Model "${o.model}" tidak tersedia. Periksa di Pengaturan.` };
  if (r.status >= 500 || r.status === 408) throw { jenis: 'server', pesan: `server sibuk (${r.status})` };
  throw { jenis: 'tolak', pesan: `${r.status}: ${pesan}` };
}
// Jatah gratis Groq dihitung per model: bila satu habis, pindah ke model Whisper satunya.
const penuhSampai = {};
async function kirimPotongan(blob, nama, s, key, signal) {
  const kode = await kodePro();
  if (kode) {
    try { return teksDariHasil(await audioPro(blob, kode, s, false, signal), false); }
    catch (e) { if (!e || e.jenis !== 'habis') throw e; key = getKey(s.stt_provider); if (!key) throw { jenis: 'atur', pesan: e.pesan + ' Rekaman aman. Tambah jam Pro, atau isi API key Groq sendiri di Pengaturan.' }; }
  } else if (key === 'pro') key = getKey(s.stt_provider);
  const semua = s.stt_provider === 'groq' ? [...new Set([s.stt_model, 'whisper-large-v3', 'whisper-large-v3-turbo'])] : [s.stt_model];
  for (const model of semua) {
    if ((penuhSampai[model] || 0) > Date.now()) continue;
    try { return await kirimModel(blob, nama, s, key, signal, model); }
    catch (e) { if (!e || e.jenis !== 'kuota') throw e; penuhSampai[model] = Date.now() + Math.max(5000, (e.tunggu || 60000) + 1000); }
  }
  throw { jenis: 'kuota', tunggu: Math.min(...semua.map(m => penuhSampai[m] || 0)) - Date.now(), pesan: 'jatah penuh' };
}
async function kirimModel(blob, nama, s, key, signal, model) {
  const o = { base: PROVIDER_BASE[s.stt_provider] || PROVIDER_BASE.groq, key, model, bahasa: s.language, prompt: sttPrompt(s.glossary), signal };
  let d = await kirimStt(blob, nama, o);
  if (o.bahasa === 'auto' && d.language && !BAHASA_WAJAR.has(String(d.language).toLowerCase())) d = await kirimStt(blob, nama, Object.assign({}, o, { bahasa: 'id' }));
  return teksDariHasil(d, false);
}

// ---------- transkrip langsung: dikirim per ucapan utuh, hanya saat ada orang bicara
let live = null;
const LIVE_MODEL_GROQ = 'whisper-large-v3-turbo'; // model terpisah dari transkrip utama
let liveTahan = 0; // transkrip langsung mengalah sampai waktu ini
function stopLiveStreamer() { const l = live; live = null; if (l && l.ctl) l.ctl.abort(); }
function setLiveStreamer(on) { if (!on) stopLiveStreamer(); else if (rec && !live) startLiveStreamer(); }
function startLiveStreamer() {
  stopLiveStreamer();
  const l = live = { antre: [], jalan: false, jumlah: 0, ctl: null };
  l.kumpul = new PengumpulUcapan((pcm, suara) => { l.antre.push({ pcm, suara }); if (l.antre.length > 3) l.antre.shift(); putar(); }, () => (l.jumlah < 500 ? 6 : 11));
  const putar = async () => {
    if (l.jalan) return; l.jalan = true;
    try {
      while (live === l && l.antre.length) {
        const u = l.antre.shift(); if (Date.now() < liveTahan) continue;
        const s = await getSettings(), kode = await kodePro(), key = getKey(s.stt_provider); if (!kode && (!key || (s.stt_provider === 'groq' && s.paket !== 'bayar'))) { l.antre = []; break; } // paket gratis: jatah disimpan untuk transkrip utama
        const ctl = l.ctl = new AbortController(), to = setTimeout(() => ctl.abort(), 15000);
        try {
          l.jumlah++;
          const d = kode ? await audioPro(wavBlob(u.pcm), kode, s, true, ctl.signal) : await kirimStt(wavBlob(u.pcm), 'ucapan.wav', { base: PROVIDER_BASE[s.stt_provider] || PROVIDER_BASE.groq, key, model: s.stt_provider === 'groq' ? LIVE_MODEL_GROQ : s.stt_model, bahasa: s.language, signal: ctl.signal });
          if (s.language === 'auto' && d.language && !BAHASA_WAJAR.has(String(d.language).toLowerCase())) continue;
          const t = teksDariHasil(d, true);
          if (t && live === l) emit('live_chunk', { text: t, time: Date.now() });
        } catch (e) {
          if (e && e.jenis === 'kuota') { liveTahan = Date.now() + Math.max(30000, e.tunggu || 60000); emit('live_info', { msg: `Transkrip langsung istirahat sampai ${jam(liveTahan)} (jatah penuh). Rekaman tetap berjalan.` }); }
          else if (e && (e.jenis === 'atur' || e.jenis === 'habis')) emit('live_info', { msg: e.pesan });
        } finally { clearTimeout(to); }
      }
    } finally { l.jalan = false; }
  };
}

// ---------- perekaman
const jam = ms => new Date(ms).toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' }) + (new Date(ms).toDateString() === new Date().toDateString() ? '' : ' besok');
async function ambilSuara(system) {
  if (!system) {
    try { const s = await navigator.mediaDevices.getUserMedia({ audio: true }); return { stream: s, tracks: s.getTracks() }; }
    catch (e) { throw e && e.name === 'NotFoundError' ? 'Mikrofon tidak ditemukan.' : 'Izin mikrofon ditolak. Izinkan mikrofon untuk situs ini di pengaturan browser.'; }
  }
  if (!navigator.mediaDevices.getDisplayMedia) throw 'Browser ini tidak mendukung perekaman layar/audio sistem. Gunakan Google Chrome atau Microsoft Edge di Laptop/PC.';
  let layar;
  try { layar = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true }); } catch { throw 'Perekaman rapat online dibatalkan atau izin tidak diberikan.'; }
  const at = layar.getAudioTracks(), tracks = layar.getTracks();
  if (!at.length) { tracks.forEach(t => t.stop()); throw 'Audio sistem tidak terdeteksi! Saat jendela pop-up muncul, pastikan Anda MENCENTANG kotak "Bagikan audio sistem" (Share system audio).'; }
  let stream = new MediaStream(at), ctx = null;
  try { // campurkan mikrofon agar suara Anda ikut terekam
    const mic = await navigator.mediaDevices.getUserMedia({ audio: true }); tracks.push(...mic.getTracks());
    ctx = new (window.AudioContext || window.webkitAudioContext)();
    const tujuan = ctx.createMediaStreamDestination();
    ctx.createMediaStreamSource(stream).connect(tujuan); ctx.createMediaStreamSource(mic).connect(tujuan); stream = tujuan.stream;
  } catch { /* mikrofon tidak diizinkan: rekam audio sistem saja */ }
  return { stream, tracks, ctx, layarTrack: at[0] };
}
async function simpanAman(toko, v) {
  try { await db.put(toko, v); return true; }
  catch { await bersihkanAudio(1).catch(() => { }); try { await db.put(toko, v); return true; } catch { return false; } }
}
async function startRecording(system, liveEnabled = true, meta = {}) {
  await ensureLic();
  if (rec) throw 'Perekaman sudah berjalan.';
  if (!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia && window.MediaRecorder)) throw 'Browser ini tidak mendukung perekaman. Pakai Chrome/Safari terbaru, atau pilih file audio.';
  const sumber = await ambilSuara(system);
  if (rec) { sumber.tracks.forEach(t => t.stop()); throw 'Perekaman sudah berjalan.'; }
  const mime = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus'].find(m => MediaRecorder.isTypeSupported(m)) || '';
  const id = String(Date.now()), ext = /mp4/.test(mime) ? 'mp4' : /ogg/.test(mime) ? 'ogg' : 'webm';
  const r = rec = { id, sumber, mime, ext, n: 0, paused: false, aktifMs: 0, t0: Date.now(), kini: null, lama: [], tunggu: new Set(), wl: null, na: 0, meta };
  r.sesi = { k: id, id, mulai: Date.now(), selesai: null, ext, mime, meta, status: 'rekam', tersimpan: false };
  await simpanAman('sesi', r.sesi);
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => { });
  r.lepas = null; kunci('nsp-rekam-' + id, {}, () => new Promise(res => { r.lepas = res; })); // penanda: sesi ini masih direkam
  const opsi = Object.assign(mime ? { mimeType: mime } : {}, { audioBitsPerSecond: 32000 });

  r.waktuAktif = () => r.aktifMs + (r.paused ? 0 : Date.now() - r.t0);
  r.potongBaru = () => {
    const i = r.n++, isi = [], p = { k: `${id}/${String(i).padStart(5, '0')}`, sid: id, i, mulai: r.waktuAktif(), status: 'rekam', blob: null, teks: '' };
    const mr = new MediaRecorder(sumber.stream, opsi), o = { mr, p, dengar: 0, suara: 0, puncak: 0, stopPada: 0, antre: Promise.resolve() };
    const simpan = akhir => {
      const v = Object.assign({}, p, { blob: new Blob(isi, { type: mr.mimeType || mime }), sampai: r.waktuAktif() });
      if (akhir) { // hampir pasti hening: tak perlu dikirim (tidak ada yang bisa ditebak-tebak)
        v.status = o.dengar > 5 && o.suara < 0.6 && o.puncak < 0.01 ? 'senyap' : 'tunggu'; if (v.status === 'senyap') v.blob = null;
      }
      return (o.antre = o.antre.then(async () => { if (!await simpanAman('potongan', v)) { RAM.set(v.k, v); emit('peringatan', { msg: 'Memori perangkat penuh. Rekaman tetap diproses, tetapi jangan tutup halaman ini.' }); } }));
    };
    mr.ondataavailable = e => { if (e.data && e.data.size) { isi.push(e.data); if (mr.state !== 'inactive') simpan(false); } };
    const habis = new Promise(ok => { mr.onstop = async () => { if (isi.length) await simpan(true); r.tunggu.delete(habis); ok(); pompa(); }; });
    r.tunggu.add(habis); mr.start(IRIS_MS); if (r.paused) mr.pause(); r.kini = o;
  };
  r.detak = () => { // dipanggil oleh aliran audio (dan timer sebagai cadangan)
    if (rec !== r || r.paused) return;
    const w = r.waktuAktif();
    if (w - r.kini.p.mulai >= CHUNK_SEC * 1000) { const l = r.kini; l.stopPada = w + TUMPUK_MS; r.lama.push(l); r.potongBaru(); }
    r.lama = r.lama.filter(l => { if (w < l.stopPada) return true; try { l.mr.stop(); } catch { /* abaikan */ } return false; });
  };
  // perekam utuh: satu file audio lengkap untuk diunduh
  r.utuh = new MediaRecorder(sumber.stream, opsi);
  r.utuh.ondataavailable = e => { if (e.data && e.data.size) { const t = simpanAman('audio', { k: `${id}/${String(r.na++).padStart(6, '0')}`, blob: e.data }); r.tunggu.add(t); t.finally(() => r.tunggu.delete(t)); } };
  r.potongBaru(); r.utuh.start(IRIS_MS);
  r.timer = setInterval(r.detak, 1000);
  const telinga = new Pendengar();
  bukaAliran(sumber.stream, x => {
    if (rec !== r || r.paused) return;
    for (const f of telinga.dorong(x)) {
      let m = 0; for (let i = 0; i < f.pcm.length; i += 4) m += f.pcm[i] * f.pcm[i]; m = Math.sqrt(m / (f.pcm.length / 4));
      const k = r.kini; k.dengar += 0.03; if (f.suara) k.suara += 0.03; if (m > k.puncak) k.puncak = m;
      if (live) live.kumpul.frame(f);
    }
    r.detak();
  }).then(a => { if (rec === r) r.aliran = a; else if (a) a.tutup(); }).catch(() => { });
  if (liveEnabled !== false) startLiveStreamer();
  if (sumber.layarTrack) sumber.layarTrack.addEventListener('ended', () => { if (rec === r) emit('berbagi_berhenti', {}); });
  layarNyala();
  bersihkanAudio(AUDIO_DISIMPAN).catch(() => { });
  pompa();
  return id;
}
async function layarNyala() { const r = rec; try { if (r && navigator.wakeLock && document.visibilityState === 'visible') r.wl = await navigator.wakeLock.request('screen'); } catch { /* abaikan */ } }
document.addEventListener('visibilitychange', layarNyala);
const semuaPerekam = r => [r.kini, ...r.lama].map(o => o.mr).concat(r.utuh);
async function pauseRecording() {
  const r = rec; if (!r) throw 'Tidak sedang merekam.'; if (r.paused) return;
  r.aktifMs = r.waktuAktif(); r.paused = true; if (live) live.kumpul.tutup();
  semuaPerekam(r).forEach(m => { if (m.state === 'recording') m.pause(); });
}
async function resumeRecording() {
  const r = rec; if (!r) throw 'Tidak sedang merekam.'; if (!r.paused) return;
  r.t0 = Date.now(); r.paused = false;
  semuaPerekam(r).forEach(m => { if (m.state === 'paused') m.resume(); });
}
async function stopRecording() {
  const r = rec; if (!r) throw 'Tidak sedang merekam.';
  r.aktifMs = r.waktuAktif(); r.paused = true; rec = null; clearInterval(r.timer); stopLiveStreamer();
  const utuhHabis = new Promise(ok => { r.utuh.onstop = ok; });
  semuaPerekam(r).forEach(m => { try { if (m.state !== 'inactive') m.stop(); } catch { /* abaikan */ } });
  await Promise.race([utuhHabis, sleep(5000)]); await Promise.all([...r.tunggu]);
  if (r.aliran) r.aliran.tutup(); if (r.sumber.ctx) r.sumber.ctx.close().catch(() => { });
  r.sumber.tracks.forEach(t => { try { t.stop(); } catch { /* abaikan */ } });
  try { if (r.wl) r.wl.release(); } catch { /* abaikan */ }
  const s = await db.get('sesi', r.id) || r.sesi;
  s.selesai = Date.now(); s.durasi = r.aktifMs; s.status = 'proses'; await simpanAman('sesi', s);
  if (r.lepas) r.lepas();
  pompa();
  return r.id;
}
async function unduhSesi(id) {
  const s = await db.get('sesi', id), a = await db.all('audio', id + '/');
  if (!s || !a.length) throw 'Audio rapat ini sudah tidak tersimpan.';
  const d = new Date(s.mulai), p = n => String(n).padStart(2, '0');
  download(`rapat_${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}-${p(d.getMinutes())}.${s.ext}`, new Blob(a.map(x => x.blob), { type: 'audio/' + s.ext }));
}
function downloadAudio(path) {
  const f = FILES.get(path); if (!f) throw 'File audio tidak ditemukan.';
  download(f.file.name || path, f.file, f.file.type || 'audio/wav');
}
async function bersihkanAudio(sisakan) { // hanya audio rapat yang sudah tuntas; teks tidak pernah dihapus
  const tuntas = (await db.all('sesi')).filter(s => s.status === 'selesai').sort((a, b) => b.mulai - a.mulai);
  for (const s of tuntas.slice(sisakan)) await db.delAwalan('audio', s.id + '/');
}

// ---------- antrean otomatis: satu per satu, menunggu kuota/internet, lanjut sendiri setelah halaman dibuka lagi
let bangunkan = null, pompaJalan = false, pompaLagi = false, terakhir = null;
const tidurPompa = ms => new Promise(ok => { const t = setTimeout(ok, ms); bangunkan = () => { clearTimeout(t); ok(); }; }).finally(() => { bangunkan = null; });
const bangun = () => { if (bangunkan) bangunkan(); else pompa(); };
window.addEventListener('online', bangun);
async function kabari(sid, info) {
  const s = await db.get('sesi', sid); if (!s) return;
  const ps = await potonganSesi(sid), jadi = ps.filter(p => p.status === 'ok' || p.status === 'senyap').length;
  terakhir = Object.assign({ id: sid, status: s.status, total: ps.length, jadi, gagal: ps.filter(p => p.status === 'gagal').length, merekam: s.status === 'rekam', msg: '', galatNotulen: s.galatNotulen || '' }, info);
  emit('sesi', terakhir);
}
async function potonganSesi(sid) { const m = new Map((await db.all('potongan', sid + '/')).map(p => [p.k, p])); for (const [k, p] of RAM) if (p.sid === sid) m.set(k, p); return [...m.values()].sort((a, b) => a.i - b.i); }
async function simpanPotongan(p) { if (RAM.has(p.k)) RAM.set(p.k, p); else await db.put('potongan', p); }
const menit = ms => { const m = Math.round(ms / 60000); return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`; };
function gabung(ps) {
  let t = '';
  for (const p of ps) {
    if (p.status === 'gagal') t += (t ? '\n\n' : '') + `[Bagian menit ${menit(p.mulai)}–${menit(p.sampai || p.mulai)} gagal ditranskrip]`;
    else if (p.status === 'ok' && p.teks) t = sambungTeks(t, p.teks);
  }
  return cleanRepeats(t).trim();
}
async function pompa() {
  if (pompaJalan) { pompaLagi = true; return; }
  pompaJalan = true;
  try { do { pompaLagi = false; await kunci('nsp-antrean', {}, kerjakan); } while (pompaLagi); }
  catch (e) { emit('peringatan', { msg: 'Antrean berhenti: ' + ((e && e.message) || e) }); }
  finally { pompaJalan = false; }
}
async function kerjakan() {
  let mundur = 0;
  for (;;) {
    let tugas = null, tuntas = null;
    for (const s of (await db.all('sesi')).filter(x => x.status !== 'selesai')) {
      const ps = await potonganSesi(s.id), p = ps.find(x => x.status === 'tunggu');
      if (p) { tugas = p; break; }
      if (s.selesai && !ps.some(x => x.status === 'rekam')) { tuntas = { s, ps }; break; }
      await kabari(s.id);
    }
    if (tuntas) { await tuntaskan(tuntas.s, tuntas.ps); continue; }
    if (!tugas) return;
    const s = await getSettings(), key = await kunciStt(s), sid = tugas.sid;
    if (!key) { await kabari(sid, { masalah: true, msg: proHabis ? 'Jam paket Pro sudah habis. Rekaman aman. Tambah jam Pro, atau isi API key Groq sendiri di Pengaturan.' : `API key ${s.stt_provider} belum diisi. Rekaman aman; isi di Pengaturan, proses lanjut sendiri.` }); await tidurPompa(60000); continue; }
    await kabari(sid, { msg: `Mengubah bagian ${tugas.i + 1} menjadi teks…` });
    const ctl = new AbortController(), to = setTimeout(() => ctl.abort(), 300000);
    try {
      tugas.teks = await kirimPotongan(tugas.blob, `rapat_${tugas.i + 1}.${/mp4/.test(tugas.blob.type) ? 'mp4' : /ogg/.test(tugas.blob.type) ? 'ogg' : 'webm'}`, s, key, ctl.signal);
      tugas.status = 'ok'; tugas.blob = null; await simpanPotongan(tugas); mundur = 0;
      emit('sesi_teks', { id: sid, teks: gabung(await potonganSesi(sid)) }); await kabari(sid);
    } catch (e) {
      if (!e || !e.jenis) throw e;
      mundur++;
      if (e.jenis === 'kuota') {
        const pulih = Math.max(3000, e.tunggu || 60000), t = Math.min(30 * 60000, pulih); liveTahan = Date.now() + t + 60000; // transkrip langsung mengalah
        await kabari(sid, { menunggu: true, msg: `Jatah gratis penuh. Lanjut sendiri sekitar pukul ${jam(Date.now() + pulih)}. Rekaman aman.` }); await tidurPompa(t);
      } else if (e.jenis === 'jaringan') { await kabari(sid, { menunggu: true, msg: 'Internet terputus. Rekaman aman; proses lanjut sendiri saat tersambung.' }); await tidurPompa(Math.min(120000, 10000 * mundur)); }
      else if (e.jenis === 'atur') { await kabari(sid, { masalah: true, msg: e.pesan }); await tidurPompa(10 * 60000); }
      else {
        tugas.coba = (tugas.coba || 0) + 1; tugas.pesan = e.pesan;
        if (tugas.coba >= (e.jenis === 'server' ? 8 : 2)) tugas.status = 'gagal';
        await simpanPotongan(tugas);
        if (tugas.status !== 'gagal') { await kabari(sid, { menunggu: true, msg: `Dicoba lagi: ${e.pesan}` }); await tidurPompa(Math.min(120000, 5000 * mundur)); }
      }
    } finally { clearTimeout(to); }
  }
}
const judulBawaan = ms => 'Rapat ' + new Date(ms).toLocaleString('id-ID', { day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit' });
async function tuntaskan(s, ps) {
  const teks = gabung(ps), gagal = ps.filter(p => p.status === 'gagal').length;
  if (!teks) { s.status = 'selesai'; s.galatNotulen = 'Tidak ada ucapan yang terdengar di rekaman ini.'; await db.put('sesi', s); await db.delAwalan('potongan', s.id + '/'); return kabari(s.id, { kosong: true }); }
  if (!s.tersimpan) {
    const lama = await db.get('rapat', s.id);
    await db.put('rapat', { k: s.id, id: s.id, title: (s.meta && s.meta.Judul || '').trim() || judulBawaan(s.mulai), created: Math.floor(s.mulai / 1000), transcript: teks, notes: '', meta: s.meta || (lama && lama.meta) || {} });
    s.tersimpan = true; s.status = 'notulen'; await db.put('sesi', s);
    emit('sesi_teks', { id: s.id, teks, lengkap: true });
  }
  let galat = '';
  for (let n = 1; n <= 6; n++) {
    await kabari(s.id, { msg: n > 1 ? `Menyusun notulen (percobaan ${n})…` : 'Teks lengkap. Menyusun notulen…' });
    const set = await getSettings(), key = getKey(set.llm_provider) || await kodePro(), kini = await db.get('sesi', s.id) || s;
    if (!key) { galat = `Notulen belum dibuat: API key ${set.llm_provider} belum diisi. Isi di Pengaturan, lalu klik "Buat Notulen Otomatis".`; break; }
    try {
      const notes = await buatNotulen(set, buildPrompt(set, kini.meta, teks, (await getTemplate('umum')).prompt));
      const m = await db.get('rapat', s.id); if (m && !m.notes) { m.notes = notes; if (kini.meta && kini.meta.Judul) m.title = kini.meta.Judul; m.meta = kini.meta; await db.put('rapat', m); }
      galat = ''; break;
    } catch (e) {
      const t = String(e); galat = `Notulen belum jadi: ${t} Transkrip sudah tersimpan; klik "Buat Notulen Otomatis" untuk mencoba lagi.`;
      if (n === 6 || !/\((429|5\d\d)\)|Gagal terhubung/.test(t)) break;
      await tidurPompa(Math.min(120000, Math.max(8000 * n, lamaTunggu(null, t))));
    }
  }
  const akhir = await db.get('sesi', s.id); if (!akhir) return; // rapat dihapus pengguna saat diproses
  akhir.status = 'selesai'; akhir.galatNotulen = galat; akhir.tersimpan = true; await db.put('sesi', akhir);
  if (!gagal) { await db.delAwalan('potongan', s.id + '/'); for (const p of ps) RAM.delete(p.k); }
  await kabari(s.id, { total: ps.length, jadi: ps.length - gagal, gagal });
}
async function ulangGagal(id) {
  for (const p of await potonganSesi(id)) if (p.status === 'gagal') { p.status = 'tunggu'; p.coba = 0; await simpanPotongan(p); }
  const s = await db.get('sesi', id); if (!s) throw 'Sesi tidak ditemukan.';
  s.status = 'proses'; s.tersimpan = false; await db.put('sesi', s); pompa();
}
async function pulihkan() { // halaman pernah tertutup saat merekam: selesaikan sisa pekerjaannya
  for (const s of (await db.all('sesi')).filter(x => x.status === 'rekam')) {
    await kunci('nsp-rekam-' + s.id, { ifAvailable: true }, async bebas => {
      if (!bebas || (rec && rec.id === s.id)) return;
      const ps = await potonganSesi(s.id);
      for (const p of ps) if (p.status === 'rekam') { p.status = p.blob && p.blob.size ? 'tunggu' : 'senyap'; await db.put('potongan', p); }
      if (!ps.length) { await db.del('sesi', s.id); return; }
      s.selesai = Date.now(); s.status = 'proses'; s.pulih = true; await db.put('sesi', s);
      emit('peringatan', { msg: 'Rekaman yang sempat terputus ditemukan dan sedang diselesaikan.' });
    });
  }
  pompa();
}

// ---------- audio -> potongan WAV (untuk file besar / format tak didukung API)
function wavBlob(i16) {
  const h = new DataView(new ArrayBuffer(44)), n = i16.length * 2, w = (o, s) => { for (let k = 0; k < s.length; k++) h.setUint8(o + k, s.charCodeAt(k)); };
  w(0, 'RIFF'); h.setUint32(4, 36 + n, true); w(8, 'WAVE'); w(12, 'fmt '); h.setUint32(16, 16, true); h.setUint16(20, 1, true); h.setUint16(22, 1, true);
  h.setUint32(24, RATE, true); h.setUint32(28, RATE * 2, true); h.setUint16(32, 2, true); h.setUint16(34, 16, true); w(36, 'data'); h.setUint32(40, n, true);
  return new Blob([h, i16], { type: 'audio/wav' });
}
async function decodeToParts(buf) {
  progress(3, 'Membaca & mengonversi audio…');
  const AC = window.AudioContext || window.webkitAudioContext;
  if (!AC) throw 'Browser ini tidak bisa mengonversi audio. Pakai file mp3/m4a di bawah 24 MB.';
  const ctx = new AC(); let ab;
  try { ab = await new Promise((ok, no) => ctx.decodeAudioData(buf, ok, no)); }
  catch { throw 'Format audio tidak dikenali / file terlalu besar untuk browser. Pakai file mp3/m4a di bawah 24 MB, atau rekam langsung di aplikasi.'; }
  finally { try { ctx.close(); } catch { /* abaikan */ } }
  const chs = []; for (let c = 0; c < ab.numberOfChannels; c++) chs.push(ab.getChannelData(c));
  const step = ab.sampleRate / RATE, total = Math.floor(ab.length / step), per = CHUNK_SEC * RATE, parts = [];
  for (let st = 0, k = 0; st < total; st += per, k++) {
    if (cancelFlag) throw 'Dibatalkan.';
    const len = Math.min(per, total - st), out = new Int16Array(len); let e = 0;
    for (let i = 0; i < len; i++) {
      const a = Math.floor((st + i) * step), b = Math.max(a + 1, Math.floor((st + i + 1) * step)); let sum = 0, cnt = 0;
      for (let j = a; j < b && j < ab.length; j++) { let v = 0; for (let c = 0; c < chs.length; c++) v += chs[c][j]; sum += v / chs.length; cnt++; }
      const x = cnt ? Math.max(-1, Math.min(1, sum / cnt)) : 0; out[i] = x * 32767; e += out[i] * out[i];
    }
    if (Math.sqrt(e / len) < 25) continue; // senyap: lewati
    parts.push({ blob: wavBlob(out), name: `rapat_${k + 1}.wav` });
    progress(3 + Math.min(11, Math.floor(12 * st / total)), 'Membaca & mengonversi audio…');
  }
  return parts;
}

async function prepareParts(entry) {
  const f = entry.file, ext = (f.name.split('.').pop() || '').toLowerCase();
  if (DIRECT_EXT.has(ext) && f.size <= DIRECT_MAX) return [{ blob: f, name: f.name }];
  return decodeToParts(await f.arrayBuffer());
}

// ---------- transkripsi cloud
async function sttPart(s, key, part, pct) { // menunggu bila jatah penuh, bukan menyerah
  for (let a = 1; ; a++) {
    if (cancelFlag) throw 'Dibatalkan.';
    const ctl = curCtl = new AbortController(), to = setTimeout(() => ctl.abort(), 300000);
    try { return await kirimPotongan(part.blob, part.name, s, key, ctl.signal); }
    catch (e) {
      if (cancelFlag) throw 'Dibatalkan.';
      if (!e || !e.jenis) throw e;
      if (e.jenis === 'atur') throw e.pesan;
      if (e.jenis === 'tolak') throw `API menolak (${e.pesan})`;
      if (e.jenis !== 'kuota' && a >= 5) throw `Gagal setelah 5 percobaan: ${e.pesan}. Klik "Transkripsi Sekarang" untuk melanjutkan; bagian yang sudah jadi tidak diulang.`;
      const t = Date.now() + (e.jenis === 'kuota' ? Math.min(30 * 60000, Math.max(5000, (e.tunggu || 60000) + 1000)) : 3000 * a);
      progress(pct, e.jenis === 'kuota' ? `Jatah gratis penuh. Lanjut sendiri sekitar pukul ${jam(t)}. Biarkan halaman terbuka.` : `Dicoba lagi: ${e.pesan}`);
      while (Date.now() < t) { if (cancelFlag) throw 'Dibatalkan.'; await sleep(500); }
    } finally { clearTimeout(to); }
  }
}
async function transcribe(path) {
  await ensureLic();
  if (busy) throw 'Masih ada proses berjalan.';
  const s = await getSettings(), key = await kunciStt(s);
  if (!key) throw `API key ${s.stt_provider} belum diisi (Pengaturan).`;
  const entry = FILES.get(path);
  if (!entry) throw 'File tidak ditemukan. Pilih file atau rekam ulang.';
  busy = true; cancelFlag = false;
  try {
    progress(1, 'Menyiapkan audio…');
    const parts = entry.parts || (entry.parts = await prepareParts(entry)); entry.jadi = entry.jadi || [];
    if (!parts.length) throw 'Audio kosong atau hanya berisi keheningan.';
    for (let i = 0; i < parts.length; i++) {
      if (entry.jadi[i] != null) continue; // sudah jadi di percobaan sebelumnya
      const pct = 15 + Math.floor(i * 85 / parts.length);
      progress(pct, `Cloud: potongan ${i + 1} dari ${parts.length}…`);
      entry.jadi[i] = await sttPart(s, key, parts[i], pct);
    }
    const hasil = cleanRepeats(entry.jadi.filter(Boolean).join('\n\n').trim()); entry.jadi = null;
    progress(100, 'Selesai.');
    return hasil;
  } finally { busy = false; curCtl = null; }
}

// ---------- notulen (LLM)
async function chat(provider, model, key, prompt) {
  const ctl = new AbortController(), to = setTimeout(() => ctl.abort(), 600000);
  try {
    let r, v;
    if (provider === 'gemini') {
      r = await fetch(`${GEMINI}/models/${encodeURIComponent(model.replace(/^models\//, ''))}:generateContent`, {
        method: 'POST', signal: ctl.signal, headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
        body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: prompt }] }], generationConfig: { temperature: 0.2 } }),
      });
      v = await r.json().catch(() => ({}));
      if (!r.ok) throw `API menolak (${r.status}): ${(v.error && v.error.message) || 'kesalahan tidak diketahui'}`;
      const t = ((v.candidates || [])[0] || {}).content;
      const txt = t && t.parts ? t.parts.map(p => p.text || '').join('') : '';
      if (!txt) throw 'Respons AI kosong.';
      return txt;
    }
    r = await fetch(`${PROVIDER_BASE[provider] || PROVIDER_BASE.groq}/chat/completions`, {
      method: 'POST', signal: ctl.signal, headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
      body: JSON.stringify({ model, temperature: 0.2, messages: [{ role: 'user', content: prompt }] }),
    });
    v = await r.json().catch(() => ({}));
    if (!r.ok) throw `API menolak (${r.status}): ${(v.error && v.error.message) || 'kesalahan tidak diketahui'}`;
    const c = v.choices && v.choices[0] && v.choices[0].message && v.choices[0].message.content;
    if (!c) throw 'Respons AI kosong.';
    return c;
  } catch (e) {
    if (typeof e === 'string') throw e;
    throw `Gagal terhubung: ${(e && e.message) || e} (periksa koneksi internet)`;
  } finally { clearTimeout(to); }
}

// ---------- riwayat (dipindah dari localStorage yang sempit ke IndexedDB)
let pindah = null;
const siapRiwayat = () => pindah || (pindah = (async () => {
  const a = J('nsp_meetings', []); if (!Array.isArray(a) || !a.length) return;
  if (!await bukaDb()) { a.forEach(m => MEM.rapat.set(String(m.id), Object.assign({ k: String(m.id) }, m))); return; }
  for (const m of a) if (!await db.get('rapat', String(m.id))) await db.put('rapat', Object.assign({}, m, { k: String(m.id), id: String(m.id) }));
  ls.del('nsp_meetings');
})().catch(e => { pindah = null; throw e; }));
const idRapat = id => String(id).replace(/\D/g, '');

// ---------- daftar perintah (sama persis dengan perintah Tauri di main.rs)
const CMD = {
  get_settings: async () => getSettings(),
  save_settings: async ({ settings }) => { ls.set('nsp_settings', JSON.stringify(settings)); bangun(); },
  set_api_key: async ({ provider, key }) => { if (!key.trim()) ls.del('nsp_key_' + provider); else ls.set('nsp_key_' + provider, key.trim()); bangun(); },
  has_api_key: async ({ provider }) => !!getKey(provider),
  license_status: async () => licStatus(),
  pro_status: async () => { if (!SERVER_PRO) return { buka: false }; const l = licLoad(); let p; try { p = await verifyKey(l.key || '', l.machine); } catch { return { buka: true }; } if (!(p.jam > 0)) return { buka: true }; try { const d = await kePro('/status', l.key, {}); if (d.terpakai < d.kuota) proHabis = false; return Object.assign({ buka: true, aktif: true }, d); } catch (e) { return { buka: true, aktif: true, galat: e.pesan }; } },
  pro_aktif: async () => !!(await kodePro()),
  activate_license: async ({ key }) => { const l = licLoad(); await verifyKey(key, l.machine); l.key = key.trim(); ls.set('nsp_lic', JSON.stringify(l)); proHabis = false; bangun(); return licStatus(); },
  list_templates: async () => TEMPLATES.map(t => ({ id: t.id, nama: t.nama })),
  get_template: async ({ id }) => getTemplate(id),
  start_recording: async (a) => startRecording(a && a.system, a && a.live !== false, a && a.meta),
  set_live_transcribe: async (a) => { setLiveStreamer(a && a.enabled); },
  pause_recording: async () => pauseRecording(),
  resume_recording: async () => resumeRecording(),
  stop_recording: async () => stopRecording(),
  download_audio: async ({ path }) => downloadAudio(path),
  download_session: async ({ id }) => unduhSesi(id),
  session_meta: async ({ id, meta }) => { const s = await db.get('sesi', id); if (s) { s.meta = meta; await db.put('sesi', s); } },
  retry_session: async ({ id }) => ulangGagal(id),
  session_state: async () => terakhir,
  resume_sessions: async () => pulihkan(),
  transcribe: async ({ path }) => transcribe(path),
  cancel_job: async () => { cancelFlag = true; try { if (curCtl) curCtl.abort(); } catch { /* abaikan */ } },
  build_prompt: async ({ meta, transcript }) => { const s = await getSettings(); return buildPrompt(s, meta, transcript, (await getTemplate('umum')).prompt); },
  generate_notes: async ({ meta, transcript }) => {
    await ensureLic();
    if (!transcript.trim()) throw 'Transkrip masih kosong.';
    const s = await getSettings();
    return buatNotulen(s, buildPrompt(s, meta, transcript, (await getTemplate('umum')).prompt));
  },
  export_docx: async ({ path, markdown }) => download(path, markdownToDocx(markdown), 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'),
  export_pdf: async ({ path, markdown }) => download(path, markdownToPdf(markdown), 'application/pdf'),
  save_text: async ({ path, text }) => download(path, text, 'text/plain;charset=utf-8'),
  save_meeting: async ({ meeting }) => {
    await siapRiwayat();
    const m = Object.assign({}, meeting); m.id = idRapat(m.id || Date.now()); m.k = m.id;
    const lama = await db.get('rapat', m.id); if (!m.created) m.created = lama ? lama.created : nowS();
    await db.put('rapat', m); return m.id;
  },
  list_meetings: async () => {
    await siapRiwayat(); const punya = new Set((await db.keys('audio')).map(k => k.split('/')[0]));
    return (await db.all('rapat')).map(m => ({ id: m.id, title: m.title, created: m.created, audio: punya.has(m.id) })).sort((a, b) => b.created - a.created);
  },
  load_meeting: async ({ id }) => { await siapRiwayat(); const m = await db.get('rapat', idRapat(id)); if (!m) throw 'Rapat tidak ditemukan.'; return m; },
  delete_meeting: async ({ id }) => { const k = idRapat(id); await db.del('rapat', k); await db.del('sesi', k); await db.delAwalan('potongan', k + '/'); await db.delAwalan('audio', k + '/'); },
  list_models: async () => [],
  download_model: async () => { throw 'Mesin lokal tidak tersedia di versi web.'; },
};

window.__WEB__ = true;
window.__TAURI__ = {
  core: { invoke: (c, a) => (CMD[c] ? CMD[c](a || {}) : Promise.reject('Perintah tidak dikenal: ' + c)) },
  dialog: { open: () => pickFile(), save: async o => (o && o.defaultPath) || 'berkas' },
  webview: {
    getCurrentWebview: () => ({
      onDragDropEvent: cb => window.addEventListener('drop', e => {
        e.preventDefault();
        const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
        if (f) cb({ payload: { type: 'drop', paths: [regFile(f)] } });
      }),
    }),
  },
  event: { listen: (n, cb) => { (L[n] = L[n] || []).push(cb); return Promise.resolve(() => { }); } },
};

if ('serviceWorker' in navigator) window.addEventListener('load', () => navigator.serviceWorker.register('sw.js').catch(() => { }));
})();
