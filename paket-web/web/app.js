const T = window.__TAURI__, inv = (c, a) => T.core.invoke(c, a), $ = i => document.getElementById(i);
const st = { path: null, engine: 'local', rec: null, timer: null, t0: 0, elapsed: 0, paused: false, id: '', busy: false, s: null };
const AND = true; // versi web
const isMobile = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
const toast = m => { const t = $('toast'); t.textContent = m; t.classList.add('on'); setTimeout(() => t.classList.remove('on'), 3000); };
const err = e => alert(typeof e === 'string' ? e : JSON.stringify(e));
const esc = s => s.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const show = p => { document.querySelectorAll('.pg').forEach(e => e.classList.toggle('on', e.id == p)); document.querySelectorAll('nav button').forEach(b => b.classList.toggle('on', b.dataset.p == p)); if (p == 'p5') loadHist(); if (p == 'p4') { loadSettings(); refreshPro(); } };
document.querySelectorAll('nav button').forEach(b => b.onclick = () => show(b.dataset.p));
function setEng(v) { st.engine = v; document.querySelectorAll('#eng button').forEach(b => b.classList.toggle('on', b.dataset.v == v)); }
document.querySelectorAll('#eng button').forEach(b => b.onclick = async () => { setEng(b.dataset.v); const s = await inv('get_settings'); s.engine = b.dataset.v; await inv('save_settings', { settings: s }); });

// ---- lisensi
async function refreshLic() {
  const l = await inv('license_status');
  if (l.web) { $('lic').textContent = 'Versi web'; $('ls').innerHTML = 'Versi web: tanpa batas masa percobaan.<br>ID perangkat ini: <b>' + l.machine + '</b>'; return; }
  $('lic').innerHTML = l.licensed ? `<span class="ok">●</span> Berlisensi: ${esc(l.name)}` : (l.trial_days_left > 0 ? `Uji coba: ${l.trial_days_left} hari lagi` : '<span class="er">●</span> Masa coba habis');
  $('ls').innerHTML = (l.licensed ? `Aktif untuk <b>${esc(l.name)}</b> (${esc(l.plan)})` : (l.trial_days_left > 0 ? `Belum berlisensi. Sisa masa uji coba gratis: <b>${l.trial_days_left} hari</b>.` : `<span class="er">Masa uji coba 7 hari telah habis. Masukkan lisensi dari pemilik untuk membuka fitur.</span>`)) + `<br>ID perangkat ini: <b>${l.machine}</b>`;
}
async function refreshPro() {
  const p = await inv('pro_status'); document.body.classList.toggle('ada-pro', !!p.buka); $('pro-info').classList.toggle('hide', !p.aktif); if (!p.aktif) return;
  const jm = d => { const m = Math.floor(d / 60); return `${Math.floor(m / 60)} jam ${m % 60} menit`; };
  $('pro-info').innerHTML = p.galat ? `Paket Pro aktif. Sisa jam belum bisa dibaca: ${esc(p.galat)}` : `Paket Pro: sisa <b>${jm(Math.max(0, p.kuota - p.terpakai))}</b> dari ${jm(p.kuota)}${p.exp ? `, berlaku sampai ${new Date(p.exp * 1000).toLocaleDateString('id-ID', { day: 'numeric', month: 'long', year: 'numeric' })}` : ''}.`;
}
$('la').onclick = async () => { try { await inv('activate_license', { key: $('lk').value }); $('lk').value = ''; toast('Lisensi aktif. Terima kasih!'); } catch (e) { err(e); } refreshLic(); refreshPro(); cekKey(); };

// ---- audio & live transkripsi
const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
let liveRec = null;
let liveActive = false;
let liveLines = [];
let hasGroqKey = false;

// ada API key transkripsi? (bila tidak, transkrip langsung memakai pengenal suara bawaan browser)
const cekKey = async () => { const s = await inv('get_settings'); hasGroqKey = await inv('pro_aktif') || (s.stt_provider !== 'groq' || s.paket === 'bayar') && await inv('has_api_key', { provider: s.stt_provider }); };
cekKey();

function isLiveEnabled() {
  const v = localStorage.getItem('nsp_live_transcript');
  return v === null ? true : v === 'true';
}

function syncLiveToggleUI(enabled) {
  if ($('live-toggle')) $('live-toggle').checked = enabled;
  if ($('rt-toggle')) $('rt-toggle').checked = enabled;
  if ($('rt-toggle-txt')) $('rt-toggle-txt').textContent = enabled ? 'Aktif' : 'Nonaktif';
  const dot = $('live-dot');
  if (dot) dot.classList.toggle('off', !enabled);
}

function setLiveEnabled(enabled) {
  localStorage.setItem('nsp_live_transcript', enabled ? 'true' : 'false');
  syncLiveToggleUI(enabled);
  inv('set_live_transcribe', { enabled });

  if (enabled) {
    if (st.rec) {
      if ($('rt-card')) $('rt-card').classList.remove('hide');
      startLive(st.rec === 'sys');
      toast('Transkrip realtime diaktifkan');
    }
  } else {
    stopLive();
    if ($('rt-card')) $('rt-card').classList.add('hide');
    toast('Transkrip realtime dinonaktifkan (audio tetap direkam)');
  }
}

if ($('live-toggle')) $('live-toggle').onchange = e => setLiveEnabled(e.target.checked);
if ($('rt-toggle')) $('rt-toggle').onchange = e => setLiveEnabled(e.target.checked);
syncLiveToggleUI(isLiveEnabled());

// Listener event chunk dari backend / web.js Fast Live Streamer (Groq Whisper)
T.event.listen('live_chunk', e => {
  if (e && e.payload && e.payload.text) {
    addLiveChat(e.payload.text);
  }
});

T.event.listen('live_info', e => { if ($('rt-desc')) $('rt-desc').textContent = e.payload.msg; });

function initLiveRecognition() {
  if (!SpeechRecognition) return null;
  const r = new SpeechRecognition();
  r.lang = 'id-ID';
  r.continuous = true;
  r.interimResults = true;
  r.maxAlternatives = 1;

  r.onresult = (e) => {
    let interim = '';
    for (let i = e.resultIndex; i < e.results.length; ++i) {
      const res = e.results[i];
      const txt = res[0].transcript.trim();
      if (res.isFinal) {
        if (txt) addLiveChat(txt);
      } else {
        interim += res[0].transcript;
      }
    }
    updateLiveInterim(interim);
  };

  r.onerror = (e) => {
    if (e.error === 'not-allowed') {
      liveActive = false;
      const emp = $('rt-empty');
      if (emp) emp.textContent = 'Izin mikrofon browser belum aktif untuk live transkrip.';
    }
  };

  r.onend = () => {
    if (liveActive && st.rec && !st.paused && !hasGroqKey) {
      setTimeout(() => {
        if (liveActive && st.rec && !st.paused && !hasGroqKey) {
          try { r.start(); } catch (_) {}
        }
      }, 300);
    }
  };

  return r;
}

function addLiveChat(text) {
  text = (text || '').trim();
  if (!text) return;
  const box = $('rt-box');
  const emp = $('rt-empty');
  if (emp) emp.remove();

  liveLines.push(text);

  const now = new Date();
  const timeStr = String(now.getHours()).padStart(2, '0') + ':' + String(now.getMinutes()).padStart(2, '0') + ':' + String(now.getSeconds()).padStart(2, '0');

  const msg = document.createElement('div');
  msg.className = 'chat-msg';
  msg.innerHTML = `
    <div class="chat-avatar">🎙</div>
    <div class="chat-bubble">
      <span class="chat-time">${timeStr}</span>
      ${esc(text)}
    </div>
  `;
  const curInterim = $('rt-interim-wrap');
  if (curInterim) {
    box.insertBefore(msg, curInterim);
  } else {
    box.appendChild(msg);
  }
  box.scrollTop = box.scrollHeight;
}

function updateLiveInterim(interim) {
  const box = $('rt-box');
  if (!box) return;
  let wrap = $('rt-interim-wrap');

  if (!interim.trim()) {
    if (wrap) wrap.remove();
    return;
  }

  const emp = $('rt-empty');
  if (emp) emp.remove();

  if (!wrap) {
    wrap = document.createElement('div');
    wrap.id = 'rt-interim-wrap';
    wrap.className = 'chat-msg';
    wrap.innerHTML = `
      <div class="chat-avatar" style="opacity:0.6">...</div>
      <div class="chat-bubble interim">
        <span class="chat-time">Sedang berbicara...</span>
        <span id="rt-interim-txt"></span>
      </div>
    `;
    box.appendChild(wrap);
  }
  const txtEl = $('rt-interim-txt');
  if (txtEl) txtEl.textContent = interim;
  box.scrollTop = box.scrollHeight;
}

function startLive(isSystem) {
  if (!isLiveEnabled()) return;
  if (!$('rt-card')) return;
  $('rt-card').classList.remove('hide');
  syncLiveToggleUI(true);

  if (isSystem) {
    $('rt-desc').textContent = hasGroqKey ? 'Suara peserta dan mikrofon Anda. Ini hanya bacaan cepat; transkrip resmi dibuat terpisah dan lebih teliti.' : 'Paket gratis: teks langsung hanya dari mikrofon Anda. Suara peserta tetap direkam dan masuk ke transkrip resmi.';
  } else {
    $('rt-desc').textContent = 'Muncul beberapa detik setelah orang selesai bicara. Ini hanya bacaan cepat; transkrip resmi dibuat terpisah dan lebih teliti.';
  }

  liveActive = true;
  // Jika tidak ada Groq API key dan browser mendukung Web Speech, gunakan sebagai fallback lokal mic
  if (!hasGroqKey && SpeechRecognition) {
    if (!liveRec) liveRec = initLiveRecognition();
    try { liveRec.start(); } catch (_) {}
  }
}

function pauseLive() {
  if (liveRec) { try { liveRec.stop(); } catch (_) {} }
}

function resumeLive() {
  if (liveActive && !hasGroqKey && liveRec) { try { liveRec.start(); } catch (_) {} }
}

function stopLive() {
  liveActive = false;
  if (liveRec) { try { liveRec.stop(); } catch (_) {} }
  updateLiveInterim('');
  const box = $('rt-box');
  if (box && !box.children.length) {
    box.innerHTML = '<div class="live-msg s" id="rt-empty" style="color:var(--mut);font-size:12.5px;font-style:italic">Rekaman selesai. Teks siap disalin atau dipakai.</div>';
  }
}

const setAudio = (p) => {
  st.path = p;
  $('src').innerHTML = '✔ Siap: <b>' + esc(p.split(/[\\/]/).pop()) + '</b>';
  if ($('da')) $('da').classList.remove('hide');
  $('go-row').classList.remove('hide');
};
$('drop').onclick = async () => { const p = await T.dialog.open({ multiple: false, filters: [{ name: 'Audio/Video', extensions: ['mp3', 'm4a', 'mp4', 'wav', 'flac', 'ogg', 'mkv', 'aac', 'webm'] }] }); if (p) setAudio(p); };
T.webview.getCurrentWebview().onDragDropEvent(e => { if (e.payload.type === 'drop' && e.payload.paths.length) setAudio(e.payload.paths[0]); });
async function toggleRec(system) {
  if (st.rec) {
    clearInterval(st.timer); st.rec = null; st.paused = false;
    stopLive();
    $('tm').classList.add('hide'); $('tm').classList.remove('blink');
    if ($('rp')) { $('rp').classList.add('hide'); $('rp').textContent = '⏸ Jeda'; $('rp').classList.remove('y'); $('rp').classList.add('g'); }
    $('rm').textContent = '● Rekam Mikrofon';
    $('ro').textContent = '🖥 Rekam Rapat Online (suara laptop + mic)';
    $('ro').disabled = false; $('rm').disabled = false;
    $('rm').disabled = $('ro').disabled = true; $('src').textContent = 'Menyimpan rekaman…';
    try { await simpanMeta(); await inv('stop_recording'); $('src').textContent = 'Rekaman tersimpan. Teks dan notulen diselesaikan otomatis.'; $('da').classList.remove('hide'); } catch (e) { err(e); }
    $('rm').disabled = $('ro').disabled = false;
    return;
  }
  if (st.mulai) return; st.mulai = true;
  let id;
  try { await cekKey(); id = await inv('start_recording', { system, live: isLiveEnabled(), meta: {} }); } catch (e) { return err(e); } finally { st.mulai = false; }
  if ($('da')) $('da').classList.add('hide');
  $('go-row').classList.add('hide'); st.path = null; $('src').textContent = 'Sedang merekam. Disimpan otomatis di perangkat ini.';
  await rapatBaru(id);
  liveLines = []; $('rt-box').innerHTML = '<div class="live-msg s" id="rt-empty" style="color:var(--mut);font-size:12.5px;font-style:italic">Menunggu ada yang berbicara…</div>';
  st.rec = system ? 'sys' : 'mic';
  st.paused = false;
  st.elapsed = 0;
  st.t0 = Date.now();
  $('tm').textContent = '00:00';
  $('tm').classList.remove('hide');
  $('tm').classList.remove('blink');
  if ($('rp')) {
    $('rp').classList.remove('hide');
    $('rp').textContent = '⏸ Jeda';
    $('rp').classList.remove('y');
    $('rp').classList.add('g');
  }
  startLive(Boolean(system));
  st.timer = setInterval(() => {
    if (st.paused) return;
    const cur = Math.floor((st.elapsed + (Date.now() - st.t0)) / 1000);
    const j = Math.floor(cur / 3600), d2 = n => String(n).padStart(2, '0'); $('tm').textContent = (j ? j + ':' : '') + d2(Math.floor(cur / 60) % 60) + ':' + d2(cur % 60);
  }, 500);
  if (system) {
    $('ro').textContent = '■ Selesai Rapat';
    $('rm').disabled = true;
  } else {
    $('rm').textContent = '■ Selesai Rapat';
    $('ro').disabled = true;
  }
}
$('rm').onclick = () => toggleRec(false);
$('ro').onclick = () => toggleRec(true);
if ($('da')) {
  $('da').onclick = async () => {
    if (!st.path && !st.sid) return alert('Belum ada audio untuk diunduh.');
    try {
      if (st.path) await inv('download_audio', { path: st.path }); else await inv('download_session', { id: st.sid });
      toast('File audio berhasil diunduh');
    } catch (e) { err(e); }
  };
}
if ($('rt-to-tr')) {
  $('rt-to-tr').onclick = () => {
    const fullText = liveLines.join('\n');
    if (!fullText.trim()) return alert('Belum ada teks transkrip live yang terdeteksi.');
    if ($('tr').readOnly) return alert('Transkrip resmi rapat ini sedang dibuat otomatis, jadi tidak perlu disalin.');
    $('tr').value = ($('tr').value ? $('tr').value + '\n\n' : '') + fullText;
    toast('Teks live disalin ke Tab Transkrip');
    show('p2');
  };
}
if ($('rt-copy')) {
  $('rt-copy').onclick = async () => {
    const fullText = liveLines.join('\n');
    if (!fullText.trim()) return alert('Belum ada teks transkrip live yang terdeteksi.');
    try {
      await navigator.clipboard.writeText(fullText);
      toast('Teks berhasil disalin ke clipboard');
    } catch (_) {
      prompt('Salin teks transkrip live:', fullText);
    }
  };
}
if ($('rt-clear')) {
  $('rt-clear').onclick = () => {
    liveLines = [];
    const box = $('rt-box');
    if (box) box.innerHTML = '<div class="live-msg s" id="rt-empty" style="color:var(--mut);font-size:12.5px;font-style:italic">Riwayat live dibersihkan.</div>';
    toast('Riwayat live dibersihkan');
  };
}
if ($('rp')) {
  $('rp').onclick = async () => {
    if (!st.rec) return;
    if (!st.paused) {
      try {
        await inv('pause_recording');
        st.paused = true;
        st.elapsed += Date.now() - st.t0;
        $('rp').textContent = '▶ Lanjutkan';
        $('rp').classList.remove('g');
        $('rp').classList.add('y');
        $('tm').classList.add('blink');
        pauseLive();
        toast('Rekaman dijeda');
      } catch (e) { err(e); }
    } else {
      try {
        await inv('resume_recording');
        st.paused = false;
        st.t0 = Date.now();
        $('rp').textContent = '⏸ Jeda';
        $('rp').classList.remove('y');
        $('rp').classList.add('g');
        $('tm').classList.remove('blink');
        resumeLive();
        toast('Rekaman dilanjutkan');
      } catch (e) { err(e); }
    }
  };
}

// ---- rapat otomatis: teks terisi bertahap, notulen dibuat setelah rekaman selesai
const ISIAN = { Judul: 'm1', Nomor: 'm2', 'Hari/Tanggal': 'm3', Waktu: 'm4', 'Tempat/Media': 'm5', 'Pemimpin Rapat': 'm6', Agenda: 'm7', Peserta: 'm8' };
const isiMeta = m => { for (const [k, id] of Object.entries(ISIAN)) $(id).value = (m && m[k]) || ''; };
const pukul = d => String(d.getHours()).padStart(2, '0') + '.' + String(d.getMinutes()).padStart(2, '0');
const kunciTeks = on => { $('tr').readOnly = on; $('tr').placeholder = on ? 'Teks rapat terisi otomatis kira-kira tiap 10 menit…' : 'Hasil transkrip muncul di sini…'; };
async function rapatBaru(id) {
  const lama = st.id || st.sid;
  if (!lama && $('tr').value.trim()) { await inv('save_meeting', { meeting: { id: '', title: $('m1').value.trim() || prompt2(), created: 0, transcript: $('tr').value, notes: $('nt').value, meta: meta() } }); toast('Transkrip sebelumnya disimpan ke Riwayat'); isiMeta({}); }
  else if (lama) isiMeta({});
  st.id = ''; st.sid = id; $('tr').value = ''; $('nt').value = ''; kunciTeks(true);
  const d = new Date(); st.jamMulai = pukul(d);
  if (!$('m3').value.trim()) $('m3').value = d.toLocaleDateString('id-ID', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
  if (!$('m4').value.trim()) $('m4').value = st.waktuAuto = st.jamMulai + ' – selesai'; else st.waktuAuto = null;
  await inv('session_meta', { id, meta: meta() });
}
async function simpanMeta() {
  if (!st.sid) return;
  if (st.waktuAuto && $('m4').value === st.waktuAuto) $('m4').value = st.jamMulai + ' – ' + pukul(new Date());
  await inv('session_meta', { id: st.sid, meta: meta() });
}
for (const id of Object.values(ISIAN)) $(id).addEventListener('change', () => { if (st.sid) inv('session_meta', { id: st.sid, meta: meta() }); });
async function bukaRapat(id, sid) {
  const m = await inv('load_meeting', { id }); st.id = m.id; st.sid = sid || null; kunciTeks(false);
  $('tr').value = m.transcript; $('nt').value = m.notes; isiMeta(m.meta || { Judul: m.title }); if (!$('m1').value) $('m1').value = m.title;
}
T.event.listen('sesi_teks', e => { if (e.payload.id === st.sid && $('tr').readOnly) $('tr').value = e.payload.teks; });
T.event.listen('peringatan', e => toast(e.payload.msg));
T.event.listen('berbagi_berhenti', () => { if (st.rec) { toast('Berbagi layar dihentikan. Rekaman diselesaikan.'); toggleRec(true); } });
T.event.listen('sesi', async e => {
  const p = e.payload, beres = p.status === 'selesai'; st.proses = !beres; st.sesi = p;
  if (st.rec && p.id !== st.sid && beres) return; // rapat lama selesai saat rapat baru direkam: jangan ganti kartu
  $('sx').classList.remove('hide');
  $('sx-judul').textContent = beres ? (p.kosong ? 'Tidak ada ucapan' : 'Selesai') : p.merekam ? 'Merekam, teks dibuat sambil jalan' : p.status === 'notulen' ? 'Menyusun notulen' : 'Menyelesaikan transkrip';
  $('sx-angka').textContent = p.total ? `${p.jadi} dari ${p.total} bagian jadi teks` : '';
  $('sx-bar').style.width = (beres ? 100 : p.total ? Math.round(95 * p.jadi / p.total) : 0) + '%';
  $('sx-msg').className = p.masalah || (beres && p.galatNotulen) ? 'er' : '';
  $('sx-msg').textContent = beres ? (p.galatNotulen || 'Transkrip dan notulen tersimpan di Riwayat. Periksa nama, angka, dan keputusan sebelum dibagikan.') + (p.gagal ? ` ${p.gagal} bagian gagal ditranskrip.` : '')
    : p.msg || (p.merekam ? (p.jadi ? 'Teks terbaru ada di tab Transkrip.' : 'Teks bagian pertama muncul setelah sekitar 10 menit.') : 'Biarkan halaman ini terbuka sampai selesai.');
  $('sx-buka').classList.toggle('hide', !beres || !!p.kosong); $('sx-ulang').classList.toggle('hide', !beres || !p.gagal);
  if (!beres) return;
  if (p.id === st.sid) {
    if (p.kosong) { kunciTeks(false); return; }
    await bukaRapat(p.id, p.id); if (!st.rec) { show('p3'); toast(p.galatNotulen ? 'Transkrip selesai' : 'Notulen selesai'); }
  } else toast('Rapat sebelumnya selesai diproses. Lihat di Riwayat.');
});
$('sx-buka').onclick = async () => { try { await bukaRapat(st.sesi.id, st.sesi.id); show($('nt').value ? 'p3' : 'p2'); } catch (e) { err(e); } };
$('sx-ulang').onclick = async () => { try { st.sid = st.sesi.id; kunciTeks(true); await inv('retry_session', { id: st.sesi.id }); } catch (e) { err(e); } };
window.addEventListener('beforeunload', e => { if (st.rec || st.proses) { e.preventDefault(); e.returnValue = ''; } });

// ---- transkripsi
T.event.listen('progress', e => { $('pb').style.width = e.payload.pct + '%'; $('jm').textContent = e.payload.msg; });
$('go').onclick = async () => {
  if (!st.path) return alert('Rekam atau pilih file dulu.');
  $('jb').classList.remove('hide'); $('go').disabled = true; $('cx').classList.remove('hide'); $('jm').className = '';
  try { const t = await inv('transcribe', { path: st.path }); if (st.id || st.sid) isiMeta({}); kunciTeks(false); $('tr').value = t; $('nt').value = ''; st.id = ''; st.sid = null; show('p2'); toast('Transkripsi selesai'); }
  catch (e) { $('jm').className = 'er'; $('jm').textContent = String(e); }
  $('go').disabled = false; $('cx').classList.add('hide');
};
$('cx').onclick = () => inv('cancel_job');
const saveAs = async (name, label, ext, fn) => { const p = await T.dialog.save({ defaultPath: name, filters: [{ name: label, extensions: [ext] }] }); if (p) { try { await fn(p); toast('Tersimpan'); } catch (e) { err(e); } } };
$('dl').onclick = () => saveAs('transkrip.txt', 'Teks', 'txt', p => inv('save_text', { path: p, text: $('tr').value }));
$('nx').onclick = () => show('p3');

// ---- notulen
const meta = () => ({ 'Judul': $('m1').value, Nomor: $('m2').value, 'Hari/Tanggal': $('m3').value, Waktu: $('m4').value, 'Tempat/Media': $('m5').value, 'Pemimpin Rapat': $('m6').value, Agenda: $('m7').value, Peserta: $('m8').value });
$('gn').onclick = async () => {
  if ($('tr').readOnly) return alert('Rapat masih diproses. Notulen dibuat otomatis setelah rapat selesai.');
  if (!$('tr').value.trim()) return alert('Transkrip masih kosong.');
  $('gn').disabled = true; $('gn').textContent = '⏳ Menyusun notulen…';
  try { $('nt').value = await inv('generate_notes', { meta: meta(), transcript: $('tr').value }); toast('Notulen siap. Periksa angka & nama sebelum disebarkan.'); } catch (e) { err(e); }
  $('gn').disabled = false; $('gn').textContent = '✨ Buat Notulen Otomatis';
};
$('cp').onclick = async () => { if (!$('tr').value.trim()) return alert('Transkrip masih kosong.'); const t = await inv('build_prompt', { meta: meta(), transcript: $('tr').value }); try { await navigator.clipboard.writeText(t); toast('Prompt tersalin. Tempel ke chatbot (Ctrl+V).'); } catch { $('nt').value = t; toast('Prompt ditaruh di kotak hasil.'); } };
$('dd').onclick = () => { if (!$('nt').value.trim()) return alert('Notulen masih kosong.'); saveAs('notulen.docx', 'Word', 'docx', p => inv('export_docx', { path: p, markdown: $('nt').value })); };
$('dp').onclick = () => { if (!$('nt').value.trim()) return alert('Notulen masih kosong.'); saveAs('notulen.pdf', 'PDF', 'pdf', p => inv('export_pdf', { path: p, markdown: $('nt').value })); };
$('dm').onclick = () => saveAs('notulen.md', 'Markdown', 'md', p => inv('save_text', { path: p, text: $('nt').value }));
$('sm').onclick = async () => { if ($('tr').readOnly) return alert('Rapat ini masih diproses dan akan tersimpan otomatis.'); const title = $('m1').value.trim() || prompt2('Judul rapat?'); st.id = await inv('save_meeting', { meeting: { id: st.id, title, created: 0, transcript: $('tr').value, notes: $('nt').value, meta: meta() } }); toast('Tersimpan di Riwayat'); };
const prompt2 = d => 'Rapat ' + new Date().toLocaleDateString('id-ID');

// ---- riwayat
async function loadHist() {
  const l = await inv('list_meetings');
  $('hist').innerHTML = l.length ? l.map(m => `<div class="item"><span><b>${esc(m.title)}</b><br><small>${new Date(m.created * 1000).toLocaleString('id-ID')}</small></span>${m.audio ? `<button class="btn g" data-a="${m.id}">⬇ Audio</button>` : ''}<button class="btn g" data-o="${m.id}">Buka</button><button class="btn g" data-d="${m.id}">Hapus</button></div>`).join('') : 'Belum ada rapat tersimpan.';
  $('hist').querySelectorAll('[data-o]').forEach(b => b.onclick = async () => { if (st.rec) return alert('Selesaikan rekaman dulu, baru buka rapat lain.'); await bukaRapat(b.dataset.o); show('p3'); });
  $('hist').querySelectorAll('[data-a]').forEach(b => b.onclick = async () => { try { await inv('download_session', { id: b.dataset.a }); } catch (e) { err(e); } });
  $('hist').querySelectorAll('[data-d]').forEach(b => b.onclick = async () => { if (confirm('Hapus rapat ini beserta audionya?')) { await inv('delete_meeting', { id: b.dataset.d }); loadHist(); } });
}

// ---- pengaturan
T.event.listen('model_progress', e => { const b = document.querySelector(`[data-m="${e.payload.id}"]`); if (b) b.textContent = e.payload.pct >= 100 ? '✔ Terpasang' : `Mengunduh ${e.payload.pct}%`; });
async function loadSettings() {
  const s = st.s = await inv('get_settings');
  $('sp').value = s.stt_provider; $('sm2').value = s.stt_model; $('lp').value = s.llm_provider; $('lm').value = s.llm_model; $('bhs').value = s.language || 'id'; $('pkt').value = s.paket || 'gratis'; $('gl').value = s.glossary; $('pr').value = s.prompt || ''; setEng(s.engine);
  if (AND && s.engine !== 'cloud') { s.engine = 'cloud'; setEng('cloud'); inv('save_settings', { settings: s }); }
  const ts = await inv('list_templates');
  $('tpl').innerHTML = ts.map(t => `<option value="${t.id}">${esc(t.nama)}</option>`).join('');
  $('tpl').value = ts.some(t => t.id === s.template) ? s.template : 'umum';
  for (const p of ['groq', 'gemini', 'openai']) $('k_' + p).innerHTML = (await inv('has_api_key', { provider: p })) ? '<span class="ok">✓ tersimpan</span>' : '<span class="er">belum diisi</span>';
  const ms = await inv('list_models');
  $('mods').innerHTML = ms.map(m => `<div class="item"><span><label style="margin:0"><input type="radio" name="lm" value="${m.id}" style="width:auto" ${s.local_model == m.id ? 'checked' : ''}> <b>${m.id}</b> · ${m.mb} MB</label><small>${esc(m.desc)}</small></span><button class="btn g" data-m="${m.id}" ${m.installed ? 'disabled' : ''}>${m.installed ? '✔ Terpasang' : 'Unduh'}</button></div>`).join('');
  $('mods').querySelectorAll('[data-m]').forEach(b => b.onclick = async () => { b.disabled = true; try { await inv('download_model', { id: b.dataset.m }); } catch (e) { err(e); b.disabled = false; b.textContent = 'Unduh'; } });
}
$('tpl').onchange = async () => { const t = await inv('get_template', { id: $('tpl').value }); $('pr').value = t.prompt; $('gl').value = t.glossary; toast('Template dimuat. Klik "Simpan Pengaturan" untuk menyimpan.'); };
$('sv').onclick = async () => {
  const s = st.s || await inv('get_settings');
  Object.assign(s, { stt_provider: $('sp').value, stt_model: $('sm2').value.trim() || 'whisper-large-v3', language: $('bhs').value, paket: $('pkt').value, llm_provider: $('lp').value, llm_model: $('lm').value.trim() || 'gemini-flash-latest', template: $('tpl').value, prompt: $('pr').value, glossary: $('gl').value, engine: st.engine });
  const r = document.querySelector('input[name=lm]:checked'); if (r) s.local_model = r.value;
  try {
    await inv('save_settings', { settings: s });
    for (const [id, p] of [['kg', 'groq'], ['kgm', 'gemini'], ['ko', 'openai']]) if ($(id).value.trim()) { await inv('set_api_key', { provider: p, key: $(id).value }); $(id).value = ''; }
    toast('Pengaturan disimpan'); loadSettings(); cekKey();
  } catch (e) { err(e); }
};
// ---- khusus Android / Mobile: sembunyikan fitur yang tak tersedia, paksa cloud ----
function applyAndroid() {
  if (isMobile) {
    $('ro').classList.add('hide');                                     // rekam suara rapat sistem tak ada di browser HP
  } else {
    $('ro').classList.remove('hide');                                  // di laptop / PC tombol tampil
  }
  if (!AND) return;
  const engCard = $('eng') && $('eng').closest('.card'); if (engCard) engCard.classList.add('hide'); // sembunyikan kotak mesin transkripsi di versi web
  const ml = $('mods') && $('mods').closest('.card'); if (ml) ml.classList.add('hide');
  const kh = $('khint'); if (kh) kh.textContent = 'API key disimpan di browser perangkat ini (jangan dipakai di perangkat bersama). Kosongkan kotak = tidak diubah.';
}
applyAndroid();
inv('get_settings').then(s => { if (AND && s.engine !== 'cloud') { s.engine = 'cloud'; inv('save_settings', { settings: s }); } setEng(AND ? 'cloud' : s.engine); }); refreshLic(); refreshPro();
inv('resume_sessions').catch(e => toast(String(e)));
