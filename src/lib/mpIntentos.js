/**
 * Intentos de conectar Mercado Pago (migración 270). `mp-connect` anota cada
 * "Conectar" y lo cierra cuando Mercado Pago vuelve. Si pasó la hora de
 * validez del enlace y sigue abierto, Mercado Pago nunca devolvió al
 * profesional: abandonó o Mercado Pago lo frenó en su propia pantalla.
 */
const VALIDEZ_MS = 60 * 60 * 1000

export function resultadoIntento(intento, ahora = Date.now()) {
  if (intento.estado === 'conectado') return 'conectado'
  if (intento.estado === 'error') return 'error'
  return ahora - new Date(intento.iniciado_at).getTime() > VALIDEZ_MS ? 'sin_vuelta' : 'en_curso'
}

export const RESULTADO_LABEL = {
  conectado: 'Conectado',
  error: 'Error',
  sin_vuelta: 'Sin vuelta',
  en_curso: 'En curso',
}

export const RESULTADO_CLASE = {
  conectado: 'text-emerald-700',
  error: 'text-red-600',
  sin_vuelta: 'text-amber-700',
  en_curso: 'text-gray-500',
}

export const ORIGEN_LABEL = {
  web: 'Web',
  app_ios: 'App iPhone',
  app_android: 'App Android',
}

/** Código de error legible para el super admin. */
export function errorIntentoLegible(error) {
  if (!error) return ''
  if (error.startsWith('mp:')) return `Mercado Pago: ${error.slice(3)}`
  return {
    token_exchange: 'falló el canje con Mercado Pago',
    db_save: 'no se pudo guardar la cuenta',
    invalid_state: 'enlace inválido',
    state_expired: 'enlace vencido',
  }[error] ?? error
}
