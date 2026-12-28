import { useState, useEffect, useLayoutEffect, useRef } from 'react'
import { Outlet, useLocation } from 'react-router-dom'
import PatientBottomNav from '../components/patient/PatientBottomNav'
import { Bell, X } from '@phosphor-icons/react'
import { notificationService } from '../services/notificationService'
import { track } from '../utils/analytics'
import { PharmacyCartProvider } from '../context/PharmacyCartContext'
import PharmacyCartSheet from '../components/patient/PharmacyCartSheet'
import NecesitasRecetaSheet from '../components/patient/NecesitasRecetaSheet'

const HIDE_NAV_PREFIXES = ['/paciente/sos', '/paciente/ondemand', '/paciente/videollamada', '/paciente/reservar', '/paciente/pago', '/paciente/pagar', '/paciente/turno-confirmado', '/paciente/sala-espera', '/paciente/consulta/review', '/paciente/fastpass', '/paciente/camino']

// SPA client-side navigation doesn't trigger GTM page views on its own —
// fire section_view manually for the 5 sections in Henry's (Hyppo) tracking
// spec. Deliberately NOT derived from PatientBottomNav's TABS: that array is
// nav-display config (drives which tab is highlighted) and no longer has an
// 'ia' entry since the IA shortcut was removed from the bottom nav
// (2026-07-27) — but /paciente/ia is still a real, reachable route and still
// one of the 5 sections the tracking spec wants measured, so it stays listed
// here even though it has no nav tab. Keep section names in sync with
// Henry's spec ('dashboard', not TABS' internal id 'home') if either list changes.
const SECTION_BY_PREFIX = [
  ['/paciente/dashboard', 'dashboard'],
  ['/paciente/consultas', 'agenda'],
  ['/paciente/ia', 'ia'],
  ['/paciente/documentos', 'boveda'],
  ['/paciente/perfil', 'perfil'],
]


export default function PatientMobileLayout({ profile }) {
  const { pathname } = useLocation()
  const [showPushBanner, setShowPushBanner] = useState(false)

  useEffect(() => {
    if (!profile?.id || !notificationService.isSupported()) return
    if (Notification.permission === 'default' && !sessionStorage.getItem('push-dismissed')) {
      setShowPushBanner(true)
    }
  }, [profile?.id])

  useEffect(() => {
    const match = SECTION_BY_PREFIX.find(([prefix]) => pathname.startsWith(prefix))
    if (match) track('section_view', { section: match[1], app_path: pathname, flow: 'paciente' })
  }, [pathname])

  async function enablePush() {
    setShowPushBanner(false)
    await notificationService.subscribe(profile.id)
  }

  const hideNav = HIDE_NAV_PREFIXES.some(p => pathname.startsWith(p))

  // Alto real del banner de notificaciones, para correr el contenido hacia
  // abajo en vez de dejar que se lo coma. Ver el comentario del contenido.
  const bannerRef = useRef(null)
  const [bannerHeight, setBannerHeight] = useState(0)
  useLayoutEffect(() => {
    const el = bannerRef.current
    if (!showPushBanner || hideNav || !el) { setBannerHeight(0); return }
    setBannerHeight(el.offsetHeight)
    const ro = new ResizeObserver(() => setBannerHeight(el.offsetHeight))
    ro.observe(el)
    return () => ro.disconnect()
  }, [showPushBanner, hideNav])

  return (
    <PharmacyCartProvider profile={profile}>
    <div className="h-dvh bg-bg-primary relative overflow-hidden overscroll-none">
      {/* Push notification opt-in banner.
          No se muestra en las pantallas a pantalla completa (las mismas que
          esconden el nav): se monta `absolute top-0 z-[70]` y les tapa el
          botón de volver — el del mapa del camino al consultorio quedaba
          literalmente abajo del banner. */}
      {showPushBanner && !hideNav && (
        <div ref={bannerRef} className="absolute top-0 left-0 right-0 z-[70] bg-brand text-white flex items-center gap-3 px-4 py-3 shadow-lg">
          <Bell size={18} className="shrink-0" />
          <p className="flex-1 text-sm font-medium">Activá notificaciones para recibir confirmaciones de turnos</p>
          <button onClick={enablePush} className="text-xs font-semibold bg-white/20 hover:bg-white/30 px-3 py-1.5 rounded-full transition-colors whitespace-nowrap">Activar</button>
          <button onClick={() => { setShowPushBanner(false); sessionStorage.setItem('push-dismissed', '1') }} className="p-1 hover:bg-white/20 rounded-full transition-colors">
            <X size={14} />
          </button>
        </div>
      )}

      {/* Page content.
          🔴 El contenido arranca DEBAJO del banner, no atrás. Con `inset-0` a
          secas el banner —que es `absolute top-0`— le tapaba el encabezado a
          todas las pantallas del paciente: "Buscar profesional", "Bóveda",
          "Farmacia" y el resto quedaban cortadas por la barra verde. La altura
          se mide en vez de hardcodearse porque en un teléfono el texto del
          banner envuelve y ocupa dos renglones. */}
      <div className="absolute inset-x-0 bottom-0" style={{ top: bannerHeight }}>
        <Outlet />
      </div>

      {/* Navegación.
          En mobile: barra full-bleed pegada abajo (sin cambios).
          En desktop (lg+): una barra de tabs de teléfono estirada a 1440px deja
          los 4 íconos separados por cientos de píxeles y se lee como un error.
          Pasa a ser una píldora flotante centrada, con el mismo vidrio
          esmerilado que ya usan el panel flotante del mapa y el pill de
          ubicación. Flota bien sobre el mapa del Dashboard, que es la única
          pantalla de paciente que ya tenía rama de escritorio. */}
      {!hideNav && (
        <div className="fixed bottom-0 left-0 right-0 z-50 bg-white border-t border-border-default
                        lg:left-1/2 lg:right-auto lg:-translate-x-1/2 lg:bottom-6
                        lg:w-auto lg:rounded-full lg:border lg:border-white/80
                        lg:bg-white/90 lg:backdrop-blur-[20px]
                        lg:shadow-[0_8px_30px_rgba(0,0,0,0.1)]">
          <PatientBottomNav profile={profile} className="lg:gap-4 lg:px-4 lg:pt-3 lg:pb-3" />
        </div>
      )}

      {/* El carrito de farmacia acompaña al paciente por las páginas del nav
          (Inicio, Agenda, Bóveda, Perfil). El propio componente decide dónde
          se pinta — ver `RUTAS_CON_PILL` en PharmacyCartSheet. */}
      <PharmacyCartSheet />
      <NecesitasRecetaSheet />
    </div>
    </PharmacyCartProvider>
  )
}
