# Veamos Juntos

App web para que varias personas en ciudades distintas vean el mismo video a la vez.

## Probar en tu computador
1. Instala Node.js 18 o superior (nodejs.org).
2. En esta carpeta: `npm install` y luego `npm start`.
3. Abre http://localhost:3000 (dos pestañas para probar).

## Publicar gratis para usarla entre ciudades (Render)
1. Crea una cuenta en github.com y un repositorio nuevo. Sube todos estos archivos (sin `node_modules`).
2. En render.com: New > Blueprint > conecta el repositorio (usa `render.yaml`, plan Free).
3. Render entrega una dirección https. Ábrela, entra a una sala y usa "Copiar invitación".

El plan gratis se apaga tras 15 minutos sin tráfico y tarda cerca de 1 minuto en despertar.

## Qué se puede ver
| Fuente | Cómo |
|---|---|
| YouTube | Pega el enlace (los anuncios pueden salirle distinto a cada uno) |
| Enlace directo .mp4 / .webm / .m3u8 | Pega el enlace |
| Archivo propio | Cada persona elige su copia con "Archivo". No se sube a internet |
| Tu pantalla | "Compartir pantalla" (ver abajo) |

Usen contenido que tengan derecho a ver.

## Compartir pantalla
Uno pulsa "Compartir pantalla", elige una pestaña y activa la casilla de compartir audio.
Las demás personas solo miran. Para compartir se necesita un computador; el audio de pestaña
funciona en Chrome y Edge.

## Chat de voz
- El micrófono entra apagado. Se activa con el botón (o la tecla M).
- "Ensordecer" apaga lo que oyes y tu micrófono.
- Cada quien ajusta el volumen de su micrófono y el de la voz de cada persona (0 a 200 %).
- La cámara es opcional. Usen audífonos para evitar eco.

## Volumen y subtítulos
El volumen de la película es independiente del de la voz. El botón CC activa o desactiva
los subtítulos de YouTube y los que traiga una transmisión (no los que vienen pegados en la imagen).

## Si la voz o la pantalla no conectan (servidor TURN)
En algunas redes, sobre todo de datos móviles, la conexión directa falla. Contrata o crea un
servicio TURN y define estas variables de entorno en el servidor (en Render: Environment):
`TURN_URL` (por ejemplo `turn:tu-servidor:3478`), `TURN_USER` y `TURN_PASS`.
Quien entre a una sala recibe esas credenciales, así que usa unas que puedas cambiar.

## Extras
- Botón "Salir" para abandonar la sala.
- Botones para copiar el código de sala y el enlace de invitación.
- Reacciones con emojis sobre el video.
- Atajos: espacio (play/pausa), flechas (10 s), F (pantalla completa), M (micrófono).
- La pantalla del celular no se apaga mientras se reproduce (si el navegador lo permite).
- Se puede instalar como app: menú del navegador > "Agregar a pantalla de inicio".

## Limitaciones
- Hasta 6 personas por sala (variable de entorno `MAX_PEOPLE`, máximo 8). Cualquiera que tenga
  el enlace puede ocupar un cupo libre.
- La voz, la cámara y la pantalla van directo de persona a persona: con más gente se necesita
  más velocidad de subida, sobre todo para quien comparte pantalla.
- Las salas viven en memoria: si el servidor se reinicia, se vuelven a crear al reconectar.
