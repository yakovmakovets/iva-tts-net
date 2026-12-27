"""Optional voice endpoint for the existing IVA Telethon process. Never opens a second session."""
import hashlib
import io
import json
import os
from pathlib import Path
import re
import sqlite3
import sys
import time
import unicodedata


def norm(value):
    return " ".join(unicodedata.normalize("NFKC", value).casefold().split())


def label(value):
    return "".join(ch for ch in value if unicodedata.category(ch)[0] != "C")[:120]


async def resolve(client, query):
    from telethon import functions, utils
    if not isinstance(query, str) or not 0 < len(query) <= 120:
        raise ValueError()
    if re.fullmatch(r"@[a-zA-Z][a-zA-Z0-9_]{3,31}", query):
        result = await client(functions.contacts.ResolveUsernameRequest(query[1:]))
        ident = utils.get_peer_id(result.peer)
        candidates = [e for e in [*result.users, *result.chats] if utils.get_peer_id(e) == ident]
    elif re.fullmatch(r"-?[1-9][0-9]{0,17}", query):
        # An unresolved id is not permission to try other peer kinds.
        entity = await client.get_entity(int(query))
        candidates = [entity] if utils.get_peer_id(entity) == int(query) else []
    else:
        contacts = await client(functions.contacts.GetContactsRequest(hash=0))
        found = {utils.get_peer_id(u): u for u in contacts.users
                 if norm(utils.get_display_name(u)) == norm(query)}
        async for dialog in client.iter_dialogs():
            if norm(dialog.name or "") == norm(query):
                found[utils.get_peer_id(dialog.entity)] = dialog.entity
        candidates = list(found.values())
    if len(candidates) != 1:
        return {"error": "ambiguous" if candidates else "missing"}
    user = candidates[0]
    if getattr(user, "deleted", False) or getattr(user, "broadcast", False) or getattr(user, "bot", False):
        return {"error": "unsupported"}
    username = getattr(user, "username", None)
    return {"peer": str(utils.get_peer_id(user)), "name": label(utils.get_display_name(user)),
            "username": label(username or "")}


def consume(db, key, audio, account, base):
    # Compare-and-delete, so two HTTP requests cannot exercise the same right.
    db.execute("BEGIN IMMEDIATE")
    try:
        row = db.execute("""SELECT t.peer,t.sha,t.expires,t.job,t.account,t.scope,t.kind,t.parent FROM tickets t
            JOIN ops o ON t.id=o.id AND t.peer=o.peer AND o.phase='uncertain'
            WHERE t.id=?""", (key,)).fetchone()
        if not row:
            db.rollback()
            return None
        peer, sha, expiry, job, sender, scope, kind, parent = row
        if sender != account or expiry < time.time()*1000 or hashlib.sha256(audio).hexdigest() != sha:
            db.rollback()
            return None
        if job:
            state = json.loads((base / "helpers.json").read_text())
            matches = [r for r in state["rows"] if r["id"] == job]
            if len(matches) != 1 or state["schemaVersion"] != 1:
                db.rollback()
                return None
            current = matches[0]
            expected = json.loads(scope)
            if any(current[k] != v for k, v in expected.items()) or current["run"]["deadlineAtMs"] <= time.time()*1000:
                db.rollback()
                return None
            if current["may"] != "iva_tts_net:send:" + parent or current["status"] != "pending" or current["stop"] is not None:
                db.rollback()
                return None
        db.execute("DELETE FROM tickets WHERE id=?", (key,))
        db.commit()
        return kind
    except Exception:
        db.rollback()
        raise


async def dispatch(client, base, key, audio):
    from telethon import utils, types
    if not re.fullmatch("[a-f0-9]{32}", key) or not audio:
        return {"error": "rejected"}
    path = base / "plugin-data/iva-tts-net/delivery.sqlite"
    db = sqlite3.connect(path.as_uri() + "?mode=rw", uri=True)
    try:
        ticket = db.execute("SELECT peer FROM tickets WHERE id=?", (key,)).fetchone()
        if not ticket:
            return {"error": "unknown"}
        who = str((await client.get_me()).id)
        peer = await client.get_input_entity(int(ticket[0]))
        if str(utils.get_peer_id(peer)) != ticket[0]:
            return {"error": "rejected"}
        kind = consume(db, key, audio, who, base)
        if not kind:
            return {"error": "unknown"}
    finally:
        db.close()
    if kind == "intro":
        result = await client.send_message(peer, audio.decode("utf8"), parse_mode=None, link_preview=False)
        if result and result.id > 0 and str(result.chat_id) == ticket[0]:
            return {"messageId": str(result.id)}
        return {"error": "unknown"}
    if kind != "voice" or not is_valid_ogg_opus(audio):
        return {"error": "rejected"}
    stream = io.BytesIO(audio)
    stream.name = "voice.ogg"
    # Use the host's guarded send_file on the SAME account. No client-side retry.
    result = await client.send_file(peer, stream, voice_note=True, mime_type="audio/ogg",
                                    attributes=[types.DocumentAttributeAudio(duration=duration(audio), voice=True)])
    if result and result.id > 0 and str(result.chat_id) == ticket[0] and result.voice:
        return {"messageId": str(result.id)}
    return {"error": "unknown"}


def _parse_ogg_opus_duration(audio):
    """Strictly parse Ogg/Opus pages and return duration in seconds (1..900), or None if invalid."""
    if not audio or len(audio) < 47 or len(audio) > 12 * 1024 * 1024:
        return None
    pages = []
    offset = 0
    unset = (1 << 64) - 1
    while offset + 27 <= len(audio):
        if audio[offset:offset + 4] != b"OggS":
            return None
        if audio[offset + 4] != 0:
            return None
        header_type = audio[offset + 5]
        granule = int.from_bytes(audio[offset + 6:offset + 14], "little")
        seg_count = audio[offset + 26]
        table_end = offset + 27 + seg_count
        if table_end > len(audio):
            return None
        body_len = sum(audio[offset + 27:table_end])
        next_offset = table_end + body_len
        if next_offset > len(audio):
            return None
        pages.append((header_type, granule, audio[table_end:next_offset]))
        offset = next_offset
    if offset != len(audio) or len(pages) < 3:
        return None
    head_type, _, head_body = pages[0]
    if (head_type & 0x02) == 0 or len(head_body) < 19 or not head_body.startswith(b"OpusHead"):
        return None
    if (head_body[8] & 0xF0) != 0 or head_body[9] < 1:
        return None
    pre_skip = int.from_bytes(head_body[10:12], "little")
    _, _, tags_body = pages[1]
    if len(tags_body) < 8 or not tags_body.startswith(b"OpusTags"):
        return None
    last_granule = None
    for _, granule, _ in pages[2:]:
        if granule != unset and granule > 0:
            last_granule = granule
    if last_granule is None:
        return None
    effective = last_granule - pre_skip if last_granule > pre_skip else last_granule
    seconds = effective / 48000
    if seconds <= 0 or seconds > 900:
        return None
    return max(1, min(900, round(seconds)))


def is_valid_ogg_opus(audio):
    return _parse_ogg_opus_duration(audio) is not None


def duration(audio):
    """Parse Ogg/Opus duration from page headers (subtracting OpusHead pre-skip)."""
    parsed = _parse_ogg_opus_duration(audio)
    return parsed if parsed is not None else 1


def extend(app, clients, base):
    from starlette.responses import JSONResponse
    from telegram_mcp.runtime import _get_exposed_tools_mode

    async def endpoint(request):
        try:
            if _get_exposed_tools_mode() != "all" or "default" not in clients:
                return JSONResponse({"error": "rejected"})
            client = clients["default"]
            max_bytes = 12 * 1024 * 1024
            try:
                length = int(request.headers.get("content-length", "0"))
            except ValueError:
                return JSONResponse({"error": "rejected"})
            if not 0 < length <= max_bytes:
                return JSONResponse({"error": "rejected"})
            key = request.headers.get("x-voice-operation")
            if key:
                body = await request.body()
                if not 0 < len(body) <= max_bytes:
                    return JSONResponse({"error": "rejected"})
                result = await dispatch(client, base, key, body)
            elif length <= 1024:
                body = await request.body()
                if not 0 < len(body) <= 1024:
                    return JSONResponse({"error": "rejected"})
                result = await resolve(client, json.loads(body)["query"])
                result["account"] = str((await client.get_me()).id)
            else:
                result = {"error": "rejected"}
            return JSONResponse(result)
        except Exception:
            return JSONResponse({"error": "unknown"})
    app.add_route("/iva-voice-v1", endpoint, methods=["POST"])


if __name__ == "__main__":
    # Launch only the existing service. Attach the route before Starlette's
    # middleware stack starts, behind the proxy's existing bearer check.
    sys.path.insert(0, str(Path.cwd()))
    import serve
    import uvicorn
    original = uvicorn.Config

    class WithVoice(original):
        def __init__(self, app, *args, **kwargs):
            from telegram_mcp.runtime import clients
            if not any(m.cls.__name__ == "BearerAuthMiddleware" for m in app.user_middleware):
                raise RuntimeError("Missing userbot authorization")
            extend(app, clients, serve._data_dir())
            super().__init__(app, *args, **kwargs)

    uvicorn.Config = WithVoice
    serve.main()
