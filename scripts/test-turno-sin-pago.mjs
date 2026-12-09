#!/usr/bin/env node
/**
 * Control de la migración 262 contra la base de STAGING: un turno sin pagar no
 * avisa ni se confirma.
 *
 *   (a) el paciente reserva (`pending` / `pending_payment`): NO sale el mail de
 *       reserva ni el push al profesional (ni marca ni request en pg_net);
 *   (b) el profesional intenta confirmarlo: la base lo rechaza;
 *   (c) el paciente intenta crearlo ya `confirmed` sin pagar: rechazado;
 *   (d) el profesional agenda un control (`confirmed`, lo crea él): sigue
 *       andando y avisa al crearse, como antes;
 *   (e) el pago se aprueba (service role, como `mp-payment`): pasa a
 *       `confirmed` y AHÍ sale el mail de reserva y el push al profesional.
 *
 * Todo corre en UNA transacción que se deshace con un RAISE al final: no deja
 * filas ni manda nada (pg_net encola dentro de la transacción).
 *
 *   node --test scripts/test-turno-sin-pago.mjs      (desde website/)
 *
 * Necesita SUPABASE_ACCESS_TOKEN y HEALTHIER_STAGING_SUPABASE_REF (~/Local/.env).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

const TOKEN = process.env.SUPABASE_ACCESS_TOKEN
const REF = process.env.HEALTHIER_STAGING_SUPABASE_REF
const PRO = '5eed0001-0000-4000-8000-000000000001' // Valentina Ortega (seed de staging): lun–sáb 9–13, lun–vie 15–19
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

function diaHabil() {
  const d = new Date(Date.now() - 3 * 3600e3)
  d.setUTCDate(d.getUTCDate() + 3)
  while ([0, 6].includes(d.getUTCDay())) d.setUTCDate(d.getUTCDate() + 1)
  return d.toISOString().slice(0, 10)
}

test('un turno sin pagar no avisa ni se confirma (migración 262)', { skip: !TOKEN || !REF ? 'sin SUPABASE_ACCESS_TOKEN / HEALTHIER_STAGING_SUPABASE_REF' : false }, async () => {
  const [{ id: paciente }] = await sql(`select id from profiles where email = '${PACIENTE_EMAIL}' limit 1`)
  const dia = diaHabil()
  const hora = `${dia}T10:30:00-03:00`
  const horaPro = `${dia}T11:45:00-03:00`

  // Mails/push encolados en pg_net para una consulta (dentro de la transacción).
  const encolados = (tipo) => `(select count(*) from net.http_request_queue
      where convert_from(body, 'utf8') like '%' || vid::text || '%'
        and convert_from(body, 'utf8') like '%${tipo}%')`

  let mensaje = ''
  try {
    await sql(`
      do $do$
      declare vid uuid; vpro uuid; r text := ''; n int; m timestamptz; p timestamptz; st text;
      begin
        -- (a) el paciente reserva sin pagar
        perform set_config('request.jwt.claims', '{"sub":"${paciente}","role":"authenticated"}', true);
        execute 'set local role authenticated';
        insert into consultations (patient_id, professional_id, modality, status, payment_status, price_at_booking, scheduled_at)
        values ('${paciente}', '${PRO}', 'video', 'pending', 'pending_payment',
                18000,
                '${hora}')
        returning id into vid;
        execute 'reset role';
        select mail_reserva_enviado_at, pro_avisado_nueva_at into m, p from consultations where id = vid;
        r := r || 'a_marcas=' || (m is null and p is null)::text || ';';
        select ${encolados('reserva')} into n;  r := r || 'a_mail=' || n || ';';
        select ${encolados('pro-consulta-nueva')} into n;  r := r || 'a_push=' || n || ';';

        -- (b) el profesional intenta confirmarlo
        perform set_config('request.jwt.claims', '{"sub":"${PRO}","role":"authenticated"}', true);
        execute 'set local role authenticated';
        begin
          update consultations set status = 'confirmed' where id = vid;
          r := r || 'b=aceptado;';
        exception when others then
          r := r || 'b=rechazado:' || sqlerrm || ';';
        end;
        -- (b2) ni empezarlo
        begin
          update consultations set status = 'in_progress' where id = vid;
          r := r || 'b2=aceptado;';
        exception when others then
          r := r || 'b2=rechazado;';
        end;

        -- (d) el profesional agenda un control: nace confirmed, avisa al crearse
        begin
          insert into consultations (patient_id, professional_id, modality, status, scheduled_at)
          values ('${paciente}', '${PRO}', 'video', 'confirmed', '${horaPro}')
          returning id into vpro;
          r := r || 'd=ok;';
        exception when others then
          r := r || 'd=error:' || sqlerrm || ';';
        end;
        execute 'reset role';
        if vpro is not null then
          select mail_reserva_enviado_at into m from consultations where id = vpro;
          r := r || 'd_mail=' || (m is not null)::text || ';';
        end if;

        -- (c) el paciente intenta crearlo ya confirmado sin pagar
        perform set_config('request.jwt.claims', '{"sub":"${paciente}","role":"authenticated"}', true);
        execute 'set local role authenticated';
        begin
          insert into consultations (patient_id, professional_id, modality, status, payment_status, scheduled_at)
          values ('${paciente}', '${PRO}', 'video', 'confirmed', 'pending_payment', '${dia}T12:15:00-03:00');
          r := r || 'c=aceptado;';
        exception when others then
          r := r || 'c=rechazado;';
        end;
        execute 'reset role';

        -- (e) el pago se aprueba (lo que hace mp-payment con la service key)
        perform set_config('request.jwt.claims', '{"role":"service_role"}', true);
        -- Primero una tarjeta rechazada (reintento): rejected → paid tampoco duplica avisos.
        update consultations set payment_status = 'rejected' where id = vid;
        update consultations set payment_status = 'paid', paid_at = now(), status = 'confirmed' where id = vid;
        select status, mail_reserva_enviado_at, pro_avisado_nueva_at into st, m, p from consultations where id = vid;
        r := r || 'e_status=' || st || ';e_marcas=' || (m is not null and p is not null)::text || ';';
        select ${encolados('reserva')} into n;  r := r || 'e_mail=' || n || ';';
        select ${encolados('pro-consulta-nueva')} into n;  r := r || 'e_push=' || n || ';';
        select ${encolados('pro-pago-recibido')} into n;  r := r || 'e_pago=' || n || ';';

        raise exception 'RESULTADO|%', r;
      end
      $do$;`)
  } catch (e) {
    mensaje = String(e.message)
  }
  const m = mensaje.match(/RESULTADO\|([^"\\]*)/)
  assert.ok(m, `la prueba no llegó al final: ${mensaje}`)
  const r = Object.fromEntries(m[1].split(';').filter(Boolean).map((kv) => {
    const i = kv.indexOf('=')
    return [kv.slice(0, i), kv.slice(i + 1)]
  }))
  console.log(r)

  assert.equal(r.a_marcas, 'true', '(a) un turno sin pagar no debe marcar mail ni push de reserva')
  assert.equal(r.a_mail, '0', '(a) no debe encolarse el mail de reserva de un turno sin pagar')
  assert.equal(r.a_push, '0', '(a) no debe encolarse el push al profesional de un turno sin pagar')
  assert.match(r.b, /^rechazado:.*no está pago/, '(b) el profesional no puede confirmar un turno sin pagar')
  assert.equal(r.b2, 'rechazado', '(b2) el profesional no puede empezar un turno sin pagar')
  assert.equal(r.c, 'rechazado', '(c) el paciente no puede crear un turno confirmado sin pagar')
  assert.equal(r.d, 'ok', `(d) el profesional tiene que poder agendar un control: ${r.d}`)
  assert.equal(r.d_mail, 'true', '(d) el control que agenda el profesional sigue avisando al crearse')
  assert.equal(r.e_status, 'confirmed', '(e) el pago confirma el turno')
  assert.equal(r.e_marcas, 'true', '(e) al pagarse salen el mail de reserva y el push al profesional')
  assert.ok(Number(r.e_mail) >= 1, '(e) se encola el mail de reserva al pagarse')
  assert.equal(Number(r.e_mail), 1, '(e) se encola UN mail de reserva al pagarse')
  assert.equal(Number(r.e_push), 1, '(e) se encola UN push "Nueva consulta" al pagarse')
  assert.equal(Number(r.e_pago), 0, '(e) no se duplica con "Te pagaron la consulta"')
})
