-- 280 · Farmacia: la regla de necesidad no se llama sin sesión (2026-12-23)
--
-- `farmacia_necesidad_sugerida` (248) quedó con el EXECUTE por defecto de
-- PUBLIC. Sólo expone la clasificación de un nombre, pero ninguna función
-- SECURITY DEFINER queda abierta a anon sin motivo
-- (control: scripts/verificar-rpc-anonimas.mjs).

REVOKE ALL ON FUNCTION public.farmacia_necesidad_sugerida(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.farmacia_necesidad_sugerida(text) TO authenticated, service_role;
