import AdminLayout from '../components/admin/AdminLayout'
import { LucideIcon, type IconName } from '../components/LucideIcon'
import '../styles/AdminFlowGuide.css'

type FlowStep = {
  label: string
  detail: string
  icon?: IconName
}

type FlowTrack = {
  title: string
  subtitle: string
  badge: string
  tone: 'purple' | 'blue' | 'green' | 'orange'
  steps: FlowStep[]
}

const flowTracks: FlowTrack[] = [
  {
    title: 'Alur Besar PEMIRA',
    subtitle: 'Ringkasan ujung-ke-ujung',
    badge: 'LEVEL 1',
    tone: 'purple',
    steps: [
      { label: 'Impor Daftar Pemilih', detail: 'Panitia mengimpor DPT; akun pemilih dibuat otomatis.', icon: 'fileCheck' },
      { label: 'Aktivasi Akun', detail: 'Pemilih membuat password dengan kode sekali pakai dari panitia.', icon: 'lock' },
      { label: 'Pemungutan Suara', detail: 'Online, atau di TPS lewat ponsel pemilih setelah check-in disetujui.', icon: 'calendar' },
      { label: 'Tutup & Segel', detail: 'Voting ditutup, lalu suara online dan TPS disegel bersama.', icon: 'shieldCheck' },
      { label: 'Publikasi Hasil', detail: 'Hasil terbuka untuk umum setelah penyegelan berhasil.', icon: 'megaphone' },
    ],
  },
  {
    title: 'Akun Pemilih',
    subtitle: 'Impor & aktivasi',
    badge: 'LEVEL 2',
    tone: 'blue',
    steps: [
      { label: 'Unggah Berkas', detail: 'Impor DPT dari menu DPT, lalu periksa pratinjau sebelum menyimpan.', icon: 'fileText' },
      { label: 'Terbitkan Kode', detail: 'Kode aktivasi berlaku 7 hari dan hanya ditampilkan sekali: cetak kartu atau unduh CSV.', icon: 'printer' },
      { label: 'Bagikan Kode', detail: 'Serahkan langsung kepada pemilih yang bersangkutan.', icon: 'ticket' },
      { label: 'Pemilih Aktif', detail: 'Pemilih membuat password dengan kodenya, lalu masuk dengan NIM/NIDN/NIP.', icon: 'checkCircle' },
    ],
  },
  {
    title: 'Voting Online',
    subtitle: 'Portal PEMIRA',
    badge: 'LEVEL 3',
    tone: 'green',
    steps: [
      { label: 'Login', detail: 'Validasi akun & hak pilih.', icon: 'lock' },
      { label: 'Lihat Kandidat', detail: 'Baca profil & program kerja.', icon: 'compass' },
      { label: 'Pilih & Konfirmasi', detail: 'Pemilih mengirim suara, lalu membubuhkan tanda tangan digital.', icon: 'ballot' },
      { label: 'Suara Tercatat', detail: 'Pemilih hanya melihat waktu dan cara memilih, bukan pilihannya.', icon: 'checkCircle' },
    ],
  },
  {
    title: 'Voting TPS',
    subtitle: 'Di ponsel pemilih, tanpa surat suara kertas',
    badge: 'LEVEL 4',
    tone: 'orange',
    steps: [
      { label: 'Check-in', detail: 'Pemilih memindai QR TPS, atau petugas memindai QR pemilih / memasukkan NIM.', icon: 'smartphone' },
      { label: 'Persetujuan Petugas', detail: 'Petugas mencocokkan identitas. Permintaan dari pemindaian QR TPS berlaku 10 menit.', icon: 'shieldCheck' },
      { label: 'Pilih di Ponsel', detail: 'Pemilih mengirim suara dari ponselnya dalam 15 menit setelah disetujui.', icon: 'ballot' },
      { label: 'Selesai', detail: 'Check-in berstatus sudah memilih. Yang belum selesai hangus saat voting ditutup.', icon: 'checkCircle' },
    ],
  },
  {
    title: 'Penutupan & Hasil',
    subtitle: 'Suara online + TPS',
    badge: 'LEVEL 5',
    tone: 'purple',
    steps: [
      { label: 'Tutup Voting', detail: 'Semua cara memilih berhenti dan check-in yang terbuka hangus.', icon: 'lock' },
      { label: 'Segel Suara', detail: 'Sistem memeriksa jumlah suara, lalu menyegelnya. Setelah itu voting tidak dapat dibuka lagi.', icon: 'shieldCheck' },
      { label: 'Hasil Terbuka', detail: 'Perolehan kandidat tampil di halaman Hasil. Tempat memilih dengan kurang dari lima suara digabung.', icon: 'barChart' },
      { label: 'Arsipkan', detail: 'Pemilu yang sudah disegel dapat diarsipkan.', icon: 'folder' },
    ],
  },
]

const AdminFlowGuide = (): JSX.Element => {
  return (
    <AdminLayout title="Panduan Alur Pemilihan">
      <div className="flow-page">
        <header className="flow-hero">
          <div>
            <p className="pill">Panduan</p>
            <h1>Alur Pemilihan PEMIRA</h1>
            <p className="muted">Visual sederhana untuk panitia non-teknis. Ikuti urutannya, tidak perlu membaca diagram kasar.</p>
          </div>
          <button className="btn-outline" type="button" onClick={() => window.history.back()}>
            ◀ Kembali
          </button>
        </header>

        <div className="flow-grid">
          {flowTracks.map((track) => (
            <article key={track.title} className={`flow-card tone-${track.tone}`}>
              <div className="flow-card-head">
                <span className="pill soft">{track.badge}</span>
                <div>
                  <h2>{track.title}</h2>
                  <p className="muted">{track.subtitle}</p>
                </div>
              </div>
              <ol className="flow-steps">
                {track.steps.map((step) => (
                  <li key={step.label} className="flow-step">
                    <div className="step-icon">
                      <LucideIcon name={step.icon ?? 'info'} size={20} />
                    </div>
                    <div className="step-content">
                      <p className="step-label">{step.label}</p>
                      <p className="step-detail">{step.detail}</p>
                    </div>
                  </li>
                ))}
              </ol>
            </article>
          ))}
        </div>

        <section className="flow-callout">
          <div>
            <p className="pill soft">Tips Panitia</p>
            <h3>Checklist cepat</h3>
            <ul>
              <li>Pastikan mode pemilihan (ONLINE/TPS) sesuai jadwal election.</li>
              <li>Siapkan printer QR untuk pemilih TPS dan pastikan scanner berfungsi.</li>
              <li>Jaga hotline bantuan pada hari H untuk kendala login atau QR.</li>
            </ul>
          </div>
          <div className="callout-note">
            <strong>Butuh versi print?</strong>
            <p>Gunakan fitur cetak browser di halaman ini untuk membagikan ke panitia lapangan.</p>
          </div>
        </section>
      </div>
    </AdminLayout>
  )
}

export default AdminFlowGuide
