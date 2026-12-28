/**
 * SavedCardSelector.jsx
 *
 * Lists the current patient's saved Mercado Pago cards and lets them:
 *   - Select one as the payment method for the current flow (requires CVV
 *     re-tokenization before charging — MP doesn't allow charging a saved
 *     card_id directly, spec Sección A.3)
 *   - Delete a saved card
 *   - Pay with a brand-new card entered inline (charged directly with the
 *     Brick's own single-use token — not saved, since that token can't also
 *     be spent on mp-save-card)
 *
 * Props:
 *   selectedCardId      {string|null}       Currently selected payment_methods.id
 *   onCardSelected      {(id: string) => void}
 *   publicKey           {string}            MP public key (pass down from parent)
 *   payerEmail          {string}            Pre-fills the brick + used for saved-card charges
 *   amount              {number|null}       Real amount to charge — shown on the new-card brick's own submit button
 *   disabled            {boolean}           Disables selection/CVV while a payment is in flight
 *   onNewCardCharge     {(info) => void}    Fired when a brand-new card's own submit button charges it.
 *                                           info = { cardToken, paymentMethodId, payerEmail }
 *   compacto            {boolean}           Teleclínica (Felipe, 2026-10-19): la tarjeta elegida con un solo
 *                                           borde y el código de seguridad ADENTRO de ella, no en una caja aparte.
 *   etiquetaPagar       {string?}           Texto del botón del Brick al pagar con una tarjeta nueva sin
 *                                           guardarla. Por defecto "Pagar $monto"; Teleclínica usa "Pagar y solicitar".
 *   onAddCardModeChange {(isAdding) => void} Fired when the "add new card" panel opens/closes — the
 *                                           parent should hide its own "Confirmar y Pagar" button while
 *                                           true, since the new-card Brick has its own submit button.
 *
 *   variante            {'lista'?}          Pago de turno rediseñado (Felipe, 2026-12-27): las tarjetas en una
 *                                           lista blanca con el código de seguridad adentro y "Usar otra tarjeta"
 *                                           con flecha; sin borrar tarjetas (eso vive en Perfil). Sin esta prop,
 *                                           el aspecto de siempre.
 *   botonPropio         {boolean}           Con `variante="lista"`: el Brick de tarjeta nueva sin botón propio,
 *                                           se envía con `enviarTarjetaNueva()` desde un botón fijo de la pantalla.
 *   onTarjetasCargadas  {(cantidad) => void} Avisa cuántas tarjetas guardadas hay cuando termina de cargar.
 *
 * Imperative handle (via ref) — used by the parent's "Confirmar y Pagar"
 * button when a SAVED card is selected:
 *   getSavedCardCharge() → Promise<{ cardToken, paymentMethodId, payerEmail, savedCardId }>
 *   Throws a user-readable Error if the CVV is missing/invalid or tokenization fails.
 */

import React, { forwardRef, useEffect, useState, useCallback, useImperativeHandle, useRef } from 'react'
import {
  CreditCard,
  Plus,
  Trash,
  Check,
  CaretRight,
  CheckCircle,
  Warning,
  SpinnerGap,
  LockKey,
} from '@phosphor-icons/react'
import { loadMercadoPago } from '@mercadopago/sdk-js'
import { mpService } from '../../services/mpService'
import MPCardHolder from './MPCardHolder'
import { brandLabel } from './cardBrand'
import { LogoMarca } from './FichaDeTurno'

// ── Single card row ───────────────────────────────────────────────────────────
function CardRow({ card, selected, onSelect, onDelete, deleting, disabled, sinBorde = false }) {
  return (
    <button
      type="button"
      onClick={() => !disabled && onSelect(card.id)}
      disabled={disabled}
      className={[
        'w-full flex items-center gap-3 px-4 py-3 rounded-2xl transition-all text-left',
        sinBorde
          ? 'border-0 bg-transparent'
          : selected
            ? 'border border-[#7CB38B] bg-[#7CB38B]/8 shadow-[0_0_0_2px_rgba(124,179,139,0.25)]'
            : 'border border-[#D8D4CE] bg-white hover:border-[#7CB38B]/50 hover:bg-[#F6F5F0]',
        disabled ? 'opacity-60 cursor-not-allowed' : '',
      ].join(' ')}
    >
      {/* Card icon */}
      <div
        className={[
          'w-9 h-9 rounded-xl flex items-center justify-center shrink-0',
          selected ? 'bg-[#7CB38B]/15' : 'bg-[#F6F5F0]',
        ].join(' ')}
      >
        <CreditCard
          size={18}
          weight="fill"
          className={selected ? 'text-[#7CB38B]' : 'text-[#6B6560]'}
        />
      </div>

      {/* Card info */}
      <div className="flex-1 min-w-0">
        <p className="text-sm font-semibold text-[#2D2A26] truncate">
          {brandLabel(card.cardBrand)}
        </p>
        <p className="text-xs text-[#6B6560]">
          •••• •••• •••• {card.lastFour ?? '????'}
        </p>
      </div>

      {/* Selection indicator */}
      {selected && (
        <CheckCircle size={20} weight="fill" className="text-[#7CB38B] shrink-0" />
      )}

      {/* Delete button */}
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation()
          onDelete(card.id)
        }}
        disabled={deleting || disabled}
        className="ml-auto shrink-0 p-1.5 rounded-lg text-[#A8A29E] hover:text-[#D9534F] hover:bg-[#D9534F]/8 transition-colors disabled:opacity-40"
        aria-label="Eliminar tarjeta"
      >
        {deleting
          ? <SpinnerGap size={16} className="animate-spin" />
          : <Trash size={16} />}
      </button>
    </button>
  )
}

// ── Main component ────────────────────────────────────────────────────────────
const SavedCardSelector = forwardRef(function SavedCardSelector({
  selectedCardId,
  onCardSelected,
  publicKey,
  payerEmail = '',
  amount = null,
  disabled = false,
  onNewCardCharge,
  onAddCardModeChange,
  etiquetaPagar = null,
  compacto = false,
  variante = null,
  botonPropio = false,
  onTarjetasCargadas,
}, ref) {
  const holderRef = useRef(null)
  const [cards, setCards] = useState([])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState(null)
  const [showAddCard, setShowAddCard] = useState(false)
  const [deletingId, setDeletingId] = useState(null)
  const [deleteError, setDeleteError] = useState(null)
  const [cvv, setCvv] = useState('')
  const [cvvError, setCvvError] = useState(null)
  // ── Tarjeta nueva: se cobra directo, en un solo paso (Mateo, 2026-12-25) ──
  // Antes (E1, 2026-09-07) se guardaba primero y se cobraba después: el botón
  // del Brick decía "Guardar tarjeta" y el CVV se tipeaba dos veces. De 8
  // pacientes nuevos que llegaron al pago, 4 cargaron tarjeta. El token de MP es
  // de un solo uso, así que "guardar y pagar" con un toque no existe: se cobra
  // directo y guardar la tarjeta queda para después (pantalla de turno
  // confirmado → /paciente/agregar-tarjeta, y Perfil).

  // ── Load saved cards ───────────────────────────────────────────────────────
  const loadCards = useCallback(async () => {
    setLoading(true)
    setLoadError(null)
    const { data, error } = await mpService.getMyCards()
    setLoading(false)
    if (error) {
      setLoadError('No pudimos cargar tus tarjetas guardadas.')
      // La pantalla espera este aviso para mostrar la ficha del turno: sin él,
      // un error de red dejaba el pago sin profesional, fecha ni total.
      onTarjetasCargadas?.(0)
      return
    }
    setCards(data ?? [])
    onTarjetasCargadas?.(data?.length ?? 0)
    // Sin tarjetas guardadas, el formulario ya abierto: el paciente nuevo ve
    // los campos y el botón "Pagar $X" sin tener que buscar "Agregar tarjeta".
    // Con tarjetas, la lista: también le avisa a la pantalla, que puede venir
    // con "tarjeta nueva" de antes (créditos que desmontan y remontan esto).
    setAddCardMode(!data?.length)
    // Auto-select the first card if none is selected and we have cards
    if (!selectedCardId && data?.length > 0) {
      onCardSelected?.(data[0].id)
    }
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    loadCards()
  }, [loadCards])

  // CVV must be re-entered whenever the selection changes — never carry it over
  useEffect(() => {
    setCvv('')
    setCvvError(null)
  }, [selectedCardId])

  const setAddCardMode = (next) => {
    setShowAddCard(next)
    onAddCardModeChange?.(next)
  }

  // ── Delete card ────────────────────────────────────────────────────────────
  const handleDelete = async (id) => {
    setDeletingId(id)
    setDeleteError(null)
    const { error } = await mpService.deleteCard(id)
    setDeletingId(null)

    if (error) {
      setDeleteError('No pudimos eliminar la tarjeta. Intentá de nuevo.')
      return
    }

    // Remove from local list; if it was selected, clear selection
    setCards((prev) => prev.filter((c) => c.id !== id))
    if (selectedCardId === id) {
      const remaining = cards.filter((c) => c.id !== id)
      onCardSelected?.(remaining[0]?.id ?? null)
    }
  }

  // ── New card — charged directly with the Brick's own single-use token ─────
  const handleNewCardCharge = (chargeInfo) => {
    // En la variante nueva el formulario queda abierto: si el cobro falla, el
    // paciente reintenta con lo que ya cargó en vez de volver a tipearlo.
    if (variante !== 'lista') setAddCardMode(false)
    onNewCardCharge?.(chargeInfo)
  }

  // ── Imperative API for the parent's "Confirmar y Pagar" button ────────────
  useImperativeHandle(ref, () => ({
    /** Envía la tarjeta nueva desde el botón de la pantalla (`botonPropio`). */
    enviarTarjetaNueva: () => holderRef.current?.enviar() ?? Promise.resolve(false),
    /** Cierra el formulario de tarjeta nueva y vuelve a la lista de guardadas. */
    cerrarTarjetaNueva: () => setAddCardMode(false),
    async getSavedCardCharge() {
      const card = cards.find((c) => c.id === selectedCardId)
      if (!card) throw new Error('Seleccioná una tarjeta guardada.')
      if (!publicKey) throw new Error('El pago con tarjeta no está disponible en este momento.')

      if (!cvv || cvv.length < 3) {
        const falta = 'Ingresá el código de seguridad de la tarjeta.'
        setCvvError(falta)
        throw new Error(falta)
      }

      /**
       * Se usa el `createCardToken` del **core** de MercadoPago.js, no el que
       * exporta la raíz de `@mercadopago/sdk-react`. Hay dos con el mismo
       * nombre y hacen cosas distintas:
       *
       *   raíz del SDK  → `instance.fields.createCardToken()` — Secure Fields.
       *                   Su tipo (`FieldsCardTokenParams`) NO tiene
       *                   `securityCode`: lee el código de un iframe. Y exige
       *                   un **campo primario** (el número de tarjeta) montado,
       *                   que en una tarjeta ya guardada no existe — de ahí el
       *                   "No primary field found. Please create and mount one".
       *   core (este)   → `instance.createCardToken()` — `CardTokenParams` sí
       *                   acepta `{ cardId, securityCode }`, que es
       *                   exactamente el caso "tarjeta guardada + CVV".
       *
       * Verificado en producción contra el SDK real antes de escribir esto:
       * `mp.createCardToken({ cardId, securityCode })` devuelve un token
       * `active` sin ningún campo montado.
       *
       * Se instancia por `loadMercadoPago()` (el SDK vanilla, dependencia
       * directa) en vez de importar la ruta interna `esm/coreMethods/...`,
       * porque la raíz del paquete pisa el nombre y el deep import se rompe
       * con cualquier cambio de versión.
       *
       * OJO: MP **no valida el CVV al tokenizar** — devuelve token igual con un
       * código incorrecto. El CVV recién se verifica al cobrar, así que un
       * código equivocado ahora falla en el pago, con el motivo de MP.
       */
      let token
      try {
        await loadMercadoPago()
        const mp = new window.MercadoPago(publicKey, { locale: 'es-AR' })
        token = await mp.createCardToken({ cardId: card.mpCardId, securityCode: cvv })
      } catch (err) {
        // Tragarse el error de MP acá es lo que hacía que esto fuera imposible
        // de diagnosticar: la pantalla decía "revisá el código de seguridad" y
        // la consola quedaba limpia, aunque el problema no tuviera nada que ver
        // con lo que el paciente había tipeado.
        console.error('[SavedCardSelector] createCardToken falló:', err)
        const detalle = err?.message ?? err?.cause?.[0]?.description ?? null
        const legible = detalle && !/undefined|\[object/i.test(detalle)
          ? `No pudimos validar la tarjeta: ${detalle}`
          : 'No pudimos validar la tarjeta. Revisá el código de seguridad.'
        setCvvError(legible)
        throw new Error(legible)
      }
      if (!token?.id) {
        setCvvError('No pudimos validar la tarjeta. Revisá el código de seguridad.')
        throw new Error('No pudimos validar la tarjeta. Revisá el código de seguridad.')
      }
      return {
        cardToken: token.id,
        paymentMethodId: card.cardBrand,
        payerEmail,
        savedCardId: card.id,
      }
    },
  }), [cards, selectedCardId, cvv, publicKey, payerEmail])

  const selectedCard = cards.find((c) => c.id === selectedCardId)

  // ── Render ─────────────────────────────────────────────────────────────────

  if (loading) {
    return (
      <div className="flex items-center justify-center gap-2 py-8 text-[#6B6560]">
        <SpinnerGap size={20} className="animate-spin text-[#7CB38B]" />
        <span className="text-sm">Cargando tarjetas…</span>
      </div>
    )
  }

  if (loadError) {
    return (
      <div className="flex items-start gap-2 bg-[#D9534F]/10 border border-[#D9534F]/30 rounded-xl px-4 py-3">
        <Warning size={18} weight="fill" className="text-[#D9534F] mt-0.5 shrink-0" />
        <div className="flex-1">
          <p className="text-sm text-[#D9534F]">{loadError}</p>
          <button
            type="button"
            onClick={loadCards}
            className="mt-1 text-xs font-semibold text-[#D9534F] underline underline-offset-2"
          >
            Reintentar
          </button>
        </div>
      </div>
    )
  }

  if (variante === 'lista') {
    if (showAddCard) {
      return publicKey ? (
        <MPCardHolder
          ref={holderRef}
          publicKey={publicKey}
          amount={amount ?? undefined}
          mode="charge"
          botonPropio={botonPropio}
          payerEmail={payerEmail}
          submitLabel={etiquetaPagar ?? (amount ? `Pagar $${amount.toLocaleString('es-AR')}` : 'Pagar')}
          onSuccess={handleNewCardCharge}
          onError={(err) => { console.error('[SavedCardSelector] new card error:', err) }}
        />
      ) : (
        <div className="flex items-start gap-2 bg-danger-muted rounded-2xl px-4 py-3">
          <Warning size={18} weight="fill" className="text-danger mt-0.5 shrink-0" />
          <p className="text-sm text-text-secondary">El método de pago con tarjeta no está disponible en este momento.</p>
        </div>
      )
    }
    return (
      <div>
        <div className="bg-white rounded-3xl px-4 py-1 divide-y divide-border-subtle">
          {cards.map((card) => {
            const elegida = card.id === selectedCardId
            return (
              <div key={card.id} className="py-3">
                <button
                  type="button"
                  disabled={disabled}
                  onClick={() => onCardSelected?.(card.id)}
                  className="w-full flex items-center gap-3 text-left disabled:opacity-60"
                >
                  <LogoMarca marca={card.cardBrand} />
                  <span className="flex-1 min-w-0">
                    <span className="block text-[17px] leading-[22px] text-text-primary truncate">{brandLabel(card.cardBrand)}</span>
                    <span className="block text-[14px] text-text-secondary">•••• {card.lastFour ?? '????'}</span>
                  </span>
                  {elegida && (
                    <span className="w-[22px] h-[22px] rounded-full bg-brand text-white grid place-items-center shrink-0">
                      <Check size={13} weight="bold" />
                    </span>
                  )}
                </button>
                {elegida && (
                  <div className="mt-3">
                    <label htmlFor="cvv-tarjeta-guardada" className="block text-[15px] text-text-primary mb-1.5">
                      Código de seguridad
                    </label>
                    <input
                      id="cvv-tarjeta-guardada"
                      type="password"
                      inputMode="numeric"
                      maxLength={4}
                      value={cvv}
                      disabled={disabled}
                      onChange={(e) => { setCvv(e.target.value.replace(/\D/g, '')); setCvvError(null) }}
                      placeholder="•••"
                      className="w-full h-[52px] px-[18px] rounded-full bg-bg-primary text-[16px] font-mono tracking-widest outline-none disabled:opacity-50"
                    />
                  </div>
                )}
              </div>
            )
          })}
          <button
            type="button"
            disabled={disabled}
            onClick={() => setAddCardMode(true)}
            className="w-full flex items-center gap-3 min-h-[52px] py-2 text-left disabled:opacity-50"
          >
            <Plus size={20} className="text-text-primary" />
            <span className="flex-1 text-[17px] text-text-primary">Usar otra tarjeta</span>
            <CaretRight size={18} className="text-text-tertiary" />
          </button>
        </div>
        {cvvError && (
          <div className="flex items-start gap-2 bg-danger-muted rounded-2xl px-3 py-2 mt-3">
            <Warning size={16} weight="fill" className="text-danger mt-0.5 shrink-0" />
            <p className="text-xs text-danger">{cvvError}</p>
          </div>
        )}
      </div>
    )
  }

  return (
    <div className="space-y-3">
      {/* Saved card list */}
      {cards.length > 0 && (
        <div className="space-y-2">
          {cards.map((card) => (compacto && card.id === selectedCardId && !showAddCard) ? (
            <div key={card.id} className="rounded-2xl border-[1.5px] border-[#7CB38B] bg-[#7CB38B]/[0.06]">
              <CardRow
                card={card}
                selected
                sinBorde
                onSelect={(id) => onCardSelected?.(id)}
                onDelete={handleDelete}
                deleting={deletingId === card.id}
                disabled={disabled}
              />
              <div className="px-4 pb-4 -mt-1">
                <label htmlFor="cvv-tarjeta-guardada" className="block text-[14px] font-medium text-[#2D2A26] mb-1.5">
                  Código de seguridad
                </label>
                <input
                  id="cvv-tarjeta-guardada"
                  type="password"
                  inputMode="numeric"
                  maxLength={4}
                  value={cvv}
                  disabled={disabled}
                  onChange={(e) => { setCvv(e.target.value.replace(/\D/g, '')); setCvvError(null) }}
                  placeholder="•••"
                  className="w-[120px] px-4 py-3 rounded-xl border border-[#D8D4CE] bg-white text-base font-mono tracking-widest outline-none focus:border-[#7CB38B] disabled:opacity-50"
                />
              </div>
            </div>
          ) : (
            <CardRow
              key={card.id}
              card={card}
              selected={card.id === selectedCardId}
              onSelect={(id) => onCardSelected?.(id)}
              onDelete={handleDelete}
              deleting={deletingId === card.id}
              disabled={disabled}
            />
          ))}
        </div>
      )}

      {/* CVV re-tokenization — required to charge a saved card (spec A.3).
        *
        * Es un `<input>` nuestro y está bien que lo sea: el core
        * `createCardToken` de MP recibe el `securityCode` como valor. El campo
        * seguro (`<SecurityCode />`) es del otro flujo, el de Secure Fields,
        * que además exige el número de tarjeta montado y por eso no sirve acá.
        * Ver el comentario largo en `getSavedCardCharge`. */}
      {selectedCard && !showAddCard && !compacto && (
        <div className="flex flex-col gap-2 px-4 py-3 rounded-2xl border border-[#D8D4CE] bg-[#F6F5F0]">
          {/* En columna y a lo ancho: con el campo chiquito al costado, el
              paciente no se daba cuenta de que tenía que completarlo (Mateo,
              2026-10-09). */}
          <label htmlFor="cvv-tarjeta-guardada" className="flex items-center gap-2 text-sm font-semibold text-[#2D2A26]">
            <LockKey size={16} className="text-[#6B6560] shrink-0" />
            Código de seguridad de {brandLabel(selectedCard.cardBrand)} terminada en {selectedCard.lastFour ?? '????'}
          </label>
          <input
            id="cvv-tarjeta-guardada"
            type="password"
            inputMode="numeric"
            maxLength={4}
            value={cvv}
            disabled={disabled}
            onChange={(e) => { setCvv(e.target.value.replace(/\D/g, '')); setCvvError(null) }}
            placeholder="•••"
            className="w-full px-4 py-3 rounded-xl border border-[#D8D4CE] bg-white text-base font-mono tracking-widest outline-none focus:border-[#7CB38B] disabled:opacity-50"
          />
        </div>
      )}
      {cvvError && (
        <div className="flex items-start gap-2 bg-[#D9534F]/10 border border-[#D9534F]/30 rounded-xl px-3 py-2">
          <Warning size={16} weight="fill" className="text-[#D9534F] mt-0.5 shrink-0" />
          <p className="text-xs text-[#D9534F]">{cvvError}</p>
        </div>
      )}

      {/* Delete error */}
      {deleteError && (
        <div className="flex items-start gap-2 bg-[#D9534F]/10 border border-[#D9534F]/30 rounded-xl px-3 py-2">
          <Warning size={16} weight="fill" className="text-[#D9534F] mt-0.5 shrink-0" />
          <p className="text-xs text-[#D9534F]">{deleteError}</p>
        </div>
      )}

      {/* Add new card — toggle section */}
      {!showAddCard ? (
        <button
          type="button"
          onClick={() => setAddCardMode(true)}
          disabled={disabled}
          className="w-full flex items-center gap-2 px-4 py-3 rounded-2xl border border-dashed border-[#D8D4CE] text-[#6B6560] hover:border-[#7CB38B]/60 hover:text-[#7CB38B] hover:bg-[#7CB38B]/5 transition-all disabled:opacity-50"
        >
          <Plus size={16} />
          <span className="text-sm font-medium">Agregar nueva tarjeta</span>
        </button>
      ) : (
        <div className="border border-[#D8D4CE] rounded-2xl p-4 bg-white space-y-4">
          <div className="flex items-center justify-between">
            <p className="text-sm font-semibold text-[#2D2A26]">Nueva tarjeta</p>
            <button
              type="button"
              onClick={() => setAddCardMode(false)}
              className="text-xs text-[#6B6560] hover:text-[#2D2A26] underline underline-offset-2 transition-colors"
            >
              Cancelar
            </button>
          </div>

          {publicKey ? (
            <>
              <MPCardHolder
                publicKey={publicKey}
                // El monto real sólo se usa para pedir cuotas; el Brick le pone
                // su propio piso (MP_MONTO_MINIMO_ARS). Lo que se le cobra al
                // paciente lo decide el servidor, y lo que ve es `submitLabel`.
                amount={amount ?? undefined}
                mode="charge"
                payerEmail={payerEmail}
                submitLabel={etiquetaPagar ?? (amount ? `Pagar $${amount.toLocaleString('es-AR')}` : 'Pagar')}
                onSuccess={handleNewCardCharge}
                onError={(err) => {
                  console.error('[SavedCardSelector] new card error:', err)
                }}
              />

            </>
          ) : (
            <div className="flex items-start gap-2 bg-[#E4A853]/10 border border-[#E4A853]/30 rounded-xl px-4 py-3">
              <Warning size={18} weight="fill" className="text-[#E4A853] mt-0.5 shrink-0" />
              <p className="text-sm text-[#6B6560]">
                El método de pago con tarjeta no está disponible en este momento.
              </p>
            </div>
          )}
        </div>
      )}

      {/* Empty state */}
      {cards.length === 0 && !showAddCard && (
        <p className="text-xs text-[#A8A29E] text-center pt-1">
          No tenés tarjetas guardadas aún.
        </p>
      )}
    </div>
  )
})

export default SavedCardSelector
