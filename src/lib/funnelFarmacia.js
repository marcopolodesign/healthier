/**
 * Funnel de farmacia para el super admin (Mateo, 2026-12-19: "Hagamos un
 * funnel para el Superadmin que vea estas cosas también").
 *
 * Desde la migración 277 la farmacia ve un pedido recién cuando el paciente
 * reservó o pagó. Los carritos que nunca se pagaron (uno del 2026-12-18, por
 * ejemplo) quedan fuera de su panel: esta vista es donde se siguen viendo.
 *
 * Todo se deduce de lo que ya guarda la base, sin tablas nuevas:
 *   - medication_orders: un carrito ES una fila (pendiente / no_pagado).
 *   - payments (order_id): cada intento que llegó a Mercado Pago. Un rechazo
 *     se pisa con el reintento (mp-payment reusa la fila 'rejected'), así que
 *     hay una fila por intento exitoso o reserva, no una por cada intento.
 *
 * Lo que la base NO guarda, y por eso no hay paso para eso:
 *   - visitas a la farmacia o a un producto (antes de crear el carrito);
 *   - cuántas veces reintentó pagar (sólo queda el último rechazo);
 *   - intentos que no llegaron a Mercado Pago (faltaba receta, precio cambió…);
 *   - cuándo pasó cada estado: no hay historial, sólo updated_at. Por eso el
 *     rango de fechas se aplica a cuándo se creó el carrito.
 */

/** Estados que significan que la farmacia ya movió el pedido. */
const PREPARADO = ['en_preparacion', 'enviado', 'entregado']
const ENVIADO = ['enviado', 'entregado']

/** Pagos de MP que prueban que la tarjeta quedó reservada en algún momento. */
const PAGO_RESERVO = ['authorized', 'approved', 'refunded']

const ultimoPago = (pagos) =>
  [...(pagos ?? [])].sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))[0] ?? null

/** Hubo reserva aunque después se liberó (la fila queda 'cancelled'). */
const pagoReservo = (p) =>
  PAGO_RESERVO.includes(p.status) || !!p.authorizedAt || !!p.capturedAt ||
  !!p.authCancelledAt || p.statusDetail === 'pending_capture'

/**
 * Hasta dónde llegó un pedido. Cada hito implica los anteriores, salvo
 * `preparado`/`enviado`/`entregado`, que sólo cuentan si además se cobró: un
 * pedido que la farmacia movió sin cobrar es una anomalía, no un avance
 * (pedido #49CA12AA, 2026-12-16).
 */
export function hitosDelPedido(order, pagos = []) {
  const pagoEstado = order.paymentStatus
  const cobrado = pagoEstado === 'pagado' || pagoEstado === 'exento'
  const reservado = cobrado || pagoEstado === 'autorizado' || !!order.autorizadoAt ||
    !!order.recetaEstado || pagos.some(pagoReservo)
  const intento = reservado || pagos.length > 0
  return {
    carrito: true,
    intento,
    reservado,
    cobrado,
    preparado: cobrado && PREPARADO.includes(order.status),
    enviado: cobrado && ENVIADO.includes(order.status),
    entregado: cobrado && order.status === 'entregado',
    avanzoSinCobrar: !cobrado && PREPARADO.includes(order.status),
  }
}

/**
 * Dónde está el pedido ahora. Es una sola etiqueta por pedido: sirve para la
 * columna "Ahora" y para los motivos de caída.
 */
export function estadoActual(order, pagos = []) {
  const h = hitosDelPedido(order, pagos)
  const ultimo = ultimoPago(pagos)
  if (h.avanzoSinCobrar) return 'avanzo_sin_cobrar'
  if (order.status === 'cancelado') {
    if (order.recetaEstado === 'rechazada') return 'receta_rechazada'
    if (ultimo?.status === 'refunded') return 'devuelto'
    if (h.reservado && !h.cobrado) return 'reserva_liberada'
    return 'cancelado'
  }
  if (h.entregado) return 'entregado'
  if (h.enviado) return 'enviado'
  if (h.preparado) return 'en_preparacion'
  if (h.cobrado) return 'cobrado_espera_farmacia'
  if (order.paymentStatus === 'autorizado') {
    return order.recetaEstado === 'farmacia_confirma' ? 'reservado_farmacia_confirma' : 'reservado_espera_receta'
  }
  // Sigue siendo carrito (no_pagado). ¿Qué pasó con lo que intentó?
  if (ultimo?.status === 'refunded') return 'devuelto'
  if (h.reservado) return 'reserva_liberada'
  if (ultimo?.status === 'rejected') return 'pago_rechazado'
  if (ultimo) return 'pago_pendiente'
  return 'carrito_sin_intento'
}

export const ESTADO_ACTUAL_META = {
  carrito_sin_intento:          { label: 'Carrito, no intentó pagar',     cls: 'bg-gray-100 text-gray-600',       caida: true },
  pago_rechazado:               { label: 'Pago rechazado',                cls: 'bg-red-50 text-red-600',          caida: true },
  pago_pendiente:               { label: 'Pago en proceso',               cls: 'bg-amber-50 text-amber-700',      caida: false },
  reserva_liberada:             { label: 'Reserva liberada, no se cobró', cls: 'bg-gray-100 text-gray-600',       caida: true },
  receta_rechazada:             { label: 'Receta rechazada',              cls: 'bg-gray-100 text-gray-600',       caida: true },
  devuelto:                     { label: 'Devuelto',                      cls: 'bg-gray-100 text-gray-600',       caida: true },
  cancelado:                    { label: 'Cancelado',                     cls: 'bg-gray-100 text-gray-600',       caida: true },
  reservado_espera_receta:      { label: 'Reservado, esperando receta',   cls: 'bg-amber-50 text-amber-700',      caida: false },
  reservado_farmacia_confirma:  { label: 'Reservado, farmacia confirma',  cls: 'bg-amber-50 text-amber-700',      caida: false },
  cobrado_espera_farmacia:      { label: 'Cobrado, falta preparar',       cls: 'bg-emerald-50 text-emerald-600',  caida: false },
  en_preparacion:               { label: 'En preparación',                cls: 'bg-emerald-50 text-emerald-600',  caida: false },
  enviado:                      { label: 'Enviado',                       cls: 'bg-emerald-50 text-emerald-600',  caida: false },
  entregado:                    { label: 'Entregado',                     cls: 'bg-emerald-50 text-emerald-700',  caida: false },
  avanzo_sin_cobrar:            { label: 'La farmacia lo movió sin cobrar', cls: 'bg-red-50 text-red-600',        caida: false },
}

/** Los pasos del funnel, en orden. `hito` es la clave de hitosDelPedido. */
export const PASOS_FUNNEL = [
  { hito: 'carrito',   label: 'Armaron carrito',      ayuda: 'Agregaron al menos un producto.' },
  { hito: 'intento',   label: 'Intentaron pagar',     ayuda: 'El pago llegó a Mercado Pago, aprobado o no.' },
  { hito: 'reservado', label: 'Reservaron o pagaron', ayuda: 'La tarjeta quedó reservada o cobrada. Desde acá la farmacia lo ve.' },
  { hito: 'cobrado',   label: 'Cobrados',             ayuda: 'Pagado o bonificado.' },
  { hito: 'preparado', label: 'En preparación',       ayuda: 'Cobrado y la farmacia empezó a prepararlo.' },
  { hito: 'enviado',   label: 'Enviados',             ayuda: 'Salió para la dirección del paciente.' },
  { hito: 'entregado', label: 'Entregados',           ayuda: 'Llegó a destino.' },
]

/**
 * Arma las filas y los conteos.
 * @param orders  pedidos en camelCase (medicationOrdersService.listForPharmacy)
 * @param pagos   filas de payments en camelCase, con orderId
 */
export function construirFunnel(orders, pagos) {
  const pagosPorPedido = new Map()
  for (const p of pagos ?? []) {
    if (!p.orderId) continue
    if (!pagosPorPedido.has(p.orderId)) pagosPorPedido.set(p.orderId, [])
    pagosPorPedido.get(p.orderId).push(p)
  }

  const filas = (orders ?? []).map(o => {
    const susPagos = pagosPorPedido.get(o.id) ?? []
    return {
      order: o,
      pagos: susPagos,
      ultimoPago: ultimoPago(susPagos),
      hitos: hitosDelPedido(o, susPagos),
      estado: estadoActual(o, susPagos),
    }
  })

  const pasos = PASOS_FUNNEL.map((paso, i) => {
    const llegaron = filas.filter(f => f.hitos[paso.hito])
    const anterior = i === 0 ? filas.length : filas.filter(f => f.hitos[PASOS_FUNNEL[i - 1].hito]).length
    return {
      ...paso,
      cantidad: llegaron.length,
      monto: llegaron.reduce((s, f) => s + Number(f.order.total || 0), 0),
      delTotal: filas.length ? llegaron.length / filas.length : 0,
      delAnterior: anterior ? llegaron.length / anterior : 0,
    }
  })

  const porEstado = {}
  for (const f of filas) porEstado[f.estado] = (porEstado[f.estado] || 0) + 1

  return { filas, pasos, porEstado }
}
