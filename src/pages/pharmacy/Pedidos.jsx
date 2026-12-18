import { useState, useEffect } from 'react'
import { useNavigate } from 'react-router-dom'
import { Package, MapPin } from '@phosphor-icons/react'
import { medicationOrdersService } from '../../services/medicationOrdersService'
import { toast } from '../../components/Toast'
import RecetasPorAutorizar from '../../components/pharmacy/RecetasPorAutorizar'
import { formatARS, formatDate } from '../../lib/format'
import { STATUS_LABEL, NEXT_STATUS, sePuedeDespachar, etiquetaDePago, claseDePago, faseDeReceta, FASE_RECETA_LABEL, FASE_RECETA_CLASS } from '../../lib/pharmacyOrders'

const STATUS_BADGE = {
  pendiente:       'bg-amber-50 text-amber-600',
  en_preparacion:  'bg-sky-50 text-sky-600',
  enviado:         'bg-brand-tertiary/10 text-brand-tertiary',
  entregado:       'bg-emerald-50 text-emerald-600',
  cancelado:       'bg-gray-100 text-gray-500',
}

export default function PharmacyOrders({ profile }) {
  const navigate = useNavigate()
  const [orders, setOrders] = useState([])
  const [loading, setLoading] = useState(true)
  const [statusFilter, setStatusFilter] = useState('')
  const [paymentFilter, setPaymentFilter] = useState('')
  const [updatingId, setUpdatingId] = useState(null)

  const canEdit = profile?.role === 'pharmacy_admin' || profile?.role === 'pharmacy_operator'

  const load = () => {
    setLoading(true)
    medicationOrdersService
      .listForPharmacy({ status: statusFilter || undefined, paymentStatus: paymentFilter || undefined, sinCarritos: true })
      .then(setOrders)
      .catch(() => toast.error('Error al cargar pedidos'))
      .finally(() => setLoading(false))
  }

  useEffect(() => { load() }, [statusFilter, paymentFilter]) // eslint-disable-line react-hooks/exhaustive-deps

  const advance = async (order, e) => {
    e.stopPropagation()
    const next = NEXT_STATUS[order.status]
    if (!next) return
    setUpdatingId(order.id)
    try {
      await medicationOrdersService.updateStatus(order.id, next)
      toast.success('Estado actualizado')
      setOrders(prev => prev.map(o => o.id === order.id ? { ...o, status: next } : o))
    } catch {
      toast.error('Error al actualizar el estado')
    } finally {
      setUpdatingId(null)
    }
  }

  return (
    <div className="space-y-6 animate-fade-in">
      <div>
        <h1 className="text-2xl font-bold text-text-primary">Pedidos</h1>
        <p className="text-text-secondary mt-1">{orders.length} pedido{orders.length !== 1 ? 's' : ''}</p>
      </div>

      {/* Migración 223: recetas emitidas que la obra social todavía no
          autorizó. Las autoriza la farmacia; el paciente no puede comprarlas antes. */}
      <RecetasPorAutorizar puedeAutorizar={canEdit} />

      <div className="flex gap-3">
        <select className="form-select" value={statusFilter} onChange={e => setStatusFilter(e.target.value)}>
          <option value="">Todos los estados</option>
          {Object.keys(STATUS_LABEL).map(s => <option key={s} value={s}>{STATUS_LABEL[s]}</option>)}
        </select>
        <select className="form-select" value={paymentFilter} onChange={e => setPaymentFilter(e.target.value)}>
          <option value="">Todos los pagos</option>
          <option value="autorizado">Reservado (esperando receta)</option>
          <option value="pagado">Pagado</option>
          <option value="exento">Bonificado</option>
        </select>
      </div>

      <div className="card p-0 overflow-hidden">
        {loading ? (
          <div className="p-6 space-y-3">{[1, 2, 3].map(i => <div key={i} className="h-16 bg-bg-surface rounded-lg animate-pulse" />)}</div>
        ) : orders.length === 0 ? (
          <div className="text-center py-16">
            <Package className="h-12 w-12 text-text-muted mx-auto mb-3" />
            <p className="text-text-secondary">No hay pedidos todavía</p>
          </div>
        ) : (
          <div className="overflow-x-auto">
          <table className="w-full">
            <thead>
              <tr>
                <th className="table-header">Pedido</th>
                <th className="table-header">Paciente</th>
                <th className="table-header hidden md:table-cell">Dirección</th>
                <th className="table-header">Estado</th>
                <th className="table-header">Pago</th>
                <th className="table-header hidden sm:table-cell">Total</th>
                {canEdit && <th className="table-header">Acción</th>}
              </tr>
            </thead>
            <tbody>
              {orders.map(o => { const fase = faseDeReceta(o); return (
                <tr key={o.id} className="table-row cursor-pointer" onClick={() => navigate(`/farmacia/pedidos/${o.id}`)}>
                  <td className="table-cell font-mono text-xs text-text-secondary">#{o.id.slice(0, 8)}</td>
                  <td className="table-cell">
                    <p className="font-medium text-text-primary text-sm">{o.patient?.fullName || '—'}</p>
                    <p className="text-xs text-text-secondary">{o.patient?.email}</p>
                  </td>
                  <td className="table-cell max-md:hidden text-text-secondary text-sm">
                    <span className="flex items-center gap-1"><MapPin className="h-3.5 w-3.5 shrink-0" />{o.deliveryAddress || '—'}</span>
                  </td>
                  <td className="table-cell">
                    {fase && fase !== 'cobrado' ? (
                      <span className={`text-[10px] font-semibold uppercase px-1.5 py-0.5 rounded-full ${FASE_RECETA_CLASS[fase]}`}>
                        {FASE_RECETA_LABEL[fase]}
                      </span>
                    ) : (
                      <span className={`text-[10px] font-semibold uppercase px-1.5 py-0.5 rounded-full ${STATUS_BADGE[o.status]}`}>
                        {STATUS_LABEL[o.status]}
                      </span>
                    )}
                  </td>
                  <td className="table-cell">
                    <span className={`text-[10px] font-semibold uppercase px-1.5 py-0.5 rounded-full ${claseDePago(o.paymentStatus)}`}>
                      {etiquetaDePago(o.paymentStatus)}
                    </span>
                  </td>
                  <td className="table-cell max-sm:hidden text-text-secondary">{formatARS(o.total)}</td>
                  {canEdit && (
                    <td className="table-cell">
                      {/* Entregar necesita el código del paciente (migración
                          155) y eso no entra en una celda: se hace en el
                          detalle. La base lo rechaza igual, así que sin esto el
                          botón sólo daría un error. */}
                      {/* Reservado (254): no se prepara hasta que la receta
                          esté resuelta y cobrada. La subida la revisa la
                          farmacia en el detalle; la del médico, se espera. */}
                      {o.paymentStatus === 'autorizado' ? (
                        (fase === 'farmacia_revisando' || fase === 'farmacia_confirma') ? (
                          <button
                            className="btn-secondary text-xs px-2.5 py-1.5"
                            onClick={e => { e.stopPropagation(); navigate(`/farmacia/pedidos/${o.id}`) }}
                          >
                            Revisar receta
                          </button>
                        ) : <span className="text-xs text-text-tertiary">Esperando receta</span>
                      ) : o.status === 'enviado' && sePuedeDespachar(o) ? (
                        <button
                          className="btn-secondary text-xs px-2.5 py-1.5"
                          onClick={e => { e.stopPropagation(); navigate(`/farmacia/pedidos/${o.id}`) }}
                        >
                          Entregar con código
                        </button>
                      ) : NEXT_STATUS[o.status] && sePuedeDespachar(o) && (
                        <button
                          className="btn-secondary text-xs px-2.5 py-1.5"
                          disabled={updatingId === o.id}
                          onClick={e => advance(o, e)}
                        >
                          {updatingId === o.id ? '...' : `Marcar ${STATUS_LABEL[NEXT_STATUS[o.status]].toLowerCase()}`}
                        </button>
                      )}
                    </td>
                  )}
                </tr>
              )})}
            </tbody>
          </table>
          </div>
        )}
      </div>
    </div>
  )
}
