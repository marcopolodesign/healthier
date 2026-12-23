/**
 * pharmacyAdminService.js — catalog CRUD + Excel import/export + MP
 * connection for the pharmacy back-office panel. Mirrors mpService.js's
 * connect/disconnect pattern but against pharmacy-mp-connect /
 * pharmacy_mp_accounts instead of the professional's mp-connect.
 */
import { supabase, toCamelCase, toSnakeCase } from '../lib/supabase'
import { traerTodo } from '../lib/traerTodo'
import { medicationOrdersService } from './medicationOrdersService'
import { callEdgeFunction } from '../lib/edgeFunction'
import { PRESCRIPTION_TYPE_LABELS } from '../lib/pharmacyExcel'
import { NECESIDAD_LABELS } from '../lib/pharmacyProducts'

const PHARMACY_ID = medicationOrdersService.PHARMACY_ID
const PRODUCT_IMAGES_BUCKET = 'pharmacy-products'
export const PRODUCT_IMAGE_MAX_BYTES = 5 * 1024 * 1024

export const pharmacyAdminService = {
  PHARMACY_ID,

  // ── Catálogo ──────────────────────────────────────────────────────────
  async getCatalog() {
    const data = await traerTodo(() => supabase
      .from('pharmacy_products')
      .select('*')
      .eq('pharmacy_id', PHARMACY_ID)
      .order('name')
      .order('id'))
    return toCamelCase(data)
  },

  async upsertProduct(product) {
    const { data, error } = await supabase
      .from('pharmacy_products')
      .upsert(toSnakeCase({ pharmacyId: PHARMACY_ID, ...product }), { onConflict: 'id' })
      .select()
      .single()
    if (error) throw error
    return toCamelCase(data)
  },

  /**
   * La necesidad del producto en el mosaico del paciente (migración 246).
   * `null` = sin necesidad: el producto sólo aparece en su categoría.
   */
  async setNecesidad(productId, necesidad) {
    // Elegida a mano: queda de la farmacia y la regla automática no la pisa
    // más (migración 248).
    const { data, error } = await supabase
      .from('pharmacy_products')
      .update({ necesidad: necesidad || null, necesidad_origen: 'farmacia' })
      .eq('id', productId)
      .select()
    if (error) throw new Error(`No se pudo guardar la necesidad: ${error.message}`)
    if (!data?.length) throw new Error('El producto no se actualizó (sin permiso o no existe).')
    return toCamelCase(data[0])
  },

  /**
   * La farmacia confirma la necesidad que puso la regla automática
   * (`necesidad_origen` 'auto' → 'farmacia', migración 248). No cambia la
   * necesidad: sólo deja de figurar "para revisar".
   */
  async confirmarNecesidad(productId) {
    const { data, error } = await supabase
      .from('pharmacy_products')
      .update({ necesidad_origen: 'farmacia' })
      .eq('id', productId)
      .select()
    if (error) throw new Error(`No se pudo confirmar la necesidad: ${error.message}`)
    if (!data?.length) throw new Error('El producto no se actualizó (sin permiso o no existe).')
    return toCamelCase(data[0])
  },

  /** Cuántos productos tienen la necesidad puesta por la regla y sin revisar (super admin). */
  async contarNecesidadesARevisar() {
    const { count, error } = await supabase
      .from('pharmacy_products')
      .select('id', { count: 'exact', head: true })
      .eq('pharmacy_id', PHARMACY_ID)
      .eq('necesidad_origen', 'auto')
    if (error) throw new Error(`No se pudo contar las necesidades a revisar: ${error.message}`)
    return count ?? 0
  },

  /**
   * Sube la foto de un producto al bucket `pharmacy-products` y la deja en su
   * `image_url`. Cada subida usa un nombre nuevo (id + hora) para que la
   * foto reemplazada no quede servida desde la caché del CDN. Sólo el
   * administrador de la farmacia tiene permiso (migración 182 + RLS de
   * pharmacy_products). Los errores se tiran con el mensaje real.
   */
  async uploadProductImage(productId, file) {
    const tipos = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' }
    const ext = tipos[file?.type]
    if (!ext) throw new Error('La foto tiene que ser JPG, PNG o WEBP.')
    if (file.size > PRODUCT_IMAGE_MAX_BYTES) {
      throw new Error(`La foto pesa ${(file.size / 1024 / 1024).toFixed(1)} MB y el máximo es 5 MB.`)
    }
    const path = `${productId}-${Date.now()}.${ext}`
    const { error: upErr } = await supabase.storage
      .from(PRODUCT_IMAGES_BUCKET)
      .upload(path, file, { contentType: file.type, cacheControl: '31536000', upsert: false })
    if (upErr) throw new Error(`No se pudo subir la foto: ${upErr.message}`)
    const { data: pub } = supabase.storage.from(PRODUCT_IMAGES_BUCKET).getPublicUrl(path)
    const { data, error } = await supabase
      .from('pharmacy_products')
      .update({ image_url: pub.publicUrl })
      .eq('id', productId)
      .select()
    if (error) throw new Error(`La foto se subió pero no se pudo guardar en el producto: ${error.message}`)
    if (!data?.length) throw new Error('La foto se subió pero el producto no se actualizó (sin permiso o no existe).')
    return toCamelCase(data[0])
  },

  async deleteProduct(id) {
    const { error } = await supabase.from('pharmacy_products').delete().eq('id', id)
    if (error) throw error
  },

  /**
   * Importa el Excel: los SKU que ya existen se ACTUALIZAN por id y el resto
   * se inserta. No se usa `upsert`: con la sesión de la farmacia (RLS) el
   * INSERT ... ON CONFLICT chocaba con la clave primaria (23505) y la
   * importación entera fallaba. Las filas sin SKU siempre son nuevas.
   * Los errores salen con el mensaje real.
   */
  async bulkUpsertFromImport(rows) {
    const summary = { inserted: 0, updated: 0, errors: [] }

    const rowToPayload = r => toSnakeCase({
      pharmacyId: PHARMACY_ID,
      sku: r.sku || null,
      name: r.nombre,
      presentation: r.presentacion ?? null,
      price: r.precio,
      stockQuantity: r.stock,
      prescriptionType: r.prescriptionType,
      // Sólo si la celda "Necesidad" trae un valor. Vacía o sin columna: en un
      // alta la pone la regla; en un producto que ya existe queda la que tenía
      // (mandar null la borraba y bloqueaba la regla). Se quita desde el panel.
      ...(r.necesidad && { necesidad: r.necesidad }),
    })

    const skus = rows.map(r => r.sku).filter(Boolean)
    const existingBySku = new Map()
    for (let i = 0; i < skus.length; i += 200) {
      const { data, error } = await supabase
        .from('pharmacy_products')
        .select('id, sku')
        .eq('pharmacy_id', PHARMACY_ID)
        .in('sku', skus.slice(i, i + 200))
      if (error) throw new Error(`No se pudo leer el catálogo actual: ${error.message}`)
      for (const p of data ?? []) existingBySku.set(p.sku, p.id)
    }

    const toUpdate = rows.filter(r => r.sku && existingBySku.has(r.sku))
    const toInsert = rows.filter(r => !r.sku || !existingBySku.has(r.sku))

    for (let i = 0; i < toUpdate.length; i += 20) {
      const results = await Promise.all(toUpdate.slice(i, i + 20).map(async r => {
        const { data, error } = await supabase
          .from('pharmacy_products')
          .update(rowToPayload(r))
          .eq('id', existingBySku.get(r.sku))
          .select('id')
        if (error) return `Fila ${r._row} (${r.sku}): ${error.message}`
        if (!data?.length) return `Fila ${r._row} (${r.sku}): no se pudo actualizar (sin permiso)`
        return null
      }))
      for (const err of results) err ? summary.errors.push(err) : summary.updated++
    }

    if (toInsert.length) {
      const payload = toInsert.map(r => ({ ...rowToPayload(r), category: r.category ?? 'clinica' }))
      const { data, error } = await supabase.from('pharmacy_products').insert(payload).select('id')
      if (error) summary.errors.push(`Productos nuevos: ${error.message}`)
      else summary.inserted = data?.length ?? payload.length
    }

    if (summary.errors.length && !summary.updated && !summary.inserted) {
      throw new Error(summary.errors.slice(0, 3).join(' · '))
    }
    return summary
  },

  async exportCatalogRows() {
    const products = await this.getCatalog()
    return products.map(p => ({
      SKU: p.sku ?? '',
      Nombre: p.name,
      Presentación: p.presentation ?? '',
      Precio: p.price,
      Stock: p.stockQuantity,
      'Categoría receta': PRESCRIPTION_TYPE_LABELS[p.prescriptionType] ?? PRESCRIPTION_TYPE_LABELS.venta_libre,
      Disponible: p.inStock ? 'SI' : 'NO',
      Necesidad: NECESIDAD_LABELS[p.necesidad] ?? '',
    }))
  },

  // ── Mercado Pago ──────────────────────────────────────────────────────
  /** URL de autorización de MP pedida con la sesión — ver mpService.getMpConnectUrl. La farmacia la resuelve el servidor. */
  async getMpConnectUrl() {
    try {
      const result = await callEdgeFunction('pharmacy-mp-connect', { action: 'authorize' })
      if (!result?.url) throw new Error('No recibimos el enlace de Mercado Pago')
      return { data: result.url, error: null }
    } catch (err) {
      return { data: null, error: err.message }
    }
  },

  async disconnectMp() {
    try {
      // pharmacyId lo ignora la función nueva (resuelve la farmacia del lado del servidor); va igual
      // para que el desconectar siga andando contra la versión vieja durante el pase.
      await callEdgeFunction('pharmacy-mp-connect', { action: 'disconnect', pharmacyId: PHARMACY_ID })
      return { data: true, error: null }
    } catch (err) {
      return { data: null, error: err.message }
    }
  },

  async getConnectionStatus() {
    try {
      const { data, error } = await supabase
        .from('pharmacies')
        .select('mp_connected')
        .eq('id', PHARMACY_ID)
        .maybeSingle()
      if (error) return { data: { connected: false }, error: error.message }
      return { data: { connected: !!data?.mp_connected }, error: null }
    } catch (err) {
      return { data: { connected: false }, error: err.message }
    }
  },

  // ── Configuración ─────────────────────────────────────────────────────
  async getPharmacy() {
    const { data, error } = await supabase
      .from('pharmacies')
      .select('*')
      .eq('id', PHARMACY_ID)
      .single()
    if (error) throw error
    return toCamelCase(data)
  },

  async updatePharmacy(fields) {
    const { data, error } = await supabase
      .from('pharmacies')
      .update(toSnakeCase(fields))
      .eq('id', PHARMACY_ID)
      .select()
      .single()
    if (error) throw error
    return toCamelCase(data)
  },
}
