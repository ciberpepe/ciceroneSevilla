import Fuse from 'fuse.js';
import hitos from '../data/hitosSevilla.json';

// Normalización común para el índice y para lo que teclea el usuario:
// sin tildes, sin mayúsculas, sin artículos iniciales y sin signos.
const ARTICULO_INICIAL = /^(el|la|los|las|lo)\s+/i;

export function normalizar(texto) {
  return (texto || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(ARTICULO_INICIAL, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// Cada documento lleva sus campos ya normalizados: Fuse compara contra esos.
const documentos = hitos.map((hito) => ({
  ...hito,
  _nombre: normalizar(hito.nombre_oficial),
  _alias: (hito.alias || []).map(normalizar),
  _barrio: normalizar(hito.barrio),
  _categoria: normalizar(hito.categoria),
  _etiquetas: (hito.etiquetas || []).map(normalizar),
  _resumen: normalizar(hito.resumen_corto),
}));

// Pesos pedidos: nombre 0,45 · alias 0,40 · barrio y categoría 0,10 · resto 0,05.
const fuse = new Fuse(documentos, {
  includeScore: true,
  threshold: 0.35,
  ignoreLocation: true,
  minMatchCharLength: 2,
  keys: [
    { name: '_nombre', weight: 0.45 },
    { name: '_alias', weight: 0.4 },
    { name: '_barrio', weight: 0.05 },
    { name: '_categoria', weight: 0.05 },
    { name: '_etiquetas', weight: 0.03 },
    { name: '_resumen', weight: 0.02 },
  ],
});

// "calle", "plaza"… son tan comunes que ensucian la búsqueda: "calle pureza"
// encontraba la Calle Susona solo por la palabra "calle". Si al quitarlas
// queda algo útil, se busca por el resto ("pureza").
const GENERICO_INICIAL = /^(calle|plaza|avenida|paseo|barrio|parque)\s+(de\s+|del\s+|la\s+|el\s+)?/i;

// Nombres y alias de todo el catálogo, normalizados y sin el prefijo genérico
// ("Calle Betis" -> "betis"): sirve para no repetir en "Otras ubicaciones" lo
// que ya está como hito local.
const normalizarClave = (texto) => {
  const base = normalizar(texto);
  const sinGenerico = base.replace(GENERICO_INICIAL, '').trim();
  return sinGenerico.length >= 2 ? sinGenerico : base;
};

export const NOMBRES_CONOCIDOS = new Set(
  hitos
    .flatMap((hito) => [hito.nombre_oficial, ...(hito.alias || [])])
    .map(normalizarClave)
    .filter(Boolean)
);

export const estaEnCatalogo = (nombre) => NOMBRES_CONOCIDOS.has(normalizarClave(nombre));

// Distancia aproximada en metros (Haversine) para descartar duplicados cercanos.
export function distanciaMetros([lat1, lon1], [lat2, lon2]) {
  const R = 6371000;
  const rad = (grados) => (grados * Math.PI) / 180;
  const dLat = rad(lat2 - lat1);
  const dLon = rad(lon2 - lon1);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

// Devuelve los hitos ordenados por relevancia, ya sin el ruido de cola:
// una palabra exige score <= 0,25; dos o más, <= 0,22.
export function buscarHitos(texto, limite = 6) {
  let consulta = normalizar(texto);
  if (consulta.length < 2) return [];

  const sinGenerico = consulta.replace(GENERICO_INICIAL, '').trim();
  if (sinGenerico.length >= 2) consulta = sinGenerico;

  const palabras = consulta.split(' ').filter(Boolean).length;
  const maximo = palabras >= 2 ? 0.22 : 0.25;

  return fuse
    .search(consulta, { limit: limite })
    .filter((resultado) => (resultado.score ?? 1) <= maximo)
    .map((resultado) => resultado.item);
}

export const TOTAL_HITOS = hitos.length;
