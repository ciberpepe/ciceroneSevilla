import { useEffect, useRef, useState } from 'react';
import {
  ArrowUpDown,
  BookOpen,
  Camera,
  Image as ImageIcon,
  Landmark,
  Loader2,
  Map as MapIcon,
  MapPin,
  Pause,
  Play,
  Search,
  Send,
  Sparkles,
  Square,
  Volume2,
  X,
} from 'lucide-react';
import { hablarTexto, trocearTexto, detenerVoz } from './utils/speech';
import AutocompleteInput from './components/AutocompleteInput';
import BuscadorPredictivo from './components/BuscadorPredictivo';
import MapaRuta from './components/MapaRuta';

// Backend local. Si algún día lo despliegas, cámbialo aquí o usa import.meta.env.
// En producción la web y la API comparten origen; en desarrollo, el backend local.
const API_URL = import.meta.env.DEV ? 'http://localhost:3000' : '';

// La última ruta y los últimos extremos quedan guardados en el navegador: al
// volver a "Ruta guiada" no aparece una pantalla en blanco sino lo que había.
const CLAVE_RUTA = 'cronista:ruta';
const CLAVE_ORIGEN = 'cronista:origen';
const CLAVE_DESTINO = 'cronista:destino';

function leerDeDisco(clave, porDefecto) {
  try {
    const guardado = localStorage.getItem(clave);
    return guardado ? JSON.parse(guardado) : porDefecto;
  } catch {
    return porDefecto;
  }
}

function guardarEnDisco(clave, valor) {
  try {
    localStorage.setItem(clave, JSON.stringify(valor));
  } catch {
    // Modo privado o cuota llena: la app sigue funcionando, solo no persiste.
  }
}

// Pestaña del selector superior: 44 px de alto mínimo para que se pueda pulsar
// con el pulgar, y ancho completo en móvil.
function claseTab(activo) {
  return [
    'inline-flex min-h-[44px] flex-1 items-center justify-center gap-1.5 rounded-full px-4',
    'text-[10px] font-semibold uppercase tracking-[0.1em] transition sm:flex-none',
    activo ? 'bg-terracota text-white shadow-sm' : 'text-carbon/70 hover:bg-albero',
  ].join(' ');
}


function etiquetaTipo(tipo) {
  const mapa = {
    origen: 'Inicio',
    destino: 'Destino',
    wiki: 'Lugar',
    historic: 'Monumento',
    tourism: 'Turismo',
    amenity: 'Servicio',
    place: 'Plaza',
  };
  return mapa[tipo] || 'Lugar';
}

// Geocodificación a través de nuestro backend: el User-Agent que exige
// Nominatim lo pone el servidor (el navegador no puede cambiarlo).
async function geocodificar(texto) {
  const respuesta = await fetch(`${API_URL}/api/geocode?q=${encodeURIComponent(texto)}`);
  if (!respuesta.ok) throw new Error(`geocode ${respuesta.status}`);

  const datos = await respuesta.json();
  if (!Array.isArray(datos) || datos.length === 0) return null;

  const [primero] = datos;
  return { lat: primero.lat, lon: primero.lon, nombre: primero.nombre };
}

// Redimensiona a 1024 px de lado máximo y comprime a JPEG 0.85.
// Una foto de móvil de 12 MP pesa ~3 MB; así sale a ~200-300 KB y el modelo de
// visión conserva detalles (campanarios, relieves, azulejos, entorno).
const redimensionarImagen = (file) =>
  new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();

    img.onload = () => {
      URL.revokeObjectURL(url);

      const escala = Math.min(1, 1024 / Math.max(img.width, img.height));
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(img.width * escala);
      canvas.height = Math.round(img.height * escala);

      const ctx = canvas.getContext('2d');
      if (!ctx) {
        reject(new Error('El navegador no permite dibujar en canvas'));
        return;
      }

      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      resolve(canvas.toDataURL('image/jpeg', 0.85));
    };

    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('No se pudo leer la imagen'));
    };

    img.src = url;
  });

// El encabezado visual lleva número ("1. Ubicación…"); el TTS lo leería
// como "uno punto Ubicación…", así que se lo quitamos solo al hablar.
function quitarNumero(titulo) {
  return titulo.replace(/^\d+\.\s*/, '');
}

// ---------------------------------------------------------------------------
// Rejilla editorial de "Enclaves y sugerencias": solo tipografía, sin fotos.
// Cada ficha lanza una consulta normal del Cronista.
// ---------------------------------------------------------------------------
const FILTROS_ENCLAVES = [
  { id: 'todos', etiqueta: 'Todos' },
  { id: 'almohade', etiqueta: 'Almohade y Mudéjar' },
  { id: 'siglo-oro', etiqueta: 'Siglo de Oro' },
  { id: '1929', etiqueta: 'Exposición de 1929' },
  { id: 'triana', etiqueta: 'Triana y Leyendas' },
];

const ENCLAVES = [
  {
    id: 'giralda',
    epoca: 'Almohade y Mudéjar',
    zona: 'Centro histórico',
    titulo: 'La Giralda',
    descripcion: 'Alminar de la mezquita almohade, convertido en campanario de la catedral.',
    clave: 'Cuerpo almohade de 1184-1198; remate renacentista de Hernán Ruiz II hacia 1568.',
    consulta: 'Historia y leyenda de la Giralda',
    filtros: ['almohade'],
  },
  {
    id: 'alcazar',
    epoca: 'Almohade y Mudéjar',
    zona: 'Santa Cruz',
    titulo: 'Reales Alcázares',
    descripcion: 'Fortaleza palatina que suma yeserías almohades, mudéjares y renacentistas.',
    clave: 'Patio del Yeso (ss. XII-XIII) y Patio de las Doncellas (s. XIV).',
    consulta: 'Los Reales Alcázares de Sevilla: historia y leyenda',
    filtros: ['almohade'],
  },
  {
    id: 'caridad',
    epoca: 'Siglo de Oro',
    zona: 'El Arenal',
    titulo: 'Hospital de la Santa Caridad',
    descripcion: 'Iglesia barroca de la hermandad de la Caridad, con retablos de Murillo y Valdés Leal.',
    clave: 'Hermandad fundada en 1567; programa pictórico de 1670-1680.',
    consulta: 'Hospital de la Santa Caridad de Sevilla',
    filtros: ['siglo-oro'],
  },
  {
    id: 'pilatos',
    epoca: 'Siglo de Oro',
    zona: 'Santa Cruz',
    titulo: 'Casa de Pilatos',
    descripcion: 'Palacio nobiliario que mezcla gótico tardío, renacimiento y azulejo sevillano.',
    clave: 'Iniciado en 1483 por los Enríquez de Ribera; mármoles italianos del siglo XVI.',
    consulta: 'Casa de Pilatos de Sevilla',
    filtros: ['siglo-oro'],
  },
  {
    id: 'plaza-espana',
    epoca: 'Exposición de 1929',
    zona: 'Parque de María Luisa',
    titulo: 'Plaza de España',
    descripcion: 'Semicírculo regionalista con 58 bancos de provincias y canal navegable.',
    clave: 'Proyecto de Aníbal González, 1914-1928; sede de la Exposición Iberoamericana.',
    consulta: 'La Plaza de España de la Exposición de 1929',
    filtros: ['1929'],
  },
  {
    id: 'pabellon',
    epoca: 'Exposición de 1929',
    zona: 'Parque de María Luisa',
    titulo: 'Pabellón Mudéjar',
    descripcion: 'Antiguo pabellón de la Industria, hoy Museo de Artes y Costumbres Populares.',
    clave: 'Aníbal González, 1919; ladrillo y cerámica trianera.',
    consulta: 'Pabellón Mudéjar de la Exposición de 1929',
    filtros: ['1929'],
  },
  {
    id: 'san-jorge',
    epoca: 'Triana y Leyendas',
    zona: 'Triana',
    titulo: 'Castillo de San Jorge',
    descripcion: 'Sede del Santo Oficio, hoy visible bajo el Mercado de Triana.',
    clave: 'Inquisición entre 1481 y 1626; excavado y musealizado en 2009.',
    consulta: 'Castillo de San Jorge y la Inquisición en Triana',
    filtros: ['triana'],
  },
  {
    id: 'susona',
    epoca: 'Triana y Leyendas',
    zona: 'Santa Cruz',
    titulo: 'La leyenda de Susona',
    descripcion: 'La judía conversa que delató a los conjurados y acabó colgando su cabeza en la calle.',
    clave: 'Tradición romántica sin respaldo documental; el nombre pervive en la calle Susona.',
    consulta: 'La leyenda de Susona en el barrio de Santa Cruz',
    filtros: ['triana'],
  },
];

const CONSULTAS_RAPIDAS = [
  'La Catedral y la Giralda',
  'La leyenda de Susona',
  'Calle Sierpes',
  'La Plaza de España de 1929',
];

// Única fuente de verdad de las secciones: título, campo del monumento y estilo.
const SECCIONES = [
  { id: 'ubicacion', titulo: '1. Ubicación y Entorno', campo: 'ubicacion', italic: false },
  { id: 'historia', titulo: '2. Historia', campo: 'historia', italic: false },
  { id: 'arquitectura', titulo: '3. Arquitectura', campo: 'arquitectura', italic: false },
  { id: 'leyenda', titulo: '4. Leyendas y Rigor', campo: 'leyenda', italic: true },
  { id: 'consejo', titulo: '5. El Rincón del Guía', campo: 'consejo', italic: false },
];

// Un solo control que se transforma: Escuchar -> Pausar -> Reanudar, con su stop.
// Tres botones fijos por sección serían 15 botones: ruido, y en móvil revienta la fila.
function ControlAudio({
  estado,
  etiqueta = 'Escuchar',
  progreso = null,
  porcentaje = 0,
  onEscuchar,
  onPausar,
  onReanudar,
  onDetener,
  grande = false,
}) {
  const activo = estado !== 'inactivo';

  const principal =
    estado === 'sonando'
      ? { texto: 'Pausar', Icono: Pause, accion: onPausar }
      : estado === 'pausado'
        ? { texto: 'Reanudar', Icono: Play, accion: onReanudar }
        : { texto: etiqueta, Icono: Volume2, accion: onEscuchar };

  const clasePrincipal = grande
    ? 'bg-terracota text-white px-8 py-3 rounded-full font-bold shadow-md hover:bg-terracota/90 transition'
    : 'text-sm bg-carbon/10 text-carbon px-4 py-2.5 rounded-full hover:bg-carbon/20 transition';

  const claseStop = grande
    ? 'bg-azulejo/10 text-azulejo px-6 py-3 rounded-full font-bold hover:bg-azulejo/20 transition'
    : 'text-sm bg-carbon/10 px-3.5 py-2.5 rounded-full hover:bg-carbon/20 transition';

  return (
    <div className={grande ? 'flex flex-col items-center gap-2' : 'flex flex-col items-end gap-1'}>
      <div className={grande ? 'flex flex-wrap gap-3 justify-center' : 'flex gap-2 shrink-0'}>
        <button
          onClick={principal.accion}
          className={`${clasePrincipal} inline-flex items-center gap-1.5`}
          aria-label={principal.texto}
        >
          <principal.Icono size={grande ? 18 : 14} aria-hidden="true" />
          {principal.texto}
        </button>
        {activo && (
          <button
            onClick={onDetener}
            className={`${claseStop} inline-flex items-center gap-1.5`}
            aria-label="Detener y volver al principio"
          >
            <Square size={grande ? 16 : 12} aria-hidden="true" />
            {grande ? 'Detener' : ''}
          </button>
        )}
      </div>
      {grande && (
        <div
          className="w-full max-w-xs h-2 bg-carbon/10 rounded-full overflow-hidden"
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={porcentaje}
          aria-label="Progreso de la crónica"
        >
          <div
            className="h-full bg-terracota rounded-full transition-all duration-300"
            style={{ width: `${porcentaje}%` }}
          />
        </div>
      )}
      {progreso && (
        <span className="text-xs text-carbon/70 tabular-nums" aria-live="polite">
          {progreso}
        </span>
      )}
    </div>
  );
}

function App() {
  const [resultado, setResultado] = useState(null);
  const [consulta, setConsulta] = useState('');
  const [cargando, setCargando] = useState(false);
  const [aviso, setAviso] = useState(null);
  const [errorApi, setErrorApi] = useState(null);
  const [filtroEpoca, setFiltroEpoca] = useState('todos');
  // Ficha del catálogo elegida en el buscador predictivo (nombre, barrio, fuente).
  const [hitoElegido, setHitoElegido] = useState(null);

  // Vista activa y estado del planificador de rutas.
  const [vista, setVista] = useState(() =>
    new URLSearchParams(window.location.search).get('vista') === 'ruta' ? 'ruta' : 'cronista'
  );
  const [origenTexto, setOrigenTexto] = useState(() => leerDeDisco(CLAVE_ORIGEN, ''));
  const [destinoTexto, setDestinoTexto] = useState(() => leerDeDisco(CLAVE_DESTINO, ''));
  // Coordenadas elegidas en el autocompletado (null si el usuario solo escribió).
  const [origenSel, setOrigenSel] = useState(null);
  const [destinoSel, setDestinoSel] = useState(null);
  const [ruta, setRuta] = useState(() => leerDeDisco(CLAVE_RUTA, null));
  const [cargandoRuta, setCargandoRuta] = useState(false);
  const [errorRuta, setErrorRuta] = useState(null);
  const [cargandoAudioId, setCargandoAudioId] = useState(null);
  const [avisoPoi, setAvisoPoi] = useState(null);
  // Nombre de la parada cuya crónica está abierta en la pestaña Cronista.
  const [poiActivo, setPoiActivo] = useState(null);

  // La vista se refleja en la URL: ?vista=ruta permite enlazar el planificador.
  useEffect(() => {
    const url = new URL(window.location.href);
    if (vista === 'ruta') url.searchParams.set('vista', 'ruta');
    else url.searchParams.delete('vista');
    window.history.replaceState({}, '', url);
  }, [vista]);

  // Los extremos se guardan mientras se escriben, para no perderlos al recargar.
  useEffect(() => {
    guardarEnDisco(CLAVE_ORIGEN, origenTexto);
  }, [origenTexto]);

  useEffect(() => {
    guardarEnDisco(CLAVE_DESTINO, destinoTexto);
  }, [destinoTexto]);
  // Imagen ya redimensionada, como data URL JPEG (la misma que se envía).
  const [imagen, setImagen] = useState(null);
  const [pista, setPista] = useState('');
  const camaraRef = useRef(null);
  const galeriaRef = useRef(null);

  const alElegirImagen = async (evento) => {
    const archivo = evento.target.files?.[0];
    evento.target.value = ''; // permite volver a elegir el mismo archivo
    if (!archivo) return;

    if (!archivo.type.startsWith('image/')) {
      setAviso('El archivo elegido no es una imagen.');
      return;
    }

    try {
      const base64 = await redimensionarImagen(archivo);

      // Foto nueva = análisis desde cero: fuera la crónica y el audio previos.
      detener();
      setResultado(null);
      setErrorApi(null);
      setAviso(null);
      setPoiActivo(null);
      setImagen(base64);

      // Lo que hubiera escrito no era el tema: pasa a ser pista de apoyo.
      const textoPrevio = consulta.trim();
      if (textoPrevio) {
        setPista(textoPrevio.slice(0, 160));
        setConsulta('');
      }
    } catch (error) {
      console.warn('Imagen no válida:', error.message);
      setAviso('No se pudo procesar la imagen. Prueba con otra.');
    }
  };

  const quitarImagen = () => {
    setImagen(null);
    setPista('');
  };

  // Reproductor: cola de frases e índice de la que toca.
  const [audio, setAudio] = useState({ id: null, pausado: false });
  const [frasesActuales, setFrasesActuales] = useState([]);
  const [indiceFraseActual, setIndiceFraseActual] = useState(0);
  // Cada reproducción es una "sesión". Invalidar sesiones viejas evita que el
  // onend de una frase cancelada avance el índice de la reproducción nueva.
  const sesionRef = useRef(0);

  const leerFrase = (indice, frases, sesion) => {
    if (sesion !== sesionRef.current) return;

    if (indice >= frases.length) {
      setAudio({ id: null, pausado: false });
      return;
    }

    hablarTexto(frases[indice], {
      onFin: () => {
        if (sesion !== sesionRef.current) return;

        const siguiente = indice + 1;
        setIndiceFraseActual(siguiente);

        if (siguiente < frases.length) {
          // 30 ms de respiro: Chromium necesita reiniciarse entre locuciones o
          // se come frases. Si el usuario pausa en ese hueco, el guard de
          // sesión de leerFrase impide que arranque nada.
          setTimeout(() => leerFrase(siguiente, frases, sesion), 30);
        } else {
          setAudio({ id: null, pausado: false });
        }
      },
    });
  };

  const reproducir = (id, texto) => {
    const frases = trocearTexto(texto);
    if (frases.length === 0) return;

    sesionRef.current += 1;
    const sesion = sesionRef.current;

    setFrasesActuales(frases);
    setIndiceFraseActual(0);
    setAudio({ id, pausado: false });

    leerFrase(0, frases, sesion);
  };

  const pausar = () => {
    sesionRef.current += 1; // invalida el onend de la frase en curso
    detenerVoz(); // cancel(): la frase a medias se descarta, el índice se queda
    setAudio((actual) => ({ ...actual, pausado: true }));
  };

  const reanudar = () => {
    sesionRef.current += 1;
    const sesion = sesionRef.current;

    setAudio((actual) => ({ ...actual, pausado: false }));
    leerFrase(indiceFraseActual, frasesActuales, sesion);
  };

  const detener = () => {
    sesionRef.current += 1;
    detenerVoz();
    setAudio({ id: null, pausado: false });
    setFrasesActuales([]);
    setIndiceFraseActual(0);
  };

  const estadoDe = (id) => {
    if (audio.id !== id) return 'inactivo';
    return audio.pausado ? 'pausado' : 'sonando';
  };

  // Estado del botón de una parada: solo la parada abierta en Cronista puede
  // estar sonando, y su audio es el de la crónica completa ('completa').
  const estadoDePoi = (nombre) =>
    poiActivo === nombre ? estadoDe('completa') : 'inactivo';

  const progresoDe = (id) => {
    if (estadoDe(id) === 'inactivo') return null;
    if (frasesActuales.length <= 1) return null; // "Frase 1 de 1" es ruido
    return `Frase ${indiceFraseActual + 1} de ${frasesActuales.length}`;
  };

  const porcentajeDe = (id) => {
    if (estadoDe(id) === 'inactivo' || frasesActuales.length === 0) return 0;
    const pct = ((indiceFraseActual + 1) / frasesActuales.length) * 100;
    return Math.min(100, Math.round(pct));
  };

  const mensajeDeError = (error) => {
    // El análisis de foto encadena dos llamadas a Gemini y lleva su propio tope.
    if (error.name === 'TimeoutError' || error.name === 'AbortError') {
      return {
        titulo: 'El Cronista está ocupado',
        mensaje:
          'El análisis de la foto ha tardado demasiado. Espera unos segundos y vuelve a intentarlo.',
      };
    }

    // Presupuesto diario del respaldo de pago agotado: no es un fallo temporal.
    if (error.status === 402 || error.motivo === 'deepseek_presupuesto') {
      const p = error.presupuesto || {};
      if (p.motivo === 'sin_saldo') {
        return {
          titulo: 'Respaldo de pago agotado',
          mensaje:
            'La cuenta de DeepSeek no tiene saldo suficiente. Hasta que recargues, solo se usará Gemini.',
        };
      }
      return {
        titulo: 'Límite diario del respaldo',
        mensaje: `El respaldo de pago ha alcanzado el límite diario de ${
          p.maxEurDia ?? 3
        } EUR (gastado hoy: ${
          p.gastadoEurHoy ?? '?'
        } EUR). Se reinicia a medianoche${
          p.zonaHoraria ? ` (${p.zonaHoraria})` : ''
        }; mientras tanto solo se usará Gemini.`,
      };
    }

    // Gemini y el respaldo han fallado a la vez.
    if (error.motivo === 'respaldo') {
      return {
        titulo: 'El Cronista está ocupado',
        mensaje:
          'Gemini y el respaldo de pago no responden ahora mismo. Inténtalo de nuevo en unos minutos.',
      };
    }

    // La foto no se ha podido asociar con un lugar de Sevilla con seguridad.
    if (error.status === 422 && error.motivo === 'no_identificado') {
      const lista =
        Array.isArray(error.candidatos) && error.candidatos.length > 0
          ? ` Podría ser: ${error.candidatos.slice(0, 3).join(' o ')}.`
          : '';
      return {
        titulo: 'No reconozco el lugar',
        mensaje: `No he podido identificar el lugar de la foto con seguridad. Prueba con otra imagen o escribe una pista con el nombre del monumento.${lista}`,
      };
    }

    // Cuota agotada, saturado o demasiadas peticiones seguidas: el remedio es esperar.
    if (error.status === 429 || error.motivo === 'saturado') {
      return {
        titulo: 'El Cronista está ocupado',
        mensaje: 'El Cronista está ocupado, espera unos segundos.',
      };
    }

    // 503 (sin clave / servicio caído) o sin status (servidor apagado / sin red).
    if (error.status === 503 || !error.status) {
      return {
        titulo: 'El Cronista está incomunicado',
        mensaje:
          'El Cronista no ha podido conectar con sus archivos en este momento. Por favor, intenta la consulta de nuevo en unos minutos.',
      };
    }
    return {
      titulo: 'Algo se ha torcido',
      mensaje: 'El Cronista no ha podido redactar esta crónica. Prueba con otra consulta.',
    };
  };

  const handleBuscar = async (textoForzado) => {
    detener(); // si estaba hablando otro monumento, se corta y se empieza limpio
    setPoiActivo(null); // una búsqueda nueva suelta la parada activa

    const textoEscrito = (textoForzado ?? consulta).trim();

    // Con foto cargada y sin texto forzado (chips o rejilla) esto es un análisis
    // de imagen: lo escrito en el buscador viaja SOLO como pista, nunca como tema.
    const analizarFoto = Boolean(imagen) && textoForzado === undefined;
    const pistaFinal = (pista || (analizarFoto ? textoEscrito : '')).trim().slice(0, 160);

    if (!analizarFoto && !textoEscrito) {
      setResultado(null);
      setErrorApi(null);
      return;
    }

    setErrorApi(null);
    setAviso(null);
    setResultado(null); // el spinner ocupa el sitio de la tarjeta anterior
    setCargando(true);

    try {
      // La ficha del catálogo solo se envía si el texto buscado es el de esa
      // ficha: así un chip o una edición manual no arrastran datos viejos.
      const hitoParaEnviar =
        hitoElegido && hitoElegido.nombre_oficial === textoEscrito ? hitoElegido : null;

      const cuerpo = analizarFoto
        ? { imagen, ...(pistaFinal ? { pista: pistaFinal } : {}) }
        : { consulta: textoEscrito, ...(hitoParaEnviar ? { hito: hitoParaEnviar } : {}) };

      const respuesta = await fetch(`${API_URL}/api/cronica`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(cuerpo),
        // Solo el análisis de foto puede encadenar dos llamadas a Gemini y tardar
        // decenas de segundos; el texto conserva el comportamiento de siempre.
        ...(analizarFoto ? { signal: AbortSignal.timeout(95000) } : {}),
      });

      if (!respuesta.ok) {
        const detalle = await respuesta.json().catch(() => ({}));
        const fallo = new Error(detalle?.error || 'Error del servidor');
        fallo.status = respuesta.status;
        fallo.motivo = detalle?.motivo;
        fallo.candidatos = detalle?.candidatos;
        fallo.presupuesto = detalle?.presupuesto;
        throw fallo;
      }

      const cronica = await respuesta.json();
      if (!cronica?.nombre) throw new Error('respuesta sin nombre');

      setResultado(cronica);
    } catch (error) {
      console.warn('Consulta fallida:', error.message, '| status:', error.status);
      setErrorApi(mensajeDeError(error));
    } finally {
      setCargando(false);
    }
  };

  // Acepta la crónica como argumento: al abrir una parada desde la ruta, el
  // estado `resultado` todavía no está actualizado en este render.
  const textoCompleto = (cronica = resultado) => {
    if (!cronica) return '';
    const partes = [cronica.nombre + '.'];
    for (const sec of SECCIONES) {
      // Una entrada antigua de caché puede no tener 'arquitectura': se salta.
      if (!cronica[sec.campo]) continue;
      partes.push(`${quitarNumero(sec.titulo)}. ${cronica[sec.campo]}`);
    }
    return partes.join(' ');
  };

  // Audio de una parada. Bloquea el resto de botones mientras carga: dos
  // peticiones simultáneas a Gemini acaban en 429/503.
  const escucharPoi = async (poi, { mantenerMapa = false } = {}) => {
    if (cargandoAudioId) return;

    detener();
    setAvisoPoi(null);
    setCargandoAudioId(poi.nombre);

    try {
      const respuesta = await fetch(`${API_URL}/api/cronica`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ consulta: poi.nombre }),
      });

      if (!respuesta.ok) {
        const crudo = await respuesta.text().catch(() => '');
        let detalle = null;
        try {
          detalle = JSON.parse(crudo);
        } catch {
          // El servidor no siempre responde JSON (p. ej. un 502 del proxy).
        }
        const fallo = new Error(detalle?.error || `HTTP ${respuesta.status} ${crudo.slice(0, 200)}`);
        fallo.status = respuesta.status;
        fallo.motivo = detalle?.motivo;
        fallo.presupuesto = detalle?.presupuesto;
        throw fallo;
      }

      const cronica = await respuesta.json();

      // Se comporta como una búsqueda normal: la tarjeta de resultado con sus
      // cuatro bloques y su botón por sección. El audio arranca por el bloque 1.
      setResultado(cronica);
      setPoiActivo(poi.nombre);
      // Desde el popup del mapa se escucha sin abandonar la pestaña de ruta.
      if (!mantenerMapa) setVista('cronista');
      reproducir('completa', textoCompleto(cronica));
    } catch (error) {
      console.error('Audio de la parada falló:', error);
      setAvisoPoi(
        error.status === 402 || error.motivo === 'respaldo'
          ? error.message
          : error.status === 429 || error.motivo === 'saturado'
            ? 'El Cronista está ocupado, espera unos segundos.'
            : `No he podido leer "${poi.nombre}". ${error.message}`
      );
    } finally {
      setCargandoAudioId(null);
    }
  };

  // Alterna play/pausa/reanudar de una parada. El mapa lo usa con
  // mantenerMapa=true para no cambiar de pestaña; la lista de paradas no.
  const alternarAudioPoi = (poi, { mantenerMapa = false } = {}) => {
    const estado = estadoDePoi(poi.nombre);
    if (estado === 'sonando') {
      pausar();
      return;
    }
    if (estado === 'pausado') {
      reanudar();
      return;
    }
    escucharPoi(poi, { mantenerMapa });
  };

  const intercambiarExtremos = () => {
    setOrigenTexto(destinoTexto);
    setDestinoTexto(origenTexto);
    setOrigenSel(destinoSel);
    setDestinoSel(origenSel);
  };

  // Volver a la portada limpia: corta la lectura y descarta la crónica abierta,
  // pero NO toca la ruta generada (vive en su propio estado y pestaña).
  const volverAlaPortada = () => {
    detener();
    setVista('cronista');
    setResultado(null);
    setConsulta('');
    setImagen(null);
    setErrorApi(null);
    setAviso(null);
    setPoiActivo(null);
  };

  // Navegación por teclado entre pestañas (patrón WAI-ARIA: flechas).
  const alPulsarTeclaTab = (evento) => {
    if (evento.key !== 'ArrowRight' && evento.key !== 'ArrowLeft') return;
    evento.preventDefault();
    const siguiente = vista === 'cronista' ? 'ruta' : 'cronista';
    setVista(siguiente);
    document.getElementById(`tab-${siguiente}`)?.focus();
  };

  const trazarRuta = async () => {
    const textoOrigen = origenTexto.trim();
    const textoDestino = destinoTexto.trim();

    if (!textoOrigen || !textoDestino) {
      setErrorRuta('Escribe un origen y un destino.');
      return;
    }

    setErrorRuta(null);
    setRuta(null);
    setCargandoRuta(true);

    try {
      const origen = origenSel || (await geocodificar(textoOrigen));
      if (!origen) throw new Error('origen no encontrado');

      const destino = destinoSel || (await geocodificar(textoDestino));
      if (!destino) throw new Error('destino no encontrado');

      const respuesta = await fetch(`${API_URL}/api/ruta`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          origen: { lat: origen.lat, lon: origen.lon },
          destino: { lat: destino.lat, lon: destino.lon },
          nombreOrigen: origen.nombre,
          nombreDestino: destino.nombre,
        }),
      });

      if (!respuesta.ok) {
        const detalle = await respuesta.json().catch(() => ({}));
        throw new Error(detalle?.error || `HTTP ${respuesta.status}`);
      }

      const datos = await respuesta.json();
      console.log('Datos de ruta recibidos:', datos);
      setRuta(datos);
      guardarEnDisco(CLAVE_RUTA, datos);
      guardarEnDisco(CLAVE_ORIGEN, origen.nombre || origenTexto);
      guardarEnDisco(CLAVE_DESTINO, destino.nombre || destinoTexto);
    } catch (error) {
      console.warn('Ruta fallida:', error.message);
      // Si el backend explica el motivo (cuota agotada, etc.), se muestra tal cual.
      setErrorRuta(
        error.message && !/^HTTP /.test(error.message)
          ? error.message
          : 'No he podido trazar la ruta. Revisa los nombres de los lugares e inténtalo de nuevo.'
      );
    } finally {
      setCargandoRuta(false);
    }
  };

  // Filtrado en cliente de la rejilla editorial: instantáneo, sin red.
  const visibles =
    filtroEpoca === 'todos'
      ? ENCLAVES
      : ENCLAVES.filter((enclave) => enclave.filtros.includes(filtroEpoca));

  return (
    <div className="min-h-screen bg-albero pb-10">
      <header className="sticky top-0 z-30 border-b border-carbon/10 bg-albero/95 backdrop-blur">
        <div className="mx-auto flex max-w-3xl flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3">
          <button
            onClick={volverAlaPortada}
            className="flex min-w-0 flex-1 items-center gap-3 text-left"
          >
            <span className="grid h-11 w-11 shrink-0 place-items-center rounded-xl bg-terracota text-white shadow-md">
              <Landmark size={22} aria-hidden="true" />
            </span>
            <span className="min-w-0">
              <span className="block truncate font-serif text-lg font-bold leading-none text-carbon">
                Cronista de Sevilla
              </span>
              <span className="mt-1 block truncate text-[9px] font-semibold uppercase tracking-[0.16em] text-carbon/60">
                Historiador · Guía oficial · Erudito de la ciudad
              </span>
            </span>
          </button>

          <div
            role="tablist"
            aria-label="Vistas del Cronista"
            onKeyDown={alPulsarTeclaTab}
            className="order-3 flex w-full gap-1 rounded-full border border-carbon/15 bg-white p-1 shadow-sm sm:order-none sm:w-auto"
          >
            <button
              role="tab"
              id="tab-cronista"
              aria-selected={vista === 'cronista'}
              aria-controls="panel-cronista"
              tabIndex={vista === 'cronista' ? 0 : -1}
              onClick={() => setVista('cronista')}
              className={claseTab(vista === 'cronista')}
            >
              <Search size={13} aria-hidden="true" />
              Cronista
            </button>
            <button
              role="tab"
              id="tab-ruta"
              aria-selected={vista === 'ruta'}
              aria-controls="panel-ruta"
              tabIndex={vista === 'ruta' ? 0 : -1}
              onClick={() => setVista('ruta')}
              className={claseTab(vista === 'ruta')}
            >
              <MapPin size={13} aria-hidden="true" />
              Ruta guiada
            </button>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-3xl px-4 pt-8">
        <section
          id="panel-ruta"
          role="tabpanel"
          aria-labelledby="tab-ruta"
          hidden={vista !== 'ruta'}
        >
            <div className="mb-6 overflow-hidden rounded-2xl border border-carbon/10 bg-white shadow-lg">
              <div className="flex items-start justify-between gap-3 border-b border-carbon/10 px-4 py-3">
                <div className="flex items-start gap-2">
                  <MapIcon size={16} className="mt-0.5 shrink-0 text-terracota" aria-hidden="true" />
                  <p className="font-serif text-sm font-bold leading-snug text-carbon">
                    Mi ruta a medida con el Cronista
                  </p>
                </div>
                <button
                  onClick={() => setVista('cronista')}
                  className="rounded-full p-1 text-carbon/50 transition hover:bg-albero hover:text-carbon"
                  aria-label="Cerrar el planificador"
                >
                  <X size={16} aria-hidden="true" />
                </button>
              </div>

              <div className="px-4 pb-4 pt-3">
                <p className="mb-4 text-xs leading-relaxed text-carbon/70">
                  Elija un punto de inicio y un destino: el Cronista traza la ruta a pie, descubre
                  plazas, museos, monumentos y puentes en el camino, y narra la crónica de cada
                  parada.
                </p>

                <span className="mb-4 inline-flex items-center gap-1.5 rounded-full bg-terracota px-3 py-1.5 text-[10px] font-semibold uppercase tracking-[0.1em] text-white shadow-sm">
                  <MapPin size={12} aria-hidden="true" />
                  Mi ruta a medida
                </span>

                <div className="mb-1">
                  <AutocompleteInput
                    id="origen"
                    label="Punto de inicio"
                    placeholder="Catedral, Triana, un hotel, una calle..."
                    valor={origenTexto}
                    onTexto={(texto) => {
                      setOrigenTexto(texto);
                      setOrigenSel(null);
                    }}
                    onSelect={(lugar) => {
                      setOrigenSel(lugar);
                      setOrigenTexto(lugar.nombre);
                    }}
                  />
                </div>

                <div className="relative z-10 -mt-1 mb-2 flex justify-end">
                  <button
                    onClick={intercambiarExtremos}
                    className="grid h-8 w-8 place-items-center rounded-full border border-carbon/15 bg-white text-carbon/70 shadow-sm transition hover:bg-albero hover:text-terracota"
                    aria-label="Intercambiar origen y destino"
                  >
                    <ArrowUpDown size={14} aria-hidden="true" />
                  </button>
                </div>

                <AutocompleteInput
                  id="destino"
                  label="Destino"
                  placeholder="Plaza de España, el Alamillo, la Cartuja..."
                  valor={destinoTexto}
                  onTexto={(texto) => {
                    setDestinoTexto(texto);
                    setDestinoSel(null);
                  }}
                  onSelect={(lugar) => {
                    setDestinoSel(lugar);
                    setDestinoTexto(lugar.nombre);
                  }}
                />

                <button
                  onClick={trazarRuta}
                  disabled={cargandoRuta}
                  className="mt-4 inline-flex w-full items-center justify-center gap-2 rounded-full bg-terracota px-6 py-3 font-semibold text-white shadow-md transition hover:bg-terracota/90 disabled:cursor-wait disabled:opacity-60"
                >
                  <MapIcon size={15} aria-hidden="true" />
                  {cargandoRuta ? 'Trazando…' : 'Crear ruta con el Cronista'}
                </button>
              </div>
            </div>

            {errorRuta && (
              <div
                className="mb-6 rounded-2xl border-l-4 border-terracota bg-white p-5 shadow-lg"
                role="alert"
              >
                <p className="mb-1 font-serif font-bold text-terracota">Ruta no disponible</p>
                <p className="text-sm leading-relaxed text-carbon/75">{errorRuta}</p>
              </div>
            )}

            {cargandoRuta && (
              <div
                className="mb-6 rounded-2xl border-t-4 border-terracota bg-white p-8 text-center shadow-lg"
                role="status"
                aria-live="polite"
              >
                <div className="mx-auto mb-4 h-10 w-10 animate-spin rounded-full border-4 border-carbon/10 border-t-terracota" />
                <p className="animate-pulse font-medium text-carbon">Dibujando la ruta a pie…</p>
                <p className="mt-1 text-xs text-carbon/70">Puede tardar hasta medio minuto.</p>
              </div>
            )}

            {ruta && (
              <article className="rounded-2xl border-t-4 border-terracota bg-white p-6 shadow-lg">
                <h2 className="mb-1 font-serif text-2xl font-bold text-terracota">Ruta a pie</h2>
                <p className="mb-4 text-sm text-carbon/75">
                  {ruta.rutaBase.distancia} m · {Math.round(ruta.rutaBase.duracion / 60)} min ·{' '}
                  {ruta.pois.length} paradas
                </p>

                <MapaRuta
                  ruta={ruta}
                  visible={vista === 'ruta'}
                  onEscuchar={(poi) => alternarAudioPoi(poi, { mantenerMapa: true })}
                  estadoPoi={estadoDePoi}
                  cargandoAudioId={cargandoAudioId}
                />

                {ruta.fuente === 'cache_cercana' && (
                  <p className="mb-3 rounded-xl border border-azulejo/30 bg-white p-3 text-xs leading-relaxed text-azulejo">
                    Ruta reutilizada de una búsqueda cercana (mismos extremos a menos de 150 m):
                    los nombres de las paradas son los de la consulta original.
                  </p>
                )}

                <div className="mb-2 flex items-center justify-between gap-2">
                  <h3 className="font-serif text-[11px] font-bold uppercase tracking-[0.14em] text-carbon/70">
                    Paradas
                  </h3>
                  <button
                    onClick={() => detener()}
                    className="rounded-full bg-carbon/10 px-3 py-1.5 text-sm transition hover:bg-carbon/20"
                    aria-label="Detener la lectura"
                  >
                    <Square size={12} aria-hidden="true" /> Detener
                  </button>
                </div>

                {avisoPoi && <p className="mb-2 text-sm text-terracota">{avisoPoi}</p>}

                {ruta.aviso && (
                  <div className="mb-3 rounded-xl border border-amber-200 bg-amber-50 p-3 text-xs leading-relaxed text-carbon/80">
                    {ruta.aviso === 'cuota' &&
                      'El servicio de rutas ha agotado su cuota: la lista puede estar incompleta. Inténtalo más tarde.'}
                    {ruta.aviso === 'credenciales' &&
                      'La clave del servicio de rutas no es válida: la lista puede estar incompleta.'}
                    {ruta.aviso === 'endpoint' &&
                      'El proveedor de rutas ha cambiado su API: la lista puede estar incompleta hasta que se actualice el servidor.'}
                  </div>
                )}

                {ruta.pois.length === 0 ? (
                  <p className="rounded-xl bg-albero p-4 text-sm leading-relaxed text-carbon/75">
                    No se han encontrado puntos de interés en este trayecto. Prueba con otra ruta.
                  </p>
                ) : (
                  <div className="grid gap-2">
                    {ruta.pois.map((poi, indice) => (
                      <div
                        key={`${poi.nombre}-${indice}`}
                        className="flex min-w-0 items-center justify-between gap-3 rounded-xl border border-carbon/10 bg-white p-3 shadow-sm"
                      >
                        <div className="flex min-w-0 items-center gap-3">
                          <span
                            className={`grid h-7 w-7 shrink-0 place-items-center rounded-full border-2 border-white text-[11px] font-bold text-white shadow-sm ${
                              poi.tipo === 'origen'
                                ? 'bg-carbon'
                                : poi.tipo === 'destino'
                                  ? 'bg-azulejo'
                                  : 'bg-terracota'
                            }`}
                            aria-hidden="true"
                          >
                            {indice + 1}
                          </span>
                          <div className="min-w-0">
                            <p className="truncate font-medium text-carbon" title={poi.nombre}>
                              {poi.nombre}
                            </p>
                            <p className="text-[10px] uppercase tracking-[0.14em] text-carbon/60">
                              {etiquetaTipo(poi.tipo)} ·{' '}
                              {poi.desvio === 0 ? 'en ruta' : `+${poi.desvio} m`}
                            </p>
                          </div>
                        </div>

                        <button
                          onClick={() => alternarAudioPoi(poi)}
                          disabled={Boolean(cargandoAudioId)}
                          className={`inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-3 py-1.5 text-sm transition disabled:cursor-not-allowed disabled:opacity-40 ${
                            estadoDePoi(poi.nombre) === 'inactivo'
                              ? 'bg-carbon/10 text-carbon hover:bg-carbon/20'
                              : 'bg-terracota text-white hover:bg-terracota/90'
                          }`}
                          aria-label={`Escuchar ${poi.nombre}`}
                        >
                          {cargandoAudioId === poi.nombre ? (
                            <>
                              <Loader2 size={13} className="animate-spin" aria-hidden="true" />
                              Cargando…
                            </>
                          ) : estadoDePoi(poi.nombre) === 'sonando' ? (
                            <>
                              <Pause size={13} aria-hidden="true" />
                              Pausar
                            </>
                          ) : estadoDePoi(poi.nombre) === 'pausado' ? (
                            <>
                              <Play size={13} aria-hidden="true" />
                              Reanudar
                            </>
                          ) : (
                            <>
                              <Volume2 size={13} aria-hidden="true" />
                              Escuchar
                            </>
                          )}
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </article>
            )}
          </section>

        <section
          id="panel-cronista"
          role="tabpanel"
          aria-labelledby="tab-cronista"
          hidden={vista !== 'cronista'}
        >
          <div className="relative overflow-hidden rounded-3xl bg-carbon px-5 py-8 shadow-xl sm:px-9 sm:py-11">
            <div
              className="pointer-events-none absolute inset-x-0 top-0 h-px bg-gradient-to-r from-transparent via-terracota/70 to-transparent"
              aria-hidden="true"
            />
            <div
              className="pointer-events-none absolute -right-20 -top-20 h-56 w-56 rounded-full bg-terracota/10 blur-2xl"
              aria-hidden="true"
            />

            <p className="text-[10px] font-semibold uppercase tracking-[0.3em] text-albero/50">
              Archivo histórico · Sevilla
            </p>
            <h1 className="mt-3 font-serif text-3xl font-bold leading-[1.08] text-albero sm:text-[2.7rem]">
              <button
                type="button"
                onClick={volverAlaPortada}
                className="cursor-pointer rounded text-left transition hover:text-albero/80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-terracota/70"
                aria-label="Volver a la portada del Cronista"
              >
                Cronista de Sevilla
              </button>
            </h1>
            <p className="mt-3 max-w-xl text-sm leading-relaxed text-albero/75">
              Interrogue al historiador sobre cualquier calle, monumento, personaje o leyenda, desde
              la Híspalis romana hasta la Sevilla contemporánea. Cada crónica separa la tradición de
              lo que está respaldado por los archivos.
            </p>

            <div className="mt-6 flex items-center gap-2 rounded-2xl border border-albero/15 bg-albero/10 p-2 backdrop-blur">
              <button
                onClick={() => camaraRef.current?.click()}
                className="grid h-10 w-10 shrink-0 place-items-center rounded-full border border-albero/20 bg-albero/10 text-albero/80 transition hover:bg-albero/20"
                aria-label="Hacer una foto con la cámara"
              >
                <Camera size={18} aria-hidden="true" />
              </button>
              <button
                onClick={() => galeriaRef.current?.click()}
                className="hidden h-10 w-10 shrink-0 place-items-center rounded-full border border-albero/20 bg-albero/10 text-albero/80 transition hover:bg-albero/20 sm:grid"
                aria-label="Elegir una foto de la galería"
              >
                <ImageIcon size={18} aria-hidden="true" />
              </button>

              <BuscadorPredictivo
                valor={consulta}
                onTexto={(texto) => {
                  setConsulta(texto);
                  setHitoElegido(null);
                }}
                onElegir={(texto, seleccion) => {
                  // Si viene del catálogo (tiene id) se guarda su ficha.
                  setHitoElegido(seleccion && seleccion.id ? seleccion : null);
                  setConsulta(texto);
                  handleBuscar(texto);
                }}
                onSubmit={() => handleBuscar()}
              />

              <button
                onClick={() => handleBuscar()}
                disabled={cargando}
                className="grid h-10 w-10 shrink-0 place-items-center rounded-full bg-terracota text-white shadow-md transition hover:bg-terracota/90 disabled:cursor-wait disabled:opacity-60"
                aria-label="Consultar al Cronista"
              >
                <Send size={17} aria-hidden="true" />
              </button>

              <input
                ref={camaraRef}
                type="file"
                accept="image/*"
                capture="environment"
                className="hidden"
                onChange={alElegirImagen}
              />
              <input
                ref={galeriaRef}
                type="file"
                accept="image/*"
                className="hidden"
                onChange={alElegirImagen}
              />
            </div>
            <p className="mt-2 text-[10px] leading-relaxed text-albero/45">
              Enter para enviar · lectura en español con pausa, reanudar y detener
            </p>

            <div className="mt-5 flex flex-wrap gap-2">
              {CONSULTAS_RAPIDAS.map((texto) => (
                <button
                  key={texto}
                  onClick={() => {
                    setConsulta(texto);
                    handleBuscar(texto);
                  }}
                  className="rounded-full border border-albero/20 bg-albero/5 px-3 py-1.5 text-[10px] font-medium uppercase tracking-[0.08em] text-albero/80 transition hover:border-terracota/60 hover:bg-albero/15 hover:text-albero"
                >
                  {texto}
                </button>
              ))}
            </div>
          </div>

            {imagen && (
              <div className="mt-6 rounded-2xl border border-carbon/10 bg-white p-3 shadow-sm">
                <div className="flex items-center gap-3">
                  <img
                    src={imagen}
                    alt="Vista previa de la foto"
                    className="h-16 w-16 rounded-xl border border-gray-300 object-cover"
                  />
                  <div className="min-w-0 flex-1 text-sm text-carbon/75">
                    <p>Foto lista para analizar.</p>
                    <button
                      onClick={quitarImagen}
                      className="underline hover:text-carbon"
                    >
                      Quitar foto
                    </button>
                  </div>
                </div>

                <div className="mt-3 flex flex-col gap-2 sm:flex-row sm:items-center">
                  <input
                    type="text"
                    value={pista}
                    maxLength={160}
                    onChange={(evento) => setPista(evento.target.value)}
                    onKeyDown={(evento) => {
                      if (evento.key === 'Enter') handleBuscar();
                    }}
                    placeholder="Pista opcional: calle, zona, plaza o detalle..."
                    aria-label="Pista opcional para identificar la foto"
                    className="min-w-0 flex-1 rounded-xl border border-gray-300 bg-white px-3 py-2 text-sm shadow-sm placeholder:text-carbon/40 focus:border-transparent focus:outline-none focus:ring-2 focus:ring-azulejo"
                  />
                  <button
                    onClick={() => handleBuscar()}
                    disabled={cargando}
                    className="inline-flex shrink-0 items-center justify-center gap-2 rounded-full bg-terracota px-4 py-2 text-sm font-semibold text-white shadow-md transition hover:bg-terracota/90 disabled:cursor-wait disabled:opacity-60"
                  >
                    <Send size={14} aria-hidden="true" />
                    Analizar foto
                  </button>
                </div>
                <p className="mt-1.5 text-[10px] leading-relaxed text-carbon/55">
                  La pista solo ayuda a identificar la imagen; no sustituye al análisis.
                </p>
              </div>
            )}

            {aviso && (
              <div className="mt-6 rounded-xl border border-azulejo/30 bg-white p-3 text-sm text-azulejo">
                {aviso}
              </div>
            )}

            {cargando && (
              <div
                className="mt-6 rounded-2xl border-t-4 border-terracota bg-white p-8 text-center shadow-lg"
                role="status"
                aria-live="polite"
              >
                <div className="mx-auto mb-4 h-10 w-10 animate-spin rounded-full border-4 border-carbon/10 border-t-terracota" />
                <p className="animate-pulse font-medium text-carbon">
                  {imagen ? 'Analizando imagen…' : 'El Cronista está redactando…'}
                </p>
                <p className="mt-1 text-xs text-carbon/70">Puede tardar unos segundos.</p>
              </div>
            )}

            {errorApi && (
              <div
                className="mt-6 rounded-2xl border-l-4 border-terracota bg-white p-5 shadow-lg"
                role="alert"
              >
                <p className="mb-1 font-serif font-bold text-terracota">{errorApi.titulo}</p>
                <p className="text-sm leading-relaxed text-carbon/75">{errorApi.mensaje}</p>
                <button
                  onClick={() => handleBuscar()}
                  disabled={cargando}
                  className="mt-3 text-sm font-semibold text-terracota underline disabled:opacity-50"
                >
                  Reintentar
                </button>
              </div>
            )}

            {resultado ? (
              <article className="mt-8 rounded-2xl border-t-4 border-terracota bg-white p-6 shadow-lg">
                <div className="mb-6 border-b border-carbon/10 pb-5">
                  <h2 className="font-serif text-3xl font-bold text-terracota">
                    <span className="inline-flex items-center gap-2"><Landmark size={24} aria-hidden="true" />{resultado.nombre}</span>
                  </h2>

                  {/* Escucha completa arriba: visible sin hacer scroll, y sin
                      duplicar el control que ya tiene cada apartado. */}
                  <div className="mt-4">
                    <ControlAudio
                      grande
                      etiqueta="Escuchar Crónica Completa"
                      estado={estadoDe('completa')}
                      progreso={progresoDe('completa')}
                      porcentaje={porcentajeDe('completa')}
                      onEscuchar={() => reproducir('completa', textoCompleto())}
                      onPausar={pausar}
                      onReanudar={reanudar}
                      onDetener={detener}
                    />
                  </div>
                </div>

                {SECCIONES.filter((sec) => Boolean(resultado[sec.campo])).map((sec, i, lista) => (
                  <section key={sec.id} className={i < lista.length - 1 ? 'mb-6' : ''}>
                    <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                      <h3 className="min-w-0 font-serif text-lg font-bold text-carbon sm:text-xl">
                        {sec.titulo}
                      </h3>
                      <ControlAudio
                        estado={estadoDe(sec.id)}
                        progreso={progresoDe(sec.id)}
                        onEscuchar={() =>
                          reproducir(
                            sec.id,
                            `${quitarNumero(sec.titulo)}. ${resultado[sec.campo]}`
                          )
                        }
                        onPausar={pausar}
                        onReanudar={reanudar}
                        onDetener={detener}
                      />
                    </div>
                    {/* El modelo separa las etapas y los espacios con doble
                        salto de línea: cada bloque se pinta como párrafo. */}
                    {(resultado[sec.campo] || '')
                      .split(/\n{2,}/)
                      .filter((parrafo) => parrafo.trim())
                      .map((parrafo, indice) => (
                        <p
                          key={indice}
                          className={`${sec.italic ? 'italic ' : ''}leading-relaxed text-carbon/75 ${
                            indice > 0 ? 'mt-3' : ''
                          }`}
                        >
                          {parrafo.trim()}
                        </p>
                      ))}
                  </section>
                ))}
              </article>
            ) : (
              <div className="mt-8 space-y-6">
                <button
                  onClick={() => setVista('ruta')}
                  className="group flex w-full items-center gap-4 rounded-2xl border border-carbon/10 border-t-4 border-t-azulejo bg-white p-4 text-left shadow-sm transition hover:bg-albero"
                >
                  <span className="grid h-11 w-11 shrink-0 place-items-center rounded-full bg-albero text-terracota">
                    <MapPin size={18} aria-hidden="true" />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block text-[9px] font-semibold uppercase tracking-[0.18em] text-carbon/50">
                      Planificador
                    </span>
                    <span className="mt-0.5 block font-serif text-lg font-bold text-carbon">
                      Mi ruta a medida
                    </span>
                    <span className="mt-1 block text-xs leading-relaxed text-carbon/70">
                      Elija origen y destino: el Cronista añade las paradas de interés que
                      encuentre a su paso, con la crónica narrada de cada una.
                    </span>
                  </span>
                  <Sparkles size={16} className="shrink-0 text-azulejo" aria-hidden="true" />
                </button>

                <div>
                  <div className="flex items-end justify-between gap-3">
                    <h2 className="font-serif text-2xl font-bold leading-tight text-carbon">
                      Enclaves y sugerencias
                    </h2>
                    <span className="shrink-0 text-[10px] uppercase tracking-[0.16em] text-carbon/50">
                      {visibles.length} fichas
                    </span>
                  </div>

                  <div className="mt-4 flex flex-wrap gap-2" role="group" aria-label="Filtrar por época o zona">
                    {FILTROS_ENCLAVES.map((filtro) => (
                      <button
                        key={filtro.id}
                        onClick={() => setFiltroEpoca(filtro.id)}
                        aria-pressed={filtroEpoca === filtro.id}
                        className={`rounded-full border px-3 py-1.5 text-[10px] font-semibold uppercase tracking-[0.08em] transition ${
                          filtroEpoca === filtro.id
                            ? 'border-terracota bg-terracota text-white'
                            : 'border-carbon/15 bg-white text-carbon/70 hover:border-terracota/40 hover:text-carbon'
                        }`}
                      >
                        {filtro.etiqueta}
                      </button>
                    ))}
                  </div>

                  <div className="mt-5 grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
                    {visibles.map((enclave) => (
                      <article
                        key={enclave.id}
                        className="flex flex-col rounded-2xl border border-carbon/10 border-t-4 border-t-terracota bg-white p-5 shadow-sm transition hover:shadow-md"
                      >
                        <p className="text-[9px] font-semibold uppercase tracking-[0.16em] text-carbon/50">
                          {enclave.epoca} · {enclave.zona}
                        </p>
                        <h3 className="mt-2 font-serif text-xl font-bold leading-snug text-carbon">
                          {enclave.titulo}
                        </h3>
                        <p className="mt-2 text-xs leading-relaxed text-carbon/70">
                          {enclave.descripcion}
                        </p>

                        <div className="mt-4 rounded-lg border border-dashed border-carbon/20 bg-albero/70 p-3">
                          <p className="flex items-center gap-1.5 text-[9px] font-semibold uppercase tracking-[0.16em] text-terracota">
                            <BookOpen size={11} aria-hidden="true" />
                            Clave de archivo
                          </p>
                          <p className="mt-1 text-[11px] leading-relaxed text-carbon/70">
                            {enclave.clave}
                          </p>
                        </div>

                        <button
                          onClick={() => {
                            setConsulta(enclave.consulta);
                            handleBuscar(enclave.consulta);
                          }}
                          className="mt-4 inline-flex items-center gap-1.5 self-start text-[10px] font-semibold uppercase tracking-[0.1em] text-terracota transition hover:text-terracota/80"
                        >
                          <Search size={12} aria-hidden="true" />
                          Consultar crónica
                        </button>
                      </article>
                    ))}
                  </div>

                  {visibles.length === 0 && (
                    <p className="mt-5 rounded-xl border border-carbon/10 bg-white p-4 text-sm text-carbon/70">
                      No hay fichas para este filtro.
                    </p>
                  )}
                </div>

                <div className="flex items-start gap-3 rounded-2xl border border-carbon/10 bg-white/70 p-4">
                  <span className="shrink-0 text-terracota" aria-hidden="true">
                    <Camera size={16} className="text-terracota" aria-hidden="true" />
                  </span>
                  <p className="text-[11px] leading-relaxed text-carbon/70">
                    <strong className="font-semibold text-carbon">Consejo del Cronista:</strong>{' '}
                    para identificar un enclave, fotografíe de frente el detalle (azulejo, placa,
                    escudo o capitel) con buena luz.
                  </p>
                </div>
              </div>
            )}
          </section>
      </main>

    </div>
  );
}

export default App;
