#!/usr/bin/env node
/**
 * Control de la migración 263 contra STAGING: pagar un turno que ya existe y
 * "Enviar para pagar".
 *
 * Parte 1 — base, en UNA transacción que se deshace (no deja filas ni manda nada):
 *   (a) el paciente ve su turno sin pagar como `pagable`;
 *   (b) otro paciente NO puede abrirlo (`consulta_para_pagar` lo rechaza);
 *   (c) un profesional ajeno NO puede "Enviar para pagar";
 *   (d) el profesional del turno sí: se encola UN mail `pagar-turno` y UN push
 *       `pagar-turno`; un segundo envío enseguida se rechaza (10 min entre envíos);
 *   (e) se paga (service role, lo que hace `mp-payment`): queda `paid` +
 *       `confirmed`, con UN mail de reserva y UN push al profesional;
 *   (f) ya pago: se ve `pagada` y "Enviar para pagar" se rechaza;
 *   (g) cancelado: se ve `cancelada`;
 *   (j) el control sin precio que agenda el profesional: `sin_cargo`, no se envía;
 *   (k) el profesional no puede volver a "sin pagar" un turno pago;
 *   (l) con un pago en revisión en MP: `en_revision`.
 * Parte 2 — `mp-payment` de staging (HTTP, con sesiones reales):
 *   (h) otro paciente intenta pagar el turno ajeno → 403;
 *   (i) el paciente intenta pagar un turno cancelado → 409, sin cobrar;
 *   (m) con un pago en revisión en MP, no se cobra otra vez → 409.
 *   Los turnos de la parte 2 se crean y se borran en el momento.
 *
 *   node --test scripts/test-pagar-turno-existente.mjs      (desde website/)
 *
 * Necesita SUPABASE_ACCESS_TOKEN y HEALTHIER_STAGING_* (~/Local/.env).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

const TOKEN = process.env.SUPABASE_ACCESS_TOKEN
const REF = process.env.HEALTHIER_STAGING_SUPABASE_REF
const URL_ = process.env.HEALTHIER_STAGING_SUPABASE_URL
const SERVICE = process.env.HEALTHIER_STAGING_SUPABASE_SERVICE_ROLE_KEY
const ANON = process.env.HEALTHIER_STAGING_SUPABASE_ANON_KEY
const PRO = '5eed0001-0000-4000-8000-000000000001' // Valentina Ortega (seed de staging)
const PACIENTE_EMAIL = 'paciente@healthier.app'

async function sql(query) {
  const r = await fetch(`https://api.supabase.com/v1/projects/${REF}/database/query`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query }),
  })
  const body = await r.json()
  if (!r.ok) throw new Error(JSON.stringify(body))
  return body
}

function diaHabil(offset = 4) {
  const d = new Date(Date.now() - 3 * 3600e3)
  d.setUTCDate(d.getUTCDate() + offset)
  while ([0, 6].includes(d.getUTCDay())) d.setUTCDate(d.getUTCDate() + 1)
  return d.toISOString().slice(0, 10)
}

const sinCredenciales = !TOKEN || !REF ? 'sin SUPABASE_ACCESS_TOKEN / HEALTHIER_STAGING_SUPABASE_REF' : false

test('pagar un turno existente y "Enviar para pagar" (migración 263) — base', { skip: sinCredenciales }, async () => {
  const [{ id: paciente }] = await sql(`select id from profiles where email = '${PACIENTE_EMAIL}' limit 1`)
  const [{ id: otroPaciente }] = await sql(`select id from profiles where role = 'patient' and id <> '${paciente}' and titular_id is null
      and not exists (select 1 from profiles f where f.id = '${paciente}' and f.titular_id = profiles.id) limit 1`)
  const [{ id: otroPro }] = await sql(`select id from profiles where role = 'professional' and id <> '${PRO}' limit 1`)
  const hora = `${diaHabil()}T10:15:00-03:00`
  const hora2 = `${diaHabil()}T11:15:00-03:00`
  const hora3 = `${diaHabil()}T11:45:00-03:00`
  const hora4 = `${diaHabil()}T12:15:00-03:00`

  const encolados = (tipo) => `(select count(*) from net.http_request_queue
      where convert_from(body, 'utf8') like '%' || vid::text || '%'
        and convert_from(body, 'utf8') like '%"${tipo}"%')`
  const como = (uid) => `perform set_config('request.jwt.claims', '{"sub":"${uid}","role":"authenticated"}', true);
        execute 'set local role authenticated';`

  let mensaje = ''
  try {
    await sql(`
      do $do$
      declare vid uuid; vcan uuid; vctl uuid; vrev uuid; r text := ''; n int; j jsonb; st text; ps text;
      begin
        ${como(paciente)}
        insert into consultations (patient_id, professional_id, modality, status, payment_status, price_at_booking, scheduled_at)
        values ('${paciente}', '${PRO}', 'video', 'pending', 'pending_payment', 18000, '${hora}')
        returning id into vid;
        -- (a)
        j := consulta_para_pagar(vid);
        r := r || 'a=' || (j->>'estado') || ';a_precio=' || (j->>'price') || ';';
        execute 'reset role';

        -- (b) otro paciente
        ${como(otroPaciente)}
        begin
          j := consulta_para_pagar(vid);
          r := r || 'b=aceptado;';
        exception when others then r := r || 'b=rechazado;';
        end;
        execute 'reset role';

        -- (c) profesional ajeno
        ${como(otroPro)}
        begin
          j := enviar_para_pagar(vid);
          r := r || 'c=aceptado;';
        exception when others then r := r || 'c=rechazado;';
        end;
        execute 'reset role';

        -- (d) el profesional del turno
        ${como(PRO)}
        begin
          j := enviar_para_pagar(vid);
          r := r || 'd=ok:' || (j->>'restantes') || ';';
        exception when others then r := r || 'd=error:' || sqlerrm || ';';
        end;
        begin
          j := enviar_para_pagar(vid);
          r := r || 'd2=aceptado;';
        exception when others then r := r || 'd2=rechazado;';
        end;
        execute 'reset role';
        select ${encolados('pagar-turno')} into n; r := r || 'd_avisos=' || n || ';';

        -- (e) se paga como lo hace mp-payment
        perform set_config('request.jwt.claims', '{"role":"service_role"}', true);
        update consultations set payment_status = 'paid', paid_at = now(), status = 'confirmed' where id = vid;
        select status, payment_status into st, ps from consultations where id = vid;
        r := r || 'e=' || st || '/' || ps || ';';
        select ${encolados('reserva')} into n; r := r || 'e_mail=' || n || ';';
        select ${encolados('pro-consulta-nueva')} into n; r := r || 'e_push=' || n || ';';
        select ${encolados('pro-pago-recibido')} into n; r := r || 'e_pago=' || n || ';';

        -- (f) ya pago
        ${como(paciente)}
        r := r || 'f=' || (consulta_para_pagar(vid)->>'estado') || ';';
        execute 'reset role';
        ${como(PRO)}
        begin
          j := enviar_para_pagar(vid);
          r := r || 'f2=aceptado;';
        exception when others then r := r || 'f2=rechazado;';
        end;
        execute 'reset role';

        -- (k) el profesional NO puede volver a "sin pagar" un turno pago
        ${como(PRO)}
        begin
          update consultations set payment_status = 'pending_payment' where id = vid;
          r := r || 'k=aceptado;';
        exception when others then r := r || 'k=rechazado;';
        end;
        -- (j) control que agenda el profesional: confirmed, sin precio → sin_cargo
        insert into consultations (patient_id, professional_id, modality, status, scheduled_at)
        values ('${paciente}', '${PRO}', 'video', 'confirmed', '${hora3}')
        returning id into vctl;
        begin
          j := enviar_para_pagar(vctl);
          r := r || 'j2=aceptado;';
        exception when others then r := r || 'j2=rechazado;';
        end;
        execute 'reset role';
        ${como(paciente)}
        r := r || 'j=' || (consulta_para_pagar(vctl)->>'estado') || ';';
        -- (l) un pago que MP todavía revisa → en_revision
        insert into consultations (patient_id, professional_id, modality, status, payment_status, price_at_booking, scheduled_at)
        values ('${paciente}', '${PRO}', 'video', 'pending', 'pending_payment', 18000, '${hora4}')
        returning id into vrev;
        execute 'reset role';
        perform set_config('request.jwt.claims', '{"role":"service_role"}', true);
        insert into payments (consultation_id, patient_id, professional_id, method, gross_amount, charged_amount, net_to_professional, status)
        values (vrev, '${paciente}', '${PRO}', 'card', 18000, 18000, 14040, 'pending');
        ${como(paciente)}
        r := r || 'l=' || (consulta_para_pagar(vrev)->>'estado') || ';';
        execute 'reset role';

        -- (g) cancelado
        ${como(paciente)}
        insert into consultations (patient_id, professional_id, modality, status, payment_status, price_at_booking, scheduled_at)
        values ('${paciente}', '${PRO}', 'video', 'pending', 'pending_payment', 18000, '${hora2}')
        returning id into vcan;
        update consultations set status = 'cancelled' where id = vcan;
        r := r || 'g=' || (consulta_para_pagar(vcan)->>'estado') || ';';
        execute 'reset role';

        raise exception 'RESULTADO|%', r;
      end
      $do$;`)
  } catch (e) {
    mensaje = String(e.message)
  }
  const m = mensaje.match(/RESULTADO\|([^"\\]*)/)
  assert.ok(m, `la transacción no llegó al final: ${mensaje.slice(0, 400)}`)
  const r = Object.fromEntries(m[1].split(';').filter(Boolean).map(kv => [kv.split('=')[0], kv.split('=').slice(1).join('=')]))
  console.log(r)

  assert.equal(r.a, 'pagable', '(a) el paciente ve su turno sin pagar como pagable')
  assert.equal(Number(r.a_precio), 18000, '(a) el precio sale de la base')
  assert.equal(r.b, 'rechazado', '(b) otro paciente NO puede abrir el turno ajeno')
  assert.equal(r.c, 'rechazado', '(c) un profesional ajeno NO puede "Enviar para pagar"')
  assert.match(r.d, /^ok:/, '(d) el profesional del turno puede "Enviar para pagar"')
  assert.equal(r.d2, 'rechazado', '(d) un segundo envío enseguida se rechaza')
  assert.equal(Number(r.d_avisos), 2, '(d) se encola UN mail y UN push "pagar-turno"')
  assert.equal(r.e, 'confirmed/paid', '(e) pagar la existente la deja paid + confirmed')
  assert.equal(Number(r.e_mail), 1, '(e) UN mail de reserva al pagar')
  assert.equal(Number(r.e_push), 1, '(e) UN push "Nueva consulta" al profesional')
  assert.equal(Number(r.e_pago), 0, '(e) sin push duplicado "Te pagaron"')
  assert.equal(r.f, 'pagada', '(f) ya pago se ve como pagada')
  assert.equal(r.f2, 'rechazado', '(f) "Enviar para pagar" de un turno pago se rechaza')
  assert.equal(r.g, 'cancelada', '(g) un turno cancelado se ve como cancelado')
  assert.equal(r.j, 'sin_cargo', '(j) el control sin precio que agenda el profesional no se ofrece para pagar')
  assert.equal(r.j2, 'rechazado', '(j) "Enviar para pagar" de un turno sin precio se rechaza')
  assert.equal(r.k, 'rechazado', '(k) el profesional no puede volver a "sin pagar" un turno pago')
  assert.equal(r.l, 'en_revision', '(l) con un pago en revisión el turno no se ofrece para pagar otra vez')
})

// ── Parte 2: mp-payment no cobra un turno ajeno ni uno cancelado ────────────
async function sesion(email) {
  const h = (k) => ({ apikey: k, Authorization: `Bearer ${k}`, 'Content-Type': 'application/json' })
  const g = await fetch(`${URL_}/auth/v1/admin/generate_link`, { method: 'POST', headers: h(SERVICE), body: JSON.stringify({ type: 'magiclink', email }) }).then(r => r.json())
  const hash = g.hashed_token ?? g.properties?.hashed_token
  const s = await fetch(`${URL_}/auth/v1/verify`, { method: 'POST', headers: h(ANON), body: JSON.stringify({ type: 'magiclink', token_hash: hash }) }).then(r => r.json())
  return s.access_token
}

async function rest(path, init = {}) {
  const r = await fetch(`${URL_}/rest/v1/${path}`, {
    ...init,
    headers: { apikey: SERVICE, Authorization: `Bearer ${SERVICE}`, 'Content-Type': 'application/json', Prefer: 'return=representation', ...(init.headers ?? {}) },
  })
  const body = await r.text()
  if (!r.ok) throw new Error(`${r.status} ${body}`)
  return body ? JSON.parse(body) : null
}

async function pagar(jwt, consultationId) {
  const r = await fetch(`${URL_}/functions/v1/mp-payment`, {
    method: 'POST',
    headers: { apikey: ANON, Authorization: `Bearer ${jwt}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ consultationId, cardToken: 'tok_inexistente', paymentMethodId: 'master', useCredits: false }),
  })
  return { status: r.status, body: await r.json().catch(() => null) }
}

test('mp-payment no cobra un turno ajeno ni uno cancelado (migración 263)', { skip: sinCredenciales || !URL_ || !SERVICE || !ANON ? 'sin credenciales de staging' : false }, async () => {
  const [{ id: paciente }] = await sql(`select id from profiles where email = '${PACIENTE_EMAIL}' limit 1`)
  const [{ email: otroEmail }] = await sql(`select email from profiles where role = 'patient' and email is not null and email <> '${PACIENTE_EMAIL}'
      and titular_id is null and email like '%@%' order by created_at limit 1`)
  const ids = []
  try {
    const [ajeno] = await rest('consultations', { method: 'POST', body: JSON.stringify({
      patient_id: paciente, professional_id: PRO, modality: 'video', status: 'pending', payment_status: 'pending_payment',
      price_at_booking: 18000, scheduled_at: `${diaHabil(5)}T09:15:00-03:00`,
    }) })
    ids.push(ajeno.id)
    const [cancelado] = await rest('consultations', { method: 'POST', body: JSON.stringify({
      patient_id: paciente, professional_id: PRO, modality: 'video', status: 'cancelled', payment_status: 'pending_payment',
      price_at_booking: 18000, scheduled_at: `${diaHabil(5)}T09:30:00-03:00`,
    }) })
    ids.push(cancelado.id)

    const jwtOtro = await sesion(otroEmail)
    const h = await pagar(jwtOtro, ajeno.id)
    assert.equal(h.status, 403, `(h) otro paciente no paga un turno ajeno: ${JSON.stringify(h.body)}`)

    const jwtPaciente = await sesion(PACIENTE_EMAIL)
    const i = await pagar(jwtPaciente, cancelado.id)
    assert.equal(i.status, 409, `(i) un turno cancelado no se cobra: ${JSON.stringify(i.body)}`)

    const pagos = await rest(`payments?select=id&consultation_id=in.(${ids.join(',')})`)
    assert.equal(pagos.length, 0, 'no se creó ningún pago')

    // (m) con un pago en revisión en MP, no se cobra otra vez
    const [enRevision] = await rest('consultations', { method: 'POST', body: JSON.stringify({
      patient_id: paciente, professional_id: PRO, modality: 'video', status: 'pending', payment_status: 'pending_payment',
      price_at_booking: 18000, scheduled_at: `${diaHabil(5)}T09:45:00-03:00`,
    }) })
    ids.push(enRevision.id)
    await rest('payments', { method: 'POST', body: JSON.stringify({
      consultation_id: enRevision.id, patient_id: paciente, professional_id: PRO, method: 'card',
      gross_amount: 18000, charged_amount: 18000, net_to_professional: 14040, status: 'pending',
    }) })
    const m = await pagar(jwtPaciente, enRevision.id)
    assert.equal(m.status, 409, `(m) con un pago en revisión no se cobra de nuevo: ${JSON.stringify(m.body)}`)
  } finally {
    if (ids.length) {
      await rest(`payments?consultation_id=in.(${ids.join(',')})`, { method: 'DELETE' }).catch(() => {})
      await rest(`consultations?id=in.(${ids.join(',')})`, { method: 'DELETE' }).catch(() => {})
    }
  }
})
