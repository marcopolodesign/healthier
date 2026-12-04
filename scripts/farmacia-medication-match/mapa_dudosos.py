# Palabra clave por producto dudoso. Sale del vademécum (nombreDroga), nunca inventada.
# Sin comas: la coma separa alternativas en medication_match. Donde la droga del
# vademécum trae coma, se toma el tramo distintivo literal.
REGLAS = [
  ('8 Horas', 'eszopiclona'),
  ('Bil 13', 'dehidrocólico'),
  ('Broncho-vaxom', 'lisado bacteriano'),
  ('C-86', 'ketoconazol'),
  ('Crema De Bismuto', 'hidróxido+pectina'),
  ('Duo Decadron', 'dexametasona'),
  ('Engerix-b', 'hepatitis b'),
  ('Ibu Evanol', 'ibuprofeno'),
  ('Lidocaina', 'lidocaína'),
  ('Mar-v', 'mar-v'),                      # sodio,cloruro: "sodio" es demasiado amplio → la marca
  ('Oxa 75', 'diclofenac'),
  ('Oxa B12', 'b12+betametasona'),
  ('Oxa Gel', 'diclofenac dietilamina'),
  ('Pgb', 'pregabalina'),
  ('Ph Lagrimas', 'hidroxipropilmetilcelulosa'),
  ('Reti-skin', 'retinoico'),
  ('Sl B12', 'vit.b12'),
  ('T3-montpellier', 'liotironina'),
  ('Total-magnesiano', 'magnesio'),
  ('Tranquinal', 'alprazolam'),
  ('Tri Vi Sol', 'vit.a+vit.c+vit.d'),
  ('Vitamina.k1', 'vit.k1'),
]
def clave(nombre):
    for pre, kw in REGLAS:
        if nombre.startswith(pre): return kw
    return None
