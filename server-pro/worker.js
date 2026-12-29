/* Server Pro Notulen Suara Pro (Cloudflare Worker).
   Menyimpan API key Groq pemilik, memeriksa lisensi, dan menghitung jam pemakaian.
   Rekaman dan teks hanya diteruskan ke Groq, tidak disimpan di sini.
   Pengaturan: rahasia GROQ_KEY, database D1 bernama DB, variabel ASAL (alamat web yang diizinkan). */
const PUBKEY = [164, 164, 52, 191, 157, 91, 18, 113, 146, 56, 164, 93, 136, 150, 227, 184, 49, 222, 158, 49, 44, 51, 159, 180, 152, 255, 128, 117, 196, 120, 83, 72];
const MAKS_AUDIO = 24e6, MAKS_TEKS = 400000, NOTULEN_PER_JAM = 3;
let tabelSiap = false;

const b64u = s => { s = s.replace(/-/g, '+').replace(/_/g, '/'); while (s.length % 4) s += '='; return Uint8Array.from(atob(s), c => c.charCodeAt(0)); };
const galat = (status, kode, pesan) => { throw { status, kode, pesan }; };

async function periksaLisensi(kode, env) {
  const p = String(kode || '').trim().split('.');
  if (p.length !== 3 || p[0] !== 'NSP1') galat(401, 'lisensi', 'Kode lisensi tidak valid.');
  let isi, ok = false;
  try {
    const pesan = b64u(p[1]), pk = await crypto.subtle.importKey('raw', env.PUBKEY_UJI ? b64u(env.PUBKEY_UJI) : new Uint8Array(PUBKEY), { name: 'Ed25519' }, false, ['verify']);
    ok = await crypto.subtle.verify({ name: 'Ed25519' }, pk, b64u(p[2]), pesan); isi = JSON.parse(new TextDecoder().decode(pesan));
  } catch { ok = false; }
  if (!ok) galat(401, 'lisensi', 'Kode lisensi tidak valid.');
  if (!(isi.jam > 0)) galat(403, 'lisensi', 'Lisensi ini bukan paket Pro.');
  if (isi.exp && isi.exp < Date.now() / 1000) galat(403, 'lisensi', 'Masa berlaku paket Pro sudah habis.');
  // sidik dihitung dari isi lisensi, bukan tulisannya, agar penulisan lain dari kode yang sama tidak mendapat jatah baru
  const h = await crypto.subtle.digest('SHA-256', b64u(p[1]));
  return { id: Array.from(new Uint8Array(h)).map(b => b.toString(16).padStart(2, '0')).join(''), nama: String(isi.name || ''), kuota: Math.round(isi.jam * 3600), exp: isi.exp || 0 };
}
async function baris(env, L) {
  if (!tabelSiap) { await env.DB.prepare('CREATE TABLE IF NOT EXISTS pakai (id TEXT PRIMARY KEY, nama TEXT, utama REAL DEFAULT 0, live REAL DEFAULT 0, notulen INTEGER DEFAULT 0, blokir INTEGER DEFAULT 0)').run(); tabelSiap = true; }
  await env.DB.prepare('INSERT OR IGNORE INTO pakai (id, nama) VALUES (?, ?)').bind(L.id, L.nama).run();
  const b = await env.DB.prepare('SELECT * FROM pakai WHERE id = ?').bind(L.id).first();
  if (b.blokir) galat(403, 'lisensi', 'Lisensi ini dinonaktifkan. Hubungi pemilik aplikasi.');
  return b;
}
/** Memesan jatah lebih dulu (satu langkah di database), supaya banyak kiriman bersamaan tidak bisa melewati batas. */
async function pesan(env, L, kolom, jumlah, batas) {
  const r = await env.DB.prepare(`UPDATE pakai SET ${kolom} = ${kolom} + ? WHERE id = ? AND ${kolom} < ?`).bind(jumlah, L.id, batas).run();
  if (!r.meta.changes) galat(402, 'habis', kolom === 'notulen' ? 'Jatah pembuatan notulen paket Pro sudah habis.' : 'Jam paket Pro sudah habis.');
}
const koreksi = (env, L, kolom, selisih) => env.DB.prepare(`UPDATE pakai SET ${kolom} = MAX(0, ${kolom} + ?) WHERE id = ?`).bind(selisih, L.id).run();

async function keGroq(env, jalur, opsi) {
  let r;
  try { r = await fetch((env.GROQ_BASE || 'https://api.groq.com/openai/v1') + jalur, { method: 'POST', body: opsi.body, headers: Object.assign({ Authorization: 'Bearer ' + env.GROQ_KEY }, opsi.headers) }); }
  catch { galat(502, 'server', 'Layanan transkrip tidak bisa dihubungi.'); }
  if (r.ok) return r.json();
  const t = await r.text(); console.error('Groq', r.status, t.slice(0, 300)); // rincian hanya untuk catatan pemilik
  if (r.status === 429) throw { status: 429, kode: 'kuota', pesan: 'Server sedang padat.', tunggu: Math.ceil(parseFloat(r.headers.get('retry-after')) || 30) };
  if (r.status === 400 || r.status === 413) galat(422, 'tolak', 'Potongan audio tidak bisa dibaca.');
  galat(503, 'server', 'Layanan Pro sedang terganggu.');
}

async function audio(req, env, L, url) {
  const live = url.searchParams.get('jenis') === 'live', kolom = live ? 'live' : 'utama';
  if (Number(req.headers.get('content-length')) > MAKS_AUDIO) galat(413, 'tolak', 'Potongan audio terlalu besar.');
  const isi = await req.arrayBuffer(); if (!isi.byteLength || isi.byteLength > MAKS_AUDIO) galat(413, 'tolak', 'Ukuran audio tidak sesuai.');
  const jenis = req.headers.get('content-type') || 'audio/webm', ext = /wav/.test(jenis) ? 'wav' : /mp4|m4a/.test(jenis) ? 'mp4' : /ogg/.test(jenis) ? 'ogg' : /mpeg|mp3/.test(jenis) ? 'mp3' : /flac/.test(jenis) ? 'flac' : 'webm';
  const kira = Math.max(10, isi.byteLength / (ext === 'wav' ? 32000 : 4000));
  await pesan(env, L, kolom, kira, L.kuota);
  try {
    const fd = new FormData(); fd.append('file', new File([isi], 'rapat.' + ext, { type: jenis }));
    fd.append('model', live ? 'whisper-large-v3-turbo' : 'whisper-large-v3'); fd.append('response_format', 'verbose_json'); fd.append('temperature', '0');
    const bhs = url.searchParams.get('bahasa'); if (bhs === 'id' || bhs === 'en') fd.append('language', bhs);
    let pr = ''; try { pr = decodeURIComponent(req.headers.get('x-istilah') || ''); } catch { /* abaikan */ } if (pr && !live) fd.append('prompt', pr.slice(0, 700));
    const d = await keGroq(env, '/audio/transcriptions', { body: fd });
    await koreksi(env, L, kolom, Math.max(10, Number(d.duration) || kira) - kira);
    return { language: d.language, segments: d.segments, text: d.text };
  } catch (e) { await koreksi(env, L, kolom, -kira); throw e; }
}
async function notulen(req, env, L) {
  const teks = await req.text(); if (!teks.trim() || teks.length > MAKS_TEKS) galat(413, 'tolak', 'Teks rapat terlalu panjang.');
  await pesan(env, L, 'notulen', 1, Math.max(5, Math.ceil(L.kuota / 3600 * NOTULEN_PER_JAM)));
  try {
    const d = await keGroq(env, '/chat/completions', { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model: 'openai/gpt-oss-120b', reasoning_effort: 'low', max_completion_tokens: 8000, messages: [{ role: 'user', content: teks }] }) });
    const isi = (((d.choices || [])[0] || {}).message || {}).content; if (!isi) galat(503, 'server', 'Jawaban AI kosong.');
    return { teks: isi };
  } catch (e) { await koreksi(env, L, 'notulen', -1); throw e; }
}

export default {
  async fetch(req, env) {
    const asal = req.headers.get('origin'), boleh = (env.ASAL || 'https://senpro-id.github.io').split(',').map(s => s.trim());
    const cors = { 'Access-Control-Allow-Origin': boleh.includes(asal) ? asal : boleh[0], 'Access-Control-Allow-Headers': 'authorization, content-type, x-istilah', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Max-Age': '86400', Vary: 'Origin' };
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    const jawab = (status, isi) => new Response(JSON.stringify(isi), { status, headers: Object.assign({ 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }, cors) });
    try {
      const url = new URL(req.url), rute = req.method + ' ' + url.pathname;
      if (!['GET /status', 'POST /audio', 'POST /notulen'].includes(rute)) return jawab(404, { kode: 'tolak', pesan: 'Tidak ada.' });
      const L = await periksaLisensi((req.headers.get('authorization') || '').replace(/^Bearer\s+/i, ''), env), b = await baris(env, L);
      if (rute === 'GET /status') return jawab(200, { nama: L.nama, kuota: L.kuota, terpakai: Math.min(L.kuota, b.utama), exp: L.exp });
      return jawab(200, rute === 'POST /audio' ? await audio(req, env, L, url) : await notulen(req, env, L));
    } catch (e) {
      if (e && e.status) return jawab(e.status, { kode: e.kode, pesan: e.pesan, tunggu: e.tunggu });
      console.error(e && e.stack || e); return jawab(500, { kode: 'server', pesan: 'Server Pro bermasalah.' });
    }
  },
};
