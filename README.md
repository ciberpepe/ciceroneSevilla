# Cronista de Sevilla

Guía histórica de Sevilla: crónicas en cuatro secciones (ubicación, historia, leyenda y
consejo), lectura en voz alta con pausa y reanudación, identificación por fotografía y
planificador de rutas a pie con paradas de interés.

- **Frontend:** React 19 + Vite 8 + Tailwind 3 (paleta albero / terracota / azulejo / carbón).
- **Backend:** Express 5 + `@google/genai` + axios, con caché en disco (`server/cache.json`).

## Arranque

```bash
npm install            # raíz (frontend)
npm run server         # backend en http://localhost:3000  (1º)
npm run dev            # frontend en http://localhost:5173 (2º)
```

Comprobación rápida: `GET /api/salud` debe devolver `"clave":"configurada"` y
`"ors":"configurada"`.

Variables en `server/.env`:

| Variable        | Para qué                          |
| --------------- | --------------------------------- |
| `GEMINI_API_KEY`| Crónicas e identificación de fotos |
| `ORS_API_KEY`   | Rutas a pie                        |
| `ORS_PROFILE`   | `foot-walking` (por defecto)       |

## Dependencias externas

Todas las URLs viven en un único bloque `SERVICIOS` al principio de `server/index.js`.
Si un proveedor cambia su API, se toca ahí y se actualiza esta tabla.

| Servicio | Web oficial | Endpoint que usa la app | Se usa para | Clave | Verificación |
| --- | --- | --- | --- | --- | --- |
| Google Gemini | [ai.google.dev](https://ai.google.dev/) | `generativelanguage.googleapis.com` (SDK `@google/genai`) | Crónicas y fotos | `GEMINI_API_KEY` | 2026-12-07 |
| HeiGIT / OpenRouteService | [heigit.org/smart-mobility](https://heigit.org/smart-mobility/) | `api.heigit.org/openrouteservice/v2/directions` | Rutas base y desvíos | `ORS_API_KEY` | 2026-12-07 |
| IAPH – Localizador (WFS) | [iaph.es](https://www.iaph.es/) · [Guía Digital](https://guiadigital.iaph.es/) | `www.iaph.es/ide/localizador/wfs` | **Paradas patrimoniales (fuente principal)** | No | 2026-12-07 |
| Overpass API | [overpass-api.de](https://overpass-api.de/) | `overpass-api.de/api/interpreter` + espejo `overpass.kumi.systems` | POIs por etiquetas OSM (respaldo) | No | 2026-12-07 |
| Wikipedia (es) | [es.wikipedia.org](https://es.wikipedia.org/) | `es.wikipedia.org/w/api.php` | POIs y documentación | No | 2026-12-07 |
| Wikidata | [wikidata.org](https://www.wikidata.org/) | `www.wikidata.org/w/api.php` | Datos duros (autores, fechas, estilo) | No | 2026-12-07 |
| Photon (komoot) | [photon.komoot.io](https://photon.komoot.io/) | `photon.komoot.io/api/` | Autocompletado por prefijo | No | 2026-12-07 |
| Nominatim (OSM) | [nominatim.org](https://nominatim.org/) | `nominatim.openstreetmap.org/search` | Geocodificación de respaldo | No | 2026-12-07 |
| OpenStreetMap | [openstreetmap.org](https://www.openstreetmap.org/) | teselas `{s}.tile.openstreetmap.org/{z}/{x}/{y}.png` | Mapa base | No | 2026-12-07 |
| OpenTopoMap | [opentopomap.org](https://opentopomap.org/) | teselas `{s}.tile.opentopomap.org` | Capa relieve | No | 2026-12-07 |
| Esri World Imagery | [arcgisonline.com](https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer) | teselas `server.arcgisonline.com/.../World_Imagery` | Capa satélite | No | 2026-12-07 |

> Los endpoints son APIs: si los abres en el navegador sin parámetros devuelven `400`,
> `401` o `406` (es lo esperado). Para consultar el servicio a mano, usa la web oficial de
> la columna anterior o la documentación del proveedor.

### Orden de fuentes para las paradas

1. **IAPH** (`poisIaph`): bienes con `PROTEGIDO=SI`, a ≤600 m del eje, sin figuras de
   conjunto ni viviendas. Respuesta típica **≈0,25 s**.
2. **Overpass** si el IAPH da menos de 3 paradas y el **disyuntor** está cerrado.
3. **Wikipedia** si Overpass falla o no devuelve nada (en serie: ~6-9 s).

El disyuntor de Overpass se cierra **10 minutos** tras un fallo transitorio (timeout,
error de red o `5xx`) y se salta la consulta mientras esté abierto. `OVERPASS_URLS`
permite cambiar los espejos (separados por coma).


### Avisos de estos servicios

- **ORS:** `api.openrouteservice.org` fue **retirada el 2026-11-24**; ahora todo pasa por
  `api.heigit.org/openrouteservice/v2/...`. La clave y la cuota son las mismas.
- **Overpass:** se satura con frecuencia (`502 at capacity`) y tarda; la app cae a Wikipedia.
  Exige `User-Agent` identificable o devuelve `406`.
- **Wikipedia/Photon/Nominatim:** uso razonable (Nominatim pide máximo 1 petición/segundo).
- **Gemini:** `gemini-3.5-flash-lite` con respaldo `gemini-2.5-flash-lite` y reintentos ante
  `429/5xx`.

## Cómo se degrada

| Fallo | Comportamiento |
| --- | --- |
| ORS responde `429` o `403` con "Quota exceeded" | `429` al cliente + banda ámbar; se devuelven las paradas ya calculadas |
| ORS responde `401/403` (clave) | `502` con "La clave del servicio de rutas no es válida…" |
| ORS responde `404/410` (URL/versión) | `502` con "El proveedor de rutas ha cambiado su API…" |
| ORS responde `5xx` o no responde | `502` con "El servicio de rutas no responde ahora mismo…" |
| Overpass caído | POIs desde Wikipedia; se indica `fuente: "wikipedia"` |
| Gemini saturado | 2 reintentos + modelo de respaldo |

## Caché

- `server/cache.json`, TTL de **7 días** por entrada.
- Claves: `cronica:v3:<texto normalizado>`, `contexto:v2:<texto>` y `ruta:<perfil>:lat1,lon1-lat2,lon2`.
- Si los extremos están a **menos de 150 m** de una ruta guardada, se reutiliza
  (`fuente: "cache_cercana"`) sin gastar cuota de ORS.
- Las peticiones con imagen no se cachean (dos fotos distintas comparten consulta por defecto).

## Despliegue en Render (plan Free)

Un único Web Service sirve la web compilada (`dist/`) y la API desde el mismo origen.

- **Build:** `npm install && npm --prefix server install --omit=dev && npm run build`
- **Start:** `npm run server`
- **Health check:** `/api/salud`
- **Variables obligatorias:** `GEMINI_API_KEY`, `ORS_API_KEY`, `ORS_PROFILE=foot-walking`
- **Respaldo opcional:** `DEEPSEEK_API_KEY` (y opcionalmente `DEEPSEEK_MODEL`,
  `DEEPSEEK_PRESUPUESTO_DIARIO_EUR`)

El archivo `render.yaml` deja el servicio definido. En producción el frontend llama a
las rutas relativas (`/api/...`); en desarrollo (`npm run dev`) sigue apuntando a
`http://localhost:3000`.

**Paso a paso:**

1. Crea un repositorio vacío en <https://github.com/new> y sube el proyecto:
   ```bash
   git remote add origin https://github.com/TU_USUARIO/cronista-sevilla.git
   git push -u origin main
   ```
   (`TU_USUARIO` es un marcador: sustitúyelo por tu usuario real de GitHub.)
2. Entra en <https://dashboard.render.com/> → **New → Blueprint** (o **New → Web Service**)
   y conecta ese repositorio.
3. En **Environment** añade `GEMINI_API_KEY`, `ORS_API_KEY` y `ORS_PROFILE=foot-walking`.
4. Cuando el despliegue acabe, Render da la URL real
   `https://<nombre-del-servicio>.onrender.com` (sustituye `<nombre-del-servicio>` por el
   que hayas elegido; `TU-APP` era solo un marcador).
5. Comprueba `https://<nombre-del-servicio>.onrender.com/api/salud`.

### Respaldo DeepSeek (opcional)

La app funciona solo con Gemini. Para activar el respaldo automático cuando Gemini
devuelva 429/503 o agote el tiempo, añade en **Render → Environment**:

| Variable | Valor |
|---|---|
| `DEEPSEEK_API_KEY` | tu clave de DeepSeek (obligatoria para el respaldo) |
| `DEEPSEEK_MODEL` | `deepseek-flash` (opcional) |
| `DEEPSEEK_PRESUPUESTO_DIARIO_EUR` | `3` (opcional; límite diario en euros) |
| `DEEPSEEK_USD_A_EUR` | `0.92` (opcional; 1 USD = X EUR para estimar el coste) |
| `DEEPSEEK_ZONA_HORARIA` | `Europe/Madrid` (opcional; cuándo se reinicia el día) |

Sin `DEEPSEEK_API_KEY`, `/api/salud` indica `deepseek: "no_configurada"` y todo
sigue funcionando con Gemini.

El límite es un **gasto diario estimado de 3 EUR**: el contador vuelve a 0 a
medianoche en la zona horaria indicada. Es un contador propio de la aplicación,
no consulta el saldo de la cuenta; si la clave se queda sin saldo antes, DeepSeek
devuelve 402 y el respaldo se bloquea con `motivo: "sin_saldo"`. El gasto se
guarda en `server/deepseek-usage.json`: en local persiste entre reinicios (y se
reinicia cada día); en Render el disco es efímero, así que además se reinicia al
desplegar o reiniciar el servicio.

Los enlaces `http://localhost:3000` y `http://localhost:5173` solo existen en tu equipo;
desde otro dispositivo hay que usar la URL de Render.

Limitaciones del plan Free: el servicio se suspende tras unos 15 minutos sin visitas
(la primera petición tarda 30-60 s en despertar) y el disco es efímero, así que
`server/cache.json` y `server/deepseek-usage.json` se pierden al reiniciar o redesplegar.