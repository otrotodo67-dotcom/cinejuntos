// Compartir pantalla: una sola vía (quien comparte ofrece, la otra persona responde).
function createScreenShare(socket, { view, onEnded, onBlocked, say }) {
  let pc = null, stream = null, session = '', pending = [];

  function close() {
    pc?.close();
    pc = null;
    pending = [];
    view.srcObject = null;
  }

  function connect(id) {
    close();
    session = id;
    const c = pc = new RTCPeerConnection(ICE);
    c.onicecandidate = e => e.candidate && socket.emit('screen-signal', { id, candidate: e.candidate });
    c.onconnectionstatechange = () => {
      if (c.connectionState === 'failed') say('No se pudo conectar la pantalla (puede requerir servidor TURN)', 10000);
    };
    return c;
  }

  // Quien comparte: (re)envía la oferta a la otra persona
  async function offer() {
    if (!stream) return;
    const c = connect(Math.random().toString(36).slice(2));
    const id = session;
    for (const track of stream.getTracks()) {
      const sender = c.addTrack(track, stream);
      if (track.kind !== 'video') continue;
      const p = sender.getParameters();
      p.encodings = p.encodings?.length ? p.encodings : [{}];
      p.encodings[0].maxBitrate = 4_000_000;
      sender.setParameters(p).catch(() => {});
    }
    await c.setLocalDescription();
    socket.emit('screen-signal', { id, description: c.localDescription });
  }

  // Sonido de película: estéreo y más bitrate que el de una llamada
  const stereo = sdp => sdp.replace(/(a=fmtp:\d+ .*useinbandfec=1)/g, '$1;stereo=1;maxaveragebitrate=128000');

  socket.on('screen-signal', async ({ id, description, candidate } = {}) => {
    try {
      if (description?.type === 'offer') {
        const c = connect(id);
        const media = new MediaStream();
        c.ontrack = e => {
          media.addTrack(e.track);
          if (view.srcObject !== media) view.srcObject = media;
          view.play().catch(e => { if (e.name === 'NotAllowedError') onBlocked(); });
        };
        await c.setRemoteDescription(description);
        const answer = await c.createAnswer();
        await c.setLocalDescription({ type: 'answer', sdp: stereo(answer.sdp) });
        socket.emit('screen-signal', { id, description: c.localDescription });
      } else if (id === session && pc) {
        if (description) {
          await pc.setRemoteDescription(description);
        } else if (candidate && pc.remoteDescription) await pc.addIceCandidate(candidate);
        else if (candidate) pending.push(candidate);
      }
      if (pc?.remoteDescription) for (const c of pending.splice(0)) await pc.addIceCandidate(c);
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

  function stop() {
    stream?.getTracks().forEach(t => t.stop());
    stream = null;
    close();
  }

  return {
    capture, offer, stop, disconnectPeer: close,
    sharing: () => Boolean(stream),
    connected: () => Boolean(pc),
  };
}
