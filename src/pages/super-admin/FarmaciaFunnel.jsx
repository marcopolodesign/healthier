import { useState, useEffect, useMemo } from 'react'
import { Link } from 'react-router-dom'
import { Funnel, ShoppingCart, WarningCircle, Info } from '@phosphor-icons/react'
import { medicationOrdersService } from '../../services/medicationOrdersService'
import { toast } from '../../components/Toast'
import { formatARS } from '../../lib/format'
import { etiquetaDeCobro } from '../../lib/pharmacyOrders'
import { construirFunnel, PASOS_FUNNEL, ESTADO_ACTUAL_META } from '../../lib/funnelFarmacia'
import IncluirPruebaToggle from '../../components/super-admin/IncluirPruebaToggle'
import WhatsAppButton from '../../components/super-admin/WhatsAppButton'
import { useIncluirPrueba } from '../../hooks/useIncluirPrueba'

/**
 * Funnel de farmacia — Mateo, 2026-12-19: "Hagamos un funnel para el
 * Superadmin que vea estas cosas también", después de que un carrito sin
 * intento de pago apareció como pedido en el panel de la farmacia.
 *
 * Desde la migración 277 la farmacia no ve carritos ni intentos rechazados.
 * Acá sí: cada pedido, hasta dónde llegó y dónde está ahora. La lógica está en
 * `lib/funnelFarmacia.js` (y ahí también lo que la base no registra).
 */

const DIA_MS = 86400000

const RANGOS = [
  { id: '7',    label: '7 días',  dias: 7 },
  { id: '30',   label: '30 días', dias: 30 },
  { id: '90',   label: '90 días', dias: 90 },
  { id: 'todo', label: 'Todo',    dias: null },
]

const fechaHora = ts => new Date(ts).toLocaleString('es-AR', {
  day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit',
  timeZone: 'America/Argentina/Buenos_Aires',
})

const pct = n => `${Math.round(n * 100)}%`

function haceCuanto(ts) {
  const dias = Math.floor((Date.now() - new Date(ts)) / DIA_MS)
  if (dias <= 0) return 'hoy'
  if (dias === 1) return 'ayer'
  return `hace ${dias} días`
}

function EstadoBadge({ estado }) {
  const meta = ESTADO_ACTUAL_META[estado]
  return (
    <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-medium whitespace-nowrap ${meta.cls}`}>
      {meta.label}
    </span>
  )
}

export default function SuperAdminFarmaciaFunnel() {
  const [orders, setOrders] = useState([])
  const [pagos, setPagos] = useState([])
  const [loading, setLoading] = useState(true)
  const [rango, setRango] = useState('30')
  // Filtro de la tabla: { tipo: 'paso', hito } = se quedaron en ese paso;
  // { tipo: 'estado', estado } = dónde están ahora.
  const [filtro, setFiltro] = useState(null)
  const [incluirPrueba] = useIncluirPrueba()

  useEffect(() => {
    let vigente = true
    setLoading(true)
    medicationOrdersService.listForPharmacy({ incluirPrueba })
      .then(async ords => {
        const pgs = await medicationOrdersService.listPagosDePedidos(ords.map(o => o.id))
        if (!vigente) return
        setOrders(ords)
        setPagos(pgs)
      })
      .catch(() => toast.error('No se pudo cargar el funnel de farmacia'))
      .finally(() => { if (vigente) setLoading(false) })
    return () => { vigente = false }
  }, [incluirPrueba])

  // El rango es sobre cuándo se armó el carrito: la base no guarda cuándo
  // cambió cada estado (ver lib/funnelFarmacia.js).
  const enRango = useMemo(() => {
    const dias = RANGOS.find(r => r.id === rango)?.dias
    if (!dias) return orders
    const desde = Date.now() - dias * DIA_MS
    return orders.filter(o => new Date(o.createdAt).getTime() >= desde)
  }, [orders, rango])

  const { filas, pasos, porEstado } = useMemo(() => construirFunnel(enRango, pagos), [enRango, pagos])

  const filasFiltradas = useMemo(() => {
    if (!filtro) return filas
    if (filtro.tipo === 'estado') return filas.filter(f => f.estado === filtro.estado)
    // "Se quedaron en este paso": llegaron y no pasaron al siguiente.
    const i = PASOS_FUNNEL.findIndex(p => p.hito === filtro.hito)
    const siguiente = PASOS_FUNNEL[i + 1]?.hito
    return filas.filter(f => f.hitos[filtro.hito] && (!siguiente || !f.hitos[siguiente]))
  }, [filas, filtro])

  const sinCobrarMovidos = porEstado.avanzo_sin_cobrar || 0
  const estadosConPedidos = Object.keys(ESTADO_ACTUAL_META).filter(e => porEstado[e])

  const tituloTabla = !filtro
    ? 'Todos los pedidos'
    : filtro.tipo === 'estado'
      ? `Ahora: ${ESTADO_ACTUAL_META[filtro.estado].label}`
      : `Se quedaron en: ${PASOS_FUNNEL.find(p => p.hito === filtro.hito).label}`

  const alternar = (nuevo) => setFiltro(prev =>
    prev && prev.tipo === nuevo.tipo && (prev.hito ?? prev.estado) === (nuevo.hito ?? nuevo.estado) ? null : nuevo)

  return (
    <div className="space-y-6 animate-fade-in">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-text-primary">Funnel de farmacia</h1>
          <p className="text-text-secondary mt-1">Del carrito a la entrega, con los carritos que la farmacia ya no ve</p>
          <div className="flex items-center gap-4 flex-wrap mt-3">
            <IncluirPruebaToggle />
            <Link to="/super-admin/farmacia" className="text-xs font-medium text-brand hover:underline">Ir a pedidos y recetas →</Link>
          </div>
        </div>
        <Funnel size={32} className="text-brand mt-1 shrink-0" weight="duotone" />
      </div>

      <div className="flex gap-2 flex-wrap">
        {RANGOS.map(r => (
          <button
            key={r.id}
            type="button"
            onClick={() => { setRango(r.id); setFiltro(null) }}
            className={`text-xs font-medium px-3 py-1.5 rounded-full transition-colors ${
              rango === r.id ? 'bg-brand text-white' : 'bg-bg-secondary text-text-secondary hover:bg-bg-surface-hover'
            }`}
          >
            {r.label}
          </button>
        ))}
        <span className="text-xs text-text-muted self-center ml-1">según cuándo se armó el carrito</span>
      </div>

      {loading ? (
        <div className="space-y-3">{[1, 2, 3].map(i => <div key={i} className="h-16 bg-bg-surface rounded-lg animate-pulse" />)}</div>
      ) : (
        <>
          {sinCobrarMovidos > 0 && (
            <button
              type="button"
              onClick={() => alternar({ tipo: 'estado', estado: 'avanzo_sin_cobrar' })}
              className="w-full text-left bg-red-50 border border-red-100 rounded-xl p-4 flex items-start gap-3 hover:bg-red-100/60 transition-colors"
            >
              <WarningCircle size={20} className="text-red-600 shrink-0 mt-0.5" weight="fill" />
              <p className="text-sm text-red-800">
                {sinCobrarMovidos === 1 ? 'Hay 1 pedido que la farmacia movió' : `Hay ${sinCobrarMovidos} pedidos que la farmacia movió`} sin
                que se cobrara. Desde el 19/12 la base ya no lo permite; estos son de antes. Tocá para verlos.
              </p>
            </button>
          )}

          <div className="card space-y-3">
            <div className="flex items-center justify-between">
              <p className="text-xs font-medium text-text-muted uppercase">Hasta dónde llegaron</p>
              {filtro && (
                <button type="button" onClick={() => setFiltro(null)} className="text-xs font-medium text-brand hover:underline">
                  Ver todos
                </button>
              )}
            </div>
            {filas.length === 0 ? (
              <div className="text-center py-10">
                <ShoppingCart className="h-10 w-10 text-text-muted mx-auto mb-2" />
                <p className="text-sm text-text-secondary">No se armó ningún carrito en este rango</p>
              </div>
            ) : (
              <div className="space-y-1.5">
                {pasos.map((p, i) => {
                  const activo = filtro?.tipo === 'paso' && filtro.hito === p.hito
                  return (
                    <button
                      key={p.hito}
                      type="button"
                      title={`${p.ayuda} Tocá para ver los que se quedaron en este paso.`}
                      onClick={() => alternar({ tipo: 'paso', hito: p.hito })}
                      className={`w-full grid grid-cols-[minmax(0,10rem)_1fr_auto] sm:grid-cols-[12rem_1fr_9rem] items-center gap-3 rounded-lg px-2 py-2 text-left transition-colors ${
                        activo ? 'bg-brand-muted ring-1 ring-brand' : 'hover:bg-bg-secondary'
                      }`}
                    >
                      <span className="text-sm text-text-primary truncate">{p.label}</span>
                      <span className="h-6 rounded-md bg-bg-secondary overflow-hidden">
                        <span
                          className="block h-full rounded-md bg-brand/80"
                          style={{ width: `${Math.max(p.delTotal * 100, p.cantidad ? 2 : 0)}%` }}
                        />
                      </span>
                      <span className="text-right">
                        <span className="text-sm font-bold text-text-primary tabular-nums">{p.cantidad}</span>
                        <span className="text-xs text-text-muted ml-1.5 tabular-nums">
                          {i === 0 ? formatARS(p.monto) : `${pct(p.delAnterior)} del paso anterior`}
                        </span>
                      </span>
                    </button>
                  )
                })}
              </div>
            )}
          </div>

          {estadosConPedidos.length > 0 && (
            <div className="card space-y-3">
              <p className="text-xs font-medium text-text-muted uppercase">Dónde están ahora</p>
              <div className="flex gap-2 flex-wrap">
                {estadosConPedidos.map(e => {
                  const activo = filtro?.tipo === 'estado' && filtro.estado === e
                  return (
                    <button
                      key={e}
                      type="button"
                      onClick={() => alternar({ tipo: 'estado', estado: e })}
                      className={`inline-flex items-center gap-1.5 text-xs font-medium px-2.5 py-1 rounded-full transition-shadow ${ESTADO_ACTUAL_META[e].cls} ${activo ? 'ring-1 ring-brand' : ''}`}
                    >
                      {ESTADO_ACTUAL_META[e].label}
                      <span className="font-bold tabular-nums">{porEstado[e]}</span>
                    </button>
                  )
                })}
              </div>
            </div>
          )}

          <div className="card p-0 overflow-x-auto">
            <div className="px-4 pt-4 pb-2 flex items-center justify-between">
              <p className="font-semibold text-text-primary">{tituloTabla}</p>
              <p className="text-xs text-text-muted">{filasFiltradas.length}</p>
            </div>
            {filasFiltradas.length === 0 ? (
              <p className="text-sm text-text-secondary text-center py-10">Nada para mostrar con este filtro</p>
            ) : (
              <table className="w-full text-sm">
                <thead>
                  <tr>
                    <th className="table-header">Pedido</th>
                    <th className="table-header">Paciente</th>
                    <th className="table-header hidden md:table-cell">Productos</th>
                    <th className="table-header hidden sm:table-cell">Total</th>
                    <th className="table-header">Ahora</th>
                    <th className="table-header hidden lg:table-cell">Último pago</th>
                    <th className="table-header hidden sm:table-cell">Carrito</th>
                  </tr>
                </thead>
                <tbody>
                  {filasFiltradas.map(({ order: o, ultimoPago, estado }) => {
                    const items = o.items ?? []
                    const unidades = items.reduce((s, it) => s + Number(it.quantity || 0), 0)
                    return (
                      <tr key={o.id} className="table-row">
                        <td className="table-cell font-mono text-xs text-text-secondary">#{o.id.slice(0, 8).toUpperCase()}</td>
                        <td className="table-cell">
                          <div className="flex items-center gap-1">
                            <span className="text-text-primary">{o.patient?.fullName || '—'}</span>
                            <WhatsAppButton phone={o.patient?.phone} />
                          </div>
                        </td>
                        <td className="table-cell hidden md:table-cell text-text-secondary">
                          <span title={items.map(it => `${it.quantity}× ${it.medicationName}`).join('\n')}>
                            {items[0]?.medicationName ?? '—'}
                            {items.length > 1 && <span className="text-text-muted"> y {items.length - 1} más</span>}
                          </span>
                          {unidades > 0 && <p className="text-xs text-text-muted">{unidades} {unidades === 1 ? 'unidad' : 'unidades'}</p>}
                        </td>
                        <td className="table-cell hidden sm:table-cell tabular-nums">{formatARS(o.total)}</td>
                        <td className="table-cell"><EstadoBadge estado={estado} /></td>
                        <td className="table-cell hidden lg:table-cell text-text-secondary">
                          {ultimoPago ? (
                            <>
                              <p>{etiquetaDeCobro(ultimoPago.status)}</p>
                              {ultimoPago.status === 'rejected' && ultimoPago.statusDetail && (
                                <p className="text-xs text-text-muted">{ultimoPago.statusDetail}</p>
                              )}
                              <p className="text-xs text-text-muted">{fechaHora(ultimoPago.createdAt)}</p>
                            </>
                          ) : <span className="text-text-tertiary">Sin intento</span>}
                        </td>
                        <td className="table-cell hidden sm:table-cell text-text-secondary">
                          <p>{fechaHora(o.createdAt)}</p>
                          <p className="text-xs text-text-muted">{haceCuanto(o.createdAt)}</p>
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            )}
          </div>

          <div className="flex items-start gap-2 text-xs text-text-muted">
            <Info size={14} className="shrink-0 mt-0.5" />
            <p>
              No se registran visitas a la farmacia antes de armar el carrito, cuántas veces reintentó pagar (queda el último
              rechazo), los intentos que no llegaron a Mercado Pago, ni cuándo cambió cada estado.
            </p>
          </div>
        </>
      )}
    </div>
  )
}
