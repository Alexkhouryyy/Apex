"""Standalone dashboard startup, restarts and live clients."""
import asyncio
from concurrent.futures import ThreadPoolExecutor
from unittest.mock import AsyncMock

from fastapi.testclient import TestClient

from agent import goals, longterm
from dashboard.server import WSManager, app, ws_manager


def test_broadcast_keeps_other_clients_when_one_disconnects():
    manager = WSManager()
    leaving, staying = AsyncMock(), AsyncMock()
    leaving.send_json.side_effect = lambda payload: manager.disconnect(leaving)

    async def broadcast():
        await manager.connect(leaving)
        await manager.connect(staying)
        await manager._broadcast({"type": "update"})

    asyncio.run(broadcast())
    staying.send_json.assert_awaited_once_with({"type": "update"})


def test_live_updates_survive_restart_and_heartbeat_error(tmp_path, monkeypatch):
    from agent import devices
    monkeypatch.setattr(longterm, "DB_PATH", str(tmp_path / "heartbeats.db"))

    def unavailable(*args, **kwargs):
        raise RuntimeError("Device registry unavailable")

    monkeypatch.setattr(devices, "touch", unavailable)
    for _ in range(2):
        with TestClient(app) as client:
            with client.websocket_connect("/ws/live?device=phone") as ws:
                assert ws.receive_json()["type"] == "snapshot"
                ws.send_text("ping")
                assert ws_manager.loop is client.portal.call(asyncio.get_running_loop)
                ws_manager.broadcast_threadsafe({"type": "update"})
                assert ws.receive_json() == {"type": "update"}
        assert ws_manager.active == []


def test_command_storage_survives_dashboard_restart(tmp_path, monkeypatch):
    monkeypatch.setattr(longterm, "DB_PATH", str(tmp_path / "fresh.db"))
    with TestClient(app) as client:
        telemetry = client.get("/api/telemetry").json()
        assert telemetry["total_calls"] == 0
        assert telemetry["total_cost_usd"] == 0
        for name in ("goals", "memories", "tasks", "reflections"):
            assert client.get(f"/api/{name}").json() == []
        assert client.get("/api/entities").json()["nodes"] == []
        with client.websocket_connect("/ws/live?device=startup-test") as ws:
            assert ws.receive_json()["type"] == "snapshot"
            ws.send_text("ping")
        with longterm._conn() as conn:
            assert conn.execute("SELECT device_id FROM devices").fetchall() == [("startup-test",)]
        goals.set_goal("Keep this goal")

    with TestClient(app) as client:
        assert [goal["title"] for goal in client.get("/api/goals").json()] == ["Keep this goal"]


def test_relay_activity_exposes_delivery_outcomes(tmp_path, monkeypatch):
    monkeypatch.setattr(longterm, "DB_PATH", str(tmp_path / "relay.db"))
    with TestClient(app) as client:
        assert client.get("/api/relay/activity").json()["deliveries"] == []
        with longterm._conn() as conn:
            conn.executemany(
                "INSERT INTO relay_applied (item_id, kind, status, first_seen, applied_at, error) "
                "VALUES (?, 'note', 'applied', ?, ?, 'private diagnostic')",
                [(str(i), i, i + 1) for i in range(12)],
            )
        activity = client.get("/api/relay/activity").json()
        assert set(activity) == {"state", "pushed_at", "since_visit", "deliveries"}
        assert activity["since_visit"] is None
        assert client.get("/api/relay/activity?since=10").json()["since_visit"] == {
            "completed_sessions": 0, "received_deliveries": 2,
        }
        assert activity["deliveries"] == [
            {"kind": "note", "status": "applied", "first_seen": i, "applied_at": i + 1}
            for i in range(11, 1, -1)
        ]


def test_overview_reads_during_session_writes(tmp_path, monkeypatch):
    monkeypatch.setattr(longterm, "DB_PATH", str(tmp_path / "concurrent.db"))
    with TestClient(app) as client:
        def record_and_replay(i):
            session = longterm.start_session()
            summary = f"Completed task {i}"
            longterm.end_session(session, summary)
            replay = client.get(f"/api/replay/{session}").json()
            assert replay["session"]["summary"] == summary
            assert client.get("/api/telemetry").json()["total_calls"] == 0
            return session

        with ThreadPoolExecutor(max_workers=8) as pool:
            ids = list(pool.map(record_and_replay, range(40)))
        assert len(set(ids)) == 40
        assert client.get("/api/relay/activity?since=1").json()["since_visit"]["completed_sessions"] == 40
        assert client.get("/api/relay/activity?since=999999999999999999999").status_code == 422
