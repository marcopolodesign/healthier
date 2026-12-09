/**
 * mp-webhook — MercadoPago Payment Notifications
 *
 * POST /mp-webhook
 *   Receives MP payment/merchant_order notifications.
 *   Verifies the X-Signature header (HMAC-SHA256) — unchanged infra, still the
 *   platform application's own webhook secret even though payments are now
 *   created with the seller's OAuth token (SECCIÓN A.7).
 *   On payment.updated: fetches the payment from the MP API and updates both
 *   `consultations.payment_status` and the matching `payments` row.
 *
 * MP status → our status mapping:
 *   consultations.payment_status : payments.status
 *   approved                          → paid            : approved
 *   authorized (on-demand pre-auth)   → in_process       : authorized
 *   cancelled, when the payment was previously "authorized" (pre-auth
 *     released — on-demand abandonment/timeout, SECCIÓN C2) → pending_payment : cancelled
 *   rejected / cancelled (any other case) → rejected      : rejected
 *   refunded / charged_back           → refunded         : refunded
 *   in_process / pending / others     → in_process       : pending
 *
 * On-demand pre-authorization (SECCIÓN C2/C3, 2026-07-27): a payment can go
 * pending → authorized → approved (captured) OR authorized → cancelled
 * (released). This webhook mirrors mp-payment/mp-capture's writes as a
 * reconciliation backstop, and is careful never to downgrade an
 * already-captured/approved payment on a stale/out-of-order webhook delivery
 * (e.g. an "authorized" event arriving after the payment was already
 * captured) — those events are logged and otherwise ignored.
 *
 * Fetching the payment: payments created with a seller's OAuth token may not
 * be fetchable with the platform's own access_token (SECCIÓN A.8-d, empirical
 * verification pending in sandbox). We look up our own `payments` row by
 * mp_payment_id first — if found, fetch using that professional's (refreshed)
 * seller token; otherwise fall back to the platform token. Whichever succeeds
 * first wins.
 */

import { cerrarDescuentoPorConsulta } from "../_shared/descuentoSocio.ts";
import { validarAvisoMp } from "../_shared/firmaMp.ts";
import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { ensureFreshMpToken, PAYMENT_REFRESH_MARGIN_MS } from "../_shared/mpRefresh.ts";
import { ensureFreshPharmacyMpToken } from "../_shared/pharmacyMpRefresh.ts";
import { ensureFreshEmergencyMpToken } from "../_shared/emergencyMpRefresh.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-signature, x-request-id",
};

const IS_PROD = Deno.env.get("MP_IS_PROD") === "true";
const MP_WEBHOOK_SECRET = Deno.env.get("MP_WEBHOOK_SECRET")!;
const MP_PLATFORM_ACCESS_TOKEN = IS_PROD
  ? Deno.env.get("MP_ACCESS_TOKEN_PROD")!
  : Deno.env.get("MP_ACCESS_TOKEN_SANDBOX")!;

// ─── Helpers ─────────────────────────────────────────────────────────────────

// La firma del aviso se valida en `_shared/firmaMp.ts` (validarAvisoMp).

interface MpStatusMapping {
  consultationStatus: "paid" | "rejected" | "refunded" | "in_process" | "pending_payment" | null;
  paymentsStatus: "approved" | "rejected" | "refunded" | "pending" | "authorized" | "cancelled";
  /** true = stale/out-of-order event relative to our current DB status — do not write anything. */
  skip?: boolean;
}

/**
 * Maps an MP payment status to our internal vocabularies. `currentStatus` is
 * our own `payments.status` as it stands in the DB *before* this webhook is
 * applied (null if we have no matching row yet) — needed to disambiguate
 * MP's "cancelled" (which means different things depending on whether a
 * pre-authorization existed) and to guard against downgrading an
 * already-captured/approved payment on a stale event.
 */
function mapMpStatus(mpStatus: string, currentStatus: string | null): MpStatusMapping {
  // Never let an out-of-order event downgrade a payment that's already
  // captured/approved — approved is a terminal success state here.
  if (currentStatus === "approved" && mpStatus !== "approved" && mpStatus !== "refunded" && mpStatus !== "charged_back") {
    return { consultationStatus: null, paymentsStatus: "approved", skip: true };
  }

  // Un intento que cancelamos nosotros (reintento de una consulta inmediata,
  // cancel-auth, consulta cancelada): un aviso que llega después y no es un
  // cobro no lo revive ni toca el descuento — eso lo cerró quien lo canceló.
  if (currentStatus === "cancelled" && mpStatus !== "approved" && mpStatus !== "authorized") {
    return { consultationStatus: null, paymentsStatus: "cancelled", skip: true };
  }

  switch (mpStatus) {
    case "approved":
      return { consultationStatus: "paid", paymentsStatus: "approved" };
    case "authorized":
      // On-demand pre-authorization reserved on the card, not captured yet.
      return { consultationStatus: "in_process", paymentsStatus: "authorized" };
    case "cancelled":
      // A pre-authorization that gets cancelled is a clean release, not a
      // decline — never mark it "rejected" (SECCIÓN C3).
      if (currentStatus === "authorized") {
        return { consultationStatus: "pending_payment", paymentsStatus: "cancelled" };
      }
      return { consultationStatus: "rejected", paymentsStatus: "rejected" };
    case "rejected":
      return { consultationStatus: "rejected", paymentsStatus: "rejected" };
    case "refunded":
    case "charged_back":
      return { consultationStatus: "refunded", paymentsStatus: "refunded" };
    default:
      // in_process, pending, in_mediation, etc. — MP TODAVÍA NO DIJO QUE SÍ.
      // Antes esto escribía `in_process` en la consulta, el mismo valor que
      // una pre-autorización aprobada: desde la migración 262 eso dispara el
      // mail "Turno confirmado" y deja confirmar el turno. Mismo criterio que
      // `mapMpStatus` de mp-payment: sigue `pending_payment` hasta que MP
      // apruebe o rechace. Una pre-autorización ya concedida no se baja.
      if (currentStatus === "authorized") {
        return { consultationStatus: null, paymentsStatus: "authorized", skip: true };
      }
      return { consultationStatus: "pending_payment", paymentsStatus: "pending" };
  }
}

interface MpFeeDetail {
  type?: string;
  amount?: number;
}

interface MpPayment {
  id: number;
  status: string;
  status_detail?: string;
  external_reference?: string; // consultationId
  collector_id?: number;
  transaction_amount?: number;
  currency_id?: string;
  date_approved?: string;
  money_release_date?: string;
  transaction_details?: { net_received_amount?: number };
  fee_details?: MpFeeDetail[];
  charges_details?: MpFeeDetail[];
}

function extractMpFeeActual(payment: MpPayment): number | null {
  const fromFeeDetails = payment.fee_details?.find((f) => f.type === "mercadopago_fee")?.amount;
  if (typeof fromFeeDetails === "number") return fromFeeDetails;

  const fromCharges = payment.charges_details?.find(
    (f) => f.type?.toLowerCase().includes("mercadopago_fee")
  )?.amount;
  if (typeof fromCharges === "number") return fromCharges;

  return null;
}

// ─── Handler ─────────────────────────────────────────────────────────────────

serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  if (req.method !== "POST") {
    return new Response(JSON.stringify({ error: "Method not allowed" }), {
      status: 405,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }

  try {
    const body = (await req.json()) as {
      type?: string;
      action?: string;
      data?: { id?: string | number };
      id?: string | number;
    };

    const notificationType = body.type ?? body.action ?? "";
    const notificationId = String(body.id ?? body.data?.id ?? "");

    // MP firma `data.id` — el id del RECURSO (el pago), que llega en la query
    // (`?data.id=...`) — y no `body.id`, que es el id del EVENTO. Hasta el
    // 2026-11-02 se firmaba con `body.id`: todo aviso de pago daba 401 y nunca
    // se guardaron el neto real, la comisión de MP ni la fecha de liberación.
    // Si el id es alfanumérico MP lo firma en minúscula.
    const signedDataId = String(
      new URL(req.url).searchParams.get("data.id") ?? body.data?.id ?? notificationId,
    ).toLowerCase();

    // ── Signature verification ───────────────────────────────────────────────
    // `validarAvisoMp` (_shared/firmaMp.ts) además de la firma exige que el
    // `data.id` del cuerpo sea el firmado de la query y que el `ts` no tenga
    // (la antigüedad de ts no se exige: ver _shared/firmaMp.ts).
    const queryDataId = new URL(req.url).searchParams.get("data.id");
    if (MP_WEBHOOK_SECRET) {
      const aviso = await validarAvisoMp({
        secret: MP_WEBHOOK_SECRET,
        xSignature: req.headers.get("x-signature"),
        xRequestId: req.headers.get("x-request-id"),
        queryDataId,
        bodyDataId: body.data?.id != null ? String(body.data.id) : null,
      });
      if (!aviso.ok) {
        console.warn(`mp-webhook: aviso rechazado (${aviso.motivo}) data.id=${signedDataId}`);
        return new Response(JSON.stringify({ error: "Invalid signature", motivo: aviso.motivo }), {
          status: 401,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
    }
    // If MP_WEBHOOK_SECRET is not set (dev/test), skip verification

    // ── Only handle payment notifications ───────────────────────────────────
    if (
      notificationType !== "payment" &&
      notificationType !== "payment.updated" &&
      notificationType !== "payment.created"
    ) {
      return new Response(JSON.stringify({ received: true }), {
        status: 200,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // El pago que se procesa es el firmado (ya se verificó que coincide con el cuerpo).
    const paymentId = String(queryDataId ?? body.data?.id ?? notificationId);
    if (!paymentId) {
      return new Response(JSON.stringify({ error: "Missing payment id" }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const supabase = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!
    );

    // ── Look up our own payments row first — lets us fetch with the seller's
    //    own OAuth token, which is very likely required for a payment created
    //    under that seller's account (SECCIÓN A.8-d — unverified in sandbox yet).
    const { data: existingPaymentRow } = await supabase
      .from("payments")
      .select("id, consultation_id, professional_id, order_id, pharmacy_id, emergency_provider_id, status")
      .eq("mp_payment_id", paymentId)
      .maybeSingle();

    let sellerAccessToken: string | null = null;
    if (existingPaymentRow?.professional_id) {
      const { data: mpAccount } = await supabase
        .from("mp_accounts")
        .select("professional_id, access_token, refresh_token, expires_at, active")
        .eq("professional_id", existingPaymentRow.professional_id)
        .eq("active", true)
        .maybeSingle();

      if (mpAccount) {
        const refreshResult = await ensureFreshMpToken(supabase, mpAccount, PAYMENT_REFRESH_MARGIN_MS);
        sellerAccessToken = refreshResult.accessToken;
      }
    } else if (existingPaymentRow?.pharmacy_id) {
      const { data: pharmacyMpAccount } = await supabase
        .from("pharmacy_mp_accounts")
        .select("pharmacy_id, access_token, refresh_token, expires_at, active")
        .eq("pharmacy_id", existingPaymentRow.pharmacy_id)
        .eq("active", true)
        .maybeSingle();

      if (pharmacyMpAccount) {
        const refreshResult = await ensureFreshPharmacyMpToken(supabase, pharmacyMpAccount, PAYMENT_REFRESH_MARGIN_MS);
        sellerAccessToken = refreshResult.accessToken;
      }
    } else if (existingPaymentRow?.emergency_provider_id) {
      // Emergencias cobradas a la cuenta del prestador (migración 241).
      const { data: cuenta } = await supabase
        .from("emergency_provider_mp_accounts")
        .select("provider_id, access_token, refresh_token, expires_at, active")
        .eq("provider_id", existingPaymentRow.emergency_provider_id)
        .maybeSingle();

      if (cuenta) {
        const refreshResult = await ensureFreshEmergencyMpToken(supabase, cuenta, PAYMENT_REFRESH_MARGIN_MS);
        sellerAccessToken = refreshResult.accessToken;
      }
    }

    // ── Fetch payment details from MP — try seller token first, then platform token.
    let payment: MpPayment | null = null;
    for (const token of [sellerAccessToken, MP_PLATFORM_ACCESS_TOKEN].filter(Boolean) as string[]) {
      const mpRes = await fetch(`https://api.mercadopago.com/v1/payments/${paymentId}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (mpRes.ok) {
        payment = (await mpRes.json()) as MpPayment;
        break;
      }
      console.warn(`mp-webhook: fetch with ${token === sellerAccessToken ? "seller" : "platform"} token failed (${mpRes.status})`);
    }

    if (!payment) {
      console.error("mp-webhook: could not fetch payment from MP with any available token");
      return new Response(
        JSON.stringify({ error: "Failed to fetch payment from MP" }),
        { status: 502, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    const currentStatus = existingPaymentRow?.status ?? null;
    const mapping = mapMpStatus(payment.status, currentStatus);
    const entityId = payment.external_reference
      ?? existingPaymentRow?.order_id
      ?? existingPaymentRow?.consultation_id
      ?? null;

    if (!entityId) {
      console.warn("mp-webhook: payment has no external_reference and no matching payments row", paymentId);
      return new Response(
        JSON.stringify({ received: true, warning: "no external_reference" }),
        { status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    // Entity type must be established independent of whether a `payments`
    // row already exists — the row can legitimately not exist yet if this
    // webhook raced mp-payment's own write (see the reconciliation fallback
    // below), and guessing the type from a possibly-absent row silently
    // routes an order's webhook down the consultation-update path (a no-op
    // UPDATE, no error) instead of ever marking it paid.
    let isOrderPayment: boolean;
    if (existingPaymentRow) {
      isOrderPayment = !!existingPaymentRow.order_id;
    } else {
      const { data: orderMatch } = await supabase
        .from("medication_orders")
        .select("id")
        .eq("id", entityId)
        .maybeSingle();
      isOrderPayment = !!orderMatch;
    }

    if (mapping.skip) {
      console.log(
        `mp-webhook: ignoring stale/out-of-order event (mp status=${payment.status}, current DB status=${currentStatus}) for ${isOrderPayment ? "order" : "consultation"} ${entityId}`
      );
      return new Response(
        JSON.stringify({ received: true, skipped: true }),
        { status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    const { consultationStatus, paymentsStatus } = mapping;
    // false = aviso de un intento viejo: la consulta no se toca (ver abajo).
    let escribir = true;
    const mpFeeActual = extractMpFeeActual(payment);

    if (isOrderPayment) {
      // ── Medication order: only payment_status matters, no order/consultation
      //    workflow-state confirmation to do here.
      // Solicitar receta / Ya tengo receta (migración 254): el pedido puede estar
      // 'autorizado' (retenido a la espera de la receta). Un aviso de MP no lo
      // baja a 'no_pagado' ni lo pisa: `authorized` lo deja retenido, y el
      // `cancelled` de una retención lo cancela entero (mp-capture hace lo mismo
      // cuando la libera él; acá se concilia si la liberó MP o alguien desde MP).
      const { data: pedidoActual } = await supabase
        .from("medication_orders")
        .select("payment_status, status")
        .eq("id", entityId)
        .maybeSingle();
      const pedidoRetenido = pedidoActual?.payment_status === "autorizado";

      let orderUpdate: Record<string, unknown> | null;
      if (pedidoRetenido && paymentsStatus === "authorized") {
        orderUpdate = null; // ya está retenido: nada que escribir
      } else if (pedidoRetenido && paymentsStatus === "cancelled") {
        orderUpdate = {
          payment_status: "no_pagado",
          status: "cancelado",
          cancellation_reason: "Se liberó la retención del pago. No se te cobró nada.",
          receta_estado: "rechazada",
        };
      } else if (pedidoRetenido && paymentsStatus === "approved") {
        // Una captura sobre un pedido retenido sólo lo pasa a pagado si la receta
        // está resuelta, con la MISMA validación que mp-capture. Si MP lo capturó
        // por otro lado (desde su panel) sin receta, el pedido sigue retenido y
        // queda en el log para que lo revise el equipo: un remedio con receta no
        // se manda a preparar sin receta.
        const { data: faltan, error: e1 } = await supabase.rpc("farmacia_atar_items_solicitados", { p_order: entityId });
        const { data: sinResolver, error: e2 } = await supabase.rpc("farmacia_items_receta_sin_resolver", { p_order: entityId });
        const { data: sinReceta, error: e3 } = await supabase.rpc("farmacia_items_sin_receta", { p_order: entityId });
        const resuelta = !e1 && !e2 && !e3 && !((faltan as number) > 0)
          && (sinResolver ?? []).length === 0 && (sinReceta ?? []).length === 0;
        if (resuelta) {
          orderUpdate = { payment_status: "pagado", receta_estado: "resuelta", receta_resuelta_at: new Date().toISOString() };
        } else {
          console.error(`mp-webhook: pedido retenido ${entityId} capturado en MP sin receta resuelta — queda retenido para revisión`);
          orderUpdate = null;
        }
      } else if (pedidoRetenido) {
        orderUpdate = null; // pending / in_process sobre una retención: no se toca
      } else if (paymentsStatus === "authorized") {
        // Una pre-autorización que MP dejó en revisión y aprobó después: si el
        // pedido lleva items con receta por resolver, pasa a retenido. Sólo desde
        // 'no_pagado' (nunca pisa lo que ya escribió mp-payment) y nunca lo baja.
        const { count } = await supabase
          .from("medication_order_items")
          .select("id", { count: "exact", head: true })
          .eq("order_id", entityId)
          .not("receta_via", "is", null);
        orderUpdate = null;
        if ((count ?? 0) > 0) {
          const { error } = await supabase.from("medication_orders")
            .update({ payment_status: "autorizado", autorizado_at: new Date().toISOString(), receta_estado: "pendiente" })
            .eq("id", entityId)
            .eq("payment_status", "no_pagado");
          if (error) {
            console.error("mp-webhook: medication_orders update (autorizado) error:", error);
            return new Response(
              JSON.stringify({ error: "DB update failed", detail: error.message }),
              { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } }
            );
          }
        }
      } else if (paymentsStatus === "approved") {
        // Un pedido con items de "Pedir receta" no pasa a pagado por un aviso de
        // cobro si la receta no está resuelta (MP cobró en el acto, una reserva
        // que quedó en revisión y MP aprobó directo, o el aviso llegó antes de la
        // devolución): mp-payment lo devuelve en el acto y, si no pudo, el barrido de
        // mp-capture devuelve todo cobro aprobado de un pedido con receta que no
        // quedó pagado.
        const { count: conReceta } = await supabase
          .from("medication_order_items")
          .select("id", { count: "exact", head: true })
          .eq("order_id", entityId)
          .not("receta_via", "is", null);
        let resuelta = true;
        if ((conReceta ?? 0) > 0) {
          const { data: faltan, error: e1 } = await supabase.rpc("farmacia_atar_items_solicitados", { p_order: entityId });
          const { data: sinResolver, error: e2 } = await supabase.rpc("farmacia_items_receta_sin_resolver", { p_order: entityId });
          const { data: sinReceta, error: e3 } = await supabase.rpc("farmacia_items_sin_receta", { p_order: entityId });
          resuelta = !e1 && !e2 && !e3 && !((faltan as number) > 0)
            && (sinResolver ?? []).length === 0 && (sinReceta ?? []).length === 0;
        }
        if (resuelta) {
          orderUpdate = { payment_status: "pagado" };
        } else {
          console.error(`mp-webhook: cobro aprobado de un pedido con receta sin resolver ${entityId} — no se marca pagado`);
          orderUpdate = null;
        }
      } else {
        orderUpdate = { payment_status: "no_pagado" };
      }
      // Un aviso de un pago VIEJO del pedido (uno devuelto, antes de reintentar
      // con otra tarjeta) no mueve el pedido: el que manda es el último pago.
      if (orderUpdate && existingPaymentRow?.id) {
        const { data: ultimo } = await supabase
          .from("payments")
          .select("id")
          .eq("order_id", entityId)
          .order("created_at", { ascending: false })
          .limit(1)
          .maybeSingle();
        if (ultimo?.id && ultimo.id !== existingPaymentRow.id) orderUpdate = null;
      }
      // 'no_pagado' nunca pisa un pedido retenido (carrera con mp-payment: el
      // aviso leyó el pedido antes de que se escribiera 'autorizado').
      const { error: orderUpdateErr } = orderUpdate
        ? (orderUpdate.payment_status === "no_pagado" && !orderUpdate.status
          ? await supabase.from("medication_orders").update(orderUpdate).eq("id", entityId).neq("payment_status", "autorizado")
          : await supabase.from("medication_orders").update(orderUpdate).eq("id", entityId))
        : { error: null };
      if (orderUpdateErr) {
        console.error("mp-webhook: medication_orders update error:", orderUpdateErr);
        return new Response(
          JSON.stringify({ error: "DB update failed", detail: orderUpdateErr.message }),
          { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } }
        );
      }
    } else {
      // ── Update consultations ─────────────────────────────────────────────────
      const consUpdate: Record<string, unknown> = {
        payment_status: consultationStatus,
        mp_payment_id: String(payment.id),
      };
      if (consultationStatus === "paid" && payment.date_approved) {
        consUpdate.paid_at = payment.date_approved;
      }

      // Un aviso que NO es de pago aprobado (pendiente, rechazado) nunca baja
      // un turno que ya quedó pago, ni lo mueve si viene de un intento viejo:
      // con `pending_payment` el turno vuelve a ser cobrable (migración 262),
      // así que pisarlo permitiría un segundo cobro. Mismo criterio que el
      // pedido de farmacia de arriba: manda el último pago.
      if (consultationStatus === "pending_payment" || consultationStatus === "rejected") {
        // mp-payment reusa la fila de `payments` en un reintento y le cambia el
        // mp_payment_id: el aviso de un intento viejo puede no encontrar fila.
        // La consulta guarda el mp_payment_id del intento vigente: si el aviso
        // es de otro, no se toca (tampoco baja una pre-autorización viva).
        const { data: consActual } = await supabase
          .from("consultations")
          .select("mp_payment_id")
          .eq("id", entityId)
          .maybeSingle();
        if (consActual?.mp_payment_id && consActual.mp_payment_id !== String(payment.id)) escribir = false;
        if (escribir && existingPaymentRow?.id) {
          const { data: ultimo } = await supabase
            .from("payments")
            .select("id")
            .eq("consultation_id", entityId)
            .order("created_at", { ascending: false })
            .limit(1)
            .maybeSingle();
          if (ultimo?.id && ultimo.id !== existingPaymentRow.id) escribir = false;
        }
      }
      const { error: consUpdateErr } = !escribir
        ? { error: null }
        : (consultationStatus === "pending_payment" || consultationStatus === "rejected")
          ? await supabase
              .from("consultations")
              .update(consUpdate)
              .eq("id", entityId)
              .not("payment_status", "in", "(paid,exempt,refunded)")
          : await supabase
              .from("consultations")
              .update(consUpdate)
              .eq("id", entityId);

      if (consUpdateErr) {
        console.error("mp-webhook: consultations update error:", consUpdateErr);
        return new Response(
          JSON.stringify({ error: "DB update failed", detail: consUpdateErr.message }),
          { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } }
        );
      }

      // Pagar un turno agendado es lo que lo confirma. `status` y `payment_status`
      // son columnas distintas y hasta acá el webhook sólo movía la segunda: el
      // turno se cobraba y le seguía apareciendo "Pendiente" al profesional,
      // porque el badge de la agenda lee `status`.
      //
      // Va como update aparte y filtrado por `status = 'pending'` — el estado con
      // el que nace un turno pago en PaymentPage. Así es idempotente frente a
      // webhooks repetidos y no pisa un turno ya empezado, terminado o cancelado
      // si el evento llega tarde. Mismo criterio que `confirmedPatch` en
      // mp-payment, que es el otro camino por el que un turno se paga.
      if (consultationStatus === "paid") {
        const { error: confirmErr } = await supabase
          .from("consultations")
          .update({ status: "confirmed" })
          .eq("id", entityId)
          .eq("status", "pending");
        if (confirmErr) console.error("mp-webhook: consultation confirm error:", confirmErr.message);
      }
    }

    // ── Update the matching payments row ─────────────────────────────────────
    const paymentUpdate: Record<string, unknown> = {
      status: paymentsStatus,
      status_detail: payment.status_detail ?? null,
      mp_payment_id: String(payment.id),
    };
    // On-demand pre-auth lifecycle timestamps — only set on the actual transition
    // so repeat webhook deliveries don't clobber an earlier, more accurate value.
    if (paymentsStatus === "authorized" && currentStatus !== "authorized") {
      paymentUpdate.authorized_at = new Date().toISOString();
    }
    if (paymentsStatus === "cancelled" && currentStatus === "authorized") {
      paymentUpdate.auth_cancelled_at = new Date().toISOString();
    }
    if (paymentsStatus === "approved" && currentStatus === "authorized") {
      // Was a pre-auth, now captured (either via mp-capture or directly by MP).
      paymentUpdate.captured_at = payment.date_approved ?? new Date().toISOString();
    }
    if (mpFeeActual !== null) paymentUpdate.mp_fee_actual = mpFeeActual;
    // Lo que MP realmente acredita y cuándo lo libera. Es el número que el
    // profesional ve en su app de MP, y el único con el que puede conciliar.
    if (typeof payment.transaction_details?.net_received_amount === "number") {
      paymentUpdate.mp_net_received_amount = payment.transaction_details.net_received_amount;
    }
    if (payment.money_release_date) paymentUpdate.mp_money_release_date = payment.money_release_date;
    if (payment.collector_id) paymentUpdate.collector_id = String(payment.collector_id);

    let paymentUpdateErr = null as { message: string } | null;

    if (existingPaymentRow) {
      const { error } = await supabase.from("payments").update(paymentUpdate).eq("id", existingPaymentRow.id);
      paymentUpdateErr = error;
    } else {
      // Fallback: match by consultation_id/order_id (now reliably known via
      // isOrderPayment, resolved above) on the most recent pending/rejected
      // row still missing mp_payment_id — webhook arrived before
      // mp-payment's own write.
      const { data: fallbackRow } = await supabase
        .from("payments")
        .select("id")
        .eq(isOrderPayment ? "order_id" : "consultation_id", entityId)
        .is("mp_payment_id", null)
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();

      if (fallbackRow) {
        const { error } = await supabase.from("payments").update(paymentUpdate).eq("id", fallbackRow.id);
        paymentUpdateErr = error;
      } else {
        console.warn(`mp-webhook: no payments row found to reconcile for ${isOrderPayment ? "order" : "consultation"} ${entityId}`);
      }
    }

    if (paymentUpdateErr) {
      console.error("mp-webhook: payments update error:", paymentUpdateErr);
      return new Response(
        JSON.stringify({ error: "DB update failed", detail: paymentUpdateErr.message }),
        { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    // ── Descuento de socio comercial (LIFT, migración 252) ──────────────────
    // Un pago que había quedado pendiente se resolvió: cerrar la reserva.
    // Sin la 252 la tabla no existe: se avisa en el log y el webhook sigue.
    if (!isOrderPayment && entityId) {
      const { error: descErr } = await cerrarDescuentoPorConsulta(
        supabase, entityId, paymentsStatus, String(payment.id), existingPaymentRow?.id ?? null,
      );
      if (descErr) console.warn("mp-webhook: no se pudo cerrar el descuento de socio:", descErr);
    }

    // `net_to_professional` no se sobreescribe: es el 78% contractual del bruto.
    // Ojo con el comentario que había acá antes, que decía que Healthier absorbe la
    // diferencia entre la comisión estimada y la real — es al revés. MP le cobra
    // las dos comisiones al `collector` (el profesional), así que si la comisión
    // real es MENOR que la estimada el excedente le queda a él automáticamente:
    // en el pago 170000525607 acreditó 818,90 y nuestra base decía 780. Por eso
    // ahora la realidad se guarda aparte en `mp_net_received_amount`.
    if (mpFeeActual !== null) {
      console.log(
        `mp-webhook: ${isOrderPayment ? "order" : "consultation"} ${entityId} reconciled mp_fee_actual=${mpFeeActual} (payment ${payment.id})`
      );
    }

    console.log(
      `mp-webhook: ${isOrderPayment ? "order" : "consultation"} ${entityId} → payment_status=${isOrderPayment ? (paymentsStatus === "approved" ? "pagado" : "no_pagado") : consultationStatus}${escribir ? "" : " (ignorado: intento viejo)"} (mp_payment_id=${payment.id})`
    );

    return new Response(
      JSON.stringify({ received: true, status: isOrderPayment ? paymentsStatus : consultationStatus }),
      { status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" } }
    );
  } catch (err) {
    console.error("mp-webhook error:", err);
    return new Response(
      JSON.stringify({
        error: err instanceof Error ? err.message : "Internal error",
      }),
      { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } }
    );
  }
});
