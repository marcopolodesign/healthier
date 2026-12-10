/**
 * mp-connect — MercadoPago Marketplace OAuth Connect (profesional)
 *
 * POST /mp-connect  { action: "authorize" }        Authorization: Bearer <JWT del profesional>
 *   (también GET ?action=authorize con el mismo header)
 *   Devuelve `{ data: { url }, error: null }` con la URL de autorización de MP;
 *   el front navega a ella. El `state` se arma con el `user.id` del JWT —
 *   cualquier professionalId que venga en la URL o el body se IGNORA— y vence
 *   a la hora (ver _shared/oauthState.ts).
 *   Sin sesión válida: 401 (o, si es una navegación del browser de un cliente
 *   viejo, redirect a /profesional/dashboard?mp_error=reintentar). Nunca OAuth.
 *
 *   🔴 Hasta el 2026-10-23 este paso aceptaba `?professionalId=<cualquiera>`
 *   sin sesión y firmaba el state con ese id: cualquiera podía completar el
 *   OAuth con SU cuenta de MP y el callback la guardaba como la del profesional
 *   víctima — los cobros iban a la cuenta del atacante.
 *
 * GET /mp-connect?code=XXX&state=v2.<id>.<exp>.<sig>   (lo llama Mercado Pago)
 *   Verifica el state (firma + vencimiento), canjea el code por tokens, los
 *   guarda en mp_accounts y marca professional_profiles.mp_connected = true.
 *   Redirige a /profesional/dashboard?mp_connected=1 (o ?mp_error=...).
 *   También trae la identidad del vendedor (GET /users/me) — best-effort — y
 *   la guarda como mp_accounts.mp_nickname/mp_email + el label desnormalizado
 *   professional_profiles.mp_account_label.
 *
 * POST /mp-connect  { action: "disconnect" }       Authorization: Bearer <JWT>
 *   Desconecta la cuenta del dueño del JWT (nunca la de un id del body).
 *
 * Intentos (migración 270, 2026-12-09): cada `authorize` anota una fila en
 *   mp_conexion_intentos (origen web / app_ios / app_android) y el callback la
 *   cierra como 'conectado' o 'error'. La que sigue 'iniciado' pasada la hora
 *   del state es "sin vuelta": MP nunca devolvió al profesional. El super admin
 *   la ve en Profesionales.
 *
 * Vuelta a la app: si el authorize pide `vuelta: "app"` (lo manda la web cuando
 *   corre dentro del WebView de una app que abre MP en una pestaña integrada),
 *   el callback termina en healthier://mp-conectado?... en vez del dashboard web,
 *   y esa pestaña se cierra sola. El destino sale de la fila del intento, nunca
 *   de la URL: sólo hay dos destinos posibles y los dos son nuestros.
 *
 * `verify_jwt = false` en supabase/config.toml (el callback llega sin JWT):
 * cada acción valida su propia autenticación acá adentro.
 */

import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { encryptToken } from "../_shared/tokenCrypto.ts";
import { buildOAuthState, verifyOAuthState } from "../_shared/oauthState.ts";
import {
  buildMpAuthUrl,
  corsHeaders,
  isBrowserNavigation,
  json,
  serviceClient,
  userFromRequest,
  esSesionModoOperador,
} from "../_shared/mpConnectAuth.ts";

const IS_PROD = Deno.env.get("MP_IS_PROD") === "true";
const MP_CLIENT_ID = IS_PROD
  ? Deno.env.get("MP_CLIENT_ID_PROD")!
  : Deno.env.get("MP_CLIENT_ID_SANDBOX")!;
const MP_CLIENT_SECRET = IS_PROD
  ? Deno.env.get("MP_CLIENT_SECRET_PROD")!
  : Deno.env.get("MP_CLIENT_SECRET_SANDBOX")!;
const REDIRECT_URI = Deno.env.get("MP_REDIRECT_URI")!; // e.g. https://aixjejdoofervrkggbkd.supabase.co/functions/v1/mp-connect
const APP_URL = Deno.env.get("APP_URL") ?? "https://healthier.com.ar"; // fallback
const MP_WEBHOOK_SECRET = Deno.env.get("MP_WEBHOOK_SECRET")!; // reused pragmatically as the state-signing secret

// Vuelta a la app (scheme `healthier` en mobile/app.json). La pestaña integrada
// (expo-web-browser openAuthSessionAsync) se cierra al llegar acá.
const APP_RETURN_URL = "healthier://mp-conectado";

type Vuelta = "web" | "app";
type Origen = "web" | "app_ios" | "app_android";

/** Desde dónde se tocó "Conectar", por el user agent del fetch de la web. */
function origenDe(ua: string): Origen {
  if (ua.includes("; wv)")) return "app_android"; // WebView de Android
  if (ua.includes("HealthierApp")) return /Android/.test(ua) ? "app_android" : "app_ios";
  if (/iPhone|iPad/.test(ua) && !ua.includes("Safari/")) return "app_ios"; // WKWebView
  return "web";
}

/** Redirect final del callback, según adónde tiene que volver el profesional. */
function volver(vuelta: Vuelta, params: Record<string, string>): Response {
  const qs = new URLSearchParams(params).toString();
  const base = vuelta === "app" ? APP_RETURN_URL : `${APP_URL}/profesional/dashboard`;
  return Response.redirect(`${base}?${qs}`, 302);
}

/** sha256 hex del state: identifica el intento sin guardar el state en claro. */
async function hashState(state: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(state));
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Cierra el intento de este state y devuelve adónde tenía que volver. Si no lo
 * encuentra (fila de antes de state_hash, o falló el insert), cierra el último
 * abierto del profesional de las últimas 2 h (el state vence a la hora).
 * Best-effort: si la tabla falla, el flujo de conexión sigue y vuelve a la web.
 */
async function cerrarIntento(
  professionalId: string,
  state: string,
  cambios: { estado: "conectado" | "error"; error?: string; mp_user_id?: string }
): Promise<Vuelta> {
  try {
    const db = serviceClient();
    const { data: propio } = await db
      .from("mp_conexion_intentos")
      .select("id, vuelta")
      .eq("professional_id", professionalId)
      .eq("state_hash", await hashState(state))
      .eq("estado", "iniciado")
      // El state no tiene nonce: dos "Conectar" en el mismo segundo dan el
      // mismo state (y la misma vuelta). Se cierra el último de ésos.
      .order("iniciado_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    let intento = propio;
    if (!intento) {
      const desde = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
      const { data: ultimo } = await db
        .from("mp_conexion_intentos")
        .select("id, vuelta")
        .eq("professional_id", professionalId)
        .eq("estado", "iniciado")
        .is("state_hash", null)
        .gte("iniciado_at", desde)
        .order("iniciado_at", { ascending: false })
        .limit(1)
        .maybeSingle();
      intento = ultimo;
    }
    if (!intento) return "web";
    await db
      .from("mp_conexion_intentos")
      .update({ ...cambios, volvio_at: new Date().toISOString() })
      .eq("id", intento.id);
    return intento.vuelta === "app" ? "app" : "web";
  } catch (e) {
    console.error("mp-connect: no se pudo cerrar el intento", e);
    return "web";
  }
}

serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  try {
    const url = new URL(req.url);
    // Route without requiring ?action= — MP's app panel rejects redirect URLs
    // with query strings, so the registered redirect URI is the bare function
    // URL and the callback is recognized by the presence of code+state.
    let action = url.searchParams.get("action");
    if (!action) {
      // Vuelta de MP: con code si autorizó, con error (?error=access_denied…) si no.
      if ((url.searchParams.get("code") || url.searchParams.get("error")) && url.searchParams.get("state")) {
        action = "callback";
      } else if (
        url.searchParams.get("professionalId") ??
        url.searchParams.get("professional_id")
      ) {
        action = "authorize"; // links viejos: caen en el 401 / redirect de abajo
      }
    }
    let pideVueltaApp = url.searchParams.get("vuelta") === "app";
    if (req.method === "POST") {
      const body = await req.json().catch(() => ({} as Record<string, unknown>));
      action = (body as { action?: string }).action ?? action;
      if ((body as { vuelta?: string }).vuelta === "app") pideVueltaApp = true;
      if (action === "callback") return json({ error: "callback is GET-only" }, 405);
    }

    // ─── 1. Authorize (exige la sesión del profesional) ─────────────────────
    if (action === "authorize") {
      // Una navegación (link viejo) que no pasa los chequeos vuelve a la app con
      // un aviso en vez de ver un JSON crudo. Nunca llega a Mercado Pago.
      const rechazar = (status: number, error: string) =>
        isBrowserNavigation(req)
          ? Response.redirect(`${APP_URL}/profesional/dashboard?mp_error=reintentar`, 302)
          : json({ error }, status);

      const user = await userFromRequest(req);
      if (!user) return rechazar(401, "Unauthorized: iniciá sesión y volvé a tocar Conectar");
      if (await esSesionModoOperador(req)) return rechazar(403, "Forbidden: en modo operador no se conecta Mercado Pago");

      const { data: pro, error: proErr } = await serviceClient()
        .from("professional_profiles")
        .select("user_id")
        .eq("user_id", user.id)
        .maybeSingle();
      if (proErr) throw proErr;
      if (!pro) return rechazar(403, "Forbidden: sólo un profesional puede conectar su Mercado Pago");

      const state = await buildOAuthState("mp-connect", user.id, MP_WEBHOOK_SECRET);
      const ua = req.headers.get("user-agent") ?? "";
      const { error: intentoErr } = await serviceClient().from("mp_conexion_intentos").insert({
        professional_id: user.id,
        state_hash: await hashState(state),
        origen: origenDe(ua),
        vuelta: pideVueltaApp ? "app" : "web",
        user_agent: ua.slice(0, 400) || null,
      });
      if (intentoErr) console.error("mp-connect: no se pudo anotar el intento", intentoErr.message);
      return json({ data: { url: buildMpAuthUrl(MP_CLIENT_ID, REDIRECT_URI, state) }, error: null });
    }

    // ─── Disconnect (POST, dueño del JWT) ───────────────────────────────────
    if (action === "disconnect") {
      if (req.method !== "POST") return json({ error: "disconnect is POST-only" }, 405);
      const user = await userFromRequest(req);
      if (!user) return json({ error: "Unauthorized" }, 401);
      if (await esSesionModoOperador(req)) return json({ error: "Forbidden: en modo operador no se desconecta Mercado Pago" }, 403);

      const serviceSupabase = serviceClient();
      const { error: mpErr } = await serviceSupabase
        .from("mp_accounts")
        .update({ active: false })
        .eq("professional_id", user.id);

      const { error: profErr } = await serviceSupabase
        .from("professional_profiles")
        .update({ mp_connected: false, mp_account_label: null })
        .eq("user_id", user.id);

      if (mpErr || profErr) {
        console.error("mp-connect disconnect error:", mpErr?.message, profErr?.message);
        return json({ data: null, error: "Failed to disconnect MercadoPago account" }, 500);
      }

      return json({ data: { disconnected: true }, error: null });
    }

    // ─── 2. Callback ─────────────────────────────────────────────────────────
    if (action === "callback" && req.method === "GET") {
      const code = url.searchParams.get("code");
      const state = url.searchParams.get("state");
      const mpDenied = url.searchParams.get("error"); // MP volvió sin autorizar

      if (!state || (!code && !mpDenied)) {
        return json({ error: "Missing code or state" }, 400);
      }

      // La farmacia usa esta misma URL de vuelta: la app de MP sólo tiene
      // registrada la de mp-connect (2026-11-25, Santiago no podía conectar:
      // MP rechazaba la de pharmacy-mp-connect). Si el state es de farmacia,
      // se le pasa el code a pharmacy-mp-connect, que vuelve a verificarlo.
      const pharmacyCheck = await verifyOAuthState("pharmacy-mp-connect", state, MP_WEBHOOK_SECRET);
      // "expired" sólo cuenta si es v2 (firma válida): el formato v1 sale
      // "expired" para cualquier propósito y es de un profesional.
      if (pharmacyCheck.ok || (pharmacyCheck.reason === "expired" && state.startsWith("v2."))) {
        if (!code) return json({ error: "Missing code or state" }, 400); // farmacia: como antes
        const fwd = new URL(`${Deno.env.get("SUPABASE_URL")}/functions/v1/pharmacy-mp-connect`);
        fwd.searchParams.set("code", code);
        fwd.searchParams.set("state", state);
        return Response.redirect(fwd.toString(), 302);
      }

      const check = await verifyOAuthState("mp-connect", state, MP_WEBHOOK_SECRET);
      if (!check.ok) {
        console.warn(`mp-connect callback: state ${check.reason}`);
        const mpError = check.reason === "expired" ? "state_expired" : "invalid_state";
        // Un state v2 vencido tiene la firma válida (se chequea antes que el
        // vencimiento): el id es confiable para cerrar su intento.
        const partes = state.split(".");
        if (check.reason === "expired" && partes.length === 4 && partes[0] === "v2") {
          const vuelta = await cerrarIntento(partes[1], state, { estado: "error", error: mpError });
          return volver(vuelta, { mp_error: mpError });
        }
        return volver("web", { mp_error: mpError });
      }
      const professionalId = check.entityId;

      if (!code) {
        // MP devolvió al profesional sin autorizar (canceló o MP lo rechazó).
        console.warn(`mp-connect callback: MP devolvió error ${mpDenied}`);
        const vuelta = await cerrarIntento(professionalId, state, {
          estado: "error",
          error: `mp:${String(mpDenied).slice(0, 80)}`,
        });
        return volver(vuelta, { mp_error: "mp_denegado" });
      }

      // Exchange authorization code for tokens
      const tokenRes = await fetch(
        "https://api.mercadopago.com/oauth/token",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            client_id: MP_CLIENT_ID,
            client_secret: MP_CLIENT_SECRET,
            code,
            redirect_uri: REDIRECT_URI,
            grant_type: "authorization_code",
          }),
        }
      );

      if (!tokenRes.ok) {
        const errText = await tokenRes.text();
        console.error("MP token exchange failed:", errText);
        const vuelta = await cerrarIntento(professionalId, state, { estado: "error", error: "token_exchange" });
        return volver(vuelta, { mp_error: "token_exchange" });
      }

      const tokenData = (await tokenRes.json()) as {
        access_token: string;
        refresh_token: string;
        public_key: string;
        collector_id?: number;
        user_id?: number;
        scope: string;
        expires_in: number;
        token_type: string;
        live_mode?: boolean;
      };

      // Persist to mp_accounts using service role (bypasses RLS)
      const supabase = serviceClient();

      const expiresAt = new Date(Date.now() + tokenData.expires_in * 1000).toISOString();

      // Fetch the seller's MP identity (nickname/email) so it can be shown
      // back to the professional and to the super-admin — best-effort, never
      // fails the connect flow (the token is already valid at this point).
      let mpNickname: string | null = null;
      let mpEmail: string | null = null;
      let mpAccountLabel: string | null = null;
      try {
        const meRes = await fetch("https://api.mercadopago.com/users/me", {
          headers: { Authorization: `Bearer ${tokenData.access_token}` },
        });
        if (meRes.ok) {
          const me = (await meRes.json()) as {
            nickname?: string;
            email?: string;
            first_name?: string;
            last_name?: string;
          };
          mpNickname = me.nickname ?? null;
          mpEmail = me.email ?? null;
          const fullName = [me.first_name, me.last_name].filter(Boolean).join(" ") || null;
          const primary = mpNickname ?? fullName;
          mpAccountLabel = primary
            ? mpEmail
              ? `${primary} · ${mpEmail}`
              : primary
            : mpEmail;
        } else {
          console.warn("mp-connect: GET /users/me failed", meRes.status, await meRes.text());
        }
      } catch (meErr) {
        console.error("mp-connect: GET /users/me error (non-fatal):", meErr);
      }

      const [encryptedAccessToken, encryptedRefreshToken] = await Promise.all([
        encryptToken(tokenData.access_token),
        encryptToken(tokenData.refresh_token),
      ]);

      const { error: upsertErr } = await supabase
        .from("mp_accounts")
        .upsert(
          {
            professional_id: professionalId,
            // MP's OAuth response uses `user_id` (seller's MP id); older docs
            // called it collector_id — accept both.
            mp_user_id: String(tokenData.user_id ?? tokenData.collector_id ?? ""),
            access_token: encryptedAccessToken,
            refresh_token: encryptedRefreshToken,
            public_key: tokenData.public_key,
            scope: tokenData.scope,
            connected_at: new Date().toISOString(),
            active: true,
            expires_at: expiresAt,
            live_mode: tokenData.live_mode ?? null,
            mp_nickname: mpNickname,
            mp_email: mpEmail,
          },
          { onConflict: "professional_id" }
        );

      if (upsertErr) {
        console.error("mp_accounts upsert error:", upsertErr);
        const vuelta = await cerrarIntento(professionalId, state, { estado: "error", error: "db_save" });
        return volver(vuelta, { mp_error: "db_save" });
      }

      const { error: profErr } = await supabase
        .from("professional_profiles")
        .update({ mp_connected: true, mp_account_label: mpAccountLabel })
        .eq("user_id", professionalId);

      if (profErr) {
        // Account is connected on the MP side and mp_accounts is saved — log but
        // don't fail the redirect; mp_connected will self-heal on next mp-refresh-tokens
        // sweep or the next successful reconnect.
        console.error("professional_profiles.mp_connected update error:", profErr);
      }

      // All good — back to the professional dashboard (or the app)
      const vuelta = await cerrarIntento(professionalId, state, {
        estado: "conectado",
        mp_user_id: String(tokenData.user_id ?? tokenData.collector_id ?? "") || undefined,
      });
      return volver(vuelta, { mp_connected: "1" });
    }

    // ─── Unknown action ───────────────────────────────────────────────────────
    return json({ error: `Unknown action: ${action ?? "(none)"}` }, 400);
  } catch (err) {
    console.error("mp-connect error:", err);
    return json({ error: err instanceof Error ? err.message : "Internal error" }, 500);
  }
});
