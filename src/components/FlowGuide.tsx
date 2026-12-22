import { onlineSteps, tpsSteps, votingFaqs, type GuideStep } from '../data/votingGuide'
import '../styles/Guide.css'

const summaryOptions = [
  {
    icon: '📱',
    title: 'Voting Online',
    description: 'Memilih langsung dari HP atau laptop Anda.',
    action: 'Lihat langkah online',
    href: '#online',
  },
  {
    icon: '📍',
    title: 'Voting di TPS',
    description: 'Check-in di TPS kampus, lalu memilih di ponsel Anda.',
    action: 'Lihat langkah TPS',
    href: '#tps',
  },
]

const StepsSection = ({ id, title, subtitle, steps }: { id: string; title: string; subtitle: string; steps: GuideStep[] }) => (
  <section className="guide-section" id={id}>
    <div className="guide-heading">
      <h2>{title}</h2>
      <p>{subtitle}</p>
    </div>
    <div className="step-grid">
      {steps.map((step) => (
        <div key={step.title} className="guide-card step-card">
          <div className="step-icon">{step.emoji}</div>
          <div className="step-content">
            <h3>{step.title}</h3>
            <p>{step.description}</p>
          </div>
        </div>
      ))}
    </div>
  </section>
)

const FlowGuide = (): JSX.Element => (
  <section className="guide-layout">
    <div className="guide-container">
      <div className="guide-section" id="ringkasan">
        <div className="guide-heading">
          <h2>Ringkasan Cara Memilih</h2>
          <p>Pilih cara yang paling nyaman: online dari perangkat Anda atau datang ke TPS kampus.</p>
        </div>
        <div className="summary-grid">
          {summaryOptions.map((option, index) => (
            <div key={option.title} className="guide-card summary-card">
              <div className="summary-icon">{option.icon}</div>
              <h3>{option.title}</h3>
              <p>{option.description}</p>
              <a className="summary-action" href={option.href}>
                {option.action}
              </a>
              {index === 0 && <div className="summary-divider">atau</div>}
            </div>
          ))}
        </div>
      </div>

      <StepsSection id="online" title="Cara Voting Online" subtitle="Hanya empat langkah singkat." steps={onlineSteps} />

      <StepsSection id="tps" title="Cara Voting di TPS" subtitle="Bawa ponsel Anda. Tidak ada surat suara kertas." steps={tpsSteps} />

      <section className="guide-section" id="rekap">
        <div className="guide-heading">
          <h2>Bagaimana Suara Dihitung?</h2>
          <p>Ringkas, jelas, tanpa detail teknis.</p>
        </div>
        <div className="guide-card recap-card">
          <div className="recap-icon">📊</div>
          <div>
            <h3>Penghitungan Suara</h3>
            <p>Setelah pemungutan suara ditutup, suara online dan TPS disegel dan dihitung bersama. Hasilnya baru tampil di halaman Hasil setelah penyegelan selesai.</p>
          </div>
        </div>
      </section>

      <section className="guide-section" id="faq-mini">
        <div className="guide-heading">
          <h2>FAQ Singkat</h2>
          <p>Jawaban cepat untuk pertanyaan yang paling sering muncul.</p>
        </div>
        <div className="faq-mini">
          {votingFaqs.map((item) => (
            <details key={item.question} className="faq-mini-item">
              <summary>
                <span>{item.question}</span>
                <span className="faq-mini-icon">+</span>
              </summary>
              <p>{item.answer}</p>
            </details>
          ))}
        </div>
      </section>
    </div>
  </section>
)

export default FlowGuide
