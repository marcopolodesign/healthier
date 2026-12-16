import { useNavigate, useLocation } from 'react-router-dom'
import { House, Calendar, FolderOpen, User, ShoppingBag } from '@phosphor-icons/react'
import { farmaciaVisible } from '../../lib/featureFlags'

// 'ia' tab removed for now (2026-07-27, Mateo's request) — /paciente/ia route
// stays intact, just no bottom-nav shortcut to it.
// 'farmacia' vuelve a la barra (2026-12-16, Mateo) detrás del mismo gate que el
// resto de farmacia (`farmaciaVisible`): aparece entre Bóveda y Perfil cuando
// farmacia está prendida para esa cuenta, y no deja hueco cuando no.
const TABS = [
  { id: 'home',     path: '/paciente/dashboard',  icon: House,        label: 'Inicio'    },
  { id: 'agenda',   path: '/paciente/consultas',   icon: Calendar,     label: 'Turnos'    },
  { id: 'boveda',   path: '/paciente/documentos',  icon: FolderOpen,   label: 'Bóveda'    },
  { id: 'perfil',   path: '/paciente/perfil',      icon: User,         label: 'Perfil'    },
]

const TAB_FARMACIA = { id: 'farmacia', path: '/paciente/farmacia', icon: ShoppingBag, label: 'Farmacia' }

export default function PatientBottomNav({ className = '', profile }) {
  const navigate = useNavigate()
  const { pathname } = useLocation()

  const tabs = farmaciaVisible(profile)
    ? [...TABS.slice(0, 3), TAB_FARMACIA, ...TABS.slice(3)]
    : TABS
  const activeId = tabs.find(t => pathname.startsWith(t.path))?.id

  return (
    <nav className={`flex items-center justify-between px-8 pt-3.5 pb-6 ${className}`}>
      {tabs.map(tab => {
        const active = tab.id === activeId
        return (
          <button
            key={tab.id}
            onClick={() => navigate(tab.path)}
            // Anclaje de los tours guiados (`useTourGuiado`). Contrato
            // explícito: sin él, el paso que señala esta pestaña se queda sin
            // foco y el globo se va al centro.
            data-tour={`pac-nav-${tab.id}`}
            className={`flex flex-col items-center gap-1 transition-all duration-200 px-3 ${active ? 'text-brand' : 'text-gray-400 hover:text-gray-500'}`}
          >
            <tab.icon
              className={`h-[22px] w-[22px] transition-transform duration-200 ${active ? 'scale-110' : ''}`}
              weight={active ? 'fill' : 'regular'}
            />
            <span className={`text-[10px] font-medium tracking-wide ${active ? 'text-brand' : 'text-gray-400'}`}>
              {tab.label}
            </span>
          </button>
        )
      })}

    </nav>
  )
}
