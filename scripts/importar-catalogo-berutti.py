#!/usr/bin/env python3
"""Importa el catálogo de Farmacia Berutti (Excel por grupo + carpetas de fotos).

Uso:
  python3 scripts/importar-catalogo-berutti.py <staging|produccion> "<carpeta>" [--seco]

La carpeta trae el Excel en la raíz (una hoja por grupo: MEDICINAL, VENTA LIBRE,
NUTRICIONAL, PERFUMERIA) y una subcarpeta por grupo con las fotos por laboratorio.
La columna DESCRIPCION del Excel es el nombre del archivo de la foto.

Reglas (Mateo, 2026-11-30):
- PERFUMERIA no entra (no trae fotos).
- MEDICINAL = 'receta' (el trigger de piso sube a 'receta_archivada' los controlados);
  VENTA LIBRE y NUTRICIONAL = 'venta_libre'.
- Stock 20 para todo lo nuevo.
- Productos que ya existen (mismo nombre normalizado): sólo se actualiza el precio, y la
  foto si no tenían. No se toca su receta ni su stock. Los que no están en el Excel no se tocan.
Es idempotente: re-correrlo actualiza precios y completa lo que falte.
"""
import json, os, re, subprocess, sys, unicodedata, hashlib, urllib.request, urllib.error
from concurrent.futures import ThreadPoolExecutor
import openpyxl

PHARMACY_ID = '10000000-0000-0000-0000-000000000001'
BUCKET = 'pharmacy-products'
GRUPOS = {'MEDICINAL': ('receta', 'clinica'), 'VENTA LIBRE': ('venta_libre', 'clinica'),
          'NUTRICIONAL': ('venta_libre', 'nutricion')}
STOCK = 20
# Primera palabra del nombre que NO sirve para cruzar con una receta (es la forma,
# no la droga ni la marca). Ver medication_match más abajo.
NO_MATCHEAN = {'crema', 'gel', 'gotas', 'jarabe', 'jbe', 'sol', 'solucion', 'susp', 'suspension',
               'comp', 'caps', 'ung', 'unguento', 'pomada', 'locion', 'spray', 'polvo', 'sobres',
               'vitamina', 'vit', 'ampollas', 'amp', 'colirio', 'oft', 'parches', 'shampoo', 'emulsion'}


def env(path):
    out = {}
    for line in open(os.path.expanduser(path)):
        m = re.match(r'^([A-Z0-9_]+)=(.*)$', line.strip())
        if m:
            out[m.group(1)] = m.group(2).strip().strip('"').strip("'")
    return out


def credenciales(amb):
    if amb == 'staging':
        e = env('~/Local/.env')
        return e['HEALTHIER_STAGING_SUPABASE_URL'], e['HEALTHIER_STAGING_SUPABASE_SERVICE_ROLE_KEY']
    if amb == 'produccion':
        e = env(os.path.join(os.path.dirname(__file__), '..', '.env'))
        return e['VITE_SUPABASE_URL'], e['SUPABASE_SERVICE_ROLE_KEY']
    sys.exit('ambiente: staging | produccion')


def norm(s):
    s = unicodedata.normalize('NFKD', str(s)).encode('ascii', 'ignore').decode().upper()
    return re.sub(r'[^A-Z0-9]+', '', s)


def titulo(s):
    # Mismo estilo que el catálogo existente: "Mell 15 Mg Comp X 30"
    return ' '.join(w.capitalize() for w in re.sub(r'\s+', ' ', str(s)).strip().lower().split(' '))


class Api:
    def __init__(self, url, key):
        self.url, self.key = url.rstrip('/'), key

    def todo(self, path):
        """GET paginado: PostgREST corta cada respuesta en 1.000 filas."""
        filas = []
        while True:
            pagina = self.req('GET', path, headers={'Range-Unit': 'items', 'Range': f'{len(filas)}-{len(filas) + 999}'})
            if not pagina:
                return filas
            filas.extend(pagina)

    def req(self, method, path, body=None, headers=None, raw=None):
        h = {'apikey': self.key, 'Authorization': f'Bearer {self.key}'}
        h.update(headers or {})
        data = raw if raw is not None else (json.dumps(body).encode() if body is not None else None)
        if raw is None and body is not None:
            h['Content-Type'] = 'application/json'
        r = urllib.request.Request(self.url + path, data=data, method=method, headers=h)
        try:
            with urllib.request.urlopen(r, timeout=60) as res:
                t = res.read()
                return json.loads(t) if t and res.headers.get('Content-Type', '').startswith('application/json') else t
        except urllib.error.HTTPError as e:
            raise RuntimeError(f'{method} {path[:80]} → {e.code} {e.read()[:300]!r}')


def leer_excel(carpeta):
    xl = next(f for f in os.listdir(carpeta) if f.lower().endswith('.xlsx') and not f.startswith('~'))
    wb = openpyxl.load_workbook(os.path.join(carpeta, xl), read_only=True)
    filas, vistos = [], set()
    for ws in wb.worksheets:
        g = ws.title.strip().upper()
        if g not in GRUPOS:
            continue
        for r in list(ws.iter_rows(values_only=True))[1:]:
            # Sin precio no se puede vender: se descarta antes de deduplicar, así
            # una copia con precio en otra hoja no se pierde.
            if not r or not r[1] or r[3] in (None, ''):
                continue
            n = norm(r[1])
            if n in vistos:
                continue
            vistos.add(n)
            # Algunos nombres traen una "{" adelante (marca del sistema de la farmacia)
            filas.append(dict(grupo=g, ean=str(r[0]).strip() if r[0] else None, nombre=str(r[1]).strip().lstrip('{').strip(),
                              lab=str(r[2]).strip() if r[2] else None, precio=r[3], foto=r[4]))
    return filas


def indice_fotos(carpeta):
    idx = {}
    for root, _, fs in os.walk(carpeta):
        for f in fs:
            if f.lower().endswith(('.jpg', '.jpeg', '.png', '.webp')):
                idx.setdefault(unicodedata.normalize('NFC', f).upper(), os.path.join(root, f))
    return idx


def a_webp(src, cache):
    h = hashlib.sha1(src.encode()).hexdigest()[:16]
    dst = os.path.join(cache, h + '.webp')
    if not os.path.exists(dst):
        subprocess.run(['cwebp', '-quiet', '-q', '80', '-resize', '800', '0', src, '-o', dst], check=True)
    return h, dst


def match_de(grupo, nombre):
    """Con qué palabra se cruza el producto con una receta (rcta-issue y la 214).

    Sólo los medicinales, y sólo con la marca (primera palabra) cuando es una
    marca de verdad: el resto (venta libre, nutricional) no se receta, y una
    palabra genérica ("crema", "vitamina") cruzaría con cualquier receta.
    """
    if grupo != 'MEDICINAL':
        return None
    w = nombre.split(' ')[0].lower()
    return w if len(w) >= 4 and w.isalpha() and w not in NO_MATCHEAN else None


def main():
    amb, carpeta = sys.argv[1], sys.argv[2]
    seco = '--seco' in sys.argv
    api = Api(*credenciales(amb))
    filas = leer_excel(carpeta)
    fotos = indice_fotos(carpeta)
    existentes = api.todo(f'/rest/v1/pharmacy_products?select=id,name,price,image_url&pharmacy_id=eq.{PHARMACY_ID}&order=id')
    por_nombre = {norm(p['name']): p for p in existentes}
    print(f'{amb}: Excel {len(filas)} (sin perfumería), en la base {len(existentes)}')

    cache = os.path.join('/tmp', 'berutti-webp')
    os.makedirs(cache, exist_ok=True)
    public = f'{api.url}/storage/v1/object/public/{BUCKET}/'

    def origen(f):
        return fotos.get(unicodedata.normalize('NFC', str(f['foto'])).upper()) if f['foto'] else None

    # Cada foto se convierte y se sube UNA vez (dos productos pueden compartirla;
    # convertirla en dos hilos a la vez dejaba subir un archivo a medio escribir).
    def subir(src):
        h, dst = a_webp(src, cache)
        path = f'berutti/{h}.webp'
        if not seco:
            api.req('POST', f'/storage/v1/object/{BUCKET}/{path}', raw=open(dst, 'rb').read(),
                    headers={'Content-Type': 'image/webp', 'x-upsert': 'true', 'Cache-Control': 'max-age=31536000'})
        return src, public + path

    unicos = sorted({o for o in map(origen, filas) if o})
    with ThreadPoolExecutor(12) as ex:
        url_de = dict(ex.map(subir, unicos))
    urls = [url_de.get(origen(f)) for f in filas]

    # sku es único en la base: un código de barras repetido (en el Excel o ya cargado) va sin sku
    skus = {s['sku'] for s in api.todo('/rest/v1/pharmacy_products?select=sku&sku=not.is.null&order=id')}
    nuevos, updates = [], []
    for f, url in zip(filas, urls):
        precio = float(f['precio']) if f['precio'] not in (None, '') else None
        p = por_nombre.get(norm(f['nombre']))
        if p:
            cambio = {}
            if precio and float(p['price'] or 0) != precio:
                cambio['price'] = precio
            if url and not p['image_url']:
                cambio['image_url'] = url
            if cambio:
                updates.append((p['id'], cambio))
            continue
        tipo, cat = GRUPOS[f['grupo']]
        nombre = titulo(f['nombre'])
        sku = f['ean'] if f['ean'] and f['ean'] not in skus else None
        if sku:
            skus.add(sku)
        nuevos.append(dict(pharmacy_id=PHARMACY_ID, sku=sku, name=nombre, description=titulo(f['lab']) if f['lab'] else None,
                           category=cat, price=precio, image_url=url, stock_quantity=STOCK,
                           prescription_type=tipo, medication_match=match_de(f['grupo'], nombre)))

    print(f'nuevos {len(nuevos)} (con foto {sum(1 for n in nuevos if n["image_url"])}), a actualizar {len(updates)}')
    if seco:
        print(json.dumps(nuevos[:3], ensure_ascii=False, indent=1))
        return
    for i in range(0, len(nuevos), 500):
        api.req('POST', '/rest/v1/pharmacy_products', nuevos[i:i + 500], headers={'Prefer': 'return=minimal'})
    with ThreadPoolExecutor(10) as ex:
        list(ex.map(lambda u: api.req('PATCH', f'/rest/v1/pharmacy_products?id=eq.{u[0]}', u[1],
                                      headers={'Prefer': 'return=minimal'}), updates))
    total = api.todo(f'/rest/v1/pharmacy_products?select=id&pharmacy_id=eq.{PHARMACY_ID}&order=id')
    print(f'listo: {len(total)} productos en la base')


if __name__ == '__main__':
    main()
