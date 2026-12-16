import { useRef, useState } from 'react'
import { WarningCircle } from '@phosphor-icons/react'
import Modal from './Modal'
import { consultationsService } from '../services/consultationsService'
import { clinicalService } from '../services/clinicalService'
import { hydrateDraft, hasMeaningfulContent, guardarConsultaEnHC } from '../lib/consultaDraft'
import FacturaConsulta from './professional/FacturaConsulta'
import { toast } from './Toast'
import { mensajeDeError } from '../lib/supabase'

export default function CloseConsultationModal({
  open, onClose, consultationId, patientName, modality, profile, onFinalized,
  patientId, ensureEncounter,
  // Ya verificado EN la videollamada (migración 099, tab "Cerrar"). Si viene
  // seteado, este modal no vuelve a pedir el código.
  closingCodeVerifiedAt,
  // Factura ya subida antes (desde el detalle de la consulta), para que el
  // modal muestre "Reemplazar" en vez de ofrecer subir una como si no hubiera
  // ninguna — y el profesional no la pise sin darse cuenta.
  invoiceUrl, invoiceUploadedAt,
  // Borrador de la consulta estructurada (`consultations.hc_draft`, migración
  // 122) — si el profesional documentó algo en la videollamada y todavía no
  // lo guardó a mano ("Guardar consulta en la HC"), se asienta acá solo, para
  // que cerrar sin haber tocado ese botón no pierda lo cargado.
  hcDraft,
  // La atención de una emergencia (migración 177) no se factura aparte: ya se
  // cobró la emergencia. Ahí no se ofrece subir factura.
  sinFactura = false,
}) {
  const [form, setForm] = useState({ notes: '', code: '', sinCodigo: false, motivoSinCodigo: '' })
  const [closing, setClosing] = useState(false)
  // Errores al lado de cada campo, no sólo en un toast: dentro del webview de
  // la app iOS el toast puede no verse y el profesional no entiende por qué no
  // cierra (consulta f3aca504, 2026-12-14 — la base la terminó cerrando sola).
  const [errores, setErrores] = useState({})
  const notasRef = useRef(null)
  const codigoRef = useRef(null)
  const motivoRef = useRef(null)

  const marcarError = (campo, mensaje, ref) => {
    setErrores({ [campo]: mensaje })
    const el = ref?.current
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'center' })
      el.focus({ preventScroll: true })
    }
  }

  const limpiarError = campo => setErrores(p => (p[campo] ? { ...p, [campo]: undefined } : p))
  // La factura se sube DESPUÉS de que el cierre haya salido bien: si se subiera
  // al elegir el archivo, un cierre que falla (código incorrecto, red) dejaría
  // una factura colgada de una consulta que sigue abierta.
  //
  // En un ref y no en estado: `subirFactura` se llama desde un handler que
  // quedó capturado en el render del click, así que leer un `useState` de acá
  // devolvía el valor viejo — tocar "Quitar" con el cierre ya en vuelo subía
  // igual el archivo que se acababa de sacar.
  const facturaRef = useRef(null)

  const subirFactura = async () => {
    const factura = facturaRef.current
    if (!factura || !profile?.id) return
    try {
      await consultationsService.uploadInvoice(consultationId, profile.id, factura)
    } catch (err) {
      // No revierte el cierre — se avisa y se puede reintentar desde el detalle
      // de la consulta, que deja reemplazarla incluso ya cerrada.
      console.error('No se pudo subir la factura:', err)
      toast.warning(`La consulta se cerró, pero la factura no se subió: ${err?.message ?? 'error desconocido'}. Podés subirla desde el detalle.`)
    }
  }

  const esVideo = modality !== 'presencial'
  const yaVerificado = Boolean(closingCodeVerifiedAt)

  const asentarNotaEnHC = async () => {
    // La nota de cierre es un acto médico: además de quedar en la consulta
    // (columna editable, útil para la operación del marketplace) se asienta en
    // la historia clínica como entrada append-only y firmada con la matrícula.
    // Ley 26.529 Art. 15 — la HC tiene que registrar el acto y quién lo hizo,
    // y Art. 12/16 exigen que sea inalterable. `consultations.closing_notes`
    // no cumple ninguna de las dos: se puede pisar con un UPDATE.
    // Si esto falla NO se revierte el cierre — se avisa y la consulta queda
    // cerrada igual, que es lo que el profesional acaba de pedir.
    if (!form.notes.trim() || !ensureEncounter || !patientId) return
    try {
      const encounterId = await ensureEncounter()
      await clinicalService.addEntry(encounterId, {
        patientId,
        professionalId: profile.id,
        entryType: 'note',
        content: form.notes.trim(),
        data: { source: 'cierre_de_consulta', consultationId },
      })
    } catch (err) {
      console.error('No se pudo asentar la nota de cierre en la HC:', err)
      // El cierre NO se frena (es lo que pidió el profesional, y el resumen
      // igual le llega al paciente por `closing_notes`); se dice por qué no
      // quedó en la HC — ej. "Falta tu matrícula en el perfil…".
      toast.warning(`La consulta se cerró, pero la nota no se pudo asentar en la historia clínica: ${mensajeDeError(err)}`)
    }
  }

  // Auto-asentado de la consulta estructurada (migración 122): si el
  // profesional documentó algo con "Consulta" (motivo, enfermedad actual,
  // antecedentes, síntomas, vitales, examen, diagnóstico) y todavía no tocó
  // "Guardar consulta en la HC" (`draft.asentada === false`), se compone y se
  // guarda acá — mismo helper puro que usa ese botón
  // (`src/lib/consultaDraft.js`), para que el texto no dependa de por dónde
  // se cerró la consulta.
  //
  // Best-effort a propósito: si falla, se avisa pero NO frena el cierre — la
  // consulta ya se cerró (o se está por cerrar) y es lo que el profesional
  // pidió; perder la oportunidad de asentar la nota es preferible a dejar la
  // consulta trabada.
  const asentarConsultaEstructurada = async () => {
    if (!ensureEncounter || !patientId) return
    const draft = hydrateDraft(hcDraft)
    if (draft.asentada || !hasMeaningfulContent(draft)) return
    try {
      await guardarConsultaEnHC({
        draft, ensureEncounter, patientId,
        professionalId: profile.id,
      })
      // Best-effort también: marca el borrador como asentado para que un
      // segundo cierre (o el propio botón, si el profesional vuelve a
      // entrar) no duplique la entrada.
      consultationsService.update(consultationId, { hcDraft: { ...draft, asentada: true } }).catch(() => {})
    } catch (err) {
      console.error('No se pudo auto-asentar la consulta estructurada:', err)
      toast.warning(`La consulta se cerró, pero lo documentado en "Consulta" no se pudo asentar en la historia clínica: ${mensajeDeError(err)}`)
    }
  }

  const handleSubmitPresencial = async () => {
    // La receta ya NO se sube a mano acá (decisión de Mateo, 2026-07-29): una
    // imagen o un PDF que subimos nosotros no es una receta. La receta es el PDF
    // firmado que emite RCTA desde "Recetas digitales", y hasta que RCTA esté
    // habilitado no se entrega ninguna. Se deja de escribir
    // `consultations.prescription_url`; la columna queda para no perder lo viejo.
    const result = await consultationsService.finalize(consultationId, 'professional', {
      closingNotes: form.notes || null,
      code: null,
    })
    await asentarNotaEnHC()
    await asentarConsultaEstructurada()
    await subirFactura()
    if (result.status === 'completed') {
      toast.success('Consulta finalizada correctamente')
      onFinalized?.()
    } else {
      toast.info('Registro guardado. Esperando que el paciente finalice del lado de la app.')
      onClose()
    }
  }

  const handleSubmitVideo = async () => {
    // El código de cierre gatea `closing → completed` (migración 099). Tres
    // caminos hasta acá: ya se verificó EN la llamada (tab "Cerrar"), se
    // verifica recién ahora con lo que tipeó el profesional, o se cierra sin
    // código dejando un motivo — el caso normal es que el paciente ya se fue.
    if (!yaVerificado) {
      if (form.code.trim().length === 4) {
        const resultado = await consultationsService.verifyClosingCode(consultationId, form.code.trim())
        if (!resultado.ok) {
          const mensaje = resultado.motivo === 'intentos_agotados'
            ? 'Se agotaron los intentos. Para cerrar, indicar el motivo sin código.'
            : `Código incorrecto. Quedan ${resultado.intentosRestantes} intento(s).`
          toast.error(mensaje)
          marcarError('code', mensaje, codigoRef)
          return
        }
      } else if (!form.motivoSinCodigo.trim()) {
        const mensaje = form.sinCodigo
          ? 'Indicar el motivo para cerrar sin código.'
          : 'Ingresar el código de 4 dígitos o cerrar indicando un motivo.'
        toast.error(mensaje)
        if (form.sinCodigo) marcarError('motivoSinCodigo', mensaje, motivoRef)
        else marcarError('code', mensaje, codigoRef)
        return
      }
    }

    const result = await consultationsService.completeClosing(consultationId, {
      closingNotes: form.notes || null,
      skipCodeReason: yaVerificado || form.code.trim().length === 4 ? null : form.motivoSinCodigo.trim(),
    })
    await asentarNotaEnHC()
    await asentarConsultaEstructurada()
    await subirFactura()
    // Menos del umbral juntos (migración 259, 120 s): la base la deja a revisar.
    if (result?.status === 'under_review') toast.info('Quedó a revisar: estuvieron juntos muy poco tiempo. Le preguntamos al paciente si quiere reprogramar.')
    else toast.success('Consulta finalizada correctamente')
    onFinalized?.()
  }

  const handleSubmit = async () => {
    // 🔴 Sin resumen no se cierra (Mateo, 2026-09-11). Puede no haber
    // diagnóstico ni receta —eso es normal y está bien—, pero el paciente
    // siempre se tiene que llevar algo escrito: es lo que le llega por mail y
    // lo que le queda en la historia clínica. Antes se podía cerrar en blanco y
    // el mail salía prácticamente vacío.
    if (!form.notes.trim()) {
      const mensaje = 'El resumen de la consulta es obligatorio: es lo que recibe el paciente.'
      toast.error(mensaje)
      marcarError('notes', mensaje, notasRef)
      return
    }
    setErrores({})
    setClosing(true)
    try {
      if (esVideo) await handleSubmitVideo()
      else await handleSubmitPresencial()
    } catch (err) {
      const msg = err?.message ?? ''
      if (msg.includes('Código inválido') || msg.includes('código')) {
        toast.error(msg)
      } else {
        toast.error(`No se pudo cerrar la consulta: ${mensajeDeError(err)}`)
      }
    } finally {
      setClosing(false)
    }
  }

  return (
    <Modal open={open} onClose={onClose} title="Finalizar consulta">
      <div className="space-y-4">
        <p className="text-sm text-text-secondary">
          Completá los datos para cerrar la consulta con {patientName || 'el/la paciente'}.
          {modality === 'presencial' && ' La duración se registrará automáticamente.'}
        </p>

        <div>
          <label htmlFor="cierre-resumen" className="form-label">
            Resumen de la consulta <span className="text-danger">*</span>
          </label>
          <textarea
            id="cierre-resumen"
            ref={notasRef}
            value={form.notes}
            onChange={e => { setForm(p => ({ ...p, notes: e.target.value })); limpiarError('notes') }}
            rows={3}
            required
            aria-invalid={Boolean(errores.notes)}
            aria-describedby={errores.notes ? 'cierre-resumen-error' : undefined}
            placeholder="Qué pasó, qué le indicaste, cómo sigue…"
            className={`form-textarea ${errores.notes ? 'border-danger focus:border-danger bg-danger-muted' : ''}`}
          />
          <ErrorCampo id="cierre-resumen-error" mensaje={errores.notes} />
          <p className="mt-1 text-xs text-text-tertiary">
            Obligatorio. Se envía al paciente por mail y queda en su historia clínica.
          </p>
        </div>

        {!sinFactura && <div>
          <label className="form-label">
            Factura <span className="text-text-tertiary font-normal">(opcional)</span>
          </label>
          <FacturaConsulta
            modo="diferido"
            invoiceUrl={invoiceUrl}
            invoiceUploadedAt={invoiceUploadedAt}
            onArchivoElegido={f => { facturaRef.current = f }}
            disabled={closing}
          />
          <p className="text-xs text-text-muted mt-1">
            Podés subirla ahora o después, desde el detalle de la consulta.
          </p>
        </div>}

        {esVideo && yaVerificado && (
          <div className="rounded-lg border border-emerald-200 bg-emerald-50 p-3 text-sm text-emerald-700 font-medium">
            Código de cierre verificado en la videollamada. No hace falta pedirlo de nuevo.
          </div>
        )}

        {esVideo && !yaVerificado && !form.sinCodigo && (
          <div>
            <label htmlFor="cierre-codigo" className="form-label">
              Código de cierre <span className="text-danger">*</span>
            </label>
            <input
              id="cierre-codigo"
              ref={codigoRef}
              type="text"
              inputMode="numeric"
              maxLength={4}
              value={form.code}
              onChange={e => { setForm(p => ({ ...p, code: e.target.value.replace(/\D/g, '') })); limpiarError('code') }}
              aria-invalid={Boolean(errores.code)}
              aria-describedby={errores.code ? 'cierre-codigo-error' : undefined}
              placeholder="0000"
              className={`form-input text-center tracking-[0.3em] text-lg font-mono ${errores.code ? 'border-danger focus:border-danger bg-danger-muted' : ''}`}
            />
            <ErrorCampo id="cierre-codigo-error" mensaje={errores.code} />
            <p className="text-xs text-text-muted mt-1">
              Pedíselo al paciente. Si ya no está en la llamada,{' '}
              <button
                type="button"
                onClick={() => { setForm(p => ({ ...p, sinCodigo: true })); setErrores(p => ({ ...p, code: undefined })) }}
                className="text-brand underline font-medium"
              >
                cerrá dejando un motivo
              </button>.
            </p>
          </div>
        )}

        {esVideo && !yaVerificado && form.sinCodigo && (
          <div>
            <label htmlFor="cierre-motivo" className="form-label">
              Motivo para cerrar sin código <span className="text-danger">*</span>
            </label>
            <textarea
              id="cierre-motivo"
              ref={motivoRef}
              value={form.motivoSinCodigo}
              onChange={e => { setForm(p => ({ ...p, motivoSinCodigo: e.target.value })); limpiarError('motivoSinCodigo') }}
              rows={2}
              aria-invalid={Boolean(errores.motivoSinCodigo)}
              aria-describedby={errores.motivoSinCodigo ? 'cierre-motivo-error' : undefined}
              placeholder="Ej.: el paciente cortó la llamada y no llegué a pedirle el código."
              className={`form-textarea ${errores.motivoSinCodigo ? 'border-danger focus:border-danger bg-danger-muted' : ''}`}
            />
            <ErrorCampo id="cierre-motivo-error" mensaje={errores.motivoSinCodigo} />
            <button
              type="button"
              onClick={() => { setForm(p => ({ ...p, sinCodigo: false, motivoSinCodigo: '' })); setErrores(p => ({ ...p, motivoSinCodigo: undefined })) }}
              className="text-xs text-text-secondary underline mt-1"
            >
              Tengo el código, volver
            </button>
          </div>
        )}

        <div className="flex gap-3 pt-2">
          <button onClick={onClose} className="btn-secondary flex-1">Cancelar</button>
          <button onClick={handleSubmit} disabled={closing} className="btn-primary flex-1">
            {closing ? 'Finalizando…' : 'Confirmar cierre'}
          </button>
        </div>
      </div>
    </Modal>
  )
}

// Mensaje de error debajo del campo, en rojo. `role="alert"` para que el
// lector de pantalla lo anuncie al aparecer.
function ErrorCampo({ id, mensaje }) {
  if (!mensaje) return null
  return (
    <p id={id} role="alert" className="mt-1 flex items-start gap-1 text-xs font-medium text-danger">
      <WarningCircle className="mt-px h-3.5 w-3.5 shrink-0" weight="fill" />
      {mensaje}
    </p>
  )
}
