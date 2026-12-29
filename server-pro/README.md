# Server Pro Notulen Suara Pro

Server kecil (Cloudflare Worker) yang menyimpan API key Groq pemilik, memeriksa kode lisensi, dan menghitung jam pemakaian. Rekaman tidak disimpan di server.

## Yang dibutuhkan
1. Akun Groq berbayar (Developer) dengan **Spend Limit** terpasang.
2. Akun Cloudflare.

## Pemasangan
1. Cloudflare: buat Worker, tempel isi `worker.js`.
2. Buat database D1, hubungkan ke Worker dengan nama `DB`. Tabel dibuat otomatis.
3. Settings > Variables and Secrets: tambahkan **Secret** `GROQ_KEY`. Jangan pernah menulis key ini di berkas atau GitHub.
4. Isi alamat Worker ke `SERVER_PRO` di `paket-web/web/web.js`. Selama kosong, paket Pro tidak tampil.

## Lisensi Pro
`python tools/keygen.py make --name "Nama" --days 30 --jam 20`

- Setiap kode berisi jatah jam sendiri. Isi ulang = buat kode baru.
- Untuk Pro, ID perangkat boleh dikosongkan: jatah jam dihitung di server walau kode dipakai di banyak perangkat.
- Menonaktifkan lisensi: di D1 jalankan `UPDATE pakai SET blokir = 1 WHERE nama = 'Nama'`.
