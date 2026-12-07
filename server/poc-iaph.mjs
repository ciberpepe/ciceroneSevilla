// Prueba de concepto AISLADA: ¿puede el WFS del IAPH sustituir a
// Overpass + Wikipedia como fuente de paradas?
//
// No toca /api/ruta ni el frontend. Solo lee y mide.
//
//   node poc-iaph.mjs [lat1 lon1 lat2 lon2]
//
// Por defecto: Catedral de Sevilla -> Plaza de España.

const WFS = 'https://www.iaph.es/ide/localizador/wfs';
const UA = 'CronistaSevilla/1.0 (PoC IAPH)';
const MAX_PARADAS = 10;

const [, , ...args] = process.argv;
const [lat1, lon1, lat2, lon2] = (
  args.length >= 4 ? args.slice(0, 4).map(Number) : [37.38592, -5.99314, 37.37690, -5.98565]
);
const RADIO_M = Number(args[4]) || 400;

const R = 6371000;
const rad = (grados) => (grados * Math.PI) / 180;

// Distancia de un punto al segmento origen->destino, y su posición (0..1).
// Ojo: hay que pasar los grados a radianes; sin eso las distancias salen x57.
function distanciaAlSegmento(punto) {
  const lat0 = (lat1 + lat2) / 2;
  const cos = Math.cos(rad(lat0));
  const b = { x: rad(lon2 - lon1) * cos * R, y: rad(lat2 - lat1) * R };
  const p = { x: rad(punto.lon - lon1) * cos * R, y: rad(punto.lat - lat1) * R };

  const largo2 = b.x * b.x + b.y * b.y;
  const t = largo2 === 0 ? 0 : Math.max(0, Math.min(1, (p.x * b.x + p.y * b.y) / largo2));
  const proy = { x: b.x * t, y: b.y * t };
  const distancia = Math.hypot(p.x - proy.x, p.y - proy.y);

  return { distancia, t };
}

const margen = 0.012; // ~1,3 km
const bbox = [
  Math.min(lon1, lon2) - margen,
  Math.min(lat1, lat2) - margen,
  Math.max(lon1, lon2) + margen,
  Math.max(lat1, lat2) + margen,
  'EPSG:4326',
].join(',');

const url =
  `${WFS}?service=WFS&version=2.0.0&request=GetFeature` +
  `&typeNames=localizador:localizador&srsName=EPSG:4326` +
  `&outputFormat=application/json&count=300&bbox=${bbox}`;

const t0 = Date.now();
const respuesta = await fetch(url, { headers: { 'User-Agent': UA } });
const msRed = Date.now() - t0;
const texto = await respuesta.text();

let datos;
const t1 = Date.now();
try {
  datos = JSON.parse(texto);
} catch {
  console.error('La respuesta no es JSON. HTTP', respuesta.status);
  console.error(texto.slice(0, 300));
  process.exit(1);
}
const msParseo = Date.now() - t1;

const features = datos.features || [];
const crudos = features.map((f) => {
  const [lon, lat] = f.geometry?.coordinates || [];
  const p = f.properties || {};
  return {
    nombre: String(p.DENOMINACI || '').trim(),
    tipo: p.TIPO,
    protegido: p.PROTEGIDO,
    piId: p.PI_ID,
    municipio: p.MUNICIPIO,
    lat,
    lon,
  };
});

const protegidos = crudos.filter((p) => p.protegido === 'SI');
const conDistancia = protegidos.map((p) => ({ ...p, ...distanciaAlSegmento(p) }));
const cerca = conDistancia.filter((p) => p.distancia <= RADIO_M);

const vistos = new Set();
const paradas = cerca
  .sort((a, b) => a.t - b.t)
  .filter((p) => {
    const clave = p.nombre.toLowerCase();
    if (vistos.has(clave)) return false;
    vistos.add(clave);
    return true;
  })
  .slice(0, MAX_PARADAS);

console.log(`Ruta: ${lat1},${lon1} -> ${lat2},${lon2}`);
console.log(`HTTP ${respuesta.status} | red ${msRed} ms | parseo ${msParseo} ms | total ${Date.now() - t0} ms`);
console.log(
  `Registros: ${crudos.length} · protegidos: ${protegidos.length} · a ≤${RADIO_M} m: ${cerca.length} · seleccionados: ${paradas.length}\n`
);

paradas.forEach((p, i) => {
  console.log(
    `${String(i + 1).padStart(2)}. ${p.nombre.padEnd(44)} ${String(Math.round(p.distancia)).padStart(4)} m del eje · PI_ID ${p.piId}`
  );
});

const ruido = crudos.filter((p) => p.protegido !== 'SI').slice(0, 5);
console.log(`\nEjemplos descartados (protegido != SI): ${ruido.length}`);
ruido.forEach((p) => console.log(` - ${p.nombre.slice(0, 60)} (${p.protegido})`));
