// Compartir pantalla: quien comparte envía a cada persona; las demás solo reciben.
function createScreenShare(socket, { view, onEnded, onBlocked, say }) {
  const viewers = new Map(); // para quien comparte: id -> conexión
  let watching = null;       // para quien mira: conexión con quien comparte
  let stream = null;

  const newSession = () => Math.random().toString(36).slice(2);

  function connect(to, session) {
    const pc = new RTCPeerConnection(ICE);
    pc.onicecandidate = e => e.candidate && socket.emit('screen-signal', { to, id: session, candidate: e.candidate });
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'failed') say('No se pudo conectar la pantalla (puede requerir servidor TURN)', 10000);
    };
    return { pc, session, pending: [] };
  }

  function closeView() {
    watching?.pc.close();
    watching = null;
    view.srcObject = null;
  }

  // Cuantas más personas miran, menos bitrate para cada una (la subida se reparte)
  function balance() {
    const max = Math.min(4_000_000, Math.round(8_000_000 / Math.max(1, viewers.size)));
    for (const { pc } of viewers.values()) {
      for (const sender of pc.getSenders()) {
        if (sender.track?.kind !== 'video') continue;
        const p = sender.getParameters();
        p.encodings = p.encodings?.length ? p.encodings : [{}];
        p.encodings[0].maxBitrate = max;
        sender.setParameters(p).catch(() => {});
      }
    }
  }

  function drop(id) {
    viewers.get(id)?.pc.close();
    if (viewers.delete(id)) balance();
  }

  async function offer(to) {
    if (!stream) return;
    viewers.get(to)?.pc.close();
    const v = connect(to, newSession());
    viewers.set(to, v);
    for (const track of stream.getTracks()) v.pc.addTrack(track, stream);
    balance();
    await v.pc.setLocalDescription();
    socket.emit('screen-signal', { to, id: v.session, description: v.pc.localDescription });
  }

  // Sonido de película: estéreo y más bitrate que el de una llamada
  const stereo = sdp => sdp.replace(/(a=fmtp:\d+ .*useinbandfec=1)/g, '$1;stereo=1;maxaveragebitrate=128000');

  socket.on('screen-signal', async ({ from, id, description, candidate } = {}) => {
    try {
      let link;
      if (description?.type === 'offer') {
        closeView();
        link = watching = connect(from, id);
        const media = new MediaStream();
        link.pc.ontrack = e => {
          media.addTrack(e.track);
          if (view.srcObject !== media) view.srcObject = media;
          view.play().catch(err => { if (err.name === 'NotAllowedError') onBlocked(); });
        };
        await link.pc.setRemoteDescription(description);
        const answer = await link.pc.createAnswer();
        await link.pc.setLocalDescription({ type: 'answer', sdp: stereo(answer.sdp) });
        socket.emit('screen-signal', { to: from, id, description: link.pc.localDescription });
      } else {
        link = viewers.get(from)?.session === id ? viewers.get(from)
          : watching?.session === id ? watching : null;
        if (!link) return;
        if (description) await link.pc.setRemoteDescription(description);
        else if (candidate) link.pending.push(candidate);
      }
      if (link.pc.remoteDescription) for (const c of link.pending.splice(0)) await link.pc.addIceCandidate(c);
    } catch (e) { console.warn('pantalla', e); }
  });

  // Debe llamarse directamente desde un clic
  async function capture() {
    if (!navigator.mediaDevices?.getDisplayMedia) {
      say('Este dispositivo no puede compartir pantalla. Hazlo desde un computador.', 8000);
      return false;
    }
    try {
      stream = await navigator.mediaDevices.getDisplayMedia({
        video: { width: { max: 1920 }, height: { max: 1080 }, frameRate: { ideal: 30 } },
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
        selfBrowserSurface: 'exclude',
      });
    } catch (e) {
      say(e.name === 'NotAllowedError' ? 'No se compartió la pantalla'
        : 'Este navegador no permite compartir pantalla. Usa Chrome o Edge en un computador.', 8000);
      return false;
    }
    stream.getVideoTracks()[0].contentHint = 'motion';
    stream.getVideoTracks()[0].onended = onEnded; // botón "Dejar de compartir" del navegador
    if (!stream.getAudioTracks().length)
      say('Se está compartiendo SIN sonido. Vuelve a compartir una pestaña y activa el audio.', 12000);
    return true;
  }

  // Deja de enviar mi pantalla
  function stopSending() {
    stream?.getTracks().forEach(t => t.stop());
    stream = null;
    for (const id of [...viewers.keys()]) drop(id);
  }

  return {
    capture, offer, drop, stopSending, closeView,
    stop: () => { stopSending(); closeView(); },
    sharing: () => Boolean(stream),
  };
}
