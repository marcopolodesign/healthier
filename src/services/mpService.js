/**
 * mpService.js — Mercado Pago split-payments integration service for Healthier
 *
 * All public methods return { data, error } — never throw.
 * DB reads use the Supabase JS client directly (service layer pattern).
 * Remote operations (tokenization, charges, refunds, OAuth) go through Edge
 * Functions — see /private/tmp .../scratchpad/spec-mp-split.md Sección C for
 * the exact contracts.
 *
 * IMPORTANT: @mercadopago/sdk-react must be installed before using the React
 * components that depend on this service:
 *   npm install @mercadopago/sdk-react
 */

import { supabase, toCamelCase } from '../lib/supabase'
import { callEdgeFunction } from '../lib/edgeFunction'
import { abreMpEnPestanaDeLaApp } from '../lib/enApp'

// ─── public API ──────────────────────────────────────────────────────────────

export const mpService = {
  /**
   * Returns the Mercado Pago public key for the CardPayment brick.
   * Always the PLATFORM's public key — the split-payments model tokenizes
   * client-side with the integrator's key and charges server-side with the
   * professional's OAuth access token (see spec Sección A.2).
   *
   * Priority:
   *   1. VITE_MP_PUBLIC_KEY env var (local dev / Vercel env)
   *   2. mp_accounts row for any professional (legacy fallback)
   *   3. Returns null — UI should show a graceful disabled state.
   */
  async getPaymentPlatformConfig() {
    try {
      const isProd = import.meta.env.VITE_MP_IS_PROD === 'true'
      const envKey = isProd
        ? import.meta.env.VITE_MP_PUBLIC_KEY_PROD
        : import.meta.env.VITE_MP_PUBLIC_KEY_SANDBOX
      const legacyKey = import.meta.env.VITE_MP_PUBLIC_KEY
      const resolvedKey = envKey || legacyKey
      if (resolvedKey) {
        return { data: { publicKey: resolvedKey, isProd }, error: null }
      }

      const { data, error } = await supabase
        .from('mp_accounts')
        .select('public_key')
        .not('public_key', 'is', null)
        .limit(1)
        .single()

      if (error || !data?.public_key) {
        return { data: null, error: error?.message ?? 'No MP public key configured' }
      }

      return { data: { publicKey: data.public_key }, error: null }
    } catch (err) {
      return { data: null, error: err.message }
    }
  },

  /**
   * Save a tokenized card via the `mp-save-card` Edge Function.
   * (Unchanged by the split-payments migration — see spec Sección C6.)
   *
   * @param {Object} params
   * @param {string} params.cardToken       - MP card token from CardPayment brick
   * @param {string} params.payerEmail      - email entered in the brick
   * @param {string} [params.payerDocType]  - e.g. "DNI"
   * @param {string} [params.payerDocNumber]
   * @returns {{ data: { id, cardBrand, lastFour, mpCustomerId, mpCardId } | null, error: string | null }}
   */
  async saveCard({ cardToken, payerEmail, payerDocType, payerDocNumber }) {
    try {
      // `userId` es obligatorio del otro lado (la función chequea que uno no
      // guarde tarjetas a nombre de otro) y no se mandaba: guardar una tarjeta
      // desde el Perfil fallaba SIEMPRE con "Missing required fields", después
      // de que el paciente cargara todos los datos.
      const { data: { session } } = await supabase.auth.getSession()
      const userId = session?.user?.id ?? null
      if (!userId) throw new Error('Tenés que volver a iniciar sesión para guardar una tarjeta.')

      const result = await callEdgeFunction('mp-save-card', {
        cardToken,
        payerEmail,
        userId,
        payerDocType: payerDocType ?? null,
        payerDocNumber: payerDocNumber ?? null,
      })
      return { data: toCamelCase(result), error: null }
    } catch (err) {
      return { data: null, error: err.message }
    }
  },

  /**
   * List the current user's saved payment methods.
   * Includes `mpCardId` — required client-side to re-tokenize with the CVV
   * before charging a saved card (spec Sección A.3 / D3).
   *
   * @returns {{ data: Array<{ id, cardBrand, lastFour, mpCardId, createdAt }> | null, error: string | null }}
   */
  async getMyCards() {
    try {
      const { data: { user } } = await supabase.auth.getUser()
      if (!user) return { data: [], error: null }

      const { data, error } = await supabase
        .from('payment_methods')
        .select('id, card_brand, last_four, mp_card_id, created_at')
        .eq('user_id', user.id)
        .order('created_at', { ascending: false })

      if (error) return { data: null, error: error.message }
      return { data: toCamelCase(data), error: null }
    } catch (err) {
      return { data: null, error: err.message }
    }
  },

  /**
   * Delete a saved payment method.
   * RLS policy ensures users can only delete their own rows.
   *
   * @param {string} id - UUID of the payment_methods row
   * @returns {{ data: true | null, error: string | null }}
   */
  async deleteCard(id) {
    try {
      const { error } = await supabase
        .from('payment_methods')
        .delete()
        .eq('id', id)

      if (error) return { data: null, error: error.message }
      return { data: true, error: null }
    } catch (err) {
      return { data: null, error: err.message }
    }
  },

  /**
   * Charge a consultation via the `mp-payment` Edge Function (contract C2).
   * The server ALWAYS derives amount/professional/fees from the consultation
   * row — never trust client-supplied amounts. The client only supplies the
   * single-use card token (or nothing, for a 100%-credits payment).
   *
   * @param {Object} params
   * @param {string} params.consultationId
   * @param {string} [params.cardToken]       - MP single-use card token (new card, or a saved card re-tokenized with the CVV)
   * @param {string} [params.paymentMethodId] - MP brand id ('visa'/'master'/...) — required together with cardToken
   * @param {string} [params.payerEmail]
   * @param {string} [params.savedCardId]     - payment_methods.id, for record-keeping only
   * @param {boolean} [params.useCredits]     - apply the patient's Healthy Credits balance first
   * @param {boolean} [params.authorizeOnly]  - on-demand pre-authorization (spec Sección D1): `capture:false`
   *                                            on MP's side — the card is only held, not charged, until
   *                                            `capturePayment` runs (or the `mp-capture` sweep cron does, as
   *                                            a backstop). Credit cards only — the server rejects debit /
   *                                            account_money and useCredits with a 422 when this is true.
   * @param {string} [params.description]
   * @returns {{ data: { paymentId, status, approved, creditsUsed, chargedAmount } | null, error: string | null }}
   */
  // orderId is mutually exclusive with consultationId — a medication-order
  // charge (no Healthy Credits, no pre-auth, always charged immediately).
  // emergencyId es el tercer destino posible, también excluyente: la
  // preautorización de una emergencia (siempre capture:false, la cobra la
  // plataforma). El monto no viaja — lo pone el servidor desde la base.
  // `bonificar`/`cobrar`: el interruptor del S.O.S. (sólo emergencyId). El
  // servidor decide con el mail de la sesión; para otra cuenta se ignoran.
  async createPayment({ consultationId, orderId, emergencyId, cardToken, paymentMethodId, payerEmail, savedCardId, useCredits = false, authorizeOnly = false, description, payerDocType, payerDocNumber, bonificar, cobrar }) {
    try {
      const result = await callEdgeFunction('mp-payment', {
        consultationId: consultationId ?? null,
        orderId: orderId ?? null,
        emergencyId: emergencyId ?? null,
        cardToken: cardToken ?? null,
        paymentMethodId: paymentMethodId ?? null,
        payerEmail: payerEmail ?? null,
        savedCardId: savedCardId ?? null,
        useCredits,
        authorizeOnly,
        description: description ?? 'Consulta Healthier',
        // DNI tipeado en el Brick (tarjeta nueva); null con tarjeta guardada,
        // donde el servidor cae al DNI del perfil.
        payerDocType: payerDocType ?? null,
        payerDocNumber: payerDocNumber ?? null,
        // Lo setea el SDK de MP en cuanto carga (identificador del dispositivo).
        // El servidor lo reenvía a MP como header `X-meli-session-id` — dato
        // que MP recomienda para que el antifraude no rechace dispositivos
        // legítimos.
        deviceId: (typeof window !== 'undefined' && window.MP_DEVICE_SESSION_ID) || null,
        ...(emergencyId && bonificar !== undefined ? { bonificar, cobrar } : {}),
      })
      return { data: toCamelCase(result), error: null }
    } catch (err) {
      return { data: null, error: err.message }
    }
  },

  /**
   * Captures a previously authorized pre-auth hold (mp-capture action=capture).
   * Called right after a professional finalizes an on-demand consultation
   * (spec Sección D2 — see consultationsService.finalize). Idempotent
   * server-side: safe to call even if the payment was already captured
   * (e.g. by the sweep cron backstop racing with this call).
   *
   * @param {string} consultationId
   * @returns {{ data: { status, capturedAt } | null, error: string | null }}
   */
  async capturePayment(consultationId) {
    try {
      const result = await callEdgeFunction('mp-capture', { action: 'capture', consultationId })
      return { data: toCamelCase(result), error: null }
    } catch (err) {
      return { data: null, error: err.message }
    }
  },

  /**
   * Cancels a pre-authorization hold without charging anything
   * (mp-capture action=cancel-auth). Used when the patient cancels an
   * on-demand request, the 10-minute matching window expires, or no
   * professional was available. Nothing is refunded because nothing was
   * ever captured — the card issuer releases the hold on its own.
   *
   * @param {string} consultationId
   * @returns {{ data: { status } | null, error: string | null }}
   */
  async cancelAuthorization(consultationId) {
    try {
      const result = await callEdgeFunction('mp-capture', { action: 'cancel-auth', consultationId })
      return { data: toCamelCase(result), error: null }
    } catch (err) {
      return { data: null, error: err.message }
    }
  },

  /**
   * Cobra la preautorización de una emergencia — el traslado se hizo.
   * (mp-capture action=capture-emergency). Idempotente del lado del servidor.
   * Si no hay reserva para cobrar (bonificada, o nunca se preautorizó)
   * devuelve `data.sinPago: true`: no es un error, el que cierra deja un
   * mensaje y llama a `cerrarEmergenciaSinPago`.
   */
  async capturarEmergencia(emergencyId) {
    try {
      const result = await callEdgeFunction('mp-capture', { action: 'capture-emergency', emergencyId })
      return { data: toCamelCase(result), error: null }
    } catch (err) {
      return { data: null, error: err.message }
    }
  },

  /**
   * Registra el cierre de una emergencia sin cobro: quién, cuándo y el mensaje
   * (mp-capture action=cerrar-sin-pago). El servidor lo niega si hay una
   * reserva autorizada. El estado (`completed`) lo escribe después quien cierra.
   */
  async cerrarEmergenciaSinPago(emergencyId, nota) {
    try {
      const result = await callEdgeFunction('mp-capture', { action: 'cerrar-sin-pago', emergencyId, nota })
      return { data: toCamelCase(result), error: null }
    } catch (err) {
      return { data: null, error: err.message }
    }
  },

  /**
   * Farmacia — "Solicitar receta" / "Ya tengo receta" (migración 254). Cobra la
   * reserva del pedido cuando la receta quedó resuelta. El servidor re-valida
   * todo (receta emitida y vigente, permisos) y contesta 422 si falta algo.
   */
  async capturarPedidoFarmacia(orderId) {
    try {
      const result = await callEdgeFunction('mp-capture', { action: 'capture-pharmacy-order', orderId })
      return { data: toCamelCase(result), error: null }
    } catch (err) {
      return { data: null, error: err.message }
    }
  },

  /** Libera la reserva del pedido de farmacia y lo cancela (no se cobra). */
  async liberarPedidoFarmacia(orderId, motivo) {
    try {
      const result = await callEdgeFunction('mp-capture', { action: 'cancel-pharmacy-order', orderId, motivo })
      return { data: toCamelCase(result), error: null }
    } catch (err) {
      return { data: null, error: err.message }
    }
  },

  /**
   * El paciente cancela su emergencia. Qué pasa con la plata lo decide el
   * servidor con el estado de la base: sin ambulancia asignada se libera la
   * reserva (`cobrado: false`); con ambulancia asignada se cobra igual
   * (`cobrado: true, monto`). Ya llegó / terminó / cancelada → error.
   */
  async cancelarEmergencia(emergencyId, esperado) {
    try {
      const result = await callEdgeFunction('mp-capture', { action: 'cancel-emergency', emergencyId, esperado })
      return { data: toCamelCase(result), error: null }
    } catch (err) {
      return { data: null, error: err.message }
    }
  },

  /**
   * Pide a `mp-connect` la URL de autorización de Mercado Pago con la sesión
   * del profesional (JWT). El servidor arma el `state` con el usuario de la
   * sesión — por eso no recibe ningún id: desde el 2026-10-23 un link armado
   * con `?professionalId=` ya no inicia el OAuth (era un hueco: cualquiera
   * podía vincular su cuenta de MP al perfil de otro).
   *
   * @returns {Promise<{ data: string|null, error: string|null }>}
   */
  async getMpConnectUrl() {
    try {
      // Dentro de una app que abre MP en una pestaña integrada (marca en el
      // user agent, ver mobile/app/(pro)/web.tsx), el callback vuelve a la app.
      const body = { action: 'authorize' }
      if (abreMpEnPestanaDeLaApp()) body.vuelta = 'app'
      const result = await callEdgeFunction('mp-connect', body)
      if (!result?.url) throw new Error('No recibimos el enlace de Mercado Pago')
      return { data: result.url, error: null }
    } catch (err) {
      return { data: null, error: err.message }
    }
  },

  /**
   * Intentos de conectar Mercado Pago (migración 270) — para el super admin.
   * Sin `professionalId`: los de los últimos `dias` de todos los profesionales.
   *
   * @returns {Promise<{ data: Array, error: string|null }>}
   */
  async getIntentosConexion({ professionalId = null, dias = 30, limite = 1000 } = {}) {
    try {
      const desde = new Date(Date.now() - dias * 24 * 60 * 60 * 1000).toISOString()
      let q = supabase
        .from('mp_conexion_intentos')
        .select('id, professional_id, origen, vuelta, estado, error, iniciado_at, volvio_at')
        .gte('iniciado_at', desde)
        .order('iniciado_at', { ascending: false })
        .limit(limite)
      if (professionalId) q = q.eq('professional_id', professionalId)
      const { data, error } = await q
      if (error) throw error
      return { data: data ?? [], error: null }
    } catch (err) {
      return { data: [], error: err.message }
    }
  },

  /**
   * Disconnects the current professional's MercadoPago account
   * (mp-connect?action=disconnect — spec C1). Marks mp_accounts.active=false
   * and professional_profiles.mp_connected=false server-side.
   */
  async disconnectMp() {
    try {
      await callEdgeFunction('mp-connect', { action: 'disconnect' })
      return { data: true, error: null }
    } catch (err) {
      return { data: null, error: err.message }
    }
  },

  /**
   * Check whether a professional can receive paid bookings.
   * Source of truth: professional_profiles.mp_connected (denormalized by
   * mp-connect / disconnect — avoids exposing mp_accounts via RLS to the
   * booking UI). Falls back to mp_accounts.active if the column read fails.
   *
   * Returns { data: { connected: boolean, email: string|null }, error }
   */
  async getConnectionStatus(professionalId) {
    try {
      const { data, error } = await supabase
        .from('professional_profiles')
        .select('mp_connected')
        .eq('user_id', professionalId)
        .maybeSingle()

      if (!error && data) {
        return { data: { connected: !!data.mp_connected, email: null }, error: null }
      }

      // Fallback for environments where the column isn't populated yet
      const { data: acc, error: accErr } = await supabase
        .from('mp_accounts')
        .select('id, active')
        .eq('professional_id', professionalId)
        .maybeSingle()
      if (accErr) return { data: { connected: false, email: null }, error: accErr.message }
      return { data: { connected: !!(acc && acc.active !== false), email: null }, error: null }
    } catch (err) {
      return { data: { connected: false, email: null }, error: err.message }
    }
  },

  /**
   * Current patient's Healthy Credits balance (patient_credits ledger,
   * via the get_credit_balance() SECURITY DEFINER function).
   * @returns {{ data: number, error: string|null }}
   */
  async getCreditBalance() {
    try {
      const { data: { user } } = await supabase.auth.getUser()
      if (!user) return { data: 0, error: null }
      const { data, error } = await supabase.rpc('get_credit_balance', { p_patient: user.id })
      if (error) return { data: 0, error: error.message }
      return { data: Number(data) || 0, error: null }
    } catch (err) {
      return { data: 0, error: err.message }
    }
  },

  /**
   * Requests a refund-to-credits for a cancelled consultation, only if the
   * cancellation happens ≥ platform_settings.refund_window_business_hours
   * before scheduled_at (mp-refund action=cancel-refund).
   *
   * IMPORTANT: refunds are NEVER automatic (product rule, 2026-07-24). This
   * only creates a pending request (payments.refund_request_status='pending')
   * — no Healthy Credits are issued yet. A super_admin must review it via
   * `approveRefund` / `rejectRefund`. Callers should also call
   * consultationsService.cancel() for the booking status itself — this only
   * handles the financial side.
   */
  async requestCancelRefund(consultationId) {
    try {
      const result = await callEdgeFunction('mp-refund', { action: 'cancel-refund', consultationId })
      return { data: toCamelCase(result), error: null }
    } catch (err) {
      return { data: null, error: err.message }
    }
  },

  /**
   * Super admin approves a pending refund request — issues Healthy Credits
   * and marks the payment/consultation as refunded
   * (mp-refund action=approve-refund).
   */
  async approveRefund(paymentId) {
    try {
      const result = await callEdgeFunction('mp-refund', { action: 'approve-refund', paymentId })
      return { data: toCamelCase(result), error: null }
    } catch (err) {
      return { data: null, error: err.message }
    }
  },

  /**
   * Super admin rejects a pending refund request — no credits issued
   * (mp-refund action=reject-refund).
   */
  async rejectRefund(paymentId, reason) {
    try {
      const result = await callEdgeFunction('mp-refund', { action: 'reject-refund', paymentId, reason: reason ?? null })
      return { data: toCamelCase(result), error: null }
    } catch (err) {
      return { data: null, error: err.message }
    }
  },

  /**
   * Patient asks to convert an already-approved Healthy Credits refund into
   * a real Mercado Pago refund (mp-refund action=request-mp-conversion).
   */
  async requestMpConversion(consultationId) {
    try {
      const result = await callEdgeFunction('mp-refund', { action: 'request-mp-conversion', consultationId })
      return { data: toCamelCase(result), error: null }
    } catch (err) {
      return { data: null, error: err.message }
    }
  },

  /**
   * Devolución directa del super admin, fuera del flujo de cancelación del
   * paciente (mp-refund action=force-refund).
   *
   * Existe porque el camino normal arranca con el paciente cancelando **antes**
   * del turno, y eso deja sin salida a los casos que más se devuelven en la
   * práctica: el profesional no apareció, la llamada se cayó, el reclamo llega
   * después. El motivo es obligatorio y queda asentado.
   *
   * `tipo`: 'mp' devuelve la plata, 'credito' acredita Healthy Credits.
   */
  async forceRefund(paymentId, reason, tipo = 'mp') {
    try {
      const result = await callEdgeFunction('mp-refund', { action: 'force-refund', paymentId, reason, tipo })
      return { data: toCamelCase(result), error: null }
    } catch (err) {
      return { data: null, error: err.message }
    }
  },

  /**
   * Super admin approves a pending "convert credits → MP refund" request
   * (mp-refund action=approve-mp-conversion).
   */
  async approveMpConversion(paymentId) {
    try {
      const result = await callEdgeFunction('mp-refund', { action: 'approve-mp-conversion', paymentId })
      return { data: toCamelCase(result), error: null }
    } catch (err) {
      return { data: null, error: err.message }
    }
  },
}
