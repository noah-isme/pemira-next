import Header from '../components/Header'
// Must precede FlowGuide (Guide.css): the Vite build emitted StagesSection.css in a shared chunk that loaded before
// this page's own CSS, so Guide.css rules won the cascade on the shared selectors (.step-grid, .step-card, ...).
// Next.js orders stylesheets by import order (visual parity pass, docs/parity/visual-parity.md).
import '../styles/StagesSection.css'
import FlowGuide from '../components/FlowGuide'
import Footer from '../components/Footer'

const Panduan = (): JSX.Element => (
  <div className="app">
    <Header />
    <section className="guide-hero">
      <div className="guide-hero-container">
        <div>
          <h1>Panduan PEMIRA UNIWA</h1>
          <p>Cara memilih secara online atau di TPS dengan langkah yang sederhana.</p>
        </div>
        <a href="/">
          <button className="btn-outline">Kembali ke Beranda</button>
        </a>
      </div>
    </section>
    <FlowGuide />
    <Footer />
  </div>
)

export default Panduan
