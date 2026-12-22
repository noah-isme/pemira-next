import { useState } from 'react'
import { useNavigate } from '@/router/compat'
import { useVotingSession } from '../hooks/useVotingSession'
import { useDashboardPemilih } from '../hooks/useDashboardPemilih'
import { LucideIcon } from '../components/LucideIcon'
import { onlineSteps, tpsSteps, votingFaqs } from '../data/votingGuide'
import '../styles/VoterHelp.css'

const VoterHelp = (): JSX.Element => {
  const navigate = useNavigate()
  const { session, mahasiswa } = useVotingSession()
  const dashboardData = useDashboardPemilih(session !== null)
  const [activeTab, setActiveTab] = useState<'online' | 'tps'>('online')
  const [openFaqIndex, setOpenFaqIndex] = useState<number | null>(null)

  const handleBack = () => {
    navigate('/dashboard')
  }

  const toggleFaq = (index: number) => {
    setOpenFaqIndex(openFaqIndex === index ? null : index)
  }

  const voterName = dashboardData.user?.profile?.name || mahasiswa?.nama || 'Pemilih'

  return (
    <div className="voter-help-page">
      {/* Header */}
      <header className="help-header">
        <div className="header-top">
          <button className="back-button" onClick={handleBack}>
            <LucideIcon name="arrowLeft" className="back-icon" size={20} />
          </button>
          <h1 className="header-title">Bantuan</h1>
          <div className="header-spacer"></div>
        </div>
        
        <div className="header-welcome">
          <p className="welcome-text">Halo, <strong>{voterName}</strong></p>
          <p className="welcome-subtitle">Panduan lengkap cara memilih</p>
        </div>
      </header>

      {/* Content */}
      <main className="help-content">
        {/* Method Selector */}
        <div className="method-selector">
          <h2 className="selector-title">Pilih Metode Voting</h2>
          <div className="method-tabs">
            <button 
              className={`method-tab ${activeTab === 'online' ? 'active' : ''}`}
              onClick={() => setActiveTab('online')}
            >
              <LucideIcon name="smartphone" className="tab-icon" size={32} />
              <span className="tab-text">Voting Online</span>
            </button>
            <button 
              className={`method-tab ${activeTab === 'tps' ? 'active' : ''}`}
              onClick={() => setActiveTab('tps')}
            >
              <LucideIcon name="mapPin" className="tab-icon" size={32} />
              <span className="tab-text">Voting di TPS</span>
            </button>
          </div>
        </div>

        {/* Steps */}
        <div className="steps-section">
          <div className="steps-header">
            <h3 className="steps-title">
              <LucideIcon
                name={activeTab === 'online' ? 'smartphone' : 'mapPin'}
                className="steps-title-icon"
                size={24}
              />
              {activeTab === 'online' ? 'Langkah Voting Online' : 'Langkah Voting di TPS'}
            </h3>
            <p className="steps-subtitle">
              {activeTab === 'online' 
                ? 'Memilih langsung dari HP atau laptop Anda'
                : 'Check-in di TPS kampus, lalu memilih di ponsel Anda sendiri'}
            </p>
          </div>

          <div className="steps-list">
            {(activeTab === 'online' ? onlineSteps : tpsSteps).map((step, index) => (
              <div key={index} className="step-card">
                <div className="step-number">{index + 1}</div>
                <div className="step-icon">
                  <LucideIcon name={step.icon} size={22} />
                </div>
                <div className="step-content">
                  <h4 className="step-title">{step.title}</h4>
                  <p className="step-description">{step.description}</p>
                </div>
              </div>
            ))}
          </div>
        </div>

        {/* FAQ Section */}
        <div className="faq-section">
          <div className="faq-header">
            <h3 className="faq-title">
              <LucideIcon name="helpCircle" className="faq-title-icon" size={22} />
              Pertanyaan Umum (FAQ)
            </h3>
            <p className="faq-subtitle">Jawaban untuk pertanyaan yang sering diajukan</p>
          </div>

          <div className="faq-list">
            {votingFaqs.map((faq, index) => (
              <div key={index} className={`faq-item ${openFaqIndex === index ? 'open' : ''}`}>
                <button 
                  className="faq-question"
                  onClick={() => toggleFaq(index)}
                >
                  <span className="question-text">{faq.question}</span>
                  <span className="question-icon">{openFaqIndex === index ? '−' : '+'}</span>
                </button>
                {openFaqIndex === index && (
                  <div className="faq-answer">
                    <p>{faq.answer}</p>
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>

        {/* Quick Actions */}
        <div className="quick-actions">
          <h3 className="actions-title">
            <LucideIcon name="rocket" className="actions-title-icon" size={22} />
            Aksi Cepat
          </h3>
          <div className="actions-grid">
            <button 
              className="action-card"
              onClick={() => navigate('/dashboard/kandidat')}
            >
              <LucideIcon name="users" className="action-icon" size={24} />
              <span className="action-text">Lihat Kandidat</span>
            </button>
            <button 
              className="action-card"
              onClick={() => navigate('/dashboard/riwayat')}
            >
              <LucideIcon name="scroll" className="action-icon" size={24} />
              <span className="action-text">Riwayat Saya</span>
            </button>
            <button 
              className="action-card"
              onClick={handleBack}
            >
              <LucideIcon name="home" className="action-icon" size={24} />
              <span className="action-text">Ke Dashboard</span>
            </button>
          </div>
        </div>
      </main>

      {/* Footer Navigation */}
      <footer className="help-footer">
        <nav className="footer-nav">
          <button className="nav-item" onClick={handleBack}>
            <LucideIcon name="home" className="nav-icon" size={24} />
            <span className="nav-label">Beranda</span>
          </button>
          <button className="nav-item" onClick={() => navigate('/dashboard/kandidat')}>
            <LucideIcon name="users" className="nav-icon" size={24} />
            <span className="nav-label">Kandidat</span>
          </button>
          <button className="nav-item" onClick={() => navigate('/dashboard/riwayat')}>
            <LucideIcon name="scroll" className="nav-icon" size={24} />
            <span className="nav-label">Riwayat</span>
          </button>
          <button className="nav-item active">
            <LucideIcon name="helpCircle" className="nav-icon" size={24} />
            <span className="nav-label">Bantuan</span>
          </button>
          <button className="nav-item" onClick={() => navigate('/dashboard/profil')}>
            <LucideIcon name="user" className="nav-icon" size={24} />
            <span className="nav-label">Profil</span>
          </button>
        </nav>
      </footer>
    </div>
  )
}

export default VoterHelp
