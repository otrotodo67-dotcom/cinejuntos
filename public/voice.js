// Canal de voz estilo Discord (y cámara opcional) sobre una sola conexión WebRTC.
// La conexión se abre al estar los dos en la sala; el micrófono arranca apagado.
const ICE = { iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] };

function createVoice(socket, { localCam, remoteCam, say, onUpdate, onSpeaking }) {
  let pc = null, session = '', pending = [], audioTx = null, videoTx = null;
  let ctx = null, mic = null, cam = null, micOn = false, deaf = false, resumeMic = false, busy = false;
  let peer = { mic: false, cam: false, deaf: false };
  let micVolume = 1, peerVolume = 1;
  let remoteSource = null, remoteGain = null, remoteMeter = null;
  const speaker = new Audio();
  speaker.autoplay = true;
  // iPhone ignora el volumen de los elementos de audio: allí se usa siempre WebAudio
  const probe = new Audio();
  probe.volume = 0.5;
  const onlyWebAudio = probe.volume !== 0.5;

  const update = () => onUpdate({ micOn, deaf, camOn: Boolean(cam), peer });
  const sendState = () => socket.emit('signal', { voice: { mic: micOn, cam: Boolean(cam), deaf } });

  // Debe llamarse desde un toque o clic
  function unlock() {
    ctx ||= new (window.AudioContext || window.webkitAudioContext)();
    if (ctx.state === 'suspended') ctx.resume();
    if (speaker.srcObject) speaker.play().catch(() => {});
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
  setInterval(() => onSpeaking(micOn && loud(mic?.meter), peer.mic && !deaf && loud(remoteMeter)), 120);

  function applyPeerVolume() {
    const v = deaf ? 0 : peerVolume;
    // Hasta 100 % se usa el elemento de audio (mejor cancelación de eco); de ahí en adelante, ganancia
    const boost = onlyWebAudio || v > 1;
    speaker.muted = boost;
    if (!boost) speaker.volume = v;
    if (remoteGain) remoteGain.gain.value = boost ? v : 0;
  }

  function close() {
    pc?.close();
    pc = audioTx = videoTx = null;
    pending = [];
    remoteSource?.disconnect();
    remoteGain?.disconnect();
    remoteSource = remoteGain = remoteMeter = null;
    speaker.srcObject = null;
    remoteCam.srcObject = null;
    peer = { mic: false, cam: false, deaf: false };
    remoteCam.classList.remove('on');
    update();
  }

  function create(id) {
    close();
    session = id;
    const c = pc = new RTCPeerConnection(ICE);
    c.onicecandidate = e => e.candidate && socket.emit('signal', { id, candidate: e.candidate });
    c.onconnectionstatechange = () => {
      if (c.connectionState === 'failed') say('No se pudo conectar la voz (puede requerir servidor TURN)', 10000);
    };
    c.ontrack = ({ track }) => {
      const stream = new MediaStream([track]);
      if (track.kind === 'video') {
        remoteCam.srcObject = stream;
        remoteCam.play().catch(() => {});
        return;
      }
      unlock();
      speaker.srcObject = stream;
      speaker.play().catch(() => say('Toca la pantalla para escuchar a la otra persona'));
      remoteSource = ctx.createMediaStreamSource(stream);
      remoteMeter = meter(remoteSource);
      remoteGain = ctx.createGain();
      remoteSource.connect(remoteGain).connect(ctx.destination);
      applyPeerVolume();
    };
    return c;
  }

  const attach = () => Promise.all([
    audioTx?.sender.replaceTrack(mic?.track ?? null),
    videoTx?.sender.replaceTrack(cam?.getVideoTracks()[0] ?? null),
  ]);

  // Lo llama quien ya estaba en la sala cuando entra la otra persona
  async function connect() {
    const c = create(Math.random().toString(36).slice(2));
    const id = session;
    audioTx = c.addTransceiver('audio', { direction: 'sendrecv' });
    videoTx = c.addTransceiver('video', { direction: 'sendrecv' });
    await attach();
    await c.setLocalDescription();
    socket.emit('signal', { id, description: c.localDescription });
  }

  socket.on('signal', async ({ id, description, candidate, voice } = {}) => {
    try {
      if (voice) {
        peer = { mic: !!voice.mic, cam: !!voice.cam, deaf: !!voice.deaf };
        remoteCam.classList.toggle('on', peer.cam);
        return update();
      }
      if (description?.type === 'offer') {
        const c = create(id);
        await c.setRemoteDescription(description);
        for (const t of c.getTransceivers()) {
          t.direction = 'sendrecv';
          if (t.receiver.track.kind === 'audio') audioTx = t; else videoTx = t;
        }
        await attach();
        await c.setLocalDescription();
        socket.emit('signal', { id, description: c.localDescription });
        sendState();
      } else if (id !== session || !pc) return;
      else if (description) {
        await pc.setRemoteDescription(description);
        sendState();
      } else if (candidate) pending.push(candidate);
      if (pc?.remoteDescription) for (const c of pending.splice(0)) await pc.addIceCandidate(c);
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
    applyPeerVolume();
    sendState();
    update();
  }

  // Ensordecer: no escuchas y tu micrófono se apaga (como en Discord)
  async function toggleDeaf() {
    const next = !deaf;
    if (next) { resumeMic = micOn; await setMic(false); }
    deaf = next;
    applyPeerVolume();
    sendState();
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
    sendState();
    update();
  }

  return {
    unlock, connect, close, toggleDeaf, toggleCam,
    toggleMic: () => setMic(!micOn),
    setMicVolume: v => { micVolume = v; if (mic) mic.gain.gain.value = v; },
    setPeerVolume: v => { peerVolume = v; unlock(); applyPeerVolume(); },
  };
}
