import { useState, useEffect } from 'react'
import { useParams, useNavigate } from 'react-router-dom'
import { ArrowLeft, MapPin, Pill, XCircle, FileText } from '@phosphor-icons/react'
import { medicationOrdersService } from '../../services/medicationOrdersService'
import { toast } from '../../components/Toast'
import { formatARS, formatDate } from '../../lib/format'
import { STATUS_LABEL, NEXT_STATUS, sePuedeDespachar, etiquetaDeCobro, etiquetaDePago, claseDePago, faseDeReceta, FASE_RECETA_LABEL, FASE_RECETA_CLASS } from '../../lib/pharmacyOrders'
import { mpService } from '../../services/mpService'
import RecetaSubidaRevision from '../../components/pharmacy/RecetaSubidaRevision'
import RecetaCoberturaRevision from '../../components/pharmacy/RecetaCoberturaRevision'

export default function PharmacyOrderDetail({ profile }) {
  const { id } = useParams()
  const navigate = useNavigate()
  const [order, setOrder] = useState(null)
  const [payment, setPayment] = useState(null)
  const [recetas, setRecetas] = useState({}) // itemId → receta que lo cubre
  const [loading, setLoading] = useState(true)
  const [updating, setUpdating] = useState(false)
  const [cancelando, setCancelando] = useState(false)
  const [motivo, setMotivo] = useState('')
  const [codigo, setCodigo] = useState('')

  const canEdit = profile?.role === 'pharmacy_admin' || profile?.role === 'pharmacy_operator'

  const cargar = () => {
    Promise.all([
      medicationOrdersService.getById(id),
      medicationOrdersService.getPaymentForOrder(id),
    ])
      .then(([o, p]) => { setOrder(o); setPayment(p) })
      .catch(() => toast.error('Error al cargar el pedido'))
      .finally(() => setLoading(false))
    // Aparte: si falla, el pedido se ve igual (sólo falta el dato de la receta).
    medicationOrdersService.getRecetasDelPedido(id).then(setRecetas).catch(() => setRecetas({}))
  }

  useEffect(() => { setLoading(true); cargar() }, [id]) // eslint-disable-line react-hooks/exhaustive-deps

  // Reservado esperando la receta (254): no se prepara ni se cancela a mano —
  // cancelar libera la reserva por mp-capture.
  const reservado = order?.paymentStatus === 'autorizado'
  const sinPagar = order?.paymentStatus === 'no_pagado'
  const fase = faseDeReceta(order)

  /**
   * Entregar no es un cambio de estado más: hace falta el código de 4 dígitos
   * que el paciente ve en la app (migración 155). La base lo exige igual, así
   * que esto es la puerta de entrada, no la única defensa.
   */
  const entregar = async () => {
    if (codigo.trim().length !== 4) { toast.error('Pedile al paciente el código de 4 dígitos'); return }
    setUpdating(true)
    try {
      const r = await medicationOrdersService.verificarCodigoEntrega(order.id, codigo.trim())
      if (!r.ok) {
        toast.error(
          r.motivo === 'demasiados_intentos'
            ? 'Se agotaron los intentos. Llamá a soporte para entregarlo.'
            : r.motivo === 'codigo_incorrecto'
              ? `Código incorrecto. Quedan ${r.intentosRestantes} intento(s).`
              : 'No se pudo entregar el pedido.'
        )
        return
      }
      setOrder(o => ({ ...o, status: 'entregado' }))
      setCodigo('')
      toast.success('Pedido entregado')
    } catch (err) {
      toast.error(err?.message || 'Error al verificar el código')
    } finally {
      setUpdating(false)
    }
  }

  const advance = async () => {
    const next = NEXT_STATUS[order.status]
    if (!next) return
    setUpdating(true)
    try {
      const updated = await medicationOrdersService.updateStatus(order.id, next)
      setOrder(o => ({ ...o, status: updated.status }))
      toast.success('Estado actualizado')
    } catch {
      toast.error('Error al actualizar el estado')
    } finally {
      setUpdating(false)
    }
  }

  /**
   * Cancelar pide motivo porque el paciente lo ve en su seguimiento: un pedido
   * que aparece cancelado y no dice por qué genera un llamado a la farmacia.
   */
  const cancelar = async () => {
    if (!motivo.trim()) { toast.error('Escribí el motivo de la cancelación'); return }
    setUpdating(true)
    try {
      if (reservado) {
        const { error } = await mpService.liberarPedidoFarmacia(order.id, motivo.trim())
        if (error) throw new Error(error)
        cargar()
      } else {
        const updated = await medicationOrdersService.cancelOrder(order.id, motivo)
        setOrder(o => ({ ...o, status: updated.status, cancellationReason: updated.cancellationReason }))
      }
      setCancelando(false)
      setMotivo('')
      toast.success('Pedido cancelado')
    } catch (err) {
      toast.error(err?.message || 'Error al cancelar el pedido')
    } finally {
      setUpdating(false)
    }
  }

  if (loading) return <div className="p-6 space-y-3">{[1, 2, 3].map(i => <div key={i} className="h-16 bg-bg-surface rounded-lg animate-pulse" />)}</div>
  if (!order) return <p className="text-text-secondary">Pedido no encontrado</p>

  return (
    <div className="space-y-6 animate-fade-in max-w-2xl">
      <button className="flex items-center gap-1.5 text-sm text-text-secondary hover:text-text-primary" onClick={() => navigate('/farmacia/pedidos')}>
        <ArrowLeft className="h-4 w-4" /> Volver a pedidos
      </button>

      <div className="flex items-start justify-between">
        <div>
          <h1 className="text-2xl font-bold text-text-primary font-mono">#{order.id.slice(0, 8)}</h1>
          <p className="text-text-secondary mt-1">{formatDate(order.createdAt)}</p>
        </div>
        <div className="flex flex-col items-end gap-1.5">
          <span className="text-[10px] font-semibold uppercase px-2 py-1 rounded-full bg-brand-tertiary/10 text-brand-tertiary">
            {STATUS_LABEL[order.status]}
          </span>
          <span className={`text-[10px] font-semibold uppercase px-2 py-1 rounded-full ${claseDePago(order.paymentStatus)}`}>
            {etiquetaDePago(order.paymentStatus)}
          </span>
          {fase && (
            <span className={`text-[10px] font-semibold uppercase px-2 py-1 rounded-full ${FASE_RECETA_CLASS[fase]}`}>
              {FASE_RECETA_LABEL[fase]}
            </span>
          )}
        </div>
      </div>

      {sinPagar && order.status !== 'cancelado' && (
        <div className="card">
          <p className="text-sm text-text-primary">Este pedido no está pagado.</p>
          <p className="text-xs text-text-secondary mt-1">
            No lo prepares ni lo envíes. Sólo se despachan pedidos cobrados o bonificados.
          </p>
        </div>
      )}

      {reservado && fase === 'esperando_medico' && (
        <div className="card">
          <p className="text-sm text-text-primary">Esperando la receta de un médico de Healthier.</p>
          <p className="text-xs text-text-secondary mt-1">
            El pago está reservado, no cobrado. No lo prepares todavía: cuando el médico emita la receta se cobra y el pedido pasa a pendiente.
          </p>
        </div>
      )}

      {(order.items ?? []).some(it => it.recetaCobertura === 'a_confirmar') && <RecetaCoberturaRevision
        key={`${order.id}-${order.recetaEstado}`}
        orderId={order.id}
        puedeResolver={canEdit && reservado}
        pendiente={reservado && fase === 'farmacia_confirma'}
        onResuelto={() => setTimeout(cargar, 2500)}
      />}

      {(order.items ?? []).some(it => it.recetaVia === 'subida') && <RecetaSubidaRevision
        orderId={order.id}
        puedeResolver={canEdit && reservado}
        esperandoMedico={(order.items ?? []).some(it => it.recetaVia === 'solicitar')}
        onResuelto={() => setTimeout(cargar, 2500)}
      />}

      <div className="card space-y-1">
        <p className="text-xs uppercase text-text-muted font-semibold">Paciente</p>
        <p className="text-text-primary font-medium">{order.patient?.fullName || '—'}</p>
        <p className="text-sm text-text-secondary">{order.patient?.email}{order.patient?.phone ? ` · ${order.patient.phone}` : ''}</p>
        <p className="text-sm text-text-secondary flex items-center gap-1.5 mt-2">
          <MapPin className="h-4 w-4 shrink-0" /> {order.deliveryAddress || 'Sin dirección confirmada'}
        </p>
      </div>

      <div className="card space-y-3">
        <p className="text-xs uppercase text-text-muted font-semibold">Medicamentos</p>
        {(order.items ?? []).map(it => (
          <div key={it.id} className="flex items-center justify-between py-2 border-b border-border last:border-0">
            <div className="flex items-center gap-2">
              <Pill className="h-4 w-4 text-brand shrink-0" />
              <div>
                <p className="text-sm font-medium text-text-primary">{it.medicationName}{it.presentation ? ` — ${it.presentation}` : ''}</p>
                <p className="text-xs text-text-secondary">
                  x{it.quantity}
                  {it.recetaVia === 'solicitar' ? ' · receta de un médico de Healthier'
                    : it.recetaVia === 'subida' ? ' · receta subida por el paciente'
                    : it.requiresPrescription ? ' · requiere receta' : ''}
                </p>
                {recetas[it.id] && (
                  <p className="text-xs text-text-secondary mt-0.5 flex items-center gap-1 flex-wrap">
                    <FileText className="h-3.5 w-3.5 shrink-0" />
                    Receta: {recetas[it.id].medicamento} · {recetas[it.id].profesional || 'profesional'} · {formatDate(recetas[it.id].emitidaAt)}
                    {recetas[it.id].verificador && <> · código <span className="font-mono">{recetas[it.id].verificador}</span></>}
                    {recetas[it.id].pdfUrl && <> · <a href={recetas[it.id].pdfUrl} target="_blank" rel="noreferrer" className="text-brand font-semibold">ver PDF</a></>}
                  </p>
                )}
              </div>
            </div>
            <p className="text-sm text-text-secondary">{formatARS(it.unitPrice * it.quantity)}</p>
          </div>
        ))}
        <div className="flex items-center justify-between pt-2 font-semibold text-text-primary">
          <p>Total</p>
          <p>{formatARS(order.total)}</p>
        </div>
      </div>

      {payment && (
        <div className="card space-y-2">
          <p className="text-xs uppercase text-text-muted font-semibold">Pago</p>
          <div className="flex justify-between text-sm"><span className="text-text-secondary">{etiquetaDeCobro(payment.status)}</span><span className="text-text-primary">{formatARS(payment.grossAmount)}</span></div>
          {/* Comisión y neto sólo si la plata se cobró de verdad. */}
          {payment.status === 'approved' && (
            <>
              <div className="flex justify-between text-sm"><span className="text-text-secondary">Comisión Healthier</span><span className="text-text-primary">{formatARS(payment.platformFee)}</span></div>
              <div className="flex justify-between text-sm font-semibold"><span className="text-text-primary">Neto farmacia</span><span className="text-text-primary">{formatARS(payment.netToProfessional)}</span></div>
            </>
          )}
        </div>
      )}

      {order.status === 'cancelado' && order.cancellationReason && (
        <div className="card space-y-1">
          <p className="text-xs uppercase text-text-muted font-semibold">Motivo de la cancelación</p>
          <p className="text-sm text-text-primary">{order.cancellationReason}</p>
        </div>
      )}

      {canEdit && order.status === 'enviado' && (
        <div className="card space-y-3">
          <p className="text-xs uppercase text-text-muted font-semibold">Código de entrega</p>
          <p className="text-sm text-text-secondary">
            Pedíselo al paciente al entregarle el pedido. Lo ve en la app, en el seguimiento.
          </p>
          <input
            className="form-input w-40 text-center text-2xl tracking-[0.4em] font-mono"
            inputMode="numeric"
            maxLength={4}
            value={codigo}
            onChange={e => setCodigo(e.target.value.replace(/\D/g, '').slice(0, 4))}
            placeholder="----"
          />
          <button className="btn-primary" disabled={updating || codigo.length !== 4} onClick={entregar}>
            {updating ? 'Verificando...' : 'Confirmar entrega'}
          </button>
        </div>
      )}

      {canEdit && order.status !== 'entregado' && order.status !== 'cancelado' && (
        <div className="flex flex-wrap items-center gap-3">
          {NEXT_STATUS[order.status] && order.status !== 'enviado' && sePuedeDespachar(order) && (
            <button className="btn-primary" disabled={updating} onClick={advance}>
              {updating ? 'Actualizando...' : `Marcar ${STATUS_LABEL[NEXT_STATUS[order.status]].toLowerCase()}`}
            </button>
          )}
          {!cancelando && (
            <button className="btn-secondary flex items-center gap-1.5" disabled={updating} onClick={() => setCancelando(true)}>
              <XCircle className="h-4 w-4" /> {reservado ? 'Cancelar y liberar la reserva' : 'Cancelar pedido'}
            </button>
          )}
        </div>
      )}

      {cancelando && (
        <div className="card space-y-3">
          <p className="text-xs uppercase text-text-muted font-semibold">Motivo de la cancelación</p>
          <textarea
            className="form-textarea"
            rows={2}
            value={motivo}
            onChange={e => setMotivo(e.target.value)}
            placeholder="Sin stock, la dirección está fuera del área de entrega..."
          />
          <p className="text-xs text-text-secondary">El paciente lo va a ver en el seguimiento de su pedido.</p>
          <div className="flex gap-3">
            <button className="btn-danger" disabled={updating || !motivo.trim()} onClick={cancelar}>
              {updating ? 'Cancelando...' : 'Confirmar cancelación'}
            </button>
            <button className="btn-secondary" disabled={updating} onClick={() => { setCancelando(false); setMotivo('') }}>
              Volver
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
