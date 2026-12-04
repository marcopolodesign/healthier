#!/usr/bin/env python3
"""Propone `medication_match` (la droga del vademécum) para productos con receta sin match.

Lee la lista de productos (JSON de pharmacy_products) y consulta el vademécum de QBI
por `rcta-catalog?action=medicamentos` con una sesión de profesional. NO escribe nada:
imprime una propuesta con puntaje y la guarda en JSON.

Categorías:
  seguro   — la marca (o la droga, si el nombre empieza con la droga) coincide exacto con
             el vademécum, una sola droga posible y la concentración del producto aparece
             en alguna presentación (si el producto dice concentración).
  dudoso   — coincidencia aproximada, más de una droga posible, o la concentración no aparece.
  sin      — el vademécum no devuelve nada parecido.

Uso: emparejar.py productos.json salida.json   (env: CATALOG_URL, TOKEN, ANON)
"""
import json, os, re, sys, time, unicodedata, urllib.parse, urllib.request
from difflib import SequenceMatcher

URL, TOKEN, ANON = os.environ['CATALOG_URL'], os.environ['TOKEN'], os.environ['ANON']
FORMAS = {'comp', 'compx30', 'cm', 'cmx60', 'caps', 'sol', 'gts', 'cr', 'gel', 'ung', 'amp', 'jbe', 'susp',
          'sobr', 'sob', 'pvo', 'sh', 'sham', 'pda', 'pomo', 'ov', 'sup', 'spray', 'efer', 'nebu', 'iny', 'env',
          'f-amp', 'x', 'mg', 'ml', 'g'}


def norm(s):
    s = unicodedata.normalize('NFKD', s or '').encode('ascii', 'ignore').decode().lower()
    return re.sub(r'[^a-z0-9]+', ' ', s).strip()


FALLAS = set()


def buscar(q, cache={}):
    if q in cache:
        return cache[q]
    out = []
    for pag in (1, 2):
        qs = urllib.parse.urlencode({'action': 'medicamentos', 'search': q, 'numeroPagina': pag})
        req = urllib.request.Request(f'{URL}?{qs}', headers={'Authorization': f'Bearer {TOKEN}', 'apikey': ANON})
        d = None
        for intento in range(4):
            try:
                d = json.load(urllib.request.urlopen(req, timeout=40)); break
            except Exception as e:  # noqa: BLE001
                print(f'  ! {q} (intento {intento + 1}): {e}', file=sys.stderr); time.sleep(2 * (intento + 1))
        if d is None:
            FALLAS.add(q); break
        out += d.get('medicamentos') or []
        if not (d.get('pageInfo') or {}).get('tieneMasResultados'):
            break
        time.sleep(0.2)
    cache[q] = out
    return out


def concentraciones(s):
    """Números con unidad o números "de dosis" del nombre (75, 0.5, 2400000…)."""
    s = (s or '').lower().replace(',', '.')
    s = re.sub(r'x\s*\d+(?:\.\d+)?', ' ', s)          # tamaño de envase
    return set(re.findall(r'\d+(?:\.\d+)?', s))


def candidatos_de_busqueda(nombre):
    """Marca o droga: lo de antes del primer punto, y las dos primeras palabras."""
    base = nombre.split('.')[0]
    ws = [w for w in re.split(r'\s+', base) if w]
    c = []
    if ws:
        c.append(' '.join(ws[:2]).replace('-', ' ') if len(ws[0]) <= 3 else ws[0].replace('-', ' '))
        c.append(ws[0].replace('-', ''))
        c.append(ws[0].replace('-', ' '))
    seen, out = set(), []
    for x in c:
        x = x.strip()
        if len(x) >= 3 and x.lower() not in seen:
            seen.add(x.lower()); out.append(x)
    return out


def distintivas(nombre):
    ws = []
    for w in norm(nombre.replace('.', ' ').replace('-', ' ')).split():
        if w in FORMAS or re.fullmatch(r'x?\d.*', w) or w in {'oft', 'efer', 'ef', 'rec', 'mast', 'md', 'blister'}:
            break
        ws.append(w)
    return ws


FORMA = [('gel', 'gel'), ('efer', 'efer'), ('gts', 'gts'), ('gtas', 'gts'), ('cr', 'cr'), ('ung', 'ung'),
         ('susp', 'susp'), ('jbe', 'jbe'), ('sob', 'sob'), ('env', 'sob'), ('amp', 'iny'), ('iny', 'iny'), ('f a', 'iny'),
         ('caps', 'caps'), ('cap', 'caps'), ('ov', 'ov'), ('sup', 'sup'), ('spray', 'spray'), ('pda', 'pda'), ('pomo', 'pda'),
         ('sh', 'sh'), ('sol', 'sol'), ('comp', 'comp'), ('cm', 'comp'), ('cbl', 'caps'), ('pvo', 'pvo')]


def forma(texto):
    t = ' ' + norm(texto) + ' '
    for k, v in FORMA:
        if re.search(rf'\b{k}', t):
            return v
    return None


def evaluar(p):
    nombre = p['name']
    marca = norm(candidatos_de_busqueda(nombre)[0]) if candidatos_de_busqueda(nombre) else ''
    conc = {n for n in concentraciones(nombre) if not re.fullmatch(r'\d', n) or True}
    mejores = []
    for q in candidatos_de_busqueda(nombre):
        for m in buscar(q):
            np_ = norm(m.get('nombreProducto'))
            nd = norm(m.get('nombreDroga'))
            np_sin_num = ' '.join(w for w in np_.split() if not w.isdigit())
            r_marca = max(max(SequenceMatcher(None, norm(c), np_sin_num).ratio(), SequenceMatcher(None, norm(c).replace(' ', ''), np_sin_num.replace(' ', '')).ratio())
                          for c in candidatos_de_busqueda(nombre) + [' '.join(distintivas(nombre))])
            r_droga = SequenceMatcher(None, marca, nd).ratio() if ' ' not in marca else 0
            score = max(r_marca, r_droga)
            pres = concentraciones(m.get('presentacion') or '')
            mejores.append(dict(score=round(score, 2), via='droga' if r_droga > r_marca else 'marca',
                                producto=m.get('nombreProducto'), droga=m.get('nombreDroga'),
                                presentacion=m.get('presentacion'), conc_ok=bool(conc & pres)))
        if any(x['score'] >= 0.99 for x in mejores):
            break
    if not mejores:
        return dict(categoria='sin', propuesta=None, detalle=[])
    top = max(x['score'] for x in mejores)
    buenos = [x for x in mejores if x['score'] == top]
    drogas = sorted({(x['droga'] or '').strip().lower() for x in buenos if x['droga']})
    conc_ok = any(x['conc_ok'] for x in buenos) if conc else True
    dist = [w for w in distintivas(nombre) if not w.isdigit()]
    via_droga = any(x['via'] == 'droga' for x in buenos) and dist and norm(dist[0]) in {norm(d) for d in drogas}
    nombre_exacto = any(sorted(w for w in norm(x['producto']).split() if not w.isdigit()) == sorted(dist) for x in buenos)
    con_coma = any(',' in d for d in drogas)
    fp = forma(' '.join(norm(nombre).split()[len(dist):]))
    forma_ok = (fp is None) or any(forma(x['presentacion'] or '') in (None, fp) for x in buenos if sorted(w for w in norm(x['producto']).split() if not w.isdigit()) == sorted(dist))
    if top >= 0.99 and len(drogas) == 1 and not con_coma and (via_droga or (nombre_exacto and conc_ok and forma_ok)):
        cat = 'seguro'
    elif top >= 0.75:
        cat = 'dudoso'
    else:
        cat = 'sin'
    motivo = None
    if cat == 'dudoso':
        motivo = ('droga con coma (elegir palabra)' if con_coma else
                  'varias drogas posibles' if len(drogas) != 1 else
                  'marca exacta, falta la concentración en el vademécum' if nombre_exacto and not conc_ok else
                  'marca exacta, otra forma farmacéutica' if nombre_exacto and not forma_ok else
                  'nombre aproximado')
    det = sorted(buenos, key=lambda x: -x['conc_ok'])[:3]
    return dict(categoria=cat, motivo=motivo, nombre_exacto=nombre_exacto, via_droga=bool(via_droga), con_coma=con_coma, propuesta=drogas[0] if len(drogas) == 1 else None, drogas=drogas,
                score=top, conc_ok=conc_ok, detalle=det)


def main():
    prods = json.load(open(sys.argv[1]))
    res = []
    for i, p in enumerate(prods, 1):
        e = evaluar(p)
        res.append(dict(id=p['id'], nombre=p['name'], tipo=p['prescription_type'], **e))
        d0 = e['detalle'][0] if e['detalle'] else {}
        print(f"{i:3} {e['categoria']:6} {p['name'][:34]:34} → {e.get('propuesta') or '/'.join(e.get('drogas') or []) or '-'}"
              f"  [{e.get('score', '')} {d0.get('producto', '')} {d0.get('presentacion', '')}]", flush=True)
    json.dump(res, open(sys.argv[2], 'w'), ensure_ascii=False, indent=1)
    from collections import Counter
    print(Counter(r['categoria'] for r in res)); print('búsquedas fallidas:', sorted(FALLAS))


if __name__ == '__main__':
    main()
