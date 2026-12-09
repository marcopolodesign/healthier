-- 270 — Intentos de conectar Mercado Pago (profesionales)
--
-- Por qué: el 2026-12-09 un profesional tocó "Conectar" 7 veces desde la app de
-- Android y Mercado Pago nunca lo devolvió. No quedaba rastro de ningún intento:
-- sólo se veía la conexión que salía bien. Ahora `mp-connect` anota cada intento
-- al iniciarlo y lo cierra cuando Mercado Pago vuelve (con éxito o con error).
-- Un intento que sigue 'iniciado' después de la hora de validez del state es
-- "sin vuelta": el profesional abandonó o Mercado Pago lo frenó en su pantalla.
--
-- Escribe sólo `mp-connect` (service role). Lee el super admin (y el propio
-- profesional, sus filas). Nadie más.

create table if not exists public.mp_conexion_intentos (
  id uuid primary key default gen_random_uuid(),
  professional_id uuid not null references public.profiles(id) on delete cascade,
  -- Desde dónde tocó "Conectar": la web en un navegador o la web dentro de la app.
  origen text not null check (origen in ('web', 'app_ios', 'app_android')),
  -- Adónde vuelve al terminar: la web, o la app (healthier://mp-conectado).
  vuelta text not null default 'web' check (vuelta in ('web', 'app')),
  user_agent text,
  estado text not null default 'iniciado' check (estado in ('iniciado', 'conectado', 'error')),
  -- Código del error: invalid_state, state_expired, token_exchange, db_save, mp:<error de MP>.
  error text,
  mp_user_id text,
  iniciado_at timestamptz not null default now(),
  volvio_at timestamptz
);

-- sha256 del state firmado de ese intento: el callback cierra justo esa fila
-- (y vuelve adonde pidió ESE intento) aunque haya otros abiertos.
alter table public.mp_conexion_intentos add column if not exists state_hash text;

create index if not exists mp_conexion_intentos_pro_idx
  on public.mp_conexion_intentos (professional_id, iniciado_at desc);
create index if not exists mp_conexion_intentos_fecha_idx
  on public.mp_conexion_intentos (iniciado_at desc);

alter table public.mp_conexion_intentos enable row level security;

drop policy if exists "mp_conexion_intentos_super_admin_lee" on public.mp_conexion_intentos;
create policy "mp_conexion_intentos_super_admin_lee"
  on public.mp_conexion_intentos for select to authenticated
  using (public.get_my_role() = 'super_admin');

drop policy if exists "mp_conexion_intentos_propios" on public.mp_conexion_intentos;
create policy "mp_conexion_intentos_propios"
  on public.mp_conexion_intentos for select to authenticated
  using (professional_id = auth.uid());

-- Sin policies de escritura: sólo el service role (mp-connect) inserta y actualiza.
revoke insert, update, delete on public.mp_conexion_intentos from anon, authenticated;
