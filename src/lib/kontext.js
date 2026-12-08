/**
 * Kontext (Marco Polo) — aviso de lead.
 *
 * Kontext mide las landings con pauta (`/`, `/landing/profesionales` y `/landing/pediatria`; el cargador está en index.html y sólo
 * existe si el build define VITE_KONTEXT). El lead de Healthier no es "mandó un formulario" sino "terminó su
 * alta" (paciente: terminó el onboarding; profesional: mandó el legajo), y eso pasa en otra ruta, muchas veces
 * después de recargar o de volver de Google. Por eso la página avisa acá, al terminar.
 *
 * Qué viaja: el sitio, el identificador de la visita que dejó Kontext en la cookie `_bcv` y el id de la cuenta
 * (uuid). Nada más: ni nombre, ni email, ni teléfono, ni datos clínicos. El servidor de Kontext NO le cree a la
 * página: busca ese id en la base de Healthier (sólo lectura) y lo cuenta sólo si de verdad terminó su alta hace
 * un rato y no es de prueba.
 *
 * Sin Kontext prendido, o sin la cookie (la persona no pasó por una landing medida), no hace nada.
 * Nunca tira: un aviso que falla no puede frenar el alta.
 */
export function avisarLeadKontext(id) {
  try {
    const k = typeof window !== 'undefined' ? window.__kontext : null
    if (!k || !k.api || !k.sitio || typeof id !== 'string' || !id) return false
    const m = document.cookie.match(/(?:^|; )_bcv=([^;]*)/)
    if (!m) return false
    const body = JSON.stringify({ sitio: k.sitio, vid: decodeURIComponent(m[1]), prospecto: id })
    const url = `${k.api}/lead`
    if (navigator.sendBeacon && navigator.sendBeacon(url, new Blob([body], { type: 'text/plain' }))) return true
    fetch(url, { method: 'POST', body, headers: { 'content-type': 'text/plain' }, keepalive: true, credentials: 'omit' }).catch(() => {})
    return true
  } catch {
    return false
  }
}
