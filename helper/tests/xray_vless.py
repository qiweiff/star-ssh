r"""Offline VLESS/Freedom loopback regression for Xray 26.12.22 and 26.11.9.

From the repository root, change the binary version to test either release:

    docker run --pull never --rm --network none --read-only --tmpfs /tmp:exec \
        --cap-drop ALL --user 65534:65534 \
        -v "$PWD/tmp/xrqa/26.12.22/xray:/xray:ro" \
        -v "$PWD/helper/tests/xray_vless.py:/test.py:ro" \
        python:3.13-trixie python /test.py
"""
import asyncio
from contextlib import AsyncExitStack
import itertools
from pathlib import Path
import json
import socket
import subprocess
import uuid

INBOUND = 12345
SHARED = 12346
TARGETS = [("127.0.0.1", 2022), ("127.0.0.1", 2023), ("127.0.0.2", 2022)]
ALLOW = {"action": "allow", "network": "tcp", "ip": ["127.0.0.1"], "port": 2022}


async def banner(reader, writer):
    await reader.readexactly(1)
    writer.write(b"test-banner")
    writer.close()


async def probe(user, inbound, host, port):
    reader, writer = await asyncio.open_connection("127.0.0.1", inbound)
    try:
        # VLESS v0, disposable UUID, no options, TCP, port, IPv4, one byte of data.
        writer.write(b"\x00" + user.bytes + b"\x00\x01" + port.to_bytes(2, "big")
                     + b"\x01" + socket.inet_aton(host) + b"?")
        expected = b"\x00\x00test-banner"
        assert await asyncio.wait_for(reader.readexactly(len(expected)), 2) == expected
        return True
    except TimeoutError:
        return False  # Only a matching per-target Xray log confirms a block.
    finally:
        writer.close()


async def check(name, settings, allow, reason, *, split=False):
    user = uuid.uuid4()
    inbound = {"tag": "test", "protocol": "vless", "listen": "127.0.0.1", "port": INBOUND,
               "settings": {"decryption": "none", "users": [{"id": str(user)}]}}
    config = {
        "log": {"loglevel": "info"},
        "inbounds": [inbound],
        "outbounds": [{"tag": "direct", "protocol": "freedom"}],
    }
    if split:
        config["inbounds"].append(dict(inbound, tag="other", port=SHARED))
        config["outbounds"].append({"tag": "block", "protocol": "blackhole"})
        config["outbounds"].append({"tag": "starssh-direct:test", "protocol": "freedom"})
        config["routing"] = {"rules": [
            {"type": "field", "inboundTag": ["test"], "outboundTag": "starssh-direct:test"},
            {"type": "field", "inboundTag": ["other"], "outboundTag": "direct"},
        ]}
    if settings is not None:
        config["outbounds"][-1]["settings"] = settings
    proc = await asyncio.create_subprocess_exec(
        "/xray", "run", "-c", "stdin:", stdin=subprocess.PIPE,
        stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    try:
        proc.stdin.write(json.dumps(config).encode())
        proc.stdin.close()
        async with asyncio.timeout(5):
            while b"core: Xray " not in (line := await proc.stdout.readline()):
                if not line:
                    raise RuntimeError(f"{name}: Xray failed to start")
        replies = await asyncio.gather(*(probe(user, row["port"], *target)
                                         for target in TARGETS for row in config["inbounds"]))
    finally:
        if proc.returncode is None:
            proc.kill()
        log, _ = await proc.communicate()
    for target, group in zip(TARGETS, itertools.batched(replies, len(config["inbounds"])), strict=True):
        address = f"{target[0]}:{target[1]}"
        assert group[0] == (allow and target == TARGETS[0]), (name, address, group)
        assert not any(group[1:]), "Exception leaked to the shared direct outbound"
        blocks = log.count(f"target blocked by a {reason}: tcp:{address},".encode())
        assert blocks == group.count(False), (name, address, blocks)
        for row, replied in zip(config["inbounds"], group):
            print(name, row["tag"], address, "banner" if replied else f"target blocked by a {reason}")


async def main():
    if (not __debug__ or not Path("/.dockerenv").exists()
            or {name for _, name in socket.if_nameindex()} != {"lo"}):
        raise SystemExit("Use the isolated Docker command in this file.")
    version = subprocess.check_output(["/xray", "version"], text=True).split()[1]
    print("Xray", version)
    legacy = version == "26.11.9"
    reason = "finalrule" if legacy else "firewall rule"
    async with AsyncExitStack() as stack:
        for target in TARGETS:
            await stack.enter_async_context(await asyncio.start_server(banner, *target))
        await check("no-settings", None, False, reason)
        await check("empty-firewall", {"firewall": []}, False, reason)
        await check("firewall", {"firewall": [ALLOW]}, not legacy, reason)
        await check("finalRules", {"finalRules": [ALLOW]}, True, reason)
        await check("empty-modern", {"firewall": [], "finalRules": [ALLOW]}, legacy, reason)
        await check("empty-legacy", {"firewall": [ALLOW], "finalRules": []}, not legacy, reason)
        key = "finalRules" if legacy else "firewall"
        await check(f"split-{key}", {key: [ALLOW]}, True, reason, split=True)


if __name__ == "__main__":
    asyncio.run(main())
