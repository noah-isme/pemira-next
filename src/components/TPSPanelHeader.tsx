import { useEffect, useRef, useState } from 'react'
import PemiraLogos from './shared/PemiraLogos'
import { usePopup } from './Popup'
import { useSignOut } from '../hooks/useSignOut'

type TPSPanelHeaderProps = {
  operator: { name: string; role: string }
  locationLabel: string
  subtitle?: string
}

const TPSPanelHeader = ({ operator, locationLabel, subtitle }: TPSPanelHeaderProps): JSX.Element => {
  const [openMenu, setOpenMenu] = useState(false)
  const menuRef = useRef<HTMLDivElement | null>(null)
  const { showPopup } = usePopup()
  const signOut = useSignOut()

  useEffect(() => {
    const handleClick = (event: MouseEvent) => {
      if (!menuRef.current) return
      if (!menuRef.current.contains(event.target as Node)) {
        setOpenMenu(false)
      }
    }

    document.addEventListener('mousedown', handleClick)
    return () => document.removeEventListener('mousedown', handleClick)
  }, [])

  const handleLogout = async () => {
    setOpenMenu(false)
    const confirmed = await showPopup({
      title: 'Keluar dari TPS Panel',
      message: 'Keluar dari TPS Panel?',
      type: 'warning',
      confirmText: 'Keluar',
      cancelText: 'Batal'
    })
    if (confirmed) {
      await signOut('/')
    }
  }

  return (
    <header className="tps-panel-header">
      <div className="header-left">
        <div className="brand-line">
          <PemiraLogos size="sm" subtitle="TPS Panel" />
        </div>
        {subtitle && <p className="panel-subtitle">{subtitle}</p>}
      </div>

      <div className="header-right" ref={menuRef}>
        <span className="tps-label">TPS: {locationLabel}</span>
        <button className="panitia-trigger" type="button" aria-expanded={openMenu} onClick={() => setOpenMenu((prev) => !prev)}>
          Panitia: {operator.name}
          <span className="caret">▼</span>
        </button>

        {openMenu && (
          <div className="panitia-dropdown">
            <div className="dropdown-section">
              <span className="dropdown-title">Panitia</span>
              <p className="dropdown-value">{operator.name}</p>
              <p className="dropdown-value muted">{operator.role}</p>
            </div>
            <div className="dropdown-divider" />
            <button className="dropdown-item danger" type="button" onClick={handleLogout}>
              Logout
            </button>
          </div>
        )}
      </div>
    </header>
  )
}

export default TPSPanelHeader
