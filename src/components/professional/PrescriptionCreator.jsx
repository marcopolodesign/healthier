import { useState, useEffect, useRef } from 'react'
import {
  MagnifyingGlass, X, CircleNotch, Check, Pill,
  Plus, Copy, FilePdf, ArrowSquareOut, Warning, Info, Prohibit,
} from '@phosphor-icons/react'
import Modal from '../Modal'
import { supabase } from '../../lib/supabase'
import { capitalizarNombreCatalogo } from '../../lib/format'
import MedicationSearch from './MedicationSearch'
import InfoTooltip from '../common/InfoTooltip'
import DatosRecetaFaltantes from './DatosRecetaFaltantes'
import FirmaSheet from './FirmaSheet'
import { useFirmaDelProfesional } from '../../hooks/useFirmaDelProfesional'
import { clinicalService, logClinicalAccess } from '../../services/clinicalService'
import { esSimulado, marcarRecetaEmitida } from '../../lib/simulacion'
import { useEspecialidades } from '../../hooks/useEspecialidades'
import { toast } from '../Toast'
import { mensajeDeError } from '../../lib/supabase'
import { pharmacyService } from '../../services/pharmacyService'

/** DD/MM de hoy + `dias`, en hora argentina. */
function ddmmDentroDe(dias) {
  const d = new Date(Date.now() - 3 * 3600 * 1000)
  d.setUTCDate(d.getUTCDate() + dias)
  return `${String(d.getUTCDate()).padStart(2, '0')}/${String(d.getUTCMonth() + 1).padStart(2, '0')}`
}

function ddmmDe(fechaIso) {
  const [a, m, d] = String(fechaIso ?? '').slice(0, 10).split('-')
  return d && m ? `${d}/${m}` : ''
}

/** AAAA-MM-DD de hoy en hora argentina (el mismo "hoy" que usa rcta-anular). */
function hoyArIso() {
  return new Date(Date.now() - 3 * 3600 * 1000).toISOString().slice(0, 10)
}

/** Una posdatada que todavía no empezó (se anula junto con la original). */
const noEmpezo = p => String(p.vigencia_desde ?? '') > hoyArIso()

// Migración 223: quedó en error pero con recetas del lote emitidas (no se pudo
// confirmar cuál es suya). No se re-emite; se revisa o se anula. La definición
// vive en la base (columna generada `rcta_a_revisar`), no acá.
const aRevisar = x => x.rcta_a_revisar === true

// Simulación de lotes del servicio de recetas (sólo staging/local, migración
// 223): la pide `localStorage.rcta_simular_lote`. El servidor la rechaza en
// cualquier otro entorno; acá además ni se manda fuera de staging.
function escenarioDeSimulacion() {
  try {
    const host = window.location.hostname
    // staging.healthier.com.ar, gethealthier-staging.vercel.app y local.
    if (!/staging|^localhost$|^127\.0\.0\.1$/.test(host)) return null
    return window.localStorage.getItem('rcta_simular_lote') || null
  } catch { return null }
}
/** Anulada acá pero el servicio de recetas todavía no lo confirmó. */
const anulacionPendiente = x => x.rcta_status === 'anulada' && x.rcta_anulacion_estado === 'error'

// ── Constants ─────────────────────────────────────────────────────────────────

const PRESENTATIONS = [
  'Comprimido', 'Cápsula', 'Comprimido masticable', 'Comprimido efervescente',
  'Jarabe / Solución oral', 'Suspensión oral', 'Gotas orales',
  'Ampolla inyectable', 'Frasco inyectable', 'Solución para infusión IV',
  'Crema', 'Gel', 'Pomada', 'Loción', 'Parche transdérmico',
  'Spray nasal', 'Inhalador (MDI)', 'Nebulización',
  'Colirio', 'Gotas óticas', 'Supositorio', 'Óvulo vaginal', 'Otro',
]

const ROUTES = [
  { value: 'oral',        label: 'Oral (VO)' },
  { value: 'iv',          label: 'Intravenosa (IV)' },
  { value: 'im',          label: 'Intramuscular (IM)' },
  { value: 'sc',          label: 'Subcutánea (SC)' },
  { value: 'topica',      label: 'Tópica' },
  { value: 'inhalatoria', label: 'Inhalatoria' },
  { value: 'oftalmica',   label: 'Oftálmica' },
  { value: 'otica',       label: 'Ótica' },
  { value: 'rectal',      label: 'Rectal' },
  { value: 'vaginal',     label: 'Vaginal' },
  { value: 'sublingual',  label: 'Sublingual (SL)' },
]

const FREQUENCIES = [
  'Cada 6 horas', 'Cada 8 horas', 'Cada 12 horas', 'Cada 24 horas (1/día)',
  '2 veces por día', '3 veces por día', '4 veces por día',
  'En ayunas', 'Con las comidas', 'Antes de dormir',
  'Dosis única', 'A demanda (SOS)', 'Según indicación',
]

const STATUS_MAP = {
  active:    { label: 'Activa',     cls: 'bg-green-100 text-green-700' },
  completed: { label: 'Completada', cls: 'bg-blue-100 text-blue-700' },
  cancelled: { label: 'Cancelada',  cls: 'bg-red-100 text-red-700' },
  stopped:   { label: 'Suspendida', cls: 'bg-amber-100 text-amber-700' },
  draft:     { label: 'Borrador',   cls: 'bg-gray-100 text-gray-600' },
}

const RCTA_STATUS_MAP = {
  issued:  { label: 'Receta emitida', cls: 'bg-green-100 text-green-700', spin: false },
  error:   { label: 'Error al emitir', cls: 'bg-red-100 text-red-700',     spin: false },
  // Migración 216. "Pendiente" = anulada en Healthier, sin confirmar todavía
  // por el servicio de recetas.
  anulada: { label: 'Receta anulada', cls: 'bg-danger-muted text-danger', spin: false },
  anulada_pendiente: { label: 'Anulación pendiente', cls: 'bg-amber-100 text-amber-800', spin: false },
  // Migración 223: emitida, pero el validador de la obra social todavía no la
  // autorizó (`response[].status` "Pendiente de autorización"). Existe, pero
  // la farmacia no la dispensa hasta que se autorice.
  issued_pendiente: { label: 'Pendiente de autorización', cls: 'bg-amber-100 text-amber-800', spin: false },
}

/**
 * `pending` en la base NO significa "se está emitiendo ahora".
 *
 * Significa que una emisión arrancó y no llegó a confirmarse — la pestaña se
 * cerró, la función falló al guardar (pasó el 2026-07-31), lo que sea. Mostrarlo
 * como "Emitiendo…" con spinner deja un renglón girando para siempre y hace
 * pensar que hay algo en curso. El spinner sólo corresponde mientras ESTA sesión
 * tiene la emisión en vuelo.
 */
const RCTA_PENDING_EN_CURSO = { label: 'Emitiendo…',            cls: 'bg-amber-100 text-amber-700', spin: true }
const RCTA_PENDING_COLGADO  = { label: 'Emisión sin confirmar', cls: 'bg-amber-100 text-amber-800', spin: false }

// ── Sub-components ─────────────────────────────────────────────────────────────

function StatusBadge({ status }) {
  const s = STATUS_MAP[status?.toLowerCase()] ?? STATUS_MAP.draft
  return (
    <span className={`inline-flex items-center text-[11px] font-medium px-2 py-0.5 rounded-full ${s.cls}`}>
      {s.label}
    </span>
  )
}

function RctaBadge({ rcta, enCurso = false, pendiente = false, autorizacion = null }) {
  if (!rcta) return null
  const s = rcta === 'pending'
    ? (enCurso ? RCTA_PENDING_EN_CURSO : RCTA_PENDING_COLGADO)
    : rcta === 'anulada' && pendiente
      ? RCTA_STATUS_MAP.anulada_pendiente
      : rcta === 'issued' && autorizacion === 'pendiente'
        ? RCTA_STATUS_MAP.issued_pendiente
        : RCTA_STATUS_MAP[rcta] ?? RCTA_STATUS_MAP.error
  return (
    <span className={`inline-flex items-center gap-1 text-[11px] font-medium px-2 py-0.5 rounded-full ${s.cls}`}>
      {s.spin && <CircleNotch className="h-3 w-3 animate-spin" />}
      {s.label}
    </span>
  )
}

// ── Prescription row ───────────────────────────────────────────────────────────

function PrescriptionRow({ rx, selectable, checked, onToggle, enCurso = false, posdatadas = [], onAnular, onReintentar, reintentando = false }) {
  const anulada = rx.rcta_status === 'anulada'
  // La original confirmada pero alguna posdatada no: igual se avisa en la fila.
  const pendiente = anulada && [rx, ...posdatadas].some(anulacionPendiente)
  const [copied, setCopied] = useState(false)

  function handleCopy() {
    const parts = [
      rx.medication_name,
      rx.concentration,
      rx.presentation,
      rx.dosage_text,
      rx.frequency,
      rx.duration_days ? `${rx.duration_days} días` : null,
      rx.quantity,
      rx.notes,
    ].filter(Boolean)
    navigator.clipboard.writeText(parts.join(' — ')).then(() => {
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    })
  }

  const date = rx.created_at
    ? new Date(rx.created_at).toLocaleDateString('es-AR', { day: 'numeric', month: 'short', year: 'numeric' })
    : null

  return (
    <div className={`rounded-xl border bg-bg-surface overflow-hidden transition-colors ${
      selectable && checked ? 'border-brand/50' : 'border-border-default'
    }`}>
      <div className="flex items-start gap-3 p-3">
        {/* El check decide qué medicamentos entran en la MISMA receta. Se
            marcan todos por defecto: el caso de un solo medicamento tiene que
            seguir siendo un clic. */}
        {selectable
          ? (
            <input
              type="checkbox"
              checked={checked}
              onChange={() => onToggle(rx.id)}
              aria-label={`Incluir ${rx.medication_name} en la receta`}
              className="w-4 h-4 rounded accent-brand shrink-0 mt-0.5 cursor-pointer"
            />
          )
          : <Pill className="h-4 w-4 text-brand shrink-0 mt-0.5" />}
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <p className="text-sm font-semibold text-text-primary leading-tight">
              {capitalizarNombreCatalogo(rx.medication_name)}
              {rx.concentration && (
                <span className="font-normal text-text-secondary"> {rx.concentration}</span>
              )}
            </p>
            {!anulada && <StatusBadge status={rx.status} />}
            {rx.rcta_status && <RctaBadge rcta={rx.rcta_status} enCurso={enCurso} pendiente={pendiente} autorizacion={rx.rcta_autorizacion} />}
          </div>

          {(rx.presentation || rx.route) && (
            <p className="text-xs text-text-secondary mt-0.5">
              {[
                rx.presentation,
                rx.route ? (ROUTES.find(r => r.value === rx.route)?.label ?? rx.route) : null,
              ].filter(Boolean).join(' · ')}
            </p>
          )}
          {rx.dosage_text && (
            <p className="text-xs text-text-secondary mt-0.5">{rx.dosage_text}</p>
          )}
          {(rx.frequency || rx.duration_days || rx.quantity) && (
            <p className="text-xs text-text-tertiary mt-0.5">
              {[
                rx.frequency,
                rx.duration_days ? `${rx.duration_days} días` : null,
                rx.quantity,
              ].filter(Boolean).join(' · ')}
            </p>
          )}
          {rx.cie10_display && (
            <p className="text-[11px] text-text-tertiary mt-0.5">
              Dx: {rx.cie10_display}{rx.cie10_code ? ` (${rx.cie10_code})` : ''}
            </p>
          )}
          {rx.notes && (
            <p className="text-xs text-text-tertiary mt-0.5 italic">{rx.notes}</p>
          )}
          {date && <p className="text-[11px] text-text-tertiary mt-1">{date}</p>}
          {/* Tratamiento prolongado: la serie entera, cada una con su PDF. */}
          {posdatadas.length > 0 && (
            <p className="text-sm text-text-secondary mt-1.5 flex flex-wrap items-center gap-x-1.5">
              <span>Recetas: hoy</span>
              {posdatadas.map(p => p.rcta_status === 'anulada' ? (
                <span key={p.id}>
                  · <span className="line-through text-text-tertiary">desde {ddmmDe(p.vigencia_desde)}</span> (anulada)
                </span>
              ) : (
                <span key={p.id}>
                  · desde {ddmmDe(p.vigencia_desde)}
                  {p.rcta_pdf_url && (
                    <a href={p.rcta_pdf_url} target="_blank" rel="noopener noreferrer"
                      aria-label={`PDF de la receta que vale desde el ${ddmmDe(p.vigencia_desde)}`}
                      className="ml-1 font-semibold text-brand hover:underline">PDF</a>
                  )}
                </span>
              ))}
            </p>
          )}
          {/* Por qué no salió (lote con errores parciales, migración 223). */}
          {rx.rcta_status === 'error' && rx.rcta_error_detalle && (
            <p className="text-sm text-danger mt-1.5" data-testid="rcta-error-detalle">{rx.rcta_error_detalle}</p>
          )}
          {rx.rcta_status === 'issued' && rx.rcta_autorizacion === 'pendiente' && (
            <p className="text-sm text-amber-700 mt-1.5">
              La obra social todavía no la autorizó. El paciente la ve como pendiente y no la puede comprar hasta que se autorice.
            </p>
          )}
          {/* Si el servicio la repartió en varias recetas, cada una con su PDF. */}
          {Array.isArray(rx.rcta_recetas) && (rx.rcta_recetas.length > 1 || aRevisar(rx)) && !anulada && (
            <p className="text-sm text-text-secondary mt-1.5 flex flex-wrap gap-x-2">
              <span>{aRevisar(rx) ? 'Recetas emitidas en este lote (revisá antes de volver a emitir):' : `Salió en ${rx.rcta_recetas.length} recetas:`}</span>
              {rx.rcta_recetas.map((r, i) => r.s3Link && (
                <a key={r.idReceta ?? i} href={r.s3Link} target="_blank" rel="noopener noreferrer"
                  className="font-semibold text-brand hover:underline">PDF {i + 1}</a>
              ))}
            </p>
          )}
          {pendiente && onReintentar && (
            <p className="text-sm text-amber-700 mt-1.5">
              La anulación todavía no se confirmó.{' '}
              <button type="button" onClick={() => onReintentar(rx)} disabled={reintentando}
                className="font-medium underline disabled:opacity-50">
                {reintentando ? 'Reintentando…' : 'Reintentar'}
              </button>
            </p>
          )}
        </div>

        <div className="flex flex-col items-end gap-1.5 shrink-0">
          <button type="button" onClick={handleCopy} title="Copiar"
            className="flex items-center gap-1 text-[11px] text-text-secondary hover:text-brand transition-colors px-2 py-1 rounded-lg hover:bg-brand/5">
            {copied ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
            {copied ? 'Copiado' : 'Copiar'}
          </button>
          {/* Emitida: lo que el profesional busca es la receta, no "un PDF".
              Antes era un link chiquito al costado; ahora se lee como la acción
              que es. (Mateo, 2026-07-31) */}
          {rx.rcta_pdf_url && !anulada && (
            <a href={rx.rcta_pdf_url} target="_blank" rel="noopener noreferrer"
              className="flex items-center gap-1.5 text-xs font-semibold text-brand hover:bg-brand/10 border border-brand/30 rounded-lg px-2.5 py-1.5 transition-colors">
              <FilePdf className="h-3.5 w-3.5" /> Ver receta
            </a>
          )}
          {onAnular && (
            <button type="button" onClick={() => onAnular(rx)}
              className="flex items-center gap-1 text-[11px] text-text-secondary hover:text-danger hover:bg-danger-muted px-2 py-1 rounded-lg transition-colors">
              <Prohibit className="h-3 w-3" /> Anular
            </button>
          )}
        </div>
      </div>
    </div>
  )
}

// ── Anular una receta emitida (migración 216) ──────────────────────────────────

/**
 * Confirmación de "Anular". Se anula la receta entera (todos sus medicamentos)
 * y, con tratamiento prolongado, las posdatadas que todavía no empezaron. Las
 * que ya empezaron siguen vigentes (decisión de Mateo, 2026-10-22). Diseño
 * revisado por Felipe.
 */
function AnularRecetaModal({ objetivo, onCerrar, onConfirmar, anulando }) {
  const [motivo, setMotivo] = useState('')
  // Lo que de verdad se anula (migración 223): una receta del lote puede
  // contener otras medicaciones, y anularla las deja sin receta. Lo calcula el
  // servidor —la misma cuenta que después ejecuta— y se muestra antes.
  const [alcance, setAlcance] = useState(null)
  useEffect(() => {
    if (!objetivo) return
    setMotivo('')
    setAlcance(null)
    // Una respuesta vieja (otro renglón abierto antes) no pisa la de este.
    let vigente = true
    clinicalService.previsualizarAnulacion(objetivo.medicationId)
      .then(a => { if (vigente) setAlcance(a) })
      .catch(() => { if (vigente) setAlcance({ error: true }) })
    return () => { vigente = false }
  }, [objetivo])
  if (!objetivo) return null
  const { posdatadas } = objetivo
  const medicamentos = alcance?.medicaciones?.length ? alcance.medicaciones.map(m => m.nombre) : objetivo.medicamentos
  const otras = (alcance?.medicaciones ?? []).filter(m => m.id !== objetivo.medicationId)
  const seAnulan = posdatadas.filter(noEmpezo)
  const siguen = posdatadas.filter(p => !noEmpezo(p))
  const total = Math.max(1, alcance?.recetas?.length ?? 1) + seAnulan.length

  return (
    <Modal open onClose={anulando ? () => {} : onCerrar} title="Anular receta" size="sm">
      <div className="space-y-3">
        <p className="text-sm text-text-secondary">
          Vas a anular la receta de{' '}
          <span className="font-medium text-text-primary">{medicamentos.map(capitalizarNombreCatalogo).join(', ')}</span>.
          La farmacia ya no va a poder dispensarla.
        </p>
        {otras.length > 0 && (
          <div className="text-sm rounded-lg bg-danger-muted/40 border border-danger/30 p-3 space-y-1" data-testid="anular-tambien">
            <p className="font-medium text-text-primary">También se anulan:</p>
            <p className="text-text-secondary">
              {otras.map(m => capitalizarNombreCatalogo(m.nombre)).join(', ')}: comparten receta con esta.
              {alcance?.recetas?.length > 1 && ` Recetas N° ${alcance.recetas.join(', ')}.`}
            </p>
          </div>
        )}
        {alcance?.error && (
          <p className="text-sm text-amber-800">No pudimos calcular qué más se anula. Si la receta comparte medicamentos con otras, se anulan también.</p>
        )}
        {posdatadas.length > 0 && (
          <div className="text-sm text-text-secondary space-y-1">
            <p>Se anulan: {[`hoy (${ddmmDe(objetivo.emitidaIso)})`, ...seAnulan.map(p => `desde ${ddmmDe(p.vigencia_desde)}`)].join(' · ')}</p>
            {siguen.length > 0 && (
              <p>Sigue vigente: {siguen.map(p => `desde ${ddmmDe(p.vigencia_desde)}`).join(' · ')} (ya empezó)</p>
            )}
          </div>
        )}
        <div>
          <label className="form-label text-xs" htmlFor="anular-motivo">Motivo (opcional)</label>
          <textarea id="anular-motivo" value={motivo} onChange={e => setMotivo(e.target.value)}
            placeholder="Ej.: cambio de dosis" rows={2} maxLength={500}
            className="form-textarea resize-none" />
        </div>
        <p className="text-sm text-amber-800 rounded-lg bg-amber-50 border border-amber-200 p-3">
          No se puede deshacer. Si el paciente sigue con el tratamiento, vas a tener que emitir una receta nueva.
        </p>
        <div className="flex gap-2 pt-1">
          <button type="button" onClick={onCerrar} disabled={anulando}
            className="btn-secondary flex-1 py-2">Cancelar</button>
          <button type="button" onClick={() => onConfirmar(motivo.trim() || null)} disabled={anulando || !alcance}
            className="btn-danger flex-1 py-2 flex items-center justify-center gap-1.5">
            {anulando
              ? <><CircleNotch className="h-4 w-4 animate-spin" /> Anulando…</>
              : total > 1 ? `Anular ${total} recetas` : 'Anular receta'}
          </button>
        </div>
      </div>
    </Modal>
  )
}

// ── Add prescription form ──────────────────────────────────────────────────────

const EMPTY = {
  medicationName: '',
  // Medicamento elegido del catálogo de Innovamed. NULL = texto libre, que se
  // puede guardar en la historia clínica pero NO se puede emitir por RCTA.
  catalogo: null,
  concentration: '',
  presentation: '',
  route: 'oral',
  dosage: '',
  frequency: '',
  customFrequency: '',
  durationDays: '',
  quantity: '',
  cie10Code: '',
  cie10Display: '',
  notes: '',
  isChronic: false,
  priority: 'routine',
}

/**
 * `inicial` + `paso`: el formulario viene armado por "Preparar receta" (pedido de
 * receta de farmacia). Todo se puede editar; el botón guarda y, en el último
 * medicamento, emite (`onSaved` decide). Sin eso, es el formulario de siempre.
 */
function AddPrescriptionForm({ patientId, encounterId, ensureEncounter, professionalId, profProfile, cobertura, onSaved, onCancel, inicial = null, paso = null, emitiendo = false }) {
  const [form, setForm] = useState(() => (inicial ? { ...EMPTY, ...inicial } : EMPTY))
  const [saving, setSaving] = useState(false)
  const botonRef = useRef(null)
  // Preparada: se lleva la pantalla hasta el botón, con el formulario arriba.
  useEffect(() => {
    if (inicial) botonRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' })
  }, [inicial])

  function set(key, val) { setForm(p => ({ ...p, [key]: val })) }

  const effectiveFrequency = form.frequency === '__custom__' ? form.customFrequency : form.frequency

  async function handleSave() {
    // El medicamento tiene que salir del vademécum de Innovamed, sin excepción
    // (decisión de Mateo, 2026-07-29). Antes se permitía texto libre "para la
    // historia clínica", y el resultado fue que 4 de las 6 medicaciones cargadas
    // quedaron sin `reg_no` y por lo tanto imposibles de recetar. Guardar algo que
    // no se puede emitir no es una media victoria: es una receta que el paciente
    // no va a recibir.
    if (!form.catalogo?.regNo) {
      toast.warning('Elegí el medicamento del vademécum — es lo que hace que la receta se pueda emitir')
      return
    }
    if (!form.dosage.trim()) { toast.warning('Ingresá la dosis'); return }

    setSaving(true)
    try {
      // El encuentro clínico se crea perezosamente, así que en una consulta
      // donde todavía no se escribió nada `encounterId` llega en null. La
      // columna lo acepta, y por eso hasta ahora se podían guardar recetas
      // huérfanas: no aparecían en la HC ni en esta misma lista, y `rcta-issue`
      // no podía leer la cobertura (la busca a través del encuentro).
      const eid = encounterId ?? (ensureEncounter ? await ensureEncounter() : null)

      const data = await clinicalService.createPrescriptionMedication({
          patientId,
          encounterId:                 eid,
          professionalId,
          // La matrícula (desnormalizada por Ley 26.529 Art. 12, y la que
          // `rcta-issue` manda como `medico.matricula`) la pone
          // `createPrescriptionMedication` leyendo professional_profiles.
          medicationName:   form.medicationName.trim(),
          snomedCode:       null,
          // Siempre presente: `handleSave` no deja guardar sin elegir del catálogo.
          regNo:            form.catalogo.regNo,
          presentacion:     form.catalogo?.presentacion ?? null,
          nombreDroga:      form.catalogo?.nombreDroga ?? null,
          concentration:    form.concentration.trim() || null,
          presentation:     form.presentation || null,
          route:            form.route || null,
          dosageText:       form.dosage.trim(),
          frequency:        effectiveFrequency || null,
          durationDays:     form.durationDays ? parseInt(form.durationDays) : null,
          quantity:         form.quantity.trim() || null,
          cie10Code:        form.cie10Code.trim() || null,
          cie10Display:     form.cie10Display.trim() || null,
          notes:            form.notes.trim() || null,
          isChronic:        form.isChronic,
          priority:         form.priority,
          status:           'active',
      })

      // Asiento de auditoría explícito: `createPrescriptionMedication` es un
      // insert plano y no lo asienta solo (Ley 26.529 Art. 14 / Ley 25.326 Art. 9).
      logClinicalAccess({ resourceType: 'medication', resourceId: data.id, patientId, action: 'create' })
      if (!paso) toast.success('Medicación registrada — todavía falta emitir la receta')
      onSaved(data)
    } catch (err) {
      // El error real (ej. "Falta tu matrícula en el perfil…"), no uno genérico.
      toast.error(`No se pudo guardar la medicación: ${mensajeDeError(err)}`)
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="mt-4 pt-4 border-t border-border-default space-y-4">
      <p className="text-sm font-semibold text-text-primary">
        {paso ? `Receta del pedido de farmacia${paso.total > 1 ? ` · ${paso.actual} de ${paso.total}` : ''}` : 'Nueva prescripción'}
      </p>
      {paso && (
        <p className="text-sm text-text-secondary -mt-2">
          {form.catalogo
            ? 'Medicamento, presentación y cantidad tomados del pedido. Revisá y cambiá lo que haga falta antes de emitir.'
            : 'Elegí la presentación de la lista del vademécum. El resto ya está cargado con los datos del pedido.'}
        </p>
      )}

      {/* Medicamento + concentración */}
      <div className="grid grid-cols-2 gap-2">
        <div className="col-span-2 sm:col-span-1">
          <label className="form-label text-xs">Medicamento (del vademécum) *</label>
          <MedicationSearch
            value={form.medicationName}
            selected={form.catalogo}
            cobertura={cobertura}
            onTextChange={v => setForm(p => ({ ...p, medicationName: v, catalogo: null }))}
            onSelect={m => setForm(p => m ? {
              ...p,
              catalogo: m,
              // Capitalizado al elegirse: el vademécum viene en cualquier
              // casing y este nombre termina en la HC y la receta que ve el
              // paciente. RCTA matchea por `regNo`, no por el texto.
              medicationName: capitalizarNombreCatalogo(m.nombreProducto),
              // La presentación del catálogo es la fuente de verdad: el mismo
              // producto tiene varias y la que se receta es la elegida.
              presentation: m.presentacion ?? p.presentation,
            } : { ...p, catalogo: null })}
          />
        </div>
        <div>
          <label className="form-label text-xs">Concentración</label>
          <input type="text" value={form.concentration}
            onChange={e => set('concentration', e.target.value)}
            placeholder="Ej: 500mg, 250mg/5ml"
            className="form-input" />
        </div>
      </div>

      {/* Presentación + vía */}
      <div className="grid grid-cols-2 gap-2">
        <div>
          <label className="form-label text-xs">Presentación</label>
          <select className="form-select" value={form.presentation}
            onChange={e => set('presentation', e.target.value)}>
            <option value="">— Seleccionar —</option>
            {PRESENTATIONS.map(p => <option key={p} value={p}>{p}</option>)}
          </select>
        </div>
        <div>
          <label className="form-label text-xs">Vía de administración</label>
          <select className="form-select" value={form.route}
            onChange={e => set('route', e.target.value)}>
            {ROUTES.map(r => <option key={r.value} value={r.value}>{r.label}</option>)}
          </select>
        </div>
      </div>

      {/* Dosis */}
      <div>
        <label className="form-label text-xs">Dosis *</label>
        <input type="text" value={form.dosage}
          onChange={e => set('dosage', e.target.value)}
          placeholder="Ej: 1 comprimido, 5ml, 10mg/kg"
          className="form-input" />
      </div>

      {/* Frecuencia */}
      <div>
        <label className="form-label text-xs">Frecuencia</label>
        <select className="form-select" value={form.frequency}
          onChange={e => set('frequency', e.target.value)}>
          <option value="">— Seleccionar —</option>
          {FREQUENCIES.map(f => <option key={f} value={f}>{f}</option>)}
          <option value="__custom__">Otra (especificar)…</option>
        </select>
        {form.frequency === '__custom__' && (
          <input type="text" value={form.customFrequency}
            onChange={e => set('customFrequency', e.target.value)}
            placeholder="Ej: Cada 48 horas, lunes y jueves…"
            className="form-input mt-1.5" />
        )}
      </div>

      {/* Duración + cantidad */}
      <div className="grid grid-cols-2 gap-2">
        <div>
          <label className="form-label text-xs">Duración (días)</label>
          <input type="number" min="1" value={form.durationDays}
            onChange={e => set('durationDays', e.target.value)}
            placeholder="Ej: 7, 30, 90"
            className="form-input" />
        </div>
        <div>
          <label className="form-label text-xs">Cantidad total</label>
          <input type="text" value={form.quantity}
            onChange={e => set('quantity', e.target.value)}
            placeholder="Ej: 30 comp., 1 frasco"
            className="form-input" />
        </div>
      </div>

      {/* Diagnóstico CIE-10 */}
      <div className="grid grid-cols-2 gap-2">
        <div>
          <label className="form-label text-xs">Código CIE-10</label>
          <input type="text" value={form.cie10Code}
            onChange={e => set('cie10Code', e.target.value.toUpperCase())}
            placeholder="Ej: J06.9, N39.0"
            className="form-input font-mono" />
        </div>
        <div>
          <label className="form-label text-xs">Diagnóstico</label>
          <input type="text" value={form.cie10Display}
            onChange={e => set('cie10Display', e.target.value)}
            placeholder="Ej: Infección resp. aguda"
            className="form-input" />
        </div>
      </div>

      {/* Instrucciones */}
      <div>
        <label className="form-label text-xs">Instrucciones especiales</label>
        <textarea value={form.notes} onChange={e => set('notes', e.target.value)}
          placeholder="Ej: Tomar con alimentos. Evitar exposición solar."
          rows={2} className="form-textarea resize-none" />
      </div>

      {/* Prioridad + crónica */}
      <div className="flex items-center gap-4">
        <div className="flex-1">
          <label className="form-label text-xs">Prioridad</label>
          <select className="form-select" value={form.priority}
            onChange={e => set('priority', e.target.value)}>
            <option value="routine">Rutina</option>
            <option value="urgent">Urgente</option>
          </select>
        </div>
        <label className="flex items-center gap-2 cursor-pointer mt-4">
          <input type="checkbox" checked={form.isChronic}
            onChange={e => set('isChronic', e.target.checked)}
            className="w-4 h-4 rounded accent-brand" />
          <span className="text-sm text-text-primary">Medicación crónica</span>
        </label>
      </div>

      {/* RCTA notice */}
      {!paso && <div className="flex items-start gap-2 p-3 rounded-xl bg-amber-50 border border-amber-200 text-xs text-amber-700">
        <Warning className="h-4 w-4 shrink-0 mt-0.5" />
        <span>
          Guardar deja la medicación en la historia clínica, <strong>no le entrega nada al
          paciente</strong>. Para eso apretá <strong>"Emitir receta"</strong> abajo, que genera la
          receta electrónica firmada.
        </span>
      </div>}

      {/* Buttons */}
      <div className="flex gap-2">
        <button type="button" onClick={onCancel}
          className="btn-secondary flex-1 py-2 flex items-center justify-center gap-1">
          <X className="h-4 w-4" /> Cancelar
        </button>
        <button ref={botonRef} type="button" onClick={handleSave} disabled={saving || emitiendo}
          className="btn-primary flex-1 py-2 flex items-center justify-center gap-1">
          {saving || emitiendo
            ? <><CircleNotch className="h-4 w-4 animate-spin" /> {emitiendo ? 'Emitiendo…' : 'Guardando…'}</>
            : !paso
              ? <><Check className="h-4 w-4" /> Guardar medicación</>
              : paso.actual < paso.total
                ? <><Check className="h-4 w-4" /> Guardar y seguir</>
                : <><ArrowSquareOut className="h-4 w-4" /> Emitir receta</>}
        </button>
      </div>
    </div>
  )
}

// ── Main component ─────────────────────────────────────────────────────────────
/**
 * PrescriptionCreator
 * @param {{ patientId: string, encounterId: string, professionalId?: string }} props
 */
/**
 * @param {{cobertura?: {idFinanciador?: number, afiliado?: string}}} props
 *   `cobertura` es opcional: con ella, Innovamed además informa si cada
 *   medicamento tiene cobertura para ESE paciente.
 */
export default function PrescriptionCreator({ patientId, encounterId, ensureEncounter, professionalId, cobertura, profile, profProfile, paciente, consultationId, onIssued, onDatosActualizados, bloqueada = false, preparada = null, onPreparadaConsumida }) {
  const [prescriptions, setPrescriptions] = useState([])
  const [loading, setLoading] = useState(true)
  const [addOpen, setAddOpen] = useState(false)
  const [issuing, setIssuing] = useState(false)
  // Qué medicamentos entran en la próxima receta. Innovamed acepta varios en
  // una sola (`medicamentos` es un array), y para el paciente es un único PDF
  // en vez de tres — así es como funciona una receta en papel.
  const [selectedIds, setSelectedIds] = useState([])
  // Tratamiento prolongado: cuántas recetas en total (1 = sin posdatadas).
  const [recetasTotales, setRecetasTotales] = useState(1)
  // Drogas controladas (las mismas que usa la farmacia): no admiten posdatadas.
  const [controladas, setControladas] = useState([])
  useEffect(() => {
    pharmacyService.getDrogasBajoReceta()
      .then(d => setControladas(d.filter(x => x.tipo === 'receta_archivada').map(x => x.droga)))
      .catch(() => {})
  }, [])

  // Sólo recetan las especialidades marcadas en el catálogo (migración 116).
  // Esconder el recetario es lo cosmético; el bloqueo real está en el trigger de
  // `clinical_medications` y en `rcta-issue`. Mientras el catálogo carga,
  // `puedeRecetar` devuelve false — se prefiere mostrarlo un instante tarde que
  // ofrecérselo a quien no puede.
  const { puedeRecetar } = useEspecialidades()
  const sinPermisoParaRecetar = !puedeRecetar(profProfile?.specialty)

  // Sin firma cargada no se emite (Mateo, 2026-09-11). El bloqueo de verdad lo
  // hace `rcta-issue` con un 422; acá se intercepta antes para resolverlo en el
  // momento en vez de mostrarle un error.
  const { tieneFirma, cargando: cargandoFirma, marcar: marcarFirma } = useFirmaDelProfesional(professionalId)

  // Los medicamentos que estaban por emitirse cuando se descubrió que faltaba
  // la firma. Se guardan para poder seguir solos apenas firme: si tuviera que
  // volver a marcarlos y apretar "Emitir", la hoja sería un obstáculo en vez de
  // un atajo. `null` = la hoja está cerrada.
  const [emisionEnEspera, setEmisionEnEspera] = useState(null)

  // Anular (migración 216): la receta elegida para confirmar, y la que se está
  // reintentando.
  const [aAnular, setAAnular] = useState(null)
  const [anulando, setAnulando] = useState(false)
  const [reintentandoId, setReintentandoId] = useState(null)

  // Con la consulta cerrada no se agrega ni se emite nada: cerrar es el momento en
  // que la consulta queda congelada. Una receta emitida después del cierre sería un
  // acto médico fuera del acto médico.
  const congelada = bloqueada || sinPermisoParaRecetar


  const emitibles = congelada
    ? []
    : prescriptions.filter(rx => rx.status === 'active' && rx.rcta_status !== 'issued' && !aRevisar(rx))
  const seleccionados = selectedIds.filter(id => emitibles.some(rx => rx.id === id))

  // Las posdatadas son filas propias (`posdatada_de`): en la lista van debajo
  // de su original, no como renglones sueltos.
  const originales = prescriptions.filter(rx => !rx.posdatada_de)
  const posdatadasDe = id => prescriptions
    .filter(rx => rx.posdatada_de === id)
    .sort((a, b) => String(a.vigencia_desde).localeCompare(String(b.vigencia_desde)))

  // Recetas posdatadas: sólo si TODO lo marcado es crónico y nada es controlado
  // (la emisión lo vuelve a chequear).
  const marcados = emitibles.filter(rx => seleccionados.includes(rx.id))
  const cronicos = marcados.filter(rx => rx.is_chronic)
  const controladoMarcado = marcados.find(rx => {
    const texto = [rx.medication_name, rx.nombre_droga, rx.presentacion].filter(Boolean).join(' ').toLowerCase()
    return controladas.some(d => texto.includes(d))
  })
  // De a un medicamento (rcta-issue lo exige) y nunca en la práctica.
  const enPracticaRx = esSimulado(encounterId)
  const puedePosdatar = !enPracticaRx && marcados.length === 1 && cronicos.length === 1 && !controladoMarcado
  const recetasAEmitir = puedePosdatar ? recetasTotales : 1

  useEffect(() => {
    if (!encounterId) { setLoading(false); return }
    clinicalService.getMedicationsByEncounter(encounterId)
      // Se mezcla, no se pisa: la primera receta de una consulta sin encuentro
      // crea el encuentro al guardarse, y esta lectura puede volver sin la fila
      // recién insertada. Pisarla dejaba a "Preparar receta" esperando para
      // siempre una fila que ya no estaba en la lista.
      .then(filas => setPrescriptions(prev => [
        ...prev.filter(p => !filas.some(f => f.id === p.id) && (!p.encounter_id || p.encounter_id === encounterId)),
        ...filas,
      ]))
      .catch(() => {})
      .finally(() => setLoading(false))
  }, [encounterId])

  // Sin medicamentos cargados, el formulario abre solo — el paso intermedio
  // de "acá no hay nada, tocá el botón" era friccion pura para el caso más
  // común (primera receta de la consulta). `autoAbierto` es un "ya lo hice
  // una vez": si el profesional cancela con la lista todavía vacía, el efecto
  // no se dispara de nuevo — cancelar tiene que dejar el botón normal, no
  // reabrir el form solo. (Mateo, 2026-08-24)
  const autoAbierto = useRef(false)
  useEffect(() => {
    if (loading || congelada || autoAbierto.current) return
    if (prescriptions.length === 0) {
      autoAbierto.current = true
      setAddOpen(true)
    }
  }, [loading, congelada, prescriptions.length])

  // ── "Preparar receta" (pedido de farmacia, Mateo 2026-12-09) ──────────────
  // `cola`: los formularios armados que faltan revisar, uno por producto.
  // `listos`: lo ya guardado de esta preparación. Con el último se emite todo
  // junto (una receta), pero sólo cuando el médico toca "Emitir receta".
  const [cola, setCola] = useState([])
  const [listos, setListos] = useState([])
  const [pasoTotal, setPasoTotal] = useState(0)
  const [formKey, setFormKey] = useState(0)
  const [emitirAlCargar, setEmitirAlCargar] = useState(null)
  // Cada preparación se usa una sola vez: el padre la limpia al consumirla
  // (cambiar de pestaña del Recetario remonta este componente) y este ref cubre
  // el render que pasa hasta que el padre la limpia. Se espera a tener la lista
  // de la consulta (`loading`) y a saber si puede recetar (`congelada` depende
  // de un catálogo que carga), si no el chequeo de duplicados no ve lo emitido.
  const preparadaManejada = useRef(null)
  const abiertoAMano = useRef(false)
  useEffect(() => {
    if (!preparada || loading || congelada || preparadaManejada.current === preparada.id) return
    preparadaManejada.current = preparada.id
    onPreparadaConsumida?.()
    const filasDe = r => r.catalogo
      ? prescriptions.filter(rx => rx.status === 'active' && rx.rcta_status !== 'anulada'
          && String(rx.reg_no) === String(r.catalogo.regNo))
      : []
    // Emitida, en curso (`pending`) o marcada para revisar: ya se mandó al
    // servicio de recetas. No se recarga ni se vuelve a emitir (sería una
    // segunda receta legal).
    const emitido = r => filasDe(r).some(rx => rx.rcta_status === 'issued' || rx.rcta_status === 'pending' || aRevisar(rx))
    // Lo guardado y nunca mandado no se vuelve a cargar: se suma a la emisión
    // final, así "Receta lista" cubre todo el pedido.
    const pendientes = r => emitido(r) ? [] : filasDe(r).map(rx => rx.id)
    const aCargar = preparada.renglones.filter(r => !emitido(r) && !pendientes(r).length)
    const yaCargados = preparada.renglones.flatMap(pendientes)
    if (!aCargar.length) {
      toast.info(yaCargados.length
        ? 'Esos medicamentos ya están cargados en el Recetario: revisalos y emitilos desde la lista.'
        : 'Esos medicamentos ya tienen receta emitida en esta consulta.')
      return
    }
    // Un formulario que el médico abrió a mano se reemplaza: se le avisa.
    if (addOpen && abiertoAMano.current && !cola.length) {
      toast.info('Se reemplazó el formulario que estabas cargando por los medicamentos del pedido.')
    }
    abiertoAMano.current = false
    autoAbierto.current = true
    setCola(aCargar.map(r => r.inicial))
    setListos(yaCargados)
    setPasoTotal(aCargar.length)
    setFormKey(k => k + 1)
    setAddOpen(true)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [preparada?.id, loading, congelada])

  function guardadoDePreparada(newRx) {
    setPrescriptions(prev => [newRx, ...prev])
    const ids = [...listos, newRx.id]
    const resto = cola.slice(1)
    if (resto.length) {
      setCola(resto)
      setListos(ids)
      setFormKey(k => k + 1)
      return
    }
    setCola([])
    setListos([])
    setAddOpen(false)
    // Se emite cuando las filas nuevas ya están en la lista (no con el estado viejo).
    setEmitirAlCargar(ids)
  }

  useEffect(() => {
    if (!emitirAlCargar) return
    if (!emitirAlCargar.every(id => prescriptions.some(rx => rx.id === id))) return
    const ids = emitirAlCargar
    setEmitirAlCargar(null)
    // Una sola receta: la selección de posdatadas de la lista no aplica acá.
    pedirEmitir(ids, { recetas: 1 })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [emitirAlCargar, prescriptions])

  // Todo lo emitible arranca marcado: recetar un solo medicamento tiene que
  // seguir siendo un clic, y desmarcar es más fácil que marcar.
  useEffect(() => {
    setSelectedIds(prescriptions
      .filter(rx => rx.status === 'active' && rx.rcta_status !== 'issued' && !aRevisar(rx))
      .map(rx => rx.id))
  }, [prescriptions])

  const toggleSeleccion = id => setSelectedIds(prev =>
    prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id]
  )

  // Sólo quien la emitió, y nunca en la práctica. Se puede con la consulta
  // cerrada: anular no es emitir, y suele darse después (Mateo, 2026-10-22).
  const puedeAnular = rx => !enPracticaRx
    && (rx.rcta_status === 'issued' || aRevisar(rx)) && rx.status === 'active' && !rx.posdatada_de
    && !!professionalId && rx.professional_id === professionalId

  function pedirAnular(rx) {
    // La receta entera: todos los medicamentos con el mismo número.
    const filas = originales.filter(o => o.rcta_prescription_id && o.rcta_prescription_id === rx.rcta_prescription_id)
    const grupo = filas.length ? filas : [rx]
    setAAnular({
      medicationId: rx.id,
      medicamentos: grupo.map(g => g.medication_name),
      // El día argentino de la emisión (el timestamp viene en UTC).
      emitidaIso: new Date(rx.rcta_issued_at ?? rx.created_at ?? Date.now())
        .toLocaleDateString('en-CA', { timeZone: 'America/Argentina/Buenos_Aires' }),
      posdatadas: grupo.flatMap(g => posdatadasDe(g.id)).filter(p => p.rcta_status === 'issued' && p.status === 'active'),
    })
  }

  function avisarResultado(result) {
    if (!result.anuladas?.length) {
      toast.info('No había nada pendiente de anular en esta receta.')
    } else if (result.sinConfirmar > 0) {
      toast.warning('La receta quedó anulada en Healthier, pero el servicio de recetas no lo confirmó. Reintentá desde la receta.')
    } else {
      const n = result.anuladas.length
      toast.success(n > 1 ? `Se anularon ${n} recetas` : 'Receta anulada')
    }
  }

  async function confirmarAnular(motivo) {
    if (!aAnular) return
    setAnulando(true)
    try {
      const result = await clinicalService.anularReceta(aAnular.medicationId, { motivo, patientId, encounterId })
      avisarResultado(result)
      setAAnular(null)
    } catch (err) {
      toast.error(mensajeDeError(err))
    } finally {
      await recargarRecetas()
      setAnulando(false)
    }
  }

  async function reintentarAnular(rx) {
    setReintentandoId(rx.id)
    try {
      avisarResultado(await clinicalService.anularReceta(rx.id, { patientId, encounterId }))
    } catch (err) {
      toast.error(mensajeDeError(err))
    } finally {
      await recargarRecetas()
      setReintentandoId(null)
    }
  }

  /** Relee las recetas del encuentro y devuelve las filas, para poder mirarlas. */
  async function recargarRecetas() {
    if (!encounterId) return []
    const data = await clinicalService.getMedicationsByEncounter(encounterId).catch(() => [])
    setPrescriptions(data)
    return data
  }

  /**
   * Lo que corre al apretar "Emitir receta".
   *
   * Si al profesional le falta la firma, en vez de emitir —y comerse el 422 de
   * `rcta-issue`— se abre la hoja para que firme en el momento, y la emisión
   * sigue sola apenas guarde. Ver `FirmaSheet`.
   *
   * Mientras `cargandoFirma` el botón está apagado, así que acá `tieneFirma`
   * ya es una respuesta y no un "todavía no sé".
   */
  function pedirEmitir(medicationIds, opciones = {}) {
    if (!medicationIds.length) return
    if (!tieneFirma) { setEmisionEnEspera({ ids: medicationIds, opciones }); return }
    handleIssueRcta(medicationIds, opciones)
  }

  /** `opciones.recetas`: cuántas recetas (posdatadas); por defecto, lo elegido en la lista. */
  async function handleIssueRcta(medicationIds, opciones = {}) {
    if (!medicationIds.length) return
    setIssuing(true)
    try {
      // En la práctica los medicamentos no existen en la base, así que viajan
      // en el body: `rcta-issue` los arma en memoria, emite contra homologación
      // y no escribe nada. Ver el bloque "Modo practica" de esa función.
      const enPractica = esSimulado(encounterId)
      const cuerpo = enPractica
        ? { simulacion: true, medicamentos: prescriptions.filter(rx => medicationIds.includes(rx.id)) }
        : { medicationIds, recetas: opciones.recetas ?? recetasAEmitir, ...(escenarioDeSimulacion() ? { simularLote: escenarioDeSimulacion() } : {}) }

      const { data: { session } } = await supabase.auth.getSession()
      const res = await fetch(
        `${import.meta.env.VITE_SUPABASE_URL}/functions/v1/rcta-issue`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${session?.access_token}`,
          },
          body: JSON.stringify(cuerpo),
        }
      )
      const result = await res.json()

      if (result.code === 'RCTA_PRACTICA_NO_CONFIGURADA') {
        toast.warning('La receta de práctica todavía no está habilitada en este entorno.')
        return
      }
      if (result.code === 'RCTA_NOT_CONFIGURED') {
        toast.warning('La emisión de recetas todavía no está habilitada para tu cuenta — contactá al equipo de Healthier para activarla')
        return
      }
      if (!res.ok) {
        // La función devuelve un mensaje accionable en los 422 (falta el código
        // del vademécum, la obra social no salió del catálogo). Mostrarlo tal
        // cual: un "Error al emitir" genérico no le dice al profesional qué
        // arreglar.
        toast.error(result.error ?? 'Error al emitir la receta electrónica')
        return
      }

      // No alcanza con que la función haya devuelto 200: hay que ver la receta
      // guardada. El 2026-07-31 la emisión devolvió éxito, la fila quedó en
      // `pending` con todo en NULL, y el profesional se fue creyendo que había
      // recetado. Un "éxito" que el profesional no puede contrastar es peor que
      // un error, porque no vuelve a intentar.
      // La práctica no tiene fila que releer: se marca en memoria con lo que
      // devolvió homologación y de ahí en más el chequeo de abajo es el mismo.
      if (enPractica) marcarRecetaEmitida(medicationIds, result)
      const filas = await recargarRecetas()
      // Un lote puede salir a medias (wiki, "split de prescripciones"): lo que
      // salió queda emitido y lo que no, en error con su motivo. Se chequea
      // contra lo que la función dice que salió, no contra todo lo pedido.
      const esperadas = enPractica ? medicationIds : (result.emitidas ?? medicationIds)
      const confirmadas = filas.filter(
        rx => esperadas.includes(rx.id) && rx.rcta_status === 'issued'
      )

      if (confirmadas.length !== esperadas.length) {
        toast.error('La receta no quedó registrada. Revisá el renglón e intentá de nuevo.')
        return
      }

      const noSalieron = [...(result.fallidas ?? []), ...(result.sinUbicar ?? [])]
      if (noSalieron.length) {
        toast.warning(`Se emitió la receta, pero ${noSalieron.map(f => f.nombre ?? 'un medicamento').join(', ')} no ${noSalieron.length === 1 ? 'salió' : 'salieron'}. El motivo está en ${noSalieron.length === 1 ? 'su renglón' : 'cada renglón'}.`)
      }
      if (result.pendientesDeAutorizacion > 0) {
        toast.info('La receta quedó pendiente de autorización de la obra social. El paciente la va a ver así hasta que se autorice.')
      }
      if (result.avisoDelServicio) toast.info(result.avisoDelServicio)

      if (noSalieron.length) {
        // El aviso de lo que no salió ya va arriba.
      } else if (result.posdatadasFaltantes > 0) {
        toast.warning(`Se emitió la receta de hoy, pero ${result.posdatadasFaltantes === 1 ? 'una posdatada no se generó' : `${result.posdatadasFaltantes} posdatadas no se generaron`}. Revisalo antes de cerrar la consulta.`)
      } else if (result.posdatadas?.length) {
        toast.success(`Emitidas ${result.posdatadas.length + 1} recetas: hoy, ${result.posdatadas.map(p => p.fecha.slice(0, 5)).join(' y ')}`)
      } else {
        toast.success(medicationIds.length > 1
          ? `Receta emitida con ${medicationIds.length} medicamentos`
          : 'Receta electrónica emitida')
      }
      setRecetasTotales(1)
      onIssued?.()
    } catch {
      toast.error('Error al conectar con el servicio de recetas')
    } finally {
      // Recarga defensiva: si se salió por un `return` temprano (error de la API,
      // credenciales), la lista igual tiene que reflejar en qué estado quedó cada
      // renglón.
      await recargarRecetas()
      setIssuing(false)
    }
  }

  return (
    <div className="space-y-3">
      <AnularRecetaModal
        objetivo={aAnular}
        anulando={anulando}
        onCerrar={() => setAAnular(null)}
        onConfirmar={confirmarAnular}
      />

      {/* Se abre sola al apretar "Emitir receta" sin firma cargada, y al
          guardarla sigue con la emisión. Ver FirmaSheet. */}
      <FirmaSheet
        open={emisionEnEspera !== null}
        userId={professionalId}
        onClose={() => setEmisionEnEspera(null)}
        onFirmada={() => {
          const espera = emisionEnEspera
          setEmisionEnEspera(null)
          marcarFirma(true)
          if (espera?.ids?.length) handleIssueRcta(espera.ids, espera.opciones)
        }}
      />

      {/* Se avisa ACÁ y no al apretar "emitir": descubrir que falta un dato
          recién cuando la API lo rechaza es la peor version de esto. Y ahora
          además se puede resolver desde acá — el cartel solía terminar en "se lo
          pedimos la próxima vez que entre", que para esta consulta es nunca. */}
      {!congelada && <DatosRecetaFaltantes
        profile={profile}
        profProfile={profProfile}
        paciente={paciente}
        patientId={patientId}
        consultationId={consultationId}
        onActualizado={onDatosActualizados}
      />}


      {loading && (
        <div className="space-y-2">
          {[1, 2].map(i => (
            <div key={i} className="h-16 rounded-xl border border-border-default bg-bg-surface animate-pulse" />
          ))}
        </div>
      )}

      {!loading && prescriptions.length > 0 && (
        <div className="space-y-2">
          {originales.map(rx => {
            const selectable = emitibles.some(e => e.id === rx.id)
            return (
              <PrescriptionRow
                key={rx.id}
                rx={rx}
                posdatadas={posdatadasDe(rx.id)}
                selectable={selectable}
                checked={selectable && seleccionados.includes(rx.id)}
                onToggle={toggleSeleccion}
                enCurso={issuing && seleccionados.includes(rx.id)}
                onAnular={puedeAnular(rx) ? pedirAnular : undefined}
                onReintentar={rx.professional_id === professionalId ? reintentarAnular : undefined}
                reintentando={reintentandoId === rx.id}
              />
            )
          })}
        </div>
      )}

      {/* Mientras se revisa un pedido preparado ("i de n") no se ofrece: emitiría
          sólo una parte; la emisión la hace el último paso, con todo junto.
          Una sola acción para toda la receta, en vez de un botón por renglón:
          los marcados salen juntos en el MISMO documento. Es la acción principal
          de la pantalla (pedido de Mateo, 2026-07-29): guardar la medicación no
          le entrega nada al paciente, emitir sí. */}
      {!loading && emitibles.length > 0 && !cola.length && (
        <div className="space-y-1.5 pt-1">
          {/* Tratamiento prolongado: recetas posdatadas (Mateo, 2026-10-22).
              Cada una vale 30 días desde su fecha; nunca para controlados. */}
          {cronicos.length > 0 && !enPracticaRx && (
            <div className="rounded-xl border border-border-default bg-bg-surface p-3 space-y-2">
              <p className="text-sm font-semibold text-text-primary">Tratamiento prolongado</p>
              {controladoMarcado ? (
                <p className="text-sm text-text-secondary">
                  {capitalizarNombreCatalogo(controladoMarcado.medication_name)} es controlado: no admite recetas posdatadas.
                </p>
              ) : cronicos.length !== marcados.length ? (
                <p className="text-sm text-text-secondary">Para emitir posdatadas, marcá sólo medicación crónica.</p>
              ) : marcados.length > 1 ? (
                <p className="text-sm text-text-secondary">Las recetas posdatadas se emiten de a un medicamento: marcá uno solo.</p>
              ) : (
                <>
                  <div role="radiogroup" aria-label="Cuántas recetas" className="inline-flex rounded-full border border-border-default p-0.5 bg-bg-primary">
                    {[1, 2, 3].map(n => (
                      <button
                        key={n}
                        type="button"
                        role="radio"
                        aria-checked={recetasTotales === n}
                        onClick={() => setRecetasTotales(n)}
                        className={`px-3 py-1.5 rounded-full text-sm font-medium transition-colors ${
                          recetasTotales === n ? 'bg-brand text-white' : 'text-text-secondary hover:text-text-primary'
                        }`}
                      >
                        {n === 1 ? '1 receta' : `${n} recetas`}
                      </button>
                    ))}
                  </div>
                  {recetasTotales > 1 && (
                    <p className="text-sm text-text-secondary">
                      {[`${ddmmDentroDe(0)} (hoy)`, ...Array.from({ length: recetasTotales - 1 }, (_, k) => ddmmDentroDe(30 * (k + 1)))].join(' · ')}
                      {' — cada una vale 30 días desde su fecha'}
                    </p>
                  )}
                </>
              )}
            </div>
          )}
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => pedirEmitir(seleccionados)}
              disabled={issuing || seleccionados.length === 0 || cargandoFirma}
              className="btn-primary flex-1 py-3 flex items-center justify-center gap-2 text-sm font-semibold disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {issuing
                ? <><CircleNotch className="h-4 w-4 animate-spin" /> Emitiendo…</>
                : <>
                    <ArrowSquareOut className="h-4 w-4" />
                    {recetasAEmitir > 1 ? `Emitir ${recetasAEmitir} recetas` : 'Emitir receta'}
                    {seleccionados.length > 1 && ` · ${seleccionados.length} medicamentos`}
                  </>}
            </button>
            <InfoTooltip
              title="Qué hace este botón"
              label="Genera la receta electrónica y devuelve el PDF firmado con validez legal, que le queda al paciente y sirve en la farmacia. Guardar la medicación sola no emite nada: sólo la deja en la historia clínica. Los medicamentos marcados salen juntos: una receta y un PDF por fecha (con tratamiento prolongado, hasta 3 fechas)."
            >
              <Info className="h-4 w-4 text-text-tertiary cursor-help" />
            </InfoTooltip>
          </div>
          {emitibles.length > 1 && (
            <p className="text-[11px] text-text-tertiary text-center">
              {seleccionados.length === 0
                ? 'Marcá al menos un medicamento.'
                : 'Los marcados van juntos en cada receta: una receta y un PDF por fecha.'}
            </p>
          )}
        </div>
      )}

      {!loading && prescriptions.length === 0 && !addOpen && (
        <p className="text-sm text-text-muted py-2">Sin medicaciones recetadas en esta consulta.</p>
      )}

      {bloqueada && (
        <p className="text-[11px] text-text-tertiary">
          La consulta está cerrada: no se pueden agregar ni emitir medicaciones.
        </p>
      )}

      {!bloqueada && sinPermisoParaRecetar && (
        <p className="text-xs text-text-secondary leading-relaxed rounded-lg border border-border-default bg-bg-surface px-3 py-2.5">
          Tu especialidad no tiene habilitada la prescripción de medicamentos en Healthier.
          Podés dejar todo lo demás asentado en la historia clínica.
        </p>
      )}

      {addOpen && !congelada ? (
        <AddPrescriptionForm
          key={formKey}
          inicial={cola[0] ?? null}
          paso={cola.length ? { actual: pasoTotal - cola.length + 1, total: pasoTotal } : null}
          emitiendo={cola.length === 1 && cargandoFirma}
          patientId={patientId}
          encounterId={encounterId}
          ensureEncounter={ensureEncounter}
          professionalId={professionalId}
          profProfile={profProfile}
          cobertura={cobertura}
          onSaved={newRx => {
            if (cola.length) { guardadoDePreparada(newRx); return }
            setPrescriptions(prev => [newRx, ...prev])
            setAddOpen(false)
          }}
          onCancel={() => { setAddOpen(false); setCola([]); setListos([]) }}
        />
      ) : (
        !loading && !congelada && (
          /* El mismo botón hace dos cosas distintas y la etiqueta lo dice:
             con medicamentos sin emitir en la lista, lo que carga se suma a ESA
             receta; sin nada pendiente, arranca una receta nueva y separada de
             las ya emitidas. Antes decía siempre "Agregar medicación" y no se
             entendía que después de emitir se empezaba otra. (Mateo, 2026-07-31) */
          <button type="button" onClick={() => { abiertoAMano.current = true; setAddOpen(true) }}
            className={emitibles.length > 0
              ? 'flex items-center gap-1.5 text-sm text-brand hover:underline mt-1'
              : 'flex items-center justify-center gap-1.5 w-full mt-1 py-2.5 rounded-lg border border-brand/40 text-sm font-semibold text-brand hover:bg-brand/10 transition-colors'}>
            <Plus className="h-4 w-4" />
            {emitibles.length > 0 ? 'Agregar medicación a esta receta' : 'Nueva receta'}
          </button>
        )
      )}
    </div>
  )
}
