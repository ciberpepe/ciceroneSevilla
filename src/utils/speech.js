// Lectura en voz alta con la API nativa del navegador (speechSynthesis).
// Sin librerías, sin API externa, sin backend.
//
// El navegador tiene UN solo canal de voz: sólo suena una cosa a la vez.
// El token evita que el "onend" de un texto ya cancelado machaque el estado
// de la reproducción siguiente.

let tokenActual = 0;

const soportado = () => typeof window !== 'undefined' && 'speechSynthesis' in window;

// ---------------------------------------------------------------------------
// Elección de voz: cada navegador ofrece un catálogo distinto (Edge trae
// voces "Online (Natural)", Chrome las de Google, Firefox las del sistema).
// Se puntúan todas y se queda la mejor; sin español, se usa la del navegador.
// ---------------------------------------------------------------------------
let vozElegida = null;
let esperandoVoces = false;

const esEspanol = (idioma) => /^es([-_]|$)/i.test(idioma || '');

function puntuarVoz(voz) {
  const idioma = (voz.lang || '').toLowerCase().replace('_', '-');
  const nombre = (voz.name || '').toLowerCase();
  if (!esEspanol(idioma)) return -1;

  let puntos = 0;
  if (idioma === 'es-es') puntos += 100;
  else puntos += 55; // es-419, es-MX, es-US…

  // Voces naturales/neuronales (Edge) y las de Google (Chrome)
  if (/natural|neural|enhanced|premium/.test(nombre)) puntos += 45;
  if (/online/.test(nombre)) puntos += 20;
  if (/google/.test(nombre)) puntos += 30;
  if (/microsoft|helena|elvira|álvaro|alvaro|pablo|lucía|lucia|mónica|monica|ximena|dalia|jorge|estrella|abril|triana/.test(nombre)) {
    puntos += 12;
  }

  // Voces robóticas o de otro acento cuando hay alternativas válidas
  if (/espeak|pico|festival|mbrola|compact|sapi4/.test(nombre)) puntos -= 80;
  if (/estados unidos|méxico|mexico|argentina|colombia|chile|latinoam/.test(nombre)) puntos -= 25;

  return puntos;
}

// Devuelve la mejor voz disponible o null si el navegador aún no las ha dado.
export function elegirVozEspanola() {
  if (!soportado()) return null;

  const voces = window.speechSynthesis.getVoices() || [];
  if (voces.length === 0) {
    // Firefox y algunos Chrome entregan la lista vacía hasta el evento
    // "voiceschanged". Se reintenta una sola vez para la próxima locución.
    if (!esperandoVoces) {
      esperandoVoces = true;
      const alCargar = () => {
        esperandoVoces = false;
        window.speechSynthesis.removeEventListener('voiceschanged', alCargar);
        elegirVozEspanola();
      };
      window.speechSynthesis.addEventListener('voiceschanged', alCargar);
      setTimeout(() => {
        if (!esperandoVoces) return;
        esperandoVoces = false;
        window.speechSynthesis.removeEventListener('voiceschanged', alCargar);
        elegirVozEspanola();
      }, 3000);
    }
    return null;
  }

  let mejor = null;
  let mejoresPuntos = -1;
  for (const voz of voces) {
    const puntos = puntuarVoz(voz);
    if (puntos > mejoresPuntos) {
      mejoresPuntos = puntos;
      mejor = voz;
    }
  }

  vozElegida = mejoresPuntos >= 0 ? mejor : null;
  esperandoVoces = false;
  return vozElegida;
}

// Para depurar y para las pruebas: qué voz se está usando.
export function infoVozActual() {
  if (!vozElegida) return null;
  return { nombre: vozElegida.name, idioma: vozElegida.lang };
}

// Limpieza solo para la locución: el texto de pantalla no se toca.
// Convierte rayas y puntos suspensivos en pausas naturales y separa signos
// pegados a una mayúscula sin romper decimales ("1.716 m" sigue intacto).
function limpiarParaVoz(texto) {
  return (texto || '')
    .replace(/[*_#`>]/g, '')
    .replace(/[—–]/g, ', ')
    .replace(/…/g, '.')
    .replace(/([.!?])(?=[A-ZÁÉÍÓÚÑÜ¿¡])/g, '$1 ')
    .replace(/\s+([,.;:!?])/g, '$1') // "Hola , mundo" -> "Hola, mundo"
    .replace(/\s+/g, ' ')
    .trim();
}

// Divide un texto largo en frases. Chromium corta o ignora locuciones largas,
// así que encolamos frase a frase: eso es lo que hace fiable la pausa.
export function trocearTexto(texto) {
  const limpio = (texto || '').replace(/\s+/g, ' ').trim();
  if (!limpio) return [];

  const frases = [];
  const re = /[^.!?]+[.!?]+/g;
  let ultimo = 0;
  let m;

  while ((m = re.exec(limpio)) !== null) {
    frases.push(m[0].trim());
    ultimo = re.lastIndex;
  }

  // El regex se come cualquier cola sin puntuación ("Hola. Adiós" -> solo "Hola.").
  const resto = limpio.slice(ultimo).trim();
  if (resto) frases.push(resto);

  return frases.filter((frase) => frase.length > 0);
}

// Reproduce `texto` desde el principio, cortando lo que sonara antes.
// onFin sólo se llama si ESTE texto termina de forma natural (no si lo cortas).
export function hablarTexto(texto, { onFin } = {}) {
  if (!soportado() || !texto) return;

  const frase = limpiarParaVoz(texto);
  if (!frase) return;

  const miToken = ++tokenActual; // invalida el anterior ANTES de cancelarlo
  window.speechSynthesis.cancel();

  // Chrome puede quedarse "en pausa" tras cancelar: si no lo desbloqueamos,
  // la siguiente locución no arranca. resume() sin cola es inofensivo.
  if (window.speechSynthesis.paused) window.speechSynthesis.resume();

  const utterance = new window.SpeechSynthesisUtterance(frase);
  const voz = vozElegida || elegirVozEspanola();
  if (voz) utterance.voice = voz;
  utterance.lang = voz?.lang || 'es-ES';
  utterance.rate = 0.95;
  utterance.pitch = 1;

  const terminar = () => {
    if (miToken !== tokenActual) return; // era un texto viejo: se ignora
    tokenActual += 1;
    if (onFin) onFin();
  };
  utterance.onend = terminar;
  utterance.onerror = terminar;

  window.speechSynthesis.speak(utterance);
}

// Pausa: se implementa cortando (cancel) y guardando el índice en React.
// La pausa nativa (pause/resume) es justo lo que falla en Chromium con textos
// largos, así que aquí ya no se usa.
export function detenerVoz() {
  if (!soportado()) return;
  tokenActual += 1;
  window.speechSynthesis.cancel();
}
