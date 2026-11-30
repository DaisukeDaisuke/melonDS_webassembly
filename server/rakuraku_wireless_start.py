"""External wireless-setup peer for the fixed-port AP proxy."""
import argparse
import secrets
import socket
import struct
import time

from cryptography.hazmat.primitives.keywrap import aes_key_wrap, aes_key_unwrap

PORT = 58881


def mac(value):
    try:
        result = bytes.fromhex(value.replace(":", ""))
        if len(result) != 6:
            raise ValueError
        return result
    except ValueError:
        raise argparse.ArgumentTypeError("expected a six-byte MAC address") from None


def attributes(*fields):
    body = bytearray()
    for kind, value in fields:
        body.extend(struct.pack("!HH", kind, len(value)))
        body.extend(value)
        body.extend(bytes((-(4 + len(value))) % 8))
    return struct.pack("!H", len(body)) + bytes(6) + body


def attribute(data, wanted):
    if len(data) < 8 or struct.unpack_from("!H", data)[0] != len(data) - 8:
        return None
    offset = 8
    while offset + 4 <= len(data):
        kind, size = struct.unpack_from("!HH", data, offset)
        end = offset + ((size + 11) & ~7)
        if end > len(data):
            return None
        if kind == wanted:
            return data[offset + 4:offset + 4 + size]
        offset = end
    return None


def message(kind, body):
    data = struct.pack("!HHH", kind, len(body), 0) + body
    return data + struct.pack("!H", sum(data) & 0xffff)


def decode(data):
    if len(data) < 8:
        return None
    kind, length = struct.unpack_from("!HH", data)
    if length != len(data) - 8 or sum(data[:-2]) & 0xffff != struct.unpack_from("!H", data, len(data)-2)[0]:
        return None
    return kind, data[6:-2]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--listen", required=True, help="local IPv4 of the external service")
    parser.add_argument("--proxy-ip", required=True, help="pre-bound IPv4 of proxy.py")
    parser.add_argument("--ds-mac", required=True, type=mac, help="actual emulated DS MAC")
    parser.add_argument("--ap-mac", type=mac, default=mac("02:f0:77:77:77:79"))
    parser.add_argument("--ssid", default="WARPSTAR-TEST")
    args = parser.parse_args()
    ap = bytes([args.ap_mac[0] & 0xfd]) + args.ap_mac[1:]
    key = b"".join(sorted([args.ds_mac, ap], reverse=True)) + b"WARP"
    one = b"\x00\x01"
    hello = message(1, attributes((1, one), (2, one), (5, one)))
    profile = attributes((0x201, args.ssid.encode("utf-8")), (0x202, one), (0x205, one),
                         (0x206, b""), (0x207, b""), (0x208, b""), (0x209, b""))
    remote = (args.proxy_ip, PORT)
    challenge = None
    profile_key = None
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
        sock.bind((args.listen, PORT))
        sock.settimeout(0.75)
        greetings = 0
        deadline = time.monotonic() + 60
        while time.monotonic() < deadline:
            if challenge is None:
                if greetings >= 18:
                    raise TimeoutError("no type-2 reply after 18 greetings")
                sock.sendto(hello, remote)
                greetings += 1
                print(f"TX hello {greetings}/18", flush=True)
            try:
                data, peer = sock.recvfrom(65507)
            except socket.timeout:
                continue
            if peer != remote:
                continue
            decoded = decode(data)
            if decoded is None:
                continue
            kind, body = decoded
            if kind == 2:
                challenge = challenge or secrets.token_bytes(8)
                sock.sendto(message(3, aes_key_wrap(key, attributes((0x101, challenge)))), remote)
                print("RX type 2; TX type 3", flush=True)
            elif kind == 4 and challenge is not None:
                nonce = attribute(aes_key_unwrap(key, body), 0x102)
                if nonce is None or len(nonce) != 8:
                    continue
                profile_key = challenge + nonce
                sock.sendto(message(5, aes_key_wrap(profile_key, profile)), remote)
                print("RX type 4; TX type 5", flush=True)
            elif kind == 6 and profile_key is not None:
                result = attribute(aes_key_unwrap(profile_key, body), 0x301)
                if result is not None and len(result) == 1:
                    print(f"RX type 6; result={result[0]}", flush=True)
                    return
        raise TimeoutError("wireless setup did not complete")


if __name__ == "__main__":
    main()
