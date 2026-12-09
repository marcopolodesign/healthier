/**
 * mp-payment — Charge a consultation (MP split payment + Healthy Credits)
 *
 * POST body: {
 *   consultationId: string,
 *   cardToken?: string,        // single-use MP card token — required if chargedAmount > 0
 *   paymentMethodId?: string,  // MP brand id ('visa' | 'master' | ...) — required with cardToken
 *   payerEmail?: string,       // required with cardToken
 *   savedCardId?: string,      // payment_methods.id — de acá sale el `payer.id`
 *                              // (customer de MP) que el cobro de una tarjeta
 *                              // guardada necesita sí o sí. NO es informativo.
 *   useCredits?: boolean,
 *   description?: string,
 *   authorizeOnly?: boolean,   // on-demand pre-authorization (SECCIÓN C1, 2026-07-27) —
 *                              // capture:false, credit-card only, no Healthy Credits.
 * }
 *
 * The server derives amount, professional, fees — NEVER trusts amount/professionalId
 * from the client. See SECCIÓN C2 of the MP split-payments spec.
 *
 * On-demand pre-authorization (authorizeOnly=true): reserves the amount on the
 * patient's credit card (MP `capture: false`) instead of charging it immediately.
 * `binary_mode` is intentionally omitted — it is incompatible with two-step
 * authorization. The reservation is later captured (mp-capture action=capture)
 * when the consultation completes, or released (mp-capture action=cancel-auth)
 * on abandonment/timeout — see SECCIÓN C2.
 */

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'
import { puedeActuarComo } from '../_shared/familia.ts'
import { ensureFreshMpToken, PAYMENT_REFRESH_MARGIN_MS } from '../_shared/mpRefresh.ts'
import { ensureFreshPharmacyMpToken } from '../_shared/pharmacyMpRefresh.ts'
import { ensureFreshEmergencyMpToken } from '../_shared/emergencyMpRefresh.ts'
import { emergenciaBonificadaEnServidor } from '../_shared/bonificar.ts'

/** Tope de espera de cada llamada a Mercado Pago en el cobro de una consulta. */
const MP_TIMEOUT_MS = 45_000

/** Cliente de servicio para soltar el cobro en el `finally` (fuera del try). */
const serviceSupabaseParaSoltar = () => createClient(
  Deno.env.get('SUPABASE_URL')!,
  Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
)

const MP_API_BASE = 'https://api.mercadopago.com/v1'

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}

interface PaymentBody {
  consultationId?: string
  orderId?: string
  /** Emergencia: preautorización de monto fijo, SIEMPRE capture:false. */
  emergencyId?: string
  cardToken?: string
  paymentMethodId?: string
  payerEmail?: string
  savedCardId?: string
  useCredits?: boolean
  description?: string
  authorizeOnly?: boolean
  /** DNI del pagador tal como lo tipeó en el Brick (tarjeta nueva). */
  payerDocType?: string
  payerDocNumber?: string
  /** window.MP_DEVICE_SESSION_ID — lo genera el SDK de MP en el browser. */
  deviceId?: string
  /** Sólo con la service key: el paciente en cuyo nombre se cobra (ondemand-despacho). */
  actuarComo?: string
  /**
   * S.O.S. bonificado (Mateo, 2026-10-22): el interruptor de la allowlist.
   * Lo decide el servidor con el mail del JWT; para otra cuenta se ignora.
   */
  bonificar?: boolean
  /** El interruptor apagado (ver `exentoEnServidor`). */
  cobrar?: boolean
}

interface PlatformSettings {
  commission_rate: number
  mp_fee_estimate_rate: number
}

interface MpAccountRow {
  professional_id: string
  mp_user_id: string
  access_token: string
  refresh_token: string | null
  expires_at: string | null
  active: boolean
}

function round2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100
}

async function sha256Hex(input: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input))
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, '0')).join('')
}

/**
 * Pagar un turno agendado es lo que lo confirma.
 *
 * `consultations.status` y `consultations.payment_status` son columnas
 * distintas y hasta acá el pago sólo movía la segunda: el turno se cobraba bien
 * y le seguía apareciendo "Pendiente" al profesional, porque el badge de la
 * agenda lee `status`. Confirmar quedaba como un click manual que nadie sabía
 * que hacía falta.
 *
 * Sólo se toca cuando está en `pending`, que es el estado con el que nace un
 * turno pago en PaymentPage. Un turno ya `in_progress` / `completed` /
 * `cancelled` no se pisa — el webhook de MP puede llegar tarde o repetido, y en
 * on-demand la fila nace `confirmed` mucho antes del cobro.
 */
function confirmedPatch(currentStatus: string | null | undefined): Record<string, unknown> {
  return currentStatus === 'pending' ? { status: 'confirmed' } : {}
}

/** Maps an MP payment status to the `payments`/`consultations` vocabulary. */
function mapMpStatus(mpStatus: string): { paymentsStatus: 'pending' | 'authorized' | 'approved' | 'rejected'; consultationStatus: 'in_process' | 'paid' | 'rejected' | 'pending_payment' } {
  if (mpStatus === 'approved') return { paymentsStatus: 'approved', consultationStatus: 'paid' }
  // On-demand pre-authorization (authorizeOnly): reserved on the card, not captured yet.
  if (mpStatus === 'authorized') return { paymentsStatus: 'authorized', consultationStatus: 'in_process' }
  if (mpStatus === 'rejected' || mpStatus === 'cancelled') return { paymentsStatus: 'rejected', consultationStatus: 'rejected' }
  /*
   * in_process, pending, in_mediation, etc. — MP TODAVÍA NO DIJO QUE SÍ.
   *
   * Esto mapeaba a `in_process`, el mismo valor que usa una pre-autorización ya
   * aprobada, así que la consulta quedaba indistinguible de una pagada. Pasó de
   * verdad el 2026-07-31: MP contestó `pending / pending_review_manual`, después
   * resolvió `rejected / cc_rejected_high_risk`, y el paciente se quedó con una
   * consulta confirmada y con acceso a la videollamada sin haber pagado nada.
   *
   * `pending_payment` es el estado con el que la consulta ya nace y es el que
   * habilita reintentar el cobro (ver el chequeo de "is not payable"), así que
   * "en revisión" vuelve a ser lo que es: todavía no está paga.
   */
  return { paymentsStatus: 'pending', consultationStatus: 'pending_payment' }
}

Deno.serve(async (req) => {
  // Descuento de socio comercial (migración 252) reservado para este cobro y
  // todavía sin cerrar. Si el handler sale por cualquier camino sin cerrarlo
  // (validación, MP caído, excepción), el `finally` lo libera: una reserva
  // colgada le bloquearía el beneficio al paciente.
  let reservaSinCerrar: string | null = null
  // Turno cuyo cobro está "tomado" por esta llamada (migración 264): se suelta
  // en el `finally`, pase lo que pase.
  let cobroTomado: string | null = null
  let tokenDeCobro: string | null = null
  // Si Mercado Pago no contestó el cobro (timeout / red), la toma NO se suelta:
  // no sabemos si cobró, y otro intento en ese rato podría cobrar dos veces.
  // Vence sola a los 10 minutos (migración 265), más que el límite de la función.
  let soltarCobroAlFinal = true
  let liberarReserva: (() => Promise<void>) | null = null

  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders })
  }

  try {
    // --- Auth: verify caller is a logged-in Supabase user ---
    const authHeader = req.headers.get('Authorization')
    if (!authHeader) {
      return new Response(
        JSON.stringify({ data: null, error: 'Unauthorized' }),
        { status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }

    // --- Parse body ---
    const body: PaymentBody = await req.json()

    /*
     * Cobro en nombre del paciente — SÓLO con la service key (migración 191).
     *
     * En la Teleclínica por despacho el paciente deja el token de su tarjeta al
     * tocar "Pagar", pero la pre-autorización recién se puede crear cuando un
     * profesional acepta: el que dispara el cobro es `ondemand-despacho`, del
     * lado del servidor, no el paciente. Todo lo demás de este archivo (dueño de
     * la tarjeta, familiar, split, monto desde la base) se sigue validando igual
     * contra `actuarComo`, que pasa a ser "el usuario logueado".
     */
    let user: { id: string; email?: string | null } | null = null
    const esServicio = authHeader === `Bearer ${Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')}`
    if (esServicio && body.actuarComo) {
      user = { id: body.actuarComo }
    } else {
      const supabase = createClient(
        Deno.env.get('SUPABASE_URL')!,
        Deno.env.get('SUPABASE_ANON_KEY')!,
        { global: { headers: { Authorization: authHeader } } }
      )
      const { data: { user: logueado } } = await supabase.auth.getUser()
      user = logueado
    }
    if (!user) {
      return new Response(
        JSON.stringify({ data: null, error: 'Unauthorized' }),
        { status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }

    const { consultationId, orderId, emergencyId, cardToken, paymentMethodId, payerEmail, savedCardId, useCredits, description, authorizeOnly, payerDocType, payerDocNumber, deviceId } = body

    // --- Emergencia: PREAUTORIZACIÓN de monto fijo ------------------------
    // Reunión del 2026-09-11 (Nacho + Macarena): el paciente preautoriza un
    // importe predeterminado ANTES de contestar el triage, y recién con eso
    // pagado la solicitud entra a la cola de la entidad que despacha.
    //
    // Tres diferencias con los otros dos caminos, todas a propósito:
    //   · `capture: false` SIEMPRE, no es opcional. Se reserva en la tarjeta y
    //     se captura (o se libera) cuando el traslado termina. Cobrarle de una
    //     a alguien que está pidiendo una ambulancia y después devolverle es
    //     peor que reservar.
    //   · Cobra la PLATAFORMA, no la entidad. La entidad todavía no tiene una
    //     cuenta de Mercado Pago vinculada; el reparto con ella es una decisión
    //     comercial que no está tomada. Cuando lo esté, esto pasa a usar su
    //     token igual que farmacia usa el suyo.
    //   · Sin Healthy Credits y sin binary_mode (incompatible con capture:false).
    if (emergencyId) {
      if (consultationId || orderId) {
        return new Response(
          JSON.stringify({ data: null, error: 'emergencyId is mutually exclusive with consultationId and orderId' }),
          { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        )
      }
      // Bonificado: lo decide ACÁ el mail del JWT (no el cliente). Con la
      // service key (`actuarComo`) no hay mail, así que nunca se bonifica.
      const bonificada = emergenciaBonificadaEnServidor({
        email: user.email,
        bonificar: body.bonificar,
        cobrar: body.cobrar,
      })
      if (!bonificada && (!cardToken || !paymentMethodId || !payerEmail)) {
        return new Response(
          JSON.stringify({ data: null, error: 'Missing required fields for card charge: cardToken, paymentMethodId, payerEmail' }),
          { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        )
      }

      const serviceSupabase = createClient(
        Deno.env.get('SUPABASE_URL')!,
        Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
      )

      const [
        { data: emergencia, error: emErr },
        { data: sos },
        { data: perfilPagador },
        metodoResult,
      ] = await Promise.all([
        serviceSupabase
          .from('emergencies')
          .select('*')
          .eq('id', emergencyId)
          .single(),
        // El monto sale de la base (/super-admin/verticales), nunca del cliente.
        serviceSupabase.from('vertical_settings').select('ondemand_price, enabled').eq('id', 'sos').maybeSingle(),
        serviceSupabase.from('profiles').select('full_name, dni').eq('id', user.id).maybeSingle(),
        savedCardId
          ? serviceSupabase.from('payment_methods').select('mp_customer_id').eq('id', savedCardId).eq('user_id', user.id).maybeSingle()
          : Promise.resolve({ data: null }),
      ])

      if (emErr || !emergencia) {
        return new Response(
          JSON.stringify({ data: null, error: 'Emergency not found' }),
          { status: 404, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        )
      }
      // Que sólo la pueda pagar su dueño no lo garantiza la RLS acá: este
      // bloque corre con la service role, que se la saltea entera.
      if (emergencia.patient_id !== user.id) {
        return new Response(
          JSON.stringify({ data: null, error: 'Forbidden' }),
          { status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        )
      }
      // Reintento de una bonificación que ya se hizo (se perdió la respuesta):
      // se contesta lo mismo, no un 409 que deja al paciente trabado.
      if (emergencia.paid_at && emergencia.bonificada === true && bonificada) {
        return new Response(
          JSON.stringify({
            data: { paymentId: null, status: 'bonificada', approved: true, bonificada: true, statusDetail: null, chargedAmount: 0 },
            error: null,
          }),
          { headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        )
      }
      if (emergencia.paid_at) {
        return new Response(
          JSON.stringify({ data: null, error: 'Esta emergencia ya está paga' }),
          { status: 409, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        )
      }

      const amount = round2(Number(sos?.ondemand_price ?? 0))

      // S.O.S. bonificado: queda pago sin tocar Mercado Pago y sin fila en
      // `payments` (no entró plata). `bonificada` es la marca que ven el
      // despacho y el super admin, y la que deja cerrarla sin cobro.
      if (bonificada) {
        if (emergencia.status !== 'pending') {
          return new Response(
            JSON.stringify({ data: null, error: 'Esta emergencia ya no se puede bonificar' }),
            { status: 409, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
          )
        }
        const { data: marcada, error: bonErr } = await serviceSupabase
          .from('emergencies')
          .update({
            paid_at: new Date().toISOString(),
            bonificada: true,
            ...(amount > 0 ? { price_at_request: amount } : {}),
          })
          .eq('id', emergencyId)
          .is('paid_at', null)
          .select('id')
          .maybeSingle()
        if (bonErr || !marcada) {
          console.error('mp-payment (emergency): no se pudo bonificar:', bonErr?.message ?? 'ya estaba paga')
          return new Response(
            JSON.stringify({ data: null, error: bonErr ? 'No pudimos bonificar la emergencia. Probá de nuevo.' : 'Esta emergencia ya está paga' }),
            { status: bonErr ? 500 : 409, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
          )
        }
        return new Response(
          JSON.stringify({
            data: { paymentId: null, status: 'bonificada', approved: true, bonificada: true, statusDetail: null, chargedAmount: 0 },
            error: null,
          }),
          { headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        )
      }

      if (!(amount > 0)) {
        return new Response(
          JSON.stringify({ data: null, error: 'El precio del servicio de emergencias no está configurado' }),
          { status: 422, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        )
      }

      let mpCustomerId: string | null = null
      if (savedCardId) {
        mpCustomerId = metodoResult.data?.mp_customer_id ?? null
        if (!mpCustomerId) {
          return new Response(
            JSON.stringify({ data: null, error: 'No encontramos la tarjeta guardada. Probá con otra tarjeta.' }),
            { status: 422, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
          )
        }
      }

      const docNumber = payerDocNumber ?? perfilPagador?.dni ?? null
      const docType = docNumber ? (payerDocType ?? 'DNI') : null
      const nombreCompleto = (perfilPagador?.full_name ?? '').trim()
      const [firstName, ...restoNombre] = nombreCompleto.split(/\s+/)
      const lastName = restoNombre.join(' ') || null

      const platformToken = Deno.env.get('MP_IS_PROD') === 'true'
        ? Deno.env.get('MP_ACCESS_TOKEN_PROD')!
        : Deno.env.get('MP_ACCESS_TOKEN_SANDBOX')!

      /*
       * A quién se le cobra (migración 241, decisión de Mateo 2026-11-19): la
       * reserva se hace con la cuenta de Mercado Pago del PRESTADOR de la
       * emergencia (la de `emergencies.provider_id`; si todavía no hay móvil
       * asignado, el prestador activo — hoy hay uno solo). Sin cuenta
       * conectada (o con la conexión vencida) se sigue cobrando con la
       * plataforma: no se le niega una ambulancia a nadie por un tema de
       * configuración de cobro. `payments.emergency_provider_id` deja
       * escrito con qué token se creó, y mp-capture usa ese mismo para
       * capturar o liberar.
       */
      let cobroToken = platformToken
      let prestadorCobra: string | null = null
      let prestadorMpUserId: string | null = null
      {
        let providerId: string | null = emergencia.provider_id ?? null
        if (!providerId) {
          const { data: p } = await serviceSupabase
            .from('emergency_providers').select('id').eq('active', true).order('created_at').limit(1).maybeSingle()
          providerId = p?.id ?? null
        }
        if (providerId) {
          const { data: cuenta } = await serviceSupabase
            .from('emergency_provider_mp_accounts')
            .select('provider_id, mp_user_id, access_token, refresh_token, expires_at, active')
            .eq('provider_id', providerId)
            .eq('active', true)
            .maybeSingle()
          if (cuenta) {
            const r = await ensureFreshEmergencyMpToken(serviceSupabase, cuenta, PAYMENT_REFRESH_MARGIN_MS)
            if (r.invalidGrant) {
              console.error(`mp-payment (emergency): la conexión de MP del prestador ${providerId} venció; se cobra con la plataforma`)
            } else {
              cobroToken = r.accessToken
              prestadorCobra = providerId
              prestadorMpUserId = String(cuenta.mp_user_id)
            }
          }
        }
      }

      const mpPayload: Record<string, unknown> = {
        transaction_amount: amount,
        token: cardToken,
        description: description ? `Healthier — ${description}` : 'Healthier — Servicio de emergencias',
        installments: 1,
        payment_method_id: paymentMethodId,
        capture: false,
        payer: {
          ...(mpCustomerId ? { type: 'customer', id: mpCustomerId } : {}),
          email: payerEmail,
          ...(firstName ? { first_name: firstName } : {}),
          ...(lastName ? { last_name: lastName } : {}),
          ...(docNumber ? { identification: { type: docType, number: docNumber } } : {}),
        },
        external_reference: emergencyId,
      }

      const { data: existingPayment } = await serviceSupabase
        .from('payments')
        .select('id')
        .eq('emergency_id', emergencyId)
        .in('status', ['pending', 'rejected'])
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle()

      async function upsertEmergencyPayment(row: Record<string, unknown>): Promise<string> {
        if (existingPayment) {
          const { error } = await serviceSupabase.from('payments').update(row).eq('id', existingPayment.id)
          if (error) throw new Error(`payments update failed: ${error.message}`)
          return existingPayment.id
        }
        const { data, error } = await serviceSupabase.from('payments').insert(row).select('id').single()
        if (error) throw new Error(`payments insert failed: ${error.message}`)
        return data.id
      }

      const filaBase = {
        emergency_id: emergencyId,
        patient_id: user.id,
        method: 'card',
        gross_amount: amount,
        credits_used: 0,
        charged_amount: amount,
        platform_fee: 0,
        mp_fee_estimated: 0,
        net_to_professional: 0,
        manual_settlement_amount: 0,
        currency: 'ARS',
        emergency_provider_id: prestadorCobra,
        ...(prestadorMpUserId ? { collector_id: prestadorMpUserId } : {}),
      }

      const idempotencyKey = await sha256Hex(`${emergencyId}:${cardToken}`)

      const mpRes = await fetch(`${MP_API_BASE}/payments`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${cobroToken}`,
          'Content-Type': 'application/json',
          'X-Idempotency-Key': idempotencyKey,
          ...(deviceId ? { 'X-meli-session-id': deviceId } : {}),
        },
        body: JSON.stringify(mpPayload),
      })

      const mpData = await mpRes.json() as { id?: number; status?: string; status_detail?: string; error?: string; message?: string }

      if (!mpRes.ok || !mpData.id) {
        console.error('mp-payment (emergency): MP payment error:', JSON.stringify(mpData))
        const paymentId = await upsertEmergencyPayment({
          ...filaBase,
          status: 'rejected',
          status_detail: mpData.status_detail ?? mpData.message ?? mpData.error ?? 'mp_request_failed',
        })
        return new Response(
          JSON.stringify({
            data: { paymentId, status: 'rejected', approved: false, statusDetail: mpData.status_detail ?? null, chargedAmount: amount },
            error: mpData.message ?? mpData.error ?? 'MercadoPago payment failed',
          }),
          { status: 502, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        )
      }

      const { paymentsStatus } = mapMpStatus(mpData.status ?? 'unknown')
      const paymentId = await upsertEmergencyPayment({
        ...filaBase,
        mp_payment_id: String(mpData.id),
        status: paymentsStatus,
        status_detail: mpData.status_detail ?? '',
      })

      // `authorized` es el SÍ de una preautorización — `approved` sería una
      // captura inmediata, que acá no pedimos. Los dos habilitan el despacho;
      // cualquier otro estado (pending / in revisión) NO, y por eso no se
      // escribe `paid_at`: es lo único que mira la cola de la entidad.
      const reservado = paymentsStatus === 'authorized' || paymentsStatus === 'approved'
      if (reservado) {
        const { error: emUpdErr } = await serviceSupabase
          .from('emergencies')
          .update({ paid_at: new Date().toISOString(), preauth_id: String(mpData.id), price_at_request: amount })
          .eq('id', emergencyId)
        if (emUpdErr) console.error('mp-payment (emergency): emergencies update error:', emUpdErr.message)
      }

      return new Response(
        JSON.stringify({
          data: {
            paymentId,
            status: paymentsStatus,
            approved: reservado,
            statusDetail: mpData.status_detail ?? null,
            chargedAmount: amount,
          },
          error: null,
        }),
        { headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }

    // --- Medication order charge (mutually exclusive with consultationId) ---
    // Own, self-contained code path: no Healthy Credits, no pre-authorization,
    // always an immediate binary_mode charge against the pharmacy's own MP
    // OAuth token instead of a professional's. Kept separate from the
    // consultation flow below rather than threading order-awareness through
    // it, so the existing (production) consultation payment path is
    // untouched by this change.
    if (orderId) {
      if (consultationId) {
        return new Response(
          JSON.stringify({ data: null, error: 'orderId and consultationId are mutually exclusive' }),
          { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        )
      }
      if (useCredits) {
        return new Response(
          JSON.stringify({ data: null, error: 'Los pedidos de medicamentos no admiten Healthy Credits' }),
          { status: 422, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        )
      }
      if (!cardToken || !paymentMethodId || !payerEmail) {
        return new Response(
          JSON.stringify({ data: null, error: 'Missing required fields for card charge: cardToken, paymentMethodId, payerEmail' }),
          { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        )
      }

      const serviceSupabase = createClient(
        Deno.env.get('SUPABASE_URL')!,
        Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
      )

      // order + items are both keyed off orderId alone — fetch concurrently.
      const [
        { data: order, error: orderErr },
        { data: items, error: itemsErr },
      ] = await Promise.all([
        serviceSupabase
          .from('medication_orders')
          .select('id, patient_id, pharmacy_id, payment_status')
          .eq('id', orderId)
          .single(),
        // --- Amount comes from the DB, re-priced against the live catalog for
        //     items linked to a pharmacy_product_id — never trust a client-set
        //     unit_price on medication_order_items (its INSERT policy only
        //     checks ownership, not price). ---
        serviceSupabase
          .from('medication_order_items')
          .select('id, pharmacy_product_id, medication_name, quantity, unit_price, receta_via')
          .eq('order_id', orderId),
      ])

      if (orderErr || !order) {
        return new Response(
          JSON.stringify({ data: null, error: 'Order not found' }),
          { status: 404, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        )
      }
      if (order.patient_id !== user.id) {
        return new Response(
          JSON.stringify({ data: null, error: 'Forbidden: only the patient can pay for this order' }),
          { status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        )
      }
      if (order.payment_status !== 'no_pagado') {
        return new Response(
          JSON.stringify({ data: null, error: `Order is not payable (payment_status=${order.payment_status})` }),
          { status: 409, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        )
      }

      if (itemsErr || !items?.length) {
        return new Response(
          JSON.stringify({ data: null, error: 'Order has no items' }),
          { status: 422, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        )
      }

      // Lo que necesita receta se valida ANTES de cobrar (migración 214): la
      // receta pudo vencer —o usarse en otro pedido— entre que la agregó al
      // carrito y que paga. El trigger de medication_orders igual rechazaría
      // el 'pagado', pero para entonces la tarjeta ya estaría cobrada.
      const { data: sinReceta, error: recetaErr } = await serviceSupabase
        .rpc('farmacia_items_sin_receta', { p_order: orderId })
      if (recetaErr) {
        console.error('mp-payment (order): farmacia_items_sin_receta error:', recetaErr.message)
        return new Response(
          JSON.stringify({ data: null, error: 'No pudimos validar las recetas del pedido. Probá de nuevo.' }),
          { status: 503, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        )
      }
      if (sinReceta?.length) {
        const nombres = [...new Set(sinReceta.map((r: { medication_name: string }) => r.medication_name))].join(', ')
        return new Response(
          JSON.stringify({ data: null, code: 'RECETA_REQUERIDA', error: `Necesitás una receta vigente para: ${nombres}. Sacalo del carrito o pedí la receta en una videoconsulta.` }),
          { status: 422, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        )
      }

      // Solicitar receta / Ya tengo receta (migración 254): si algún item no
      // tiene receta todavía, el pago se RETIENE (pre-autorización, capture:false)
      // y mp-capture lo cobra cuando la receta queda resuelta. La decisión sale
      // de la base (receta_via lo valida el trigger de items), nunca del cliente.
      const conReceta = items.some((it) => (it as { receta_via?: string | null }).receta_via != null)
      if (conReceta) {
        const metodo = (paymentMethodId ?? '').toLowerCase()
        if (metodo.startsWith('deb') || metodo === 'account_money') {
          return new Response(
            JSON.stringify({ data: null, error: 'Para pedir una receta, el pago se retiene en una tarjeta de crédito hasta que la receta esté lista.' }),
            { status: 422, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
          )
        }
      }

      const catalogIds = items.map((it) => it.pharmacy_product_id).filter(Boolean) as string[]
      const currentPrices = new Map<string, number>()
      if (catalogIds.length) {
        const { data: catalogRows } = await serviceSupabase
          .from('pharmacy_products')
          .select('id, price')
          .in('id', catalogIds)
        for (const row of catalogRows ?? []) currentPrices.set(row.id, Number(row.price))
      }

      let amount = 0
      for (const it of items) {
        const unitPrice = it.pharmacy_product_id && currentPrices.has(it.pharmacy_product_id)
          ? currentPrices.get(it.pharmacy_product_id)!
          : Number(it.unit_price)
        amount += unitPrice * it.quantity
      }
      amount = round2(amount)

      if (amount <= 0) {
        return new Response(
          JSON.stringify({ data: null, error: 'Order has no valid amount' }),
          { status: 422, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        )
      }

      // Both keyed only on order.pharmacy_id, independent of each other.
      const [
        { data: pharmacy, error: pharmacyErr },
        { data: pharmacyMpAccount, error: pharmAccErr },
      ] = await Promise.all([
        serviceSupabase
          .from('pharmacies')
          .select('id, commission_rate')
          .eq('id', order.pharmacy_id)
          .single(),
        serviceSupabase
          .from('pharmacy_mp_accounts')
          .select('pharmacy_id, mp_user_id, access_token, refresh_token, expires_at, active')
          .eq('pharmacy_id', order.pharmacy_id)
          .eq('active', true)
          .single(),
      ])

      if (pharmacyErr || !pharmacy) {
        return new Response(
          JSON.stringify({ data: null, error: 'Pharmacy not found' }),
          { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        )
      }

      if (pharmAccErr || !pharmacyMpAccount) {
        return new Response(
          JSON.stringify({ data: null, error: 'Pharmacy does not have a linked MercadoPago account' }),
          { status: 422, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        )
      }

      const refreshResult = await ensureFreshPharmacyMpToken(serviceSupabase, pharmacyMpAccount, PAYMENT_REFRESH_MARGIN_MS)
      if (refreshResult.invalidGrant) {
        return new Response(
          JSON.stringify({ data: null, error: 'MercadoPago connection expired — pharmacy must reconnect' }),
          { status: 422, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        )
      }
      const sellerAccessToken = refreshResult.accessToken
      const commissionRate = Number(pharmacy.commission_rate)

      const applicationFee = Math.min(round2(amount * commissionRate), amount)
      const netToPharmacy = round2(amount * (1 - commissionRate))

      // Independent of each other — fetch concurrently.
      const [metodoResult, { data: perfilPagador }] = await Promise.all([
        savedCardId
          ? serviceSupabase.from('payment_methods').select('mp_customer_id').eq('id', savedCardId).eq('user_id', user.id).maybeSingle()
          : Promise.resolve({ data: null }),
        serviceSupabase.from('profiles').select('full_name, dni').eq('id', user.id).maybeSingle(),
      ])

      let mpCustomerId: string | null = null
      if (savedCardId) {
        mpCustomerId = metodoResult.data?.mp_customer_id ?? null
        if (!mpCustomerId) {
          return new Response(
            JSON.stringify({ data: null, error: 'No encontramos la tarjeta guardada. Probá con otra tarjeta.' }),
            { status: 422, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
          )
        }
      }

      const docNumber = payerDocNumber ?? perfilPagador?.dni ?? null
      const docType = docNumber ? (payerDocType ?? 'DNI') : null
      const nombreCompleto = (perfilPagador?.full_name ?? '').trim()
      const [firstName, ...restoNombre] = nombreCompleto.split(/\s+/)
      const lastName = restoNombre.join(' ') || null

      const idempotencyKey = await sha256Hex(`${orderId}:${cardToken}`)

      const mpPayload: Record<string, unknown> = {
        transaction_amount: amount,
        token: cardToken,
        description: description ? `Healthier — ${description}` : 'Healthier — Pedido de medicamentos',
        installments: 1,
        payment_method_id: paymentMethodId,
        payer: {
          ...(mpCustomerId ? { type: 'customer', id: mpCustomerId } : {}),
          email: payerEmail,
          ...(firstName ? { first_name: firstName } : {}),
          ...(lastName ? { last_name: lastName } : {}),
          ...(docNumber ? { identification: { type: docType, number: docNumber } } : {}),
        },
        additional_info: {
          payer: {
            ...(firstName ? { first_name: firstName } : {}),
            ...(lastName ? { last_name: lastName } : {}),
          },
          items: items.map((it) => ({
            id: it.pharmacy_product_id ?? it.id,
            title: it.medication_name,
            category_id: 'health',
            quantity: it.quantity,
            unit_price: it.pharmacy_product_id && currentPrices.has(it.pharmacy_product_id) ? currentPrices.get(it.pharmacy_product_id)! : Number(it.unit_price),
          })),
        },
        external_reference: orderId,
      }
      // Pre-autorización: reserva en la tarjeta, sin capturar. binary_mode es
      // incompatible con capture:false (mismo criterio que consultas inmediatas).
      if (conReceta) mpPayload.capture = false
      else mpPayload.binary_mode = true
      if (applicationFee > 0) mpPayload.application_fee = applicationFee

      const { data: existingPayment } = await serviceSupabase
        .from('payments')
        .select('id')
        .eq('order_id', orderId)
        .in('status', ['pending', 'rejected'])
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle()

      async function upsertOrderPayment(row: Record<string, unknown>): Promise<string> {
        if (existingPayment) {
          const { error } = await serviceSupabase.from('payments').update(row).eq('id', existingPayment.id)
          if (error) throw new Error(`payments update failed: ${error.message}`)
          return existingPayment.id
        }
        const { data, error } = await serviceSupabase.from('payments').insert(row).select('id').single()
        if (error) throw new Error(`payments insert failed: ${error.message}`)
        return data.id
      }

      const mpRes = await fetch(`${MP_API_BASE}/payments`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${sellerAccessToken}`,
          'Content-Type': 'application/json',
          'X-Idempotency-Key': idempotencyKey,
          ...(deviceId ? { 'X-meli-session-id': deviceId } : {}),
        },
        body: JSON.stringify(mpPayload),
      })

      const mpData = await mpRes.json() as { id?: number; status?: string; status_detail?: string; error?: string; message?: string }

      if (!mpRes.ok || !mpData.id) {
        console.error('mp-payment (order): MP payment error:', JSON.stringify(mpData))
        const paymentId = await upsertOrderPayment({
          order_id: orderId,
          pharmacy_id: order.pharmacy_id,
          patient_id: user.id,
          method: 'card',
          gross_amount: amount,
          credits_used: 0,
          charged_amount: amount,
          platform_fee: applicationFee,
          mp_fee_estimated: 0,
          net_to_professional: netToPharmacy,
          manual_settlement_amount: 0,
          currency: 'ARS',
          status: 'rejected',
          status_detail: mpData.status_detail ?? mpData.message ?? mpData.error ?? 'mp_request_failed',
          collector_id: pharmacyMpAccount.mp_user_id,
        })
        return new Response(
          JSON.stringify({
            data: { paymentId, status: 'rejected', approved: false, statusDetail: mpData.status_detail ?? null, chargedAmount: amount },
            error: mpData.message ?? mpData.error ?? 'MercadoPago payment failed',
          }),
          { status: 502, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        )
      }

      const mpPaymentId = String(mpData.id)
      const { paymentsStatus } = mapMpStatus(mpData.status ?? 'unknown')

      const paymentId = await upsertOrderPayment({
        order_id: orderId,
        pharmacy_id: order.pharmacy_id,
        patient_id: user.id,
        mp_payment_id: mpPaymentId,
        method: 'card',
        gross_amount: amount,
        credits_used: 0,
        charged_amount: amount,
        platform_fee: applicationFee,
        mp_fee_estimated: 0,
        net_to_professional: netToPharmacy,
        manual_settlement_amount: 0,
        currency: 'ARS',
        status: paymentsStatus,
        status_detail: mpData.status_detail ?? '',
        collector_id: pharmacyMpAccount.mp_user_id,
      })

      if (conReceta && paymentsStatus === 'approved') {
        // MP cobró en el acto aunque pedimos sólo reservar (algunas tarjetas de
        // débito o prepagas no admiten la pre-autorización). Un remedio con
        // receta no se cobra sin receta: se devuelve entero en el acto y el
        // pedido sigue siendo el carrito del paciente.
        const refundRes = await fetch(`${MP_API_BASE}/payments/${mpPaymentId}/refunds`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${sellerAccessToken}`,
            'Content-Type': 'application/json',
            'X-Idempotency-Key': `${idempotencyKey}-devolucion-receta`,
          },
          body: JSON.stringify({}),
        })
        const devuelto = refundRes.ok
        if (!devuelto) console.error('mp-payment (order): no se pudo devolver el cobro inmediato con receta pendiente', mpPaymentId, refundRes.status, await refundRes.text().catch(() => ''))
        await serviceSupabase.from('payments').update({
          status: devuelto ? 'refunded' : 'approved',
          status_detail: devuelto ? 'receta_sin_preautorizacion_devuelto' : 'receta_sin_preautorizacion_devolucion_fallida',
        }).eq('id', paymentId)
        return new Response(
          JSON.stringify({
            data: { paymentId, status: devuelto ? 'refunded' : 'approved', approved: false, authorized: false, recetaPendiente: false, chargedAmount: amount },
            error: devuelto
              ? 'Esta tarjeta no permite reservar el pago hasta tener la receta. No se te cobró: probá con una tarjeta de crédito.'
              : 'Esta tarjeta no permite reservar el pago hasta tener la receta. Si ves el cobro en tu tarjeta, te lo devolvemos solo en unos minutos. Probá con una tarjeta de crédito.',
            code: 'RECETA_SIN_PREAUTORIZACION',
          }),
          { status: 409, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        )
      }

      if (conReceta && paymentsStatus === 'authorized') {
        // Retenido: el pedido espera la receta.
        const { error: orderUpdateErr } = await serviceSupabase
          .from('medication_orders')
          .update({
            payment_status: 'autorizado',
            autorizado_at: new Date().toISOString(),
            receta_estado: 'pendiente',
            subtotal: amount,
            total: amount,
          })
          .eq('id', orderId)
        if (orderUpdateErr) console.error('mp-payment (order): medication_orders update (autorizado) error:', orderUpdateErr.message)
      } else if (paymentsStatus === 'approved') {
        const { error: orderUpdateErr } = await serviceSupabase
          .from('medication_orders')
          .update({ payment_status: 'pagado', subtotal: amount, total: amount })
          .eq('id', orderId)
        if (orderUpdateErr) console.error('mp-payment (order): medication_orders update error:', orderUpdateErr.message)
      }

      return new Response(
        JSON.stringify({
          data: {
            paymentId,
            status: paymentsStatus,
            approved: paymentsStatus === 'approved' && !conReceta,
            // Retenido a la espera de la receta (Solicitar receta / Ya tengo receta).
            authorized: conReceta && paymentsStatus === 'authorized',
            recetaPendiente: conReceta && paymentsStatus === 'authorized',
            statusDetail: mpData.status_detail ?? null,
            chargedAmount: amount,
          },
          error: null,
        }),
        { headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }

    if (!consultationId) {
      return new Response(
        JSON.stringify({ data: null, error: 'Missing required field: consultationId' }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }

    // --- On-demand pre-authorization: credit card only, no Healthy Credits ---
    if (authorizeOnly) {
      if (useCredits) {
        return new Response(
          JSON.stringify({ data: null, error: 'Las consultas inmediatas no admiten Healthy Credits' }),
          { status: 422, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        )
      }
      const normalizedMethodId = (paymentMethodId ?? '').toLowerCase()
      if (normalizedMethodId.startsWith('deb') || normalizedMethodId === 'account_money') {
        return new Response(
          JSON.stringify({ data: null, error: 'Las consultas inmediatas se pagan con tarjeta de crédito' }),
          { status: 422, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        )
      }
    }

    // --- Service-role client for privileged reads/writes ---
    const serviceSupabase = createClient(
      Deno.env.get('SUPABASE_URL')!,
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
    )

    // --- 1. Load + validate the consultation ---
    const { data: consultation, error: consErr } = await serviceSupabase
      .from('consultations')
      .select('id, patient_id, professional_id, status, payment_status, price_at_booking, scheduled_at, is_on_demand')
      .eq('id', consultationId)
      .single()

    if (consErr || !consultation) {
      return new Response(
        JSON.stringify({ data: null, error: 'Consultation not found' }),
        { status: 404, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }

    // El que paga es el usuario logueado; la consulta puede ser de un familiar
    // suyo (migración 181) — las tarjetas y los créditos son del titular.
    if (!(await puedeActuarComo(serviceSupabase, user.id, consultation.patient_id))) {
      return new Response(
        JSON.stringify({ data: null, error: 'Forbidden: only the patient can pay for this consultation' }),
        { status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }

    if (!['pending_payment', 'rejected'].includes(consultation.payment_status)) {
      return new Response(
        JSON.stringify({ data: null, error: `Consultation is not payable (payment_status=${consultation.payment_status})` }),
        { status: 409, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }

    // Un solo cobro a la vez por turno (migración 264). Dos pantallas abiertas
    // (mail + push) o un doble toque llegan juntos: sin esto los dos pasaban el
    // chequeo de abajo antes de que el primero escribiera su fila en `payments`
    // y MP aprobaba los dos. `tomar_cobro` es atómico; se suelta en el `finally`.
    {
      const { data: tomado, error: tomarErr } = await serviceSupabase
        .rpc('tomar_cobro', { p_consulta: consultationId })  // devuelve el token del dueño o null
      if (tomarErr) {
        console.error('mp-payment: tomar_cobro error:', tomarErr.message)
        return new Response(
          JSON.stringify({ data: null, error: 'No pudimos iniciar el pago. Probá de nuevo.' }),
          { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        )
      }
      if (!tomado) {
        return new Response(
          JSON.stringify({ data: null, error: 'Ya hay un pago de este turno en curso. Probá de nuevo en un momento.' }),
          { status: 409, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        )
      }
      cobroTomado = consultationId
      tokenDeCobro = String(tomado)
    }

    // Un pago que MP todavía está revisando (o ya aprobó) frena un cobro nuevo:
    // si el primero se aprueba después, se cobraría dos veces. Mismo criterio
    // que `estado_de_pago_turno()` ('en_revision' / 'pagada'). Se lee DESPUÉS de
    // tomar el cobro, así ve la fila del intento que acaba de terminar.
    //
    // Un intento `pending` CON id de MP no frena acá: más abajo, antes de
    // cobrar, se le pregunta a MP su estado real (el aviso puede haberse
    // perdido). Si MP ya lo rechazó o canceló, se sigue; si lo aprobó, no se
    // cobra; si sigue en revisión, la consulta inmediata lo cancela (para
    // reintentar con otra tarjeta) y un turno agendado espera.
    let preautsPendientes: { id: string; mp_payment_id: string }[] = []
    {
      const { data: pagosVivos, error: vivosErr } = await serviceSupabase
        .from('payments')
        .select('id, status, mp_payment_id')
        .eq('consultation_id', consultationId)
        .in('status', ['pending', 'approved', 'authorized'])
      if (vivosErr) {
        // Si no se puede saber si ya hay un pago, no se cobra.
        console.error('mp-payment: lectura de pagos existentes falló:', vivosErr.message)
        return new Response(
          JSON.stringify({ data: null, error: 'No pudimos verificar los pagos de este turno. Probá de nuevo.' }),
          { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        )
      }
      const vivos = pagosVivos ?? []
      if (vivos.some((p) => p.status === 'approved' || p.status === 'authorized')) {
        return new Response(
          JSON.stringify({ data: null, error: 'Este turno ya está pago.' }),
          { status: 409, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        )
      }
      if (vivos.length > 0) {
        if (vivos.some((p) => !p.mp_payment_id)) {
          return new Response(
            JSON.stringify({ data: null, error: 'Hay un pago de este turno en revisión. Te avisamos cuando se acredite.' }),
            { status: 409, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
          )
        }
        preautsPendientes = vivos.map((p) => ({ id: p.id, mp_payment_id: String(p.mp_payment_id) }))
      }
    }

    // Un turno agendado se puede pagar después de reservado (migración 263,
    // `/paciente/pagar/:id`), pero no si ya está cancelado o si su horario ya
    // pasó: cobrar eso sería cobrar un turno que no va a ocurrir. "Vencido" =
    // más de 15 minutos después del horario, mismo criterio que
    // `estado_de_pago_turno()` en la base. La consulta inmediata no entra acá.
    if (!consultation.is_on_demand) {
      if (['cancelled', 'rejected', 'no_show', 'completed'].includes(consultation.status)) {
        return new Response(
          JSON.stringify({ data: null, error: 'Este turno está cancelado.' }),
          { status: 409, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        )
      }
      const inicio = consultation.scheduled_at ? Date.parse(consultation.scheduled_at) : NaN
      if (Number.isFinite(inicio) && inicio < Date.now() - 15 * 60 * 1000) {
        return new Response(
          JSON.stringify({ data: null, error: 'El horario de este turno ya pasó.' }),
          { status: 409, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        )
      }
    }

    // --- 2. Amount comes ONLY from the DB ---
    // Precio de lista. Lo que paga el paciente (`amount`, el bruto del pago)
    // puede ser menor si tiene el beneficio de un socio comercial (3c).
    const precioLista = Number(consultation.price_at_booking)
    if (!precioLista || precioLista <= 0) {
      return new Response(
        JSON.stringify({ data: null, error: 'Consultation has no valid price_at_booking' }),
        { status: 422, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }

    // --- 3. Platform settings ---
    const { data: settings, error: settingsErr } = await serviceSupabase
      .from('platform_settings')
      .select('mp_fee_estimate_rate')
      .eq('id', 1)
      .single()

    if (settingsErr || !settings) {
      console.error('mp-payment: failed to load platform_settings:', settingsErr?.message)
      return new Response(
        JSON.stringify({ data: null, error: 'Platform settings unavailable' }),
        { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }
    const { mp_fee_estimate_rate: mpFeeEstimateRate } = settings as PlatformSettings

    // --- 3b. Comisión de Healthier para ESTE cobro (migración 184) ---
    // Una sola fuente para web, app y consulta inmediata: `comision_efectiva`
    // decide entre referido (0), la tasa propia vigente del profesional o la
    // general. Referido = el paciente o su titular (185) vinieron por su link. Se usa
    // la tasa vigente AHORA y queda guardada en el pago.
    const { data: comision, error: comisionErr } = await serviceSupabase
      .rpc('comision_efectiva', {
        p_professional_id: consultation.professional_id,
        p_patient_id: consultation.patient_id,
      })
      .single()
    if (comisionErr || !comision) {
      console.error('mp-payment: comision_efectiva falló:', comisionErr?.message)
      return new Response(
        JSON.stringify({ data: null, error: 'Platform settings unavailable' }),
        { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }
    const commissionRate = Number((comision as { rate: number }).rate)
    const commissionSource = (comision as { origen: string }).origen
    const comisionAplicada = { commission_rate_applied: commissionRate, commission_source: commissionSource }

    // --- 3c. Beneficio de socio comercial (LIFT, migración 252) ---
    // 20% en la primera consulta del paciente que vino por el socio. Lo decide
    // la base (`reservar_descuento_de_socio`), nunca el cliente, y queda
    // RESERVADO antes de cobrar: el índice único por paciente impide que dos
    // cobros en paralelo se lleven el descuento los dos. El paciente que paga
    // es el titular (`user.id`), aunque la consulta sea de un familiar.
    //
    // Lo pone Healthier de su comisión: el profesional cobra lo mismo
    // (`netToProfessional` sale del precio de lista). Si la comisión de este
    // profesional es MENOR que el descuento, la diferencia queda a cargo de
    // Healthier como liquidación manual al profesional (`manual_settlement_amount`),
    // igual que los Healthy Credits — 🟡 PENDIENTE de confirmar con Mateo.
    let descuentoSocio = 0
    let socioId: string | null = null
    {
      const { data: reserva, error: reservaErr } = await serviceSupabase
        .rpc('reservar_descuento_de_socio', {
          p_paciente: user.id,
          p_consulta: consultationId,
          p_precio_lista: precioLista,
        })
        .maybeSingle()
      // Función inexistente (la 252 todavía no está aplicada en esta base):
      // se cobra sin descuento en vez de cortar todos los pagos.
      // Sólo el caso exacto de "la función no existe": cualquier otro error corta.
      const sinFuncion = !!reservaErr && reservaErr.code === 'PGRST202'
        && /Could not find the function/i.test(reservaErr.message ?? '')
      if (sinFuncion) {
        console.error('mp-payment: reservar_descuento_de_socio no existe (¿falta la migración 252?) — se cobra sin descuento')
      } else if (reservaErr) {
        // Sin poder leer el beneficio no se cobra: cobrar de más a quien tenía
        // descuento es peor que pedirle que reintente.
        console.error('mp-payment: reservar_descuento_de_socio falló:', reservaErr.message)
        return new Response(
          JSON.stringify({ data: null, error: 'No pudimos calcular el precio. Probá de nuevo en un momento.' }),
          { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        )
      }
      const r = (sinFuncion ? null : reserva) as { descuento_id: string; socio_id: string; monto: number } | null
      if (r?.descuento_id) {
        descuentoSocio = Math.min(round2(Number(r.monto)), precioLista)
        socioId = r.socio_id
        reservaSinCerrar = r.descuento_id
        liberarReserva = async () => {
          // Sin id de MP: libera sólo si no quedó ningún intento pendiente.
          const { error } = await serviceSupabase.rpc('cerrar_descuento_de_socio', { p_descuento: r.descuento_id, p_estado: 'liberado', p_mp_payment_id: null })
          if (error) console.error('mp-payment: no se pudo liberar el descuento de socio:', error.message)
        }
      }
    }
    // Lo que paga el paciente por la consulta (bruto del pago).
    const amount = round2(precioLista - descuentoSocio)
    const descuentoAplicado = { precio_lista: precioLista, descuento_socio: descuentoSocio, socio_id: socioId }
    // Lo que Healthier se queda de comisión después de poner el descuento.
    // Negativo = Healthier le debe la diferencia al profesional.
    const comisionHealthier = round2(precioLista * commissionRate - descuentoSocio)
    const faltanteAlProfesional = Math.max(0, -comisionHealthier)
    // Cierra la reserva según el resultado de ESTE intento (su id de MP): un
    // rechazo no libera si queda otro intento de la consulta pendiente.
    async function cerrarReserva(estado: 'aplicado' | 'liberado' | 'pendiente', paymentId?: string, mpPaymentId?: string) {
      if (!reservaSinCerrar) return
      const id = reservaSinCerrar
      reservaSinCerrar = null
      const { error } = await serviceSupabase.rpc('cerrar_descuento_de_socio', {
        p_descuento: id, p_estado: estado, p_payment: paymentId ?? null, p_mp_payment_id: mpPaymentId ?? null,
      })
      if (error) console.error('mp-payment: cerrar_descuento_de_socio falló:', error.message)
    }

    // --- 4. Credits ---
    let creditsUsed = 0
    if (useCredits) {
      const { data: balance, error: balErr } = await serviceSupabase.rpc('get_credit_balance', { p_patient: user.id })
      if (balErr) {
        console.error('mp-payment: get_credit_balance error:', balErr.message)
        return new Response(
          JSON.stringify({ data: null, error: 'Failed to read credit balance' }),
          { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        )
      }
      creditsUsed = Math.max(0, Math.min(Number(balance) || 0, amount))
    }
    const chargedAmount = round2(amount - creditsUsed)

    // Reusa sólo un intento RECHAZADO. Uno `pending` (en revisión en MP) no se
    // pisa nunca: si MP lo aprueba después, el webhook tiene que encontrarlo
    // (y además ya frena el cobro más arriba).
    const { data: existingPayment } = await serviceSupabase
      .from('payments')
      .select('id')
      .eq('consultation_id', consultationId)
      .eq('status', 'rejected')
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle()

    async function upsertPayment(row: Record<string, unknown>): Promise<string> {
      if (existingPayment) {
        const { error } = await serviceSupabase.from('payments').update(row).eq('id', existingPayment.id)
        if (error) throw new Error(`payments update failed: ${error.message}`)
        return existingPayment.id
      }
      const { data, error } = await serviceSupabase.from('payments').insert(row).select('id').single()
      if (error) throw new Error(`payments insert failed: ${error.message}`)
      return data.id
    }

    // --- 5. Fully covered by credits — no MP call ---
    // (La consulta inmediata no usa créditos; si igual llegara acá con una
    // reserva en revisión, no se cobra por otro lado.)
    if (chargedAmount === 0 && preautsPendientes.length > 0) {
      return new Response(
        JSON.stringify({ data: null, error: 'Hay un pago de este turno en revisión. Te avisamos cuando se acredite.' }),
        { status: 409, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }
    if (chargedAmount === 0) {
      const netToProfessional = round2(precioLista * (1 - commissionRate))

      const paymentId = await upsertPayment({
        consultation_id: consultationId,
        patient_id: user.id,
        professional_id: consultation.professional_id,
        method: 'credits',
        gross_amount: amount,
        credits_used: creditsUsed,
        charged_amount: 0,
        platform_fee: 0,
        mp_fee_estimated: 0,
        net_to_professional: netToProfessional,
        manual_settlement_amount: netToProfessional,
        currency: 'ARS',
        ...comisionAplicada,
        ...descuentoAplicado,
        status: 'approved',
        status_detail: 'credits_full_cover',
      })
      await cerrarReserva('aplicado', paymentId)

      if (creditsUsed > 0) {
        const { error: ledgerErr } = await serviceSupabase.from('patient_credits').insert({
          patient_id: user.id,
          amount: -creditsUsed,
          reason: 'redeem',
          consultation_id: consultationId,
          payment_id: paymentId,
          note: 'Consumo total en pago de consulta (100% créditos)',
        })
        if (ledgerErr) console.error('mp-payment: credits ledger insert error:', ledgerErr.message)
      }

      const { error: updateConsErr } = await serviceSupabase
        .from('consultations')
        .update({
          payment_status: 'paid',
          paid_at: new Date().toISOString(),
          // Pagar es lo que confirma el turno. Ver el comentario de `confirmedPatch`.
          ...confirmedPatch(consultation.status),
        })
        .eq('id', consultationId)
      if (updateConsErr) console.error('mp-payment: consultation update error:', updateConsErr.message)

      return new Response(
        JSON.stringify({
          data: { paymentId, status: 'approved', approved: true, creditsUsed, chargedAmount: 0, precioLista, descuentoSocio, montoConsulta: amount },
          error: null,
        }),
        { headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }

    // --- 6. Charge remainder via MP (seller's own OAuth token) ---
    if (!cardToken || !paymentMethodId || !payerEmail) {
      return new Response(
        JSON.stringify({ data: null, error: 'Missing required fields for card charge: cardToken, paymentMethodId, payerEmail' }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }

    const { data: mpAccount, error: mpAccErr } = await serviceSupabase
      .from('mp_accounts')
      .select('professional_id, mp_user_id, access_token, refresh_token, expires_at, active')
      .eq('professional_id', consultation.professional_id)
      .eq('active', true)
      .single()

    if (mpAccErr || !mpAccount) {
      return new Response(
        JSON.stringify({ data: null, error: 'Professional does not have a linked MercadoPago account' }),
        { status: 422, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }

    const account = mpAccount as MpAccountRow
    const refreshResult = await ensureFreshMpToken(serviceSupabase, account, PAYMENT_REFRESH_MARGIN_MS)
    if (refreshResult.invalidGrant) {
      return new Response(
        JSON.stringify({ data: null, error: 'MercadoPago connection expired — professional must reconnect' }),
        { status: 422, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }
    const sellerAccessToken = refreshResult.accessToken

    // ── Split flat (decisión de Mateo, 2026-07-29) — tasa por profesional desde la 184 ──
    //
    // Healthier cobra su comisión COMPLETA sobre el bruto. El fee de Mercado
    // Pago lo paga el profesional: en un marketplace el que cobra es el
    // vendedor y MP le descuenta a él — no hay forma de que se lo cobre a la
    // plataforma.
    //
    // Modelo anterior (22/78, hasta 2026-07-29): la comisión era
    // `22% − fee_de_MP_estimado`, para que el profesional cobrara 78% clavado y
    // Healthier absorbiera el fee. Se descartó porque la estimación es a ciegas
    // — `application_fee` viaja CON el pago, antes de que MP diga cuánto va a
    // cobrar — y estaba en 7,99% contra un real de 4,1%: en el primer cobro
    // real Healthier se llevó $140,10 en vez de $179 y el profesional 81,9% en
    // lugar del 78% pactado.
    //
    // Con el flat la incertidumbre sale del lado de Healthier, que cobra 20%
    // siempre. Lo que ahora varía es el neto del profesional, porque el fee de
    // MP depende del plazo de acreditación que cada uno tenga configurado en SU
    // cuenta. Por eso lo que se le muestra es `mp_net_received_amount`, que
    // reconcilia mp-capture con el valor real.
    const applicationFee = Math.min(
      // Con descuento de socio, Healthier lo pone de su parte (3c).
      Math.max(0, comisionHealthier),
      // Nunca más que lo efectivamente cobrado: con créditos parciales el bruto
      // puede superar lo que pasa por la tarjeta.
      Math.max(0, chargedAmount),
    )

    // La PARTE del profesional sobre el bruto, no lo que MP le deposita: de acá
    // MP todavía descuenta su fee.
    const netToProfessional = round2(precioLista * (1 - commissionRate))
    // Sólo para estimar el depósito mientras la captura no trajo el fee real.
    // Ya no interviene en el split.
    const mpFeeEstimated = round2(chargedAmount * mpFeeEstimateRate)
    const manualSettlementAmount = round2(creditsUsed * (1 - commissionRate) + faltanteAlProfesional)

    const idempotencyKey = await sha256Hex(`${consultationId}:${cardToken}`)

    /**
     * Tarjeta guardada: hay que decirle a MP DE QUIÉN es la tarjeta.
     *
     * Un token hecho a partir de un `cardId` pertenece a un *customer* de MP, y
     * el cobro tiene que declararlo en `payer.id` (con `payer.type: 'customer'`).
     * Sin eso MP responde **"Customer not found"**, que es exactamente el error
     * que devolvía este cobro — el payload sólo mandaba `payer: { email }`.
     *
     * El `customer_id` sale de nuestra fila de `payment_methods`, filtrada por
     * `user_id`: así el paciente sólo puede cobrar contra una tarjeta suya,
     * aunque mande el `savedCardId` de otro.
     */
    let mpCustomerId: string | null = null
    if (savedCardId) {
      const { data: metodo, error: metodoErr } = await serviceSupabase
        .from('payment_methods')
        .select('mp_customer_id')
        .eq('id', savedCardId)
        .eq('user_id', user.id)
        .maybeSingle()

      if (metodoErr) {
        console.error('mp-payment: no se pudo leer payment_methods:', metodoErr)
      }
      mpCustomerId = metodo?.mp_customer_id ?? null

      // Cobrar una tarjeta guardada SIN el customer no funciona: MP la rechaza.
      // Mejor cortar acá con un mensaje entendible que mandar el cobro a que
      // vuelva como "Customer not found".
      if (!mpCustomerId) {
        return new Response(
          JSON.stringify({ data: null, error: 'No encontramos la tarjeta guardada. Probá con otra tarjeta.' }),
          { status: 422, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        )
      }
    }

    /**
     * Identidad del pagador — recomendación explícita de MP para mejorar la
     * aprobación ("Recomendaciones para mejorar la aprobación de pagos"):
     * mandar identification, first_name/last_name y additional_info. El Brick
     * YA pide el DNI en el formulario y hasta ahora se descartaba acá.
     *
     * Prioridad: lo que tipeó el pagador en el Brick (es el titular de la
     * tarjeta) → el perfil del paciente como fallback (tarjeta guardada, donde
     * no hay formulario).
     */
    const { data: perfilPagador } = await serviceSupabase
      .from('profiles')
      .select('full_name, dni')
      .eq('id', user.id)
      .maybeSingle()

    const docNumber = payerDocNumber ?? perfilPagador?.dni ?? null
    const docType = docNumber ? (payerDocType ?? 'DNI') : null
    const nombreCompleto = (perfilPagador?.full_name ?? '').trim()
    // Split simple: primera palabra = nombre, el resto = apellido. Para el
    // antifraude alcanza; no intentamos adivinar apellidos compuestos.
    const [firstName, ...restoNombre] = nombreCompleto.split(/\s+/)
    const lastName = restoNombre.join(' ') || null

    const mpPayload: Record<string, unknown> = {
      transaction_amount: chargedAmount,
      token: cardToken,
      // El único texto de este cobro que controlamos: MP rotula su propia línea
      // de comisión como "cargo por uso de plataforma de terceros" y no expone
      // ningún campo para cambiarlo.
      description: description ? `Healthier — ${description}` : 'Healthier — Consulta médica',
      installments: 1,
      payment_method_id: paymentMethodId,
      payer: {
        ...(mpCustomerId ? { type: 'customer', id: mpCustomerId } : {}),
        email: payerEmail,
        ...(firstName ? { first_name: firstName } : {}),
        ...(lastName ? { last_name: lastName } : {}),
        ...(docNumber ? { identification: { type: docType, number: docNumber } } : {}),
      },
      // Más contexto = mejor evaluación del antifraude, según la doc de MP.
      additional_info: {
        payer: {
          ...(firstName ? { first_name: firstName } : {}),
          ...(lastName ? { last_name: lastName } : {}),
        },
        items: [{
          id: consultationId,
          title: description ?? 'Consulta médica',
          category_id: 'services',
          quantity: 1,
          unit_price: chargedAmount,
        }],
      },
      external_reference: consultationId,
    }
    // MP rechaza application_fee=0; omitirla cuando no hay comisión que cobrar.
    if (applicationFee > 0) {
      mpPayload.application_fee = applicationFee
    }
    if (authorizeOnly) {
      // Two-step authorization: reserve on the card, capture later (mp-capture).
      // binary_mode is intentionally omitted — incompatible with capture:false.
      mpPayload.capture = false
    } else {
      mpPayload.binary_mode = true
    }

    // ── Antes de cobrar: lo que dice Mercado Pago manda (revisión 6) ─────────
    const mpJson = async (url: string, init: RequestInit = {}) => {
      const r = await fetch(url, {
        ...init,
        headers: { Authorization: `Bearer ${sellerAccessToken}`, 'Content-Type': 'application/json', ...(init.headers ?? {}) },
        signal: AbortSignal.timeout(MP_TIMEOUT_MS),
      })
      return { ok: r.ok, data: await r.json().catch(() => ({})) as Record<string, unknown> }
    }
    const resp409 = (error: string) => new Response(
      JSON.stringify({ data: null, error }),
      { status: 409, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    )
    const ENTREGADO = ['approved', 'authorized']
    const VIVO = ['pending', 'in_process', 'in_mediation']
    const resueltos = new Set<string>()
    try {
      // 1. Los intentos que la base tiene en revisión: estado real en MP.
      for (const pre of preautsPendientes) {
        const { ok, data } = await mpJson(`${MP_API_BASE}/payments/${pre.mp_payment_id}`)
        const st = ok ? String(data.status ?? '') : ''
        if (!ok || !st) return resp409('Hay un pago de este turno en revisión. Te avisamos cuando se acredite.')
        if (ENTREGADO.includes(st)) {
          console.error('mp-payment: MP ya aprobó un intento que la base tiene pendiente:', pre.mp_payment_id, st)
          return resp409('Este turno ya está pago.')
        }
        if (VIVO.includes(st)) {
          if (!consultation.is_on_demand) {
            return resp409('Hay un pago de este turno en revisión. Te avisamos cuando se acredite.')
          }
          // Consulta inmediata: se cancela la reserva vieja. La fila se marca
          // ANTES del PUT para que el aviso de MP la encuentre ya cancelada y no
          // toque el descuento; si MP no deja, se vuelve atrás.
          await serviceSupabase.from('payments')
            .update({ status: 'cancelled', auth_cancelled_at: new Date().toISOString(), status_detail: 'reintento_con_otra_tarjeta' })
            .eq('id', pre.id).eq('status', 'pending')
          const c = await mpJson(`${MP_API_BASE}/payments/${pre.mp_payment_id}`, {
            method: 'PUT',
            headers: { 'X-Idempotency-Key': await sha256Hex(`cancel-pending:${pre.id}:${pre.mp_payment_id}`) },
            body: JSON.stringify({ status: 'cancelled' }),
          })
          if (!c.ok || c.data.status !== 'cancelled') {
            console.error('mp-payment: no se pudo cancelar la pre-autorización en revisión:', pre.mp_payment_id, JSON.stringify(c.data))
            await serviceSupabase.from('payments')
              .update({ status: 'pending', auth_cancelled_at: null, status_detail: 'cancelacion_fallida' })
              .eq('id', pre.id).eq('status', 'cancelled')
            return resp409('Hay un pago de este turno en revisión. Te avisamos cuando se acredite.')
          }
        } else {
          // MP ya lo cerró (rechazado/cancelado/devuelto) y el aviso no llegó.
          const nuevo = st === 'cancelled' ? 'cancelled' : st === 'refunded' || st === 'charged_back' ? 'refunded' : 'rejected'
          await serviceSupabase.from('payments')
            .update({ status: nuevo, status_detail: String(data.status_detail ?? st) })
            .eq('id', pre.id).eq('status', 'pending')
        }
        resueltos.add(pre.mp_payment_id)
        // El intento viejo deja de contar para el descuento de socio; la reserva
        // sigue siendo de ESTE cobro, que la cierra al terminar.
        const { error: qErr } = await serviceSupabase.rpc('quitar_intento_de_descuento', { p_consulta: consultationId, p_mp_payment_id: pre.mp_payment_id })
        if (qErr) console.error('mp-payment: quitar_intento_de_descuento falló:', qErr.message)
      }

      // 2. Red de seguridad: cualquier cobro de este turno que MP tenga y la
      // base no (fila que no se llegó a escribir, cobro sin respuesta).
      const busqueda = await mpJson(`${MP_API_BASE}/payments/search?external_reference=${encodeURIComponent(consultationId)}&sort=date_created&criteria=desc&limit=50`)
      if (!busqueda.ok) {
        console.error('mp-payment: búsqueda de pagos en MP falló:', JSON.stringify(busqueda.data))
        return new Response(
          JSON.stringify({ data: null, error: 'No pudimos verificar los pagos de este turno. Probá de nuevo.' }),
          { status: 503, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        )
      }
      const enMp = (busqueda.data.results as { id: number; status: string }[] | undefined) ?? []
      for (const pm of enMp) {
        if (resueltos.has(String(pm.id))) continue
        if (ENTREGADO.includes(pm.status)) {
          console.error('mp-payment: MP tiene un cobro de este turno que la base no registra:', pm.id, pm.status)
          return resp409('Este turno ya está pago.')
        }
        if (VIVO.includes(pm.status)) {
          return resp409('Hay un pago de este turno en revisión. Te avisamos cuando se acredite.')
        }
      }
    } catch (e) {
      console.error('mp-payment: Mercado Pago no respondió al verificar pagos previos:', e)
      return new Response(
        JSON.stringify({ data: null, error: 'Mercado Pago no respondió. Probá de nuevo en un momento.' }),
        { status: 503, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }

    // El cobro en sí. Si MP no contesta, no sabemos si cobró: la toma queda
    // puesta (vence a los 10 min) y la próxima vez la búsqueda de arriba lo ve.
    let mpRes: Response
    try {
      mpRes = await fetch(`${MP_API_BASE}/payments`, {
      signal: AbortSignal.timeout(MP_TIMEOUT_MS),
      method: 'POST',
      headers: {
        Authorization: `Bearer ${sellerAccessToken}`,
        'Content-Type': 'application/json',
        'X-Idempotency-Key': idempotencyKey,
        // Device ID del browser del pagador (window.MP_DEVICE_SESSION_ID).
        // La doc de MP pide reenviarlo así cuando el pago se crea del lado
        // del servidor; ayuda al antifraude a reconocer el dispositivo — el
        // rechazo que venimos viendo (`cc_rejected_high_risk`) es justo el
        // caso que este dato mejora.
        ...(deviceId ? { 'X-meli-session-id': deviceId } : {}),
      },
      body: JSON.stringify(mpPayload),
    })
    } catch (e) {
      soltarCobroAlFinal = false
      console.error('mp-payment: Mercado Pago no respondió el cobro:', consultationId, e)
      return new Response(
        JSON.stringify({ data: null, error: 'No pudimos confirmar el pago con Mercado Pago. Revisá tus turnos en unos minutos antes de volver a intentar.' }),
        { status: 504, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }

    const mpData = await mpRes.json() as {
      id?: number
      status?: string
      status_detail?: string
      error?: string
      message?: string
    }

    if (!mpRes.ok || !mpData.id) {
      console.error('mp-payment: MP payment error:', JSON.stringify(mpData))

      const method = creditsUsed > 0 ? 'mixed' : 'card'
      const paymentId = await upsertPayment({
        consultation_id: consultationId,
        patient_id: user.id,
        professional_id: consultation.professional_id,
        method,
        gross_amount: amount,
        credits_used: creditsUsed,
        charged_amount: chargedAmount,
        platform_fee: applicationFee,
        mp_fee_estimated: mpFeeEstimated,
        net_to_professional: netToProfessional,
        manual_settlement_amount: manualSettlementAmount,
        currency: 'ARS',
        ...comisionAplicada,
        ...descuentoAplicado,
        status: 'rejected',
        status_detail: mpData.status_detail ?? mpData.message ?? mpData.error ?? 'mp_request_failed',
        collector_id: account.mp_user_id,
      })

      // Nunca baja un turno que otro intento ya dejó pago (dos pestañas, mail
      // y push abiertos a la vez).
      await serviceSupabase
        .from('consultations')
        .update({ payment_status: 'rejected' })
        .eq('id', consultationId)
        .not('payment_status', 'in', '(paid,exempt,in_process,refunded)')

      return new Response(
        JSON.stringify({
          data: { paymentId, status: 'rejected', approved: false, statusDetail: mpData.status_detail ?? null, creditsUsed, chargedAmount },
          error: mpData.message ?? mpData.error ?? 'MercadoPago payment failed',
        }),
        { status: 502, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }

    const mpPaymentId = String(mpData.id)
    const mpStatus = mpData.status ?? 'unknown'
    const { paymentsStatus, consultationStatus } = mapMpStatus(mpStatus)
    const method = creditsUsed > 0 ? 'mixed' : 'card'

    const paymentId = await upsertPayment({
      consultation_id: consultationId,
      patient_id: user.id,
      professional_id: consultation.professional_id,
      mp_payment_id: mpPaymentId,
      method,
      gross_amount: amount,
      credits_used: creditsUsed,
      charged_amount: chargedAmount,
      platform_fee: applicationFee,
      mp_fee_estimated: mpFeeEstimated,
      net_to_professional: netToProfessional,
      manual_settlement_amount: manualSettlementAmount,
      currency: 'ARS',
      ...comisionAplicada,
      ...descuentoAplicado,
      status: paymentsStatus,
      status_detail: mpData.status_detail ?? '',
      collector_id: account.mp_user_id,
      ...(paymentsStatus === 'authorized' ? { authorized_at: new Date().toISOString() } : {}),
    })

    // Consulta inmediata cancelada mientras se reservaba (el paciente abandonó,
    // venció, la canceló el profesional): no queda plata retenida sobre una
    // consulta cancelada. Se libera en MP en el acto.
    if (paymentsStatus === 'authorized' && consultation.is_on_demand) {
      const { data: ahora } = await serviceSupabase
        .from('consultations').select('status').eq('id', consultationId).maybeSingle()
      if (ahora?.status === 'cancelled') {
        const liberar = await fetch(`${MP_API_BASE}/payments/${mpPaymentId}`, {
          method: 'PUT',
          headers: {
            Authorization: `Bearer ${sellerAccessToken}`,
            'Content-Type': 'application/json',
            'X-Idempotency-Key': await sha256Hex(`cancel-auth:${paymentId}:${mpPaymentId}`),
          },
          body: JSON.stringify({ status: 'cancelled' }),
          signal: AbortSignal.timeout(MP_TIMEOUT_MS),
        }).catch((e) => { console.error('mp-payment: liberar reserva de consulta cancelada:', e); return null })
        if (liberar?.ok) {
          await serviceSupabase.from('payments')
            .update({ status: 'cancelled', auth_cancelled_at: new Date().toISOString(), status_detail: 'consulta_cancelada' })
            .eq('id', paymentId)
          await cerrarReserva('liberado', paymentId, mpPaymentId)
        } else {
          console.error('mp-payment: quedó una reserva sobre una consulta cancelada:', consultationId, mpPaymentId)
          await cerrarReserva('aplicado', paymentId, mpPaymentId)
        }
        return new Response(
          JSON.stringify({ data: null, error: 'La consulta se canceló. No se te cobró nada.' }),
          { status: 409, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        )
      }
    }

    // El descuento queda usado si MP aprobó o reservó; si rechazó, vuelve a
    // estar disponible (salvo otro intento pendiente). Pendiente de revisión:
    // se anota el intento y lo cierra mp-webhook cuando MP resuelva.
    if (paymentsStatus === 'approved' || paymentsStatus === 'authorized') {
      await cerrarReserva('aplicado', paymentId, mpPaymentId)
    } else if (paymentsStatus === 'rejected') {
      await cerrarReserva('liberado', paymentId, mpPaymentId)
    } else {
      await cerrarReserva('pendiente', paymentId, mpPaymentId)
    }

    if (creditsUsed > 0) {
      const { error: ledgerErr } = await serviceSupabase.from('patient_credits').insert({
        patient_id: user.id,
        amount: -creditsUsed,
        reason: 'redeem',
        consultation_id: consultationId,
        payment_id: paymentId,
        note: 'Consumo parcial en pago mixto (créditos + tarjeta)',
      })
      if (ledgerErr) console.error('mp-payment: credits ledger insert error:', ledgerErr.message)
    }

    const consUpdate: Record<string, unknown> = {
      payment_status: consultationStatus,
      mp_payment_id: mpPaymentId,
    }
    if (consultationStatus === 'paid') {
      consUpdate.paid_at = new Date().toISOString()
      Object.assign(consUpdate, confirmedPatch(consultation.status))
    }
    // Una pre-autorización aprobada también confirma el turno: la plata está
    // reservada en la tarjeta y sólo falta capturarla al cerrar la consulta.
    if (paymentsStatus === 'authorized') {
      Object.assign(consUpdate, confirmedPatch(consultation.status))
    }

    // Un resultado que no es pago (rechazo, en revisión) no pisa un turno que
    // otro intento ya dejó pago.
    const noEsPago = consultationStatus === 'rejected' || consultationStatus === 'pending_payment'
    const { error: updateConsErr } = noEsPago
      ? await serviceSupabase
          .from('consultations')
          .update(consUpdate)
          .eq('id', consultationId)
          .not('payment_status', 'in', '(paid,exempt,in_process,refunded)')
      : await serviceSupabase
          .from('consultations')
          .update(consUpdate)
          .eq('id', consultationId)
    if (updateConsErr) console.error('mp-payment: consultation update error:', updateConsErr.message)

    return new Response(
      JSON.stringify({
        data: {
          paymentId,
          status: paymentsStatus,
          approved: paymentsStatus === 'approved',
          // El motivo que da MP (`cc_rejected_high_risk`, `pending_review_manual`,
          // …) es lo único que le permite al front decirle al paciente qué pasó
          // y qué hacer. Sin esto sólo se puede mostrar un genérico.
          statusDetail: mpData.status_detail ?? null,
          creditsUsed,
          chargedAmount,
          // Lo que decidió el servidor: el front lo puede mostrar tal cual.
          precioLista,
          descuentoSocio,
          montoConsulta: amount,
        },
        error: null,
      }),
      { headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    )
  } catch (err) {
    console.error('mp-payment error:', err)
    return new Response(
      JSON.stringify({
        data: null,
        error: err instanceof Error ? err.message : 'Internal server error',
      }),
      { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    )
  } finally {
    if (reservaSinCerrar && liberarReserva) await liberarReserva()
    if (cobroTomado && tokenDeCobro && soltarCobroAlFinal) {
      const { error } = await serviceSupabaseParaSoltar().rpc('soltar_cobro', { p_consulta: cobroTomado, p_token: tokenDeCobro })
      if (error) console.error('mp-payment: soltar_cobro error:', error.message)
    }
  }
})
