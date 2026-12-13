// Veamos Juntos: servidor de salas. El servidor es el único "reloj" válido.
const path = require('path');
const http = require('http');
const express = require('express');
const { Server } = require('socket.io');

const PORT = process.env.PORT || 3000;
// La voz y la pantalla van directo entre personas, por eso el tope es moderado
const MAX_PEOPLE = Math.min(8, Math.max(2, Number(process.env.MAX_PEOPLE) || 6));
const app = express();
const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 1e5 });

app.use(express.static(path.join(__dirname, 'public')));
app.get('/vendor/hls.js', (_req, res) =>
  res.sendFile(require.resolve('hls.js/dist/hls.min.js')));

// STUN gratis por defecto. Con TURN_URL, TURN_USER y TURN_PASS se agrega un retransmisor
const ICE = [{ urls: 'stun:stun.l.google.com:19302' }];
// Se toleran espacios, comillas y direcciones pegadas sin "turn:", que romperían la conexión
const env = key => (process.env[key] || '').trim().replace(/^["']|["']$/g, '');
const TURN = env('TURN_URL').split(',').map(u => u.trim()).filter(Boolean)
  .map(u => /^turns?:/i.test(u) ? u : `turn:${u}`)
  // Algunas redes bloquean UDP: se ofrece también TCP
  .flatMap(u => u.includes('?') || /^turns:/i.test(u) ? [u] : [u, `${u}?transport=tcp`]);
const HAS_TURN = Boolean(TURN.length && env('TURN_USER') && env('TURN_PASS'));
if (HAS_TURN) ICE.push({ urls: TURN, username: env('TURN_USER'), credential: env('TURN_PASS') });
const REACTIONS = ['😂', '😮', '😢', '😍', '👏', '🍿'];

const rooms = new Map();
const clean = (v, max) => String(v ?? '').trim().slice(0, max);

function newRoom() {
  return { people: new Map(), waiting: new Map(), source: null, sharer: null,
           playing: false, position: 0, at: Date.now(), expiry: null };
}
const running = r => r.playing && r.waiting.size === 0;
const currentPos = r =>
  running(r) ? r.position + Math.max(0, Date.now() - r.at) / 1000 : r.position;

// Congela la posición actual, aplica el cambio y vuelve a arrancar el reloj
// con un pequeño margen para que la orden alcance a llegar a todas las personas.
function change(r, fn) {
  r.position = currentPos(r);
  fn();
  r.at = Date.now() + 250;
}
const snapshot = r => ({
  source: r.source, playing: r.playing, position: r.position, at: r.at,
  waiting: [...r.waiting.keys()].map(id => r.people.get(id)).filter(Boolean),
});
const publish = id => {
  const r = rooms.get(id);
  if (!r) return;
  io.to(id).emit('state', snapshot(r));
  io.to(id).emit('people', [...r.people].map(([pid, name]) => ({ id: pid, name })));
};

function validSource(s) {
  if (!s || !['youtube', 'url', 'file', 'screen'].includes(s.type)) return null;
  const value = clean(s.value, 2000);
  if (s.type === 'youtube' && !/^[\w-]{11}$/.test(value)) return null;
  if (s.type === 'url' && !/^https?:\/\//i.test(value)) return null;
  return { type: s.type, value, title: clean(s.title, 120) };
}

io.on('connection', socket => {
  let roomId = null;
  let name = '';
  const room = () => rooms.get(roomId);

  // Sincronización de relojes entre cada dispositivo y el servidor
  socket.on('time', ack => typeof ack === 'function' && ack(Date.now()));

  socket.on('join', (data, ack) => {
    if (typeof ack !== 'function' || roomId) return;
    const id = clean(data?.room, 24).toLowerCase().replace(/[^a-z0-9-]/g, '');
    if (id.length < 4) return ack({ error: 'El código de sala no es válido.' });
    const r = rooms.get(id) || newRoom();
    if (r.people.size >= MAX_PEOPLE) return ack({ error: `La sala está llena (máximo ${MAX_PEOPLE} personas).` });
    rooms.set(id, r);
    clearTimeout(r.expiry);
    roomId = id;
    name = clean(data?.name, 24) || 'Invitado';
    // Quien ya estaba pausa, para que la persona nueva no se pierda nada
    change(r, () => { r.playing = false; });
    r.people.set(socket.id, name);
    socket.join(id);
    ack({ ok: true, ice: ICE, state: snapshot(r) });
    socket.to(id).emit('notice', `${name} entró a la sala`);
    publish(id);
    // Quien ya estaba inicia la conexión de voz
    socket.to(id).emit('peer-joined', socket.id);
  });

  socket.on('source', data => {
    const r = room(), source = validSource(data);
    if (!r || !source) return;
    r.source = source.type === 'screen' ? { ...source, sharer: socket.id } : source;
    r.sharer = source.type === 'screen' ? socket.id : null;
    r.playing = false;
    r.position = 0;
    r.at = Date.now();
    r.waiting.clear();
    socket.to(roomId).emit('notice', `${name} cambió el video`);
    publish(roomId);
  });

  socket.on('control', data => {
    const r = room();
    if (!r || !['play', 'pause', 'seek'].includes(data?.action)) return;
    const pos = Number(data.position);
    change(r, () => {
      if (Number.isFinite(pos) && pos >= 0) r.position = pos;
      if (data.action === 'play') { r.playing = true; r.waiting.clear(); }
      if (data.action === 'pause') r.playing = false;
    });
    publish(roomId);
  });

  socket.on('screen-stop', () => {
    const r = room();
    if (!r || r.sharer !== socket.id) return;
    r.source = r.sharer = null;
    socket.to(roomId).emit('notice', `${name} dejó de compartir pantalla`);
    publish(roomId);
  });

  // Si a alguien se le traba el video, todos esperan
  socket.on('buffering', on => {
    const r = room();
    if (!r || Boolean(on) === r.waiting.has(socket.id)) return;
    change(r, () => {
      clearTimeout(r.waiting.get(socket.id));
      if (on) {
        const id = roomId;
        r.waiting.set(socket.id, setTimeout(() => {
          change(r, () => r.waiting.delete(socket.id));
          publish(id);
        }, 15000));
      } else r.waiting.delete(socket.id);
    });
    publish(roomId);
  });

  socket.on('chat', text => {
    const msg = clean(text, 500);
    if (room() && msg) io.to(roomId).emit('chat', { from: socket.id, name, text: msg });
  });

  let lastReaction = 0;
  socket.on('reaction', emoji => {
    if (!room() || !REACTIONS.includes(emoji) || Date.now() - lastReaction < 400) return;
    lastReaction = Date.now();
    io.to(roomId).emit('reaction', emoji);
  });

  // Señalización de voz y pantalla: se entrega solo a la persona indicada
  for (const event of ['signal', 'screen-signal']) {
    socket.on(event, data => {
      if (!room()?.people.has(data?.to)) return;
      const { to, ...rest } = data;
      io.to(to).emit(event, { ...rest, from: socket.id });
    });
  }

  socket.on('disconnect', () => {
    const r = room();
    if (!r) return;
    change(r, () => {
      // Con dos o más personas todavía viendo, la película sigue
      if (r.people.size <= 2) r.playing = false;
      clearTimeout(r.waiting.get(socket.id));
      r.waiting.delete(socket.id);
    });
    r.people.delete(socket.id);
    if (r.sharer === socket.id) r.source = r.sharer = null;
    socket.to(roomId).emit('notice', `${name} salió de la sala`);
    socket.to(roomId).emit('peer-left', socket.id);
    publish(roomId);
    if (r.people.size === 0) {
      const id = roomId;
      r.expiry = setTimeout(() => rooms.delete(id), 30 * 60 * 1000);
    }
  });
});

server.on('error', e => {
  if (e.code !== 'EADDRINUSE') throw e;
  console.error(`\nYa hay otro servidor usando el puerto ${PORT} (probablemente la versión anterior).`);
  console.error('Cierra la otra ventana negra y vuelve a ejecutar: npm start\n');
  process.exit(1);
});
server.listen(PORT, () => console.log(`Veamos Juntos v7 en http://localhost:${PORT}\nCarpeta: ${__dirname}\nRetransmisor TURN: ${HAS_TURN ? 'configurado' : 'NO configurado (voz y video pueden fallar entre redes distintas)'}`));
