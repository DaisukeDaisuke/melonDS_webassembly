const protocol = 'melonds-ap-v4';
const OPEN_UDP = 1, OPEN_TCP = 2, DATA = 3, CLOSE = 4, FIN = 5, FAILED = 6, WINDOW = 7, RESET = 8;
const UDP_BIND = 9, UDP_PUSH = 10, UDP_READY = 11, UDP_SEND = 12;
const HEADER_BYTES = 5;

export async function connectApWebSocket(value) {
  const url = new URL(value);
  if (!['ws:', 'wss:'].includes(url.protocol) || url.username || url.password || url.hash) {
    throw new TypeError('AP proxy requires a ws:// or wss:// URL');
  }
  const socket = new WebSocket(url, protocol);
  socket.binaryType = 'arraybuffer';
  const flows = new Map();
  const udp = new Map();
  const tcp = new Map();
  let nextId = 1;
  let reset, binding, inbound;
  const fixedPorts = new Set();

  function send(kind, id, bytes = new Uint8Array()) {
    if (socket.readyState !== WebSocket.OPEN) throw Error('AP proxy WebSocket is closed');
    const frame = new Uint8Array(HEADER_BYTES + bytes.length);
    frame[0] = kind;
    new DataView(frame.buffer).setUint32(1, id);
    frame.set(bytes, HEADER_BYTES);
    socket.send(frame);
  }

  async function sendData(flow, bytes) {
    send(DATA, flow.id, bytes);
    while (flows.get(flow.id) === flow && socket.readyState === WebSocket.OPEN && socket.bufferedAmount > 65536) {
      await new Promise(resolve => setTimeout(resolve, 4));
    }
  }

  function open(table, key, port, deliver, broadcast = false) {
    while (flows.has(nextId)) nextId = ((nextId + 1) >>> 0) || 1;
    const id = nextId;
    nextId = ((nextId + 1) >>> 0) || 1;
    const address = [port >>> 8, port & 255];
    if (table === udp) address.push(Number(broadcast));
    send(table === tcp ? OPEN_TCP : OPEN_UDP, id, Uint8Array.from(address));
    const flow = { table, key, id, deliver, acknowledged: 0 };
    flows.set(id, flow);
    table.set(key, flow);
    return flow;
  }

  function forget(flow) {
    if (flows.get(flow.id) !== flow) return;
    flows.delete(flow.id);
    flow.table.delete(flow.key);
  }

  function sendControl(kind, flow, data) {
    if (socket.readyState !== WebSocket.OPEN) return;
    try { send(kind, flow.id, data); } catch { forget(flow); }
  }

  function failFlow(flow, notifyServer = true) {
    if (flows.get(flow.id) !== flow) return;
    forget(flow);
    if (notifyServer) sendControl(CLOSE, flow);
    if (flow.table === tcp) {
      Promise.resolve().then(() => flow.deliver({ reset: true })).catch(() => {});
    }
  }

  socket.addEventListener('message', event => {
    const bytes = new Uint8Array(event.data);
    const kind = bytes[0];
    if (bytes.length < HEADER_BYTES) {
      socket.close(4002, 'Invalid proxy frame');
      return;
    }
    const id = new DataView(bytes.buffer).getUint32(1);
    if (kind === RESET && id === 0 && bytes.length === HEADER_BYTES) {
      reset?.finish();
      return;
    }
    if (reset) return;
    if (id === 0 && kind === UDP_READY) {
      binding?.finish(bytes.length === HEADER_BYTES + 1 && bytes[HEADER_BYTES] === 1
        ? null : Error('Fixed UDP port is not configured or already in use'));
      return;
    }
    if (id === 0 && kind === UDP_PUSH && bytes.length >= HEADER_BYTES + 4 && bytes.length <= HEADER_BYTES + 4 + 65507) {
      const view = new DataView(bytes.buffer);
      const sourcePort = view.getUint16(HEADER_BYTES), port = view.getUint16(HEADER_BYTES + 2);
      if (sourcePort && fixedPorts.has(port)) {
        Promise.resolve(inbound?.({ sourcePort, port, data: bytes.subarray(HEADER_BYTES + 4) }))
          .catch(error => console.error('Fixed UDP delivery failed', error));
      }
      return;
    }
    const flow = flows.get(id);
    if (!flow) return;
    const payload = bytes.subarray(HEADER_BYTES);
    const isTcp = flow.table === tcp;
    if (kind === FAILED || kind === CLOSE) {
      failFlow(flow, false);
    } else if (isTcp && kind === WINDOW && payload.length === 4) {
      const written = new DataView(payload.buffer, payload.byteOffset).getUint32(0);
      Promise.resolve().then(() => flow.deliver({ written })).catch(() => failFlow(flow));
    } else if (isTcp && (kind === DATA || (kind === FIN && !payload.length))) {
      Promise.resolve().then(() => flow.deliver(kind === FIN ? { close: true } : { data: payload }))
        .catch(() => failFlow(flow));
    } else if (!isTcp && kind === DATA && payload.length >= 2 && payload.length <= 65509) {
      const port = (payload[0] << 8) | payload[1];
      Promise.resolve().then(() => flow.deliver(payload.subarray(2), port))
        .catch(() => failFlow(flow));
    } else {
      failFlow(flow);
    }
  });
  socket.addEventListener('close', () => {
    reset?.finish(Error('AP proxy WebSocket closed during reset'));
    binding?.finish(Error('AP proxy WebSocket closed during UDP registration'));
    for (const flow of tcp.values()) failFlow(flow, false);
    flows.clear();
    udp.clear();
  });

  await new Promise((resolve, reject) => {
    function finish(error) {
      clearTimeout(timeout);
      socket.removeEventListener('open', ready);
      socket.removeEventListener('close', failed);
      socket.removeEventListener('error', failed);
      if (error) {
        socket.close();
        reject(error);
      } else resolve();
    }
    const ready = () => finish(socket.protocol === protocol ? null : Error('AP proxy WebSocket protocol mismatch'));
    const failed = () => finish(Error('Could not connect to AP proxy WebSocket'));
    const timeout = setTimeout(failed, 10000);
    socket.addEventListener('open', ready);
    socket.addEventListener('close', failed);
    socket.addEventListener('error', failed);
  });

  const tcpKey = peer => `${peer.address}:${peer.port}>${peer.localAddress}:${peer.localPort}`;
  return {
    async listenUdp(ports, deliver) {
      if (!ports.length) return;
      if (binding || fixedPorts.size) throw Error('Fixed UDP ports already registered');
      const payload = new Uint8Array(ports.length * 2);
      const view = new DataView(payload.buffer);
      ports.forEach((port, index) => view.setUint16(index * 2, port));
      inbound = deliver;
      ports.forEach(port => fixedPorts.add(port));
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => binding?.finish(Error('Fixed UDP registration timed out; update proxy.py')), 10000);
        binding = { finish(error) {
          clearTimeout(timer);
          binding = null;
          if (error) { fixedPorts.clear(); reject(error); }
          else resolve();
        } };
        try { send(UDP_BIND, 0, payload); } catch (error) { binding.finish(error); }
      });
    },
    reset() {
      if (reset) return reset.promise;
      flows.clear();
      tcp.clear();
      udp.clear();
      if (socket.readyState !== WebSocket.OPEN) return Promise.resolve();
      let finish;
      const promise = new Promise((resolve, reject) => {
        const timer = setTimeout(() => finish(Error('AP proxy reset timed out')), 10000);
        finish = error => {
          clearTimeout(timer);
          reset = null;
          if (error) {
            socket.close();
            reject(error);
          } else {
            nextId = 1;
            resolve();
          }
        };
      });
      reset = { finish, promise };
      try { send(RESET, 0); } catch (error) { finish(error); }
      return promise;
    },
    sendUdp(packet, deliver) {
      if (socket.readyState !== WebSocket.OPEN) return;
      if (fixedPorts.has(packet.port)) {
        const firstOctet = Number(packet.destinationAddress.split('.')[0]);
        const multicast = firstOctet >= 224 && firstOctet <= 239;
        const payload = new Uint8Array(5 + (multicast ? 4 : 0) + packet.data.length);
        const view = new DataView(payload.buffer);
        view.setUint16(0, packet.port);
        view.setUint16(2, packet.localPort);
        payload[4] = multicast ? 2 : Number(packet.destinationAddress === '255.255.255.255');
        if (multicast) payload.set(packet.destinationAddress.split('.').map(Number), 5);
        payload.set(packet.data, multicast ? 9 : 5);
        send(UDP_SEND, 0, payload);
        return;
      }
      const key = `${packet.address}:${packet.port}>${packet.destinationAddress}:${packet.localPort}`;
      const flow = udp.get(key) || open(udp, key, packet.localPort, deliver, packet.destinationAddress === '255.255.255.255');
      flow.deliver = deliver;
      return sendData(flow, packet.data);
    },
    tcp: {
      onConnect(peer, deliver) { open(tcp, tcpKey(peer), peer.localPort, deliver); },
      onData(data, peer) {
        const flow = tcp.get(tcpKey(peer));
        if (!flow) throw Error('AP proxy TCP flow is closed');
        return sendData(flow, data);
      },
      onAck(peer, length) {
        const flow = tcp.get(tcpKey(peer));
        if (!flow || socket.readyState !== WebSocket.OPEN) return;
        flow.acknowledged += length;
        if (flow.acknowledged < 16384) return;
        const credit = new Uint8Array(4);
        new DataView(credit.buffer).setUint32(0, flow.acknowledged);
        flow.acknowledged = 0;
        sendControl(WINDOW, flow, credit);
      },
      onEnd(peer) {
        const flow = tcp.get(tcpKey(peer));
        if (flow) sendControl(FIN, flow);
      },
      onClose(peer) {
        const flow = tcp.get(tcpKey(peer));
        if (!flow) return;
        forget(flow);
        sendControl(CLOSE, flow);
      }
    },
    close() {
      flows.clear();
      tcp.clear();
      udp.clear();
      socket.close();
    }
  };
}
