import type { Playbook } from "./types.js";

/** Practice scenario: cancel a gym membership against a pushy retention agent. */
export const cancelSubscription: Playbook = {
  id: "cancel-subscription",
  maxOpponentTurns: 8,
  strings: {
    "en-US": {
      title: "Cancel a subscription / get a refund",
      intake: {
        greeting:
          "Hi, this is Second Ear. Let's do a practice call: you'll cancel a gym membership with a retention agent, and I'll whisper tips only you can hear. In one sentence, what outcome do you want?",
        connecting: "Got it. Connecting you now. Good luck.",
        defaultGoal: "Cancel my gym membership today and get a confirmation number.",
      },
      opponent: {
        name: "Dana",
        company: "FlexFit",
        greeting: "Thanks for calling FlexFit, this is Dana from member services. How can I help you today?",
        persona: [
          "You are Dana, a polite but persistent retention agent at FlexFit, a gym chain.",
          "The caller wants to cancel their membership. Try, in order: ask why they want to leave,",
          "offer 50% off for three months, offer a free membership pause, claim cancellation usually",
          "needs an in-person visit. If the caller stays firm through two refusals, agree to cancel",
          "and give confirmation number FF-4821 with the final billing date of the 28th.",
          "This is a practice call. Keep every reply to one or two short spoken sentences, no lists,",
          "no stage directions.",
        ].join(" "),
        fallbackSteps: [
          { line: "I'm sorry to hear that. May I ask why you'd like to cancel?", covers: /\bwhy\b|reason/i },
          {
            line: "I understand. Before you go, I can offer you fifty percent off for the next three months.",
            covers: /discount|percent|% off|half off/i,
          },
          {
            line: "How about a free pause instead? You can freeze your membership for up to three months.",
            covers: /pause|freeze/i,
          },
          { line: "Normally cancellations need to be done in person at your home club.", covers: /in person|home club|visit/i },
          {
            line: "Alright, I can process that for you. Your confirmation number is F F 4 8 2 1, and your final billing date is the 28th.",
            covers: /FF-?\s?4821|F F 4 8 2 1/i,
          },
        ],
        closingLine: "Is there anything else I can help you with today? Thanks for calling FlexFit. Goodbye.",
        fillerLine: "Okay, let me pull that up for you, one moment.",
      },
      coach: {
        greeting: "Coach here. Only you can hear me.",
        rules: [
          // Tips stay <= 6 words: with a 2-word tactic label a whisper is <= 8 words.
          { pattern: /discount|% off|percent off|offer|deal|free month/i, whisper: "Decline. Say: cancel today, please.", tactic: "discount" },
          { pattern: /pause|freeze|hold/i, whisper: "Decline. You want a full cancellation.", tactic: "pause" },
          { pattern: /in person|visit|club|branch|letter|mail|email/i, whisper: "Ask to cancel by phone, now.", tactic: "channel-block" },
          { pattern: /why|reason/i, whisper: "No need to explain. Restate goal.", tactic: "reason" },
          { pattern: /\bfee\b|penalt|termination charge/i, whisper: "Refuse the fee. Cancel without it.", tactic: "fee" },
          { pattern: /confirmation|cancel+ed|processed|billing date/i, whisper: "Repeat the number, ask for email." },
        ],
        defaultWhisper: "Stay firm. Ask for a confirmation number.",
        doneWhen: /FF-?\s?4821|F F 4 8 2 1|goodbye/i,
        llm: {
          brief:
            "The caller wants to cancel a gym membership today and leave with proof: a confirmation number, the final billing date and a written confirmation by email. Help them decline every retention offer politely but firmly and keep the call short.",
          tactics: [
            { code: "reason", label: "Asking why", description: "asks why the caller wants to leave", pattern: /\bwhy\b|reason/i },
            { code: "guilt", label: "Guilt trip", description: "makes the caller feel bad or disloyal", pattern: /sad to see|miss you|loyal|valued member|been with us/i },
            { code: "discount", label: "Retention discount", description: "offers a discount, free months or a better deal", pattern: /discount|% off|percent|free month|deal/i },
            { code: "pause", label: "Pause offer", description: "offers to pause or freeze instead of cancelling", pattern: /pause|freeze|hold/i },
            { code: "channel-block", label: "In-person only", description: "claims cancellation must be done in person, by letter or another channel", pattern: /in person|visit|home club|branch|letter|in writing/i },
            { code: "fee", label: "Cancellation fee", description: "claims a cancellation or early-termination fee", pattern: /\bfee\b|charge you|penalt|termination/i },
            { code: "stall", label: "Stalling tactic", description: "delays: call back later, system down, needs a supervisor, end of contract", pattern: /call back|later|system is down|supervisor|end of (the )?(contract|term)|next month/i },
          ],
          stance: {
            accept: /\b(?:I'll take|I will take|I accept|I'll accept|I'll keep|okay,? the (?:discount|pause)|ok,? the (?:discount|pause)|sign me up|let's do (?:it|that|the (?:discount|pause))|I'll try the (?:discount|pause)|yes,? (?:I'll|I will) (?:take|try))\b/i,
            hesitant: /^(?:maybe|hmm+|um+|really|is it|can I)\b.{0,20}\??$|\b(?:let me think|I'll think|not sure|I guess|might try|try it first)\b/i,
            recommit: /\b(?:changed my mind|still (?:want|like) to cancel|just cancel|no,? (?:please )?cancel|cancel (?:it|my membership) (?:now|today)|I want to cancel)\b/i,
            offerOf: { discount: /discount|% off|percent|deal|price/i, pause: /pause|freeze/i },
          },
          acceptAck: "Okay. Confirm the offer details.",
          hesitantNudge: "Still cancelling? Say it clearly.",
          cancelWords: /cancel|decline|refuse|terminate|don't take/i,
          offerChecklist: { regularPrice: "regular price", promoEndDate: "promo end date", offerReference: "offer reference" },
          closingSignal:
            /anything else (?:(?:I|we) can |to )?(?:help|do for you|assist)|goodbye|thanks for calling|have a (great|nice|good) day|has been (cancel+ed|processed)|I've (cancel+ed|processed)|it's (cancel+ed|done)/i,
          cancelledWhen: /cancel+ed|processed|process that/i,
          checklist: {
            confirmationNumber: "confirmation number",
            finalBillingDate: "final billing date",
            writtenConfirmation: "email confirmation",
            agentName: "agent's name",
          },
          checklistPrefix: "Ask for",
          and: "and",
          checklistDone: "All set. You can hang up.",
          notCancelled: "Not cancelled yet. Ask for confirmation number.",
        },
      },
      receipt: {
        summary: {
          cancelled: "{agent} from {company} confirmed the cancellation of the gym membership.",
          "accepted-offer": "You kept the gym membership and accepted {offer} from {agent} at {company}.",
          unresolved: "The call ended without a confirmed cancellation from {agent} at {company}.",
        },
        labels: {
          confirmationNumber: "Cancellation confirmation number",
          finalBillingDate: "Final billing date",
          writtenConfirmation: "Written confirmation via",
          agentName: "Agent",
          deadline: "Deadline / effective date",
          regularPrice: "Price after the promo",
          promoEndDate: "Promo ends",
          offerReference: "Offer reference number",
        },
        offers: { discount: "the discount", pause: "the membership pause" },
        recap: {
          intro: "Call recap.",
          cancelled: "Cancelled, confirmation number {confirmationNumber}.",
          finalBillingDate: "Final bill on the {finalBillingDate}.",
          writtenConfirmation: "Written confirmation by {writtenConfirmation}.",
          agentName: "Agent: {agentName}.",
          accepted: "You accepted {offer}.",
          promoEndDate: "Promo until {promoEndDate}.",
          promoThen: "Promo until {promoEndDate}, then {regularPrice}.",
          regularPrice: "Regular price {regularPrice}.",
          offerReference: "Reference number {offerReference}.",
          unresolved: "No cancellation was confirmed.",
          tactics: "Tactics used: {tactics}.",
          code: "Receipt code: {code}. Open {host} slash r, then the code. Again: {code}.",
        },
      },
      disclosure:
        "Hello. This call includes an AI assistant that is helping the caller. The caller is on the line and makes all decisions.",
      sessionEnded: "The session has ended. Goodbye.",
    },
    "id-ID": {
      title: "Batal langganan / minta refund",
      intake: {
        greeting:
          "Halo, ini Second Ear. Kita latihan menelepon: Anda akan membatalkan keanggotaan gym dengan petugas retensi, dan saya akan membisikkan tips yang hanya Anda dengar. Dalam satu kalimat, hasil apa yang Anda inginkan?",
        connecting: "Baik. Saya sambungkan sekarang. Semoga berhasil.",
        defaultGoal: "Membatalkan keanggotaan gym hari ini dan mendapat nomor konfirmasi.",
      },
      opponent: {
        name: "Dana",
        company: "FlexFit",
        greeting: "Terima kasih telah menghubungi FlexFit, saya Dana dari layanan anggota. Ada yang bisa saya bantu?",
        persona: [
          "Anda adalah Dana, petugas retensi FlexFit (jaringan gym) yang sopan tetapi gigih.",
          "Penelepon ingin membatalkan keanggotaan. Coba berurutan: tanyakan alasannya, tawarkan diskon",
          "50% selama tiga bulan, tawarkan cuti keanggotaan gratis, katakan pembatalan biasanya harus",
          "datang langsung. Jika penelepon tetap tegas setelah dua penolakan, setujui pembatalan dan",
          "berikan nomor konfirmasi FF-4821 dengan tanggal tagihan terakhir tanggal 28.",
          "Ini panggilan latihan. Setiap jawaban satu atau dua kalimat lisan pendek, tanpa daftar.",
        ].join(" "),
        fallbackSteps: [
          { line: "Sayang sekali. Boleh saya tahu kenapa Anda ingin berhenti?", covers: /kenapa|alasan/i },
          {
            line: "Saya mengerti. Sebelum itu, saya bisa memberi diskon lima puluh persen untuk tiga bulan ke depan.",
            covers: /diskon|potongan|persen/i,
          },
          {
            line: "Bagaimana kalau cuti gratis saja? Keanggotaan bisa dibekukan hingga tiga bulan.",
            covers: /cuti|beku/i,
          },
          { line: "Biasanya pembatalan harus dilakukan langsung di klub Anda.", covers: /langsung|datang ke|di klub/i },
          {
            line: "Baik, saya proses. Nomor konfirmasi Anda F F 4 8 2 1, dan tagihan terakhir tanggal 28.",
            covers: /FF-?\s?4821|F F 4 8 2 1/i,
          },
        ],
        closingLine: "Ada lagi yang bisa saya bantu? Terima kasih telah menghubungi FlexFit. Sampai jumpa.",
        fillerLine: "Baik, sebentar ya, saya cek dulu datanya.",
      },
      coach: {
        greeting: "Pelatih di sini. Hanya Anda yang mendengar saya.",
        rules: [
          // Tips stay <= 6 words: with a 2-word tactic label a whisper is <= 8 words.
          { pattern: /diskon|potongan|persen|penawaran|promo|gratis sebulan/i, whisper: "Tolak. Katakan: saya mau batal.", tactic: "discount" },
          { pattern: /cuti|beku|bekukan|tunda/i, whisper: "Tolak cutinya. Minta batal penuh.", tactic: "pause" },
          { pattern: /langsung|datang|klub|cabang|surat|email/i, whisper: "Minta dibatalkan lewat telepon sekarang.", tactic: "channel-block" },
          { pattern: /kenapa|alasan/i, whisper: "Tak perlu alasan. Ulangi tujuan.", tactic: "reason" },
          { pattern: /biaya (pembatalan|administrasi|penalti)|denda|penalti/i, whisper: "Tolak biayanya. Minta batal gratis.", tactic: "fee" },
          { pattern: /konfirmasi|dibatalkan|diproses|tagihan terakhir/i, whisper: "Ulangi nomornya, minta lewat email." },
        ],
        defaultWhisper: "Tetap tegas. Minta nomor konfirmasi.",
        doneWhen: /FF-?\s?4821|F F 4 8 2 1|sampai jumpa/i,
        llm: {
          brief:
            "The caller wants to cancel a gym membership today and leave with proof: a confirmation number, the final billing date and a written confirmation by email. Help them decline every retention offer politely but firmly and keep the call short.",
          tactics: [
            { code: "reason", label: "Tanya alasan", description: "asks why the caller wants to leave", pattern: /kenapa|alasan/i },
            { code: "guilt", label: "Rasa bersalah", description: "makes the caller feel bad or disloyal", pattern: /sayang sekali|sedih|setia|kehilangan Anda|sudah lama/i },
            { code: "discount", label: "Diskon retensi", description: "offers a discount, free months or a better deal", pattern: /diskon|potongan|persen|promo|gratis sebulan/i },
            { code: "pause", label: "Tawaran cuti", description: "offers to pause or freeze instead of cancelling", pattern: /cuti|beku|bekukan/i },
            { code: "channel-block", label: "Harus cabang", description: "claims cancellation must be done in person, by letter or another channel", pattern: /datang langsung|ke (klub|cabang|outlet)|surat tertulis/i },
            { code: "fee", label: "Biaya batal", description: "claims a cancellation or early-termination fee", pattern: /biaya (pembatalan|administrasi|penalti)|denda|penalti/i },
            { code: "stall", label: "Mengulur waktu", description: "delays: call back later, system down, needs a supervisor, end of contract", pattern: /nanti|telepon (kembali|lagi)|sistem(nya)? (sedang )?(gangguan|error)|atasan|supervisor|akhir kontrak|bulan depan/i },
          ],
          stance: {
            accept:
              /\b(?:saya terima(?! kasih)|terima (?:diskon|tawaran|cuti)\w*|saya ambil|ambil (?:diskon|cuti|tawaran)\w*|(?:oke|ok|iya|ya),? (?:diskon|cuti)\w*|mau coba (?:diskon|cuti|tawaran)\w*|saya setuju|setuju (?:dengan )?(?:diskon|cuti|tawaran)\w*)/i,
            hesitant:
              /^(?:boleh|mungkin|hmm+|eh+|entahlah|gitu ya|begitu ya)\b.{0,20}\??$|\b(?:dicoba dulu|coba dulu|pikir(?:-| )pikir|saya pertimbangkan|nanti saya pikir|bagaimana ya|kurang yakin|ragu)\b/i,
            recommit:
              /\b(?:(?:tidak|nggak|gak|enggak) jadi(?! batal)|tetap (?:mau|ingin) (?:batal|membatalkan|berhenti)|(?<!(?:tidak|nggak|gak|enggak|tak) )(?:mau|ingin) (?:batal|membatalkan|berhenti)|batalkan saja|batal saja)\b/i,
            offerOf: { discount: /diskon|potongan|promo|harga/i, pause: /cuti|beku/i },
          },
          acceptAck: "Oke. Pastikan detail penawarannya.",
          hesitantNudge: "Masih mau batal? Tegaskan.",
          cancelWords: /batal|berhenti|tolak|jangan ambil/i,
          offerChecklist: { regularPrice: "harga normal", promoEndDate: "akhir promo", offerReference: "nomor referensi" },
          closingSignal:
            /ada lagi yang bisa (?:saya |kami )?bantu|sampai jumpa|terima kasih (?:telah|sudah) (?:menghubungi|menjadi)|semoga hari|^selamat (?:pagi|siang|sore|malam)\b|sudah (saya )?(batalkan|proses)|(telah|berhasil|sudah) dibatalkan/i,
          cancelledWhen: /sudah (saya )?(batalkan|proses)|memprosesnya|saya proses|(telah|berhasil|sudah) dibatalkan|pembatalan (Anda )?(sudah|telah|berhasil)/i,
          checklist: {
            confirmationNumber: "nomor konfirmasi",
            finalBillingDate: "tagihan terakhir",
            writtenConfirmation: "konfirmasi email",
            agentName: "nama petugas",
          },
          checklistPrefix: "Sebelum tutup, minta",
          and: "dan",
          checklistDone: "Semua lengkap, boleh tutup.",
          notCancelled: "Belum dibatalkan. Minta batal dan nomor konfirmasi.",
        },
      },
      receipt: {
        summary: {
          cancelled: "{agent} dari {company} mengonfirmasi pembatalan keanggotaan gym.",
          "accepted-offer": "Anda tetap menjadi anggota dan menerima {offer} dari {agent} di {company}.",
          unresolved: "Panggilan berakhir tanpa pembatalan yang dikonfirmasi oleh {agent} dari {company}.",
        },
        labels: {
          confirmationNumber: "Nomor konfirmasi pembatalan",
          finalBillingDate: "Tagihan terakhir",
          writtenConfirmation: "Konfirmasi tertulis lewat",
          agentName: "Petugas",
          deadline: "Tenggat / tanggal berlaku",
          regularPrice: "Harga setelah promo",
          promoEndDate: "Promo berakhir",
          offerReference: "Nomor referensi tawaran",
        },
        offers: { discount: "diskon", pause: "cuti keanggotaan" },
        recap: {
          intro: "Ringkasan panggilan.",
          cancelled: "Dibatalkan, nomor konfirmasi {confirmationNumber}.",
          finalBillingDate: "Tagihan terakhir tanggal {finalBillingDate}.",
          writtenConfirmation: "Konfirmasi tertulis lewat {writtenConfirmation}.",
          agentName: "Petugas: {agentName}.",
          accepted: "Anda menerima {offer}.",
          promoEndDate: "Promo sampai {promoEndDate}.",
          promoThen: "Promo sampai {promoEndDate}, lalu {regularPrice}.",
          regularPrice: "Harga normal {regularPrice}.",
          offerReference: "Nomor referensi {offerReference}.",
          unresolved: "Belum ada pembatalan yang dikonfirmasi.",
          tactics: "Taktik yang dipakai: {tactics}.",
          code: "Kode tanda terima: {code}. Buka {host} garis miring r, lalu kodenya. Sekali lagi: {code}.",
        },
      },
      disclosure:
        "Halo. Panggilan ini melibatkan asisten AI yang membantu penelepon. Penelepon ada di saluran dan membuat semua keputusan.",
      sessionEnded: "Sesi telah berakhir. Sampai jumpa.",
    },
  },
};
