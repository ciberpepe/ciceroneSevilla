// Respaldo de pago (DeepSeek) para cuando Gemini devuelve 429/503/504/timeout.
//
// Este módulo concentra todo lo delicado: la clave se lee del entorno y nunca se
// registra; el gasto se persiste en server/deepseek-usage.json; y si se alcanza
// DEEPSEEK_PRESUPUESTO_DIARIO_EUR (o DeepSeek responde 402 Insufficient Balance)
// se bloquean las llamadas posteriores sin tumbar el servidor.
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

// ESM evalúa este módulo antes de que index.js ejecute su dotenv.config, así que
// cargamos aquí el .env del servidor antes de leer DEEPSEEK_*. No sobrescribe
// variables ya presentes en el entorno (Render, shell, etc.).
dotenv.config({ path: fileURLToPath(new URL('./.env', import.meta.url)) });

const USAGE_PATH = process.env.DEEPSEEK_USAGE_FILE
  ? process.env.DEEPSEEK_USAGE_FILE
  : fileURLToPath(new URL('./deepseek-usage.json', import.meta.url));

const API_KEY = (process.env.DEEPSEEK_API_KEY || '').trim();
const MODELO = (process.env.DEEPSEEK_MODEL || 'deepseek-flash').trim();
const BASE_URL = (process.env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com').replace(/\/+$/, '');
const TIMEOUT_MS = numeroEnv('DEEPSEEK_TIMEOUT_MS', 60000);
const PRESUPUESTO_DIARIO_EUR = numeroEnv('DEEPSEEK_PRESUPUESTO_DIARIO_EUR', 3);
// 1 USD = X EUR. Configurable porque el cambio fluctúa; el coste es estimado.
const USD_A_EUR = numeroEnv('DEEPSEEK_USD_A_EUR', 0.92) || 0.92;
const ZONA_HORARIA = (process.env.DEEPSEEK_ZONA_HORARIA || 'Europe/Madrid').trim();

// Precios por millón de tokens (USD). Configurables por si DeepSeek los cambia.
const PRECIOS = {
  entradaSinCache: numeroEnv('DEEPSEEK_PRECIO_ENTRADA_USD_M', 0.27),
  entradaCache: numeroEnv('DEEPSEEK_PRECIO_ENTRADA_CACHE_USD_M', 0.07),
  salida: numeroEnv('DEEPSEEK_PRECIO_SALIDA_USD_M', 1.1),
};

function numeroEnv(nombre, defecto) {
  const valor = Number(process.env[nombre]);
  return Number.isFinite(valor) && valor >= 0 ? valor : defecto;
}

function tokensVacios() {
  return { entrada: 0, entradaCache: 0, entradaSinCache: 0, salida: 0 };
}

function tokensDesdeGuardado(valores = {}) {
  return {
    entrada: Number(valores.entrada) || 0,
    entradaCache: Number(valores.entradaCache) || 0,
    entradaSinCache: Number(valores.entradaSinCache) || 0,
    salida: Number(valores.salida) || 0,
  };
}

function fechaEnZona(fecha = new Date(), zona = ZONA_HORARIA) {
  const valor = new Date(fecha);
  if (Number.isNaN(valor.getTime())) return null;
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: zona,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(valor);
  } catch {
    return valor.toISOString().slice(0, 10);
  }
}

function hoyEnZona() {
  return fechaEnZona(new Date());
}

const ESTADO_INICIAL = {
  version: 2,
  actualizado: null,
  dia: null,
  llamadasDia: 0,
  costeEurDia: 0,
  tokensDia: tokensVacios(),
  llamadasTotales: 0,
  costeUsdTotal: 0,
  costeEurTotal: 0,
  tokensTotales: tokensVacios(),
  bloqueadoPorSaldo: false,
  bloqueadoMotivo: null,
  bloqueadoDetalle: null,
  historial: [],
  historialDiario: [],
};

function estadoInicialClonado() {
  return {
    ...ESTADO_INICIAL,
    tokensDia: tokensVacios(),
    tokensTotales: tokensVacios(),
    historial: [],
    historialDiario: [],
  };
}

function cargarUso() {
  try {
    if (!existsSync(USAGE_PATH)) return estadoInicialClonado();
    const crudo = readFileSync(USAGE_PATH, 'utf8').replace(/^\uFEFF/, '');
    const leido = JSON.parse(crudo);
    const hoy = hoyEnZona();

    if (Number(leido.version) >= 2) {
      return {
        ...ESTADO_INICIAL,
        ...leido,
        version: 2,
        dia: typeof leido.dia === 'string' ? leido.dia : hoy,
        llamadasDia: Number(leido.llamadasDia) || 0,
        costeEurDia: Number(leido.costeEurDia) || 0,
        tokensDia: tokensDesdeGuardado(leido.tokensDia),
        llamadasTotales: Number(leido.llamadasTotales) || 0,
        costeUsdTotal: Number(leido.costeUsdTotal) || 0,
        costeEurTotal: Number(leido.costeEurTotal) || 0,
        tokensTotales: tokensDesdeGuardado(leido.tokensTotales),
        bloqueadoPorSaldo: Boolean(leido.bloqueadoPorSaldo),
        bloqueadoMotivo: leido.bloqueadoMotivo || null,
        bloqueadoDetalle: leido.bloqueadoDetalle || null,
        historial: Array.isArray(leido.historial) ? leido.historial.slice(-200) : [],
        historialDiario: Array.isArray(leido.historialDiario)
          ? leido.historialDiario.slice(-60)
          : [],
      };
    }

    // Migración desde la v1: el contador antiguo era acumulado en USD.
    const tokens = tokensDesdeGuardado(leido.tokens);
    const llamadas = Number(leido.llamadas) || 0;
    const costeUsd = Number(leido.costeUsd) || 0;
    const diaAnterior = leido.actualizado ? fechaEnZona(new Date(leido.actualizado)) : null;
    const esHoy = diaAnterior === hoy;

    return {
      ...estadoInicialClonado(),
      actualizado: leido.actualizado || null,
      dia: hoy,
      llamadasDia: esHoy ? llamadas : 0,
      costeEurDia: esHoy ? Number((costeUsd * USD_A_EUR).toFixed(6)) : 0,
      tokensDia: esHoy ? { ...tokens } : tokensVacios(),
      llamadasTotales: llamadas,
      costeUsdTotal: costeUsd,
      costeEurTotal: Number((costeUsd * USD_A_EUR).toFixed(6)),
      tokensTotales: { ...tokens },
      bloqueadoPorSaldo: Boolean(leido.bloqueadoPorSaldo),
      bloqueadoMotivo: leido.bloqueadoMotivo || null,
      bloqueadoDetalle: leido.bloqueadoDetalle || null,
      historial: Array.isArray(leido.historial) ? leido.historial.slice(-200) : [],
    };
  } catch (error) {
    console.warn('[deepseek] deepseek-usage.json ilegible, arranco a cero:', error.message);
    return estadoInicialClonado();
  }
}

let uso = cargarUso();

function guardarUso() {
  try {
    const temporal = `${USAGE_PATH}.tmp`;
    writeFileSync(temporal, JSON.stringify(uso, null, 2), 'utf8');
    renameSync(temporal, USAGE_PATH);
  } catch (error) {
    console.warn('[deepseek] no pude guardar el gasto:', error.message);
  }
}

function reiniciarDiaSiHaceFalta() {
  const hoy = hoyEnZona();
  if (uso.dia === hoy) return false;

  if (uso.dia && ((uso.llamadasDia || 0) > 0 || (uso.costeEurDia || 0) > 0)) {
    uso.historialDiario.push({
      dia: uso.dia,
      llamadas: uso.llamadasDia,
      costeEur: Number((uso.costeEurDia || 0).toFixed(6)),
      tokens: { ...uso.tokensDia },
    });
    if (uso.historialDiario.length > 60) uso.historialDiario = uso.historialDiario.slice(-60);
  }

  uso.dia = hoy;
  uso.llamadasDia = 0;
  uso.costeEurDia = 0;
  uso.tokensDia = tokensVacios();
  uso.actualizado = new Date().toISOString();
  guardarUso();
  return true;
}

reiniciarDiaSiHaceFalta();

export function deepSeekConfigurado() {
  return Boolean(API_KEY);
}

export function estadoPresupuestoDeepSeek() {
  reiniciarDiaSiHaceFalta();

  const gastadoEur = Number(uso.costeEurDia) || 0;
  const maxEur = Number(PRESUPUESTO_DIARIO_EUR) || 0;
  const sinPresupuesto = maxEur <= 0;
  const motivo = uso.bloqueadoPorSaldo
    ? uso.bloqueadoMotivo || 'sin_saldo'
    : sinPresupuesto || gastadoEur >= maxEur
      ? 'presupuesto_diario'
      : null;
  const porcentaje =
    maxEur > 0
      ? Math.min(100, (gastadoEur / maxEur) * 100)
      : gastadoEur > 0
        ? 100
        : 0;

  return {
    configurado: deepSeekConfigurado(),
    modelo: MODELO,
    moneda: 'EUR',
    maxEurDia: Number(maxEur.toFixed(4)),
    gastadoEurHoy: Number(gastadoEur.toFixed(4)),
    porcentaje: Number(porcentaje.toFixed(1)),
    bloqueado: Boolean(motivo),
    motivo,
    dia: uso.dia,
    zonaHoraria: ZONA_HORARIA,
    llamadasHoy: Number(uso.llamadasDia) || 0,
    tokensHoy: { ...uso.tokensDia },
    llamadasTotales: Number(uso.llamadasTotales) || 0,
    costeUsdTotal: Number((Number(uso.costeUsdTotal) || 0).toFixed(4)),
    costeEurTotal: Number((Number(uso.costeEurTotal) || 0).toFixed(4)),
    tipoCambioUsdEur: USD_A_EUR,
    actualizado: uso.actualizado || null,
  };
}

export function deepSeekDisponible() {
  return deepSeekConfigurado() && !estadoPresupuestoDeepSeek().bloqueado;
}

// Estados de Gemini que disparan el respaldo: cuota, saturación y timeouts.
const ESTADOS_RESPALDO = new Set([4, 20, 429, 503, 504]);

export function debeUsarRespaldo(error) {
  const estado = Number(error?.status ?? error?.code ?? 0);
  if (ESTADOS_RESPALDO.has(estado)) return true;
  return (
    estado === 0 && /timeout|abort|deadline/i.test(String(error?.message || error?.name || ''))
  );
}

const INSTRUCCIONES_JSON = {
  ficha:
    'Devuelve SOLO un objeto JSON válido, sin markdown ni texto adicional, con exactamente estas claves de texto: "nombre", "ubicacion", "historia", "arquitectura", "leyenda" y "consejo".',
  identificacion:
    'Devuelve SOLO un objeto JSON válido, sin markdown ni texto adicional, con estas claves: "es_sevilla" (booleano), "tipo" (texto), "nombre" (texto), "ubicacion" (texto), "confianza" ("alta"|"media"|"baja"), "alternativas" (array de textos), "descripcion" (texto) y "texto_visible" (texto).',
  verificacion:
    'Devuelve SOLO un objeto JSON válido, sin markdown ni texto adicional, con estas claves: "coincide" (booleano), "rasgos" (texto) y "nombre_corregido" (texto, puede ir vacío).',
};

// Convierte la petición que usa el SDK de Gemini al formato OpenAI de DeepSeek.
export function mensajesDesdePeticionGemini(peticion, tipo = 'ficha') {
  const instruccion = INSTRUCCIONES_JSON[tipo] || INSTRUCCIONES_JSON.ficha;
  const sistema = [peticion?.config?.systemInstruction || '', instruccion]
    .filter(Boolean)
    .join('\n\n');

  const contenido = [];
  const partes = Array.isArray(peticion?.contents) ? peticion.contents : [];

  for (const parte of partes) {
    if (!parte || typeof parte !== 'object') continue;
    if (parte.text) {
      contenido.push({ type: 'text', text: String(parte.text) });
    } else if (parte.inlineData?.data) {
      const mime = parte.inlineData.mimeType || 'image/jpeg';
      contenido.push({
        type: 'image_url',
        image_url: { url: `data:${mime};base64,${parte.inlineData.data}` },
      });
    }
  }

  return [
    { role: 'system', content: sistema || 'Eres el Cronista de Sevilla.' },
    {
      role: 'user',
      content:
        contenido.length > 0
          ? contenido
          : [{ type: 'text', text: String(peticion?.contents || 'Redacta la ficha.') }],
    },
  ];
}

function calcularCosteUsd(tokens) {
  const coste =
    (tokens.entradaSinCache / 1_000_000) * PRECIOS.entradaSinCache +
    (tokens.entradaCache / 1_000_000) * PRECIOS.entradaCache +
    (tokens.salida / 1_000_000) * PRECIOS.salida;
  return Number(coste.toFixed(6));
}

function calcularCosteEur(tokens) {
  return Number((calcularCosteUsd(tokens) * USD_A_EUR).toFixed(6));
}

function normalizarTokens(usoApi = {}) {
  const entrada = Number(usoApi.prompt_tokens) || 0;
  const cache = Math.min(
    entrada,
    Number(
      usoApi.prompt_cache_hit_tokens ??
        usoApi.prompt_tokens_details?.cached_tokens ??
        0
    ) || 0
  );
  const sinCache = Math.max(
    0,
    Number(usoApi.prompt_cache_miss_tokens ?? Math.max(0, entrada - cache)) || 0
  );
  const salida = Number(usoApi.completion_tokens) || 0;
  return { entrada, entradaCache: cache, entradaSinCache: sinCache, salida };
}

function registrarUso({ motivo, modelo, tokens, costeUsd, finishReason }) {
  reiniciarDiaSiHaceFalta();

  const costeEur = Number((costeUsd * USD_A_EUR).toFixed(6));

  uso.llamadasDia += 1;
  uso.tokensDia.entrada += tokens.entrada;
  uso.tokensDia.entradaCache += tokens.entradaCache;
  uso.tokensDia.entradaSinCache += tokens.entradaSinCache;
  uso.tokensDia.salida += tokens.salida;
  uso.costeEurDia = Number((uso.costeEurDia + costeEur).toFixed(6));

  uso.llamadasTotales += 1;
  uso.tokensTotales.entrada += tokens.entrada;
  uso.tokensTotales.entradaCache += tokens.entradaCache;
  uso.tokensTotales.entradaSinCache += tokens.entradaSinCache;
  uso.tokensTotales.salida += tokens.salida;
  uso.costeUsdTotal = Number((uso.costeUsdTotal + costeUsd).toFixed(6));
  uso.costeEurTotal = Number((uso.costeEurTotal + costeEur).toFixed(6));
  uso.actualizado = new Date().toISOString();

  uso.historial.push({
    fecha: uso.actualizado,
    motivo,
    modelo,
    tokens: { ...tokens },
    costeUsd,
    costeEur,
    finishReason: finishReason || null,
  });
  if (uso.historial.length > 200) uso.historial = uso.historial.slice(-200);

  guardarUso();
}

function marcarSinSaldo(detalle) {
  uso.bloqueadoPorSaldo = true;
  uso.bloqueadoMotivo = 'sin_saldo';
  uso.bloqueadoDetalle = String(detalle || '').slice(0, 500);
  uso.actualizado = new Date().toISOString();
  guardarUso();
}

function errorDeepSeek(codigo, mensaje, extra = {}) {
  const error = new Error(mensaje);
  error.code = codigo;
  Object.assign(error, extra);
  return error;
}

function limpiarJson(texto) {
  let limpio = String(texto || '').trim();
  if (limpio.startsWith('```')) {
    limpio = limpio
      .replace(/^```[a-z]*\s*/i, '')
      .replace(/```\s*$/, '')
      .trim();
  }
  return limpio;
}

/**
 * Llama a DeepSeek (OpenAI Chat Completions) y registra el gasto.
 * Lanza errores con `code`:
 *   - DEEPSEEK_PRESUPUESTO (status 402): presupuesto agotado o 402 Insufficient Balance.
 *   - DEEPSEEK_ERROR (status 4xx/5xx): fallo del proveedor o de red.
 */
export async function llamarDeepSeek({
  messages,
  maxTokens = 4096,
  temperature = 0.2,
  motivo = 'ficha',
  timeoutMs = TIMEOUT_MS,
} = {}) {
  if (!API_KEY) {
    throw errorDeepSeek(
      'DEEPSEEK_NO_CONFIGURADA',
      'DeepSeek no está configurado (falta DEEPSEEK_API_KEY).',
      { status: 503, motivo: 'respaldo' }
    );
  }

  const presupuesto = estadoPresupuestoDeepSeek();
  if (presupuesto.bloqueado) {
    throw errorDeepSeek(
      'DEEPSEEK_PRESUPUESTO',
      presupuesto.motivo === 'sin_saldo'
        ? 'El respaldo de pago no tiene saldo suficiente.'
        : `El respaldo de pago ha alcanzado el límite diario de ${presupuesto.maxEurDia} EUR (gastado hoy: ${presupuesto.gastadoEurHoy} EUR).`,
      { status: 402, motivo: 'deepseek_presupuesto', presupuesto }
    );
  }

  const cuerpo = {
    model: MODELO,
    messages,
    temperature,
    max_tokens: Math.max(1, Math.min(Number(maxTokens) || 4096, 8192)),
    stream: false,
    response_format: { type: 'json_object' },
    thinking: { type: 'disabled' },
  };

  let respuesta;
  try {
    respuesta = await fetch(`${BASE_URL}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${API_KEY}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(cuerpo),
      signal: AbortSignal.timeout(Math.max(5000, Number(timeoutMs) || TIMEOUT_MS)),
    });
  } catch (error) {
    const esTimeout = /timeout|abort/i.test(String(error?.name || error?.message || ''));
    throw errorDeepSeek(
      'DEEPSEEK_ERROR',
      esTimeout ? 'DeepSeek no respondió a tiempo.' : 'No pude conectar con DeepSeek.',
      { status: esTimeout ? 504 : 503, motivo: 'respaldo' }
    );
  }

  const textoCrudo = await respuesta.text();
  let datos = null;
  try {
    datos = JSON.parse(textoCrudo);
  } catch {
    datos = null;
  }

  if (!respuesta.ok) {
    const detalle =
      datos?.error?.message || datos?.message || textoCrudo.slice(0, 300) || `HTTP ${respuesta.status}`;

    if (respuesta.status === 402) {
      marcarSinSaldo(detalle);
      throw errorDeepSeek(
        'DEEPSEEK_PRESUPUESTO',
        'La cuenta de DeepSeek no tiene saldo (402 Insufficient Balance).',
        { status: 402, motivo: 'deepseek_presupuesto', presupuesto: estadoPresupuestoDeepSeek() }
      );
    }

    throw errorDeepSeek('DEEPSEEK_ERROR', `DeepSeek ${respuesta.status}: ${detalle}`, {
      status: respuesta.status,
      motivo: 'respaldo',
    });
  }

  const eleccion = datos?.choices?.[0];
  const texto = limpiarJson(eleccion?.message?.content || '');
  if (!texto) {
    throw errorDeepSeek('DEEPSEEK_ERROR', 'DeepSeek devolvió una respuesta vacía.', {
      status: 502,
      motivo: 'respaldo',
    });
  }

  const tokens = normalizarTokens(datos?.usage);
  const costeUsd = calcularCosteUsd(tokens);
  const costeEur = calcularCosteEur(tokens);
  registrarUso({
    motivo,
    modelo: MODELO,
    tokens,
    costeUsd,
    finishReason: eleccion?.finish_reason || null,
  });

  return {
    texto,
    finishReason: eleccion?.finish_reason || null,
    tokens,
    costeUsd,
    costeEur,
    modelo: MODELO,
    presupuesto: estadoPresupuestoDeepSeek(),
  };
}

export const modeloDeepSeek = MODELO;
export const preciosDeepSeek = {
  ...PRECIOS,
  usdAEur: USD_A_EUR,
  presupuestoDiarioEur: PRESUPUESTO_DIARIO_EUR,
  zonaHoraria: ZONA_HORARIA,
};
