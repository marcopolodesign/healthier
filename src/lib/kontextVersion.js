/**
 * Versión de Kontext (`?kv=`) que le tocó a la visita en una página.
 *
 * El parámetro lo pone bc.js al cargar la página. Al navegar adentro de la SPA (registro → logo → home) la ruta vuelve sin él y bc.js no
 * corre de nuevo: sin esto la persona vería la página de siempre y Kontext la seguiría contando en la nueva. Se recuerda en memoria, por
 * ruta: una recarga la borra y ahí decide otra vez bc.js.
 */
const vistas = new Map()

export function versionKontext(pathname, search) {
  const ruta = String(pathname || '/').replace(/\/+$/, '') || '/'
  const kv = new URLSearchParams(search || '').get('kv')
  if (kv !== null) vistas.set(ruta, kv)
  return vistas.get(ruta) ?? null
}
