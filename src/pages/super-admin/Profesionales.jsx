import { useState, useEffect, useCallback, useMemo, useRef } from 'react'
import { useSearchParams } from 'react-router-dom'
import {
  MagnifyingGlass, ShieldCheck, X, ArrowSquareOut, Warning,
  CircleNotch, Check, IdentificationCard, FileText, ShieldWarning,
  ShieldSlash, User, Pencil, UploadSimple, ClockCounterClockwise, XCircle,
  Clock, Trash, Camera, ArrowsClockwise, CurrencyDollar,
} from '@phosphor-icons/react'
import { supabase } from '../../lib/supabase'
import { useEspecialidades } from '../../hooks/useEspecialidades'
import { toast } from '../../components/Toast'
import RefepsCheckLink from '../../components/admin/RefepsCheckLink'
import SignedDocLink from '../../components/SignedDocLink'
import { professionalService, ON_DEMAND_PRESENCE_TTL_MS } from '../../services/professionalService'
import { profilesService } from '../../services/profilesService'
import { paymentsService } from '../../services/paymentsService'
import { mpService } from '../../services/mpService'
import { resultadoIntento, RESULTADO_LABEL, RESULTADO_CLASE, ORIGEN_LABEL, errorIntentoLegible } from '../../lib/mpIntentos'
import { adminService } from '../../services/adminService'
import { MENSAJE_BAJA } from '../../services/bajaService'
import { formatSettlementPlazo, formatARS } from '../../lib/format'
import { cumplePrecioMinimo } from '../../lib/tarifas'
import { CAMPOS_SENSIBLES } from '../../lib/reverificacion'
import { PROVINCIAS_MATRICULA, etiquetaProvincia } from '../../lib/provinciasMatricula'
import { faltanParaRecetar, OPCIONES_SEXO } from '../../lib/datosReceta'
import AddressAutocomplete from '../../components/common/AddressAutocomplete'
import { conCoordenadas, validarDireccionConsultorio } from '../../lib/geo'
import { useBulkSelection } from '../../hooks/useBulkSelection'
import BulkActionBar from '../../components/super-admin/BulkActionBar'
import ConfirmDeleteDialog from '../../components/super-admin/ConfirmDeleteDialog'
import WhatsAppButton from '../../components/super-admin/WhatsAppButton'
import ComisionProfesional, { ComisionBadge } from '../../components/super-admin/ComisionProfesional'
import MedicoHealthierToggle from '../../components/super-admin/MedicoHealthierToggle'
import { comisionService } from '../../services/comisionService'
import { avisosDniService, ETIQUETA_SISA } from '../../services/avisosDniService'
import IncluirPruebaToggle from '../../components/super-admin/IncluirPruebaToggle'
import { useIncluirPrueba } from '../../hooks/useIncluirPrueba'
import { sinPrueba } from '../../lib/cuentasDePrueba'

// Documentos que puede gestionar el super admin desde el drawer (A6) — mismo
// nombre de archivo que usa Onboarding.jsx al subir, para que un reemplazo
// caiga en el mismo lugar del bucket que el original.
const DOC_FIELDS = [
  { label: 'Título',                        urlKey: 'title_document_url',                     camelKey: 'titleDocumentUrl',                     fileName: 'titulo' },
  { label: 'Matrícula',                     urlKey: 'license_document_url',                   camelKey: 'licenseDocumentUrl',                   fileName: 'matricula' },
  { label: 'DNI',                           urlKey: 'dni_document_url',                       camelKey: 'dniDocumentUrl',                       fileName: 'dni' },
  { label: 'Seguro de mala praxis',         urlKey: 'malpractice_insurance_document_url',     camelKey: 'malpracticeInsuranceDocumentUrl',      fileName: 'seguro_mala_praxis' },
  { label: 'Certificado de especialista',   urlKey: 'specialist_certificate_document_url',    camelKey: 'specialistCertificateDocumentUrl',     fileName: 'certificado_especialista' },
  { label: 'CUIT / Monotributo',            urlKey: 'cuit_document_url',                      camelKey: 'cuitDocumentUrl',                      fileName: 'cuit' },
]

function fmtDateTime(dateStr) {
  if (!dateStr) return '—'
  return new Date(dateStr).toLocaleString('es-AR', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' })
}

const REVIEW_ACTION_LABELS = {
  approved:            { label: 'Verificado',        cls: 'text-emerald-700' },
  needs_revision:      { label: 'Pidió revisión',    cls: 'text-amber-700' },
  rejected_permanent:  { label: 'Rechazo permanente', cls: 'text-red-700' },
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function getInitials(name) {
  if (!name) return '?'
  const parts = name.trim().split(' ').filter(Boolean)
  return parts.length === 1
    ? parts[0][0].toUpperCase()
    : (parts[0][0] + parts[parts.length - 1][0]).toUpperCase()
}

// Foto de perfil en vez de iniciales cuando existe (Mateo, 2026-08-26): la
// misma celda se usa en el listado (chica) y en el header del sidecart
// (grande) — un solo componente para no duplicar el fallback de iniciales.
function Avatar({ name, url, size = 32, onClick }) {
  const px = `${size}px`
  const clickable = typeof onClick === 'function'
  if (url) {
    return (
      <img
        src={url}
        alt={name || 'Foto de perfil'}
        onClick={onClick}
        className={`rounded-full object-cover shrink-0 ${clickable ? 'cursor-pointer hover:opacity-90 transition-opacity' : ''}`}
        style={{ width: px, height: px }}
      />
    )
  }
  return (
    <div
      onClick={onClick}
      className={`rounded-full bg-[#e8f0eb] text-[#7CB38B] flex items-center justify-center font-semibold shrink-0 ${clickable ? 'cursor-pointer' : ''}`}
      style={{ width: px, height: px, fontSize: size <= 32 ? '0.75rem' : '1rem' }}
    >
      {getInitials(name)}
    </div>
  )
}

// Ver la foto en grande + subir otra, desde el sidecart. Reusa
// `profilesService.uploadAvatar` — el mismo upload que ya usa el propio
// profesional desde su perfil, al bucket público `avatars`.
function PhotoLightbox({ name, url, profileId, onClose, onUploaded }) {
  const fileRef = useRef(null)
  const [uploading, setUploading] = useState(false)

  const handleFile = async (e) => {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (!file || !profileId) return
    setUploading(true)
    try {
      const newUrl = await profilesService.uploadAvatar(profileId, file)
      onUploaded(newUrl)
      toast.success('Foto actualizada')
    } catch {
      toast.error('No se pudo subir la foto')
    } finally {
      setUploading(false)
    }
  }

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/80 p-6" onClick={onClose}>
      <div className="relative max-w-lg w-full" onClick={e => e.stopPropagation()}>
        <button type="button" onClick={onClose}
          className="absolute -top-11 right-0 p-2 rounded-lg text-white/80 hover:text-white">
          <X className="h-6 w-6" />
        </button>
        {url ? (
          <img src={url} alt={name || 'Foto de perfil'} className="w-full rounded-2xl object-contain max-h-[70vh] bg-black" />
        ) : (
          <div className="w-full aspect-square rounded-2xl bg-[#e8f0eb] text-[#7CB38B] flex items-center justify-center text-5xl font-semibold">
            {getInitials(name)}
          </div>
        )}
        <div className="mt-4 flex justify-center">
          <input ref={fileRef} type="file" accept="image/*" className="hidden" onChange={handleFile} />
          <button type="button" onClick={() => fileRef.current?.click()} disabled={uploading}
            className="inline-flex items-center gap-2 px-4 py-2 rounded-full bg-white text-sm font-semibold text-gray-900 hover:bg-gray-100 disabled:opacity-60">
            {uploading ? <CircleNotch className="h-4 w-4 animate-spin" /> : <Camera className="h-4 w-4" />}
            {uploading ? 'Subiendo...' : (url ? 'Cambiar foto' : 'Subir foto')}
          </button>
        </div>
      </div>
    </div>
  )
}

function fmt(dateStr) {
  if (!dateStr) return '—'
  return new Date(dateStr).toLocaleDateString('es-AR', { day: '2-digit', month: '2-digit', year: 'numeric' })
}

// El diff de `reverification_changes` guarda el valor crudo de la columna. Para
// especialidad y sub-especialidad eso es un slug (`medicina_general`), que no
// es lo que el super admin lee en el resto de la pantalla.
function valorLegible(campo, valor, porSlug) {
  if (valor === null || valor === undefined || valor === '') return 'vacío'
  if (campo === 'specialty' || campo === 'sub_specialty') return porSlug[valor] ?? valor
  if (campo.endsWith('_document_url')) return 'documento nuevo'
  return String(valor)
}

/**
 * `true` si el profesional tiene al menos un precio cargado y por encima del
 * piso — mismo criterio que `professionalService.search()`/`getMapaProfesionales()`
 * y la RPC `buscar_profesionales_cobrables` (migración 176): si esto da
 * `false`, no aparece en la búsqueda del paciente aunque esté verificado.
 */
function tienePrecio(pro) {
  return [pro.price_video, pro.price_presencial, pro.session_price].some(cumplePrecioMinimo)
}

// Los precios reales, no un "—": el super admin los tiene que ver a la hora de
// verificar (Mateo, 2026-09-25). "Sin precio" se marca para verificados y
// pendientes por igual — al pendiente es justo cuando conviene saberlo.
function PrecioBadge({ pro }) {
  if (tienePrecio(pro)) {
    const video = pro.price_video ?? pro.session_price
    const presencial = pro.price_presencial
    return (
      <div className="text-xs text-gray-700 leading-tight whitespace-nowrap">
        {video ? <p>{formatARS(video)} <span className="text-gray-400">video</span></p> : null}
        {presencial ? <p>{formatARS(presencial)} <span className="text-gray-400">pres.</span></p> : null}
      </div>
    )
  }
  return (
    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-medium bg-red-50 text-red-600"
          title="No tiene ningún precio cargado — no aparece en la búsqueda del paciente">
      Sin precio
    </span>
  )
}

// ── Cuentas duplicadas (Mateo, 2026-09-25) ──────────────────────────────────
//
// Caso real: Federico Beber se registró con dos cuentas de Google
// (fedebeber@gmail.com y federicob.psi@gmail.com), las dos con la matrícula
// 191860, y el super admin las aprobó a las dos sin tener forma de verlo —
// nada en el drawer ni en la lista lo hubiera avisado.
//
// Dos señales, cualquiera alcanza: la misma matrícula (comparando sin
// espacios ni puntos — "191.860" y "191 860" son la misma) o el mismo nombre
// completo (sin acentos, en minúsculas). Se resuelve con los datos que la
// lista YA carga (`fetchData` de más abajo trae `license_number` y
// `profiles.full_name` de TODOS los profesionales) — no hace falta una query
// nueva por fila ni al abrir el drawer.
function normalizarMatricula(v) {
  return (v ?? '').replace(/[\s.]/g, '').toLowerCase()
}
function normalizarNombre(v) {
  return (v ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim().replace(/\s+/g, ' ')
}

/**
 * `professionals` → Map(professional_profiles.id → [{ pro, porMatricula, porNombre }]).
 * Cada entrada son las OTRAS cuentas con las que ese profesional comparte
 * matrícula y/o nombre. Vacío/ausente = sin duplicados.
 */
function calcularDuplicados(professionals) {
  const porMatricula = new Map()
  const porNombre = new Map()
  for (const p of professionals) {
    const mat = normalizarMatricula(p.license_number)
    if (mat) {
      if (!porMatricula.has(mat)) porMatricula.set(mat, [])
      porMatricula.get(mat).push(p)
    }
    const nom = normalizarNombre(p.profiles?.full_name)
    if (nom) {
      if (!porNombre.has(nom)) porNombre.set(nom, [])
      porNombre.get(nom).push(p)
    }
  }

  const resultado = new Map()
  for (const p of professionals) {
    const mat = normalizarMatricula(p.license_number)
    const nom = normalizarNombre(p.profiles?.full_name)
    const otros = new Map()
    if (mat && porMatricula.get(mat).length > 1) {
      for (const o of porMatricula.get(mat)) {
        if (o.id === p.id) continue
        otros.set(o.id, { pro: o, porMatricula: true, porNombre: !!otros.get(o.id)?.porNombre })
      }
    }
    if (nom && porNombre.get(nom).length > 1) {
      for (const o of porNombre.get(nom)) {
        if (o.id === p.id) continue
        const previo = otros.get(o.id)
        otros.set(o.id, { pro: o, porMatricula: !!previo?.porMatricula, porNombre: true })
      }
    }
    if (otros.size) resultado.set(p.id, [...otros.values()])
  }
  return resultado
}

function DuplicadoBadge({ tiene }) {
  if (!tiene) return null
  return (
    <span className="shrink-0 rounded-full bg-red-100 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-red-800">
      Duplicado
    </span>
  )
}

// ── Status badges ─────────────────────────────────────────────────────────────

// Antes esto era binario (Verificado / Pendiente): un profesional rechazado
// seguía mostrando "Pendiente" en la tabla, indistinguible de uno que
// todavía no fue revisado — el CEO lo señaló explícito ("actualizar tabla
// cuando se rechaza"). Ahora refleja las 4 combinaciones reales de
// is_verified + rejected_at + rejection_type.
function VerifiedBadge({ pro }) {
  if (pro.is_verified) {
    return (
      <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-xs font-medium bg-emerald-50 text-emerald-700">
        <ShieldCheck className="h-3 w-3" />
        Verificado{pro.verification_source === 'sisa' ? ' · REFEPS' : pro.verification_source === 'manual' ? ' · Manual' : ''}
      </span>
    )
  }
  // Va antes que los rechazos: un profesional en re-verificación no fue
  // rechazado (`rejected_at` sigue en null), pero tampoco es un alta nueva —
  // ya estuvo aprobado y sigue atendiendo su agenda. Sin este caso caería en
  // "Pendiente" y sería indistinguible de alguien que nunca fue revisado, que
  // es exactamente el problema que el CEO señaló con los rechazos.
  if (pro.reverification_pending) {
    return (
      <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-xs font-medium bg-violet-50 text-violet-700">
        <ArrowsClockwise className="h-3 w-3" />
        Re-verificación
      </span>
    )
  }
  if (pro.rejected_at && pro.rejection_type === 'permanente') {
    return (
      <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-xs font-medium bg-red-50 text-red-700">
        <XCircle className="h-3 w-3" />
        Rechazado
      </span>
    )
  }
  if (pro.rejected_at) {
    return (
      <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-xs font-medium bg-orange-50 text-orange-700">
        <Warning className="h-3 w-3" />
        Necesita revisión
      </span>
    )
  }
  return (
    <span className="inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium bg-amber-50 text-amber-700">
      Pendiente
    </span>
  )
}

/**
 * Estado del profesional en el pool de consulta inmediata.
 *
 * Son TRES estados, no dos, y confundirlos es lo que rompió el on-demand el
 * 2026-09-03: el switch (`is_on_demand`) es sólo la intención declarada; lo que
 * decide si el paciente lo ve es la vigencia (`on_demand_last_seen_at`, que dura
 * una hora desde el último latido).
 *
 *  - **Disponible** — entra al pool ahora mismo.
 *  - **Inactivo** — declaró disponibilidad y la vigencia venció. Normal: cerró
 *    la app hace rato. Vuelve solo cuando la abre.
 *  - **Sin vigencia** 🔴 — declaró disponibilidad y nunca se le escribió el
 *    latido. NO se arregla esperando: el profesional ve "Estás disponible" en su
 *    panel y el paciente no lo va a ver nunca. Es el síntoma del bug; si aparece
 *    en esta columna, hay algo roto en el latido.
 */
function DisponibilidadInmediata({ activo, ultimoLatido }) {
  if (!activo) return <span className="text-xs text-gray-300">—</span>

  if (!ultimoLatido) {
    return (
      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-medium bg-red-50 text-red-600"
            title="Tiene el switch prendido pero nunca se le escribió la vigencia — el paciente no lo ve, y esperando no se arregla">
        Sin vigencia
      </span>
    )
  }

  const desde = Date.now() - new Date(ultimoLatido).getTime()
  if (desde < ON_DEMAND_PRESENCE_TTL_MS) {
    return (
      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-medium bg-emerald-50 text-emerald-700">
        Disponible
      </span>
    )
  }

  return (
    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-medium bg-gray-100 text-gray-500"
          title={`Último latido: ${fmtDateTime(ultimoLatido)}`}>
      Inactivo
    </span>
  )
}

// La matrícula declarada primero (es la que decide el estado), después el resto.
// Mismo criterio que sisa-verify: sólo dígitos, sin ceros adelante.
function ordenarMatriculasRefeps(matriculas, declarada) {
  const digitos = v => String(v ?? '').replace(/\D/g, '').replace(/^0+/, '')
  const dec = digitos(declarada)
  return matriculas
    .map(m => ({ m, declarada: !!dec && digitos(m.matricula) === dec }))
    .sort((a, b) => (b.declarada - a.declarada) || (b.m.habilitada - a.m.habilitada))
}

function SisaBadge({ status }) {
  if (!status) return null
  const map = {
    habilitada:  { label: 'REFEPS: Habilitada',    cls: 'bg-emerald-50 text-emerald-700', Icon: ShieldCheck },
    suspendida:  { label: 'REFEPS: No habilitada', cls: 'bg-red-50 text-red-700',         Icon: ShieldSlash },
    no_coincide: { label: 'REFEPS: Otra matrícula', cls: 'bg-amber-50 text-amber-700',    Icon: ShieldWarning },
    not_found:   { label: 'REFEPS: No encontrado', cls: 'bg-gray-100 text-gray-600',      Icon: ShieldWarning },
    error:       { label: 'REFEPS: Error',         cls: 'bg-red-50 text-red-600',         Icon: Warning },
  }
  const s = map[status] ?? map.error
  const Icon = s.Icon
  return (
    <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-medium ${s.cls}`}>
      <Icon className="h-3 w-3" /> {s.label}
    </span>
  )
}

// ── Detail drawer ─────────────────────────────────────────────────────────────

function ProfessionalDrawer({ pro, duplicados = [], generalRate, onClose, onUpdated }) {
  const { porSlug, puedeRecetar } = useEspecialidades()
  const [detail, setDetail] = useState(null)
  const [loading, setLoading] = useState(true)

  // Editable fields
  const [dni, setDni] = useState('')
  const [licenseType, setLicenseType] = useState('MN')
  const [licenseNumber, setLicenseNumber] = useState('')
  const [licenseProvince, setLicenseProvince] = useState('')
  const [gender, setGender] = useState('')
  const [direccion, setDireccion] = useState({ address: '', latitude: null, longitude: null })
  const [editingCredentials, setEditingCredentials] = useState(false)

  const [verifying, setVerifying] = useState(false)
  const [approving, setApproving] = useState(false)
  const [reviewing, setReviewing] = useState(false)
  const [rejectionReason, setRejectionReason] = useState('')
  // null | 'revision' | 'permanente' — cuál de las dos acciones de rechazo
  // está mostrando el formulario ahora mismo.
  const [showReviewForm, setShowReviewForm] = useState(null)
  const [history, setHistory] = useState([])
  // B3 — plazo de acreditación de MP para este profesional. null = sin cargar
  // todavía; { count: 0, ... } = cargado pero sin cobros con el dato.
  const [settlementPlazo, setSettlementPlazo] = useState(null)
  const [intentosMp, setIntentosMp] = useState([])

  // A6 — subida/reemplazo de documentos por el super admin.
  const fileInputRef = useRef(null)
  const pendingFieldRef = useRef(null)
  const [uploadingDocKey, setUploadingDocKey] = useState(null)
  const [photoOpen, setPhotoOpen] = useState(false)
  // Override local: tras subir una foto nueva, el sidecart la muestra al toque
  // sin esperar a que `loadDetail()` vuelva a pegarle a la base.
  const [avatarOverride, setAvatarOverride] = useState(null)

  const idActual = useRef(null)
  const loadDetail = useCallback(async () => {
    setIntentosMp([])
    idActual.current = null
    setLoading(true)
    const [{ data, error }, historyRows] = await Promise.all([
      supabase
        .from('professional_profiles')
        .select(`
          *,
          profile:profiles!user_id(id, full_name, email, phone, dni, es_extranjero, gender, created_at, avatar_url)
        `)
        .eq('id', pro.id)
        .single(),
      professionalService.getVerificationHistory(pro.id).catch(() => []),
    ])

    if (!error && data) {
      setDetail(data)
      idActual.current = data.profile?.id ?? null
      if (data.profile?.id) {
        // payments.professional_id es profiles.id, no professional_profiles.id
        // (que es `pro.id`) — por eso va con el id anidado.
        paymentsService.getSettlementPlazo(data.profile.id).then(({ data: plazo }) => setSettlementPlazo(plazo))
        const idPedido = data.profile.id
        mpService.getIntentosConexion({ professionalId: idPedido, dias: 90, limite: 10 })
          // Si mientras tanto se abrió otro profesional, la respuesta vieja se descarta.
          .then(({ data: filas }) => { if (idActual.current === idPedido) setIntentosMp(filas) })
      }
      setDni(data.profile?.dni ?? '')
      setLicenseType(data.license_type ?? 'MN')
      setLicenseNumber(data.license_number ?? '')
      setLicenseProvince(data.license_province ?? '')
      setGender(data.profile?.gender ?? '')
      setDireccion({ address: data.address ?? '', latitude: data.latitude ?? null, longitude: data.longitude ?? null })
    }
    setHistory(historyRows)
    setLoading(false)
  }, [pro.id])

  useEffect(() => { loadDetail() }, [loadDetail])

  async function saveCredentials() {
    const updates = []

    // DNI y sexo viven en profiles
    const cambiosPerfil = {}
    if (dni !== (detail?.profile?.dni ?? '')) cambiosPerfil.dni = dni.trim() || null
    if (gender !== (detail?.profile?.gender ?? '')) cambiosPerfil.gender = gender || null
    if (Object.keys(cambiosPerfil).length) {
      const { error } = await supabase
        .from('profiles')
        .update(cambiosPerfil)
        .eq('id', detail.profile.id)
      if (error) { toast.error(`Error al guardar DNI/sexo: ${error.message}`); return }
    }

    // Dirección del consultorio — la receta electrónica la exige aunque el
    // profesional atienda sólo por video (Innovamed QBI248). Se la carga el
    // super admin cuando el profesional no llega (Mateo, 2026-09-28).
    if (direccion.address.trim() !== (detail?.address ?? '')) {
      // Calle y número, sí o sí (Mateo, 2026-11-02).
      const errorDir = validarDireccionConsultorio(direccion.address)
      if (errorDir) { toast.error(errorDir); return }
      const ubicada = await conCoordenadas(direccion)
      const { error } = await supabase
        .from('professional_profiles')
        // Con coordenadas: sin ellas el profesional no sale en el mapa del paciente.
        .update(ubicada)
        .eq('id', pro.id)
      if (error) { toast.error(`Error al guardar la dirección: ${error.message}`); return }
      if (ubicada.address && ubicada.latitude == null) {
        toast.warning('Guardamos la dirección pero no pudimos ubicarla en el mapa: el profesional no sale a los pacientes hasta que se elija una sugerencia o se ajuste.')
      }
    }

    // Save license to professional_profiles
    const provincia = licenseType === 'MP' ? (licenseProvince || null) : null
    if (licenseType !== detail?.license_type || licenseNumber !== (detail?.license_number ?? '')
        || provincia !== (detail?.license_province ?? null)) {
      const { error } = await supabase
        .from('professional_profiles')
        .update({ license_type: licenseType, license_number: licenseNumber.trim() || null, license_province: provincia })
        .eq('id', pro.id)
      if (error) { toast.error('Error al guardar matrícula'); return }
    }

    toast.success('Datos guardados')
    setEditingCredentials(false)
    await loadDetail()
    onUpdated()
  }

  async function handleSisaVerify() {
    setVerifying(true)
    try {
      const { data: { session } } = await supabase.auth.getSession()
      const res = await fetch(
        `${import.meta.env.VITE_SUPABASE_URL}/functions/v1/sisa-verify`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${session?.access_token}`,
          },
          body: JSON.stringify({ professionalId: pro.id }),
        }
      )
      const result = await res.json()

      if (result.code === 'REFEPS_NOT_CONFIGURED') {
        toast.warning('Falta cargar la credencial del Ministerio de Salud en este entorno')
        return
      }
      if (result.code === 'MISSING_DNI') {
        toast.warning('Ingresá el DNI del profesional primero')
        setEditingCredentials(true)
        return
      }
      if (!res.ok) {
        toast.error(`REFEPS: ${result.error ?? 'error desconocido'}`)
        return
      }

      if (result.sisaStatus === 'habilitada') {
        toast.success(`REFEPS: matrícula ${result.sisaMatricula ?? ''} habilitada`)
      } else if (result.sisaStatus === 'suspendida') {
        toast.warning('REFEPS: la matrícula figura no habilitada')
      } else if (result.sisaStatus === 'no_coincide') {
        toast.warning('REFEPS: está registrado, pero no con la matrícula que declaró')
      } else {
        toast.warning('REFEPS: el DNI no figura en el registro')
      }

      await loadDetail()
      onUpdated()
    } catch {
      toast.error('No se pudo consultar REFEPS')
    } finally {
      setVerifying(false)
    }
  }

  async function handleManualApprove() {
    setApproving(true)
    try {
      const { data: { user } } = await supabase.auth.getUser()
      await professionalService.approve(pro.id, user?.id ?? null)
      toast.success('Profesional verificado manualmente')
      await loadDetail()
      onUpdated()
    } catch {
      toast.error('Error al verificar')
    } finally {
      setApproving(false)
    }
  }

  // Reemplaza al viejo `handleReject` único: ahora son dos acciones
  // distintas (A4) — "necesita revisión" (el profesional puede corregir y
  // reenviar) y "rechazo permanente" (no puede reenviar más). El motivo es
  // obligatorio en las dos, igual que antes.
  async function handleReview(type) {
    if (!rejectionReason.trim()) { toast.warning('Ingresá el motivo'); return }
    setReviewing(true)
    try {
      const { data: { user } } = await supabase.auth.getUser()
      if (type === 'revision') {
        await professionalService.requestRevision(pro.id, user?.id ?? null, rejectionReason.trim())
        toast.success('Se le pidió revisión al profesional')
      } else {
        await professionalService.rejectPermanently(pro.id, user?.id ?? null, rejectionReason.trim())
        toast.success('Profesional rechazado permanentemente')
      }
      setShowReviewForm(null)
      setRejectionReason('')
      await loadDetail()
      onUpdated()
    } catch {
      toast.error('Error al guardar la revisión')
    } finally {
      setReviewing(false)
    }
  }

  // A6 — el super admin sube o reemplaza un documento en nombre del
  // profesional. Reusa `professionalService.uploadDocument` (mismo código
  // que Onboarding.jsx) — sólo cambiaron las policies del bucket (097) para
  // permitirle a `super_admin` escribir en una carpeta que no es la suya.
  function triggerDocUpload(field) {
    pendingFieldRef.current = field
    fileInputRef.current?.click()
  }

  async function handleDocFileSelected(e) {
    const file = e.target.files?.[0]
    const field = pendingFieldRef.current
    e.target.value = ''
    if (!file || !field || !detail?.profile?.id) return

    setUploadingDocKey(field.urlKey)
    try {
      const url = await professionalService.uploadDocument(detail.profile.id, file, 'professional-docs', field.fileName)
      await professionalService.upsert(detail.profile.id, { [field.camelKey]: url })
      toast.success(`${field.label}: documento actualizado`)
      await loadDetail()
      onUpdated()
    } catch {
      toast.error(`No pudimos subir "${field.label}"`)
    } finally {
      setUploadingDocKey(null)
    }
  }

  const d = detail
  const name = d?.profile?.full_name ?? pro.profiles?.full_name ?? '—'
  const email = d?.profile?.email ?? pro.profiles?.email ?? '—'
  const avatarUrl = avatarOverride ?? d?.profile?.avatar_url ?? pro.profiles?.avatar_url ?? null
  const specialtyLabel = porSlug[d?.specialty ?? pro.specialty] ?? d?.specialty ?? '—'

  return (
    <>
    <div className="fixed inset-0 z-40 flex justify-end">
      {/* Backdrop */}
      <div className="absolute inset-0 bg-black/30 backdrop-blur-sm" onClick={onClose} />

      {/* Drawer */}
      <div className="relative z-50 w-full max-w-md bg-white shadow-2xl flex flex-col h-full overflow-hidden">
        {/* Header */}
        <div className="flex items-start gap-3 p-5 border-b border-gray-100">
          <Avatar name={name} url={avatarUrl} size={40} onClick={() => setPhotoOpen(true)} />
          <div className="flex-1 min-w-0">
            <p className="font-semibold text-gray-900 truncate">{name}</p>
            <p className="text-xs text-gray-400 truncate">{email}</p>
            <div className="flex items-center gap-1.5 flex-wrap mt-1.5">
              <VerifiedBadge pro={d ?? pro} />
              {d?.sisa_status && <SisaBadge status={d.sisa_status} />}
            </div>
          </div>
          <button type="button" onClick={onClose}
            className="p-1.5 rounded-lg hover:bg-gray-100 text-gray-400 shrink-0">
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-5 space-y-6">
          {loading ? (
            <div className="space-y-3">
              {[1,2,3,4].map(i => <div key={i} className="h-10 bg-gray-100 rounded-xl animate-pulse" />)}
            </div>
          ) : (
            <>
              {/* Info rápida */}
              <div className="grid grid-cols-2 gap-3 text-sm">
                <div>
                  <p className="text-xs text-gray-400 mb-0.5">Especialidad</p>
                  <p className="font-medium text-gray-800">{specialtyLabel}</p>
                </div>
                <div>
                  <p className="text-xs text-gray-400 mb-0.5">Registro</p>
                  <p className="font-medium text-gray-800">{fmt(d?.created_at)}</p>
                </div>
                {d?.profile?.phone && (
                  <div>
                    <p className="text-xs text-gray-400 mb-0.5">Teléfono</p>
                    <p className="font-medium text-gray-800">{d.profile.phone}</p>
                  </div>
                )}
                {d?.submitted_at && (
                  <div>
                    <p className="text-xs text-gray-400 mb-0.5">Onboarding enviado</p>
                    <p className="font-medium text-gray-800">{fmt(d.submitted_at)}</p>
                  </div>
                )}
              </div>

              {/* Mercado Pago — conexión + plazo de acreditación (B3) */}
              <div className="rounded-xl border border-gray-200 px-4 py-3 flex items-start gap-3">
                <div className={`w-8 h-8 rounded-lg flex items-center justify-center shrink-0 ${d?.mp_connected ? 'bg-emerald-50' : 'bg-red-50'}`}>
                  <Clock className={`h-4 w-4 ${d?.mp_connected ? 'text-emerald-600' : 'text-red-500'}`} />
                </div>
                <div className="min-w-0">
                  <p className="text-sm font-medium text-gray-800">
                    Mercado Pago: {d?.mp_connected ? 'Conectado' : 'Sin conectar'}
                    {d?.mp_account_label && <span className="text-gray-400 font-normal"> · {d.mp_account_label}</span>}
                  </p>
                  <p className="text-xs text-gray-500 mt-0.5">
                    {settlementPlazo?.count
                      ? `Retira su plata a los ${formatSettlementPlazo(settlementPlazo)} de cada cobro.`
                      : 'Plazo de acreditación: sin cobros liquidados todavía.'}
                  </p>
                  {intentosMp.length > 0 && (
                    <div className="mt-2">
                      <p className="text-xs text-gray-400 mb-1">Intentos de conexión</p>
                      <ul className="space-y-0.5">
                        {intentosMp.map(i => {
                          const r = resultadoIntento(i)
                          return (
                            <li key={i.id} className="text-xs text-gray-600">
                              {fmtDateTime(i.iniciado_at)} · {ORIGEN_LABEL[i.origen] ?? i.origen} ·{' '}
                              <span className={RESULTADO_CLASE[r]}>{RESULTADO_LABEL[r]}</span>
                              {i.error && <span className="text-gray-400"> ({errorIntentoLegible(i.error)})</span>}
                            </li>
                          )
                        })}
                      </ul>
                    </div>
                  )}
                </div>
              </div>

              {/* Tarifas — mismo criterio que `PrecioBadge`/`tienePrecio` (migración
                  176): si ninguno de los tres llega al piso de $15.000, no
                  aparece en la búsqueda del paciente aunque esté verificado. */}
              <div className="rounded-xl border border-gray-200 px-4 py-3 flex items-start gap-3">
                <div className={`w-8 h-8 rounded-lg flex items-center justify-center shrink-0 ${tienePrecio(d ?? {}) ? 'bg-emerald-50' : 'bg-red-50'}`}>
                  <CurrencyDollar className={`h-4 w-4 ${tienePrecio(d ?? {}) ? 'text-emerald-600' : 'text-red-500'}`} />
                </div>
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-medium text-gray-800">
                    Tarifas: {tienePrecio(d ?? {}) ? 'Cargadas' : 'Sin cargar'}
                  </p>
                  <div className="grid grid-cols-3 gap-2 mt-1.5 text-xs">
                    <div>
                      <p className="text-gray-400">Videollamada</p>
                      <p className="font-medium text-gray-700">{d?.price_video ? formatARS(d.price_video) : <span className="text-amber-600">Sin cargar</span>}</p>
                    </div>
                    <div>
                      <p className="text-gray-400">Presencial</p>
                      <p className="font-medium text-gray-700">{d?.price_presencial ? formatARS(d.price_presencial) : <span className="text-amber-600">Sin cargar</span>}</p>
                    </div>
                    <div>
                      <p className="text-gray-400">Genérico</p>
                      <p className="font-medium text-gray-700">{d?.session_price ? formatARS(d.session_price) : <span className="text-amber-600">Sin cargar</span>}</p>
                    </div>
                  </div>
                </div>
              </div>

              {/* Atiende los pedidos de receta de la farmacia (migración 254). */}
              {d?.id && (
                <MedicoHealthierToggle
                  key={d.id}
                  professionalProfileId={d.id}
                  valor={d.medico_healthier}
                  verificado={d.is_verified}
                  onChanged={onUpdated}
                />
              )}

              {/* Comisión propia (migración 184): tasa, vencimiento y motivo, con historial. */}
              {d?.profile?.id && (
                <ComisionProfesional professionalId={d.profile.id} generalRate={generalRate} onChanged={onUpdated} />
              )}

              {/* Credenciales y datos para recetar. Sin overflow-hidden: las
                  sugerencias de la dirección se abren hacia abajo y quedaban
                  cortadas por la tarjeta. */}
              <div className="rounded-xl border border-gray-200">
                <div className="flex items-center justify-between px-4 py-3 bg-gray-50 border-b border-gray-100 rounded-t-xl">
                  <div className="flex items-center gap-2 text-sm font-semibold text-gray-700">
                    <IdentificationCard className="h-4 w-4 text-gray-400" />
                    Credenciales y datos para recetar
                  </div>
                  {!editingCredentials && (
                    <button type="button" onClick={() => setEditingCredentials(true)}
                      className="flex items-center gap-1 text-xs text-brand hover:underline">
                      <Pencil className="h-3 w-3" /> Editar
                    </button>
                  )}
                </div>
                <div className="p-4 space-y-3">
                  {puedeRecetar(d?.specialty) && (() => {
                    const falta = faltanParaRecetar({
                      dni: d?.profile?.dni, gender: d?.profile?.gender, licenseNumber: d?.license_number,
                      licenseType: d?.license_type, licenseProvince: d?.license_province,
                      address: d?.address, hasSignature: d?.has_signature,
                    })
                    return falta.length
                      ? <p data-testid="falta-para-recetar" className="text-xs rounded-lg bg-amber-50 text-amber-800 px-3 py-2">
                          <strong>No puede recetar todavía.</strong> Le falta: {falta.join(', ')}.
                          {falta.includes('firma') && ' La firma la tiene que cargar el profesional.'}
                        </p>
                      : <p data-testid="falta-para-recetar" className="text-xs rounded-lg bg-emerald-50 text-emerald-700 px-3 py-2">
                          Tiene todo lo que pide la receta electrónica.
                        </p>
                  })()}
                  {editingCredentials ? (
                    <>
                      <div>
                        <label className="text-xs text-gray-500 mb-1 block">DNI</label>
                        <input type="text" value={dni} onChange={e => setDni(e.target.value)}
                          placeholder="Ej: 28123456" className="form-input text-sm" />
                      </div>
                      <div className="grid grid-cols-3 gap-2">
                        <div>
                          <label className="text-xs text-gray-500 mb-1 block">Tipo</label>
                          <select value={licenseType} onChange={e => setLicenseType(e.target.value)} className="form-select text-sm">
                            <option value="MN">MN</option>
                            <option value="MP">MP</option>
                          </select>
                        </div>
                        <div className="col-span-2">
                          <label className="text-xs text-gray-500 mb-1 block">Número</label>
                          <input type="text" value={licenseNumber} onChange={e => setLicenseNumber(e.target.value)}
                            placeholder="Ej: 123456" className="form-input text-sm" />
                        </div>
                      </div>
                      {licenseType === 'MP' && (
                        <div>
                          <label className="text-xs text-gray-500 mb-1 block">Provincia de la matrícula</label>
                          <select value={licenseProvince} onChange={e => setLicenseProvince(e.target.value)}
                            className="form-select text-sm" data-testid="sa-provincia-matricula">
                            <option value="">Sin cargar</option>
                            {PROVINCIAS_MATRICULA.map(p => <option key={p.value} value={p.value}>{p.label}</option>)}
                          </select>
                        </div>
                      )}
                      <div>
                        <label className="text-xs text-gray-500 mb-1 block">Sexo</label>
                        <select value={gender} onChange={e => setGender(e.target.value)} className="form-select text-sm">
                          <option value="">Sin cargar</option>
                          {OPCIONES_SEXO.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
                        </select>
                      </div>
                      <AddressAutocomplete
                        label="Dirección del consultorio"
                        exigirNumero
                        value={direccion}
                        onChange={setDireccion}
                      />
                      <div className="flex gap-2">
                        <button type="button" onClick={() => setEditingCredentials(false)}
                          className="btn-secondary flex-1 py-1.5 text-xs">Cancelar</button>
                        <button type="button" onClick={saveCredentials}
                          className="btn-primary flex-1 py-1.5 text-xs">Guardar</button>
                      </div>
                    </>
                  ) : (
                    <div className="grid grid-cols-2 gap-3 text-sm">
                      <div>
                        <p className="text-xs text-gray-400 mb-0.5">DNI</p>
                        <p className="font-medium text-gray-800">{d?.profile?.dni ?? <span className="text-amber-600">Sin cargar</span>}</p>
                        {d?.profile?.es_extranjero && (
                          <p className="text-[11px] text-sky-700 mt-0.5">Extranjero</p>
                        )}
                      </div>
                      <div>
                        <p className="text-xs text-gray-400 mb-0.5">Matrícula</p>
                        <p className="font-medium text-gray-800">
                          {d?.license_type && d?.license_number
                            ? `${d.license_type} ${d.license_number}`
                            : <span className="text-amber-600">Sin cargar</span>}
                        </p>
                        {d?.license_type === 'MP' && (
                          <p className="text-[11px] mt-0.5" data-testid="sa-provincia-matricula-valor">
                            {etiquetaProvincia(d.license_province) || <span className="text-amber-600">Provincia sin cargar</span>}
                          </p>
                        )}
                      </div>
                      <div>
                        <p className="text-xs text-gray-400 mb-0.5">Sexo</p>
                        <p className="font-medium text-gray-800">
                          {OPCIONES_SEXO.find(o => o.value === d?.profile?.gender)?.label ?? <span className="text-amber-600">Sin cargar</span>}
                        </p>
                      </div>
                      <div className="col-span-2">
                        <p className="text-xs text-gray-400 mb-0.5">Dirección del consultorio</p>
                        <p className="font-medium text-gray-800">{d?.address || <span className="text-amber-600">Sin cargar</span>}</p>
                      </div>
                      {d?.sisa_matricula && (
                        <div className="col-span-2">
                          <p className="text-xs text-gray-400 mb-0.5">Matrícula en REFEPS</p>
                          <p className="font-medium text-emerald-700">{d.sisa_matricula}</p>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </div>

              {/* Documentos subidos — A6: el super admin puede subir/reemplazar
                  cada uno acá mismo, no sólo verlos. Un solo <input type=file>
                  oculto, reusado por todas las filas vía triggerDocUpload(). */}
              <input
                ref={fileInputRef}
                type="file"
                accept=".pdf,.jpg,.jpeg,.png"
                className="hidden"
                onChange={handleDocFileSelected}
              />
              <div className="rounded-xl border border-gray-200 overflow-hidden">
                <div className="flex items-center gap-2 px-4 py-3 bg-gray-50 border-b border-gray-100 text-sm font-semibold text-gray-700">
                  <FileText className="h-4 w-4 text-gray-400" />
                  Documentos
                </div>
                <div className="p-4 space-y-2">
                  {DOC_FIELDS.map(field => {
                    const url = d?.[field.urlKey]
                    const isUploading = uploadingDocKey === field.urlKey
                    return (
                      <div key={field.urlKey} className="flex items-center justify-between text-sm gap-2">
                        <span className="text-gray-600">{field.label}</span>
                        <div className="flex items-center gap-3 shrink-0">
                          {url
                            ? <SignedDocLink url={url}
                                className="flex items-center gap-1 text-brand hover:underline text-xs font-medium">
                                Ver <ArrowSquareOut className="h-3 w-3" />
                              </SignedDocLink>
                            : <span className="text-xs text-gray-400">No subido</span>}
                          <button type="button" onClick={() => triggerDocUpload(field)} disabled={isUploading}
                            className="flex items-center gap-1 text-xs font-medium text-gray-500 hover:text-brand transition-colors disabled:opacity-60">
                            {isUploading
                              ? <CircleNotch className="h-3 w-3 animate-spin" />
                              : <UploadSimple className="h-3 w-3" />}
                            {url ? 'Reemplazar' : 'Subir'}
                          </button>
                        </div>
                      </div>
                    )
                  })}
                </div>
              </div>

              {/* Verificación SISA */}
              <div className="rounded-xl border border-gray-200 overflow-hidden">
                <div className="flex items-center gap-2 px-4 py-3 bg-gray-50 border-b border-gray-100 text-sm font-semibold text-gray-700">
                  <ShieldCheck className="h-4 w-4 text-gray-400" />
                  Matrícula en REFEPS
                </div>
                <div className="p-4 space-y-3">
                  {d?.sisa_status && (
                    <div className="text-xs text-gray-500 space-y-1">
                      <div className="flex items-center gap-2">
                        <SisaBadge status={d.sisa_status} />
                      </div>
                      {d.sisa_verified_at && (
                        <p>Consultado el {fmt(d.sisa_verified_at)}</p>
                      )}
                      {d.sisa_raw?.fuente && <p>Fuente: {d.sisa_raw.fuente}</p>}
                      {d.sisa_raw?.nombre && <p>Registrado como {d.sisa_raw.nombre}</p>}
                      {d.sisa_raw?.matricula_declarada !== undefined && (
                        <p>Declaró: {d.sisa_raw.matricula_declarada || 'sin matrícula'}</p>
                      )}
                      {d.sisa_raw?.matriculas?.length > 0 && (
                        <ul className="bg-gray-50 rounded-lg p-2 mt-1 space-y-2 text-[11px] text-gray-600">
                          {ordenarMatriculasRefeps(d.sisa_raw.matriculas, d.sisa_raw.matricula_declarada).map(({ m, declarada }, i) => (
                            <li key={i} className="flex justify-between gap-2">
                              <span>
                                <span className={declarada ? 'font-semibold text-gray-800' : ''}>
                                  {m.profesion} · {m.matricula}{m.jurisdiccion ? ` · ${m.jurisdiccion}` : ''}
                                  {declarada && ' · la que declaró'}
                                </span>
                                {(m.emisor || m.desde) && (
                                  <span className="block text-gray-400">
                                    {[m.emisor, m.desde && `desde ${m.desde.slice(0, 4)}`].filter(Boolean).join(' · ')}
                                  </span>
                                )}
                              </span>
                              <span className={`shrink-0 ${m.habilitada ? 'text-emerald-700' : 'text-red-600'}`}>
                                {m.habilitada ? 'Habilitada' : 'No habilitada'}
                              </span>
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  )}
                  <button type="button" onClick={handleSisaVerify} disabled={verifying}
                    className="w-full flex items-center justify-center gap-2 text-sm font-semibold py-2.5 px-4 rounded-xl bg-brand/10 text-brand hover:bg-brand/20 transition-colors disabled:opacity-60">
                    {verifying
                      ? <><CircleNotch className="h-4 w-4 animate-spin" /> Consultando REFEPS…</>
                      : <><ShieldCheck className="h-4 w-4" /> Verificar en REFEPS</>}
                  </button>
                  <p className="text-[11px] text-gray-400 text-center">
                    Consulta automática al registro del Ministerio de Salud con el DNI del profesional. Si la matrícula declarada figura habilitada, queda verificado.
                  </p>

                  {/* Respaldo manual, por si el bus del Ministerio no responde */}
                  <div className="pt-3 mt-1 border-t border-gray-100">
                    <RefepsCheckLink fullName={name} dni={d?.profile?.dni} />
                  </div>
                </div>
              </div>

              {/* Cambios sin revisar (migración 132). Sin esto, un verificado
                  que vuelve a la cola llega sin ninguna pista de qué mirar —
                  el legajo entero se ve idéntico salvo el campo que tocó. */}
              {d?.reverification_pending && (
                <div className="rounded-xl border border-violet-200 bg-violet-50 p-3">
                  <p className="text-xs font-semibold text-violet-700 mb-2 flex items-center gap-1.5">
                    <ArrowsClockwise className="h-3.5 w-3.5" />
                    Cambió datos ya verificados — {fmt(d.reverification_requested_at)}
                  </p>
                  <ul className="space-y-1.5">
                    {(d.reverification_changes ?? []).map((c, i) => (
                      <li key={i} className="text-sm text-violet-900">
                        <span className="font-medium">{CAMPOS_SENSIBLES[c.campo] ?? c.campo}:</span>{' '}
                        <span className="line-through opacity-60">{valorLegible(c.campo, c.antes, porSlug)}</span>
                        {' → '}
                        <span className="font-medium">{valorLegible(c.campo, c.ahora, porSlug)}</span>
                      </li>
                    ))}
                  </ul>
                  <p className="text-xs text-violet-600 mt-2">
                    Sigue atendiendo los turnos que ya tenía agendados, pero no recibe consultas nuevas hasta que lo apruebes.
                  </p>
                </div>
              )}

              {/* Estado de rechazo actual — A4: el motivo siempre visible, y
                  distingue si el profesional puede reenviar o no (el
                  profesional ve exactamente lo mismo en su dashboard). */}
              {d?.rejection_reason && (
                <div className={`rounded-xl border p-3 ${d.rejection_type === 'permanente' ? 'border-red-200 bg-red-50' : 'border-orange-200 bg-orange-50'}`}>
                  <p className={`text-xs font-semibold mb-1 ${d.rejection_type === 'permanente' ? 'text-red-700' : 'text-orange-700'}`}>
                    {d.rejection_type === 'permanente' ? 'Rechazado permanentemente — motivo' : 'Necesita revisión — motivo'}
                  </p>
                  <p className={`text-sm ${d.rejection_type === 'permanente' ? 'text-red-700' : 'text-orange-700'}`}>{d.rejection_reason}</p>
                  {d.rejection_type === 'permanente' && (
                    <p className="text-xs text-red-600 mt-1.5">El profesional no puede reenviar su perfil.</p>
                  )}
                </div>
              )}

              {/* Review form — un solo formulario, dos acciones (A4). El
                  motivo es obligatorio para las dos. */}
              {showReviewForm && (
                <div className="space-y-2">
                  <textarea
                    value={rejectionReason}
                    onChange={e => setRejectionReason(e.target.value)}
                    placeholder={showReviewForm === 'permanente'
                      ? 'Motivo del rechazo permanente (el profesional lo va a ver)…'
                      : 'Qué le falta corregir (el profesional lo va a ver)…'}
                    rows={3}
                    className="form-textarea resize-none text-sm w-full"
                  />
                  {showReviewForm === 'permanente' && (
                    <p className="text-xs text-red-600">Esta acción es definitiva: el profesional no va a poder reenviar su perfil.</p>
                  )}
                  <div className="flex gap-2">
                    <button type="button" onClick={() => { setShowReviewForm(null); setRejectionReason('') }}
                      className="btn-secondary flex-1 py-2 text-sm">Cancelar</button>
                    <button type="button" onClick={() => handleReview(showReviewForm)} disabled={reviewing}
                      className="btn-danger flex-1 py-2 text-sm flex items-center justify-center gap-1">
                      {reviewing ? <CircleNotch className="h-4 w-4 animate-spin" /> : null}
                      {showReviewForm === 'permanente' ? 'Confirmar rechazo permanente' : 'Confirmar — pedir revisión'}
                    </button>
                  </div>
                </div>
              )}

              {/* A5 — quién verificó, cuándo, y el historial completo (puede
                  pasar varias veces sobre el mismo profesional). */}
              <div className="rounded-xl border border-gray-200 overflow-hidden">
                <div className="flex items-center gap-2 px-4 py-3 bg-gray-50 border-b border-gray-100 text-sm font-semibold text-gray-700">
                  <ClockCounterClockwise className="h-4 w-4 text-gray-400" />
                  Historial de verificación
                </div>
                <div className="p-4">
                  {history.length === 0 ? (
                    <p className="text-xs text-gray-400">Todavía no hay ninguna revisión registrada.</p>
                  ) : (
                    <ul className="space-y-3">
                      {history.map(h => {
                        const info = REVIEW_ACTION_LABELS[h.action] ?? { label: h.action, cls: 'text-gray-700' }
                        return (
                          <li key={h.id} className="text-xs">
                            <div className="flex items-center justify-between gap-2">
                              <span className={`font-semibold ${info.cls}`}>{info.label}</span>
                              <span className="text-gray-400">{fmtDateTime(h.createdAt)}</span>
                            </div>
                            <p className="text-gray-500 mt-0.5">
                              Por {h.reviewer?.fullName ?? h.reviewer?.full_name ?? 'Admin'}
                              {(h.reviewer?.email) ? ` · ${h.reviewer.email}` : ''}
                            </p>
                            {h.reason && <p className="text-gray-600 mt-0.5 bg-gray-50 rounded-lg p-2">{h.reason}</p>}
                          </li>
                        )
                      })}
                    </ul>
                  )}
                </div>
              </div>
            </>
          )}
        </div>

        {/* Footer actions */}
        {!loading && (
          <div className="p-4 border-t border-gray-100 space-y-2">
            {/* Duplicados — se muestra SIEMPRE que hay otra cuenta con la misma
                matrícula o el mismo nombre, esté o no ya verificado: el caso
                real (Federico Beber) eran dos cuentas YA aprobadas, así que
                frenar el aviso sólo para el pendiente lo hubiera escondido
                justo donde hacía falta. */}
            {duplicados.map(({ pro: otro, porMatricula, porNombre }) => {
              const otroNombre = otro.profiles?.full_name ?? '—'
              const otroEmail = otro.profiles?.email ?? '—'
              const motivo = porMatricula && porNombre ? 'esta matrícula y este nombre'
                : porMatricula ? 'esta matrícula' : 'este nombre'
              return (
                <div key={otro.id} className="flex items-start gap-2 rounded-xl border border-red-200 bg-red-50 px-3 py-2.5 text-xs text-red-800">
                  <Warning className="h-4 w-4 shrink-0 mt-0.5" />
                  <span>
                    Ya hay otra cuenta con {motivo}: <strong>{otroNombre}</strong> ({otroEmail},{' '}
                    {otro.is_verified ? 'verificada' : 'sin verificar'}, {otro.is_active ? 'activa' : 'inactiva'})
                  </span>
                </div>
              )
            })}
            {/* Aviso ANTES del botón de aprobar, no después — es lo que hay
                que saber antes de decidir, no una consecuencia a descubrir
                después de haber aprobado. */}
            {!d?.is_verified && d && !tienePrecio(d) && (
              <div className="flex items-start gap-2 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2.5 text-xs text-amber-800">
                <Warning className="h-4 w-4 shrink-0 mt-0.5" />
                <span>
                  No tiene precio cargado: aunque lo apruebes, no va a aparecer en la búsqueda hasta
                  que lo cargue. Le avisamos por mail al aprobarlo.
                </span>
              </div>
            )}
            {!d?.is_verified ? (
              <button type="button" onClick={handleManualApprove} disabled={approving}
                className="w-full flex items-center justify-center gap-2 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-sm font-semibold transition-colors disabled:opacity-60">
                {approving
                  ? <CircleNotch className="h-4 w-4 animate-spin" />
                  : <Check className="h-4 w-4" />}
                Verificar manualmente
              </button>
            ) : (
              <div className="flex items-center justify-center gap-2 text-sm text-emerald-700">
                <ShieldCheck className="h-4 w-4" />
                Verificado el {fmt(d?.verified_at ?? d?.updated_at)}
              </div>
            )}
            {!showReviewForm && (
              <div className="flex gap-2">
                <button type="button" onClick={() => { setShowReviewForm('revision'); setRejectionReason('') }}
                  className="flex-1 py-2 rounded-xl border border-orange-200 text-orange-700 text-sm font-medium hover:bg-orange-50 transition-colors">
                  Pedir revisión
                </button>
                <button type="button" onClick={() => { setShowReviewForm('permanente'); setRejectionReason('') }}
                  className="flex-1 py-2 rounded-xl border border-red-200 text-red-600 text-sm font-medium hover:bg-red-50 transition-colors">
                  Rechazo permanente
                </button>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
    {photoOpen && (
      <PhotoLightbox
        name={name}
        url={avatarUrl}
        profileId={d?.profile?.id ?? pro.profiles?.id}
        onClose={() => setPhotoOpen(false)}
        onUploaded={newUrl => setAvatarOverride(newUrl)}
      />
    )}
    </>
  )
}

// ── Main component ─────────────────────────────────────────────────────────────

/**
 * Avisos de "completó su DNI" (migración 225). Va arriba de la lista: son
 * profesionales verificados que siguieron verificados (SISA coincide) o que
 * volvieron a revisión, y en los dos casos alguien tiene que enterarse.
 */
function AvisosDni({ avisos, onAbrir, onVisto }) {
  if (!avisos.length) return null
  const color = {
    coincide: 'text-green-700 bg-green-50 border-green-200',
    no_coincide: 'text-amber-800 bg-amber-50 border-amber-200',
    sin_respuesta: 'text-amber-800 bg-amber-50 border-amber-200',
    pendiente: 'text-gray-700 bg-gray-50 border-gray-200',
  }
  return (
    <div className="space-y-2" data-testid="avisos-dni">
      {avisos.map(a => (
        <div key={a.id} className={`flex flex-wrap items-center gap-x-3 gap-y-1 rounded-xl border px-4 py-3 text-sm ${color[a.resultado] ?? color.pendiente}`}>
          <span className="flex-1 min-w-[12rem]">
            <span className="font-semibold">{a.profile?.full_name || a.profile?.email || 'Un profesional'}</span>
            {' completó su DNI · '}{ETIQUETA_SISA[a.resultado] ?? a.resultado}
            {a.resultado === 'coincide' ? ' — sigue verificado' : a.resultado !== 'pendiente' ? ' — volvió a revisión' : ''}
            {a.detalle && <span className="block text-xs opacity-80">{a.detalle} · {fmtDateTime(a.created_at)}</span>}
          </span>
          <button type="button" onClick={() => onAbrir(a)} className="font-semibold underline">Ver legajo</button>
          <button type="button" onClick={() => onVisto(a)} className="text-xs opacity-80 hover:opacity-100">Listo</button>
        </div>
      ))}
    </div>
  )
}

export default function SuperAdminProfesionales() {
  const { porSlug, puedeRecetar } = useEspecialidades()
  const [professionals, setProfessionals] = useState([])
  const [consultationMap, setConsultationMap] = useState({})
  const [loading, setLoading] = useState(true)
  // El nav "Pendientes verificación" linkea acá con ?filter=pendientes en vez
  // de duplicar esta página — así el filtro y los datos son siempre los mismos.
  const [searchParams] = useSearchParams()
  const [filter, setFilter] = useState(searchParams.get('filter') || 'todos')
  // El nav linkea con distintos ?filter= a esta misma ruta — sin esto, ir de
  // "Verificados" a "Pendientes verificación" (o viceversa) por el sidebar no
  // remonta el componente, así que el useState de arriba no vuelve a leer la
  // URL y el filtro visual queda pegado en lo que estaba antes.
  useEffect(() => {
    setFilter(searchParams.get('filter') || 'todos')
  }, [searchParams])
  const [search, setSearch] = useState('')
  const [selected, setSelected] = useState(null)
  // Comisión propia de cada profesional (por profiles.id) y la general.
  const [comisiones, setComisiones] = useState({})
  // Intentos de conectar MP de los últimos 30 días, por profiles.id (migración 270).
  const [intentosMp, setIntentosMp] = useState({})
  const [generalRate, setGeneralRate] = useState(null)
  const [incluirPrueba] = useIncluirPrueba()

  async function fetchData() {
    setLoading(true)
    try {
      const [profResult, consultResult] = await Promise.all([
        sinPrueba(supabase
          .from('professional_profiles')
          .select('id, specialty, is_verified, is_active, verification_source, sisa_status, mp_connected, mp_account_label, has_signature, is_on_demand, on_demand_last_seen_at, medico_healthier, average_rating, total_reviews, created_at, rejected_at, rejection_type, reverification_pending, price_video, price_presencial, session_price, license_number, license_type, license_province, address, latitude, longitude, profiles!user_id(id, full_name, email, phone, dni, es_extranjero, gender, created_at, utm_source, avatar_url)')
          .eq('dado_de_baja', false) // bajas lógicas (188) fuera
          .order('created_at', { ascending: false }), incluirPrueba),
        sinPrueba(supabase.from('consultations').select('professional_id'), incluirPrueba),
      ])

      if (profResult.error) throw profResult.error
      setProfessionals(profResult.data ?? [])
      comisionService.getComisionesDeProfesionales().then(setComisiones).catch(() => {})
      mpService.getIntentosConexion({ dias: 30 }).then(({ data: filas }) => {
        // Por profesional (profiles.id): cuántos intentos y cómo terminó el último.
        const porPro = {}
        for (const i of filas) {
          const acc = porPro[i.professional_id] ?? (porPro[i.professional_id] = { total: 0, ultimo: i })
          acc.total += 1
        }
        setIntentosMp(porPro)
      })
      paymentsService.getPlatformSettings().then(s => setGeneralRate(s?.commissionRate ?? null)).catch(() => {})

      const map = {}
      for (const row of consultResult.data ?? []) {
        if (!row.professional_id) continue
        map[row.professional_id] = (map[row.professional_id] || 0) + 1
      }
      setConsultationMap(map)
    } catch {
      toast.error('Error al cargar los profesionales')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => { fetchData() }, [incluirPrueba]) // eslint-disable-line react-hooks/exhaustive-deps

  const [avisosDni, setAvisosDni] = useState([])
  const cargarAvisosDni = () => avisosDniService.listarSinVer({ incluirPrueba }).then(setAvisosDni).catch(() => setAvisosDni([]))
  useEffect(() => { cargarAvisosDni() }, [incluirPrueba]) // eslint-disable-line react-hooks/exhaustive-deps
  const abrirLegajoDeAviso = (a) => {
    const pro = professionals.find(p => p.id === a.professional_profile_id)
    if (pro) setSelected(pro)
    else toast.info('Ese profesional no está en la lista (¿dado de baja?)')
  }
  const marcarAvisoVisto = async (a) => {
    try {
      await avisosDniService.marcarVisto(a.id)
      setAvisosDni(prev => prev.filter(x => x.id !== a.id))
    } catch (err) {
      toast.error(`No se pudo marcar: ${err.message}`)
    }
  }

  // Recalcula sólo cuando cambia la lista (fetchData la vuelve a traer entera
  // después de cualquier acción del drawer, `onUpdated` más abajo) — no en
  // cada render ni en cada tecla del buscador.
  const duplicadosPorId = useMemo(() => calcularDuplicados(professionals), [professionals])

  const filtered = professionals.filter(p => {
    if (filter === 'verificados' && !p.is_verified) return false
    // "Pendientes" ahora excluye a los ya rechazados (revisión o permanente)
    // — antes de la 097 no había forma de distinguirlos y quedaban mezclados
    // acá, que es exactamente lo que el CEO pidió arreglar.
    if (filter === 'pendientes' && (p.is_verified || p.rejected_at)) return false
    if (filter === 'rechazados' && !p.rejected_at) return false
    if (filter === 'sin-mp' && p.mp_connected) return false
    if (filter === 'extranjeros' && !p.profiles?.es_extranjero) return false
    if (search.trim()) {
      const q = search.toLowerCase()
      const name = p.profiles?.full_name?.toLowerCase() ?? ''
      const email = p.profiles?.email?.toLowerCase() ?? ''
      const specialty = (porSlug[p.specialty] ?? p.specialty ?? '').toLowerCase()
      if (!name.includes(q) && !email.includes(q) && !specialty.includes(q)) return false
    }
    return true
  })

  const pills = [
    { key: 'todos', label: 'Todos' },
    { key: 'verificados', label: 'Verificados' },
    { key: 'pendientes', label: 'Pendientes' },
    { key: 'rechazados', label: 'Rechazados' },
    { key: 'sin-mp', label: 'Sin MP' },
    { key: 'extranjeros', label: 'Extranjeros' },
  ]

  // El id a dar de baja es el del profile (profiles.id), no el de professional_profiles.
  // "Eliminar" es una baja lógica (migración 188): no se borra nada.
  const selection = useBulkSelection(filtered.map(p => p.profiles?.id).filter(Boolean))
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [deleting, setDeleting] = useState(false)

  const deleteSelected = async (ids) => {
    setDeleting(true)
    try {
      await adminService.deleteProfiles(ids)
      setProfessionals(prev => prev.filter(p => !ids.includes(p.profiles?.id)))
      selection.clear()
      setConfirmOpen(false)
      if (selected && ids.includes(selected.profiles?.id)) setSelected(null)
      toast.success(`${ids.length} profesional${ids.length === 1 ? '' : 'es'} eliminado${ids.length === 1 ? '' : 's'}`)
    } catch (err) {
      toast.error(err.message || 'No se pudo eliminar')
    } finally {
      setDeleting(false)
    }
  }

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold text-gray-900">Profesionales</h1>
        <p className="text-sm text-gray-500 mt-1">
          {loading ? 'Cargando…' : `${professionals.length} profesionales registrados`}
        </p>
        <IncluirPruebaToggle className="mt-3" />
      </div>

      <AvisosDni avisos={avisosDni} onAbrir={abrirLegajoDeAviso} onVisto={marcarAvisoVisto} />

      <div className="flex flex-col sm:flex-row gap-3 items-start sm:items-center justify-between">
        <div className="flex gap-2 flex-wrap">
          {pills.map(pill => (
            <button key={pill.key} onClick={() => setFilter(pill.key)}
              className={`px-4 py-1.5 rounded-full text-sm font-medium transition-colors ${
                filter === pill.key
                  ? 'bg-[#7CB38B] text-white'
                  : 'bg-white text-gray-600 border border-gray-200 hover:border-[#7CB38B] hover:text-[#7CB38B]'
              }`}>
              {pill.label}
            </button>
          ))}
        </div>
        <div className="relative w-full sm:w-64">
          <MagnifyingGlass size={16} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
          <input type="text" placeholder="Buscar profesional…" value={search}
            onChange={e => setSearch(e.target.value)}
            className="form-input pl-9 w-full text-sm" />
        </div>
      </div>

      <div className="card overflow-hidden p-0">
        <div className="overflow-x-auto">
          <table className="w-full">
            <thead>
              <tr className="border-b border-gray-100">
                <th className="table-header w-8">
                  <input type="checkbox" checked={selection.isAllSelected} onChange={selection.toggleAll} onClick={e => e.stopPropagation()} className="rounded border-border-default" />
                </th>
                <th className="table-header">Profesional</th>
                <th className="table-header">Especialidad</th>
                <th className="table-header">Estado</th>
                <th className="table-header">REFEPS</th>
                <th className="table-header">MP</th>
                <th className="table-header">Comisión</th>
                <th className="table-header">Precio</th>
                <th className="table-header">Firma</th>
                <th className="table-header">Inmediata</th>
                <th className="table-header">Mapa</th>
                <th className="table-header">Rating</th>
                <th className="table-header">Consultas</th>
                <th className="table-header">Registro</th>
                <th className="table-header w-8" />
              </tr>
            </thead>
            <tbody>
              {loading ? (
                Array.from({ length: 6 }).map((_, i) => (
                  <tr key={i} className="table-row">
                    <td className="table-cell">
                      <div className="flex items-center gap-3">
                        <div className="w-8 h-8 rounded-full bg-gray-200 animate-pulse shrink-0" />
                        <div className="space-y-1.5">
                          <div className="h-3 w-32 bg-gray-200 rounded animate-pulse" />
                          <div className="h-2.5 w-24 bg-gray-100 rounded animate-pulse" />
                        </div>
                      </div>
                    </td>
                    {Array.from({ length: 9 }).map((_, j) => (
                      <td key={j} className="table-cell">
                        <div className="h-3 w-16 bg-gray-200 rounded animate-pulse" />
                      </td>
                    ))}
                  </tr>
                ))
              ) : filtered.length === 0 ? (
                <tr>
                  <td colSpan={15} className="py-16 text-center">
                    <div className="flex flex-col items-center gap-3 text-gray-400">
                      <User size={40} weight="thin" />
                      <p className="text-sm">No se encontraron profesionales</p>
                    </div>
                  </td>
                </tr>
              ) : (
                filtered.map(pro => {
                  const name = pro.profiles?.full_name ?? '—'
                  const email = pro.profiles?.email ?? '—'
                  const specialtyLabel = porSlug[pro.specialty] ?? pro.specialty ?? '—'
                  const consultCount = consultationMap[pro.profiles?.id] ?? 0
                  const isSelected = selected?.id === pro.id

                  const profileId = pro.profiles?.id
                  return (
                    <tr key={pro.id}
                      onClick={() => setSelected(isSelected ? null : pro)}
                      className={`table-row cursor-pointer transition-colors ${isSelected ? 'bg-brand/5' : 'hover:bg-gray-50'}`}>
                      <td className="table-cell" onClick={e => e.stopPropagation()}>
                        {profileId && (
                          <input type="checkbox" checked={selection.isSelected(profileId)} onChange={() => selection.toggle(profileId)} className="rounded border-border-default" />
                        )}
                      </td>
                      <td className="table-cell">
                        <div className="flex items-center gap-3">
                          <Avatar name={name} url={pro.profiles?.avatar_url} size={32} />
                          <div className="min-w-0">
                            <div className="flex items-center gap-1.5 min-w-0">
                              <p className="text-sm font-medium text-gray-900 truncate">{name}</p>
                              {/* Profesional de prueba (153, 186): existe verificado y
                                  cobrable, pero sólo lo ven y lo contratan cuentas de
                                  prueba. Sin esta chapa el panel lo muestra igual que a
                                  uno real y no hay forma de saber por qué nadie lo ve. */}
                              {pro.medico_healthier && (
                                <span className="shrink-0 rounded-full bg-receta-nivel px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-brand-tertiary-hover">
                                  Médico Healthier
                                </span>
                              )}
                              {pro.solo_pruebas && (
                                <span className="shrink-0 rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-amber-800">
                                  Prueba
                                </span>
                              )}
                              {/* Misma matrícula u mismo nombre que otra cuenta (Federico
                                  Beber, 2026-09-25) — ver `calcularDuplicados` más arriba. */}
                              <DuplicadoBadge tiene={duplicadosPorId.has(pro.id)} />
                              {/* DNI > 90.000.000 (extranjero residente) o no numérico
                                  — columna generada `profiles.es_extranjero`, migración
                                  201. Lo pidió Hyppo para medir los anuncios a médicos
                                  que vivieron afuera. Sin DNI no se muestra nada. */}
                              {pro.profiles?.es_extranjero && (
                                <span className="shrink-0 rounded-full bg-sky-50 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-sky-700">
                                  Extranjero
                                </span>
                              )}
                            </div>
                            <p className="text-xs text-gray-400 truncate">{email}</p>
                          </div>
                          <div onClick={e => e.stopPropagation()}>
                            <WhatsAppButton phone={pro.profiles?.phone} />
                          </div>
                        </div>
                      </td>
                      <td className="table-cell">
                        <span className="text-sm text-gray-700">{specialtyLabel}</span>
                      </td>
                      <td className="table-cell">
                        <VerifiedBadge pro={pro} />
                      </td>
                      <td className="table-cell">
                        {pro.sisa_status
                          ? <SisaBadge status={pro.sisa_status} />
                          : <span className="text-xs text-gray-300">—</span>}
                      </td>
                      <td className="table-cell">
                        {pro.mp_connected
                          ? (
                            <div className="max-w-[160px]">
                              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-medium bg-emerald-50 text-emerald-700">Conectado</span>
                              {pro.mp_account_label && (
                                <p className="text-[11px] text-gray-400 truncate mt-0.5" title={pro.mp_account_label}>
                                  {pro.mp_account_label}
                                </p>
                              )}
                            </div>
                          )
                          : (
                            <div className="max-w-[160px]">
                              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-medium bg-red-50 text-red-600">Sin conectar</span>
                              {intentosMp[profileId] && (() => {
                                const { total, ultimo } = intentosMp[profileId]
                                const r = resultadoIntento(ultimo)
                                return (
                                  <p className="text-[11px] text-gray-400 mt-0.5" title={errorIntentoLegible(ultimo.error) || undefined}>
                                    {total} {total === 1 ? 'intento' : 'intentos'} · <span className={RESULTADO_CLASE[r]}>{RESULTADO_LABEL[r]}</span> · {ORIGEN_LABEL[ultimo.origen] ?? ultimo.origen}
                                  </p>
                                )
                              })()}
                            </div>
                          )}
                      </td>
                      <td className="table-cell">
                        <ComisionBadge actual={comisiones[profileId]} />
                      </td>
                      <td className="table-cell">
                        <PrecioBadge pro={pro} />
                      </td>
                      {/* Firma para las recetas. Es el booleano
                          `professional_profiles.has_signature` (migración 154),
                          NUNCA la imagen: la firma ológrafa no sale de la fila
                          del profesional. "Sin firma" es gris y no rojo a
                          propósito — la firma es opcional y la receta sale
                          igual, así que no es un estado roto. */}
                      <td className="table-cell">
                        {pro.has_signature
                          ? <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-medium bg-emerald-50 text-emerald-700">Cargada</span>
                          : <span className="text-xs text-gray-400">Sin firma</span>}
                        {/* Qué le falta para recetar, sin la firma (ya se ve
                            arriba). Sólo para especialidades que recetan. */}
                        {puedeRecetar(pro.specialty) && (() => {
                          const falta = faltanParaRecetar({
                            dni: pro.profiles?.dni, gender: pro.profiles?.gender,
                            licenseNumber: pro.license_number, licenseType: pro.license_type, licenseProvince: pro.license_province,
                            address: pro.address, hasSignature: true,
                          })
                          return falta.length
                            ? <p className="text-[11px] text-amber-700 mt-0.5 whitespace-nowrap">Para recetar falta: {falta.join(', ')}</p>
                            : null
                        })()}
                      </td>
                      {/* Disponibilidad para consulta inmediata.
                          Los tres estados son distintos y hay que poder
                          distinguirlos de un vistazo: lo que rompió el on-demand
                          el 2026-09-03 fue justamente que "prendido" y
                          "visible para el paciente" no eran lo mismo y nada lo
                          mostraba. `is_on_demand` es la intención;
                          `on_demand_last_seen_at` (1 h) es lo que decide. */}
                      <td className="table-cell">
                        <DisponibilidadInmediata
                          activo={pro.is_on_demand}
                          ultimoLatido={pro.on_demand_last_seen_at}
                        />
                      </td>
                      {/* Si sale en el mapa del paciente: hace falta dirección
                          geocodificada (lat/lng). Sin dirección tampoco receta
                          (2026-09-30). */}
                      <td className="table-cell" data-testid="columna-mapa">
                        {!pro.address?.trim()
                          ? <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-medium bg-amber-50 text-amber-700 whitespace-nowrap">Sin dirección</span>
                          : (pro.latitude == null || pro.longitude == null)
                            ? <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-medium bg-amber-50 text-amber-700 whitespace-nowrap" title={pro.address}>Sin ubicar</span>
                            : <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-medium bg-emerald-50 text-emerald-700" title={pro.address}>En el mapa</span>}
                      </td>
                      <td className="table-cell">
                        {pro.average_rating > 0
                          ? <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-medium bg-amber-50 text-amber-700">
                              ★ {Number(pro.average_rating).toFixed(1)}
                            </span>
                          : <span className="text-gray-400 text-sm">—</span>}
                      </td>
                      <td className="table-cell">
                        <span className="text-sm text-gray-700">{consultCount}</span>
                      </td>
                      <td className="table-cell">
                        <span className="text-sm text-gray-500">{fmt(pro.created_at)}</span>
                      </td>
                      <td className="table-cell" onClick={e => e.stopPropagation()}>
                        {profileId && (
                          <button onClick={() => { selection.toggle(profileId); setConfirmOpen(true) }} className="p-1 text-text-tertiary hover:text-danger transition-colors" title="Eliminar">
                            <Trash className="h-4 w-4" />
                          </button>
                        )}
                      </td>
                    </tr>
                  )
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      <BulkActionBar count={selection.count} onDelete={() => setConfirmOpen(true)} onClear={selection.clear} />
      <ConfirmDeleteDialog
        open={confirmOpen}
        title={`Eliminar ${selection.count} profesional${selection.count === 1 ? '' : 'es'}`}
        message={MENSAJE_BAJA}
        loading={deleting}
        onConfirm={() => deleteSelected(selection.selectedIds)}
        onCancel={() => setConfirmOpen(false)}
      />

      {selected && (
        <ProfessionalDrawer
          pro={selected}
          duplicados={duplicadosPorId.get(selected.id) ?? []}
          generalRate={generalRate}
          onClose={() => setSelected(null)}
          onUpdated={() => {
            fetchData()
            // Refresh selected pro in the list after update
          }}
        />
      )}
    </div>
  )
}
