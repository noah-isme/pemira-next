import { useState } from 'react'
import { votingFaqs } from '../data/votingGuide'
import '../styles/FAQSection.css'


const FAQSection = (): JSX.Element => {
  const [openIndex, setOpenIndex] = useState<number | null>(null)

  const toggleFAQ = (index: number) => {
    setOpenIndex((current) => (current === index ? null : index))
  }

  return (
    <section className="faq" id="faq">
      <div className="faq-container">
        <h2 className="section-title">Pertanyaan Umum</h2>

        <div className="faq-list">
          {votingFaqs.map((faq, index) => (
            <div key={faq.question} className={`faq-item ${openIndex === index ? 'open' : ''}`}>
              <button className="faq-question" onClick={() => toggleFAQ(index)} type="button">
                <span>{faq.question}</span>
                <span className="faq-icon">{openIndex === index ? '−' : '+'}</span>
              </button>
              {openIndex === index && (
                <div className="faq-answer">
                  <p>{faq.answer}</p>
                </div>
              )}
            </div>
          ))}
        </div>
      </div>
    </section>
  )
}

export default FAQSection
