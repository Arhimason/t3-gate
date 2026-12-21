"""Gate local agent contract v1. Standard library only, Python 3.10+."""
from dataclasses import dataclass, field
import http.client
import json
import os
from pathlib import Path
import re
import socket


class GateError(Exception):
    """A short error code suitable for returning to a tool caller."""


def _request(path, thread, action, data, **fields):
    try:
        body = json.dumps(dict(thread=thread, action=action, data=data, **fields),
                          separators=(",", ":"), ensure_ascii=False, allow_nan=False).encode()
    except (ValueError, TypeError) as exc:
        raise GateError("invalid_json") from exc
    try:
        with socket.socket(socket.AF_UNIX) as sock:
            sock.settimeout(5)
            sock.connect(path)
            conn = http.client.HTTPConnection("localhost")
            conn.sock = sock
            conn.request("POST", "/", body)
            with conn.getresponse() as response:
                raw = response.read(16385).decode()
                if response.status != 200:
                    raise GateError(raw if re.fullmatch("[a-z_]+", raw) else "gate_error")
                value = json.loads(raw)
                if not isinstance(value, dict):
                    raise GateError("invalid_response")
                return value
    except (OSError, ValueError, http.client.HTTPException) as exc:
        raise GateError("gate_unavailable") from exc


@dataclass(frozen=True)
class GateSession:
    socket_path: str
    thread_id: str
    session_id: str
    profile: str
    workspace: str
    server: str
    capabilities: dict
    client_context: dict | None = field(default=None, repr=False, compare=False)

    @classmethod
    def connect(cls, *, server: str | None = None):
        thread = os.environ.get("T3CODE_THREAD_ID")
        if not thread:
            raise GateError("missing_thread")
        path = os.environ.get("T3_GATE_SOCKET") or str(
            Path.home() / ".local/share/t3-gate/state/gate-agent.sock")
        info = _request(path, thread, "describe", 1)
        if (info.get("contract") != 1 or not isinstance(info.get("capabilities"), dict)
                or not all(isinstance(info.get(k), str) and info[k]
                           for k in ("sessionId", "profile", "workspace", "server"))):
            raise GateError("contract_mismatch")
        if server is not None and info["server"] != server:
            raise GateError("server_mismatch")
        return cls(path, thread, info["sessionId"], info["profile"], info["workspace"],
                   info["server"], info["capabilities"], info.get("clientContext"))

    def _send(self, action, data, **fields):
        # Never retry a write after a lost response. It may already be queued.
        receipt = _request(self.socket_path, self.thread_id, action, data, **fields)
        if type(receipt.get("seq")) is not int:
            raise GateError("invalid_response")
        return {"seq": receipt["seq"], "queued": True}

    def message(self, data):
        return self._send("message", data)

    def finish(self, result: str, summary: str):
        return self._send("finish", summary, result=result)
