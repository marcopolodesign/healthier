import { useState, useEffect, useRef, useMemo } from 'react'
import { UploadSimple, DownloadSimple, ShoppingBag, Lock, ImageBroken, X, Camera, CircleNotch, Sparkle, Check } from '@phosphor-icons/react'
import { pharmacyAdminService, PRODUCT_IMAGE_MAX_BYTES } from '../../services/pharmacyAdminService'
import { parseCatalogFile, validateRows, buildCatalogWorkbook, PRESCRIPTION_TYPE_LABELS } from '../../lib/pharmacyExcel'
import { toast } from '../../components/Toast'
import { formatARS } from '../../lib/format'
import { NECESIDADES } from '../../lib/pharmacyProducts'

// Que haya `image_url` no quiere decir que la foto se vea: parte del catálogo
// apunta a links de un banco de imágenes que hoy dan 404. Por eso el estado de
// cada foto se prueba de verdad, cargándola, y no se mira sólo si el campo está
// vacío. Cada producto queda en 'ok', 'rota' o 'falta' (sin link); mientras
// carga no tiene entrada. El resultado se guarda por URL: cuando la farmacia
// sube una foto nueva sólo se prueba ésa, no el catálogo entero.
// Con el catálogo completo (~3.400 productos) se prueban sólo las fotos de
// las filas que están en pantalla (`aProbar`): bajar todas eran ~50 MB.
function useEstadoFotos(products, aProbar) {
  const [porUrl, setPorUrl] = useState({})
  const probadas = useRef(new Set())
  useEffect(() => {
    for (const p of aProbar) {
      const url = p.imageUrl
      if (!url || probadas.current.has(url)) continue
      probadas.current.add(url)
      const img = new Image()
      img.onload = () => setPorUrl(prev => ({ ...prev, [url]: 'ok' }))
      img.onerror = () => setPorUrl(prev => ({ ...prev, [url]: 'rota' }))
      img.src = url
    }
  }, [aProbar])
  const estado = useMemo(() => {
    const e = {}
    for (const p of products) e[p.id] = p.imageUrl ? porUrl[p.imageUrl] : 'falta'
    return e
  }, [products, porUrl])
  const marcarRota = (url) => setPorUrl(prev => ({ ...prev, [url]: 'rota' }))
  return [estado, marcarRota]
}

function Miniatura({ product, estado, onFalla, onSubir, subiendo }) {
  const sinFoto = estado === 'falta' || estado === 'rota'
  const accion = sinFoto ? 'Subir foto' : 'Cambiar foto'
  const detalle = estado === 'rota' ? 'La foto no carga (el link está roto). ' : estado === 'falta' ? 'Sin foto: los pacientes no lo ven. ' : ''
  return (
    <button
      type="button"
      onClick={onSubir}
      disabled={subiendo}
      title={`${detalle}${accion}`}
      aria-label={`${accion} de ${product.name}`}
      className={`group relative w-10 h-10 shrink-0 rounded-lg border bg-bg-surface overflow-visible cursor-pointer disabled:cursor-wait ${
        sinFoto ? 'border-dashed border-border-default' : 'border-border-default'
      }`}
    >
      <span className="absolute inset-0 rounded-lg overflow-hidden flex flex-col items-center justify-center text-text-tertiary">
        {sinFoto ? (
          <>
            <ImageBroken className="w-3.5 h-3.5" />
            <span className="text-[8px] leading-tight font-medium mt-0.5">Sin foto</span>
          </>
        ) : estado === 'ok' ? (
          <img src={product.imageUrl} alt={product.name} className="w-full h-full object-cover" onError={onFalla} />
        ) : null}
        {subiendo && (
          <span className="absolute inset-0 bg-bg-secondary/80 flex items-center justify-center">
            <CircleNotch className="w-4 h-4 text-brand animate-spin" />
          </span>
        )}
      </span>
      {!subiendo && (
        <span className="absolute -top-1.5 -right-1.5 w-4 h-4 rounded-full bg-brand text-white flex items-center justify-center shadow-sm group-hover:scale-110 transition-transform">
          <Camera className="w-2.5 h-2.5" weight="bold" />
        </span>
      )}
    </button>
  )
}

const FILAS = 50

export default function PharmacyCatalog({ profile }) {
  const [products, setProducts] = useState([])
  const [soloSinFoto, setSoloSinFoto] = useState(false)
  const [busqueda, setBusqueda] = useState('')
  const [cuantos, setCuantos] = useState(FILAS)
  // Necesidades que puso la regla automática y la farmacia todavía no revisó (migración 248).
  const [soloRevisar, setSoloRevisar] = useState(false)
  const [loading, setLoading] = useState(true)
  const [preview, setPreview] = useState(null) // { validRows, errors }
  const [importing, setImporting] = useState(false)
  const fileInputRef = useRef(null)
  const fotoInputRef = useRef(null)
  const fotoDestino = useRef(null)
  const [subiendoId, setSubiendoId] = useState(null)

  const isAdmin = profile?.role === 'pharmacy_admin'

  const load = () => {
    setLoading(true)
    pharmacyAdminService.getCatalog()
      .then(setProducts)
      .catch(() => toast.error('Error al cargar el catálogo'))
      .finally(() => setLoading(false))
  }
  useEffect(() => { load() }, [])

  const buscados = useMemo(() => {
    const q = busqueda.trim().toLowerCase()
    if (!q) return products
    return products.filter(p => p.name.toLowerCase().includes(q) || (p.sku ?? '').toLowerCase().includes(q))
  }, [products, busqueda])
  useEffect(() => { setCuantos(FILAS) }, [busqueda, soloSinFoto, soloRevisar])
  const [enPantalla, setEnPantalla] = useState([])
  const [estadoFotos, marcarRota] = useEstadoFotos(products, enPantalla)
  const revisando = enPantalla.some(p => p.imageUrl && !estadoFotos[p.id])
  const sinFoto = useMemo(
    () => buscados.filter(p => estadoFotos[p.id] === 'falta' || estadoFotos[p.id] === 'rota'),
    [buscados, estadoFotos],
  )
  const aRevisar = useMemo(() => buscados.filter(p => p.necesidadOrigen === 'auto'), [buscados])
  const base = soloRevisar && aRevisar.length > 0 ? aRevisar
    : soloSinFoto && sinFoto.length > 0 ? sinFoto
    : buscados
  const visibles = useMemo(() => base.slice(0, cuantos), [base, cuantos])
  useEffect(() => { setEnPantalla(visibles) }, [visibles])

  if (!isAdmin) {
    return (
      <div className="space-y-6 animate-fade-in">
        <h1 className="text-2xl font-bold text-text-primary">Catálogo</h1>
        <div className="card text-center py-16">
          <Lock className="h-10 w-10 text-text-muted mx-auto mb-3" />
          <p className="text-text-secondary">Solo el Administrador puede editar el catálogo.</p>
        </div>
      </div>
    )
  }

  const elegirFoto = (productId) => {
    fotoDestino.current = productId
    fotoInputRef.current?.click()
  }

  // La necesidad define en qué foto del mosaico del paciente aparece el
  // producto (además de su categoría). Vacía = sólo en su categoría.
  // Cambiarla a mano la deja revisada: la regla automática no la pisa más.
  const cambiarNecesidad = async (product, necesidad) => {
    const antes = { necesidad: product.necesidad ?? null, necesidadOrigen: product.necesidadOrigen ?? null }
    setProducts(prev => prev.map(p => (p.id === product.id ? { ...p, necesidad: necesidad || null, necesidadOrigen: 'farmacia' } : p)))
    try {
      await pharmacyAdminService.setNecesidad(product.id, necesidad)
    } catch (err) {
      setProducts(prev => prev.map(p => (p.id === product.id ? { ...p, ...antes } : p)))
      toast.error(err?.message || String(err))
    }
  }

  // La necesidad que puso la regla está bien: queda revisada sin cambiarla.
  const confirmarNecesidad = async (product) => {
    setProducts(prev => prev.map(p => (p.id === product.id ? { ...p, necesidadOrigen: 'farmacia' } : p)))
    try {
      await pharmacyAdminService.confirmarNecesidad(product.id)
    } catch (err) {
      setProducts(prev => prev.map(p => (p.id === product.id ? { ...p, necesidadOrigen: 'auto' } : p)))
      toast.error(err?.message || String(err))
    }
  }

  const handleFoto = async (e) => {
    const file = e.target.files?.[0]
    e.target.value = ''
    const productId = fotoDestino.current
    if (!file || !productId) return
    if (file.size > PRODUCT_IMAGE_MAX_BYTES) {
      toast.error(`La foto pesa ${(file.size / 1024 / 1024).toFixed(1)} MB y el máximo es 5 MB.`)
      return
    }
    setSubiendoId(productId)
    try {
      const actualizado = await pharmacyAdminService.uploadProductImage(productId, file)
      setProducts(prev => prev.map(p => (p.id === productId ? { ...p, ...actualizado } : p)))
      toast.success(`Foto guardada: ${actualizado.name}`)
    } catch (err) {
      toast.error(err?.message || String(err))
    } finally {
      setSubiendoId(null)
    }
  }

  const handleExport = async () => {
    try {
      const rows = await pharmacyAdminService.exportCatalogRows()
      await buildCatalogWorkbook(rows)
      toast.success('Catálogo exportado')
    } catch {
      toast.error('Error al exportar el catálogo')
    }
  }

  const handleFile = async (e) => {
    const file = e.target.files?.[0]
    if (!file) return
    try {
      const rows = await parseCatalogFile(file)
      const { validRows, errors } = validateRows(rows)
      setPreview({ validRows, errors })
    } catch {
      toast.error('No se pudo leer el archivo — confirmá que sea un .xlsx válido')
    } finally {
      e.target.value = ''
    }
  }

  const confirmImport = async () => {
    if (!preview?.validRows?.length) return
    setImporting(true)
    try {
      const summary = await pharmacyAdminService.bulkUpsertFromImport(preview.validRows)
      const base = `${summary.inserted} nuevos, ${summary.updated} actualizados`
      if (summary.errors?.length) {
        toast.error(`Importación parcial: ${base}. ${summary.errors.length} con error — ${summary.errors[0]}`)
      } else {
        toast.success(`Importación completa: ${base}.${summary.inserted ? ' Cargá las fotos: los productos sin foto no se muestran a los pacientes.' : ''}`)
      }
      setPreview(null)
      load()
    } catch (err) {
      toast.error(`Error al importar el catálogo: ${err?.message ?? err}`)
    } finally {
      setImporting(false)
    }
  }

  return (
    <div className="space-y-6 animate-fade-in">
      <div className="flex items-start justify-between">
        <div>
          <h1 className="text-2xl font-bold text-text-primary">Catálogo</h1>
          <p className="text-text-secondary mt-1">{products.length} producto{products.length !== 1 ? 's' : ''}</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <button className="btn-secondary flex items-center gap-1.5" onClick={handleExport}>
            <DownloadSimple className="h-4 w-4" /> Exportar Excel
          </button>
          <button className="btn-primary flex items-center gap-1.5" onClick={() => fileInputRef.current?.click()}>
            <UploadSimple className="h-4 w-4" /> Importar Excel
          </button>
          <input ref={fileInputRef} type="file" accept=".xlsx" className="hidden" onChange={handleFile} />
          <input ref={fotoInputRef} type="file" accept="image/jpeg,image/png,image/webp" className="hidden" onChange={handleFoto} />
        </div>
      </div>

      {preview && (
        <div className="card space-y-3 border-brand/30">
          <p className="font-semibold text-text-primary">
            Vista previa: {preview.validRows.length} fila{preview.validRows.length !== 1 ? 's' : ''} válida{preview.validRows.length !== 1 ? 's' : ''}
            {preview.errors.length > 0 && `, ${preview.errors.length} con error`}
          </p>
          {preview.errors.length > 0 && (
            <ul className="text-sm text-danger space-y-0.5 max-h-32 overflow-y-auto">
              {preview.errors.map((e, i) => <li key={i}>{e.message}</li>)}
            </ul>
          )}
          <div className="flex gap-2">
            <button className="btn-primary" disabled={importing || !preview.validRows.length} onClick={confirmImport}>
              {importing ? 'Importando...' : 'Confirmar importación'}
            </button>
            <button className="btn-secondary" onClick={() => setPreview(null)}>Cancelar</button>
          </div>
        </div>
      )}

      {!loading && products.length > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          <input
            type="search"
            value={busqueda}
            onChange={e => setBusqueda(e.target.value)}
            placeholder={`Buscar entre ${products.length.toLocaleString('es-AR')} productos (nombre o SKU)`}
            className="form-input w-full sm:w-96"
          />
          {revisando && sinFoto.length === 0 ? (
            <span className="text-sm text-text-tertiary">Revisando fotos…</span>
          ) : sinFoto.length === 0 ? null : (
            <button
              type="button"
              onClick={() => { setSoloSinFoto(v => !v); setSoloRevisar(false) }}
              aria-pressed={soloSinFoto}
              className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-sm font-medium transition-colors ${
                soloSinFoto
                  ? 'bg-brand text-white border-brand'
                  : 'bg-bg-secondary text-text-primary border-border-default hover:bg-bg-surface'
              }`}
            >
              <ImageBroken className="h-4 w-4" />
              {sinFoto.length} producto{sinFoto.length !== 1 ? 's' : ''} sin foto
              {revisando && '…'}
              {soloSinFoto && <X className="h-3.5 w-3.5" />}
            </button>
          )}
          {sinFoto.length > 0 && (
            <span className="text-sm text-text-secondary">Los productos sin foto no se muestran a los pacientes.</span>
          )}
          {aRevisar.length > 0 && (
            <button
              type="button"
              onClick={() => { setSoloRevisar(v => !v); setSoloSinFoto(false) }}
              aria-pressed={soloRevisar}
              title="Healthier les asignó la necesidad (Dolor y fiebre, Resfrío y alergia…) según el nombre. Confirmala o cambiala."
              className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-sm font-medium transition-colors ${
                soloRevisar
                  ? 'bg-brand text-white border-brand'
                  : 'bg-bg-secondary text-text-primary border-border-default hover:bg-bg-surface'
              }`}
            >
              <Sparkle className="h-4 w-4" />
              {aRevisar.length} producto{aRevisar.length !== 1 ? 's' : ''} para revisar su necesidad
              {soloRevisar && <X className="h-3.5 w-3.5" />}
            </button>
          )}
          {soloSinFoto && !soloRevisar && (
            <span className="text-sm text-text-tertiary">Mostrando sólo los productos sin foto</span>
          )}
          {soloRevisar && (
            <span className="text-sm text-text-tertiary">Mostrando sólo las necesidades puestas automáticamente</span>
          )}
        </div>
      )}

      <div className="card p-0 overflow-hidden">
        {loading ? (
          <div className="p-6 space-y-3">{[1, 2, 3].map(i => <div key={i} className="h-12 bg-bg-surface rounded-lg animate-pulse" />)}</div>
        ) : products.length === 0 ? (
          <div className="text-center py-16">
            <ShoppingBag className="h-12 w-12 text-text-muted mx-auto mb-3" />
            <p className="text-text-secondary">Catálogo vacío — importá un Excel para empezar</p>
          </div>
        ) : (
          <div className="overflow-x-auto">
          {visibles.length === 0 && (
            <p className="text-center py-12 text-text-secondary">No encontramos productos para "{busqueda}"</p>
          )}
          <table className="w-full">
            <thead>
              <tr>
                <th className="table-header">SKU</th>
                <th className="table-header">Nombre</th>
                <th className="table-header hidden md:table-cell">Presentación</th>
                <th className="table-header">Precio</th>
                <th className="table-header">Stock</th>
                <th className="table-header hidden sm:table-cell">Categoría receta</th>
                <th className="table-header hidden lg:table-cell">Necesidad</th>
              </tr>
            </thead>
            <tbody>
              {visibles.map(p => (
                <tr key={p.id} className="table-row">
                  <td className="table-cell font-mono text-xs text-text-secondary">{p.sku || '—'}</td>
                  <td className="table-cell font-medium text-text-primary">
                    <div className="flex items-center gap-3 min-w-[10rem]">
                      <Miniatura
                        product={p}
                        estado={estadoFotos[p.id]}
                        onFalla={() => marcarRota(p.imageUrl)}
                        onSubir={() => elegirFoto(p.id)}
                        subiendo={subiendoId === p.id}
                      />
                      <span>{p.name}</span>
                    </div>
                  </td>
                  <td className="table-cell max-md:hidden text-text-secondary">{p.presentation || '—'}</td>
                  <td className="table-cell">{formatARS(p.price)}</td>
                  <td className="table-cell">{p.stockQuantity}</td>
                  <td className="table-cell max-sm:hidden">{PRESCRIPTION_TYPE_LABELS[p.prescriptionType] ?? PRESCRIPTION_TYPE_LABELS.venta_libre}</td>
                  <td className="table-cell max-lg:hidden">
                    <div className="flex items-center gap-2">
                      <select
                        value={p.necesidad ?? ''}
                        onChange={e => cambiarNecesidad(p, e.target.value)}
                        aria-label={`Necesidad de ${p.name}`}
                        className="form-select text-sm py-1.5 min-w-[10rem]"
                      >
                        <option value="">—</option>
                        {NECESIDADES.map(n => <option key={n.id} value={n.id}>{n.label}</option>)}
                      </select>
                      {/* Puesta por la regla automática y sin revisar: se confirma
                          con un toque o se cambia en el selector. */}
                      {p.necesidadOrigen === 'auto' && (
                        <button
                          type="button"
                          onClick={() => confirmarNecesidad(p)}
                          aria-label={`Confirmar la necesidad de ${p.name}`}
                          title="La puso Healthier según el nombre. Confirmala si está bien."
                          className="inline-flex items-center gap-1 shrink-0 rounded-full bg-brand-muted text-brand-hover px-2.5 py-1 text-xs font-semibold hover:bg-brand hover:text-white transition-colors"
                        >
                          <Check className="h-3.5 w-3.5" weight="bold" /> Confirmar
                        </button>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {base.length > cuantos && (
            <button
              type="button"
              onClick={() => setCuantos(c => c + FILAS * 2)}
              className="my-4 mx-auto block rounded-full bg-bg-surface px-5 py-2.5 text-sm text-text-primary"
            >
              Ver más ({(base.length - cuantos).toLocaleString('es-AR')})
            </button>
          )}
          </div>
        )}
      </div>
    </div>
  )
}
