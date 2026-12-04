import { useEffect, useState } from 'react'
import { FileText, CheckCircle, XCircle } from '@phosphor-icons/react'
import { medicationOrdersService } from '../../services/medicationOrdersService'
import { toast } from '../Toast'
import { formatDate } from '../../lib/format'

/**
 * "Confirmar que la receta cubre este producto" (migración 260). La receta del
 * médico coincide con el producto en la droga, pero la concentración, la
 * presentación o el envase no se pudieron confirmar solos: lo decide la
 * farmacia. Confirmar cobra la reserva; rechazar la libera y cancela el pedido
 * con el motivo para el paciente. Lo hace la base con
 * `farmacia_confirmar_cobertura_receta`, que re-valida el rol y el estado.
 */
export default function RecetaCoberturaRevision({ orderId, puedeResolver, pendiente, onResuelto }) {
  const [filas, setFilas] = useState([])
  const [rechazando, setRechazando] = useState(false)
  const [motivo, setMotivo] = useState('')
  const [enviando, setEnviando] = useState(false)

  useEffect(() => {
    medicationOrdersService.getCoberturasAConfirmar(orderId)
      .then(setFilas)
      .catch(err => toast.error(err?.message || 'No pudimos cargar la receta'))
  }, [orderId])

  if (filas.length === 0) return null

  const resolver = async confirmar => {
    if (!confirmar && !motivo.trim()) { toast.error('Escribí el motivo del rechazo'); return }
    setEnviando(true)
    try {
      const r = await medicationOrdersService.confirmarCoberturaReceta(orderId, confirmar, confirmar ? null : motivo.trim())
      toast.success(r?.estado === 'rechazada'
        ? 'Receta rechazada. Se liberó la reserva y no se le cobra.'
        : 'Confirmado. Estamos cobrando el pedido.')
      setRechazando(false)
      onResuelto?.()
    } catch (err) {
      toast.error(err?.message || 'No pudimos resolver la receta')
    } finally {
      setEnviando(false)
    }
  }

  const dato = (label, valor) => valor ? (
    <p className="text-sm text-text-primary"><span className="text-text-secondary">{label}:</span> {valor}</p>
  ) : null

  return (
    <div className="card space-y-4">
      <div>
        <p className="text-xs uppercase text-text-muted font-semibold">Confirmar que la receta cubre este producto</p>
        {pendiente && (
          <p className="text-xs text-text-secondary mt-1">
            La receta del médico es de la misma droga, pero no pudimos confirmar solos la concentración, la presentación o el envase.
          </p>
        )}
      </div>

      {filas.map(f => (
        <div key={f.itemId} className="grid gap-4 sm:grid-cols-2">
          <div className="rounded-xl bg-bg-surface p-4 space-y-1">
            <p className="text-xs uppercase text-text-muted font-semibold">Pedido</p>
            <p className="text-sm font-medium text-text-primary">{f.producto}</p>
            {dato('Presentación', f.productoPresentacion)}
            {dato('Cantidad', `x${f.cantidad}`)}
          </div>
          <div className="rounded-xl bg-bg-surface p-4 space-y-1">
            <p className="text-xs uppercase text-text-muted font-semibold">Receta</p>
            <p className="text-sm font-medium text-text-primary">{f.recetaMedicamento}</p>
            {dato('Droga', f.recetaDroga)}
            {dato('Presentación', f.recetaPresentacion)}
            {dato('Concentración', f.recetaConcentracion)}
            {dato('Cantidad', f.recetaCantidad)}
            {dato('Indicación', f.recetaIndicacion)}
            <p className="text-xs text-text-secondary pt-1">
              {f.profesional || 'Profesional'} · {formatDate(f.emitidaAt)}
              {f.verificador && <> · código <span className="font-mono">{f.verificador}</span></>}
            </p>
            {f.pdfUrl && (
              <a href={f.pdfUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1.5 text-sm text-brand font-semibold">
                <FileText className="h-4 w-4" /> Abrir el PDF
              </a>
            )}
            {f.confirmadaAt && <p className="text-xs text-emerald-600">Confirmada {formatDate(f.confirmadaAt)}</p>}
          </div>
        </div>
      ))}

      {puedeResolver && pendiente && !rechazando && (
        <div className="flex flex-wrap gap-3">
          <button className="btn-primary flex items-center gap-1.5" disabled={enviando} onClick={() => resolver(true)}>
            <CheckCircle className="h-4 w-4" /> La receta cubre el producto
          </button>
          <button className="btn-secondary flex items-center gap-1.5" disabled={enviando} onClick={() => setRechazando(true)}>
            <XCircle className="h-4 w-4" /> No lo cubre
          </button>
        </div>
      )}

      {rechazando && (
        <div className="space-y-3">
          <textarea className="form-textarea" rows={2} value={motivo} onChange={e => setMotivo(e.target.value)}
            placeholder="La receta es de otra concentración, de otro envase..." />
          <p className="text-xs text-text-secondary">Se cancela el pedido y se libera la reserva: no se le cobra. El paciente ve el motivo.</p>
          <div className="flex gap-3">
            <button className="btn-danger" disabled={enviando || !motivo.trim()} onClick={() => resolver(false)}>Rechazar</button>
            <button className="btn-secondary" disabled={enviando} onClick={() => { setRechazando(false); setMotivo('') }}>Volver</button>
          </div>
        </div>
      )}
    </div>
  )
}
