"use strict";
(function (root) {
  const keys = ['camera_high', 'camera_left', 'camera_right'];
  function unpack(buffer) {
    const header = new DataView(buffer);
    let offset = keys.length * 12;
    const frames = keys.map((key, i) => {
      const size = header.getUint32(i * 12);
      const stamp = header.getFloat64(i * 12 + 4);
      const jpeg = new Uint8Array(buffer, offset, size);
      offset += size;
      return {key, stamp, jpeg};
    });
    if (offset !== buffer.byteLength) throw new Error('Invalid preview size');
    return frames;
  }

  let active = null;
  let legacy = false;
  function stop() {
    const session = active;
    if (!session) return;
    active = null;
    clearTimeout(session.timer);
    session.socket.close();
    for (const {image, canvas} of session.views) {
      canvas.remove();
      image.style.removeProperty('display');
    }
  }

  function sync(images, fallback) {
    if (!images.length) { stop(); return false; }
    if (legacy || !root.WebSocket || !root.createImageBitmap || !root.requestAnimationFrame) return false;
    if (active && active.views.length === images.length &&
        active.views.every(view => images.includes(view.image))) return true;
    stop();
    const url = new URL('/api/console/cameras/live', root.location.href);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    let socket;
    try { socket = new root.WebSocket(url); } catch { legacy = true; return false; }
    const session = active = {socket, views: [], timer: null, skew: null};
    function fail() {
      if (active !== session) return;
      stop();
      legacy = true;
      fallback();
    }
    socket.onclose = socket.onerror = fail;
    socket.binaryType = 'arraybuffer';
    for (const image of images) {
      const canvas = image.ownerDocument.createElement('canvas');
      canvas.style.cssText = 'display:block;width:100%;height:100%;min-height:0;object-fit:contain;background:#111';
      canvas.setAttribute('role', 'img');
      canvas.setAttribute('aria-label', image.alt);
      image.style.setProperty('display', 'none', 'important');
      image.after(canvas);
      session.views.push({image, canvas, ctx:canvas.getContext('2d', {alpha:false})});
    }
    session.timer = setTimeout(fail, 2500);
    const requested = [];
    function requestFrame() {
      requested.push(root.performance.now());
      socket.send('next');
    }
    socket.onopen = () => {
      // Two credits overlap network transit and decode without a growing queue.
      if (active === session) { requestFrame(); requestFrame(); }
    };
    let received = 0, latestDecoded = 0;
    socket.onmessage = async event => {
      if (active !== session) return;
      const id = ++received;
      const requestedAt = requested.shift();
      // Bound latency without comparing clocks on two different machines.
      const expired = () => root.performance.now() - requestedAt > 200;
      let decoded;
      try {
        if (expired()) return requestFrame();
        const frames = unpack(event.data);
        decoded = await Promise.all(frames.map(async ({jpeg}) => {
          if (!jpeg.length) return null;
          try { return await root.createImageBitmap(new Blob([jpeg], {type:'image/jpeg'})); }
          catch { return null; }
        }));
        if (active !== session) return;
        latestDecoded = Math.max(latestDecoded, id);
        await new Promise(resolve => root.requestAnimationFrame(resolve));
        if (active !== session) return;
        // Both credits can complete in the same paint after a stall. Only show
        // the newer batch, and release both credits independently.
        if (id === latestDecoded && !expired()) {
          if (decoded.every(x => !x) && frames.some(f => f.jpeg.length)) return fail();
          for (const {image, canvas, ctx} of session.views) {
            const index = keys.indexOf(image.dataset.camera);
            const frame = decoded[index];
            if (!frame) { ctx.clearRect(0, 0, canvas.width, canvas.height); continue; }
            if (canvas.width !== frame.width) canvas.width = frame.width;
            if (canvas.height !== frame.height) canvas.height = frame.height;
            ctx.drawImage(frame, 0, 0);
          }
          const stamps = frames.map(f => f.stamp);
          session.skew = decoded.every(Boolean) && stamps.every(Number.isFinite)
            ? Math.round((Math.max(...stamps) - Math.min(...stamps)) * 1000) : null;
          clearTimeout(session.timer);
          session.timer = setTimeout(fail, 1500);
        }
        requestFrame();
      } catch { fail(); }
      finally { if (decoded) decoded.forEach(frame => frame?.close()); }
    };
    return true;
  }
  function reset() { stop(); legacy = false; }
  root.CobotCameraLive = {sync, reset, isActive: () => !!active, skew: () => active?.skew};
})(typeof window === 'undefined' ? globalThis : window);
