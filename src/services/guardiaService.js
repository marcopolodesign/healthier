import { supabase } from '../lib/supabase'
import { normalizar } from '../lib/guardia'

/**
 * Guardia on demand (super admin, migración 271): verticales con consulta
 * inmediata, conexiones de profesionales y pedidos sin atender en un rango de
 * hasta 8 días. Todo sale de una sola RPC `security definer` que sólo deja
 * pasar al super admin.
 */
export const guardiaService = {
  async getRango({ desde, hasta, incluirPrueba = false }) {
    const { data, error } = await supabase.rpc('guardia_ondemand', {
      p_desde: desde.toISOString(),
      p_hasta: hasta.toISOString(),
      p_incluir_prueba: incluirPrueba,
    })
    if (error) throw error
    return normalizar(data)
  },
}
