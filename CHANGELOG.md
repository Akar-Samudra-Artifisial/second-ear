# Changelog

Semua perubahan penting dicatat di sini. Format mengikuti Keep a Changelog, versi mengikuti SemVer.

## [Unreleased]

### Changed
- Metadata repository (`repository`, `homepage`, `bugs`) ditambahkan ke `package.json` dan URL repo publik `https://github.com/Akar-Samudra-Artifisial/second-ear` diisi di `docs/devpost-submission.md`.
- Data uji pribadi (nomor HP, TwiML App SID) diganti nilai fiktif; `.gitignore` diperluas (`.env.*`, `.DS_Store`, log, backup, artefak build/cache).
- Kartu privasi di landing kini sesuai kode: Second Ear tidak merekam/menyimpan audio panggilan (Twilio dan layanan AI memproses audio/teks secara live; yang disimpan adalah tanda terima berisi transkrip dan ringkasan), dan tidak lagi menjanjikan disclosure AI otomatis (lawan bicara adalah bot AI Dana; panggilan ke pihak nyata belum dirilis). README mencantumkan latensi terukur di produksi (sampel kecil, Des 2026).
- Dokumentasi: README final untuk juri (masalah/solusi, diagram komponen Mermaid, tabel produk Twilio yang dipakai, estimasi biaya per panggilan, batasan, status tanpa kode milestone) dan `docs/architecture.md` baru (diagram komponen + sequence satu panggilan, guardrail, keamanan). Klaim usang diperbaiki: mode real belum dirilis (lawan bicara selalu Dana), pencocokan leg AI kini dijelaskan lewat karantina leg telat + cooldown 10 dtk, intake disebut deterministik, serta `BROWSER_BUDGET_USD` dan `BROWSER_TOKENS_PER_IP_PER_DAY` ditambahkan ke daftar guardrail.
- Dana (lawan bicara tiruan) tidak lagi bisa diam ~20 dtk: bila LLM belum membalas dalam 4 dtk (`MOCK_REPLY_DEADLINE_MS`), Dana mengucapkan kalimat pengisi singkat lalu balasan LLM menyusul; setelah 7,5 dtk (`MOCK_REPLY_GIVE_UP_MS`) panggilan LLM dibatalkan dan kalimat skrip cadangan dipakai. Timeout SDK Dana turun dari 10 dtk + 1 retry menjadi 8 dtk tanpa retry.
- Domain publik pindah ke `second-ear.bayutrisnapati.my.id`; domain sebelumnya tidak dipakai lagi.
- Tampilan landing `/` dan tanda terima `/r/:code` dirombak: token warna bersama (`src/web/theme.ts`) dengan mode terang/gelap otomatis, ikon SVG inline, font sistem, fokus keyboard terlihat, dan animasi yang menghormati `prefers-reduced-motion`. CSP dan header tidak berubah.
- Landing: hero dengan contoh percakapan berbisik, section "How it works" 3 langkah berikon, daftar taktik retensi yang dikenali pelatih, kartu privasi, dan badge ketersediaan (Open / Full today / Unavailable).
- Panggilan dari browser menampilkan status bertahap (Ready → Connecting → On the call → Ended, plus error) dengan indikator titik dan progres; pesan "Call ended" tidak lagi tertimpa "Ready." saat status di-refresh.
- Bisikan maksimal 8 kata termasuk label taktik. Label kini dua kata tanpa awalan "Taktik:"/"Tactic:" (mis. "Diskon retensi. Tidak, terima kasih."); tip LLM dipotong hanya di batas kalimat/klausa, bila tidak muat diganti tip playbook pendek. Tip playbook dan checklist dipendekkan.
- Pelatih tidak lagi mengulang-ulang bisikan: maksimal satu bisikan per giliran Dana, bisikan yang basi (Dana sudah bicara lagi) dibuang, bisikan yang sama baru boleh lagi setelah 3 giliran, dan "minta nomor konfirmasi" tidak dibisikkan lagi setelah nomor diberikan atau Dana pamit.
- Skrip cadangan Dana melanjutkan ke taktik berikutnya yang belum dipakai (tidak lagi menanyakan alasan yang sudah dijawab), lalu menutup panggilan setelah taktik habis.
- Saat lawan bicara keluar, panggilan tidak langsung ditutup: recap diputar dulu ke penelepon. Bila penelepon menutup telepon, panggilan langsung berakhir seperti sebelumnya.
- Callback status conference langsung dibalas 204; penambahan lawan & pelatih berjalan di latar belakang.
- Nomor telepon di log selalu ditampilkan sebagai `***` + 2–4 digit terakhir; tujuan penelepon/HandoffData tidak lagi dicatat mentah (hanya nama field + panjang).
- Caller ID kosong/`anonymous`/`unknown` berbagi satu kuota harian dan mendapat pesan sopan bila kuota habis.
- Bila LLM pelatih gagal atau lebih dari 2,5 dtk, pelatih memakai aturan kata kunci playbook, tetapi tidak lagi mengirim bisikan umum "Tetap tegas. Minta nomor konfirmasi." dan diam setelah pembatalan diproses.
- Contoh env: `REPO_URL` di `.env.example` dan `deploy/second-ear.env.example` kini berisi URL repo asli, dan `.env.example` mendokumentasikan `SEND_DIGITS_USER` opsional untuk `pnpm call-me`.

### Added
- CI GitHub Actions (`.github/workflows/ci.yml`): setiap push ke `main` dan pull request menjalankan `pnpm typecheck` dan `pnpm test` di Node 26 + pnpm 11, tanpa secret.
- Log latensi satu baris per giliran Dana, mis. `[mock <id>] reply turn 2: llm (1830 ms, filler=no)` (sumber llm/script, ms, apakah kalimat pengisi dipakai; tanpa isi transkrip), sejajar dengan log keputusan pelatih `[coach <id>] decision turn N`.
- Tanda terima kini menampilkan waktu dibuat (UTC), playbook, versi format, tawaran yang diterima, serta jenis dan sumber tiap komitmen (dicatat pelatih / diekstrak AI); semua nilai tetap di-escape.
- Penelepon ke nomor Twilio disapa AI intake (ConversationRelay) yang menanyakan tujuan, lalu dipindahkan ke Conference per sesi (`se-<sessionId>`).
- Lawan bicara tiruan "Dana dari FlexFit" (Claude `claude-haiku-5-5`, dengan skrip cadangan bila LLM tidak tersedia) untuk latihan batal langganan/refund.
- Pelatih yang membisiki hanya penelepon (Conference coaching) setelah tiap kalimat lawan; bisikan tidak bisa terpotong.
- Dukungan bahasa: caller ID +62 mendapat Bahasa Indonesia, lainnya Bahasa Inggris; bisa dipaksa via `FORCE_LANGUAGE`.
- Pengaman: maks 6 menit per panggilan, 3 panggilan per nomor per hari, kill switch `SECOND_EAR_DISABLED=1`, validasi signature Twilio, nomor telepon di-mask di log.
- Script `setup-twilio` (TwiML App mock & coach, opsi `--number`) dan `simulate` (uji alur lengkap tanpa Twilio).
- Batas total panggilan per hari (`MAX_TOTAL_CALLS_PER_DAY`, default 25) dan sesi bersamaan (`MAX_CONCURRENT`, default 2); penelepon berlebih mendengar pesan "jalur sibuk".
- Kill switch bisa dinyalakan tanpa restart lewat file `.second-ear-disabled`.
- Sesi yang sudah berakhir dihapus otomatis setelah 7 hari (`SESSION_TTL_DAYS`).
- Artefak deploy: `Containerfile`, quadlet podman rootless, contoh env non-rahasia, dan server block nginx untuk domain sebelumnya di belakang Cloudflare (panduan di `deploy/README.md`). Rahasia masuk lewat podman secret.
- Script `call-me`: Twilio menelepon HP pengguna (default `HP_USER`, Bahasa Indonesia; opsi `--to`, `--lang`, `--dry-run`) lalu menjalankan alur yang sama. Server memakai nomor yang dituju sebagai identitas penelepon hanya bila `Direction=outbound-api` dan penanda `direction=outbound-callme` ada; batas panggilan tetap berlaku.
- Pelatih berbasis AI (M3): tiap kalimat Dana diputuskan oleh Claude (`claude-haiku-5-5`, thinking mati, output terstruktur lewat tool) dengan konteks tujuan penelepon, fakta yang sudah didapat, dan 12 giliran terakhir berlabel pembicara. Bawaannya diam; bisikan maksimal ~12 kata dalam bahasa sesi. Model bisa diganti lewat `COACH_MODEL`.
- Label taktik: taktik retensi yang baru muncul disebut sekali di awal bisikan, mis. "Taktik: diskon retensi. Tolak, minta batal hari ini." (diskon, cuti, harus datang ke cabang, biaya pembatalan, mengulur waktu, rasa bersalah, tanya alasan).
- Checklist penutup: saat Dana memberi konfirmasi atau pamit, pelatih meminta yang belum didapat (nomor konfirmasi, tanggal tagihan terakhir, konfirmasi tertulis lewat email, nama petugas), mengingatkan bila pembatalan belum terjadi, atau bilang "Semua lengkap, boleh tutup."
- Penjadwal bisikan: tidak berbisik saat penelepon bicara (menunggu jeda 700 ms), membuang bisikan basi (>6 dtk atau Dana sudah bicara lagi), jeda minimal 8 dtk antar bisikan kecuali yang mendesak.
- `pnpm simulate --replay [--stub] [--scenario …]`: memutar transkrip skenario (telepon uji 3, biaya pembatalan, penelepon mengalah ke diskon, Dana pamit tanpa nomor konfirmasi, contoh bahasa Inggris) lewat pelatih tanpa Twilio, mencetak keputusan dan latensi per giliran.
- Log debug `LOG_TRANSCRIPT=1` (default mati, berisi ucapan penelepon): mencatat apa yang didengar leg lawan tiruan dan pelatih (`heard: …`) serta event `interrupt`. Bisikan yang dilewati selalu dicatat beserta alasannya.
- Pelatih membaca ucapan penelepon sendiri: penerimaan tawaran yang eksplisit ("saya terima", "boleh, saya ambil", "oke diskonnya", "I'll take", "I accept") dicatat sebagai `outcome = "accepted-offer"`; pelatih berhenti mendesak pembatalan, memberi satu konfirmasi ringan, lalu saat penutupan meminta harga normal setelah promo, tanggal akhir promo, dan nomor referensi tawaran. Jawaban ragu ("Boleh?", "Dicoba dulu.") hanya mendapat satu bisikan "Masih mau batal? Tegaskan."; "tidak jadi, saya tetap mau batal" mengembalikan alur pembatalan.
- Skenario replay `accept` (penelepon menerima diskon, dari telepon 2a99dccf9f70) dan `hesitate` (ragu lalu tetap batal); replay gagal bila ada bisikan terkirim lebih dari 8 kata dan mencetak distribusi jumlah kata.
- Recap lisan di akhir panggilan (M4, tanpa SMS): setelah Dana keluar, pelatih menyebut maksimal 3 poin hasil (batal: nomor konfirmasi dieja, tagihan terakhir, konfirmasi tertulis/petugas; terima tawaran: tawaran, akhir promo + harga setelahnya, nomor referensi; selain itu "belum ada pembatalan" + taktik), lalu kode tanda terima 6 karakter yang dieja dua kali. Konferensi ditutup setelah recap, paling lama 25 dtk setelah Dana keluar.
- Halaman tanda terima `/r/<kode>` dalam bahasa sesi: hasil, komitmen + tenggat + nomor (beserta kutipan kalimat Dana dan detiknya), timeline transkrip dengan bisikan dan label taktik, serta disclaimer demo. Tanpa nomor telepon, CallSid, atau id sesi. Kode memakai alfabet tanpa 0/O/1/I/L; kode salah/kedaluwarsa mendapat 404 yang sama; dibatasi 20 permintaan/menit per IP.
- Komitmen di tanda terima hanya dari nilai yang benar-benar diucapkan Dana. Ringkasan opsional oleh `RECEIPT_MODEL` (default `claude-sonnet-5-5`, timeout 12 dtk) ditolak bila menyebut angka yang tidak ada di panggilan; bila gagal, ringkasan deterministik dipakai.
- Tanda terima disimpan sebagai file JSON di `RECEIPT_DIR` (container: `/app/data/receipts`), tetap ada setelah restart dan dihapus setelah 7 hari.
- `pnpm simulate --replay` membuat tanda terima per skenario, mencetak recap dan URL `/r/<kode>` lokal, serta memeriksa halaman 200 dan kode salah 404.
- Halaman landing publik `/` (M6, Bahasa Inggris): pitch, nomor demo, cara kerja 3 langkah, skenario "Dana from FlexFit Retention", catatan privasi, dan link repo (`REPO_URL`). Dirender di server dengan CSP ketat tanpa inline script.
- Tombol "Call from browser" (Twilio Voice JS SDK, disajikan dari `node_modules` di `/static/twilio-voice.min.js`, tanpa CDN): tombol Call/Hang up, status, timer, indikator mic, dan pesan jelas bila izin mikrofon ditolak. Pilihan bahasa hanya en-US/id-ID.
- `POST /api/token`: Access Token Voice (TTL 10 menit, hanya panggilan keluar lewat `TWIML_APP_BROWSER_SID`, identity acak yang hanya bisa dipakai untuk satu panggilan). Dibatasi 5 permintaan/10 menit per IP (`X-Real-IP`) dan memakai pengaman yang sama; bila kuota habis dibalas 429 dengan pesan sopan. Cloudflare Turnstile opsional (`TURNSTILE_SITE_KEY` + `TURNSTILE_SECRET`). Fitur mati otomatis dan tombol disembunyikan bila `TWILIO_API_KEY_SID`/`TWILIO_API_KEY_SECRET`/`TWIML_APP_BROWSER_SID` kosong.
- Rute `/twiml/browser` (voice URL TwiML App browser, signature Twilio tetap divalidasi) masuk ke alur intake yang sama. Penelepon `client:` berbagi satu kuota harian browser (`MAX_BROWSER_CALLS_PER_DAY`, default 15) dan selalu mode demo.
- Anggaran biaya harian (`DAILY_BUDGET_USD`, default $2): durasi tiap sesi × tarif per jenis (`COST_PER_MIN_PSTN_USD` 0,154, `COST_PER_MIN_BROWSER_USD` 0,14) disimpan di file JSON (`BUDGET_FILE`, container: `/app/data/budget.json`, tulis atomik) sehingga tidak ter-reset saat restart. Bila habis, panggilan baru mendengar pesan sopan (Inggris/Indonesia) dan landing menampilkan "Demo capacity reached for today".
- Cek saldo Twilio tiap 10 menit: di bawah `MIN_BALANCE_USD` (default 3) kill switch otomatis menyala dan dicatat sebagai error (`BALANCE_CHECK=0` untuk mematikan).
- `GET /api/status` publik: `{open, browser}` tanpa angka sensitif.
- `setup-twilio --browser` membuat/memperbarui TwiML App `second-ear-browser`; panduan API key dan podman secret `second-ear-twilio-api-secret` di `deploy/README.md`.

### Fixed
- Bisikan pelatih tidak lagi hilang bila Dana sudah bicara lagi sebelum bisikan terkirim (sering di panggilan browser, karena penelepon menjawab cepat dan keputusan pelatih ~1 dtk): bisikan ditahan sampai pelatih memutuskan kalimat Dana yang baru, lalu diganti bisikan giliran baru (tidak pernah dua), dibuang bila pelatih memilih diam, atau dikirim di jeda setelah kalimat baru bila keputusan itu gagal. Bisikan lama tidak pernah terkirim saat keputusan baru masih berjalan, sehingga bisikan baru tidak terbuang cooldown karenanya; setelah relay ditutup tidak ada bisikan atau timer yang tersisa. Bisikan juga langsung dianggap jatuh tempo begitu penelepon bicara setelah kalimat Dana (tidak menunggu estimasi durasi TTS). Batas umur 6 dtk dan cooldown 8 dtk tetap berlaku; log baru `whisper for turn N carried to the pause after turn M` (tanpa isi transkrip).
- Dana tidak lagi "bicara" setelah relay ditutup: balasan LLM yang dibatalkan karena penutupan tidak lagi jatuh ke kalimat skrip yang dikirim ke socket tertutup, ditulis ke transkrip, dibisiki pelatih, atau memasang timer penutup baru. Pembatalan ini dicatat sebagai log biasa (`dropped (relay closed, …)`), bukan error.
- Webhook TwiML App yang datang terlambat (setelah leg dianggap timeout dan ditutup) tidak lagi bisa mengambil slot Dana/pelatih sesi berikutnya: slot yang timeout dikarantina dan role lock ditahan ±10 dtk, webhook telat ditolak dan CallSid-nya dipensiunkan; webhook dengan `?sessionId=` sesi lain juga ditolak.
- Pelatih tidak lagi menyuruh penelepon membatalkan setelah penelepon menerima diskon (telepon 2a99dccf9f70), dan bisikan tidak lagi 12–14 kata.
- Pelatih tidak lagi berbisik sebelum percakapan dimulai (sapaan Dana tidak dibisiki).
- Pelatih tidak lagi menyuruh "minta dibatalkan lewat telepon" ketika Dana dalam kalimat yang sama sudah memproses pembatalan dan memberi nomor konfirmasi.
- `pnpm simulate`: penantian pesan yang sudah timeout tidak lagi "memakan" pesan berikutnya.
- Dana (LLM) tidak lagi gagal dengan `stop_reason=max_tokens` tanpa teks atau terpotong di tengah kalimat. Penyebabnya: thinking adaptif bawaan `claude-haiku-5-5` menghabiskan seluruh anggaran token. Thinking kini dimatikan, anggaran dinaikkan ke 200 token, dan balasan dibatasi maksimal 2 kalimat utuh.
- `pnpm simulate` mengirim `ApplicationSid` pada webhook TwiML App, sesuai pencocokan leg yang baru.
- Pada panggilan nyata, lawan tiruan dan pelatih kini benar-benar masuk conference. Twilio membuat dua call untuk participant `app:AP…`: CallSid webhook TwiML App berbeda dari CallSid participant. Slot pending kini diklaim per peran + `ApplicationSid`, dan kedua SID disimpan. Webhook tanpa slot pending, dengan ApplicationSid salah, atau untuk slot yang sudah diklaim tetap ditolak. Hint `?sessionId=` hanya dipakai bila `APP_LEG_SESSION_PARAM=1`.
- Error 20404 saat menutup conference/leg yang sudah selesai dicatat sebagai info, bukan error.
- Dua penelepon bersamaan tidak lagi bisa tertukar lawan/pelatih: leg AI dipanggil satu per satu per peran sampai webhook-nya terklaim (timeout 5 detik).
- Bila penelepon menutup telepon saat leg AI sedang dipanggil, leg itu langsung ditutup dan leg berikutnya tidak dibuat (tidak ada leg yatim yang memakan kredit).
- Gagal menambah leg tidak lagi meninggalkan antrean pencocokan yang basi.
- Kalimat penolakan/retensi Dana ("can't be canceled over the phone", "nomor konfirmasi hanya bisa di cabang", "ada lagi yang bisa saya tawarkan?") tidak lagi dianggap pembatalan selesai atau penutupan, sehingga tidak ada bisikan checklist di tengah panggilan. Pembatalan baru dianggap selesai setelah Dana menyebut nomor konfirmasi.
- Fakta dari LLM pelatih (nomor konfirmasi, nama, tanggal, dll.) hanya dicatat bila memang muncul di kalimat Dana terakhir; LLM tidak bisa menandai pembatalan selesai.
- "Konfirmasi tertulis" tidak lagi tercatat dari kalimat blokade kanal (mis. "Anda harus kirim email ke cabang", "tidak bisa kami kirim lewat email"); hanya dari janji kirim yang afirmatif.
- Bisikan tidak lagi tertahan selamanya bila setelah `interrupt` datang `prompt` kosong; status "penelepon bicara" juga lepas otomatis setelah 4 dtk.
- Panggilan demo tidak lagi berakhir sebelum bisikan checklist penutup selesai diucapkan; akhir panggilan menunggu bisikan itu (maks 8 dtk lebih lama).
- Prioritas mendesak dari LLM dibatasi untuk angka/komitmen penelepon dan permintaan data sensitif; bisikan yang bahasanya tidak sesuai sesi diganti aturan kata kunci.
- Bila webhook lawan tiruan tidak datang dalam 5 detik, leg-nya ditutup dan sesi diakhiri, jadi penelepon tidak lagi menunggu sendirian di conference sampai 6 menit. Pelatih dicoba ulang sekali, lalu sesi diakhiri.
- Permintaan REST penambahan leg yang menggantung diputus setelah 15 detik, jadi tidak lagi menahan penelepon lain. Leg yang telanjur terbuat ditutup.
- Penelepon yang menutup telepon sebelum masuk conference langsung membebaskan slot sesi bersamaan. Ini memakai Status Callback nomor `/status/call` yang dipasang oleh `setup-twilio --number`. Tanpa callback itu, slot bebas otomatis setelah 90 detik.
- Webhook terlambat dari leg lawan/pelatih yang sudah ditutup (atau tidak terklaim sesi mana pun) kini hanya mendapat `<Hangup/>` tanpa token relay, dan tidak bisa lagi merebut slot leg sesi lain.
- Bila dua soket pelatih tersambung ke satu sesi, hanya yang terbaru dipakai dan yang lama ditutup; soket dari leg yang sudah ditutup ditolak.
- File kill switch yang tidak bisa dibaca (mis. izin folder salah) kini dicatat sebagai error di log, tidak lagi diabaikan diam-diam.
- Deploy: health check dipindah ke quadlet (image OCI dari `podman build` membuang `HEALTHCHECK`) dan me-restart container bila gagal; user container dipetakan ke user host (`UserNS=keep-id`) agar folder data bisa dibaca/ditulis.
- Recap tidak lagi terpotong oleh penutupan konferensi: estimasi durasi menambah 300 ms per karakter yang dieja. Bila recap tidak muat dalam 25 dtk, poin hasil dikurangi dari belakang, sedangkan ejaan kode (dua kali) tetap utuh.
- Angka di tanda terima tidak lagi dianggap "diucapkan Dana" hanya karena merupakan bagian dari angka lain (mis. "5" di "150"); pencocokan kini memakai batas digit. Aturan yang sama berlaku untuk fakta ledger pelatih.
- File sementara tanda terima yang tertinggal (penyimpanan terputus) dihapus setelah 1 jam.

### Security
- Koneksi WebSocket ConversationRelay wajib membawa signature Twilio yang valid atau token sesi; ukuran pesan dan jumlah koneksi dibatasi.
- `SKIP_SIGNATURE=1` diabaikan saat `NODE_ENV=production` dan memunculkan peringatan keras di log.
- Token di URL WebSocket kini sekali pakai, terikat ke satu jalur relay, dan kedaluwarsa setelah 10 menit.
- Container berjalan tanpa capability (`DropCapability=ALL`, `NoNewPrivileges=true`); nginx tidak mencatat URL relay (berisi token) di access log.
- Tombol browser lebih sulit dipakai untuk menguras anggaran:
  - `POST /api/token` dibatasi per IP per hari (`BROWSER_TOKENS_PER_IP_PER_DAY`, default 4); IPv6 dihitung per /64.
  - Sub-anggaran browser `BROWSER_BUDGET_USD` (default $1,20 dari $2) membuat jalur telepon tetap buka saat kuota browser habis.
  - Di production (`NODE_ENV=production`) tombol browser hanya aktif bila Cloudflare Turnstile lengkap (`TURNSTILE_SITE_KEY` + secret `TURNSTILE_SECRET`). Bila tidak lengkap, browser call dimatikan dan dicatat sebagai error. Override: `ALLOW_BROWSER_WITHOUT_TURNSTILE=1`. Bila hanya satu nilai Turnstile terisi, server memberi peringatan saat start.
- Intake (ConversationRelay tanpa `timeLimit`) kini punya batas waktu server: panggilan yang belum masuk conference setelah `INTAKE_MAX_SECONDS` (default 90) ditutup lewat REST, sesinya diakhiri, dan biayanya dicatat dari durasi nyata.
- Pengaman biaya kini fail-closed bila datanya tidak bisa dipercaya:
  - File anggaran rusak atau tak terbaca dianggap anggaran hari itu sudah habis dan dicatat sebagai error.
  - Penghitung `CallLimiter` (total, per nomor, bucket browser, per IP) kini disimpan di `LIMITS_FILE` (container: `/app/data/limits.json`, tulis atomik, IP disimpan sebagai hash) sehingga tidak ter-reset saat restart. File yang rusak juga fail-closed sampai 00:00 UTC.
- Saldo Twilio dicek dengan Auth Token akun, bukan API key. Setelah 3 kegagalan beruntun, kegagalan dicatat sebagai error. Dengan `BALANCE_FAIL_CLOSED=1` (default 0), panggilan baru ditolak sampai cek saldo berhasil lagi.
- Saat SIGTERM/SIGINT, sesi yang masih berjalan dicatat ke anggaran (estimasi sampai saat itu) dan file penghitung disimpan sebelum proses keluar.
- `POST /api/token`:
  - Body JSON rusak dibalas JSON 400 `{error, message}` (body terlalu besar → 413), dan `app.js` menampilkan pesan yang ramah.
  - Semua respons `/api/*` dan 404 `/static/*` memakai `Cache-Control: no-store`.
- CSP `media-src` menambahkan `https://media.twiliocdn.com`. Hasil pengecekan source SDK 2.19: `wss://voice-js.<edge>.twilio.com` dan `https://eventgw.twilio.com` sudah tercakup wildcard `*.twilio.com`.
- Daftar identitas browser yang belum dipakai dibatasi 500 entri (yang terlama dibuang) dan tetap dipangkas berdasarkan waktu.
- Batas permintaan `/r/<kode>` tidak bisa lagi diakali dengan header palsu: app hanya membaca `X-Real-IP`, dan hanya dari proxy tepercaya (loopback, atau `TRUST_PROXY=1` di quadlet). Nginx menimpa `X-Forwarded-For` dengan `$remote_addr` dan mengosongkan `CF-Connecting-IP`. Permintaan pertama mencatat alamat peer sekali, untuk verifikasi di server.
- Webhook TwiML App tanpa hint `?sessionId=` yang CallSid-nya sudah terikat ke sesi lain tidak lagi bisa mengklaim satu-satunya slot pending; webhook pertama untuk slot itu tetap diklaim seperti biasa.
- Log tidak lagi membocorkan isi percakapan atau body webhook:
  - Baris `[mock <id>] Dana: …` hanya dicatat bila `LOG_TRANSCRIPT=1`.
  - Kegagalan LLM Dana hanya mencatat nama error + status HTTP, bukan pesan error SDK.
  - Log webhook `/twiml/mock` dan `/twiml/coach` hanya menampilkan nilai `CallSid`, `ParentCallSid`, `CallStatus`, `Direction`, `ApplicationSid`, `sessionId`; field lain hanya nama + panjang.
