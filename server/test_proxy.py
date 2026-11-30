import asyncio
import socket
import struct
import unittest

from websockets.asyncio.client import connect
from websockets.asyncio.server import serve

from proxy import (FixedUdpHub, bridge, PROTOCOL, PAGES_ORIGIN, HEADER, UDP_BIND,
                   UDP_PUSH, UDP_READY, UDP_SEND, RESET, udp_endpoint)


class FixedUdpTest(unittest.IsolatedAsyncioTestCase):
    def test_multicast_listener_argument(self):
        self.assertEqual(udp_endpoint('225.225.225.225:58881'), ('225.225.225.225', 58881))

    async def test_unsolicited_receive_and_same_port_reply(self):
        loop = asyncio.get_running_loop()
        # Reserve a port on the actual external service (different loopback IP).
        sender = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        sender.bind(("127.0.0.1", 0))
        sender.setblocking(False)
        port = sender.getsockname()[1]
        hub = FixedUdpHub("127.0.0.1")
        try:
            await hub.start([("127.0.0.2", port), ("127.0.0.3", port)])
            await loop.sock_sendto(sender, b"before-bind", ("127.0.0.2", port))
            await asyncio.sleep(0.02)
            async with serve(lambda ws: bridge(ws, "127.0.0.1", hub), "127.0.0.1", 0,
                             origins=[PAGES_ORIGIN], subprotocols=[PROTOCOL]) as server:
                wsport = server.sockets[0].getsockname()[1]
                uri = f"ws://127.0.0.1:{wsport}"
                async with connect(uri, origin=PAGES_ORIGIN, subprotocols=[PROTOCOL]) as ws:
                    await ws.send(HEADER.pack(UDP_BIND, 0) + struct.pack("!H", port))
                    self.assertEqual(await ws.recv(), HEADER.pack(UDP_READY, 0) + b"\x01")
                    self.assertEqual(await asyncio.wait_for(ws.recv(), 2),
                                     HEADER.pack(UDP_PUSH, 0) + struct.pack("!HH", port, port) + b"before-bind")
                    async with connect(uri, origin=PAGES_ORIGIN, subprotocols=[PROTOCOL]) as duplicate:
                        await duplicate.send(HEADER.pack(UDP_BIND, 0) + struct.pack("!H", port))
                        self.assertEqual(await duplicate.recv(), HEADER.pack(UDP_READY, 0) + b"\x00")
                    for address in ("127.0.0.2", "127.0.0.3"):
                        await loop.sock_sendto(sender, b"hello", (address, port))
                        actual = await asyncio.wait_for(ws.recv(), 2)
                        self.assertEqual(actual, HEADER.pack(UDP_PUSH, 0) + struct.pack("!HH", port, port) + b"hello")
                        await ws.send(HEADER.pack(UDP_SEND, 0) + struct.pack("!HHB", port, port, 0) + b"reply")
                        data, peer = await asyncio.wait_for(loop.sock_recvfrom(sender, 1024), 2)
                        self.assertEqual((data, peer), (b"reply", (address, port)))
                    # Two listeners on one port with a concurrent reply are ambiguous.
                    await loop.sock_sendto(sender, b"first", ("127.0.0.2", port))
                    await asyncio.wait_for(ws.recv(), 2)
                    await loop.sock_sendto(sender, b"second", ("127.0.0.3", port))
                    await asyncio.wait_for(ws.recv(), 2)
                    await ws.send(HEADER.pack(UDP_SEND, 0) + struct.pack("!HHB", port, port, 0) + b"unroutable")
                    with self.assertRaises(asyncio.TimeoutError):
                        await asyncio.wait_for(loop.sock_recvfrom(sender, 1024), 0.1)
                    await ws.send(HEADER.pack(RESET, 0))
                    self.assertEqual(await ws.recv(), HEADER.pack(RESET, 0))
                    await loop.sock_sendto(sender, b"again", ("127.0.0.2", port))
                    self.assertEqual(await asyncio.wait_for(ws.recv(), 2),
                                     HEADER.pack(UDP_PUSH, 0) + struct.pack("!HH", port, port) + b"again")
        finally:
            hub.close()
            sender.close()


if __name__ == "__main__":
    unittest.main()
