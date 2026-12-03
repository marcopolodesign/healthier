/**
 * medir-tiempo-juntos — cuántos segundos estuvieron profesional y paciente a la
 * vez en la videollamada, según Daily (migración 259).
 *
 * POST { consultationId }  — sólo servidor (trigger `consultations_medir_llamada`
 * al pasar a `closing` / `under_review`, o un script con la service key).
 *
 * Por qué Daily y no la bitácora: los eventos de `consultation_events` los
 * escribe cada cliente (y se pierden si cierra la pestaña); `/meetings?room=` es
 * lo que de verdad pasó en la sala. Se guarda en `consultations.segundos_juntos`
 * con fuente 'daily', y el trigger `revisar_cierre_corto` lo usa al cerrar.
 *
 * A quién pertenece cada participante de Daily:
 *   1. `user_id` del token (daily-token lo manda desde el 259) = id del perfil.
 *      El profesional es `professional_id`; cualquier otro, el lado paciente
 *      (sólo las partes de la consulta reciben token).
 *   2. Tokens viejos sin `user_id`: el `participant_id` que la web del
 *      profesional dejó en la bitácora (`call_participant_joined`, con `owner`).
 *   Un participante que no se puede ubicar no cuenta; si ninguno se puede
 *   ubicar, no se guarda nada y queda la medición por la bitácora.
 *
 * Corrección tardía: si la consulta ya se cerró `completed` midiendo con la
 * bitácora (el profesional cerró antes de que llegara esta medición) y Daily
 * dice que estuvieron juntos menos del umbral sin código verificado, se pasa a
 * `under_review`. Al revés no: una consulta a revisar no se completa sola —
 * eso lo decide el paciente o un admin.
 */
import { createClient } from 'jsr:@supabase/supabase-js@2'
import { esServicio } from '../_shared/llamador.ts'

const DAILY_API_KEY = Deno.env.get('DAILY_API_KEY') ?? ''

type Intervalo = [number, number]

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

/** Une intervalos que se pisan. */
function unir(xs: Intervalo[]): Intervalo[] {
  const ord = [...xs].sort((a, b) => a[0] - b[0])
  const out: Intervalo[] = []
  for (const [a, b] of ord) {
    const ult = out[out.length - 1]
    if (ult && a <= ult[1]) ult[1] = Math.max(ult[1], b)
    else out.push([a, b])
  }
  return out
}

/** Segundos en que los dos conjuntos de intervalos se superponen. */
export function segundosSuperpuestos(a: Intervalo[], b: Intervalo[]): number {
  let total = 0
  for (const [a0, a1] of unir(a)) {
    for (const [b0, b1] of unir(b)) {
      total += Math.max(0, Math.min(a1, b1) - Math.max(a0, b0))
    }
  }
  return Math.round(total)
}

Deno.serve(async (req) => {
  if (!esServicio(req)) return json({ error: 'Sólo el servidor puede usar esta función' }, 403)

  let consultationId: string | undefined
  try { ({ consultationId } = await req.json()) } catch { /* abajo */ }
  if (!consultationId) return json({ error: 'Falta consultationId' }, 400)

  const sb = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!)

  const { data: c, error } = await sb
    .from('consultations')
    .select('id, status, professional_id, patient_id, daily_room_name, closing_code_verified_at, segundos_juntos_fuente, modality, emergency_id, revision_respuesta, revision_resuelta_at')
    .eq('id', consultationId)
    .maybeSingle()
  if (error) return json({ error: error.message }, 500)
  if (!c) return json({ error: 'Consulta no encontrada' }, 404)
  if (!c.daily_room_name) return json({ skipped: true, reason: 'sin sala' })
  if (!DAILY_API_KEY) return json({ skipped: true, reason: 'DAILY_API_KEY no configurada' })

  const res = await fetch(`https://api.daily.co/v1/meetings?room=${encodeURIComponent(c.daily_room_name)}&limit=100`, {
    headers: { Authorization: `Bearer ${DAILY_API_KEY}` },
  })
  if (!res.ok) return json({ error: `Daily respondió ${res.status}` }, 502)
  const { data: sesiones = [] } = await res.json() as {
    data?: Array<{ ongoing?: boolean; participants?: Array<{ user_id: string | null; participant_id: string; join_time: number; duration: number | null }> }>
  }

  // participant_id → owner, de lo que vio la web del profesional.
  const { data: eventos } = await sb
    .from('consultation_events')
    .select('detail')
    .eq('consultation_id', consultationId)
    .eq('event', 'call_participant_joined')
  const ownerPorParticipante = new Map<string, boolean>()
  for (const e of eventos ?? []) {
    const d = (e.detail ?? {}) as { participant_id?: string; owner?: boolean }
    if (d.participant_id && typeof d.owner === 'boolean') ownerPorParticipante.set(d.participant_id, d.owner)
  }

  const ahora = Date.now() / 1000
  const pro: Intervalo[] = []
  const pac: Intervalo[] = []
  let sinUbicar = 0
  for (const s of sesiones) {
    for (const p of s.participants ?? []) {
      const fin = p.join_time + (p.duration ?? Math.max(0, ahora - p.join_time))
      const tramo: Intervalo = [p.join_time, fin]
      let esPro: boolean | null = null
      // Sin user_id en el token, Daily pone el session_id: ahí no dice quién es.
      const conIdPropio = !!p.user_id && p.user_id !== p.participant_id
      if (conIdPropio) esPro = p.user_id === c.professional_id
      else if (ownerPorParticipante.has(p.participant_id)) esPro = ownerPorParticipante.get(p.participant_id)!
      if (esPro === null) { sinUbicar++; continue }
      ;(esPro ? pro : pac).push(tramo)
    }
  }

  // Sólo se confía en Daily con la sala terminada: una sesión en curso o
  // todavía sin publicar daría un número parcial que le ganaría a la bitácora.
  if (!sesiones.length || sesiones.some((x) => x.ongoing)) {
    return json({ skipped: true, reason: 'Daily todavía no cerró la sesión' })
  }
  // El profesional estuvo y el paciente nunca apareció (caso e107e4a3): eso es
  // un 0 de Daily, y le gana a cualquier evento de la bitácora.
  if (!pro.length || (!pac.length && sinUbicar > 0)) {
    return json({ skipped: true, reason: 'Daily no ubica a las partes', pro: pro.length, pac: pac.length, sinUbicar })
  }

  const segundos = segundosSuperpuestos(pro, pac)

  const { error: upErr } = await sb
    .from('consultations')
    .update({ segundos_juntos: segundos, segundos_juntos_fuente: 'daily', segundos_juntos_medido_at: new Date().toISOString() })
    .eq('id', consultationId)
  if (upErr) return json({ error: upErr.message }, 500)

  // Corrección tardía (ver arriba), en los dos sentidos, mientras nadie haya
  // decidido nada todavía (ni el paciente ni un admin).
  let corregida = false
  const sinDecidir = !c.revision_respuesta && !c.revision_resuelta_at
  const { data: ps } = await sb.from('platform_settings').select('revision_umbral_segundos').eq('id', 1).maybeSingle()
  const umbral = ps?.revision_umbral_segundos ?? 120
  if (c.status === 'under_review' && sinDecidir && segundos >= umbral) {
    // Se marcó con una medición parcial y Daily dice que la consulta pasó.
    const { error: okErr } = await sb.from('consultations')
      .update({ status: 'completed', completed_at: new Date().toISOString(), revision_resuelta_at: new Date().toISOString() })
      .eq('id', consultationId).eq('status', 'under_review')
    corregida = !okErr
  }
  if (c.status === 'completed' && sinDecidir && c.segundos_juntos_fuente === 'eventos' && !c.closing_code_verified_at
      && c.modality !== 'presencial' && !c.emergency_id) {
    if (segundos < umbral) {
      const { error: revErr } = await sb
        .from('consultations')
        .update({
          status: 'under_review',
          completed_at: null,
          revision_desde: new Date().toISOString(),
          revision_motivo: segundos === 0
            ? 'El paciente no estuvo en la llamada junto al profesional'
            : `Estuvieron juntos ${segundos} segundos en la llamada`,
        })
        .eq('id', consultationId)
        .eq('status', 'completed')
      corregida = !revErr
    }
  }

  return json({ segundos, sinUbicar, corregida })
})
