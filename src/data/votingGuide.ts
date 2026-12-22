import type { IconName } from '../components/LucideIcon'

export type GuideStep = { icon: IconName; emoji: string; title: string; description: string }
export type GuideFaq = { question: string; answer: string }

/** How voting works, for every page that explains it (landing, /panduan, /dashboard/bantuan). TPS rules: docs/tps-flow.md. */
export const onlineSteps: GuideStep[] = [
  { icon: 'lock', emoji: '🔐', title: 'Masuk', description: 'Gunakan NIM/NIDN/NIP dan password. Akun belum aktif? Aktifkan dulu dengan kode dari panitia.' },
  { icon: 'users', emoji: '👤', title: 'Pilih Kandidat', description: 'Baca visi dan misi, lalu pilih kandidat yang Anda dukung.' },
  { icon: 'shieldCheck', emoji: '🛡️', title: 'Konfirmasi Suara', description: 'Periksa pilihan Anda, lalu kirim. Suara yang sudah dikirim tidak dapat diubah.' },
  { icon: 'pencil', emoji: '✍️', title: 'Tanda Tangan', description: 'Bubuhkan tanda tangan digital. Layar terakhir memastikan suara Anda sudah tercatat.' },
]

export const tpsSteps: GuideStep[] = [
  { icon: 'mapPin', emoji: '📍', title: 'Datang ke TPS', description: 'Bawa ponsel dan identitas Anda, lalu masuk dengan akun yang sudah aktif.' },
  { icon: 'smartphone', emoji: '📲', title: 'Check-in', description: 'Pindai QR yang ditempel di TPS, atau tunjukkan QR check-in di dashboard Anda kepada petugas.' },
  { icon: 'shieldCheck', emoji: '🪪', title: 'Tunggu Persetujuan', description: 'Petugas memeriksa identitas Anda, lalu menyetujui check-in.' },
  { icon: 'ballot', emoji: '🗳️', title: 'Pilih di Ponsel Anda', description: 'Pilih kandidat dan kirim suara dari ponsel Anda dalam 15 menit setelah disetujui.' },
  { icon: 'checkCircle', emoji: '✅', title: 'Selesai', description: 'Layar menampilkan waktu dan TPS tempat suara Anda tercatat.' },
]

export const votingFaqs: GuideFaq[] = [
  {
    question: 'Apa syarat untuk memilih?',
    answer: 'Nama Anda ada di daftar pemilih dan akun Anda sudah aktif. Panitia membuat akun dari daftar pemilih, jadi Anda tidak perlu mendaftar sendiri.',
  },
  {
    question: 'Bagaimana cara mengaktifkan akun?',
    answer:
      'Minta kode aktivasi kepada panitia, lalu buat password Anda di halaman aktivasi. Kode hanya untuk satu akun, dipakai satu kali, dan berlaku 7 hari. Setelah itu masuk dengan NIM/NIDN/NIP dan password Anda.',
  },
  {
    question: 'Bagaimana jika saya lupa password?',
    answer: 'Hubungi panitia untuk meminta kode reset, lalu buat password baru di halaman reset password. Kode reset berlaku 15 menit.',
  },
  {
    question: 'Apa beda memilih online dan di TPS?',
    answer:
      'Keduanya memakai akun Anda di perangkat sendiri. Online dapat dilakukan dari mana saja. Di TPS, petugas memeriksa identitas Anda dan menyetujui check-in sebelum Anda memilih. Setiap pemilih hanya dapat memilih satu kali.',
  },
  {
    question: 'Bagaimana jika check-in di TPS tidak selesai?',
    answer:
      'Permintaan check-in berlaku 10 menit, dan setelah disetujui Anda punya 15 menit untuk memilih. Jika waktunya habis, check-in lagi. Saat pemungutan suara ditutup, semua check-in yang belum selesai hangus dan suaranya tidak tercatat.',
  },
  {
    question: 'Apakah pilihan saya rahasia?',
    answer:
      'Ya. Data pemilih dan surat suara elektronik disimpan terpisah tanpa penghubung. Bukti yang Anda terima hanya menyatakan bahwa suara tercatat, kapan, dan lewat cara apa, bukan pilihan Anda.',
  },
  {
    question: 'Bisakah saya mengubah pilihan setelah memilih?',
    answer: 'Tidak. Suara yang sudah dikirim bersifat final.',
  },
  {
    question: 'Kapan hasil pemilihan dapat dilihat?',
    answer: 'Setelah pemungutan suara ditutup dan seluruh suara disegel. Selama pemungutan suara berlangsung, perolehan kandidat tidak ditampilkan kepada siapa pun.',
  },
  {
    question: 'Siapa yang bisa saya hubungi jika ada masalah?',
    answer: 'Hubungi panitia melalui halaman Kontak atau pengumuman resmi kampus.',
  },
]
