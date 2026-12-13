// Canal de voz estilo Discord (y cámara opcional). Cada persona se conecta
// directamente con cada una de las demás (malla WebRTC).
// El micrófono arranca apagado.
const ICE = { iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] };

function createVoice(socket, { localCam, cams, say, onUpdate, onSpeaking }) {
  const peers = new Map();   // id de la otra persona -> conexión
  const volumes = new Map(); // id -> volumen elegido (0 a 2)
  let ctx = null, mic = null, cam = null, micOn = false, deaf = false, resumeMic = false, busy = false;
  let micVolume = 1;
  // iPhone ignora el volumen de los elementos de audio: allí se usa siempre WebAudio
  const probe = new Audio();
  probe.volume = 0.5;
  const onlyWebAudio = probe.volume !== 0.5;

  const update = () => onUpdate({ micOn, deaf, camOn: Boolean(cam),
    peers: new Map([...peers].map(([id, p]) => [id, { ...p.state, link: p.pc.connectionState }])) });
  const sendState = to => socket.emit('signal', { to, voice: { mic: micOn, cam: Boolean(cam), deaf } });
  const broadcastState = () => peers.forEach((_p, id) => sendState(id));

  // Debe llamarse desde un toque o clic
  function unlock() {
    ctx ||= new (window.AudioContext || window.webkitAudioContext)();
    if (ctx.state === 'suspended') ctx.resume();
    peers.forEach(p => p.speaker.srcObject && p.speaker.play().catch(() => {}));
  }
  document.addEventListener('click', () => ctx && unlock());

  function meter(node) {
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 512;
    node.connect(analyser);
    return analyser;
  }
  const samples = new Uint8Array(512);
  function loud(analyser) {
    if (!analyser) return false;
    analyser.getByteTimeDomainData(samples);
    let sum = 0;
    for (const v of samples) sum += ((v - 128) / 128) ** 2;
    return Math.sqrt(sum / samples.length) > 0.025;
  }
  setInterval(() => onSpeaking(micOn && loud(mic?.meter), new Set([...peers]
    .filter(([, p]) => p.state.mic && !deaf && loud(p.meter)).map(([id]) => id))), 120);

  function applyVolume(id) {
    const p = peers.get(id);
    if (!p) return;
    const v = deaf ? 0 : volumes.get(id) ?? 1;
    // Hasta 100 % se usa el elemento de audio (mejor cancelación de eco); de ahí en adelante, ganancia
    const boost = onlyWebAudio || v > 1;
    p.speaker.muted = boost;
    if (!boost) p.speaker.volume = v;
    if (p.gain) p.gain.gain.value = boost ? v : 0;
  }

  function drop(id) {
    const p = peers.get(id);
    if (!p) return;
    peers.delete(id);
    p.pc.close();
    p.source?.disconnect();
    p.gain?.disconnect();
    p.speaker.srcObject = null;
    p.video.srcObject = null;
    p.video.remove();
    update();
  }
  const close = () => [...peers.keys()].forEach(drop);

  function create(id, session) {
    drop(id);
    const pc = new RTCPeerConnection(ICE);
    const speaker = new Audio();
    speaker.autoplay = true;
    const video = document.createElement('video');
    Object.assign(video, { autoplay: true, playsInline: true, muted: true, className: 'remoteCam' });
    cams.prepend(video);
    const p = { pc, session, speaker, video, pending: [], state: { mic: false, cam: false, deaf: false } };
    peers.set(id, p);
    pc.onicecandidate = e => e.candidate && socket.emit('signal', { to: id, id: session, candidate: e.candidate });
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'failed') say('No hay conexión de voz y video. Falta o falla el servidor TURN.', 15000);
      update();
    };
    pc.ontrack = ({ track }) => {
      const stream = new MediaStream([track]);
      if (track.kind === 'video') {
        video.srcObject = stream;
        video.play().catch(() => {});
        return;
      }
      unlock();
      speaker.srcObject = stream;
      speaker.play().catch(() => say('Toca la pantalla para escuchar a los demás'));
      p.source = ctx.createMediaStreamSource(stream);
      p.meter = meter(p.source);
      p.gain = ctx.createGain();
      p.source.connect(p.gain).connect(ctx.destination);
      applyVolume(id);
    };
    return p;
  }

  const attachTo = p => Promise.all([
    p.audioTx?.sender.replaceTrack(mic?.track ?? null),
    p.videoTx?.sender.replaceTrack(cam?.getVideoTracks()[0] ?? null),
  ]).catch(e => console.warn('voz', e));
  const attach = () => Promise.all([...peers.values()].map(attachTo));

  // Lo llama quien ya estaba en la sala cuando entra alguien
  async function connect(id) {
    const p = create(id, Math.random().toString(36).slice(2));
    p.audioTx = p.pc.addTransceiver('audio', { direction: 'sendrecv' });
    p.videoTx = p.pc.addTransceiver('video', { direction: 'sendrecv' });
    update();
    await attachTo(p);
    await p.pc.setLocalDescription();
    socket.emit('signal', { to: id, id: p.session, description: p.pc.localDescription });
  }

  socket.on('signal', async ({ from, id, description, candidate, voice } = {}) => {
    try {
      let p = peers.get(from);
      if (voice) {
        if (!p) return;
        p.state = { mic: !!voice.mic, cam: !!voice.cam, deaf: !!voice.deaf };
        p.video.classList.toggle('on', p.state.cam);
        return update();
      }
      if (description?.type === 'offer') {
        p = create(from, id);
        await p.pc.setRemoteDescription(description);
        for (const t of p.pc.getTransceivers()) {
          t.direction = 'sendrecv';
          if (t.receiver.track.kind === 'audio') p.audioTx = t; else p.videoTx = t;
        }
        await attachTo(p);
        await p.pc.setLocalDescription();
        socket.emit('signal', { to: from, id, description: p.pc.localDescription });
        sendState(from);
        update();
      } else if (!p || id !== p.session) return;
      else if (description) {
        await p.pc.setRemoteDescription(description);
        sendState(from);
      } else if (candidate) p.pending.push(candidate);
      if (p.pc.remoteDescription) for (const c of p.pending.splice(0)) await p.pc.addIceCandidate(c);
    } catch (e) { console.warn('voz', e); }
  });

  function releaseMic() {
    mic?.stream.getTracks().forEach(t => t.stop());
    mic?.source.disconnect();
    mic?.gain.disconnect();
    mic?.track.stop();
    mic = null;
    micOn = false;
  }

  async function setMic(on) {
    if (busy || on === micOn) return;
    if (!on) releaseMic();
    else {
      if (!navigator.mediaDevices) return say('El micrófono necesita abrir la página con https o en localhost');
      busy = true;
      try {
        unlock();
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        });
        const source = ctx.createMediaStreamSource(stream);
        const gain = ctx.createGain();
        gain.gain.value = micVolume;
        const out = ctx.createMediaStreamDestination();
        source.connect(gain).connect(out);
        mic = { stream, source, gain, meter: meter(gain), track: out.stream.getAudioTracks()[0] };
        micOn = true;
        deaf = false;
      } catch { say('No se pudo usar el micrófono. Revisa el permiso del navegador.'); }
      busy = false;
    }
    await attach();
    peers.forEach((_p, id) => applyVolume(id));
    broadcastState();
    update();
  }

  // Ensordecer: no escuchas y tu micrófono se apaga (como en Discord)
  async function toggleDeaf() {
    const next = !deaf;
    if (next) { resumeMic = micOn; await setMic(false); }
    deaf = next;
    peers.forEach((_p, id) => applyVolume(id));
    broadcastState();
    update();
    if (!next && resumeMic) await setMic(true);
  }

  async function toggleCam() {
    if (cam) {
      cam.getTracks().forEach(t => t.stop());
      cam = null;
    } else {
      try {
        cam = await navigator.mediaDevices.getUserMedia({ video: { width: 480, facingMode: 'user' } });
      } catch { return say('No se pudo usar la cámara. Revisa el permiso del navegador.'); }
    }
    localCam.srcObject = cam;
    localCam.classList.toggle('on', Boolean(cam));
    await attach();
    broadcastState();
    update();
  }

  return {
    unlock, connect, drop, close, toggleDeaf, toggleCam,
    toggleMic: () => setMic(!micOn),
    setMicVolume: v => { micVolume = v; if (mic) mic.gain.gain.value = v; },
    setPeerVolume: (id, v) => { volumes.set(id, v); applyVolume(id); },
  };
}
