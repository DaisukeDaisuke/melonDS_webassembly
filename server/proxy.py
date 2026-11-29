"""Tunnel DS UDP datagrams and TCP streams to one configured IPv4 host."""

import argparse
import asyncio
from contextlib import suppress
from dataclasses import dataclass, field
from functools import partial
from hmac import compare_digest
from http import HTTPStatus
import ipaddress
import os
import re
import secrets
import selectors
import socket
import struct
import sys
from threading import Event, Thread

from websockets.asyncio.server import serve
from websockets.exceptions import ConnectionClosed


PROTOCOL = "melonds-ap-v3"
OPEN_UDP, OPEN_TCP, DATA, CLOSE, FIN, FAILED, WINDOW, RESET = range(1, 9)
HEADER = struct.Struct("!BI")
PORT = struct.Struct("!H")
CREDIT = struct.Struct("!I")
MAX_DATAGRAM = 65507
TCP_WINDOW = 65536
PAGES_ORIGIN = "https://daisukedaisuke.github.io"


@dataclass
class Flow:
    kind: int
    outbound: asyncio.Queue = field(default_factory=asyncio.Queue)
    task: asyncio.Task | None = None
    write_closed: bool = False
    credit: int = TCP_WINDOW
    window_updated: asyncio.Event = field(default_factory=asyncio.Event)


def log_transfer(protocol, source, destination, size):
    print(f"{protocol} {source[0]}:{source[1]} -> {destination[0]}:{destination[1]} {size} B", flush=True)


async def udp_flow(target, port, broadcast, flow, send):
    loop = asyncio.get_running_loop()
    remote = ("255.255.255.255" if broadcast else target, port)
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as route:
        route.connect((target, port))
        source_ip = route.getsockname()[0]
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
        if broadcast:
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_BROADCAST, 1)
        sock.setblocking(False)
        sock.bind((source_ip, 0))
        local = sock.getsockname()
        received = asyncio.Queue()
        stopped = Event()

        def receive():
            try:
                with selectors.DefaultSelector() as ready:
                    ready.register(sock, selectors.EVENT_READ)
                    while not stopped.is_set():
                        # The timeout lets the receiver stop when its flow closes.
                        if not ready.select(0.1) or stopped.is_set():
                            continue
                        try:
                            datagram = sock.recvfrom(MAX_DATAGRAM)
                        except BlockingIOError:
                            continue
                        loop.call_soon_threadsafe(received.put_nowait, datagram)
            except OSError as error:
                loop.call_soon_threadsafe(received.put_nowait, error)

        async def write():
            while True:
                data = await flow.outbound.get()
                await loop.sock_sendto(sock, data, remote)
                log_transfer("UDP", local, remote, len(data))

        async def read():
            while True:
                datagram = await received.get()
                if isinstance(datagram, OSError):
                    raise datagram
                data, peer = datagram
                if not await send(DATA, PORT.pack(peer[1]) + data):
                    return
                log_transfer("UDP", peer, local, len(data))

        receiver = Thread(target=receive, name=f"udp-{local[1]}")
        try:
            receiver.start()
        except RuntimeError as error:
            raise OSError("Could not start the UDP receiver") from error
        try:
            await run_pumps(read(), write())
        finally:
            stopped.set()
            await asyncio.to_thread(receiver.join)


async def run_pumps(read, write):
    pumps = [asyncio.create_task(read), asyncio.create_task(write)]
    try:
        await asyncio.gather(*pumps)
    finally:
        for task in pumps:
            task.cancel()
        await asyncio.gather(*pumps, return_exceptions=True)


async def tcp_flow(target, port, flow, send):
    reader, writer = await asyncio.wait_for(
        asyncio.open_connection(target, port, family=socket.AF_INET), timeout=10
    )
    local = writer.get_extra_info("sockname")
    remote = writer.get_extra_info("peername")

    async def read():
        while True:
            while not flow.credit:
                flow.window_updated.clear()
                await flow.window_updated.wait()
            data = await reader.read(min(32768, flow.credit))
            if not data:
                break
            flow.credit -= len(data)
            if not await send(DATA, data):
                return
            log_transfer("TCP", remote, local, len(data))
        await send(FIN)

    async def write():
        while (data := await flow.outbound.get()) is not None:
            writer.write(data)
            await writer.drain()
            log_transfer("TCP", local, remote, len(data))
            if not await send(WINDOW, CREDIT.pack(len(data))):
                return
        writer.write_eof()

    try:
        await run_pumps(read(), write())
    except asyncio.CancelledError:
        writer.transport.abort()
        raise
    finally:
        writer.close()
        with suppress(OSError, TimeoutError):
            await asyncio.wait_for(writer.wait_closed(), timeout=2)


async def bridge(websocket, target):
    flows = {}
    tasks = set()

    async def send(kind, flow_id, data=b""):
        try:
            await websocket.send(HEADER.pack(kind, flow_id) + data)
        except ConnectionClosed:
            return False
        return True

    async def fail_flow(flow_id):
        flow = flows.pop(flow_id, None)
        if flow is not None:
            flow.task.cancel()
        if flow_id:
            await send(FAILED, flow_id)

    async def stop_flows():
        flows.clear()
        remaining = list(tasks)
        for task in remaining:
            # A CLOSE may already be waiting for its UDP thread to join.
            if not task.cancelling():
                task.cancel()
        await asyncio.gather(*remaining, return_exceptions=True)

    async def run(flow_id, flow, port, broadcast=False):
        async def relay(kind, data=b""):
            return await send(kind, flow_id, data)

        try:
            if flow.kind == OPEN_UDP:
                await udp_flow(target, port, broadcast, flow, relay)
            else:
                await tcp_flow(target, port, flow, relay)
        except (OSError, TimeoutError):
            await send(FAILED, flow_id)
        finally:
            if flows.get(flow_id) is flow:
                del flows[flow_id]

    try:
        async for frame in websocket:
            if not isinstance(frame, bytes) or len(frame) < HEADER.size:
                await websocket.close(1002, "Invalid proxy frame")
                break
            kind, flow_id = HEADER.unpack_from(frame)
            payload = frame[HEADER.size:]
            flow = flows.get(flow_id)

            if kind == RESET and flow_id == 0 and not payload:
                await stop_flows()
                await send(RESET, 0)
                continue

            tcp_open = kind == OPEN_TCP and len(payload) == PORT.size
            udp_open = kind == OPEN_UDP and len(payload) == PORT.size + 1 and payload[-1] in (0, 1)
            if (tcp_open or udp_open) and flow_id and not flow:
                port, = PORT.unpack_from(payload)
                if not port:
                    await send(FAILED, flow_id)
                    continue
                flow = flows[flow_id] = Flow(kind)
                flow.task = asyncio.create_task(run(flow_id, flow, port, udp_open and bool(payload[-1])))
                tasks.add(flow.task)
                flow.task.add_done_callback(tasks.discard)
            elif kind == CLOSE and flow_id and not payload:
                if flow:
                    del flows[flow_id]
                    flow.task.cancel()
            elif kind == WINDOW and flow_id:
                if not flow:
                    continue
                if flow.kind != OPEN_TCP or len(payload) != CREDIT.size:
                    await fail_flow(flow_id)
                    continue
                credit, = CREDIT.unpack(payload)
                if not 0 < credit <= TCP_WINDOW - flow.credit:
                    await fail_flow(flow_id)
                    continue
                flow.credit += credit
                flow.window_updated.set()
            elif flow_id and (kind == DATA or (kind == FIN and not payload)):
                if not flow:
                    continue
                if flow.write_closed or (kind == FIN and flow.kind != OPEN_TCP):
                    await fail_flow(flow_id)
                    continue
                flow.outbound.put_nowait(None if kind == FIN else payload)
                if kind == FIN:
                    flow.write_closed = True
            else:
                await fail_flow(flow_id)
    except ConnectionClosed:
        pass
    finally:
        await stop_flows()


def print_proxy_url(url):
    if url.startswith("wss://"):
        label, color = "Public WSS", "\x1b[32m"
    else:
        label, color = "Worker URL", "\x1b[36m"
    if sys.stdout.isatty() and os.environ.get("TERM") != "dumb":
        bold, reset = "\x1b[1m", "\x1b[0m"
        link_start = "\x1b]8;;" + url + "\x1b\\"
        link_end = "\x1b]8;;\x1b\\"
        print(f"{bold}{color}{label}:{reset} {color}{link_start}{url}{link_end}{reset}", flush=True)
    else:
        print(f"{label}: {url}", flush=True)


async def serve_proxy(args):
    path = f"/ap/{args.token}"

    def authenticate(connection, request):
        if not compare_digest(request.path.encode(), path.encode()):
            return connection.respond(HTTPStatus.NOT_FOUND, "Unknown AP proxy URL\n")

    origins = [PAGES_ORIGIN, *args.origin]
    async with serve(partial(bridge, target=str(args.target)), args.listen, args.port,
                     origins=origins, subprotocols=[PROTOCOL], process_request=authenticate,
                     compression=None, max_size=HEADER.size + MAX_DATAGRAM):
        host = args.listen if args.listen != "0.0.0.0" else "127.0.0.1"
        if ":" in host:
            host = f"[{host}]"
        print_proxy_url(f"ws://{host}:{args.port}{path}")
        await asyncio.Future()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("target", type=ipaddress.IPv4Address, help="real IPv4 destination for all DS traffic")
    parser.add_argument("--listen", default="127.0.0.1", help="WebSocket listen address (default: 127.0.0.1)")
    parser.add_argument("--port", type=int, default=8766, help="WebSocket listen port (default: 8766)")
    parser.add_argument("--origin", action="append", default=[], help="allow an additional browser origin")
    parser.add_argument("--token", default=secrets.token_urlsafe(24), help="URL token (default: random)")
    args = parser.parse_args()
    if args.target.is_unspecified or args.target.is_multicast or args.target.is_reserved:
        parser.error("target must be a unicast IPv4 address")
    if not 1 <= args.port <= 65535:
        parser.error("--port must be 1..65535")
    if not re.fullmatch(r"[A-Za-z0-9_-]{24,}", args.token):
        parser.error("--token must contain at least 24 URL-safe characters")
    try:
        asyncio.run(serve_proxy(args))
    except KeyboardInterrupt:
        pass
    except OSError as error:
        parser.exit(1, f"{error}\n")


if __name__ == "__main__":
    main()
