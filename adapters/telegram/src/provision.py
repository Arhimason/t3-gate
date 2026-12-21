"""Optional CLI-only Telegram user client. No bot token or Gate credentials."""
import argparse
import asyncio
import fcntl
import hashlib
import json
import os
from pathlib import Path
import sys
import subprocess
from contextlib import asynccontextmanager

from telethon import TelegramClient, errors, functions, types, utils


def external_account(env_file):
    """Let Telethon maintain the original SQLite session, including its entity cache."""
    from dotenv import dotenv_values
    env_file = Path(env_file).expanduser().resolve(strict=True)
    env = dotenv_values(env_file, interpolate=False)
    source = Path(env.get("TELEGRAM_SESSION") or "dev-data/telegram").expanduser()
    if not source.is_absolute():
        source = env_file.parent / source
    if source.suffix != ".session":
        source = Path(str(source) + ".session")
    source = source.resolve(strict=True)
    if not source.is_file():
        raise FileNotFoundError("no session")
    # Best effort on Linux. Other clients need not honor our CLI's own flock.
    if subprocess.run(["fuser", "-s", str(source)], check=False).returncode == 0:
        raise BlockingIOError("session in use")
    return str(source), int(env["TELEGRAM_API_ID"]), env["TELEGRAM_API_HASH"]


@asynccontextmanager
async def open_account(settings, directory, check):
    if "envFile" in settings:
        session, api_id, api_hash = external_account(settings["envFile"])
    else:
        session = str(directory / "owner")
        if check and not (directory / "owner.session").is_file():
            raise FileNotFoundError("no session")
        api_id, api_hash = int(settings["api_id"]), settings["api_hash"]
    client = TelegramClient(session, api_id, api_hash, receive_updates=False,
                            connection_retries=1, request_retries=1)
    try:
        if check or "envFile" in settings:
            await client.connect()
        else:
            await client.start()
        yield client
    finally:
        await client.disconnect()


async def verify_owner(client, expected):
    owner = await client.get_me()
    if not owner or owner.bot or owner.id != expected:
        raise PermissionError("owner")


async def provision(client, options, pending):
    await verify_owner(client, options.owner)
    bot = await client.get_entity("@" + options.username)
    if not bot.bot or bot.id != options.bot:
        raise ValueError("bot")
    if pending.exists():
        chat = int(pending.read_text())
        group = await client.get_entity(chat)
        if not group.creator or not group.megagroup or group.username or group.forum:
            raise ValueError("group")
    else:
        result = await client(functions.channels.CreateChannelRequest(
            title=options.title, megagroup=True,
            about="Общий чат с агентом T3. Все участники могут давать задачи. /help",
        ))
        group = result.chats[0]
        chat = utils.get_peer_id(group)
        pending.write_text(str(chat))
        print("Создана группа", chat, file=sys.stderr)
    rights = group.default_banned_rights or types.ChatBannedRights(until_date=None)
    rights.invite_users = rights.change_info = rights.pin_messages = True
    try:
        await client(functions.messages.EditChatDefaultBannedRightsRequest(group, rights))
    except errors.ChatNotModifiedError:
        pass
    try:
        await client(functions.channels.InviteToChannelRequest(group, [bot]))
    except errors.UserAlreadyParticipantError:
        pass
    await client(functions.channels.EditAdminRequest(
        group, bot, types.ChatAdminRights(pin_messages=True), "T3",
    ))
    return chat


async def main(args):
    account = Path(os.environ.get("T3_TG_ACCOUNT", "~/.config/t3-tg/account.json")).expanduser()
    if account.stat().st_mode & 0o077:
        raise PermissionError("account")
    settings = json.loads(account.read_text())
    directory = account.parent / "t3-tg-state"
    directory.mkdir(mode=0o700, exist_ok=True)
    key = hashlib.sha256(json.dumps([args.owner, args.bot, args.thread]).encode()).hexdigest()
    pending = directory / (key + ".pending")
    with (directory / "lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if args.done:
            if pending.exists() and pending.read_text() == str(args.done):
                pending.unlink()
            return
        async with open_account(settings, directory, args.check) as client:
            if args.check:
                await verify_owner(client, args.owner)
                print("Аккаунт Telegram авторизован. ID совпадает с ownerId.")
                return
            chat = await provision(client, args, pending)
            print("T3_TG_CHAT=" + str(chat), flush=True)


if __name__ == "__main__":
    os.umask(0o077)
    parser = argparse.ArgumentParser()
    parser.add_argument("--owner", required=True, type=int)
    parser.add_argument("--check", action="store_true")
    parser.add_argument("--bot", type=int)
    parser.add_argument("--thread")
    parser.add_argument("--username")
    parser.add_argument("--title")
    parser.add_argument("--done", type=int)
    try:
        args = parser.parse_args()
        if not args.check and (not args.bot or not args.thread or (not args.done and not (args.username and args.title))):
            parser.error("missing arguments for share")
        asyncio.run(main(args))
    except BlockingIOError:
        print("Сессия Telegram занята. Повторите команду после завершения другой операции.", file=sys.stderr)
        sys.exit(1)
    except Exception as error:
        print("Telegram provisioning failed:", type(error).__name__, file=sys.stderr)
        sys.exit(1)
