import { useEffect, useRef, useState } from 'react';
import L from 'leaflet';
import { Layers, Loader2, Maximize2, Minimize2, Pause, Play, Volume2 } from 'lucide-react';
import { MapContainer, Marker, Polyline, Popup, TileLayer, useMap } from 'react-leaflet';

// Capas públicas sin clave. Si una falla, se vuelve a OpenStreetMap.
const CAPAS = {
  osm: {
    nombre: 'Mapa',
    url: 'https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png',
    atribucion:
      '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
    maxZoom: 19,
  },
  relieve: {
    nombre: 'Relieve',
    url: 'https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png',
    atribucion:
      '&copy; OpenStreetMap · <a href="https://opentopomap.org">OpenTopoMap</a> (CC-BY-SA)',
    maxZoom: 17,
  },
  satelite: {
    nombre: 'Satélite',
    url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
    atribucion: 'Teselas &copy; Esri, Maxar, Earthstar Geographics',
    maxZoom: 19,
  },
};

// Un icono por número y estilo; reutilizarlos evita recrear el DOM en cada render.
const cacheIconos = new Map();

function iconoNumero(numero, clase) {
  const clave = `${numero}-${clase}`;
  if (!cacheIconos.has(clave)) {
    cacheIconos.set(
      clave,
      L.divIcon({
        className: 'marcador-parada-caja',
        html: `<span class="marcador-parada ${clase ? `marcador-parada--${clase}` : ''}">${numero}</span>`,
        iconSize: [28, 28],
        iconAnchor: [14, 14],
        popupAnchor: [0, -16],
      })
    );
  }
  return cacheIconos.get(clave);
}

// Leaflet mide su contenedor al montarse. Si la pestaña estaba oculta mide 0 y
// el mapa sale recortado hasta que se le avisa con invalidateSize().
function AjustarTamano({ visible }) {
  const mapa = useMap();

  useEffect(() => {
    if (!visible) return undefined;
    const temporizador = setTimeout(() => mapa.invalidateSize(), 80);
    return () => clearTimeout(temporizador);
  }, [visible, mapa]);

  return null;
}

// Botón dentro del popup de Leaflet. Usa listeners nativos para frenar el clic
// antes de que llegue al mapa: si no, Leaflet cierra el popup al pulsar play.
function BotonEscucharParada({ poi, estado, cargando, bloqueado, onEscuchar }) {
  const boton = useRef(null);

  useEffect(() => {
    const nodo = boton.current;
    if (!nodo) return undefined;

    const alClic = (evento) => {
      evento.preventDefault();
      evento.stopPropagation();
      onEscuchar(poi);
    };
    const alBajar = (evento) => evento.stopPropagation();

    nodo.addEventListener('click', alClic);
    nodo.addEventListener('mousedown', alBajar);
    nodo.addEventListener('touchstart', alBajar, { passive: true });

    return () => {
      nodo.removeEventListener('click', alClic);
      nodo.removeEventListener('mousedown', alBajar);
      nodo.removeEventListener('touchstart', alBajar);
    };
  }, [onEscuchar, poi]);

  return (
    <button
      ref={boton}
      type="button"
      disabled={bloqueado}
      className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-full bg-terracota px-3 py-1.5 text-xs font-semibold text-white shadow-sm transition hover:bg-terracota/90 disabled:cursor-wait disabled:opacity-60"
      aria-label={`Escuchar la crónica de ${poi.nombre}`}
    >
      {cargando ? (
        <>
          <Loader2 size={12} className="animate-spin" aria-hidden="true" />
          Cargando…
        </>
      ) : estado === 'sonando' ? (
        <>
          <Pause size={12} aria-hidden="true" />
          Pausar
        </>
      ) : estado === 'pausado' ? (
        <>
          <Play size={12} aria-hidden="true" />
          Reanudar
        </>
      ) : (
        <>
          <Volume2 size={12} aria-hidden="true" />
          Escuchar
        </>
      )}
    </button>
  );
}

export default function MapaRuta({
  ruta,
  visible = true,
  onEscuchar,
  estadoPoi = () => 'inactivo',
  cargandoAudioId = null,
}) {
  const [capa, setCapa] = useState('osm');
  const [verCapas, setVerCapas] = useState(false);
  const [pantalla, setPantalla] = useState(false);
  const [erroresTeselas, setErroresTeselas] = useState(0);
  const [avisoCapa, setAvisoCapa] = useState(false);
  const contenedor = useRef(null);
  const mapaRef = useRef(null);

  const capaActual = CAPAS[capa];

  // El backend devuelve GeoJSON [lon, lat]; Leaflet trabaja [lat, lon].
  const posiciones = ruta.rutaBase.geometria.map(([lon, lat]) => [lat, lon]);
  const centro = posiciones[Math.floor(posiciones.length / 2)] || [37.3891, -5.9845];

  // Red de seguridad: si la capa nueva falla (proveedor caído o bloqueado),
  // a la sexta tesela rota se vuelve al mapa de OSM y se avisa.
  useEffect(() => {
    if (erroresTeselas < 6 || capa === 'osm') return undefined;

    setCapa('osm');
    setErroresTeselas(0);
    setAvisoCapa(true);
    const temporizador = setTimeout(() => setAvisoCapa(false), 4000);
    return () => clearTimeout(temporizador);
  }, [erroresTeselas, capa]);

  // Cambiar de capa o de tamaño obliga a Leaflet a recalcular.
  useEffect(() => {
    const temporizador = setTimeout(() => {
      const mapa = mapaRef.current;
      if (mapa && typeof mapa.invalidateSize === 'function') mapa.invalidateSize();
    }, 120);
    return () => clearTimeout(temporizador);
  }, [pantalla, capa, visible]);

  // Al salir de pantalla completa con Esc, el estado debe volver solo.
  useEffect(() => {
    const alCambiar = () => {
      if (!document.fullscreenElement) setPantalla(false);
    };
    document.addEventListener('fullscreenchange', alCambiar);
    return () => document.removeEventListener('fullscreenchange', alCambiar);
  }, []);

  const alternarPantalla = async () => {
    const nodo = contenedor.current;
    if (!nodo) return;

    if (pantalla) {
      if (document.fullscreenElement) {
        try {
          await document.exitFullscreen();
        } catch {
          /* el navegador ya la cerró */
        }
      }
      setPantalla(false);
      return;
    }

    // Fullscreen API cuando se puede; si no (iOS, iframes), expansión CSS.
    try {
      if (nodo.requestFullscreen) await nodo.requestFullscreen();
      setPantalla(true);
    } catch {
      setPantalla(true);
    }
  };

  return (
    <div
      ref={contenedor}
      className={`relative mb-6 w-full overflow-hidden rounded-xl border border-carbon/10 shadow-lg ${
        pantalla ? 'fixed inset-0 z-[1000] h-screen rounded-none border-0' : 'h-72'
      }`}
    >
      <MapContainer
        ref={mapaRef}
        center={centro}
        zoom={14}
        scrollWheelZoom={false}
        maxZoom={19}
        style={{ height: '100%', width: '100%' }}
      >
        <AjustarTamano visible={visible} />

        <TileLayer
          key={capa}
          url={capaActual.url}
          attribution={capaActual.atribucion}
          maxZoom={capaActual.maxZoom}
          onTileError={() => setErroresTeselas((n) => n + 1)}
        />

        <Polyline positions={posiciones} pathOptions={{ color: '#C05A3E', weight: 4 }} />

        {ruta.pois.map((poi, indice) => {
          const numero = indice + 1;
          const clase =
            poi.tipo === 'origen' ? 'inicio' : poi.tipo === 'destino' ? 'fin' : '';
          const estado = estadoPoi(poi.nombre);
          const cargando = cargandoAudioId === poi.nombre;

          return (
            <Marker
              key={`${poi.nombre}-${indice}`}
              position={[poi.coordenadas.lat, poi.coordenadas.lon]}
              icon={iconoNumero(numero, clase)}
            >
              <Popup>
                <strong>
                  {numero}. {poi.nombre}
                </strong>
                <br />
                <span>{poi.desvio > 0 ? `+${poi.desvio} m de desvío` : 'en la ruta'}</span>

                {onEscuchar && (
                  <div className="mt-2">
                    <BotonEscucharParada
                      poi={poi}
                      estado={estado}
                      cargando={cargando}
                      bloqueado={Boolean(cargandoAudioId)}
                      onEscuchar={onEscuchar}
                    />
                  </div>
                )}
              </Popup>
            </Marker>
          );
        })}
      </MapContainer>

      <div className="absolute right-3 top-3 z-[600] flex flex-col items-end gap-2">
        <button
          type="button"
          onClick={alternarPantalla}
          className="grid h-10 w-10 place-items-center rounded-full border border-carbon/15 bg-white/95 text-carbon shadow-md backdrop-blur transition hover:bg-white"
          aria-label={pantalla ? 'Salir de pantalla completa' : 'Ver el mapa en pantalla completa'}
          aria-pressed={pantalla}
        >
          {pantalla ? <Minimize2 size={17} /> : <Maximize2 size={17} />}
        </button>

        <div className="relative">
          <button
            type="button"
            onClick={() => setVerCapas((v) => !v)}
            className="grid h-10 w-10 place-items-center rounded-full border border-carbon/15 bg-white/95 text-carbon shadow-md backdrop-blur transition hover:bg-white"
            aria-label="Cambiar la capa del mapa"
            aria-expanded={verCapas}
          >
            <Layers size={17} />
          </button>

          {verCapas && (
            <div className="absolute right-0 mt-1 w-36 overflow-hidden rounded-xl border border-carbon/15 bg-white p-1 shadow-lg">
              {Object.entries(CAPAS).map(([id, datos]) => (
                <button
                  key={id}
                  type="button"
                  onClick={() => {
                    setCapa(id);
                    setErroresTeselas(0);
                    setVerCapas(false);
                  }}
                  aria-pressed={capa === id}
                  className={`block w-full rounded-lg px-3 py-2 text-left text-xs font-medium transition ${
                    capa === id ? 'bg-terracota text-white' : 'text-carbon/80 hover:bg-albero'
                  }`}
                >
                  {datos.nombre}
                </button>
              ))}
            </div>
          )}
        </div>
      </div>

      {avisoCapa && (
        <p className="absolute bottom-3 left-3 right-3 z-[600] rounded-lg bg-carbon/90 px-3 py-2 text-center text-[11px] text-albero shadow-md">
          La capa elegida no cargaba: he vuelto al mapa de OpenStreetMap.
        </p>
      )}
    </div>
  );
}
