const $ = id => document.getElementById(id);
const socket = io({ autoConnect: false });
const video = $('video');

let me = null, state = null, player = null, hls = null;
let loadedKey = '', fileURL = null, offset = 0, people = [];
let buffering = false, bufferTimer = null, stuckSince = 0, dragging = false;
let toast = '', toastTimer = null, wakeLock = null;

const voice = createVoice(socket, {
  localCam: $('localCam'), remoteCam: $('remoteCam'), say,
  onUpdate: renderVoice,
  onSpeaking: (self, other) => {
    $('selfCard').classList.toggle('speaking', self);
    $('peerCard').classList.toggle('speaking', other);
  },
});

const screenShare = createScreenShare(socket, {
  view: $('screenView'), say,
  onEnded: () => stopSharing(),
  onBlocked: () => { $('unlock').hidden = false; },
});

/* ---------- Entrar ---------- */
const randomCode = () => Array.from(crypto.getRandomValues(new Uint8Array(8)),
  n => 'abcdefghjkmnpqrstuvwxyz23456789'[n % 31]).join('');
$('room').value = new URLSearchParams(location.search).get('sala') || randomCode();
try { $('name').value = localStorage.getItem('nombre') || ''; } catch {}

$('joinForm').onsubmit = e => {
  e.preventDefault();
  me = { name: $('name').value.trim(), room: $('room').value.trim().toLowerCase() };
  try { localStorage.setItem('nombre', me.name); } catch {}
  voice.unlock();
  socket.connected ? join() : socket.connect();
};

function join() {
  socket.emit('join', me, async res => {
    if (res.error) { $('joinError').textContent = res.error; me = null; return socket.disconnect(); }
    ICE.iceServers = res.ice;
    $('code').textContent = me.room;
    history.replaceState(null, '', `?sala=${encodeURIComponent(me.room)}`);
    $('lobby').hidden = true;
    $('app').hidden = false;
    await syncClock();
    // Si el servidor se reinició, devolvemos el video que estábamos viendo
    if (!res.state.source && state?.source && state.source.type !== 'screen') socket.emit('source', state.source);
    else onState(res.state);
  });
}
socket.on('connect', () => me && join());
socket.on('disconnect', () => { if (me) { voice.close(); screenShare.stop(); say('Sin conexión, reconectando…', 60000); } });
socket.on('connect_error', () => { $('joinError').textContent = 'No se pudo conectar con el servidor.'; });

/* ---------- Reloj ---------- */
const serverNow = () => Date.now() + offset;
async function syncClock() {
  let best = Infinity;
  for (let i = 0; i < 5; i++) {
    const sent = Date.now();
    const server = await new Promise(ok => socket.emit('time', ok));
    const rtt = Date.now() - sent;
    if (rtt < best) { best = rtt; offset = server + rtt / 2 - Date.now(); }
  }
}
setInterval(() => socket.connected && me && syncClock(), 30000);

const targetTime = () => !state ? 0 : state.position +
  (state.playing && !state.waiting.length ? Math.max(0, serverNow() - state.at) / 1000 : 0);

/* ---------- Reproductores ---------- */
const html5 = {
  kind: 'html5',
  ready: () => video.readyState >= 1,
  time: () => video.currentTime,
  duration: () => video.duration || 0,
  playing: () => !video.paused,
  play: () => video.play().then(() => { $('unlock').hidden = true; })
    .catch(e => { if (e.name === 'NotAllowedError') $('unlock').hidden = false; }),
  pause: () => video.pause(),
  seek: t => { video.currentTime = t; },
  volume: v => { video.volume = v; },
  destroy: () => {},
};

let youtubeApi;
function loadYouTubeApi() {
  return youtubeApi ||= new Promise((ok, fail) => {
    window.onYouTubeIframeAPIReady = ok;
    const s = document.createElement('script');
    s.src = 'https://www.youtube.com/iframe_api';
    s.onerror = () => { youtubeApi = null; fail(new Error('youtube')); };
    document.head.append(s);
  });
}

async function createYouTube(id, key) {
  try { await loadYouTubeApi(); } catch { return say('No se pudo cargar YouTube'); }
  if (key !== loadedKey) return;
  const host = document.createElement('div');
  $('yt').replaceChildren(host);
  let ready = false;
  const yt = new YT.Player(host, {
    videoId: id,
    playerVars: { controls: 0, playsinline: 1, rel: 0, disablekb: 1, hl: 'es', cc_lang_pref: 'es' },
    events: {
      onReady: () => { ready = true; applyVolume(); },
      // El módulo de subtítulos carga tarde: se vuelve a aplicar la preferencia
      onApiChange: () => applyCaptions(),
      onStateChange: e => {
        if (e.data === 3) startBuffering();
        else if (e.data === 1) { stopBuffering(); applyCaptions(); }
        else setTimeout(() => { if (yt.getPlayerState?.() !== 3) stopBuffering(); }, 2000);
      },
      onError: () => say('Este video de YouTube no permite verse fuera de YouTube', 8000),
    },
  });
  player = {
    kind: 'youtube',
    ready: () => ready,
    time: () => yt.getCurrentTime() || 0,
    duration: () => yt.getDuration() || 0,
    playing: () => [1, 3].includes(yt.getPlayerState()),
    play: () => yt.playVideo(),
    pause: () => yt.pauseVideo(),
    seek: t => yt.seekTo(t, true),
    volume: v => yt.setVolume(v * 100),
    captions: on => {
      if (!on) return yt.unloadModule('captions');
      yt.loadModule('captions');
      const tracks = yt.getOption('captions', 'tracklist') || [];
      const track = tracks.find(t => t.languageCode?.startsWith('es')) || tracks[0];
      if (track) yt.setOption('captions', 'track', { languageCode: track.languageCode });
    },
    destroy: () => yt.destroy(),
  };
}

function unload() {
  player?.destroy();
  player = null;
  hls?.destroy();
  hls = null;
  video.pause();
  video.removeAttribute('src');
  video.replaceChildren();
  video.load();
  $('yt').replaceChildren();
  $('unlock').hidden = true;
  stopBuffering();
}

const keyOf = s => s ? `${s.type}|${s.value}|${s.title}` : '';

function load(source) {
  const key = keyOf(source);
  if (key === loadedKey) return;
  unload();
  loadedKey = key;
  const type = source?.type;
  if (type !== 'screen') screenShare.stop();
  $('screenView').hidden = type !== 'screen' || screenShare.sharing();
  $('controls').classList.toggle('live', type === 'screen');
  $('share').textContent = screenShare.sharing() ? 'Dejar de compartir' : 'Compartir pantalla';
  video.hidden = !['url', 'file'].includes(type);
  $('yt').hidden = type !== 'youtube';
  $('empty').hidden = Boolean(source);
  $('empty').textContent = 'Elijan qué van a ver';
  if (type === 'screen') {
    $('empty').hidden = !screenShare.sharing();
    $('empty').textContent = 'Estás compartiendo tu pantalla. Cambia a la pestaña de la película y contrólala desde allí.';
  }
  if (type === 'youtube') createYouTube(source.value, key);
  $('cc').hidden = type !== 'youtube';
  if (type === 'url') {
    player = html5;
    const isHls = /\.m3u8(\?|$)/i.test(source.value);
    if (isHls && window.Hls?.isSupported()) {
      hls = new Hls();
      hls.loadSource(source.value);
      hls.attachMedia(video);
      hls.on(Hls.Events.ERROR, (_e, d) => d.fatal && say('No se pudo reproducir esa transmisión', 8000));
    } else video.src = source.value;
  }
  if (type === 'file') {
    $('empty').hidden = false;
    $('empty').textContent = `Toca "Archivo" y elige tu copia de: ${source.title}`;
  }
}

/* ---------- Mantener a los dos iguales ---------- */
function onState(next) {
  state = next;
  load(state.source);
  tick();
}
socket.on('state', onState);

function tick() {
  if (!state) return;
  render();
  keepAwake();
  if (!player?.ready()) return;
  const t = targetTime();
  const duration = player.duration();
  const shouldPlay = state.playing && !state.waiting.length &&
    serverNow() >= state.at && (!duration || t < duration - 0.3);

  if (!shouldPlay) {
    if (player.playing()) player.pause();
    if (Math.abs(player.time() - t) > 0.5) player.seek(t);
    if (player === html5) video.playbackRate = 1;
    stuckSince = 0;
    if (buffering && player === html5 && video.readyState >= 3) stopBuffering();
    return;
  }
  if (!player.playing()) {
    player.play();
    stuckSince ||= Date.now();
  } else stuckSince = 0;

  const drift = player.time() - t;
  if (Math.abs(drift) > 1.2) player.seek(t + 0.1);
  else if (player === html5) {
    // Correcciones pequeñas acelerando o frenando un poco, sin saltos
    video.playbackRate = Math.abs(drift) < 0.08 ? 1 : 1 - Math.max(-0.08, Math.min(0.08, drift * 0.3));
  }
}
setInterval(tick, 250);

function startBuffering() {
  if (bufferTimer || buffering || !state?.playing) return;
  bufferTimer = setTimeout(() => {
    bufferTimer = null;
    buffering = true;
    socket.emit('buffering', true);
  }, 1000);
}
function stopBuffering() {
  clearTimeout(bufferTimer);
  bufferTimer = null;
  if (buffering) { buffering = false; socket.emit('buffering', false); }
}
video.addEventListener('waiting', startBuffering);
video.addEventListener('playing', stopBuffering);
video.addEventListener('canplay', stopBuffering);
video.addEventListener('error', () => {
  if (video.getAttribute('src')) say('Este navegador no puede reproducir ese video (usa MP4, WebM o M3U8)', 10000);
});

/* ---------- Controles ---------- */
const control = (action, position) => {
  if (!player?.ready()) return;
  socket.emit('control', { action, position });
};
function togglePlay() {
  if (!state || !player?.ready()) return;
  if (state.playing) return control('pause', targetTime());
  const d = player.duration();
  const from = d && targetTime() >= d - 0.5 ? 0 : targetTime();
  // Dentro del toque del usuario, para que el celular permita reproducir
  if (player === html5) video.play().then(() => tick()).catch(() => {});
  control('play', from);
}
const jump = s => control('seek', Math.max(0, Math.min(targetTime() + s, player?.duration() || Infinity)));
$('playBtn').onclick = togglePlay;
video.onclick = togglePlay;
$('back').onclick = () => jump(-10);
$('fwd').onclick = () => jump(10);
$('seek').oninput = () => { dragging = true; };
$('seek').onchange = e => { dragging = false; control('seek', Number(e.target.value)); };

/* ---------- Volumen de la película y subtítulos (cada quien los suyos) ---------- */
const stored = (key, fallback) => { try { return localStorage.getItem(key) ?? fallback; } catch { return fallback; } };
const store = (key, value) => { try { localStorage.setItem(key, value); } catch {} };
let movieVolume = Number(stored('volumen', 1)), movieMuted = false;
let captionsOn = stored('subtitulos', 'si') === 'si';
$('volume').value = movieVolume;
$('cc').setAttribute('aria-pressed', captionsOn);

function applyVolume() {
  for (const el of [video, $('screenView')]) { el.volume = movieVolume; el.muted = movieMuted; }
  if (player?.kind === 'youtube' && player.ready()) player.volume(movieMuted ? 0 : movieVolume);
  $('mute').textContent = movieMuted || !movieVolume ? '🔈' : '🔊';
}
$('volume').oninput = e => {
  movieVolume = Number(e.target.value);
  movieMuted = false;
  store('volumen', movieVolume);
  applyVolume();
};
$('mute').onclick = () => { movieMuted = !movieMuted; applyVolume(); };
applyVolume();

// Subtítulos propios del video o de la transmisión
const textTracks = () => [...video.textTracks].filter(t => ['subtitles', 'captions'].includes(t.kind));
function applyCaptions() {
  if (player?.kind === 'youtube') return player.ready() && player.captions(captionsOn);
  const tracks = textTracks();
  const chosen = tracks.find(t => t.language.startsWith('es')) || tracks[0];
  for (const t of tracks) t.mode = captionsOn && t === chosen ? 'showing' : 'disabled';
  if (player === html5) $('cc').hidden = !tracks.length;
}
video.textTracks.addEventListener('addtrack', () => setTimeout(applyCaptions));
video.addEventListener('loadedmetadata', applyCaptions);
$('cc').onclick = () => {
  captionsOn = !captionsOn;
  store('subtitulos', captionsOn ? 'si' : 'no');
  $('cc').setAttribute('aria-pressed', captionsOn);
  applyCaptions();
  say(captionsOn ? 'Subtítulos activados (si el video los tiene)' : 'Subtítulos desactivados', 2500);
};

$('unlock').onclick = () => {
  $('unlock').hidden = true;
  if (state?.source?.type === 'screen') $('screenView').play().catch(() => {});
  else player?.play();
};
$('full').onclick = () => {
  if (document.fullscreenElement) document.exitFullscreen();
  else if ($('watch').requestFullscreen) $('watch').requestFullscreen();
  else (state?.source?.type === 'screen' ? $('screenView') : video).webkitEnterFullscreen?.();
};

const clock = s => {
  s = Math.max(0, Math.floor(Number.isFinite(s) ? s : 0));
  const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, ss = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
};

function render() {
  const duration = player?.ready() ? player.duration() : 0;
  const t = Math.min(targetTime(), duration || Infinity);
  $('playBtn').textContent = state.playing ? '❚❚' : '▶';
  $('time').textContent = `${clock(t)} / ${clock(duration)}`;
  $('seek').max = Number.isFinite(duration) ? duration : 0;
  if (!dragging) $('seek').value = t;
  let text = toast;
  if (!text && state.waiting.length) text = `Esperando a ${state.waiting.join(' y ')}…`;
  if (!text && player?.kind === 'youtube' && stuckSince && Date.now() - stuckSince > 2500)
    text = 'Toca el video para empezar';
  $('status').textContent = text;
  $('status').hidden = !text;
}

function say(text, ms = 4000) {
  toast = text;
  $('status').textContent = text;
  $('status').hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toast = ''; if (state) render(); else $('status').hidden = true; }, ms);
}

/* ---------- Elegir qué ver ---------- */
function parseLink(text) {
  let url;
  try { url = new URL(text); } catch { return null; }
  if (!/^https?:$/.test(url.protocol)) return null;
  const host = url.hostname.replace(/^(www|m|music)\./, '');
  let id = null;
  if (host === 'youtu.be') id = url.pathname.slice(1, 12);
  if (host === 'youtube.com') id = url.searchParams.get('v') || url.pathname.match(/^\/(?:embed|shorts|live)\/([\w-]{11})/)?.[1];
  return /^[\w-]{11}$/.test(id) ? { type: 'youtube', value: id, title: 'YouTube' }
    : { type: 'url', value: url.href, title: url.pathname.split('/').pop() };
}
$('sourceForm').onsubmit = e => {
  e.preventDefault();
  const source = parseLink($('link').value.trim());
  if (!source) return say('Pega un enlace completo que empiece por https://');
  socket.emit('source', source);
  $('link').value = '';
};

$('file').onchange = e => {
  const f = e.target.files[0];
  e.target.value = '';
  if (!f) return;
  // Si la otra persona ya propuso un archivo y aún no tengo el mío, este es mi copia
  const joiningTheirs = state?.source?.type === 'file' && player !== html5;
  const source = joiningTheirs ? state.source
    : { type: 'file', value: String(f.size), title: f.name.slice(0, 120) };
  if (joiningTheirs && String(f.size) !== source.value)
    say('Ojo: tu archivo no es idéntico al de la otra persona y puede quedar desfasado', 8000);
  load(source);
  unload();
  if (fileURL) URL.revokeObjectURL(fileURL);
  fileURL = URL.createObjectURL(f);
  player = html5;
  video.src = fileURL;
  $('empty').hidden = true;
  if (!joiningTheirs) socket.emit('source', source);
};

/* ---------- Compartir pantalla ---------- */
function stopSharing() {
  if (!screenShare.sharing()) return;
  screenShare.stop();
  $('share').textContent = 'Compartir pantalla';
  socket.emit('screen-stop');
}
$('share').onclick = async () => {
  if (screenShare.sharing()) return stopSharing();
  if (people.length < 2) return say('Espera a que entre la otra persona');
  if (!await screenShare.capture()) return;
  socket.emit('source', { type: 'screen', value: String(Date.now()), title: 'Pantalla compartida' });
  screenShare.offer();
};

/* ---------- Comodidades ---------- */
$('reactions').onclick = e => {
  if (e.target.tagName === 'BUTTON') socket.emit('reaction', e.target.textContent);
};
socket.on('reaction', emoji => {
  const span = document.createElement('span');
  span.textContent = emoji;
  span.style.left = `${10 + Math.random() * 75}%`;
  $('floats').append(span);
  setTimeout(() => span.remove(), 2500);
});

document.addEventListener('keydown', e => {
  if ($('app').hidden || e.ctrlKey || e.metaKey || e.altKey || e.target.closest('input,button,label')) return;
  const action = { ' ': togglePlay, k: togglePlay, ArrowLeft: () => jump(-10),
    ArrowRight: () => jump(10), f: () => $('full').click(), m: () => voice.toggleMic() }[e.key];
  if (action) { e.preventDefault(); action(); }
});

// Evita que el celular apague la pantalla mientras ven la película
async function keepAwake() {
  const wanted = state?.playing || state?.source?.type === 'screen';
  if (!navigator.wakeLock || document.visibilityState !== 'visible') return;
  if (wanted && !wakeLock) {
    wakeLock = 'pidiendo';
    try {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.onrelease = () => { wakeLock = null; };
    } catch { setTimeout(() => { wakeLock = null; }, 10000); }
  } else if (!wanted && wakeLock?.release) wakeLock.release();
}

/* ---------- Personas, chat y llamada ---------- */
function addMessage(text, from, cls = '') {
  const li = document.createElement('li');
  li.className = cls;
  if (from) { const b = document.createElement('b'); b.textContent = `${from}: `; li.append(b); }
  li.append(text);
  $('messages').append(li);
  $('messages').scrollTop = $('messages').scrollHeight;
}
socket.on('chat', m => {
  addMessage(m.text, m.name);
  if (m.from !== socket.id && document.fullscreenElement) say(`${m.name}: ${m.text}`);
});
socket.on('notice', text => addMessage(text, null, 'notice'));
socket.on('people', list => {
  people = list;
  $('people').textContent = list.length < 2 ? 'Esperando a la otra persona…' : list.map(p => p.name).join(' y ');
  const other = list.find(p => p.id !== socket.id);
  fillCard('selfCard', `${me.name} (tú)`, me.name);
  $('peerCard').hidden = !other;
  if (other) fillCard('peerCard', other.name, other.name);
  // Si la otra persona volvió a entrar, le reenviamos la pantalla
  if (list.length === 2 && screenShare.sharing() && !screenShare.connected()) screenShare.offer();
});
socket.on('peer-joined', () => voice.connect());
socket.on('peer-left', () => { voice.close(); screenShare.disconnectPeer(); });
$('chatForm').onsubmit = e => {
  e.preventDefault();
  if ($('msg').value.trim()) socket.emit('chat', $('msg').value);
  $('msg').value = '';
};

/* ---------- Chat de voz ---------- */
function fillCard(id, label, name) {
  $(id).querySelector('.who').textContent = label;
  $(id).querySelector('.avatar').textContent = name.charAt(0).toUpperCase();
}
const status = ({ mic, deaf }) => deaf ? '🔕 Ensordecido' : mic ? '🎤 Micrófono activo' : '🔇 Silenciado';
function renderVoice({ micOn, deaf, camOn, peer }) {
  $('selfCard').querySelector('.status').textContent = status({ mic: micOn, deaf });
  $('peerCard').querySelector('.status').textContent = status(peer);
  $('micBtn').textContent = micOn ? '🎤 Silenciar' : '🔇 Activar micrófono';
  $('mic').textContent = micOn ? '🎤' : '🔇';
  for (const b of document.querySelectorAll('.micToggle')) b.classList.toggle('off', !micOn);
  $('deafBtn').textContent = deaf ? '🔕 Volver a oír' : '🎧 Ensordecer';
  $('camBtn').textContent = camOn ? '📷 Apagar cámara' : '📷 Encender cámara';
}
for (const button of document.querySelectorAll('.micToggle')) button.onclick = () => voice.toggleMic();
$('deafBtn').onclick = () => voice.toggleDeaf();
$('camBtn').onclick = () => voice.toggleCam();
for (const [id, key, set] of [['micVolume', 'vozMia', voice.setMicVolume], ['peerVolume', 'vozOtra', voice.setPeerVolume]]) {
  const input = $(id), output = input.parentElement.querySelector('output');
  const show = () => { output.textContent = `${Math.round(input.value * 100)} %`; };
  input.value = stored(key, 1);
  show();
  if (key === 'vozMia') set(Number(input.value));
  input.oninput = () => { show(); store(key, input.value); set(Number(input.value)); };
  if (key === 'vozOtra') $('joinForm').addEventListener('submit', () => set(Number(input.value)));
}
renderVoice({ micOn: false, deaf: false, camOn: false, peer: { mic: false, deaf: false } });

async function copy(text, done) {
  try { await navigator.clipboard.writeText(text); }
  catch {
    // Sin https el portapapeles moderno no existe
    const area = document.createElement('textarea');
    area.value = text;
    document.body.append(area);
    area.select();
    const ok = document.execCommand('copy');
    area.remove();
    if (!ok) return addMessage(`Copia esto: ${text}`, null, 'notice');
  }
  say(done);
}
$('copyCode').onclick = () => copy(me.room, 'Código copiado');
$('invite').onclick = () => copy(location.href, 'Enlace copiado');
