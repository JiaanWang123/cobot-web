import struct

import numpy as np
import pytest
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from capture_core.ros_cache import LatestMessageCache
from cobot_console.api import create_app
from cobot_console.camera_sync import CAMERA_KEYS, SynchronizedCameraPreview, _display_jpeg
from tests.test_console_api import FakeBackend, FakeBridge, FakeRecorder, FakeRegistry, FakeSegmentedService


def test_live_route_keeps_latest_group_and_isolates_missing_camera(tmp_path):
    cache = LatestMessageCache()
    now = [2.0]
    image = np.ones((8, 6, 3), np.uint8)
    preview = SynchronizedCameraPreview(cache, clock=lambda: now[0], encoder=lambda a: a[0, 0].tobytes())
    app = create_app(cache=cache, bridge=FakeBridge(), recorder=FakeRecorder(),
                     segmented_service=FakeSegmentedService(), backend_client=FakeBackend(),
                     lifecycle_registry=FakeRegistry(), allowed_data_root=tmp_path,
                     rlt_data_root=tmp_path, camera_preview=preview)
    url = '/api/console/cameras/live'
    with TestClient(app) as client:
        with pytest.raises(WebSocketDisconnect), client.websocket_connect(url, headers={'origin':'http://elsewhere'}):
            pass
        with client.websocket_connect(url) as ws:
            for i, key in enumerate(CAMERA_KEYS):
                cache.put(key, image*(i+1), 1.9+i*.01, now[0])
            ws.send_text('next')
            first = ws.receive_bytes()
            assert struct.unpack('!IdIdId', first[:36]) == pytest.approx((3,1.9,3,1.91,3,1.92))
            assert first[36:] == bytes([1]*3+[2]*3+[3]*3)
            # No requests during this pause. Right drops out, no stale JPEG.
            for value in range(4, 40):
                now[0] += .1
                for key in CAMERA_KEYS[:2]:
                    cache.put(key, image*value, now[0], now[0])
            ws.send_text('next')
            last = ws.receive_bytes()
            assert struct.unpack_from('!I', last, 24)[0] == 0
            assert last[36:] == bytes([39]*6)


def test_viewers_share_one_snapshot_and_do_not_repeat_on_same_connection():
    class CountingCache(LatestMessageCache):
        reads = 0

        def snapshot(self, now, keys=None):
            self.reads += 1
            assert keys == CAMERA_KEYS
            return super().snapshot(now, keys)

    cache = CountingCache()
    now = [1.]
    for key in CAMERA_KEYS:
        cache.put(key, np.zeros((8, 6, 3), np.uint8), 1., 1.)
    preview = SynchronizedCameraPreview(cache, clock=lambda: now[0])
    sample, first = preview.preview_batch()
    assert preview.preview_batch()[1] == first
    assert preview.preview_frame(CAMERA_KEYS[0])[1] is first[1][0]
    assert preview.preview_state()['status'] == 'ready'
    delay, batch = preview.preview_batch(sample)
    assert batch is None and delay == pytest.approx(1/30)
    assert cache.reads == 1
    now[0] += .04
    assert preview.preview_batch(sample)[1] is not None
    assert cache.reads == 2


def test_fast_downsample_keeps_identical_jpeg():
    image = np.random.default_rng(4).integers(0, 256, (1224, 1632, 3), dtype=np.uint8)
    assert _display_jpeg(image) == _display_jpeg(np.ascontiguousarray(image[::3, ::3]))
