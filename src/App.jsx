import { useState, useEffect, useRef, lazy, Suspense } from 'react'
import { BrowserRouter as Router, Routes, Route, Navigate, Outlet, useNavigate, useLocation, useParams } from 'react-router-dom'
import { ToastContainer, toast } from './components/Toast'
import VersionNueva from './components/VersionNueva'
import AppLayout from './layouts/AppLayout'
import AuthLayout from './layouts/AuthLayout'
import PatientMobileLayout from './layouts/PatientMobileLayout'
import { authService } from './services/authService'
import { supabase } from './lib/supabase'
import { registrarPantalla, seguirRecorridoDelPaciente } from './lib/flowUrl'
import { Sentry } from './lib/sentry'
import { professionalService } from './services/professionalService'
import { track, setAnalyticsUser, clearAnalyticsUser } from './utils/analytics'
import { EVENTO_MODO_OPERADOR } from './lib/modoOperadorMarca'
import {
  cioIdentify,
  cioIdentifyProfessional,
  cioReset,
  cioPage,
  installClickAutocapture,
  installPathMasking,
} from './utils/customerio'

// Enmascarado de URLs: se instala al cargar el módulo, antes de que React monte
// y antes del primer `page()`, para que ningún evento salga con la ruta cruda.
installPathMasking()

// Pages
import Landing from './pages/Landing'
import LandingPediatria from './pages/landing/Pediatria'
import LandingSinCoberturaMedica from './pages/landing/SinCoberturaMedica'
import LandingMedicoOnline from './pages/landing/MedicoOnline'
import LandingProfesionales from './pages/landing/Profesionales'
import LandingConsultaOnline from './pages/landing/ConsultaOnline'
import Login from './pages/auth/Login'
import AccesoFamiliar from './pages/auth/AccesoFamiliar'
import Register from './pages/auth/Register'
import RegisterProfessional from './pages/auth/RegisterProfessional'
import CompleteProfile from './pages/auth/CompleteProfile'
import RecuperarContrasena from './pages/auth/RecuperarContrasena'
import RestablecerContrasena from './pages/auth/RestablecerContrasena'
import ReactivarCuenta from './pages/auth/ReactivarCuenta'
import ReferralLanding from './pages/ReferralLanding'
// La guía de uso se carga aparte: trae su CSS y sus textos, y no hace falta en la app.
const PaginaGuia = lazy(() => import('./guia/Guia'))

import PatientDashboard from './pages/patient/Dashboard'
import PatientOnboarding from './pages/patient/Onboarding'
import { onboardingBloqueante } from './lib/pacienteOnboarding'
import PatientSearch from './pages/patient/Search'
import PatientBuscarDisponibles from './pages/patient/BuscarDisponibles'
import PatientNotificaciones from './pages/patient/Notificaciones'
import ProfessionalProfile from './pages/patient/ProfessionalProfile'
import PatientConsultations from './pages/patient/Consultations'
import PatientDocuments from './pages/patient/Documents'
import PatientProfile from './pages/patient/Profile'
import PatientInvitar from './pages/patient/Invitar'
import { referralService } from './services/referralService'
import PatientAgregarTarjeta from './pages/patient/AgregarTarjeta'
import PatientPagarTarjeta from './pages/patient/PagarTarjeta'
import OnDemand from './pages/patient/OnDemand'
import Emergency from './pages/patient/Emergency'

import ProfessionalDashboard from './pages/professional/Dashboard'
import ProfessionalOnboarding from './pages/professional/Onboarding'
import ProfessionalAgenda from './pages/professional/Agenda'
import ConsultationDetail from './pages/professional/ConsultationDetail'
import ProfessionalProfileEdit from './pages/professional/Profile'
import ProfessionalVideoCall from './pages/professional/VideoCall'
import AtencionEmergencia from './pages/professional/AtencionEmergencia'
import NutriPlan from './pages/professional/NutriPlan'
import ActivityPlan from './pages/professional/ActivityPlan'
import ProfessionalEmergencias from './pages/professional/Emergencias'
import OperadorEmergencias from './pages/operador/Operador'
import { enModoOperadorMarcado } from './services/operadorService'
import HistoriaClinica from './pages/professional/HistoriaClinica'
import ProfessionalHistorial from './pages/professional/Historial'
import ProfessionalPatientProfile from './pages/professional/PatientProfile'
import ProfessionalPacientes from './pages/professional/Pacientes'
import ProfessionalPedidosDeReceta from './pages/professional/PedidosDeReceta'
import ProfessionalDerivaciones from './pages/professional/Derivaciones'
import ProfessionalDerivacionDetalle from './pages/professional/DerivacionDetalle'
import ProfessionalGanancias from './pages/professional/Ganancias'
import ProfessionalConfiguracion from './pages/professional/Configuracion'
import ProfessionalAyuda from './pages/professional/Ayuda'
import PatientBiovisor from './pages/patient/Biovisor'
import PatientNutriPlan from './pages/patient/NutriPlan'
import PatientPharmacy from './pages/patient/Pharmacy'
import PatientPharmacyCheckout from './pages/patient/PharmacyCheckout'
import PatientPharmacyPayment from './pages/patient/PharmacyPayment'
import PatientPharmacyOrder from './pages/patient/PharmacyOrder'
import PatientPharmacyOrders from './pages/patient/PharmacyOrders'
import PatientComprobantes from './pages/patient/Comprobantes'
import PatientVideoCall from './pages/patient/VideoCall'
import HistoriaClinicaPaciente from './pages/paciente/HistoriaClinicaPaciente'
import WaitingRoom from './pages/patient/WaitingRoom'
import ConsultationReview from './pages/patient/ConsultationReview'
import ConsultationSummary from './pages/patient/ConsultationSummary'
import ConsultationRevision from './pages/patient/ConsultationRevision'
import ReservarConsulta from './pages/patient/ReservarConsulta'
import FamiliarDetalle from './pages/patient/FamiliarDetalle'
import PatientRecetas from './pages/patient/Recetas'
import PatientCertificados from './pages/patient/Certificados'
import PatientOrdenesEstudios from './pages/patient/OrdenesEstudios'
import PatientDerivacion from './pages/patient/Derivacion'
import PatientRecetaDetalle from './pages/patient/RecetaDetalle'
import PaymentPage from './pages/patient/PaymentPage'
import PagarTurno from './pages/patient/PagarTurno'
import PatientAIChat from './pages/patient/PatientAIChat'
import WalkInQueue from './pages/patient/WalkInQueue'
import HealthSnapshot from './pages/patient/HealthSnapshot'
import BookingConfirmed from './pages/patient/BookingConfirmed'
import CaminoAlConsultorio from './pages/patient/CaminoAlConsultorio'

import AdminProfessionals from './pages/admin/Professionals'
import AdminUsers from './pages/admin/Users'
import AdminConsultations from './pages/admin/Consultations'

import SuperAdminDashboard from './pages/super-admin/Dashboard'
import SuperAdminAdmins from './pages/super-admin/Admins'
import SuperAdminPayments from './pages/super-admin/Payments'
import SuperAdminConsultas from './pages/super-admin/Consultas'
import SuperAdminSettings from './pages/super-admin/Settings'
import SuperAdminZones from './pages/super-admin/Zones'
import SuperAdminVerticales from './pages/super-admin/Verticales'
import SuperAdminAuditoria from './pages/super-admin/Auditoria'
import SuperAdminMails from './pages/super-admin/Mails'
import SuperAdminTeleclinica from './pages/super-admin/Teleclinica'
import SuperAdminGuardia from './pages/super-admin/Guardia'
import SuperAdminCoberturas from './pages/super-admin/Coberturas'
import SuperAdminConsultorios from './pages/super-admin/Consultorios'
import SuperAdminFederador from './pages/super-admin/Federador'
import SuperAdminSubidas from './pages/super-admin/Subidas'
import { veSubidas, vePauta } from './lib/permisos'
import SuperAdminUsuarios from './pages/super-admin/Usuarios'
import SuperAdminUsuariosProspects from './pages/super-admin/UsuariosProspects'
import SuperAdminUsuariosReferidos from './pages/super-admin/UsuariosReferidos'
import SuperAdminPauta from './pages/super-admin/Pauta'
import SuperAdminProfesionalesProspects from './pages/super-admin/ProfesionalesProspects'
import SuperAdminProfesionales from './pages/super-admin/Profesionales'
import SuperAdminProfesionalesRecorrido from './pages/super-admin/ProfesionalesRecorrido'
import SuperAdminReferidos from './pages/super-admin/Referidos'
import SuperAdminSocios from './pages/super-admin/Socios'
import SuperAdminGruposFamiliares from './pages/super-admin/GruposFamiliares'
import SuperAdminDerivaciones from './pages/super-admin/Derivaciones'
import SuperAdminEmergencias from './pages/super-admin/Emergencias'
import SuperAdminFarmacia from './pages/super-admin/Farmacia'
import SuperAdminSeguridad from './pages/super-admin/Seguridad'
import SuperAdminContrasena from './pages/super-admin/Contrasena'
import MfaGuard from './components/auth/MfaGuard'

import PharmacyOrders from './pages/pharmacy/Pedidos'
import PharmacyOrderDetail from './pages/pharmacy/PedidoDetail'
import PharmacyCatalog from './pages/pharmacy/Catalogo'
import PharmacyConfiguracion from './pages/pharmacy/Configuracion'
import DespachoCola from './pages/dispatch/Cola'
import DespachoMapa from './pages/dispatch/Mapa'
import DespachoAmbulancias from './pages/dispatch/Ambulancias'
import DespachoConfiguracion from './pages/dispatch/Configuracion'
import DespachoHistorial from './pages/dispatch/Historial'
import { tomarDestinoPostRegistro } from './lib/postSignupRedirect'
import ConfirmarApellido from './components/ConfirmarApellido'
import { ROLE_REDIRECTS } from './lib/roleRedirects'

// ── Role guards ──────────────────────────────────────────

// Ver el comentario de la ruta `/paciente/agendar/:id`.
function RedirectToProfesional() {
  const { id } = useParams()
  return <Navigate to={`/paciente/profesional/${id}`} replace />
}

/**
 * Paciente nuevo con el onboarding sin terminar (migración 206): no usa nada
 * de /paciente/* hasta completar los tres pasos obligatorios. Siguen abiertas,
 * porque están fuera de este bloque: /guia (y /terminos y /privacidad, que son HTML estáticos), y cerrar sesión (que va
 * dentro del wizard). Un paciente nuevo no puede tener una consulta o una
 * emergencia en curso antes de terminar, así que no hay que dejarlas pasar.
 */
function RequireOnboarding({ profile, children }) {
  if (onboardingBloqueante(profile)) return <Navigate to="/paciente/onboarding" replace />
  return children
}

/**
 * Con la sesión de un profesional prestada (modo operador) no se ven ganancias,
 * verificación ni Mercado Pago: esas pantallas mandan de vuelta a /operador.
 * Es sólo la UI; la base ya trata esa sesión como modo operador.
 */
function FueraDeModoOperador({ children }) {
  return enModoOperadorMarcado() ? <Navigate to="/operador" replace /> : children
}

function RequireRole({ profile, allowed, children }) {
  if (!profile) return <Navigate to="/login" replace />
  if (!allowed.includes(profile.role)) {
    return <Navigate to={ROLE_REDIRECTS[profile.role] || '/'} replace />
  }
  return children
}

/**
 * Pantallas que no se abren por rol sino por cuenta — hoy sólo el registro de
 * subidas del legajo. Ver `lib/permisos.js`.
 *
 * Es cortesía, no seguridad: quien entre igual escribiendo la URL no va a ver
 * nada porque la RLS no le devuelve filas (migración 163). Esto evita el
 * cartel vacío y la pregunta de por qué.
 */
function RequierePermiso({ permitido, children }) {
  if (!permitido) return <Navigate to="/super-admin/dashboard" replace />
  return children
}

// ── Post-auth redirect: new Google users → complete profile;
//    already-logged-in users landing on /login or /registro → their dashboard ──
const AUTH_PATHS = ['/login', '/registro', '/registro-profesional', '/completar-registro']

function AuthRedirectHandler({ profile, authUser }) {
  const navigate = useNavigate()
  const location = useLocation()
  const needsCompletion = !!authUser && !profile

  useEffect(() => {
    // A Google user without a `profiles` row must finish role selection no
    // matter where they land — not just on the 4 known auth paths. The OAuth
    // full-page redirect can land on "/" (e.g. Site URL fallback when the
    // exact redirectTo isn't in Supabase's allow list), and without this the
    // user gets stranded on the public landing page looking logged out while
    // actually holding a live session with no profile (reported 2026-08-03,
    // repro'd locally: authUser set, profile null, stuck on "/").
    // En /restablecer-contrasena la sesión aparece al canjear el token del mail,
    // ANTES de que la persona elija la contraseña nueva. Ningún redirect puede
    // sacarla de ahí a mitad del cambio.
    if (location.pathname === '/restablecer-contrasena') return

    if (needsCompletion) {
      if (location.pathname !== '/completar-registro') {
        navigate('/completar-registro', { replace: true })
      }
      return
    }

    if (!AUTH_PATHS.includes(location.pathname)) return
    if (profile && location.pathname !== '/completar-registro') {
      // Si el usuario está acá porque **acaba** de registrarse, el destino es el
      // onboarding, no el dashboard. Sin esto, este redirect le gana la carrera
      // al `navigate` de la página de registro y el alta termina en el dashboard
      // sin haber pasado por el onboarding. Ver `lib/postSignupRedirect.js`.
      const destinoDeAlta = tomarDestinoPostRegistro()
      navigate(destinoDeAlta || ROLE_REDIRECTS[profile.role] || '/', { replace: true })
    }
  }, [profile, needsCompletion, location.pathname])

  return null
}

// ── Customer.io: pageview por cada cambio de ruta ────────
// El snippet de index.html sólo dispara la primera. En una SPA el resto de la
// navegación es invisible para Customer.io sin esto.
function CioPageTracker() {
  const location = useLocation()
  useEffect(() => {
    cioPage(location.pathname)
  }, [location.pathname])
  return null
}

// ── Recorrido de navegación (`flow_url`): una entrada por pantalla ─────
// Se guarda en el navegador y se vuelca a la base al registrarse y al reservar
// (src/lib/flowUrl.js). En una SPA hay que anotar cada cambio de ruta, no sólo
// la carga de la página.
function FlowUrlTracker() {
  const location = useLocation()
  useEffect(() => {
    registrarPantalla({ origin: window.location.origin, pathname: location.pathname, search: location.search })
  }, [location.pathname, location.search])
  return null
}

// ── Protected layout wrapper ─────────────────────────────
function ProtectedLayout({ profile, allowed }) {
  return (
    <RequireRole profile={profile} allowed={allowed}>
      <AppLayout profile={profile}>
        <Outlet />
      </AppLayout>
    </RequireRole>
  )
}

// ── Main App ─────────────────────────────────────────────
export default function App() {
  const [profile, setProfile] = useState(null)
  const [authUser, setAuthUser] = useState(null)
  const [profSpecialty, setProfSpecialty] = useState(null)
  const [loading, setLoading] = useState(true)

  // `loadProfSpecialty` corre dentro del callback de onAuthStateChange, donde
  // el `profile` del closure puede estar viejo. El ref siempre tiene el último.
  const profileRef = useRef(null)
  profileRef.current = profile

  // Sentry: a la persona se la identifica sólo por su id (UUID). El resto —quién es,
  // qué mail tiene— lo resolvemos nosotros adentro; a Sentry no sale (ver sentryFilter).
  // En modo operador (una cuenta operadorN actuando como un profesional) no se
  // identifica a nadie en Sentry: los errores quedan marcados con el tag y sin usuario.
  const [modoOperador, setModoOperador] = useState(() => enModoOperadorMarcado())
  useEffect(() => {
    const alCambiar = () => setModoOperador(enModoOperadorMarcado())
    window.addEventListener(EVENTO_MODO_OPERADOR, alCambiar)
    window.addEventListener('storage', alCambiar)
    return () => { window.removeEventListener(EVENTO_MODO_OPERADOR, alCambiar); window.removeEventListener('storage', alCambiar) }
  }, [])
  useEffect(() => {
    Sentry.setTag('modo_operador', modoOperador ? 'si' : 'no')
    Sentry.setUser(!modoOperador && profile?.id ? { id: profile.id } : null)
    if (modoOperador) { clearAnalyticsUser(); cioReset() }
  }, [profile?.id, modoOperador])

  const loadProfSpecialty = async (userId) => {
    try {
      const pp = await professionalService.getByUserId(userId)
      setProfSpecialty(pp?.specialty ?? null)
      // Customer.io: la especialidad y el precio son atributos del PROFESIONAL
      // (dato profesional, no de salud), así que acá sí van. Es además lo que
      // deja segmentar campañas por especialidad sin tocar datos del paciente.
      if (pp) cioIdentifyProfessional({ ...profileRef.current, id: userId }, pp)
    } catch {
      // non-critical — sidebar just won't show specialty-gated items
    }
  }

  useEffect(() => {
    // Initial session check
    const init = async () => {
      try {
        const user = await authService.getCurrentUser()
        if (user) {
          // `onFresh`: el perfil cacheado se pinta al toque y, si la base
          // tiene algo distinto, se repinta solo. Ver authService.
          const p = await authService.getCurrentUserProfile(user.id, { onFresh: setProfile })
          if (p) {
            setProfile(p)
            if (p.role === 'professional') loadProfSpecialty(user.id)
          } else {
            setAuthUser(user)
          }
        }
      } catch (err) {
        // Sesión inicial: un fallo acá (red, Supabase caído) antes se
        // tragaba en silencio y la app quedaba viendo el login sin
        // explicación. Mostrar el motivo real (regla de Mateo).
        toast.error(`No pudimos verificar tu sesión: ${err.message}`)
      } finally {
        setLoading(false)
      }
    }
    init()

    // Auth state listener
    //
    // 🔴 Nada de `await` a Supabase adentro del callback. supabase-js lo llama
    // con el candado de la sesión tomado (p. ej. al volver la pestaña a primer
    // plano dispara SIGNED_IN desde adentro del candado), y cualquier consulta
    // que se espere acá pide ese mismo candado: se cuelga todo, para siempre
    // —login, `updateUser`, todas las queries—. Pasaba al abrir un link de
    // "restablecer contraseña" con el perfil cacheado de otra cuenta
    // (2026-09-27): el guardado quedaba en "Guardando..." sin error. El trabajo
    // va en un setTimeout, que es lo que recomienda Supabase.
    const { data: { subscription } } = authService.onAuthStateChange((event, session) => {
      setTimeout(() => manejarCambioDeSesion(event, session), 0)
    })
    const manejarCambioDeSesion = async (event, session) => {
      if (event === 'SIGNED_IN' && session?.user) {
        try {
          const p = await authService.getCurrentUserProfile(session.user.id, { onFresh: setProfile })
          if (p) {
            setProfile(p)
            setAuthUser(null)
            if (p.role === 'professional') loadProfSpecialty(session.user.id)
            // Google OAuth nunca dispara un `login_success` propio — el submit
            // de Login.jsx sólo puede trackear `login_attempt` porque el
            // redirect de OAuth corta la ejecución. Acá SÍ vemos el resultado,
            // así que es el único lugar donde disparar el evento. Se gatea por
            // provider === 'google' para no duplicar el `login_success` que
            // Login.jsx ya manda para email/password (que también dispara este
            // mismo SIGNED_IN). También se gatea por `p` (perfil existente):
            // un alta nueva por Google cae en el `else` de abajo (sin perfil
            // todavía) y ese no es un login, es un signup.
            if (session.user.app_metadata?.provider === 'google') {
              // El rol real recién se conoce acá — cachearlo ANTES de
              // trackear login_success para que `user_type` viaje en ese
              // push (mismo criterio que el login por email/password en
              // Login.jsx; sin esto el evento sale con el user_type de la
              // sesión anterior, o sin ninguno la primera vez).
              await setAnalyticsUser(p)
              track('login_success', { method: 'google', flow: p.role === 'professional' ? 'profesional' : 'paciente' })
            }
          } else {
            setAuthUser(session.user)
          }
        } catch (err) {
          // Sin try/catch acá el rechazo quedaba sin manejar: no pasaba
          // nada visible, ni error ni pantalla de completar perfil.
          toast.error(`No pudimos cargar tu perfil: ${err.message}`)
        }
      } else if (event === 'SIGNED_OUT') {
        setProfile(null)
        setAuthUser(null)
        setProfSpecialty(null)
      }
    }
    return () => subscription.unsubscribe()
  }, [])

  // Analytics user identity — hashed user_id + user_type. Depend on id/role
  // only (not the whole profile object) so editing profile fields elsewhere
  // doesn't trigger a redundant re-hash of the same id.
  useEffect(() => {
    if (profile) setAnalyticsUser(profile)
    else clearAnalyticsUser()
  }, [profile?.id, profile?.role])

  // Recorrido después del alta (migración 247): con un paciente logueado cada
  // pantalla y cada hito del embudo también van a la base.
  useEffect(() => {
    seguirRecorridoDelPaciente(profile?.role === 'patient')
  }, [profile?.id, profile?.role])

  // Customer.io identify — ÚNICO punto de identidad para toda la app.
  //
  // No hace falta instrumentar cada login por separado (email+password, Google,
  // registro paciente, registro profesional, completar-perfil, restore de
  // sesión): todos terminan en `setProfile(...)`, así que todos pasan por acá.
  //
  // Depende también de email/phone/name — a diferencia del efecto de GTM de
  // arriba — para que editar el teléfono en Perfil actualice el atributo en
  // Customer.io. Sin el teléfono al día no sale el WhatsApp.
  useEffect(() => {
    if (profile) cioIdentify(profile)
    else cioReset()
  }, [profile?.id, profile?.role, profile?.email, profile?.phone, profile?.fullName])

  // Un canje de código de referido que falló por red/servidor al registrarse
  // queda guardado: se reintenta al arrancar con sesión de paciente. El servidor
  // rechaza solo lo que ya no corresponde (ya consultó, ya tiene referente).
  useEffect(() => {
    if (profile?.role === 'patient') referralService.reintentarCanjePendiente().catch(() => {})
    // Socio comercial con cuenta que abrió /r/<codigo> y entró por "Iniciá sesión".
    if (profile?.role === 'patient') {
      referralService.canjearSocioGuardado().then(r => {
        if (r?.ok) toast.success(`Listo: tenés el beneficio ${r.referenteNombre ?? r.socioNombre} en tu primera consulta.`)
        else if (r?.motivo === 'ya_consulto') toast.info(`El beneficio ${r.socioNombre} es para la primera consulta, y vos ya tuviste una.`)
      }).catch(() => {})
    }
  }, [profile?.id, profile?.role])

  // Auto-capture de clicks sitewide. Se instala una sola vez.
  useEffect(() => installClickAutocapture(), [])

  const handleLogin = (p) => setProfile(p)
  const handleProfileComplete = (p) => {
    setProfile(p)
    setAuthUser(null)
  }

  if (loading) {
    return (
      <div className="min-h-screen bg-bg-primary flex items-center justify-center">
        <div className="flex flex-col items-center gap-3">
          <div className="w-8 h-8 border-2 border-brand border-t-transparent rounded-full animate-spin" />
          <span className="text-text-secondary text-sm">Cargando...</span>
        </div>
      </div>
    )
  }

  return (
    <Router>
      <ToastContainer />
      <VersionNueva />
      <AuthRedirectHandler profile={profile} authUser={authUser} />
      {/* Quien ya tenía cuenta sin el apellido por separado lo confirma acá, una vez (migración 183). */}
      <ConfirmarApellido profile={profile} onProfileUpdate={setProfile} />
      <CioPageTracker />
      <FlowUrlTracker />
      <MfaGuard profile={profile}>
      <Routes>
        {/* Public */}
        <Route path="/" element={<Landing />} />
        <Route path="/landing/pediatria"       element={<LandingPediatria />} />
        <Route path="/landing/sin-cobertura-medica" element={<LandingSinCoberturaMedica />} />
        <Route path="/landing/medico-online"   element={<LandingMedicoOnline />} />
        <Route path="/landing/profesionales"   element={<LandingProfesionales />} />
        <Route path="/landing/consulta-online" element={<LandingConsultaOnline />} />
        {/* /terminos y /privacidad NO son rutas de la SPA: son HTML estáticos
            (public/terminos.html, public/privacidad.html) servidos por vercel.json,
            legibles sin JS para el revisor de Google. Se linkean con <a>, no con <Link>. */}
        {/* Link de referido del profesional. Público: quien lo recibe por
            WhatsApp todavía no tiene cuenta. */}
        <Route path="/r/:codigo" element={<ReferralLanding profile={profile} />} />
        {/* Guía de uso por rol. Pública salvo la del super admin, que la
            propia página manda al login sin una sesión de super_admin. */}
        <Route path="/guia" element={<Suspense fallback={null}><PaginaGuia profile={profile} /></Suspense>} />
        <Route path="/guia/:rol" element={<Suspense fallback={null}><PaginaGuia profile={profile} /></Suspense>} />

        {/* Auth */}
        <Route element={<AuthLayout />}>
          <Route path="/login" element={<Login onLogin={handleLogin} />} />
          <Route path="/registro" element={<Register onLogin={handleLogin} />} />
          <Route path="/registro-profesional" element={<RegisterProfessional onLogin={handleLogin} />} />
          <Route path="/completar-registro" element={<CompleteProfile authUser={authUser} onProfileComplete={handleProfileComplete} />} />
          {/* Recuperar contraseña. Públicas y fuera de AUTH_PATHS: quien ya tiene
              sesión igual puede pedir el mail, y la segunda tiene que quedarse
              quieta aunque aparezca una sesión (ver AuthRedirectHandler). */}
          <Route path="/recuperar-contrasena" element={<RecuperarContrasena />} />
          <Route path="/restablecer-contrasena" element={<RestablecerContrasena onLogin={handleLogin} />} />
          {/* Recuperar una cuenta dada de baja (migración 188), desde el link del mail. */}
          <Route path="/reactivar-cuenta" element={<ReactivarCuenta onLogin={handleLogin} />} />
          {/* Grupo familiar: el familiar sin contraseña entra con el código que
              le genera su titular. Fuera de AUTH_PATHS por lo mismo que las de
              arriba: navega sola al terminar. */}
          <Route path="/acceso-familiar" element={<AccesoFamiliar onLogin={handleLogin} />} />
        </Route>

        {/* Patient — mobile shell */}
        <Route element={
          <RequireRole profile={profile} allowed={['patient']}>
            <RequireOnboarding profile={profile}>
              <PatientMobileLayout profile={profile} />
            </RequireOnboarding>
          </RequireRole>
        }>
          <Route path="/paciente/dashboard"       element={<PatientDashboard    profile={profile} />} />
          <Route path="/paciente/consultas"        element={<PatientConsultations profile={profile} />} />
          <Route path="/paciente/documentos"       element={<PatientDocuments    profile={profile} />} />
          <Route path="/paciente/perfil"           element={<PatientProfile      profile={profile} onProfileUpdate={setProfile} />} />
          <Route path="/paciente/invitar"          element={<PatientInvitar />} />
          <Route path="/paciente/familiar/:id"     element={<FamiliarDetalle     profile={profile} />} />
          <Route path="/paciente/ondemand/:vertical" element={<OnDemand          profile={profile} />} />
          <Route path="/paciente/sos"              element={<Emergency           profile={profile} />} />
          <Route path="/paciente/notificaciones"   element={<PatientNotificaciones profile={profile} />} />
          {/* Lista de profesionales on demand disponibles AHORA MISMO — acceso
              nuevo desde el Inicio (spec 2026-09-23). Distinta de
              `/paciente/buscar` de abajo, que busca entre todos los
              profesionales cobrables para agendar un turno, disponibles o no. */}
          <Route path="/paciente/buscar-disponibles" element={<PatientBuscarDisponibles profile={profile} />} />
          {/* Legacy routes kept for backward compatibility */}
          <Route path="/paciente/buscar"           element={<PatientSearch       profile={profile} />} />
          <Route path="/paciente/profesional/:id"  element={<ProfessionalProfile profile={profile} />} />
          {/* `/paciente/agendar/:id` era una segunda pantalla de reserva, con
              fecha y hora libres y sin validar contra `professional_schedules`.
              Se unificó en el wizard de `/paciente/reservar`. El `:id` es el de
              `professional_profiles`, que el wizard no sabe resolver, así que se
              manda al perfil — que sí lo resuelve y linkea al wizard bien. */}
          <Route path="/paciente/agendar/:id"      element={<RedirectToProfesional />} />
          <Route path="/paciente/biovisor"         element={<PatientBiovisor     profile={profile} />} />
          <Route path="/paciente/nutriplan"        element={<PatientNutriPlan    profile={profile} />} />
          <Route path="/paciente/farmacia"          element={<PatientPharmacy         profile={profile} />} />
          <Route path="/paciente/farmacia/checkout" element={<PatientPharmacyCheckout profile={profile} />} />
          <Route path="/paciente/farmacia/pago"     element={<PatientPharmacyPayment  profile={profile} />} />
          <Route path="/paciente/farmacia/pedidos"     element={<PatientPharmacyOrders profile={profile} />} />
          <Route path="/paciente/farmacia/pedido/:id"  element={<PatientPharmacyOrder profile={profile} />} />
          <Route path="/paciente/comprobantes"     element={<PatientComprobantes profile={profile} />} />
          <Route path="/paciente/videollamada/:id" element={<PatientVideoCall    profile={profile} />} />
          <Route path="/paciente/reservar"            element={<ReservarConsulta   profile={profile} />} />
          {/* `/paciente/buscar-profesional` se retiró del ruteo el 2026-07-31 al
              consolidar la búsqueda en `/paciente/buscar`. Había DOS pantallas de
              búsqueda ruteadas y sólo una alcanzable: el sidebar y el link de
              "volver" del perfil apuntan a `/paciente/buscar`, y a la otra no
              llegaba nadie. El archivo (`pages/patient/BuscarProfesional.jsx`) y
              su `ProfessionalModal` quedan en el repo: tienen el único flujo que
              pre-carga el asistente de reserva con un profesional elegido
              (`/paciente/consultas?vertical=&pro=&modality=`), que la pantalla
              consolidada todavía no replica — va al perfil del profesional. Si se
              retoma ese flujo, sale de ahí. */}
          <Route path="/paciente/sala-espera/:consultationId" element={<WaitingRoom profile={profile} />} />
          <Route path="/paciente/pago" element={<PaymentPage profile={profile} />} />
          <Route path="/paciente/pagar/:consultationId" element={<PagarTurno profile={profile} />} />
          <Route path="/paciente/consulta/review/:consultationId" element={<ConsultationReview profile={profile} />} />
          <Route path="/paciente/consulta/revision/:id" element={<ConsultationRevision profile={profile} />} />
          <Route path="/paciente/consulta/resumen/:id" element={<ConsultationSummary profile={profile} />} />
          <Route path="/paciente/recetas"             element={<PatientRecetas     profile={profile} />} />
          <Route path="/paciente/certificados"        element={<PatientCertificados profile={profile} />} />
          <Route path="/paciente/ordenes-estudios"    element={<PatientOrdenesEstudios profile={profile} />} />
          <Route path="/paciente/derivaciones/:id"    element={<PatientDerivacion  profile={profile} />} />
          <Route path="/paciente/receta/:prescriptionId" element={<PatientRecetaDetalle profile={profile} />} />
          <Route path="/paciente/historia-clinica" element={<HistoriaClinicaPaciente profile={profile} />} />
          <Route path="/paciente/ia"              element={<PatientAIChat           profile={profile} />} />
          <Route path="/paciente/fastpass"        element={<WalkInQueue             profile={profile} />} />
          <Route path="/paciente/salud"           element={<HealthSnapshot          profile={profile} />} />
          <Route path="/paciente/turno-confirmado/:consultationId" element={<BookingConfirmed profile={profile} />} />
          <Route path="/paciente/camino/:consultationId" element={<CaminoAlConsultorio profile={profile} />} />
        </Route>

        {/* Añadir tarjeta — full-screen, sin nav: se embebe en el WebView de la
            app mobile (`mobile/app/tarjetas/agregar.tsx`), donde una barra de
            navegación del sitio adentro del contenedor nativo sobra. */}
        <Route path="/paciente/agregar-tarjeta" element={
          <RequireRole profile={profile} allowed={['patient']}>
            <RequireOnboarding profile={profile}>
              <PatientAgregarTarjeta profile={profile} />
            </RequireOnboarding>
          </RequireRole>
        } />

        {/* Cobro con tarjeta nueva para la app mobile (WebView): no cobra, devuelve
            el token por postMessage. Ver pages/patient/PagarTarjeta.jsx. */}
        <Route path="/paciente/pagar-tarjeta" element={
          <RequireRole profile={profile} allowed={['patient']}>
            <RequireOnboarding profile={profile}>
              <PatientPagarTarjeta profile={profile} />
            </RequireOnboarding>
          </RequireRole>
        } />

        {/* Patient onboarding — full-screen, no mobile nav */}
        <Route path="/paciente/onboarding" element={
          <RequireRole profile={profile} allowed={['patient']}>
            <PatientOnboarding profile={profile} onProfileUpdate={setProfile} />
          </RequireRole>
        } />

        {/* Professional — full-screen standalone routes (no sidebar) */}
        {/* También la tripulación sin matrícula: el chofer y el enfermero van
            al domicilio igual que el médico y mueven los mismos estados. La
            pantalla no muestra historia clínica. */}
        <Route path="/profesional/emergencias" element={
          <RequireRole profile={profile} allowed={['professional', 'emergency_crew']}>
            <ProfessionalEmergencias profile={profile} />
          </RequireRole>
        } />
        {/* Operador de emergencias de Medizin (cuentas operadorN): DNI → despacho
            aprueba → turno. Con la sesión del profesional prestada el rol es
            `professional`; la pantalla manda de vuelta a quien no esté en modo operador. */}
        <Route path="/operador" element={
          <RequireRole profile={profile} allowed={['emergency_crew', 'professional']}>
            <OperadorEmergencias profile={profile} />
          </RequireRole>
        } />
        <Route path="/profesional/videollamada/:id" element={
          <RequireRole profile={profile} allowed={['professional']}>
            <ProfessionalVideoCall profile={profile} />
          </RequireRole>
        } />
        {/* Atención de una emergencia en el lugar (migración 177): el panel
            clínico de la videollamada, sin video. La app la abre en un WebView. */}
        <Route path="/profesional/atencion/:id" element={
          <RequireRole profile={profile} allowed={['professional']}>
            <AtencionEmergencia profile={profile} />
          </RequireRole>
        } />
        <Route path="/profesional/onboarding" element={
          <RequireRole profile={profile} allowed={['professional']}>
            <ProfessionalOnboarding profile={profile} />
          </RequireRole>
        } />

        {/* Professional */}
        <Route element={
          <RequireRole profile={profile} allowed={['professional']}>
            <AppLayout profile={profile} profSpecialty={profSpecialty} />
          </RequireRole>
        }>
          <Route path="/profesional/dashboard" element={<FueraDeModoOperador><ProfessionalDashboard profile={profile} /></FueraDeModoOperador>} />
          <Route path="/profesional/agenda" element={<ProfessionalAgenda profile={profile} />} />
          <Route path="/profesional/consulta/:id" element={<ConsultationDetail profile={profile} />} />
          <Route path="/profesional/perfil" element={<FueraDeModoOperador><ProfessionalProfileEdit profile={profile} onProfileUpdate={setProfile} /></FueraDeModoOperador>} />
          <Route path="/profesional/nutriplan" element={<NutriPlan profile={profile} />} />
          <Route path="/profesional/plan-actividad" element={<ActivityPlan profile={profile} />} />
          <Route path="/profesional/historia-clinica/:patientId" element={<HistoriaClinica profile={profile} />} />
          <Route path="/profesional/historial" element={<ProfessionalHistorial profile={profile} />} />
          <Route path="/profesional/paciente/:patientId" element={<ProfessionalPatientProfile profile={profile} />} />
          <Route path="/profesional/pacientes" element={<ProfessionalPacientes profile={profile} />} />
          <Route path="/profesional/derivaciones" element={<ProfessionalDerivaciones profile={profile} />} />
          <Route path="/profesional/pedidos-receta" element={<ProfessionalPedidosDeReceta />} />
          <Route path="/profesional/derivaciones/:id" element={<ProfessionalDerivacionDetalle profile={profile} />} />
          <Route path="/profesional/ganancias" element={<FueraDeModoOperador><ProfessionalGanancias profile={profile} /></FueraDeModoOperador>} />
          <Route path="/profesional/configuracion" element={<FueraDeModoOperador><ProfessionalConfiguracion profile={profile} /></FueraDeModoOperador>} />
          <Route path="/profesional/ayuda" element={<ProfessionalAyuda profile={profile} />} />
        </Route>

        {/* Admin */}
        <Route element={
          <RequireRole profile={profile} allowed={['admin', 'super_admin']}>
            <AppLayout profile={profile} />
          </RequireRole>
        }>
          <Route path="/admin/profesionales" element={<AdminProfessionals />} />
          <Route path="/admin/usuarios" element={<AdminUsers />} />
          <Route path="/admin/consultas" element={<AdminConsultations />} />
        </Route>

        {/* Super Admin */}
        <Route element={
          <RequireRole profile={profile} allowed={['super_admin']}>
            <AppLayout profile={profile} />
          </RequireRole>
        }>
          <Route path="/super-admin/dashboard" element={<SuperAdminDashboard />} />
          <Route path="/super-admin/pagos" element={<SuperAdminPayments />} />
          <Route path="/super-admin/pauta" element={<RequierePermiso permitido={vePauta(profile)}><SuperAdminPauta /></RequierePermiso>} />
          <Route path="/super-admin/consultas" element={<SuperAdminConsultas />} />
          <Route path="/super-admin/admins" element={<SuperAdminAdmins />} />
          <Route path="/super-admin/zonas" element={<SuperAdminZones />} />
          <Route path="/super-admin/verticales" element={<SuperAdminVerticales />} />
          <Route path="/super-admin/auditoria" element={<SuperAdminAuditoria />} />
          <Route path="/super-admin/settings" element={<SuperAdminSettings />} />
          <Route path="/super-admin/usuarios" element={<SuperAdminUsuarios />} />
          <Route path="/super-admin/usuarios/prospects" element={<SuperAdminUsuariosProspects />} />
          <Route path="/super-admin/usuarios/referidos" element={<SuperAdminUsuariosReferidos />} />
          <Route path="/super-admin/usuarios/grupos-familiares" element={<SuperAdminGruposFamiliares />} />
          <Route path="/super-admin/profesionales" element={<SuperAdminProfesionales />} />
          <Route path="/super-admin/profesionales/prospects" element={<SuperAdminProfesionalesProspects />} />
          <Route path="/super-admin/profesionales/recorrido" element={<SuperAdminProfesionalesRecorrido />} />
          <Route path="/super-admin/profesionales/referidos" element={<SuperAdminReferidos />} />
          <Route path="/super-admin/socios" element={<SuperAdminSocios />} />
          <Route path="/super-admin/emergencias" element={<SuperAdminEmergencias />} />
          <Route path="/super-admin/derivaciones" element={<SuperAdminDerivaciones />} />
          <Route path="/super-admin/mails" element={<SuperAdminMails />} />
          <Route path="/super-admin/teleclinica" element={<SuperAdminTeleclinica />} />
          <Route path="/super-admin/guardia" element={<SuperAdminGuardia />} />
          <Route path="/super-admin/coberturas" element={<SuperAdminCoberturas />} />
          <Route path="/super-admin/federador" element={<SuperAdminFederador />} />
          <Route path="/super-admin/consultorios" element={<SuperAdminConsultorios />} />
          <Route path="/super-admin/subidas" element={<RequierePermiso permitido={veSubidas(profile)}><SuperAdminSubidas /></RequierePermiso>} />
          <Route path="/super-admin/farmacia" element={<SuperAdminFarmacia />} />
          {/* Segundo factor (TOTP). SIN link en el menú a propósito — ver lib/mfa.js. */}
          <Route path="/super-admin/seguridad" element={<SuperAdminSeguridad />} />
          {/* Poner/cambiar la contraseña propia. Sí va en el menú (Configuración). */}
          <Route path="/super-admin/perfil" element={<SuperAdminContrasena profile={profile} />} />
        </Route>

        {/* Farmacia */}
        <Route element={
          <RequireRole profile={profile} allowed={['pharmacy_admin', 'pharmacy_operator', 'pharmacy_readonly']}>
            <AppLayout profile={profile} />
          </RequireRole>
        }>
          <Route path="/farmacia/pedidos" element={<PharmacyOrders profile={profile} />} />
          <Route path="/farmacia/pedidos/:id" element={<PharmacyOrderDetail profile={profile} />} />
          <Route path="/farmacia/catalogo" element={<PharmacyCatalog profile={profile} />} />
          <Route path="/farmacia/configuracion" element={<PharmacyConfiguracion profile={profile} />} />
        </Route>

        {/* Despacho de emergencias */}
        <Route element={
          <RequireRole profile={profile} allowed={['emergency_admin', 'emergency_operator']}>
            <AppLayout profile={profile} />
          </RequireRole>
        }>
          <Route path="/despacho" element={<DespachoCola profile={profile} />} />
          <Route path="/despacho/historial" element={<DespachoHistorial profile={profile} />} />
          <Route path="/despacho/mapa" element={<DespachoMapa profile={profile} />} />
          <Route path="/despacho/ambulancias" element={<DespachoAmbulancias profile={profile} />} />
          <Route path="/despacho/configuracion" element={<DespachoConfiguracion profile={profile} />} />
        </Route>

        {/* Catch-all */}
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
      </MfaGuard>
    </Router>
  )
}
