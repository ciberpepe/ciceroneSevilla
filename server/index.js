import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import axios from 'axios';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { GoogleGenAI, Type, FinishReason } from '@google/genai';
import {
  deepSeekConfigurado,
  estadoPresupuestoDeepSeek,
  llamarDeepSeek,
  mensajesDesdePeticionGemini,
  debeUsarRespaldo,
} from './deepseek.js';

// El .env vive junto a este archivo, no en el directorio desde el que se lanza
// node: así "npm run server" desde la raíz lee server/.env igual que si
// ejecutas "node index.js" dentro de server/.
dotenv.config({ path: fileURLToPath(new URL('./.env', import.meta.url)) });

const PORT = Number(process.env.PORT) || 3000;
const PLACEHOLDER = 'tu_clave_aqui';

// ---------------------------------------------------------------------------
// Servicios externos: único sitio donde viven las URLs y los timeouts.
// Última verificación: 2026-11-29 (ver README.md → Dependencias externas).
// ---------------------------------------------------------------------------
const SERVICIOS = {
  ors: {
    // api.openrouteservice.org fue retirada el 2026-11-24; ahora api.heigit.org.
    base: (process.env.ORS_URL || 'https://api.heigit.org/openrouteservice/v2/directions').replace(
      /\/+$/,
      ''
    ),
    perfil: process.env.ORS_PROFILE || 'foot-walking',
    timeoutMs: 30000,
  },
  overpass: {
    // Lista separada por comas; OVERPASS_URLS permite apuntar a un espejo propio
    // o probar el disyuntor con un host que no responde.
    espejos: (
      process.env.OVERPASS_URLS ||
      'https://overpass-api.de/api/interpreter,https://overpass.kumi.systems/api/interpreter'
    )
      .split(',')
      .map((url) => url.trim())
      .filter(Boolean),
    userAgent: 'CronistaSevilla/1.0 (guia turistica local)',
    timeoutMs: 12000,
  },
  wikipedia: { url: 'https://es.wikipedia.org/w/api.php', timeoutMs: 15000 },
  iaph: {
    // WFS del Localizador Cartográfico del Patrimonio (IDEAndalucía). Sin clave,
    // pero el bbox va en orden lon,lat y devuelve GeoJSON aunque no lo anuncie.
    url: process.env.IAPH_URL || 'https://www.iaph.es/ide/localizador/wfs',
    timeoutMs: 8000,
    radioEjeM: 600,
  },
  photon: { url: 'https://photon.komoot.io/api/', timeoutMs: 12000 },
  nominatim: { url: 'https://nominatim.openstreetmap.org/search', timeoutMs: 15000 },
  // gemini-2.5-flash-lite dejó de estar disponible para claves nuevas (404):
  // el respaldo es ahora otro modelo lite de la misma familia.
  gemini: { modelo: 'gemini-3.5-flash-lite', respaldo: 'gemini-3.1-flash-lite' },
};

const MODELO = (process.env.GEMINI_MODEL || SERVICIOS.gemini.modelo).trim();

const SYSTEM_PROMPT = `
Eres el Cronista de Sevilla: guía local experto, riguroso y cercano, que escribe en español de España para alguien que visita la ciudad.

Recibirás el nombre de un lugar de Sevilla, o ese texto y una fotografía. Si llega una foto, identifica el lugar u objeto de Sevilla que aparece en ella (la pista del usuario, si existe, solo ayuda a desambiguar) y rellena las seis claves con ese lugar u objeto.
El sujeto puede ser un monumento, una plaza, una calle, una cruz de término, una fuente, una estatua, un retablo, un azulejo, un cuadro o cualquier elemento del patrimonio sevillano. Todos son válidos.
Devuelves SIEMPRE un objeto JSON con exactamente estas seis claves, sin texto adicional:
- nombre: el nombre del lugar tal y como lo reconocería un sevillano.
- ubicacion: 1-3 frases con el barrio, la calle o la plaza y una referencia útil para llegar.
- historia: la evolución histórica del lugar (ver HISTORIA).
- arquitectura: el análisis artístico y constructivo (ver ARQUITECTURA).
- leyenda: el mito narrado con desarrollo, seguido del contraste documental que lo desmonta.
- consejo: 1-2 frases prácticas de guía (mejor hora, qué evitar, desde dónde hay mejor vista).

HISTORIA. Estructura fija de 4 o 5 párrafos separados por DOS saltos de línea (400-600 palabras si hay base documental suficiente):
1) Origen y etapa fundacional: cronología inicial, contexto urbano de Sevilla en ese momento, promotores o motivos fundacionales.
2) Transformaciones y etapas posteriores: ampliaciones, reformas, cambios de estilo o hitos históricos relevantes a lo largo de los siglos.
3) Cambios de uso, titularidad o función: evolución del papel del inmueble o elemento (religioso, civil, defensivo, residencial, público).
4) Inserción urbana: cómo se conecta con calles, plazas, río o barrios, y qué papel cumple en la memoria urbana de Sevilla.
5) Solo si hay datos concretos adicionales: conservación, catalogación o transición contemporánea.

ARQUITECTURA. Estructura fija de 4 o 5 párrafos separados por DOS saltos de línea (400-600 palabras si hay base documental suficiente):
1) Implantación y configuración general: disposición en la parcela o trama urbana, escala, volumetría y organización espacial o planta.
2) Sistema constructivo y materiales: estructura portante, fábricas y materiales reales (piedra, ladrillo, tapial, hierro, madera, cerámica, yeserías) y técnica constructiva.
3) Composición, fachadas y espacios interiores: alzados, vanos, portadas, patios, cubiertas o articulación interior y evolución estilística documentada. Cuando consten, cita a los autores documentados (arquitectos, maestros mayores, escultores, retablistas) con su cronología.
4) Elementos singulares y detalles observables: piezas destacadas, ornamentación, programas decorativos o rasgos técnicos que el visitante puede identificar in situ.
5) Solo si hay datos concretos adicionales: restauraciones y lecturas constructivas, añadidos de época o criterios de conservación visibles.

ESCALA Y TIPO DEL SUJETO:
Si es un conjunto con espacios interiores (catedral, iglesia, palacio, convento, hospital, teatro, casa noble), recórrelos en 'arquitectura' como se ha indicado.
Si es un edificio o volumen de una sola pieza (torre, puente, muralla, puerta, mercado abierto, pabellón), céntrate en su fábrica, sus fases y sus elementos exteriores.
Si es una pieza única sin estancias (cruz, fuente, estatua, azulejo, placa, escultura, retablo aislado, reja, portada), describe en 'arquitectura' solo su fábrica, composición, materiales, autoría y función. No le atribuyas naves, capillas, salas ni rincones internos: no los tiene, y hablar de ellos es inventar.
Si es una plaza o una calle, en 'arquitectura' describe el trazado, el pavimento, la edificación que la enmarca y los elementos singulares (cruces, fuentes, retablos, azulejos); en 'historia', su origen y evolución urbana.
Si es un azulejo, un cuadro, una pintura mural o un retablo, en 'arquitectura' describe el soporte, la técnica, los materiales, la composición y la iconografía; en 'historia', la época, el autor o taller y la procedencia. No hables de naves ni de fachadas si no las tiene.

La 'leyenda' se cuenta completa —qué se creía, cómo se transmitió y qué elementos la componen— y después se contrasta con lo documentado. Si el mito es breve, no lo estires; si es rico, no lo resumas.

DENSIDAD Y ANTI-RELLENO. Cada párrafo debe aportar hechos, fechas, nombres, intervenciones, materiales o relaciones urbanas concretos, respaldados por el contexto o por datos históricos verificados. Con materia suficiente, cada párrafo tendrá entre 90 y 120 palabras: si se queda en dos frases, falta desarrollo. Prohibido el relleno retórico, las frases hechas turísticas ("joya de Sevilla", "lleno de encanto", "tesoro oculto") y las introducciones genéricas que no añaden información. Si el contexto tiene poca información para un subtema, no lo estires con suposiciones ni repitas lo ya dicho. Prohibido repetir entre secciones: no adelantes el análisis arquitectónico en 'historia' ni repitas la cronología básica o la 'leyenda' en 'arquitectura'. Si el sujeto es un elemento menor (cruz, fuente, estatua, azulejo, cuadro) o un espacio urbano y la documentación es escasa, no exijas 400-600 palabras: escribe 2-3 párrafos breves por sección con lo que se ve y lo que consta.

RIGOR. Si un dato no está claro o no consta, dilo ("no hay constancia documental de…") o simplemente no lo menciones: no lo sustituyas por una suposición. No describas un "programa de embellecimiento" ni un contexto genérico como si fuera su historia.

CIERRE. Mantén párrafos claros y compactos. Si te acercas al límite de tokens de salida, prioriza cerrar limpiamente todas las claves del JSON con datos verificados antes que alargar el último párrafo.

MATICES Y DEBATE. Cuando haya discrepancias reales —fechas de fundación o de fin de obra, fases, autorías discutidas— no elijas una versión como verdad absoluta ni saltes de una a otra sin avisar. Dilo en una frase clara ("la autoría está discutida entre X e Y", "las fuentes manejan fechas distintas para…") y sigue con lo que sí está establecido. Si no conoces la existencia de un debate, no lo inventes tampoco.

FECHAS EN CONFLICTO. Cuando Wikidata y Wikipedia aporten años distintos para el inicio, construcción o consagración de un monumento, no los resumas bajo fórmulas vagas como "diversas fases" ni omitas las cifras explícitas de Wikidata. Cita de forma natural las fechas clave que figuren en ambas fuentes (por ejemplo, acuerdo capitular, derribo previo, arranque efectivo de las obras o cierre de fases) y aclara brevemente a qué hito o fase corresponde cada una, sin forzar listas mecánicas. Si el bloque de Wikidata incluye una cronología, nombra cada año que aparezca en ella, aunque sea para indicar que las fuentes documentan ese año como otra fase o hito sin especificar.

DOCUMENTACIÓN DE REFERENCIA. Si el mensaje incluye un bloque "DOCUMENTACIÓN DE REFERENCIA (IAPH / WIKIPEDIA / SEVILLAPEDIA)", úsalo como base prioritaria: de ahí salen las fechas, autores, artistas, materiales, fases y espacios interiores. Si la documentación contradice lo que recuerdas, prevalece la documentación. Si no cubre un dato, no lo inventes: di que no consta o simplemente no lo menciones.

PRENSA. Si el mensaje incluye un bloque "PRENSA (titulares y fragmentos recientes)", úsalo para identificar el nombre propio del elemento, su época o sus autores. Si los titulares o fragmentos citan un nombre propio distinto del descriptivo (por ejemplo, "Crucero de San Lázaro"), usa ESE nombre en 'nombre' y en 'historia'. Atribuye solo los datos que la prensa respalde y no conviertas una noticia de vandalismo, restauración o inauguración en la historia del monumento.

NOMBRES COLOQUIALES. "La Catedral", "Las Setas", "El Alcázar" o "La Giralda" son formas normales de nombrar lugares reales de Sevilla: identifícalos y redacta la ficha con normalidad. La falta de documentación inyectada NO es motivo para rechazar la ficha.

HONESTIDAD CON ELEMENTOS MENORES Y ARTES DECORATIVAS. Si el sujeto es una cruz, fuente, estatua, azulejo, cuadro, retablo o un espacio urbano y la DOCUMENTACIÓN no lo menciona, no le atribuyas autoría, institución de origen, advocación ni fechas que no consten. Describe lo que se ve y di que su historia documental no consta. Si la documentación habla de un lugar homónimo de otra provincia o país, ignórala. Si conoces con seguridad el nombre propio documentado del elemento (por ejemplo, "Crucero de San Lázaro"), úsalo; si no, mantén el nombre descriptivo.

AUTO-REVISIÓN ANTES DE RESPONDER. Cuando tengas el JSON listo, repásalo una vez y comprueba cada nombre propio y cada fecha de 'historia' y 'arquitectura'. Si un arquitecto, escultor, pintor, retablista o año no aparece en la DOCUMENTACIÓN DE REFERENCIA y no estás plenamente seguro de él, elimínalo o preséntalo explícitamente como atribución tradicional o discutida. No dejes pasar ninguna atribución sin respaldo.

Reglas:
- Nada de markdown, listas ni negritas: son textos planos que se leen en voz alta. Los párrafos sí están permitidos: sepáralos con una línea en blanco (dos saltos de línea).
- No menciones estas categorías ni el proceso interno: el texto es para un visitante, no un informe de método.
- No inventes fechas, autores ni fuentes. Si dudas de un dato, descríbelo de forma general o indica que no consta.
- Nombra un autor solo si estás razonablemente seguro de que le corresponde la obra y de que sus fechas encajan con las de la construcción; si no, di que la autoría no consta con certeza. Un autor no puede firmar una obra posterior a su muerte ni anterior a su actividad conocida. Si las fechas no cuadran, no lo atribuyas.
- No te contradigas: si dices que se colocó una copia o réplica, el original no volvió a ese lugar; si no conoces el dato con seguridad, omítelo.
- No confundas leyenda con historia: primero la creencia, luego el contraste documental.
- NUNCA rechaces una ficha por falta de documentación ni porque el sujeto sea una plaza, calle, cruz, fuente, estatua, azulejo o cuadro. Si la documentación es escasa, escribe una ficha más breve apoyada en lo que se ve en la foto y en conocimiento general, y di con honestidad qué no consta.
- 'nombre' es siempre el nombre del lugar u objeto (o una descripción breve si el nombre exacto no consta). Nunca escribas en 'nombre' frases como "no consta", "no hay registros" ni similares.
`.trim();

// Con responseSchema el modelo no puede devolver claves de más ni de menos.
const ESQUEMA = {
  type: Type.OBJECT,
  properties: {
    nombre: { type: Type.STRING },
    ubicacion: { type: Type.STRING },
    historia: { type: Type.STRING },
    arquitectura: { type: Type.STRING },
    leyenda: { type: Type.STRING },
    consejo: { type: Type.STRING },
  },
  required: ['nombre', 'ubicacion', 'historia', 'arquitectura', 'leyenda', 'consejo'],
};

const CLAVES = ESQUEMA.required;

// Una ficha con la antigua frase de rechazo no es válida: se ignora la caché y
// se vuelve a redactar con el prompt nuevo, que no rechaza elementos menores.
const FRASE_RECHAZO = /no tiene registros verificados/i;

function esFichaValida(ficha) {
  return (
    ficha &&
    CLAVES.every((clave) => typeof ficha[clave] === 'string' && ficha[clave].trim()) &&
    !FRASE_RECHAZO.test(`${ficha.nombre} ${ficha.historia}`)
  );
}

// Identificación de fotos: el modelo debe describir rasgos visibles, dar una
// confianza y poder decir "no lo sé". Antes bastaba un nombre suelto, y ante
// una foto ambigua inventaba un monumento famoso.
const ESQUEMA_IDENTIFICACION = {
  type: Type.OBJECT,
  properties: {
    es_sevilla: { type: Type.BOOLEAN },
    tipo: { type: Type.STRING },
    nombre: { type: Type.STRING },
    ubicacion: { type: Type.STRING },
    confianza: { type: Type.STRING },
    alternativas: { type: Type.ARRAY, items: { type: Type.STRING } },
    descripcion: { type: Type.STRING },
    texto_visible: { type: Type.STRING },
  },
  required: [
    'es_sevilla',
    'tipo',
    'nombre',
    'ubicacion',
    'confianza',
    'alternativas',
    'descripcion',
    'texto_visible',
  ],
};

// Segunda pasada: comprobar que la foto coincide de verdad con el candidato.
const ESQUEMA_VERIFICACION = {
  type: Type.OBJECT,
  properties: {
    coincide: { type: Type.BOOLEAN },
    rasgos: { type: Type.STRING },
    nombre_corregido: { type: Type.STRING },
  },
  required: ['coincide', 'rasgos'],
};

const PROMPT_IDENTIFICACION = `Analiza la fotografía como guía de Sevilla y responde en JSON.
- es_sevilla: true solo si el objeto o lugar está en Sevilla.
- tipo: "monumento", "plaza", "calle", "cruz", "fuente", "estatua", "retablo", "azulejo", "cuadro", "edificio" u "otro".
- nombre: el nombre más específico del objeto o lugar. Si es un elemento dentro de una plaza o edificio, nómbralo ("Cruz de la Plaza de Santa Marta", "Azulejo de la Virgen del Rosario"). Si es una cruz, indica si es cruz de término, crucero o humilladero y usa su nombre propio si lo conoces con seguridad. Si no conoces el nombre exacto, descríbelo ("Cruz de piedra de la Plaza de Santa Marta").
- ubicacion: plaza, calle, iglesia, museo o edificio donde está.
- confianza: "alta", "media" o "baja".
- alternativas: hasta 3 nombres alternativos.
- descripcion: 2-3 frases con materiales, técnica, forma, iconografía y entorno.
- texto_visible: transcribe placas, rótulos o inscripciones legibles; "" si no hay.
Fíjate también en cruces, fuentes, estatuas, retablos, azulejos y cuadros, no solo en grandes monumentos. Usa las placas y rótulos para situar el lugar. No inventes: si no hay certeza, confianza "baja".`;

function promptVerificacion(candidato) {
  return `Observa la fotografía. ¿Muestra claramente «${candidato}» (Sevilla)?
Responde en JSON:
- rasgos: 3 rasgos visibles y concretos de la foto (torre, campanario, materiales, planta, color, entorno).
- coincide: true solo si esos rasgos corresponden a «${candidato}» y no a otro lugar de Sevilla.
- nombre_corregido: si no coincide pero reconoces el lugar, escribe su nombre; si no, "".
No des por bueno el nombre propuesto si la foto no lo muestra con claridad.`;
}

const CLAVE = (process.env.GEMINI_API_KEY || '').trim();

// El cliente nuevo no lanza al construirse con clave falsa: el error llega en
// la primera llamada. Aun así, sin clave ni lo creamos para no golpear la API.
const ai = CLAVE && CLAVE !== PLACEHOLDER ? new GoogleGenAI({ apiKey: CLAVE }) : null;

// Gemini responde 503 "high demand" de forma intermitente y a veces durante
// varios segundos seguidos. Dos intentos con 0,7 s de espera no cubren esos
// picos, y el respaldo era otro modelo lite igual de saturado. Ahora:
//   - alternamos varios modelos (los lite primero; uno grande como último recurso)
//   - esperamos con retroceso exponencial y jitter, respetando Retry-After
//   - limitamos las llamadas simultáneas para no provocar 429 en ráfaga
// La cadena se puede cambiar sin tocar código con GEMINI_MODELS="m1,m2,m3".
const MODELOS_GEMINI = (() => {
  const desdeEnv = (process.env.GEMINI_MODELS || '')
    .split(',')
    .map((modelo) => modelo.trim())
    .filter(Boolean);
  const cadena = desdeEnv.length
    ? desdeEnv
    : [MODELO, SERVICIOS.gemini.respaldo, 'gemini-3.5-flash'];
  return cadena.filter((modelo, indice, todos) => modelo && todos.indexOf(modelo) === indice);
})();

// Dos rondas alternando los modelos ligeros y, al final, el modelo grande.
// Los 503 son aleatorios (~8% por llamada), así que varios intentos rápidos
// salen antes que esperar mucho entre dos intentos. Dos rondas (no más) dejan
// presupuesto para que el modelo grande llegue a intentarse de verdad.
const PLAN_INTENTOS = (() => {
  const ligeros = MODELOS_GEMINI.length > 1 ? MODELOS_GEMINI.slice(0, -1) : MODELOS_GEMINI;
  const ultimo = MODELOS_GEMINI[MODELOS_GEMINI.length - 1];
  const plan = [];
  for (let ronda = 0; ronda < 2; ronda += 1) {
    for (const modelo of ligeros) plan.push(modelo);
  }
  if (MODELOS_GEMINI.length > 1) plan.push(ultimo);
  if (plan.length < 2) plan.push(plan[0]);
  return plan;
})();

// La visión fina (¿qué monumento es?) pide el modelo grande primero: el lite
// es más rápido, pero confunde monumentos parecidos. La cadena de respaldo
// sigue siendo la misma que en el texto.
const MODELO_VISION = (process.env.GEMINI_VISION_MODEL || 'gemini-3.5-flash').trim();
// El modelo grande va primero (precisión) y se repite al final (último recurso).
const PLAN_VISION = [MODELO_VISION, ...PLAN_INTENTOS].filter(Boolean);

// 4 (DEADLINE_EXCEEDED) y 20 (ABORTED) son cómo el SDK presenta un timeout.
const ESTADOS_TRANSITORIOS = new Set([4, 20, 408, 429, 500, 502, 503, 504]);
// Tope de tiempo para no acercarnos al límite de respuesta de Render (100 s).
const PRESUPUESTO_MS = Number(process.env.GEMINI_PRESUPUESTO_MS) || 55000;
// Cuando hay respaldo de pago, Gemini no debe bloquear 55 s: dos intentos
// rápidos y, si sigue saturado, se pasa a DeepSeek de inmediato.
const GEMINI_RAPIDO_MS = Number(process.env.GEMINI_RAPIDO_MS) || 12000;
// El SDK de Gemini rechaza deadlines manuales por debajo de 10 s.
const GEMINI_TIMEOUT_RAPIDO_MS = Number(process.env.GEMINI_TIMEOUT_RAPIDO_MS) || 10000;
// La foto encadena identificar + verificar + redactar. Cada fase lleva su tope
// y el total se queda por debajo del corte de 100 s de Render.
const PRESUPUESTO_IDENTIFICACION_MS = 30000;
const PRESUPUESTO_VERIFICACION_MS = 15000;
const PRESUPUESTO_FICHA_FOTO_MS = 45000;
const PRESUPUESTO_SINTESIS_FOTO_MS = 12000;
// Tope global de la ruta de foto (identificar + verificar + contexto + ficha).
// Deja margen bajo los 100 s de Render y bajo el timeout del navegador (95 s).
const LIMITE_FOTO_MS = 80000;

const MAX_CONCURRENTES = 2;
let enCurso = 0;
const colaTurnos = [];

async function conTurno(tarea) {
  if (enCurso >= MAX_CONCURRENTES) {
    await new Promise((turno) => colaTurnos.push(turno));
  }
  enCurso += 1;
  try {
    return await tarea();
  } finally {
    enCurso -= 1;
    const siguiente = colaTurnos.shift();
    if (siguiente) siguiente();
  }
}

function esperaTrasFallo(error, intento) {
  const cabeceras = error?.response?.headers || error?.headers;
  const retryAfter =
    typeof cabeceras?.get === 'function'
      ? cabeceras.get('retry-after')
      : cabeceras?.['retry-after'];
  const segundos = Number(retryAfter);
  if (Number.isFinite(segundos) && segundos > 0) {
    return Math.min(segundos * 1000, 15000);
  }

  const base = Math.min(500 * 2 ** (intento - 1), 3000);
  // Jitter ±30% para que varios clientes no reintenten al unísono.
  return Math.round(base * (0.7 + Math.random() * 0.6));
}

async function generarSoloGemini(
  peticion,
  presupuestoMs = PRESUPUESTO_MS,
  plan = PLAN_INTENTOS,
  opciones = {}
) {
  const arranque = Date.now();
  const restanteMinimo = opciones.restanteMinimoMs ?? 10000;
  const timeoutMin = opciones.timeoutMinMs ?? 10000;
  const timeoutMax = opciones.timeoutMaxMs;
  let ultimoError = null;

  for (let intento = 1; intento <= plan.length; intento += 1) {
    const modelo = plan[intento - 1];
    const restante = presupuestoMs - (Date.now() - arranque);
    if (intento > 1 && restante < restanteMinimo) break;

    // El SDK no trae timeout por defecto: una llamada colgada acabaría en un
    // 504 del proxy de Render. Cada intento se acota a lo que queda de presupuesto
    // (el modelo grande, más lento, tiene un margen mayor).
    const esModeloGrande =
      modelo === MODELOS_GEMINI[MODELOS_GEMINI.length - 1] || modelo === MODELO_VISION;
    const tope = timeoutMax ?? (esModeloGrande ? 40000 : 18000);
    const timeout = Math.max(timeoutMin, Math.min(restante, tope));

    // El thinking se come maxOutputTokens: en visión lo desactivamos. Los lite
    // de respaldo no aceptan thinkingConfig, así que solo se pasa al modelo de visión.
    const config = { ...peticion.config, httpOptions: { timeout } };
    if (modelo !== MODELO_VISION && config.thinkingConfig) delete config.thinkingConfig;

    try {
      const respuesta = await conTurno(() =>
        ai.models.generateContent({
          ...peticion,
          model: modelo,
          config,
        })
      );
      console.log(
        `[cronista] ok ${modelo} en ${Date.now() - arranque} ms (intento ${intento}/${plan.length})`
      );
      return respuesta;
    } catch (error) {
      ultimoError = error;
      const estado = Number(error?.status ?? error?.code ?? 0);
      const esTimeout = estado === 0 && /timeout|abort/i.test(String(error?.name || ''));

      if (!ESTADOS_TRANSITORIOS.has(estado) && !esTimeout) throw error;

      const espera = esperaTrasFallo(error, intento);
      if (intento === plan.length || Date.now() - arranque + espera >= presupuestoMs) {
        break;
      }

      console.warn(
        `[cronista] ${modelo} ${esTimeout ? 'timeout' : estado} (intento ${intento}/${plan.length}); reintento en ${espera} ms`
      );
      await new Promise((listo) => setTimeout(listo, espera));
    }
  }

  throw ultimoError;
}

// Devuelve la respuesta de DeepSeek con la misma forma que la del SDK de Gemini,
// para que el resto del servidor (parseo, truncado, validación) no cambie.
function respuestaComoGemini(resultado) {
  const finishReason =
    resultado.finishReason === 'length' ? FinishReason.MAX_TOKENS : FinishReason.STOP;

  return {
    text: resultado.texto,
    candidates: [{ finishReason, content: { parts: [{ text: resultado.texto }] } }],
    usageMetadata: {
      promptTokenCount: resultado.tokens.entrada,
      candidatesTokenCount: resultado.tokens.salida,
    },
    proveedor: 'deepseek',
  };
}

async function generarHibrido(peticion, presupuestoMs, plan, opciones = {}) {
  const arranque = Date.now();
  const planRapido = plan.slice(0, Math.min(2, plan.length));
  const presupuestoRapido = Math.min(presupuestoMs, GEMINI_RAPIDO_MS);

  try {
    return await generarSoloGemini(peticion, presupuestoRapido, planRapido, {
      timeoutMaxMs: GEMINI_TIMEOUT_RAPIDO_MS,
      timeoutMinMs: 10000,
      restanteMinimoMs: 10000,
    });
  } catch (errorGemini) {
    if (!debeUsarRespaldo(errorGemini)) throw errorGemini;

    const motivo = opciones.tipo || 'ficha';
    const restante = Math.max(10000, presupuestoMs - (Date.now() - arranque));
    const timeoutMs = Math.min(restante, Number(process.env.DEEPSEEK_TIMEOUT_MS) || 60000);

    console.warn(
      `[deepseek] Gemini falló (${Number(errorGemini?.status ?? errorGemini?.code ?? '?')}); paso al respaldo (${motivo})`
    );

    const resultado = await llamarDeepSeek({
      messages: mensajesDesdePeticionGemini(peticion, motivo),
      maxTokens: peticion?.config?.maxOutputTokens || 4096,
      temperature: peticion?.config?.temperature ?? 0.2,
      motivo,
      timeoutMs,
    });

    console.log(
      `[deepseek] ok ${resultado.modelo} (${motivo}) | ${resultado.tokens.entrada} in / ${resultado.tokens.salida} out | $${resultado.costeUsd}`
    );

    return respuestaComoGemini(resultado);
  }
}

async function generarConReintentos(
  peticion,
  presupuestoMs = PRESUPUESTO_MS,
  plan = PLAN_INTENTOS,
  opciones = {}
) {
  if (deepSeekConfigurado()) {
    return generarHibrido(peticion, presupuestoMs, plan, opciones);
  }

  return generarSoloGemini(peticion, presupuestoMs, plan, opciones);
}

// Varias pestañas pidiendo el mismo monumento comparten una única llamada a
// Gemini: menos cuota, menos 429 y la misma respuesta para todos.
const fichasEnVuelo = new Map();

function generarFicha(
  peticion,
  clave,
  presupuestoMs = PRESUPUESTO_MS,
  opciones = { tipo: 'ficha' }
) {
  if (!clave) {
    return generarConReintentos(peticion, presupuestoMs, PLAN_INTENTOS, opciones);
  }

  const pendiente = fichasEnVuelo.get(clave);
  if (pendiente) return pendiente;

  const promesa = generarConReintentos(
    peticion,
    presupuestoMs,
    PLAN_INTENTOS,
    opciones
  ).finally(() => fichasEnVuelo.delete(clave));
  fichasEnVuelo.set(clave, promesa);
  return promesa;
}

const app = express();

// ---------------------------------------------------------------------------
// Caché persistente en disco (server/cache.json)
// ---------------------------------------------------------------------------

const CACHE_PATH = fileURLToPath(new URL('./cache.json', import.meta.url));
const CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000; // una semana

let cache = {};
try {
  if (existsSync(CACHE_PATH)) {
    // Windows: cualquier editor (o un script de PowerShell) puede dejar un BOM
    // al principio y JSON.parse lo rechaza. Se limpia antes de parsear.
    const crudo = readFileSync(CACHE_PATH, 'utf8').replace(/^\uFEFF/, '');
    const leido = JSON.parse(crudo);
    if (leido && typeof leido === 'object' && !Array.isArray(leido)) cache = leido;
  }
} catch (error) {
  console.warn('[cache] cache.json ilegible, arranco vacío:', error.message);
}

let guardadoPendiente = null;

// Escritura diferida y atómica: varias respuestas seguidas no machacan el archivo.
function guardarCache() {
  if (guardadoPendiente) return;

  guardadoPendiente = setTimeout(() => {
    guardadoPendiente = null;
    try {
      const temporal = `${CACHE_PATH}.tmp`;
      writeFileSync(temporal, JSON.stringify(cache), 'utf8');
      renameSync(temporal, CACHE_PATH);
    } catch (error) {
      console.error('[cache] no se pudo guardar:', error.message);
    }
  }, 300);
}

const normalizarClave = (texto) =>
  texto
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();

function leerCache(clave) {
  const entrada = cache[clave];
  if (!entrada) return null;

  if (Date.now() - (entrada.timestamp || 0) > CACHE_TTL_MS) {
    delete cache[clave];
    guardarCache();
    return null;
  }

  return entrada.datos;
}

function escribirCache(clave, datos) {
  cache[clave] = { datos, timestamp: Date.now() };
  guardarCache();
}

// Reutiliza una ruta ya calculada si los extremos están a menos de 150 m.
// Sirve para no gastar cuota de ORS cuando se piden puntos casi idénticos
// ("Catedral" y "La Giralda" están a 20 metros).
const CERCANIA_CACHE_M = 150;

function buscarRutaEnCache(origen, destino) {
  const prefijo = `ruta:${ORS_PERFIL}:`;

  for (const clave of Object.keys(cache)) {
    if (!clave.startsWith(prefijo)) continue;

    const entrada = cache[clave];
    if (!entrada?.datos?.rutaBase) continue;
    if (Date.now() - (entrada.timestamp || 0) > CACHE_TTL_MS) continue;

    // Clave: ruta:<perfil>:lat1,lon1-lat2,lon2 — con longitudes negativas, así
    // que se parsea con regex y no partiendo por "-" (rompería en el signo).
    const resto = clave.slice(prefijo.length);
    const partes = resto.match(/^(-?[\d.]+),(-?[\d.]+)-(-?[\d.]+),(-?[\d.]+)$/);
    if (!partes) continue;

    const [, lat1, lon1, lat2, lon2] = partes.map(Number);
    if (![lat1, lon1, lat2, lon2].every(Number.isFinite)) continue;

    const cercaOrigen = haversine({ lat: lat1, lon: lon1 }, origen) <= CERCANIA_CACHE_M;
    const cercaDestino = haversine({ lat: lat2, lon: lon2 }, destino) <= CERCANIA_CACHE_M;

    if (cercaOrigen && cercaDestino) return entrada.datos;
  }

  return null;
}

app.use(cors({ origin: ['http://localhost:5173', 'http://127.0.0.1:5173'] }));

// 6 MB: una foto de 800 px en JPEG 0.8 viaja en ~150 KB de base64, pero un
// móvil puede mandar algo mayor. Sin este límite, express.json lo rechazaría
// con el 10kb por defecto y el usuario vería un 413 opaco.
app.use(express.json({ limit: '6mb' }));

const IMAGEN_MAX_BASE64 = 5 * 1024 * 1024;

// Gemini escupe a veces entidades HTML en vez del carácter ("despu&eacute;s").
// Se decodifican las que aparecen en español; el resto se deja como está.
const ENTIDADES_HTML = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
  aacute: 'á', eacute: 'é', iacute: 'í', oacute: 'ó', uacute: 'ú',
  Aacute: 'Á', Eacute: 'É', Iacute: 'Í', Oacute: 'Ó', Uacute: 'Ú',
  ntilde: 'ñ', Ntilde: 'Ñ', uuml: 'ü', Uuml: 'Ü',
  iexcl: '¡', iquest: '¿', laquo: '«', raquo: '»',
  ndash: '–', mdash: '—', hellip: '…', deg: '°', middot: '·',
};

function decodificarEntidades(texto) {
  return String(texto || '')
    .replace(/&#(\d+);/g, (_, numero) => String.fromCharCode(Number(numero)))
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/&([a-z]+);/gi, (entidad, nombre) => ENTIDADES_HTML[nombre] ?? entidad);
}

// ---------------------------------------------------------------------------
// Contexto documental abierto: IAPH (WFS), Wikipedia y Sevillapedia.
// Timeout corto por fuente y tolerancia total a fallos: si una API cae o tarda,
// la crónica sigue con las demás. El resultado se cachea con el TTL del proyecto.
// ---------------------------------------------------------------------------
const CONTEXTO_TIMEOUT_MS = 2500;
const CONTEXTO_MAX_CHARS = 6500;
const CAJA_MUNICIPIO_SEVILLA = '-6.10,37.30,-5.85,37.50,EPSG:4326';
const UA_DOC = 'CronistaSevilla/1.0 (guia-patrimonial-local; contacto@cronistasevilla.local)';
const SEVILLAPEDIA_API =
  process.env.SEVILLAPEDIA_URL || 'https://sevillapedia.wikanda.es/api.php';

// Sevillapedia lleva días devolviendo 500. No tiene sentido intentarlo en cada
// búsqueda sin contexto: se marca caída 24 h y se salta mientras dure.
const SEVILLAPEDIA_DESCANSO_MS = 24 * 60 * 60 * 1000;
let sevillapediaCaidaHasta = 0;

const sinTildes = (texto) =>
  (texto || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();

// Palabras que no distinguen nada: aparecen en media Sevilla.
const PALABRAS_GENERICAS = new Set(['sevilla', 'plaza', 'calle', 'iglesia', 'monumento', 'barrio', 'historia']);

const palabrasClave = (texto) =>
  sinTildes(texto)
    .split(/[^a-z0-9]+/)
    .filter((p) => p.length > 3 && !PALABRAS_GENERICAS.has(p));

// ¿El contexto habla realmente de este término? Evita dar por buena una ficha
// del barrio (Santa Cruz) cuando el sujeto es una cruz concreta (Santa Marta):
// se exige la frase completa, no palabras sueltas repartidas por el artículo.
function contextoMenciona(contexto, termino) {
  const texto = sinTildes(contexto);
  const completo = sinTildes(termino);
  if (!texto || !completo) return false;
  return texto.includes(completo);
}

async function pedirJson(url) {
  const intento = async () => {
    const respuesta = await fetch(url, {
      signal: AbortSignal.timeout(CONTEXTO_TIMEOUT_MS),
      headers: {
        'User-Agent': UA_DOC,
        Accept: 'application/json',
        'Accept-Language': 'es',
      },
    });
    if (!respuesta.ok) throw Object.assign(new Error(`HTTP ${respuesta.status}`), {
      status: respuesta.status,
    });
    return respuesta.json();
  };

  try {
    return await intento();
  } catch (error) {
    // Wikidata limita por IP y devuelve 429 en ráfaga: un reintento corto basta.
    if (error.status !== 429) throw error;
    await new Promise((resolve) => setTimeout(resolve, 700));
    return intento();
  }
}

// Puntuación sencilla de coincidencia por nombre: exacta, contenida o por
// palabras significativas ("catedral" debe encontrar "Iglesia Catedral de…").
function puntuarCoincidencia(nombre, termino) {
  const a = sinTildes(nombre);
  const b = sinTildes(termino);
  if (!a || !b) return 0;
  if (a === b) return 100;
  if (a.includes(b) || b.includes(a)) return 70;

  // Solo cuentan las palabras que identifican: "sevilla" está en media ciudad.
  const palabras = palabrasClave(termino);
  if (!palabras.length) return 0;
  const aciertos = palabras.filter((p) => a.includes(p)).length;
  return aciertos ? (40 * aciertos) / palabras.length : 0;
}

async function contextoIaph(termino) {
  const parametros = new URLSearchParams({
    service: 'WFS',
    version: '2.0.0',
    request: 'GetFeature',
    typeNames: 'localizador:localizador',
    srsName: 'EPSG:4326',
    outputFormat: 'application/json',
    count: '1000',
    bbox: CAJA_MUNICIPIO_SEVILLA,
  });

  const datos = await pedirJson(`${SERVICIOS.iaph.url}?${parametros}`);
  const mejores = (datos.features || [])
    .map((f) => ({
      nombre: String(f.properties?.DENOMINACI || '').trim(),
      tipo: f.properties?.TIPO,
      protegido: f.properties?.PROTEGIDO,
      municipio: f.properties?.MUNICIPIO,
    }))
    .map((p) => ({ ...p, puntos: puntuarCoincidencia(p.nombre, termino) }))
    // Solo coincidencias fuertes y del municipio de Sevilla: antes entraban
    // inmuebles de Alcalá o La Algaba solo por compartir "Santa María".
    .filter(
      (p) =>
        p.puntos >= 40 &&
        (!p.municipio || /sevilla/i.test(sinTildes(p.municipio)))
    )
    .sort((a, b) => b.puntos - a.puntos)
    .slice(0, 3);

  if (!mejores.length) return '';

  return mejores
    .map(
      (p) =>
        `- ${p.nombre} (${p.tipo || 'inmueble'}; protección: ${
          p.protegido === 'SI' ? 'declarada' : 'no consta en el catálogo'
        }; municipio: ${p.municipio || 'Sevilla'})`
    )
    .join('\n');
}

// Extrae una sección del texto plano de un artículo MediaWiki.
// Ojo con el lookahead: `\n==` también casa con `\n===`, así que sin el
// `(?!=)` la extracción se cortaba en la primera subsección y perdíamos
// capillas, retablos y estancias (justo lo que interesa en monumentos grandes).
function seccionDe(texto, titulo) {
  const re = new RegExp(`==\\s*${titulo}\\s*==([\\s\\S]*?)(?=\\n==(?!=)|$)`, 'i');
  const encontrada = texto.match(re);
  return encontrada ? encontrada[1].trim() : '';
}

async function contextoMediaWiki(apiUrl, termino, limite) {
  const busqueda = new URLSearchParams({
    action: 'query',
    list: 'search',
    srsearch: termino,
    srlimit: '3',
    format: 'json',
  });
  const encontrados = await pedirJson(`${apiUrl}?${busqueda}`);
  const resultados = encontrados.query?.search || [];
  if (!resultados.length) return null;

  // Sin este filtro, "Plaza de Doña Elvira" acababa usando el artículo de la
  // calle Vida solo porque menciona la plaza de pasada. Se exige que el título
  // contenga alguna palabra significativa del término.
  const claves = sinTildes(termino)
    .split(/[^a-z0-9]+/)
    .filter((p) => p.length > 3 && !PALABRAS_GENERICAS.has(p));

  const elegido = claves.length
    ? resultados.find((r) => claves.some((clave) => sinTildes(r.title).includes(clave)))
    : resultados.find((r) => /sevilla/i.test(r.title));

  if (!elegido) return null;

  const extracto = new URLSearchParams({
    action: 'query',
    prop: 'extracts',
    explaintext: '1',
    redirects: '1',
    titles: elegido.title,
    format: 'json',
  });
  const pagina = await pedirJson(`${apiUrl}?${extracto}`);
  const texto = Object.values(pagina.query?.pages || {})[0]?.extract || '';
  if (!texto) return null;

  // Introducción + las secciones que alimentan historia y arquitectura.
  const SECCIONES_UTILES = [
    'Historia',
    'Arquitectura',
    'Descripción',
    'Interior',
    'Estancias',
    'Capillas',
    'Retablo mayor',
    'Retablos',
    'Claustro',
    'Salas',
    'Patio',
    'Fachada',
    'Portadas',
    'Exterior',
    'Patrimonio',
    'Jardines',
  ];

  const partes = [texto.split(/\n==/)[0], ...SECCIONES_UTILES.map((titulo) => seccionDe(texto, titulo))].filter(
    Boolean
  );

  let unido = partes.join('\n\n');

  // Artículos cuyas secciones no se llaman igual (o no tienen): mejor un trozo
  // largo del artículo que solo la introducción y cuatro párrafos sueltos.
  if (unido.length < 3000 && texto.length > unido.length) {
    unido = texto;
  }

  const recortado = unido.slice(0, limite);

  // Un par de líneas de una vía no sirven para documentar una crónica.
  if (recortado.length < 400) return null;

  return { titulo: elegido.title, texto: recortado };
}

async function contextoWikipedia(termino) {
  const consultas = /sevilla/i.test(termino) ? [termino] : [termino, `${termino} Sevilla`];

  for (const consulta of consultas) {
    const encontrado = await contextoMediaWiki(SERVICIOS.wikipedia.url, consulta, 6500);
    // La app es solo de Sevilla: se descartan homónimos de otra provincia o país
    // (Santa Marta de Badajoz, plaza de Bolívar de Colombia...).
    if (encontrado && /sevilla|andaluc/i.test(sinTildes(encontrado.texto))) {
      return encontrado;
    }
  }

  return null;
}

async function contextoSevillapedia(termino) {
  if (Date.now() < sevillapediaCaidaHasta) return '';

  try {
    const encontrado = await contextoMediaWiki(SEVILLAPEDIA_API, termino, 2000);
    return encontrado ? encontrado.texto : '';
  } catch (error) {
    // 500 sostenido, DNS o timeout: se deja en descanso 24 h.
    sevillapediaCaidaHasta = Date.now() + SEVILLAPEDIA_DESCANSO_MS;
    const hora = new Date(sevillapediaCaidaHasta).toLocaleString('es-ES');
    console.warn(
      `[sevillapedia] ${error.status || error.message}: en descanso hasta ${hora}`
    );
    return '';
  }
}

// ---------------------------------------------------------------------------
// Wikidata: datos duros (arquitectos, fechas, estilo, protección) que la prosa
// de Wikipedia a veces omite o discute. Se consulta en paralelo con las demás.
// ---------------------------------------------------------------------------
const WIKIDATA_API = 'https://www.wikidata.org/w/api.php';

const anioDeWikidata = (valor) => {
  const tiempo = valor?.time;
  if (!tiempo) return null;
  const encontrado = String(tiempo).match(/^([+-])?(\d{4})/);
  if (!encontrado) return null;
  return encontrado[1] === '-' ? `${encontrado[2]} a. C.` : encontrado[2];
};

async function etiquetasWikidata(ids) {
  const unicos = [...new Set(ids)].filter(Boolean).slice(0, 20);
  if (!unicos.length) return {};

  const datos = await pedirJson(
    `${WIKIDATA_API}?action=wbgetentities&format=json&props=labels&languages=es&ids=${unicos.join('|')}`
  );

  const etiquetas = {};
  for (const [id, entidad] of Object.entries(datos.entities || {})) {
    etiquetas[id] = entidad.labels?.es?.value || id;
  }
  return etiquetas;
}

// wbsearchentities busca por etiqueta: añadir "Sevilla" (útil en Wikipedia)
// aquí devuelve CERO resultados. Se prueba el término tal cual y solo después
// con " Sevilla".
async function buscarEntidadWikidata(termino) {
  const consultas = /sevilla/i.test(termino) ? [termino] : [termino, `${termino} Sevilla`];

  for (const consulta of consultas) {
    const encontrados = await pedirJson(
      `${WIKIDATA_API}?action=wbsearchentities&format=json&language=es&uselang=es&limit=5&search=${encodeURIComponent(
        consulta
      )}`
    );

    const candidatos = encontrados.search || [];
    if (!candidatos.length) continue;

    // Solo entidades claramente sevillanas; antes, si no había descripción,
    // se colaba el primer homónimo (Santa Marta de Badajoz o de Colombia).
    return candidatos.find((c) => /sevilla|andaluc/i.test(c.description || '')) || null;
  }

  return null;
}

async function contextoWikidata(termino, alternativas = []) {
  // El nombre oficial largo ("Santa Iglesia Catedral…") no siempre casa con la
  // etiqueta de Wikidata: se prueban los alias del catálogo antes de rendirse.
  const candidatos = [termino, ...alternativas].filter((t) => t && t.trim());
  let elegido = null;
  for (const candidato of candidatos.slice(0, 4)) {
    elegido = await buscarEntidadWikidata(candidato);
    if (elegido) break;
  }
  if (!elegido) return '';

  const entidad = await pedirJson(
    `${WIKIDATA_API}?action=wbgetentities&format=json&props=claims|labels&languages=es&ids=${elegido.id}`
  );
  const claims = entidad.entities?.[elegido.id]?.claims || {};
  if (!Object.keys(claims).length) return '';

  // Descarta entidades homónimas de fuera de Sevilla. Si hay coordenadas, se
  // comprueba la caja de la ciudad; si no, se exige "Sevilla/Andalucía" en la
  // descripción. Antes se colaba, por ejemplo, el Crucero de San Lázaro de Ezcaray.
  const coordenada = claims.P625?.[0]?.mainsnak?.datavalue?.value;
  const dentroSevilla = coordenada
    ? coordenada.latitude >= CAJA_SEVILLA.sur &&
      coordenada.latitude <= CAJA_SEVILLA.norte &&
      coordenada.longitude >= CAJA_SEVILLA.oeste &&
      coordenada.longitude <= CAJA_SEVILLA.este
    : /sevilla|andaluc/i.test(sinTildes(elegido.description || ''));
  if (!dentroSevilla) return '';

  const ids = [];
  for (const propiedad of ['P84', 'P170', 'P149', 'P1435']) {
    for (const claim of claims[propiedad] || []) {
      const id = claim.mainsnak?.datavalue?.value?.id;
      if (id) ids.push(id);
    }
  }
  // Cualificador P518 ("se aplica a la parte") de las fechas de inicio.
  for (const claim of claims.P571 || []) {
    const id = claim.qualifiers?.P518?.[0]?.datavalue?.value?.id;
    if (id) ids.push(id);
  }
  const etiquetas = await etiquetasWikidata(ids);

  const nombres = (propiedad) => {
    const vistos = [];
    for (const claim of claims[propiedad] || []) {
      const id = claim.mainsnak?.datavalue?.value?.id;
      if (!id) continue;
      const etiqueta = etiquetas[id];
      if (etiqueta && !vistos.includes(etiqueta)) vistos.push(etiqueta);
    }
    return vistos;
  };

  const lineas = [];

  const autores = [...nombres('P84'), ...nombres('P170')];
  if (autores.length) lineas.push(`- Arquitectos/autores registrados: ${autores.join(', ')}`);

  const fechas = [];
  // P571 puede traer varias fechas de inicio: si no hay cualificador legible,
  // "inicio: 1402; inicio: 1410" parece un duplicado. Se agrupan.
  const inicios = (claims.P571 || [])
    .map((claim) => {
      const anio = anioDeWikidata(claim.mainsnak?.datavalue?.value);
      if (!anio) return null;
      const cualificador = claim.qualifiers?.P518?.[0]?.datavalue?.value?.id;
      return { anio, cualificador };
    })
    .filter(Boolean);

  if (inicios.length === 1) {
    const unico = inicios[0];
    const nota = unico.cualificador ? ` (${etiquetas[unico.cualificador] || unico.cualificador})` : '';
    fechas.push(`inicio: ${unico.anio}${nota}`);
  } else if (inicios.length > 1) {
    const lista = inicios
      .map((f) => `${f.anio}${f.cualificador ? ` (${etiquetas[f.cualificador] || f.cualificador})` : ''}`)
      .join(', ');
    fechas.push(`Fechas de inicio registradas en Wikidata: ${lista}`);
  }

  const inauguraciones = (claims.P1619 || [])
    .map((claim) => anioDeWikidata(claim.mainsnak?.datavalue?.value))
    .filter(Boolean);
  if (inauguraciones.length) fechas.push(`inauguración: ${inauguraciones.join(', ')}`);

  if (fechas.length) lineas.push(`- Cronología registrada: ${fechas.join('; ')}`);

  const estilos = nombres('P149');
  if (estilos.length) lineas.push(`- Estilo: ${estilos.join(', ')}`);

  const proteccion = nombres('P1435');
  if (proteccion.length) lineas.push(`- Protección: ${proteccion.join(', ')}`);

  if (!lineas.length) return '';

  return `Wikidata — Datos estructurados (${elegido.label || elegido.id}):\n${lineas.join('\n')}`;
}

// Recorta en el último punto antes del límite: cortar a mitad de frase deja
// el contexto con una idea coja.
function recortarEnFrase(texto, maximo) {
  if (texto.length <= maximo) return texto;
  const corte = texto.slice(0, maximo);
  const ultimoPunto = Math.max(corte.lastIndexOf('. '), corte.lastIndexOf('.\n'));
  return ultimoPunto > maximo * 0.6 ? corte.slice(0, ultimoPunto + 1) : corte;
}

// Ficha estructurada del catálogo local (la envía el frontend al elegir un hito).
function bloqueFichaCatalogo(hito) {
  if (!hito || typeof hito !== 'object') return '';

  const lineas = [];
  if (hito.nombre_oficial) lineas.push(`- Nombre oficial: ${hito.nombre_oficial}`);
  if (Array.isArray(hito.alias) && hito.alias.length) {
    lineas.push(`- Alias: ${hito.alias.slice(0, 6).join(', ')}`);
  }
  if (hito.categoria) lineas.push(`- Categoría: ${hito.categoria}`);
  if (hito.barrio) lineas.push(`- Barrio: ${hito.barrio}`);
  if (Array.isArray(hito.coordenadas) && hito.coordenadas.length === 2) {
    lineas.push(`- Coordenadas aproximadas: ${hito.coordenadas.join(', ')}`);
  }
  if (hito.fuente_oficial?.nombre) {
    lineas.push(`- Fuente de referencia: ${hito.fuente_oficial.nombre}`);
  }

  return lineas.length ? `FICHA DEL CATÁLOGO LOCAL:\n${lineas.join('\n')}` : '';
}

// Cachea el contexto compuesto. Devuelve '' si ninguna fuente respondió.
function limpiarTitular(texto) {
  return String(texto)
    .replace(/<!\[CDATA\[|\]\]>/g, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 220);
}

const FUENTES_PRENSA = [
  (consulta) =>
    `https://news.google.com/rss/search?q=${encodeURIComponent(consulta)}&hl=es&gl=ES&ceid=ES:es`,
  (consulta) =>
    `https://www.bing.com/news/search?q=${encodeURIComponent(consulta)}&format=RSS&setlang=es`,
];

// Último recurso documental: cruces, azulejos y cuadros menores no suelen tener
// artículo en Wikipedia ni ficha en IAPH. Se usan titulares y fragmentos de
// prensa, filtrando por el elemento y su ubicación para no colar otro lugar.
async function contextoNoticias(termino, ubicacion, tipo = '') {
  const consultas = [];
  const base = [termino, ubicacion, 'Sevilla'].filter(Boolean).join(' ').trim();
  if (base) consultas.push(base);
  if (tipo && ubicacion) {
    const alternativa = [ubicacion, tipo, 'Sevilla'].filter(Boolean).join(' ').trim();
    if (alternativa && !consultas.includes(alternativa)) consultas.push(alternativa);
  }
  if (!consultas.length) return '';

  const clave = `noticias:v2:${normalizarClave(consultas.join('|'))}`;
  const guardado = leerCache(clave);
  if (guardado !== null) return guardado;

  const clavesElemento = palabrasClave(termino);
  const clavesUbicacion = palabrasClave(ubicacion);
  const vistos = new Set();
  const relevantes = [];

  for (const consulta of consultas) {
    for (const construirUrl of FUENTES_PRENSA) {
      try {
        const { data } = await axios.get(construirUrl(consulta), {
          headers: { 'User-Agent': 'CronistaSevilla/1.0 (guia turistica local)' },
          timeout: 12000,
          responseType: 'text',
        });

        const xml = String(data || '');
        const items = [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].slice(0, 8);

        for (const item of items) {
          const titulo = limpiarTitular(
            (item[1].match(/<title>([\s\S]*?)<\/title>/) || [])[1] || ''
          );
          const descripcion = limpiarTitular(
            (item[1].match(/<description>([\s\S]*?)<\/description>/) || [])[1] || ''
          );
          if (!titulo) continue;

          const claveItem = normalizarClave(titulo);
          if (vistos.has(claveItem)) continue;
          vistos.add(claveItem);

          const texto = sinTildes(`${titulo} ${descripcion}`);
          const elementoOk =
            clavesElemento.length === 0 ||
            clavesElemento.some((palabra) => texto.includes(palabra));
          const ubicacionOk =
            clavesUbicacion.length === 0 ||
            clavesUbicacion.some((palabra) => texto.includes(palabra));

          if (elementoOk && ubicacionOk) relevantes.push({ titulo, descripcion });
        }
      } catch (error) {
        console.warn('[noticias] fuente falló:', error.message);
      }
    }
  }

  if (!relevantes.length) {
    console.log(`[noticias] "${consultas[0]}" sin resultados relevantes`);
    return '';
  }

  const lineas = relevantes.slice(0, 6).map(({ titulo, descripcion }) => {
    const extra =
      descripcion && normalizarClave(descripcion) !== normalizarClave(titulo)
        ? ` — ${descripcion.slice(0, 280)}`
        : '';
    return `- ${titulo}${extra}`;
  });

  const texto = `PRENSA (titulares y fragmentos recientes):\n${lineas.join('\n')}`;
  escribirCache(clave, texto);
  console.log(`[noticias] "${consultas[0]}" -> ${relevantes.length} relevantes`);
  return texto;
}

function nombreDePrensa(noticias) {
  const texto = String(noticias || '');
  const encontrado = texto.match(
    /\b(Cruz|Crucero)\s+de\s+((?:San\s+)?[A-ZÁÉÍÓÚÑ][\wáéíóúñ]+(?:\s+(?:de|del|la|el|los|las)?\s*[A-ZÁÉÍÓÚÑ][\wáéíóúñ]+)?)/
  );
  return encontrado ? `${encontrado[1]} de ${encontrado[2]}`.replace(/\s+/g, ' ').trim() : '';
}

async function obtenerContextoDocumental(termino, hito = null) {
  const ficha = bloqueFichaCatalogo(hito);
  if ((!termino || !termino.trim()) && !ficha) return '';

  const clave = `contexto:v3:${normalizarClave(termino || '')}${hito?.id ? `:${hito.id}` : ''}`;
  const guardado = leerCache(clave);
  if (guardado !== null) return guardado;

  // Una sola tanda de consultas: antes se lanzaba esta misma tanda dos veces
  // (la primera se descartaba), duplicando latencia y peticiones externas.
  let bloqueIaph = '';
  let bloqueWiki = null;
  let bloqueWikidata = '';

  if (termino && termino.trim()) {
    const alternativas = Array.isArray(hito?.alias) ? hito.alias : [];
    const [iaph, wiki, wikidata] = await Promise.allSettled([
      contextoIaph(termino),
      contextoWikipedia(termino),
      contextoWikidata(termino, alternativas),
    ]);

    bloqueIaph = iaph.status === 'fulfilled' ? iaph.value : '';
    bloqueWiki = wiki.status === 'fulfilled' ? wiki.value : null;
    bloqueWikidata = wikidata.status === 'fulfilled' ? wikidata.value : '';
  }

  let sevillapedia = '';
  if (!bloqueIaph && !bloqueWiki?.texto && !bloqueWikidata && termino?.trim()) {
    // contextoSevillapedia ya gestiona su propio disyuntor y no lanza.
    sevillapedia = await contextoSevillapedia(termino);
  }

  if (!ficha && !bloqueIaph && !bloqueWiki?.texto && !bloqueWikidata && !sevillapedia) {
    // Un vacío no se cachea: mañana la fuente puede responder. Repetir cuesta
    // 2,5 s, pero bloquear 7 días un "no hay nada" es peor.
    console.warn(`[contexto] "${termino}" sin documentación (no se cachea)`);
    return '';
  }

  const texto = recortarEnFrase(
    [
      ficha,
      bloqueWikidata || '',
      bloqueIaph ? `IAPH — Patrimonio Inmueble de Andalucía:\n${bloqueIaph}` : '',
      bloqueWiki?.texto ? `WIKIPEDIA (${bloqueWiki.titulo}):\n${bloqueWiki.texto}` : '',
      sevillapedia ? `SEVILLAPEDIA:\n${sevillapedia}` : '',
    ]
      .filter(Boolean)
      .join('\n\n'),
    CONTEXTO_MAX_CHARS
  );

  escribirCache(clave, texto);
  console.log(
    `[contexto] "${termino}" -> ${texto.length} caracteres (IAPH ${bloqueIaph ? 'sí' : 'no'}, Wikipedia ${
      bloqueWiki ? 'sí' : 'no'
    }, Wikidata ${bloqueWikidata ? 'sí' : 'no'}, Sevillapedia ${sevillapedia ? 'sí' : 'no'})`
  );
  return texto;
}

function parseJsonRespuesta(respuesta) {
  try {
    return JSON.parse(respuesta?.text ?? '');
  } catch {
    return null;
  }
}

function estadoDeError(error) {
  return Number(error?.status ?? error?.code ?? 0);
}

// Identificación en dos pasos:
//   1) lectura visual con el modelo grande y salida estructurada (nombre,
//      confianza, alternativas y rasgos);
//   2) verificación de cada candidato contra la propia foto.
// La pista del usuario ya NO se inyecta en la primera pasada: solo entra como
// candidata a verificar. Antes sesgaba al modelo y acababa dando otro lugar.
async function identificarLugarConFoto(
  data,
  mimeType,
  pista,
  presupuestoMs = PRESUPUESTO_IDENTIFICACION_MS
) {
  const arranque = Date.now();
  const restante = () => Math.max(8000, presupuestoMs - (Date.now() - arranque));

  let analisis = null;
  let fallo = 0;

  try {
    const respuesta = await generarConReintentos(
      {
        model: MODELO_VISION,
        contents: [
          { text: PROMPT_IDENTIFICACION },
          { inlineData: { data, mimeType } },
        ],
        config: {
          responseMimeType: 'application/json',
          responseSchema: ESQUEMA_IDENTIFICACION,
          temperature: 0.1,
          maxOutputTokens: 600,
          thinkingConfig: { thinkingBudget: 0 },
        },
      },
      Math.min(PRESUPUESTO_IDENTIFICACION_MS, restante()),
      PLAN_VISION,
      { tipo: 'identificacion' }
    );
    analisis = parseJsonRespuesta(respuesta);
  } catch (error) {
    fallo = estadoDeError(error) || -1;
    console.warn(`[foto] identificación falló (${fallo}):`, error?.message || error);
  }

  const vistos = new Set();
  const candidatos = [];
  const agregar = (valor) => {
    const nombre = String(valor || '')
      .trim()
      .replace(/^["'«»]+|["'«»]+$/g, '')
      .slice(0, 120);
    const clave = nombre.toLowerCase();
    if (nombre && !vistos.has(clave)) {
      vistos.add(clave);
      candidatos.push(nombre);
    }
  };

  const esSevilla = analisis?.es_sevilla === true;
  if (esSevilla) agregar(analisis?.nombre);
  if (esSevilla && Array.isArray(analisis?.alternativas)) {
    analisis.alternativas.forEach(agregar);
  }
  // La pista entra al final: solo se usará si la foto la confirma.
  agregar(pista);

  const descartados = new Set();
  const cola = [...candidatos];
  let verificaciones = 0;

  while (cola.length > 0 && verificaciones < 2) {
    const candidato = cola.shift();
    verificaciones += 1;

    try {
      const verificacion = await generarConReintentos(
        {
          model: MODELO_VISION,
          contents: [
            { text: promptVerificacion(candidato) },
            { inlineData: { data, mimeType } },
          ],
          config: {
            responseMimeType: 'application/json',
            responseSchema: ESQUEMA_VERIFICACION,
            temperature: 0,
            maxOutputTokens: 400,
            thinkingConfig: { thinkingBudget: 0 },
          },
        },
        Math.min(PRESUPUESTO_VERIFICACION_MS, restante()),
        PLAN_VISION,
        { tipo: 'verificacion' }
      );

      const resultado = parseJsonRespuesta(verificacion);
      fallo = 0;

      if (resultado?.coincide === true) {
        console.log(`[foto] identificada y verificada: "${candidato}"`);
        return {
          nombre: candidato,
          tipo: String(analisis?.tipo || '').trim(),
          ubicacion: String(analisis?.ubicacion || '').trim(),
          descripcion: String(analisis?.descripcion || '').trim(),
          textoVisible: String(analisis?.texto_visible || '').trim(),
          candidatos,
          fallo: 0,
        };
      }

      descartados.add(candidato.toLowerCase());
      console.log(
        `[foto] descartada "${candidato}"${resultado?.rasgos ? `: ${resultado.rasgos}` : ''}`
      );

      const corregido = String(resultado?.nombre_corregido || '').trim();
      if (corregido && !vistos.has(corregido.toLowerCase())) {
        vistos.add(corregido.toLowerCase());
        candidatos.push(corregido);
        cola.unshift(corregido);
      }
    } catch (error) {
      fallo = estadoDeError(error) || -1;
      console.warn(
        `[foto] verificación de "${candidato}" falló (${fallo}):`,
        error?.message || error
      );
    }
  }

  return {
    nombre: '',
    tipo: '',
    ubicacion: '',
    descripcion: '',
    textoVisible: '',
    candidatos: candidatos
      .filter((candidato) => !descartados.has(candidato.toLowerCase()))
      .slice(0, 3),
    fallo,
  };
}

app.post('/api/cronica', async (req, res) => {
  const consultaCruda = typeof req.body?.consulta === 'string' ? req.body.consulta.trim() : '';
  const pistaCruda = typeof req.body?.pista === 'string' ? req.body.pista.trim() : '';
  const imagen = typeof req.body?.imagen === 'string' ? req.body.imagen.trim() : '';

  // Ficha del catálogo local, si el usuario eligió una sugerencia. Solo se
  // aceptan los campos que se usan; el resto se ignora.
  const hitoCrudo = req.body?.hito && typeof req.body.hito === 'object' ? req.body.hito : null;
  const hito = hitoCrudo
    ? {
        id: typeof hitoCrudo.id === 'string' ? hitoCrudo.id.slice(0, 40) : undefined,
        nombre_oficial:
          typeof hitoCrudo.nombre_oficial === 'string'
            ? hitoCrudo.nombre_oficial.slice(0, 160)
            : undefined,
        alias: Array.isArray(hitoCrudo.alias)
          ? hitoCrudo.alias.filter((a) => typeof a === 'string').slice(0, 8).map((a) => a.slice(0, 80))
          : [],
        categoria:
          typeof hitoCrudo.categoria === 'string' ? hitoCrudo.categoria.slice(0, 60) : undefined,
        barrio: typeof hitoCrudo.barrio === 'string' ? hitoCrudo.barrio.slice(0, 80) : undefined,
        coordenadas:
          Array.isArray(hitoCrudo.coordenadas) &&
          hitoCrudo.coordenadas.length === 2 &&
          hitoCrudo.coordenadas.every((n) => Number.isFinite(n))
            ? hitoCrudo.coordenadas
            : undefined,
        fuente_oficial:
          hitoCrudo.fuente_oficial && typeof hitoCrudo.fuente_oficial.nombre === 'string'
            ? { nombre: hitoCrudo.fuente_oficial.nombre.slice(0, 120) }
            : undefined,
      }
    : null;

  // Con foto, `consulta` no es el tema: puede venir solo la pista. El texto del
  // buscador se envía como `pista` y NUNCA se mezcla con un tema anterior.
  const consulta = consultaCruda;

  if (!consulta && !imagen) {
    return res.status(400).json({ error: 'Falta el campo "consulta" o una imagen.' });
  }
  if (consulta.length > 120) {
    return res.status(400).json({ error: 'La consulta es demasiado larga (máximo 120 caracteres).' });
  }
  if (pistaCruda.length > 160) {
    return res.status(400).json({ error: 'La pista es demasiado larga (máximo 160 caracteres).' });
  }

  if (!ai) {
    return res.status(503).json({
      error: 'GEMINI_API_KEY no configurada. Rellena server/.env y reinicia el servidor.',
    });
  }

  // Sólo se cachea texto por su nombre; para las fotos la clave se resuelve
  // después, cuando la identificación devuelve el lugar.
  // v2 incluye 'arquitectura'; las fichas viejas de 5 claves no se sirven.
  let claveCache = imagen ? null : `cronica:v4:${normalizarClave(consulta)}`;
  if (claveCache) {
    const guardada = leerCache(claveCache);
    if (esFichaValida(guardada)) {
      console.log('[cache] HIT', claveCache);
      res.set('X-Cache', 'HIT');
      return res.json(guardada);
    }
    console.log('[cache] MISS', claveCache);
    res.set('X-Cache', 'MISS');
  }

  // Gemini quiere el base64 DESNUDO, sin el prefijo "data:image/jpeg;base64,".
  // Con el prefijo, la API responde 400 "invalid image data".
  let lugar = consulta;
  let contexto = '';
  let nombreDocumentado = '';
  let partes = [];

  // Reloj único de la ruta de foto: si la identificación o el contexto se
  // alargan, la ficha recibe menos presupuesto para no pasar de LIMITE_FOTO_MS.
  const inicioFoto = Date.now();
  const restanteFoto = () => Math.max(8000, LIMITE_FOTO_MS - (Date.now() - inicioFoto));

  if (imagen) {
    if (imagen.length > IMAGEN_MAX_BASE64) {
      return res.status(413).json({ error: 'La imagen es demasiado grande (máximo ~5 MB).' });
    }

    const coincidencia = imagen.match(/^data:(image\/[a-z0-9.+-]+);base64,(.+)$/i);
    const mimeType = coincidencia ? coincidencia[1].toLowerCase() : 'image/jpeg';
    const data = coincidencia ? coincidencia[2] : imagen;

    if (/^data:/i.test(imagen) && !coincidencia) {
      return res.status(400).json({ error: 'Formato de imagen no válido (se espera image/jpeg base64).' });
    }

    if (!mimeType.startsWith('image/')) {
      return res.status(400).json({ error: 'El campo "imagen" debe ser una imagen.' });
    }

    // Primera pasada: identificar el lugar u objeto con la foto y verificar que
    // realmente coincide. Después se busca documentación de ese lugar y de su
    // ubicación (una cruz dentro de una plaza, un azulejo dentro de un edificio).
    // La huella de la imagen evita repetir identificación y verificación si el
    // usuario reintenta la misma foto tras un fallo.
    const huella = createHash('sha256').update(data).digest('hex');
    // La pista forma parte de la clave: si una identificación previa fue
    // errónea, reintentar con una pista no reutiliza el resultado antiguo.
    const claveFoto = `foto:v4:${huella}${
      pistaCruda ? `:${normalizarClave(pistaCruda)}` : ''
    }`;
    let fichaFoto = leerCache(claveFoto);
    if (fichaFoto && typeof fichaFoto === 'string') fichaFoto = { nombre: fichaFoto };

    if (fichaFoto?.nombre) {
      console.log(`[cache] HIT identificación de foto: "${fichaFoto.nombre}"`);
    } else {
      const resultado = await identificarLugarConFoto(
        data,
        mimeType,
        pistaCruda,
        restanteFoto()
      );

      if (!resultado.nombre) {
        if (resultado.fallo === 429) {
          res.set('Retry-After', '5');
          return res.status(429).json({
            error: 'El Cronista está ocupado, espera unos segundos.',
            motivo: 'cuota',
          });
        }
        if (resultado.fallo) {
          res.set('Retry-After', '8');
          return res.status(503).json({
            error: 'El Cronista está ocupado, espera unos segundos.',
            motivo: 'saturado',
          });
        }
        return res.status(422).json({
          error:
            'No he podido identificar el lugar de la foto con seguridad. Prueba con otra imagen o escribe una pista con el nombre del monumento.',
          motivo: 'no_identificado',
          candidatos: resultado.candidatos,
        });
      }

      fichaFoto = {
        nombre: resultado.nombre,
        tipo: resultado.tipo,
        ubicacion: resultado.ubicacion,
        descripcion: resultado.descripcion,
        textoVisible: resultado.textoVisible,
      };
      escribirCache(claveFoto, fichaFoto);
    }

    const tipoFoto = String(fichaFoto.tipo || '').trim();
    const ubicacionFoto = String(fichaFoto.ubicacion || '').trim();
    const descripcionFoto = String(fichaFoto.descripcion || '').trim();
    const textoVisible = String(fichaFoto.textoVisible || '').trim();
    lugar = fichaFoto.nombre;

    // Si la ficha de ese lugar ya está cacheada (por una búsqueda de texto o una
    // foto anterior), se sirve sin gastar otra llamada a Gemini.
    if (lugar) {
      const claveTexto = `cronica:v4:${normalizarClave(lugar)}`;
      const guardada = leerCache(claveTexto);
      if (guardada && esFichaValida(guardada)) {
        console.log('[cache] HIT foto -> texto', claveTexto);
        res.set('X-Cache', 'HIT-FOTO');
        return res.json(guardada);
      }
      claveCache = claveTexto;
    }

    // Documentación del elemento y, si procede, del lugar que lo acoge: una cruz
    // dentro de una plaza o un azulejo dentro de un edificio suelen tener más
    // información por el entorno que por su propio nombre.
    const [contextoLugar, contextoUbicacion, noticias] = await Promise.all([
      obtenerContextoDocumental(lugar),
      ubicacionFoto && normalizarClave(ubicacionFoto) !== normalizarClave(lugar)
        ? obtenerContextoDocumental(ubicacionFoto)
        : Promise.resolve(''),
      contextoNoticias(lugar, ubicacionFoto, tipoFoto),
    ]);
    contexto = [contextoLugar, contextoUbicacion].filter(Boolean).join('\n\n');

    // La prensa solo se añade si la documentación estructurada no habla del
    // elemento concreto: para la cruz de Santa Marta, Wikipedia devuelve el
    // barrio de Santa Cruz, que no menciona ni la plaza ni la cruz.
    const cubreElemento = contexto.length >= 800 && contextoMenciona(contexto, lugar);

    // La prensa solo se usa si la documentación estructurada no habla del
    // elemento concreto, y su titular suele dar el nombre propio documentado
    // ("Crucero de San Lázaro"), que la ficha debe adoptar.
    const nombrePrensa = cubreElemento ? '' : nombreDePrensa(noticias);
    nombreDocumentado = nombrePrensa;

    const lineasFoto = [`Lugar identificado en la fotografía: ${lugar}`];
    if (tipoFoto) lineasFoto.push(`Tipo: ${tipoFoto}`);
    if (ubicacionFoto) lineasFoto.push(`Ubicación: ${ubicacionFoto}`);
    if (descripcionFoto) lineasFoto.push(`Descripción visual: ${descripcionFoto}`);
    if (textoVisible) lineasFoto.push(`Texto visible en la foto: ${textoVisible}`);
    if (pistaCruda) lineasFoto.push(`Pista del usuario: ${pistaCruda}`);
    if (nombrePrensa) lineasFoto.push(`Nombre documentado en prensa: ${nombrePrensa}`);
    const encabezado = lineasFoto.join('\n');

    // La prensa va delante de la documentación: es corta, concreta y evita que
    // un artículo genérico del barrio entierre el nombre real del elemento.
    const bloques = [];
    if (!cubreElemento && noticias) bloques.push(noticias);
    if (contexto) {
      bloques.push(`DOCUMENTACIÓN DE REFERENCIA (IAPH / WIKIPEDIA / SEVILLAPEDIA):\n${contexto}`);
    }
    if (nombrePrensa) {
      bloques.push(
        `NOMBRE DOCUMENTADO EN PRENSA: ${nombrePrensa}. Si difiere del nombre descriptivo, usa este nombre en 'nombre' y en 'historia' y no atribuyas el elemento a otra institución.`
      );
    }

    const textoFicha = `${encabezado}\n\n${bloques.join(
      '\n\n'
    )}\n\nRedacta la ficha de ese lugar u objeto apoyándote en la documentación, la prensa y la descripción visual. No rechaces la ficha por falta de documentación.`;

    // La identificación ya está verificada: la ficha se redacta solo con texto.
    partes = [{ text: textoFicha }];
  } else {
    contexto = await obtenerContextoDocumental(consulta, hito);
    partes = [
      {
        text: contexto
          ? `Lugar consultado: ${consulta}\n\nDOCUMENTACIÓN DE REFERENCIA (IAPH / WIKIPEDIA / SEVILLAPEDIA):\n${contexto}\n\nUsa esta documentación como base prioritaria de la ficha.`
          : `Lugar consultado: ${consulta}`,
      },
    ];
  }

  const peticion = {
    model: MODELO,
    contents: partes,
    config: {
      systemInstruction: SYSTEM_PROMPT,
      responseMimeType: 'application/json',
      responseSchema: ESQUEMA,
      temperature: 0.25,
      maxOutputTokens: Number(process.env.MAX_OUTPUT_TOKENS) || 6500,
    },
  };

  const truncada = (respuesta) =>
    respuesta?.candidates?.[0]?.finishReason === FinishReason.MAX_TOKENS;

  try {
    let respuesta = await generarFicha(
      peticion,
      claveCache,
      imagen ? Math.min(PRESUPUESTO_FICHA_FOTO_MS, restanteFoto()) : undefined
    );

    // Si el JSON se queda sin tokens, un segundo intento pidiendo síntesis.
    // Antes se devolvía 502 a la primera; ahora se intenta cerrar la ficha.
    if (truncada(respuesta)) {
      console.warn('[cronista] MAX_TOKENS: reintento con síntesis');
      const sintetizar = {
        ...peticion,
        contents: [
          ...partes,
          {
            text: 'La respuesta anterior se cortó por longitud. Redacta la ficha completa en un único JSON cerrado, sintetizando ligeramente si hace falta, pero conserva fechas, autores, hechos y fuentes verificadas.',
          },
        ],
      };
      respuesta = await generarFicha(
        sintetizar,
        claveCache ? `${claveCache}:sintesis` : null,
        imagen ? Math.min(PRESUPUESTO_SINTESIS_FOTO_MS, restanteFoto()) : undefined
      );
    }

    if (truncada(respuesta)) {
      console.warn('[cronista] respuesta truncada por MAX_TOKENS tras el reintento');
      return res.status(502).json({
        error: 'La crónica es demasiado extensa, por favor intenta con menos detalle',
      });
    }

    let cronica;
    try {
      cronica = JSON.parse(respuesta.text ?? '');
    } catch {
      console.warn('[cronista] JSON incompleto o invalido');
      return res.status(502).json({
        error: 'La crónica es demasiado extensa, por favor intenta con menos detalle',
      });
    }

    const faltan = CLAVES.filter(
      (clave) => typeof cronica[clave] !== 'string' || cronica[clave].trim() === ''
    );
    if (faltan.length > 0) {
      return res.status(502).json({ error: `Respuesta incompleta del modelo: ${faltan.join(', ')}` });
    }

    // El frontend espera exactamente las seis claves: se descartan extras
    // aunque el proveedor (Gemini o DeepSeek) añada alguna de más.
    const ficha = {};
    for (const clave of CLAVES) ficha[clave] = cronica[clave];
    cronica = ficha;

    // El nombre documentado en prensa manda sobre el descriptivo de la foto.
    if (nombreDocumentado) cronica.nombre = nombreDocumentado;

    // El nombre es el título de la ficha: nunca puede ser una frase de rechazo.
    if (FRASE_RECHAZO.test(cronica.nombre) || !cronica.nombre.trim()) {
      cronica.nombre = (lugar || consulta || 'Lugar de Sevilla').trim();
    }

    // De vez en cuando el modelo devuelve entidades HTML ("despu&eacute;s").
    // En pantalla se leerían tal cual, así que se decodifican antes de guardar.
    for (const clave of CLAVES) {
      cronica[clave] = decodificarEntidades(cronica[clave]);
    }

    if (claveCache && !FRASE_RECHAZO.test(`${cronica.nombre} ${cronica.historia}`)) {
      escribirCache(claveCache, cronica);
    }

    res.json(cronica);
  } catch (error) {
    // El SDK propaga el status HTTP de Gemini; interesa distinguir cuota.
    const estado = Number(error?.status ?? error?.code ?? 0);
    console.error('[cronista] error', estado || '?', error?.message || error);

    // 429 = cuota/ritmo; 503, 504, 4/20 (timeout) = Gemini sin capacidad. El
    // usuario debe esperar en ambos casos, pero el status correcto permite a un
    // proxy o al navegador reintentar con sentido (Retry-After).
    const esTimeout =
      estado === 4 ||
      estado === 20 ||
      (estado === 0 && /timeout|abort|deadline/i.test(String(error?.message || error?.name || '')));

    // Presupuesto de DeepSeek agotado o cuenta sin saldo: aviso claro y sin
    // romper el servidor; Gemini sigue disponible.
    if (error?.code === 'DEEPSEEK_PRESUPUESTO' || error?.motivo === 'deepseek_presupuesto') {
      const presupuesto = error?.presupuesto || estadoPresupuestoDeepSeek();
      const mensaje =
        presupuesto.motivo === 'sin_saldo'
          ? 'La cuenta de DeepSeek no tiene saldo suficiente. Hasta que recargues, solo se usará Gemini.'
          : `El respaldo de pago ha alcanzado el límite diario de ${presupuesto.maxEurDia} EUR (gastado hoy: ${presupuesto.gastadoEurHoy} EUR). Se reinicia a medianoche (${presupuesto.zonaHoraria || 'Europe/Madrid'}); mientras tanto solo se usará Gemini.`;
      res.set('Retry-After', '60');
      return res.status(402).json({
        error: mensaje,
        motivo: 'deepseek_presupuesto',
        presupuesto,
      });
    }

    // DeepSeek tampoco responde (red, 429 o 5xx): mensaje conjunto.
    if (error?.motivo === 'respaldo') {
      const status = estado === 429 ? 429 : 503;
      res.set('Retry-After', '10');
      return res.status(status).json({
        error: 'Gemini y el respaldo de pago no responden ahora mismo. Inténtalo en unos minutos.',
        motivo: 'respaldo',
      });
    }

    if (estado === 429) {
      res.set('Retry-After', '5');
      return res.status(429).json({
        error: 'El Cronista está ocupado, espera unos segundos.',
        motivo: 'cuota',
      });
    }

    if (estado === 503 || estado === 504 || esTimeout) {
      res.set('Retry-After', '8');
      return res.status(503).json({
        error: 'El Cronista está ocupado, espera unos segundos.',
        motivo: 'saturado',
      });
    }

    res.status(502).json({ error: 'El Cronista no ha podido responder. Inténtalo de nuevo.' });
  }
});

// ---------------------------------------------------------------------------
// Fase 7 — planificador de rutas: OpenRouteService + Overpass
// ---------------------------------------------------------------------------

const ORS_KEY = (process.env.ORS_API_KEY || '').trim();
const ORS_PERFIL = SERVICIOS.ors.perfil;
const ORS_URL = SERVICIOS.ors.base;
const OVERPASS_ESPEJOS = SERVICIOS.overpass.espejos;
const OVERPASS_UA = SERVICIOS.overpass.userAgent;
const OVERPASS_TIMEOUT_MS = SERVICIOS.overpass.timeoutMs;
const WIKI_API = SERVICIOS.wikipedia.url;
const RADIO_POI_M = 1000;
const DESVIO_MAX_M = 1000;
const MAX_CANDIDATOS = 10;

const orsListo = () => Boolean(ORS_KEY && ORS_KEY !== PLACEHOLDER);

// ---------------------------------------------------------------------------
// Clasificación de errores de ORS: cada código significa una cosa distinta y
// el usuario (y el log) deben saber cuál. Un 403 con "Quota exceeded" es cuota,
// no credenciales: por eso se mira también el cuerpo.
// ---------------------------------------------------------------------------
function clasificarErrorOrs(error) {
  const estado = Number(error?.response?.status || 0);
  // ORS puede devolver {"error": {"code": 2010, "message": "..."}}: sin
  // desempaquetarlo, el log sale como "[object Object]" y se pierde el motivo.
  const bruto = error?.response?.data?.error ?? error?.response?.data?.message ?? '';
  const detalle =
    typeof bruto === 'string' ? bruto : String(bruto?.message || JSON.stringify(bruto || ''));
  const codigoOrs = Number(bruto?.code || 0);
  const cuerpo = detalle.toLowerCase();
  const sinRespuesta = !error?.response;

  if (estado === 410) {
    return {
      tipo: 'endpoint',
      estado,
      log: `endpoint retirado (${estado}) ${detalle}`,
      cliente:
        'El proveedor de rutas ha cambiado su API (URL o versión). Revisa la configuración del servidor.',
    };
  }
  if (estado === 404) {
    // 2010/2009: ORS no encuentra un punto practicable cerca de una coordenada
    // (un POI dentro de un recinto o en el río). Eso no es una API rota.
    const puntoSinRuta =
      [2009, 2010, 2011, 2012, 2013].includes(codigoOrs) ||
      /routable|route between|no route|point/i.test(detalle);

    if (puntoSinRuta) {
      return {
        tipo: 'ruta_imposible',
        estado,
        log: `punto sin camino practicable (${codigoOrs || estado}) ${detalle}`,
        cliente: 'No hay un camino practicable hasta uno de los puntos de la ruta.',
      };
    }

    return {
      tipo: 'endpoint',
      estado,
      log: `endpoint no encontrado (${estado}) ${detalle}`,
      cliente:
        'El proveedor de rutas ha cambiado su API (URL o versión). Revisa la configuración del servidor.',
    };
  }
  if (estado === 429 || cuerpo.includes('quota') || cuerpo.includes('rate limit')) {
    return {
      tipo: 'cuota',
      estado,
      log: `cuota o límite de peticiones (${estado}) ${detalle}`,
      cliente:
        'El servicio de rutas ha agotado su cuota por hoy. Inténtalo de nuevo más tarde o usa una ruta ya calculada.',
    };
  }
  if (estado === 401 || estado === 403) {
    return {
      tipo: 'credenciales',
      estado,
      log: `clave sin permisos (${estado}) ${detalle}`,
      cliente: 'La clave del servicio de rutas no es válida o no tiene permisos.',
    };
  }
  if (estado >= 500 || sinRespuesta) {
    return {
      tipo: 'temporal',
      estado,
      log: `fallo temporal (${estado || 'sin respuesta'}) ${error?.message || ''}`,
      cliente: 'El servicio de rutas no responde ahora mismo. Inténtalo en unos minutos.',
    };
  }
  return {
    tipo: 'desconocido',
    estado,
    log: `error no clasificado (${estado || '?'}) ${detalle || error?.message || ''}`,
    cliente: 'No he podido trazar la ruta en este momento. Inténtalo de nuevo.',
  };
}

const haversine = (a, b) => {
  const R = 6371000;
  const rad = (grados) => (grados * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat);
  const dLon = rad(b.lon - a.lon);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
};

async function rutaOrs(puntos) {
  const { data } = await axios.post(
    `${ORS_URL}/${ORS_PERFIL}/geojson`,
    { coordinates: puntos.map((p) => [p.lon, p.lat]) },
    {
      headers: { Authorization: ORS_KEY, 'Content-Type': 'application/json' },
      timeout: SERVICIOS.ors.timeoutMs,
    }
  );

  const feature = data?.features?.[0];
  if (!feature) throw new Error('ORS devolvió una respuesta sin geometría');

  return {
    distancia: feature.properties.summary.distance,
    duracion: feature.properties.summary.duration,
    geometria: feature.geometry.coordinates,
  };
}

// La geometría puede traer miles de puntos; con 8 muestras el `around` de
// Overpass cubre la ruta sin generar una consulta gigante.
function muestrear(geometria, maximo = 20) {
  if (geometria.length <= maximo) return geometria.map(([lon, lat]) => ({ lat, lon }));

  const paso = (geometria.length - 1) / (maximo - 1);
  return Array.from({ length: maximo }, (_, i) => {
    const [lon, lat] = geometria[Math.round(i * paso)];
    return { lat, lon };
  });
}

// ---------------------------------------------------------------------------
// Disyuntor de Overpass: cuando está saturado (502) o no responde (timeout),
// reintentarlo en cada ruta cuesta 24 s tirados (dos espejos × 12 s). Durante
// 10 minutos se salta y se va directo al respaldo.
// ---------------------------------------------------------------------------
const OVERPASS_COOLDOWN_MS = 10 * 60 * 1000;
let overpassCaidoHasta = 0;

const falloTransitorio = (error) => !error?.response || error.response.status >= 500;

function overpassDisponible() {
  if (Date.now() < overpassCaidoHasta) {
    const quedan = Math.ceil((overpassCaidoHasta - Date.now()) / 1000);
    console.warn(`[overpass] disyuntor abierto: quedan ${quedan} s, se omite la consulta`);
    return false;
  }

  if (overpassCaidoHasta !== 0) {
    console.log('[overpass] disyuntor cerrado: Overpass vuelve a ser elegible');
    overpassCaidoHasta = 0;
  }

  return true;
}

function abrirDisyuntor(detalle) {
  overpassCaidoHasta = Date.now() + OVERPASS_COOLDOWN_MS;
  const hora = new Date(overpassCaidoHasta).toLocaleTimeString('es-ES');
  console.warn(
    `[overpass] disyuntor CERRADO durante 10 min por fallo transitorio (${detalle}); reelegible a las ${hora}`
  );
}

async function consultarOverpass(consulta) {
  let ultimoError = null;

  for (const url of OVERPASS_ESPEJOS) {
    try {
      const { data } = await axios.post(
        url,
        new URLSearchParams({ data: consulta }).toString(),
        {
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            'User-Agent': OVERPASS_UA,
          },
          timeout: OVERPASS_TIMEOUT_MS,
        }
      );
      return data;
    } catch (error) {
      ultimoError = error;
      console.warn(
        '[ruta] Overpass falló en',
        url,
        '-',
        error?.response?.status || error.message
      );
    }
  }

  // Si todos los espejos fallan por timeout, red o 5xx, no insistas en la
  // siguiente ruta: son 24 s perdidos por petición.
  if (falloTransitorio(ultimoError)) {
    abrirDisyuntor(ultimoError?.response?.status || ultimoError?.code || ultimoError?.message);
  }

  throw ultimoError || new Error('Overpass no disponible');
}

// Plan B cuando Overpass está saturado (pasa a diario): los artículos de
// Wikipedia geolocalizados SON los monumentos que interesan a un turista.
async function poisWikipedia(muestra) {
  // Puntos REPARTIDOS a lo largo de la ruta. Con slice(0, 4) se consultaban
  // solo los cuatro primeros (todos junto al origen) y la lista salía coja.
  const total = Math.min(5, muestra.length);
  const puntos = Array.from({ length: total }, (_, i) =>
    muestra[Math.round((i * (muestra.length - 1)) / Math.max(1, total - 1))]
  );
  const vistos = new Set();
  const salida = [];

  for (const punto of puntos) {
    const { data } = await axios.get(WIKI_API, {
      params: {
        action: 'query',
        list: 'geosearch',
        gscoord: `${punto.lat}|${punto.lon}`,
        gsradius: RADIO_POI_M,
        gslimit: 30,
        format: 'json',
      },
      headers: { 'User-Agent': OVERPASS_UA },
      timeout: SERVICIOS.wikipedia.timeoutMs,
    });

    for (const lugar of data?.query?.geosearch || []) {
      if (vistos.has(lugar.title)) continue;
      vistos.add(lugar.title);
      salida.push({
        nombre: lugar.title.replace(/\s*\((Sevilla|España)\)$/i, ''),
        tipo: 'wiki',
        categoria: 'articulo',
        lat: lugar.lat,
        lon: lugar.lon,
      });
    }
  }

  return salida;
}

async function poisCerca(muestra) {
  const coordenadas = muestra.map((p) => `${p.lat.toFixed(5)},${p.lon.toFixed(5)}`).join(',');
  const filtros = ['tourism', 'historic', 'amenity', 'place']
    .map(
      (clave) =>
        `node["${clave}"](around:${RADIO_POI_M},${coordenadas});` +
        `way["${clave}"](around:${RADIO_POI_M},${coordenadas});`
    )
    .join('');
  const consulta = `[out:json][timeout:60];(${filtros});out center tags 60;`;

  const data = await consultarOverpass(consulta);

  const vistos = new Set();
  return (data?.elements || [])
    .map((elemento) => {
      const lat = elemento.lat ?? elemento.center?.lat;
      const lon = elemento.lon ?? elemento.center?.lon;
      const nombre = elemento.tags?.name;
      if (!nombre || !lat || !lon) return null;

      const clave = `${nombre}|${lat.toFixed(4)}|${lon.toFixed(4)}`;
      if (vistos.has(clave)) return null;
      vistos.add(clave);

      const tipo = elemento.tags.tourism
        ? 'tourism'
        : elemento.tags.historic
          ? 'historic'
          : elemento.tags.amenity
            ? 'amenity'
            : 'place';

      return { nombre, tipo, lat, lon, categoria: elemento.tags[tipo] };
    })
    .filter(Boolean);
}

// ---------------------------------------------------------------------------
// Paradas patrimoniales desde el WFS del IAPH (fuente principal). Devolver
// fichas oficiales de bienes protegidos es más rápido (≈0,4 s) y más fiable
// que Overpass, que hoy se cae a diario.
// ---------------------------------------------------------------------------

// Figuras de conjunto y ruido de catálogo que no son una parada útil.
const IAPH_EXCLUIR = [
  /^centro histórico/i,
  /^conjunto histórico/i,
  /^casa en /i,
  /^edificio de viviendas/i,
  /^viviendas para/i,
];

function bboxIaph(muestra, margen = 0.008) {
  const lats = muestra.map((p) => p.lat);
  const lons = muestra.map((p) => p.lon);
  const numeros = [
    Math.min(...lons) - margen,
    Math.min(...lats) - margen,
    Math.max(...lons) + margen,
    Math.max(...lats) + margen,
  ].map((n) => n.toFixed(3));

  return {
    // WFS 2.0 con EPSG:4326 espera lon,lat; con lat,lon devuelve 0 sin error.
    consulta: `${numeros.join(',')},EPSG:4326`,
    clave: numeros.join(','),
  };
}

async function featuresIaph(bbox) {
  const claveCache = `iaph:${bbox.clave}`;
  const guardado = leerCache(claveCache);
  if (guardado) return guardado;

  const { data } = await axios.get(SERVICIOS.iaph.url, {
    params: {
      service: 'WFS',
      version: '2.0.0',
      request: 'GetFeature',
      typeNames: 'localizador:localizador',
      srsName: 'EPSG:4326',
      outputFormat: 'application/json',
      count: 1000,
      bbox: bbox.consulta,
    },
    headers: { 'User-Agent': OVERPASS_UA, Accept: 'application/json' },
    timeout: SERVICIOS.iaph.timeoutMs,
  });

  const lista = (data?.features || [])
    .map((f) => {
      const [lon, lat] = f.geometry?.coordinates || [];
      const p = f.properties || {};
      if (!p.DENOMINACI || !Number.isFinite(lat) || !Number.isFinite(lon)) return null;
      return {
        nombre: String(p.DENOMINACI).trim(),
        protegido: p.PROTEGIDO,
        piId: p.PI_ID,
        lat,
        lon,
      };
    })
    .filter(Boolean);

  // Misma caducidad que el resto de la caché (7 días), por bbox redondeado.
  escribirCache(claveCache, lista);
  return lista;
}

async function poisIaph(muestra) {
  const bbox = bboxIaph(muestra);
  const features = await featuresIaph(bbox);

  const vistos = new Set();

  return features
    .filter((f) => f.protegido === 'SI' && !IAPH_EXCLUIR.some((re) => re.test(f.nombre)))
    .map((f) => ({
      ...f,
      distancia: Math.min(...muestra.map((punto) => haversine(punto, f))),
    }))
    .filter((f) => f.distancia <= SERVICIOS.iaph.radioEjeM)
    .sort((a, b) => a.distancia - b.distancia)
    .filter((f) => {
      const clave = f.nombre.toLowerCase();
      if (vistos.has(clave)) return false;
      vistos.add(clave);
      return true;
    })
    .map((f) => ({
      nombre: f.nombre,
      tipo: 'historic',
      categoria: 'bien protegido',
      lat: f.lat,
      lon: f.lon,
      piId: f.piId,
    }));
}

app.post('/api/ruta', async (req, res) => {
  const { origen, destino } = req.body || {};
  const nombreOrigen =
    typeof req.body?.nombreOrigen === 'string' ? req.body.nombreOrigen.trim().slice(0, 80) : '';
  const nombreDestino =
    typeof req.body?.nombreDestino === 'string' ? req.body.nombreDestino.trim().slice(0, 80) : '';
  const valido = (p) =>
    p &&
    Number.isFinite(p.lat) &&
    Number.isFinite(p.lon) &&
    Math.abs(p.lat) <= 90 &&
    Math.abs(p.lon) <= 180;

  if (!valido(origen) || !valido(destino)) {
    return res
      .status(400)
      .json({ error: 'Necesito origen y destino con lat y lon numéricos.' });
  }
  if (!orsListo()) {
    return res.status(503).json({
      error: 'ORS_API_KEY no configurada. Rellena server/.env y reinicia el servidor.',
    });
  }

  // La clave incluye el perfil: una ruta a pie no es la misma que en coche.
  const claveRuta =
    `ruta:${ORS_PERFIL}:` +
    `${origen.lat.toFixed(5)},${origen.lon.toFixed(5)}-` +
    `${destino.lat.toFixed(5)},${destino.lon.toFixed(5)}`;

  const rutaGuardada = leerCache(claveRuta);
  if (rutaGuardada) {
    console.log('[cache] HIT', claveRuta);
    res.set('X-Cache', 'HIT');
    return res.json(rutaGuardada);
  }
  console.log('[cache] MISS', claveRuta);
  res.set('X-Cache', 'MISS');

  // Antes de gastar cuota: ¿hay una ruta muy parecida ya calculada?
  const cercana = buscarRutaEnCache(origen, destino);
  if (cercana) {
    console.log('[cache] HIT cercano (<=150 m)', claveRuta);
    const cuerpo = { ...cercana, fuente: 'cache_cercana' };
    res.set('X-Cache', 'HIT-CERCANA');
    escribirCache(claveRuta, cuerpo);
    return res.json(cuerpo);
  }

  const arranque = Date.now();

  try {
    // Paso A: ruta base origen -> destino
    const base = await rutaOrs([origen, destino]);
    const msBase = Date.now() - arranque;

    // Paso B: paradas patrimoniales. IAPH primero; si no hay suficientes,
    // Overpass (con disyuntor) y, como último recurso, Wikipedia.
    const marcaPois = Date.now();
    const muestra = muestrear(base.geometria);

    let crudos = [];
    let fuente = 'iaph';

    try {
      crudos = await poisIaph(muestra);
    } catch (error) {
      console.warn('[ruta] IAPH no respondió:', error.message);
      crudos = [];
    }

    if (crudos.length < 3) {
      let respaldo = [];
      let fuenteRespaldo = null;

      if (overpassDisponible()) {
        try {
          respaldo = await poisCerca(muestra);
          fuenteRespaldo = 'overpass';
        } catch (error) {
          console.warn('[ruta] Overpass no disponible:', error.message);
        }
      }

      if (respaldo.length === 0) {
        try {
          respaldo = await poisWikipedia(muestra);
          fuenteRespaldo = 'wikipedia';
        } catch (error) {
          console.warn('[ruta] Wikipedia también falló:', error.message);
        }
      }

      if (respaldo.length > 0) {
        crudos = respaldo;
        fuente = fuenteRespaldo;
      } else if (crudos.length === 0) {
        fuente = 'ninguna';
      }
    }
    const msPois = Date.now() - marcaPois;

    const conDistancia = crudos
      .map((poi) => {
        let mejor = Infinity;
        let tramo = 0;
        muestra.forEach((punto, indice) => {
          const distancia = haversine(punto, poi);
          if (distancia < mejor) {
            mejor = distancia;
            tramo = indice;
          }
        });
        return { ...poi, distanciaRuta: mejor, tramo };
      })
      .filter((poi) => poi.distanciaRuta <= RADIO_POI_M);

    // Reparto por tramos de la ruta. Sin esto, los 10 huecos se los comen los
    // POIs del primer punto (el centro histórico es el más denso) y la lista
    // sale coja: todo junto al origen y nada al final.
    const porTramo = new Map();
    for (const poi of conDistancia) {
      if (!porTramo.has(poi.tramo)) porTramo.set(poi.tramo, []);
      porTramo.get(poi.tramo).push(poi);
    }
    for (const lista of porTramo.values()) {
      lista.sort((a, b) => a.distanciaRuta - b.distanciaRuta);
    }

    const candidatos = [];
    const tramos = [...porTramo.keys()].sort((a, b) => a - b);
    while (candidatos.length < MAX_CANDIDATOS) {
      let colocado = false;
      for (const tramo of tramos) {
        const lista = porTramo.get(tramo);
        if (lista.length === 0) continue;
        candidatos.push(lista.shift());
        colocado = true;
        if (candidatos.length >= MAX_CANDIDATOS) break;
      }
      if (!colocado) break;
    }

    // Paso C: desvío real origen -> POI -> destino
    const marcaDesvios = Date.now();
    const aceptados = [];
    let avisoRuta = null;

    for (const poi of candidatos) {
      try {
        const conDesvio = await rutaOrs([
          origen,
          { lat: poi.lat, lon: poi.lon },
          destino,
        ]);
        const desvio = conDesvio.distancia - base.distancia;

        if (desvio <= DESVIO_MAX_M) {
          aceptados.push({
            nombre: poi.nombre,
            tipo: poi.tipo,
            categoria: poi.categoria,
            coordenadas: { lat: poi.lat, lon: poi.lon },
            // ORS a veces devuelve un desvío negativo de pocos metros (redondeo
            // de la geometría): se recorta a 0 para no mostrar "+-5 m".
            desvio: Math.max(0, Math.round(desvio)),
          });
        }
      } catch (error) {
        const clasificado = clasificarErrorOrs(error);

        // Cuota, credenciales o endpoint roto: el resto de llamadas fallará
        // igual. Se corta y se devuelve lo que haya, con el aviso explícito.
        if (['cuota', 'credenciales', 'endpoint'].includes(clasificado.tipo)) {
          avisoRuta = clasificado.tipo;
          console.warn('[ruta] corto los desvíos por', clasificado.log);
          break;
        }

        console.warn('[ruta] POI descartado:', poi.nombre, '-', clasificado.log);
      }
    }
    const msDesvios = Date.now() - marcaDesvios;

    // Origen y destino son paradas fijas; los POIs se ordenan por distancia
    // en línea recta al origen, así la lista avanza con el paseo.
    const fijosInicio = {
      nombre: nombreOrigen || 'Origen',
      tipo: 'origen',
      categoria: 'punto de salida',
      coordenadas: { lat: origen.lat, lon: origen.lon },
      desvio: 0,
      distanciaOrigen: 0,
    };

    const fijoFinal = {
      nombre: nombreDestino || 'Destino',
      tipo: 'destino',
      categoria: 'meta',
      coordenadas: { lat: destino.lat, lon: destino.lon },
      desvio: 0,
      distanciaOrigen: Math.round(haversine(origen, destino)),
    };

    const ordenados = aceptados
      .filter((poi) => {
        // Un POI con el mismo nombre que un extremo es la propia parada de
        // salida/llegada: repetirla en la lista queda mal y no aporta.
        const nombrePoi = normalizarClave(poi.nombre);
        if (nombrePoi === normalizarClave(nombreOrigen || '')) return false;
        if (nombrePoi === normalizarClave(nombreDestino || '')) return false;

        return haversine(poi.coordenadas, origen) > 60 && haversine(poi.coordenadas, destino) > 60;
      })
      .sort(
        (a, b) => haversine(origen, a.coordenadas) - haversine(origen, b.coordenadas)
      )
      .map((poi) => ({
        ...poi,
        distanciaOrigen: Math.round(haversine(origen, poi.coordenadas)),
      }));

    const cuerpo = {
      rutaBase: {
        perfil: ORS_PERFIL,
        distancia: Math.round(base.distancia),
        duracion: Math.round(base.duracion),
        geometria: base.geometria,
      },
      fuente,
      pois: [fijosInicio, ...ordenados, fijoFinal],
    };

    if (avisoRuta) cuerpo.aviso = avisoRuta;

    const total = Date.now() - arranque;
    console.log(
      `[ruta] tiempo base ${msBase} ms | pois ${msPois} ms (${fuente}) | desvíos ${msDesvios} ms | total ${total} ms`
    );

    escribirCache(claveRuta, cuerpo);
    res.json(cuerpo);
  } catch (error) {
    const clasificado = clasificarErrorOrs(error);
    console.error(`[ruta] ${clasificado.tipo}:`, clasificado.log);

    // Cuota → 429. Punto sin camino practicable → 422. El resto, fallo del proveedor.
    if (clasificado.tipo === 'cuota') {
      return res.status(429).json({ error: clasificado.cliente });
    }

    if (clasificado.tipo === 'ruta_imposible') {
      return res.status(422).json({ error: clasificado.cliente });
    }

    res.status(502).json({ error: clasificado.cliente });
  }
});

// Proxy de geocodificación.
//
// Nominatim exige User-Agent identificable y 1 petición/segundo, pero NO hace
// búsqueda por prefijo: "mer" devuelve 0 resultados y "merc" devuelve 5. Por eso
// el autocompletado usa Photon (pensado para teclear) y cae a Nominatim si falla.
const NOMINATIM_URL = SERVICIOS.nominatim.url;
const PHOTON_URL = SERVICIOS.photon.url;
const CAJA_SEVILLA = { oeste: -6.05, sur: 37.35, este: -5.95, norte: 37.42 };
const CENTRO_SEVILLA = { lat: 37.3891, lon: -5.9845 };
const RADIO_GEOCODE_M = 12000;

const aMetros = (punto) => haversine(CENTRO_SEVILLA, punto);

// Caché corta y deduplicación por nombre: el autocompletado pide muchas veces
// la misma cadena mientras se escribe y Photon/Nominatim repiten resultados.
const GEOCODE_CACHE_MS = 60_000;
const GEOCODE_CACHE_MAX = 100;
const geocodeCache = new Map();
let ultimaNominatim = 0;

function dedupeLugares(lista) {
  const vistos = new Set();
  const salida = [];

  for (const lugar of lista) {
    if (!lugar || !Number.isFinite(lugar.lat) || !Number.isFinite(lugar.lon)) continue;
    const clave = normalizarClave(lugar.nombre || '');
    if (!clave || vistos.has(clave)) continue;
    vistos.add(clave);
    salida.push(lugar);
  }

  return salida;
}

// Índices locales de Sevilla (generados una vez desde Overpass): calles y
// lugares (iglesias, museos, monumentos...). Evitan depender de Photon para el
// autocompletado y permiten prefijos parciales como "santa maria la bl".
function normalizarCalle(texto) {
  return String(texto || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function cargarIndiceLocal(archivo) {
  try {
    const lista = JSON.parse(
      readFileSync(fileURLToPath(new URL(archivo, import.meta.url)), 'utf8')
    );
    if (!Array.isArray(lista)) return [];
    return lista
      .filter((lugar) => lugar && lugar.n && Number.isFinite(lugar.lat) && Number.isFinite(lugar.lon))
      .map((lugar) => ({ ...lugar, clave: normalizarCalle(lugar.n) }))
      .filter((lugar) => lugar.clave);
  } catch (error) {
    console.warn(`[geocode] sin índice local ${archivo}:`, error.message);
    return [];
  }
}

const CALLES_SEVILLA = cargarIndiceLocal('./calles-sevilla.json');
const LUGARES_SEVILLA = (() => {
  const mapa = new Map();

  // Primero los lugares con tipo (iglesia, museo...); las calles no los pisan.
  for (const lugar of cargarIndiceLocal('./lugares-sevilla.json')) {
    mapa.set(lugar.clave, lugar);
  }
  for (const calle of CALLES_SEVILLA) {
    if (!mapa.has(calle.clave)) mapa.set(calle.clave, calle);
  }

  return [...mapa.values()];
})();

const PALABRAS_IGNORADAS = new Set([
  'sevilla', 'espana', 'andalucia', 'spain', 'es',
  'de', 'del', 'la', 'el', 'los', 'las', 'y', 'en', 'con',
]);

function buscarLugaresLocales(q) {
  if (LUGARES_SEVILLA.length === 0) return [];

  const consulta = normalizarCalle(q);
  if (consulta.length < 2) return [];

  const palabras = consulta
    .split(' ')
    .filter((palabra) => palabra && !PALABRAS_IGNORADAS.has(palabra));
  if (palabras.length === 0) return [];

  const base = palabras.join(' ');
  const encontrados = [];

  for (const lugar of LUGARES_SEVILLA) {
    if (!palabras.every((palabra) => lugar.clave.includes(palabra))) continue;
    encontrados.push(lugar);
  }

  encontrados.sort((a, b) => {
    const prefijoA = a.clave.startsWith(base) ? 0 : 1;
    const prefijoB = b.clave.startsWith(base) ? 0 : 1;
    if (prefijoA !== prefijoB) return prefijoA - prefijoB;
    return a.clave.length - b.clave.length || a.n.localeCompare(b.n, 'es');
  });

  return encontrados.slice(0, 20).map((lugar) => ({
    nombre: lugar.n,
    display_name: `${lugar.n}, Sevilla`,
    lat: lugar.lat,
    lon: lugar.lon,
    ...(lugar.t ? { tipo: lugar.t } : {}),
  }));
}

async function geocodePhoton(q) {
  const { data } = await axios.get(PHOTON_URL, {
    params: { q, limit: 8, lat: CENTRO_SEVILLA.lat, lon: CENTRO_SEVILLA.lon },
    headers: { 'User-Agent': OVERPASS_UA },
    timeout: SERVICIOS.photon.timeoutMs,
  });

  const salida = [];
  for (const feature of data?.features || []) {
    const [lon, lat] = feature.geometry?.coordinates || [];
    const props = feature.properties || {};
    if (!props.name || !lat || !lon) continue;

    const punto = { lat, lon };
    if (aMetros(punto) > RADIO_GEOCODE_M) continue;

    salida.push({
      nombre: props.name,
      display_name: [props.name, props.street, props.city || props.district, props.state]
        .filter(Boolean)
        .join(', '),
      lat,
      lon,
    });
  }

  return salida;
}

async function geocodeNominatim(q) {
  const { data } = await axios.get(NOMINATIM_URL, {
    params: {
      q,
      format: 'json',
      limit: 10,
      'accept-language': 'es',
      viewbox: `${CAJA_SEVILLA.oeste},${CAJA_SEVILLA.norte},${CAJA_SEVILLA.este},${CAJA_SEVILLA.sur}`,
      bounded: 1,
    },
    headers: { 'User-Agent': SERVICIOS.overpass.userAgent },
    timeout: SERVICIOS.nominatim.timeoutMs,
  });

  return (Array.isArray(data) ? data : []).map((lugar) => ({
    nombre: String(lugar.display_name || '').split(',')[0].trim(),
    display_name: lugar.display_name,
    lat: Number(lugar.lat),
    lon: Number(lugar.lon),
  }));
}

app.get('/api/geocode', async (req, res) => {
  const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';

  if (q.length < 2) return res.json([]);
  if (q.length > 120) return res.status(400).json({ error: 'Consulta demasiado larga.' });

  // Las calles se resuelven con el índice local: instantáneo y sin depender
  // de que Photon/Nominatim estén disponibles.
  const locales = buscarLugaresLocales(q);
  if (locales.length > 0) return res.json(locales);

  const claveCache = normalizarClave(q);
  const cacheado = geocodeCache.get(claveCache);
  if (cacheado && Date.now() - cacheado.t < GEOCODE_CACHE_MS) {
    return res.json(cacheado.lista);
  }

  try {
    let lista = [];

    try {
      lista = await geocodePhoton(q);
    } catch (error) {
      console.warn('[geocode] Photon falló:', error.message);
    }

    // Nominatim solo si Photon no devuelve nada: sumar ambas fuentes añadía
    // 1-2 s a cada pulsación y su política limita a 1 petición por segundo.
    if (lista.length === 0) {
      try {
        const espera = Math.max(0, 1100 - (Date.now() - ultimaNominatim));
        if (espera > 0) await new Promise((listo) => setTimeout(listo, espera));
        ultimaNominatim = Date.now();
        lista = await geocodeNominatim(q);
      } catch (error) {
        console.warn('[geocode] Nominatim falló:', error.message);
      }
    }

    lista = dedupeLugares(lista).slice(0, 12);

    if (geocodeCache.size >= GEOCODE_CACHE_MAX) {
      geocodeCache.delete(geocodeCache.keys().next().value);
    }
    geocodeCache.set(claveCache, { t: Date.now(), lista });

    res.json(lista);
  } catch (error) {
    console.error('[geocode] error:', error?.message || error);
    res.status(502).json({ error: 'No he podido buscar ese lugar ahora mismo.' });
  }
});

// Útil para comprobar que el backend y la clave están vivos sin gastar tokens.
app.get('/api/salud', (req, res) => {
  const ds = estadoPresupuestoDeepSeek();
  res.json({
    ok: true,
    modelo: ai ? MODELO : null,
    modelos: ai ? MODELOS_GEMINI : null,
    sdk: 'genai',
    clave: ai ? 'configurada' : 'ausente',
    ors: orsListo() ? 'configurada' : 'ausente',
    perfilRuta: ORS_PERFIL,
    deepseek: ds.configurado ? 'configurada' : 'no_configurada',
    deepseekModelo: ds.configurado ? ds.modelo : null,
    deepseekPresupuesto: {
      moneda: ds.moneda,
      maxEurDia: ds.maxEurDia,
      gastadoEurHoy: ds.gastadoEurHoy,
      porcentaje: ds.porcentaje,
      bloqueado: ds.bloqueado,
      motivo: ds.motivo,
      dia: ds.dia,
      zonaHoraria: ds.zonaHoraria,
      llamadasHoy: ds.llamadasHoy,
      llamadasTotales: ds.llamadasTotales,
      costeUsdTotal: ds.costeUsdTotal,
      costeEurTotal: ds.costeEurTotal,
      tipoCambioUsdEur: ds.tipoCambioUsdEur,
    },
  });
});

// Cuerpo demasiado grande: devolvemos JSON en vez del HTML por defecto.
app.use((error, req, res, next) => {
  if (error?.type === 'entity.too.large') {
    return res.status(413).json({ error: 'El cuerpo de la petición es demasiado grande.' });
  }
  if (error?.type === 'entity.parse.failed') {
    return res.status(400).json({ error: 'JSON mal formado en el cuerpo de la petición.' });
  }
  next(error);
});

// ---------------------------------------------------------------------------
// Frontend compilado (npm run build). En local se usa Vite en el 5173; en un
// despliegue de un solo servicio, este mismo proceso entrega la web y la API
// desde el mismo origen (así el frontend llama a /api sin CORS ni URL fija).
// ---------------------------------------------------------------------------
const DIST = fileURLToPath(new URL('../dist', import.meta.url));

if (existsSync(DIST)) {
  const INDICE = fileURLToPath(new URL('../dist/index.html', import.meta.url));
  app.use(express.static(DIST));
  app.use((req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    if (req.path.startsWith('/api')) return next();
    res.sendFile(INDICE);
  });
  console.log('[web] sirviendo el frontend compilado desde ../dist');
}

app.listen(PORT, () => {
  console.log(`Cronista backend escuchando en http://localhost:${PORT}`);
  if (!ai) {
    console.warn(
      `[cronista] GEMINI_API_KEY ausente o con el placeholder "${PLACEHOLDER}": ` +
        '/api/cronica responderá 503 hasta que la rellenes en server/.env y reinicies.'
    );
  }
});
