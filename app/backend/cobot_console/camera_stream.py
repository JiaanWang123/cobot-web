"""Demand-driven grouped JPEG preview. No recorder, ROS or model lifecycle calls."""
import asyncio
import math
import struct
from urllib.parse import urlsplit

from fastapi import WebSocket, WebSocketDisconnect

from .camera_sync import CAMERA_KEYS


def pack_preview(state, frames):
    # Network byte order. For high, left, right: byte count and source seconds.
    # A zero length explicitly clears a missing camera without stopping its peers.
    headers = []
    for key, frame in zip(CAMERA_KEYS, frames):
        stamp = state['cameras'][key]['source_timestamp']
        headers.append(struct.pack('!Id', len(frame), stamp if stamp is not None else math.nan))
    return b''.join(headers + list(frames))


def install_camera_stream(app, preview):
    @app.websocket('/api/console/cameras/live')
    async def live(ws: WebSocket):
        origin = ws.headers.get('origin')
        if (origin and urlsplit(origin).netloc != ws.headers.get('host')) or not hasattr(preview, 'preview_batch'):
            await ws.close(code=1008)
            return
        await ws.accept()
        loop = asyncio.get_running_loop()
        previous = None
        try:
            while True:
                # Each request buys one current batch. Never build a client FIFO
                # of JPEGs while the network or browser is blocked.
                if await asyncio.wait_for(ws.receive_text(), 5) != 'next':
                    await ws.close(code=1008)
                    return
                while True:
                    sample_or_delay, batch = await loop.run_in_executor(None, preview.preview_batch, previous)
                    if batch is not None:
                        previous = sample_or_delay
                        break
                    await asyncio.sleep(sample_or_delay)
                await ws.send_bytes(pack_preview(*batch))
        except asyncio.TimeoutError:
            await ws.close(code=1001)
        except (WebSocketDisconnect, OSError):
            pass
