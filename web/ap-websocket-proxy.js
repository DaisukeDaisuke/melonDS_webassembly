const legacyProtocol = 'melonds-ap-v4';
const transferProtocol = 'melonds-ap-v5';
const protocols = [transferProtocol, legacyProtocol];
const OPEN_UDP = 1, OPEN_TCP = 2, DATA = 3, CLOSE = 4, FIN = 5, FAILED = 6, WINDOW = 7, RESET = 8;
const UDP_BIND = 9, UDP_PUSH = 10, UDP_READY = 11, UDP_SEND = 12;
const TRANSFER = 13;
const HEADER_BYTES = 5;
const AP_REGISTRATION_BYTES = 17;
const TRANSFER_BYTES = 18;

export async function connectApWebSocket(value, onTransfer) {
  const url = new URL(value);
  if (!['ws:', 'wss:'].includes(url.protocol) || url.username || url.password || url.hash) {
    throw new TypeError('AP proxy requires a ws:// or wss:// URL');
  }
  const endpoint = `${url.protocol}//${url.host}`;
  const socket = new WebSocket(url, protocols);
  socket.binaryType = 'arraybuffer';
  const flows = new Map();
  const udp = new Map();
  const tcp = new Map();
  let nextId = 1;
  let reset, binding, inbound;
  let connected = false;
  let closing = false;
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
    try { send(kind, flow.id, data); } catch (error) {
      forget(flow);
      console.error('AP proxy control frame failed', { kind, flow: flow.key }, error);
    }
  }

  function failFlow(flow, notifyServer = true) {
    if (flows.get(flow.id) !== flow) return;
    forget(flow);
    if (notifyServer) sendControl(CLOSE, flow);
    if (flow.table === tcp) {
      Promise.resolve().then(() => flow.deliver({ reset: true }))
        .catch(error => console.error('AP proxy TCP reset failed', flow.key, error));
    }
  }

  function failedDelivery(flow, error) {
    console.error('AP proxy delivery failed', flow.key, error);
    failFlow(flow);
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
    if (id === 0 && kind === TRANSFER && socket.protocol === transferProtocol) {
      const metadata = bytes.subarray(HEADER_BYTES);
      if (metadata.length !== TRANSFER_BYTES || ![OPEN_UDP, OPEN_TCP].includes(metadata[0]) || metadata[1] > 1) {
        console.error('Invalid AP proxy transfer metadata');
        return;
      }
      const view = new DataView(metadata.buffer, metadata.byteOffset, metadata.byteLength);
      onTransfer?.({
        protocol: metadata[0] === OPEN_UDP ? 'UDP' : 'TCP',
        direction: metadata[1] ? 'RX' : 'TX',
        source: `${metadata.subarray(2, 6).join('.')}:${view.getUint16(6)}`,
        destination: `${metadata.subarray(8, 12).join('.')}:${view.getUint16(12)}`,
        length: view.getUint32(14)
      });
      return;
    }
    if (reset) return;
    if (id === 0 && kind === UDP_READY) {
      binding?.ready(bytes.subarray(HEADER_BYTES));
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
      if (kind === FAILED) console.error('AP proxy server reported a failed flow', flow.key);
      failFlow(flow, false);
    } else if (isTcp && kind === WINDOW && payload.length === 4) {
      const written = new DataView(payload.buffer, payload.byteOffset).getUint32(0);
      Promise.resolve().then(() => flow.deliver({ written })).catch(error => failedDelivery(flow, error));
    } else if (isTcp && (kind === DATA || (kind === FIN && !payload.length))) {
      Promise.resolve().then(() => flow.deliver(kind === FIN ? { close: true } : { data: payload }))
        .catch(error => failedDelivery(flow, error));
    } else if (!isTcp && kind === DATA && payload.length >= 2 && payload.length <= 65509) {
      const port = (payload[0] << 8) | payload[1];
      Promise.resolve().then(() => flow.deliver(payload.subarray(2), port))
        .catch(error => failedDelivery(flow, error));
    } else {
      failedDelivery(flow, Error(`Unexpected frame type ${kind} (${payload.length} bytes)`));
    }
  });
  const closeDetails = event => `${event.code}${event.reason ? ` ${event.reason}` : ''}`;
  socket.addEventListener('close', event => {
    const detail = closeDetails(event);
    if (connected && !closing) console.error(`AP proxy WebSocket at ${endpoint} closed (${detail})`);
    reset?.finish(Error(`AP proxy WebSocket closed during reset (${detail})`));
    binding?.finish(Error(`AP proxy WebSocket closed during UDP registration (${detail})`));
    for (const flow of tcp.values()) failFlow(flow, false);
    flows.clear();
    udp.clear();
  });

  await new Promise((resolve, reject) => {
    let socketError;
    const onError = event => { socketError = event; };
    function finish(error) {
      clearTimeout(timeout);
      socket.removeEventListener('open', ready);
      socket.removeEventListener('close', failed);
      socket.removeEventListener('error', onError);
      if (error) {
        socket.close();
        reject(error);
      } else resolve();
    }
    const ready = () => finish(protocols.includes(socket.protocol) ? null
      : Error(`AP proxy WebSocket at ${endpoint} negotiated ${socket.protocol || 'no subprotocol'}. Expected ${protocols.join(' or ')}.`));
    const failed = event => finish(Error(
      `AP proxy WebSocket handshake failed at ${endpoint} (close ${closeDetails(event)}). See DevTools Network or the proxy log.`,
      { cause: socketError }));
    const timeout = setTimeout(() => finish(Error(
      `AP proxy WebSocket handshake timed out after 10 seconds at ${endpoint}.`
    )), 10000);
    socket.addEventListener('open', ready);
    socket.addEventListener('close', failed);
    socket.addEventListener('error', onError);
  });
  connected = true;

  const tcpKey = peer => `${peer.address}:${peer.port}>${peer.localAddress}:${peer.localPort}`;
  return {
    async registerAccessPoint(ports, deliver, { instanceId, ssid, bssid, address, clientAddress, excluded }) {
      const supportsRegistration = socket.protocol === transferProtocol;
      if (!supportsRegistration && !ports?.length) return;
      if (binding || fixedPorts.size) throw Error('Fixed UDP ports already registered');
      const requested = ports ?? excluded;
      const headerSize = supportsRegistration ? AP_REGISTRATION_BYTES + ssid.length : 0;
      const payload = new Uint8Array(headerSize + requested.length * 2);
      const view = new DataView(payload.buffer);
      if (supportsRegistration) {
        payload[0] = Number(ports !== undefined);
        payload[1] = instanceId;
        payload.set(bssid, 2);
        payload.set(address, 8);
        payload.set(clientAddress, 12);
        payload[16] = ssid.length;
        payload.set(ssid, AP_REGISTRATION_BYTES);
      }
      requested.forEach((port, index) => view.setUint16(headerSize + index * 2, port));
      inbound = deliver;
      if (!supportsRegistration) ports.forEach(port => fixedPorts.add(port));
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => binding?.finish(Error('Fixed UDP registration timed out; update proxy.py')), 10000);
        binding = {
          ready(response) {
            const portBytes = response.length - 1;
            if (response[0] !== 1 || (supportsRegistration ? portBytes % 2 || portBytes > 256 : portBytes !== 0)) {
              this.finish(Error('Fixed UDP port is not configured or already in use'));
              return;
            }
            const view = new DataView(response.buffer, response.byteOffset, response.byteLength);
            for (let offset = 1; offset < response.length; offset += 2) fixedPorts.add(view.getUint16(offset));
            this.finish();
          },
          finish(error) {
            clearTimeout(timer);
            binding = null;
            if (error) { fixedPorts.clear(); reject(error); }
            else resolve();
          }
        };
        try { send(UDP_BIND, 0, payload); } catch (error) { binding.finish(error); }
      });
      return [...fixedPorts];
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
      if (socket.readyState !== WebSocket.OPEN) throw Error('AP proxy WebSocket is closed');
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
      closing = true;
      flows.clear();
      tcp.clear();
      udp.clear();
      socket.close();
    }
  };
}
