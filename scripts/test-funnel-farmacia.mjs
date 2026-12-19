// Funnel de farmacia del super admin (src/lib/funnelFarmacia.js).
// Casos sacados de producción el 2026-12-19.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { construirFunnel, estadoActual, hitosDelPedido } from '../src/lib/funnelFarmacia.js'

const pedido = (o) => ({ id: o.id ?? 'x', status: 'pendiente', paymentStatus: 'no_pagado', total: 1000, createdAt: '2026-12-18T21:02:06Z', ...o })

test('carrito sin intento de pago', () => {
  const o = pedido({ id: 'carrito' })
  assert.equal(estadoActual(o, []), 'carrito_sin_intento')
  assert.equal(hitosDelPedido(o, []).intento, false)
})

test('reserva liberada y después movido sin cobrar (49CA12AA)', () => {
  const o = pedido({ id: '49ca', status: 'enviado' })
  const pagos = [{ orderId: '49ca', status: 'cancelled', statusDetail: 'pending_capture', authCancelledAt: '2026-12-14T16:15:01Z', createdAt: '2026-12-09T16:11:00Z' }]
  const h = hitosDelPedido(o, pagos)
  assert.equal(h.reservado, true)
  assert.equal(h.cobrado, false)
  assert.equal(h.enviado, false)
  assert.equal(estadoActual(o, pagos), 'avanzo_sin_cobrar')
})

test('bonificado y entregado llega hasta el final', () => {
  const o = pedido({ status: 'entregado', paymentStatus: 'exento' })
  assert.equal(estadoActual(o, []), 'entregado')
  assert.ok(Object.entries(hitosDelPedido(o, [])).every(([k, v]) => k === 'avanzoSinCobrar' ? !v : v))
})

test('pago rechazado sigue siendo carrito', () => {
  const pagos = [{ orderId: 'x', status: 'rejected', statusDetail: 'cc_rejected_other_reason', createdAt: '2026-12-18T22:00:00Z' }]
  const o = pedido({})
  assert.equal(estadoActual(o, pagos), 'pago_rechazado')
  assert.equal(hitosDelPedido(o, pagos).intento, true)
  assert.equal(hitosDelPedido(o, pagos).reservado, false)
})

test('reservado esperando receta', () => {
  const o = pedido({ paymentStatus: 'autorizado', recetaEstado: 'pendiente' })
  assert.equal(estadoActual(o, [{ orderId: 'x', status: 'authorized', createdAt: '2026-12-18T22:00:00Z' }]), 'reservado_espera_receta')
})

test('conteos y porcentajes del funnel', () => {
  const orders = [
    pedido({ id: 'a' }),
    pedido({ id: 'b' }),
    pedido({ id: 'c', status: 'entregado', paymentStatus: 'pagado' }),
    pedido({ id: 'd', status: 'enviado' }),
  ]
  const pagos = [
    { orderId: 'b', status: 'rejected', createdAt: '2026-12-18T22:00:00Z' },
    { orderId: 'c', status: 'approved', createdAt: '2026-12-18T22:00:00Z' },
    { orderId: 'd', status: 'cancelled', authCancelledAt: '2026-12-18T22:00:00Z', createdAt: '2026-12-18T22:00:00Z' },
  ]
  const { pasos, porEstado } = construirFunnel(orders, pagos)
  const n = Object.fromEntries(pasos.map(p => [p.hito, p.cantidad]))
  assert.deepEqual(n, { carrito: 4, intento: 3, reservado: 2, cobrado: 1, preparado: 1, enviado: 1, entregado: 1 })
  assert.equal(pasos[1].delAnterior, 0.75)
  assert.deepEqual(porEstado, { carrito_sin_intento: 1, pago_rechazado: 1, entregado: 1, avanzo_sin_cobrar: 1 })
})
