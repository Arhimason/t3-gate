"""Renew the existing local bridge session with its own client and storage."""
import asyncio
import fcntl
import json
import os
from pathlib import Path
import sys
import time

import aiohttp
from vk_tg_bridge.config import load_settings
from vk_tg_bridge.vk_auth import read_session, should_refresh
from vk_tg_bridge.vk_client import VkClient
from vk_tg_bridge.store import Store


async def renew():
    path = "data/vk-session.json"
    if int(json.loads(Path(path).read_text())["user_id"]) != int(sys.argv[1]):
        raise ValueError("Wrong account")
    credentials = read_session(path)
    if not credentials or not credentials.can_exchange():
        raise ValueError("Expected a renewable bridge session")
    if not should_refresh(credentials, time.time()):
        return
    store = Store(load_settings().database_path)
    try:
        async with aiohttp.ClientSession() as session:
            client = VkClient(session=session, store=store, credentials=credentials, session_path=path)
            await client.refresh()
    finally:
        store.close()


os.umask(0o077)
with open("data/.t3-vk-refresh.lock", "a") as lock:
    fcntl.flock(lock, fcntl.LOCK_EX)
    asyncio.run(renew())
