// Llamada de voz/video directa (WebRTC, "perfect negotiation").
// El servidor entrega la lista definitiva (incluye TURN si está configurado)
const ICE = { iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] };
function createCall(socket, { localEl, remoteEl, onChange, say }) {
  let pc = null, stream = null, making = false, ignoring = false, polite = false;

  function peer() {
    if (pc) return pc;
    pc = new RTCPeerConnection(ICE);
    pc.onicecandidate = e => e.candidate && socket.emit('signal', { candidate: e.candidate });
    pc.ontrack = e => {
      remoteEl.srcObject = e.streams[0];
      remoteEl.classList.add('on');
      remoteEl.play().catch(() => say('Toca la pantalla para escuchar la llamada'));
      document.addEventListener('click', () => remoteEl.play().catch(() => {}), { once: true });
    };
    pc.onnegotiationneeded = async () => {
      try {
        making = true;
        await pc.setLocalDescription();
        socket.emit('signal', { description: pc.localDescription });
      } finally { making = false; }
    };
    pc.onconnectionstatechange = () => {
      if (pc?.connectionState === 'failed') say('No se pudo conectar la llamada (puede requerir servidor TURN)');
    };
    return pc;
  }

  socket.on('signal', async ({ description, candidate, hangup } = {}) => {
    if (hangup) return stop(false);
    try {
      if (description) {
        const c = peer();
        const collision = description.type === 'offer' && (making || c.signalingState !== 'stable');
        ignoring = !polite && collision;
        if (ignoring) return;
        await c.setRemoteDescription(description);
        if (description.type === 'offer') {
          await c.setLocalDescription();
          socket.emit('signal', { description: c.localDescription });
          onChange(true);
          if (!stream) say('Te están llamando: toca "Llamada de voz" o "Videollamada" para responder');
        }
      } else if (candidate) {
        await peer().addIceCandidate(candidate).catch(e => { if (!ignoring) throw e; });
      }
    } catch (e) { console.warn('llamada', e); }
  });

  async function start(video) {
    if (!navigator.mediaDevices) return say('La llamada necesita abrir la página con https');
    try {
      const media = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true },
        video: video ? { width: 480, facingMode: 'user' } : false,
      });
      const c = peer();
      c.getSenders().forEach(s => s.track && c.removeTrack(s));
      stream?.getTracks().forEach(t => t.stop());
      stream = media;
      stream.getTracks().forEach(t => c.addTrack(t, stream));
      localEl.srcObject = video ? stream : null;
      localEl.classList.toggle('on', video);
      onChange(true);
    } catch { say('No se pudo usar el micrófono o la cámara. Revisa los permisos.'); }
  }

  function stop(notify = true) {
    if (notify) socket.emit('signal', { hangup: true });
    stream?.getTracks().forEach(t => t.stop());
    pc?.close();
    pc = stream = null;
    for (const el of [localEl, remoteEl]) { el.srcObject = null; el.classList.remove('on'); }
    onChange(false);
  }

  // Solo una de las dos partes cede cuando ambas llaman al mismo tiempo
  return { start, stop, setPolite: v => { polite = v; } };
}
