"""Offline exercise of the optional MTProto helper and its retry path."""
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

from telethon import functions, types

from provision import provision


class ProvisionTest(unittest.IsolatedAsyncioTestCase):
    async def test_create_resume_identity_and_rights(self):
        calls = []
        group = types.Channel(id=123, title="Test", photo=types.ChatPhotoEmpty(), date=None,
                              creator=True, megagroup=True, access_hash=1234)
        owner = SimpleNamespace(id=42, bot=False)
        bot = SimpleNamespace(id=7, bot=True)

        class Offline:
            async def get_me(self):
                return owner

            async def get_entity(self, ref):
                return bot if ref == "@test" else group

            async def __call__(self, request):
                calls.append(request)
                if len(calls) == 3:
                    raise ConnectionError()
                return SimpleNamespace(chats=[group])

        options = SimpleNamespace(owner=41, bot=7, title="Test", username="test")
        with tempfile.TemporaryDirectory() as tmp:
            pending = Path(tmp, "chat")
            with self.assertRaises(PermissionError):
                await provision(Offline(), options, pending)
            self.assertFalse(calls)
            options.owner = 42
            with self.assertRaises(ConnectionError):
                await provision(Offline(), options, pending)
            self.assertTrue(pending.exists())
            chat = await provision(Offline(), options, pending)
            self.assertEqual(chat, -1000000000123)
            self.assertEqual(sum(isinstance(c, functions.channels.CreateChannelRequest) for c in calls), 1)
            self.assertTrue(calls[0].megagroup)
            self.assertTrue(calls[1].banned_rights.invite_users)
            self.assertIsInstance(calls[-1], functions.channels.EditAdminRequest)
            self.assertTrue(calls[-1].admin_rights.pin_messages)
            self.assertFalse(calls[-1].admin_rights.add_admins)

    async def test_shared_session_uses_original_file_and_never_starts_login(self):
        from unittest.mock import AsyncMock, patch
        from provision import open_account
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp)
            session = path / "telegram.session"
            env = path / ".env"
            env.write_text("TELEGRAM_API_ID=1\nTELEGRAM_API_HASH=test\nTELEGRAM_SESSION=telegram\n")
            settings = {"envFile": str(env)}
            client = AsyncMock()
            with patch("provision.TelegramClient", return_value=client) as factory:
                with self.assertRaises(FileNotFoundError):
                    async with open_account(settings, path, False):
                        self.fail("missing session created")
                session.touch()
                with session.open(), self.assertRaises(BlockingIOError):
                    async with open_account(settings, path, False):
                        self.fail("busy session opened")
                async with open_account(settings, path, False):
                    self.assertEqual(factory.call_args.args[0], str(session))
                    client.connect.assert_awaited_once()
                    client.start.assert_not_awaited()
                client.disconnect.assert_awaited_once()
