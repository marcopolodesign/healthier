/**
 * Trae TODAS las filas de una consulta de Supabase, de a páginas.
 *
 * PostgREST corta cualquier respuesta en 1.000 filas sin avisar. Con el
 * catálogo completo de la farmacia (~3.400 productos, 2026-11-30) el panel
 * mostraba "1000 productos" y el paciente no encontraba lo que quedaba
 * después de la "C". Toda lectura de una tabla que puede pasar de mil filas
 * va por acá.
 *
 * `armar` devuelve la consulta sin `.range()` — tiene que tener un `.order()`
 * estable para que las páginas no se pisen.
 */
const PAGINA = 1000

export async function traerTodo(armar) {
  const filas = []
  for (;;) {
    const desde = filas.length
    const { data, error } = await armar().range(desde, desde + PAGINA - 1)
    if (error) throw error
    // Se corta recién con una página vacía: si el tope del servidor fuera
    // menor a PAGINA, una página "corta" no querría decir que se terminó.
    if (!data?.length) return filas
    filas.push(...data)
  }
}
