// Control de la pantalla de pago del paciente (2026-11-25).
//
// 1. "Avanzar (demo)" se le mostraba a todo paciente real en producción. Al
//    apretarlo daba error (la base no acepta payment_status 'demo'), pero se
//    veía al lado de "Confirmar y Pagar".
// 2. `payment_error` sólo salía cuando MP rechazaba la tarjeta: si el pago
//    fallaba por un error, en Customer.io no quedaba nada y no se distinguía
//    de alguien que abandonó.
//
// Correr: node --test scripts/test-pantalla-de-pago.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

const src = fs.readFileSync(new URL('../src/pages/patient/PaymentPage.jsx', import.meta.url), 'utf8')

test('la pantalla de pago no muestra el botón de demo', () => {
  assert.ok(!/Avanzar \(demo\)/.test(src), 'volvió el botón "Avanzar (demo)"')
})

test('todo catch del cobro avisa payment_error, sólo si el cobro arrancó', () => {
  const catches = [...src.matchAll(/catch \(err\) \{([\s\S]*?)\n {4}\}/g)]
    .map((m) => m[1])
    .filter((cuerpo) => cuerpo.includes('Error al procesar el pago'))
  assert.ok(catches.length >= 2, `se esperaban los 2 catch del cobro, hay ${catches.length}`)
  for (const cuerpo of catches) {
    assert.ok(cuerpo.includes('if (cobrando) avisarErrorDePago('), 'un catch del cobro no avisa payment_error (o lo avisa también antes de cobrar)')
  }
})

test('el rechazo de MP también avisa payment_error', () => {
  assert.match(src, /avisarErrorDePago\(\{ errorType: 'declined'/)
  assert.match(src, /track\(\s*'payment_error'/)
})

test('cobrando se prende justo antes de cada createPayment', () => {
  const llamadas = src.split('mpService.createPayment(').length - 1
  const prendidos = (src.match(/cobrando = true/g) || []).length
  assert.equal(prendidos, llamadas, `createPayment: ${llamadas}, cobrando = true: ${prendidos}`)
})

// Revisión previa a producción (2026-11-25, ronda 2).
import { tipoDeErrorDePago } from '../src/lib/analiticaOndemand.js'
const servicio = fs.readFileSync(new URL('../src/services/paymentsService.js', import.meta.url), 'utf8')

test('en un turno, un error con débito no se clasifica como debit_not_allowed', () => {
  assert.equal(tipoDeErrorDePago({ mensaje: 'timeout', paymentMethodId: 'debvisa', aceptaDebito: true }), 'server_error')
  assert.equal(tipoDeErrorDePago({ mensaje: 'x', paymentMethodId: 'account_money', aceptaDebito: true }), 'card_error')
  // la consulta inmediata mantiene la regla
  assert.equal(tipoDeErrorDePago({ mensaje: 'x', paymentMethodId: 'debvisa' }), 'debit_not_allowed')
  const llamadas = src.match(/tipoDeErrorDePago\(\{[^}]*\}\)/g) || []
  for (const l of llamadas) assert.ok(l.includes('aceptaDebito: true'), `tipoDeErrorDePago sin aceptaDebito en el turno: ${l}`)
})

test('payment_error nunca manda el texto libre del error', () => {
  assert.ok(!/error_message/.test(src), 'volvió error_message (texto libre) en payment_error')
})

test('el pago en proceso y el bonificado anotan el hito pago (no quedan como "no pagó")', () => {
  assert.ok((src.match(/anotarHito\('pago'\)/g) || []).length >= 2, 'falta anotarHito(\'pago\') en in_process o en bonificado')
})

test('"Llegaron al pago y no pagaron" pagina los hitos (PostgREST corta en 1000)', () => {
  assert.match(servicio, /\.range\(desdeFila/)
  assert.ok(!/\.limit\(5000\)/.test(servicio), 'volvió .limit(5000) sin paginar')
})

// 3. (2026-12-25) La tarjeta nueva se cobra en UN paso: el botón del Brick dice
//    "Pagar $X" y no hay que guardarla antes. Guardar es opcional y va después
//    (turno confirmado → /paciente/agregar-tarjeta).
const selector = fs.readFileSync(new URL('../src/components/payment/SavedCardSelector.jsx', import.meta.url), 'utf8')
const confirmado = fs.readFileSync(new URL('../src/pages/patient/BookingConfirmed.jsx', import.meta.url), 'utf8')

test('la tarjeta nueva se cobra directo, sin guardarla antes', () => {
  assert.ok(/mode="charge"/.test(selector), 'el Brick de tarjeta nueva no está en mode="charge"')
  assert.ok(!/mode=\{[^}]*'save'/.test(selector), 'volvió el modo "guardar primero" en el pago')
  assert.ok(!/Guardar esta tarjeta para la próxima compra/.test(selector), 'volvió el tilde de guardar en el pago')
  assert.ok(/Pagar \$\$\{amount/.test(selector), 'el botón de la tarjeta nueva no dice "Pagar $monto"')
})

test('sin tarjetas guardadas el formulario arranca abierto', () => {
  // Abierto sin tarjetas y cerrado con tarjetas: así la pantalla no queda en
  // "tarjeta nueva" con la lista a la vista y sin botón para pagar (2026-12-28).
  assert.ok(/setAddCardMode\(!data\?\.length\)/.test(selector))
})

test('si fallan las tarjetas guardadas, la ficha del turno se ve igual', () => {
  const ramaError = selector.slice(selector.indexOf("setLoadError('No pudimos cargar"), selector.indexOf("setLoadError('No pudimos cargar") + 400)
  assert.ok(/onTarjetasCargadas\?\.\(0\)/.test(ramaError))
})

test('guardar la tarjeta se ofrece después de pagar', () => {
  assert.ok(confirmado.includes("navigate('/paciente/agregar-tarjeta')") && confirmado.includes('Guardar una tarjeta para la próxima'))
})

// 4. (2026-12-27) Rediseño de la reserva y el pago: con tarjeta nueva el botón
//    "Pagar $X" es de la pantalla, fijo al pie, y envía el Brick con el
//    controlador (`hidePaymentButton` + `getFormData`). Y la página para la app
//    (`/paciente/pagar-tarjeta`) NO cobra: sólo devuelve el token.
const holder = fs.readFileSync(new URL('../src/components/payment/MPCardHolder.jsx', import.meta.url), 'utf8')
const pagarTarjeta = fs.readFileSync(new URL('../src/pages/patient/PagarTarjeta.jsx', import.meta.url), 'utf8')
const app = fs.readFileSync(new URL('../src/App.jsx', import.meta.url), 'utf8')
const layout = fs.readFileSync(new URL('../src/layouts/PatientMobileLayout.jsx', import.meta.url), 'utf8')

test('el Brick puede ocultar su botón y se envía con getFormData', () => {
  assert.ok(/hidePaymentButton: Boolean\(inicial\?\.botonPropio\)/.test(holder), 'falta hidePaymentButton ligado a botonPropio')
  assert.ok(/getFormData\(\)/.test(holder), 'el envío propio no pide los datos al controlador del Brick')
  assert.ok(/enviar\(\)/.test(holder), 'MPCardHolder no expone enviar() por ref')
})

test('con tarjeta nueva el botón fijo de la pantalla es el que envía', () => {
  assert.ok(/botonPropio/.test(src) && /enviarTarjetaNueva\(\)/.test(src), 'PaymentPage no envía el Brick con su propio botón')
  assert.ok(/sticky bottom-0/.test(src), 'el botón de pagar con tarjeta nueva no queda fijo al pie')
  assert.ok(/Pagar \$\{pesos\(chargeAmount\)\}/.test(src), 'el botón fijo no dice "Pagar $monto"')
  assert.ok(/enviarTarjetaNueva/.test(selector) && /botonPropio=\{botonPropio\}/.test(selector))
})

test('/paciente/pagar-tarjeta no cobra y manda sólo el token por postMessage', () => {
  assert.ok(!/createPayment|mp-payment|callEdgeFunction/.test(pagarTarjeta.replace(/\/\*[\s\S]*?\*\//g, '')), 'la página de la app cobra: debe devolver el token y nada más')
  for (const tipo of ['card-charge-token', 'card-charge-cancel', 'card-charge-error']) {
    assert.ok(pagarTarjeta.includes(`'${tipo}'`), `falta el mensaje ${tipo}`)
  }
  for (const campo of ['cardToken', 'paymentMethodId', 'payerEmail', 'payerDocType', 'payerDocNumber', 'lastFour', 'cardBrand']) {
    assert.ok(new RegExp(`${campo}:`).test(pagarTarjeta), `el mensaje no lleva ${campo}`)
  }
  assert.ok(/mode="charge"/.test(pagarTarjeta) && /window\.ReactNativeWebView\?\.postMessage/.test(pagarTarjeta))
  assert.ok(!/cardNumber|card_number/.test(pagarTarjeta), 'la página no debe tocar el número de tarjeta')
  assert.ok(/path="\/paciente\/pagar-tarjeta"/.test(app), 'falta la ruta /paciente/pagar-tarjeta')
})

test('pago y turno confirmado no muestran la barra inferior', () => {
  for (const ruta of ['/paciente/pago', '/paciente/pagar', '/paciente/turno-confirmado']) {
    assert.ok(layout.includes(`'${ruta}'`), `${ruta} muestra la barra de navegación`)
  }
})

test('agregar tarjeta embebida sigue avisando card-saved a la app', () => {
  const agregar = fs.readFileSync(new URL('../src/pages/patient/AgregarTarjeta.jsx', import.meta.url), 'utf8')
  assert.ok(agregar.includes("type: 'card-saved'") && agregar.includes("params.get('embed') === '1'"))
})

test('el Brick sólo calla la validación de campos, no la falla del token', () => {
  assert.ok(!/if \(err\?\.type === 'non_critical'\) return/.test(holder), 'se callan todos los non_critical')
  assert.ok(/non_critical' && \[[^\]]*'incomplete_fields'/.test(holder))
  assert.ok(!/\[[^\]]*'card_token_creation_failed'[^\]]*\]\.includes\(err\?\.cause\)\) return/.test(holder))
})
