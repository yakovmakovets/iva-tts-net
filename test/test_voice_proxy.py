"""Use Telethon types only. No session, credentials, network calls or real recipients."""
import hashlib
import json
from pathlib import Path
import sqlite3
import sys
import tempfile
import time
import unittest
from types import SimpleNamespace as NS

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'host'))
import userbot
try:
    from telethon import types, functions
except ImportError:
    types = None


class Client:
    def __init__(self):
        self.calls = []
        self.people = [types.User(id=i, first_name=name) for i, name in [(21, "Контакт"), (22, "Тёзка"), (23, "Тёзка")]]

    async def __call__(self, query):
        if isinstance(query, functions.contacts.GetContactsRequest):
            return NS(users=self.people)
        return NS(peer=types.PeerUser(31), users=[types.User(id=31, username="other")], chats=[])

    async def iter_dialogs(self):
        yield NS(name="Группа", entity=types.ChatEmpty(id=42))

    async def get_me(self):
        return NS(id=11)

    async def get_input_entity(self, peer):
        return types.InputPeerUser(peer, 777)

    async def send_file(self, peer, stream, **kwargs):
        assert kwargs['voice_note']
        self.calls.append(peer.user_id)
        return NS(chat_id=peer.user_id, id=71, voice=True)


@unittest.skipUnless(types, 'run in IVA userbot venv')
class Proxy(unittest.IsolatedAsyncioTestCase):
    async def test_resolve(self):
        client = Client()
        for query, expected in [('Контакт','21'), ('@other','31'), ('Группа','-42')]:
            self.assertEqual((await userbot.resolve(client,query))['peer'],expected)
        self.assertEqual((await userbot.resolve(client,"Тёзка"))['error'],"ambiguous")

    async def test_ticket(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            folder = root / 'plugin-data/iva-tts-net'
            folder.mkdir(parents=True)
            db = sqlite3.connect(folder/'delivery.sqlite')
            db.executescript("CREATE TABLE tickets(id,peer,sha,expires,job,account,scope,kind,parent);"
                             "CREATE TABLE ops(id,peer,phase);")
            key = 'a'*32
            import struct
            bos_body = b"OpusHead" + struct.pack("<BBHIhB", 1, 1, 312, 48000, 0, 0)
            bos = b"OggS" + struct.pack("<BBQIIIB", 0, 2, 0, 1, 0, 0, 1) + bytes([len(bos_body)]) + bos_body
            tags_body = b"OpusTags" + struct.pack("<I", 0)
            tags = b"OggS" + struct.pack("<BBQIIIB", 0, 0, 0, 1, 1, 0, 1) + bytes([len(tags_body)]) + tags_body
            page_final = b"OggS" + struct.pack("<BBQIIIB", 0, 4, 48312, 1, 2, 0, 1) + b"\x04efgh"
            audio = bos + tags + page_final
            job = dict(id="h-123456",may="iva_tts_net:send:"+key,status="pending",stop=None,
                       run=dict(deadlineAtMs=time.time()*1000+60000))
            db.execute("INSERT INTO ops VALUES(?, '21','uncertain')",(key,))
            db.execute("INSERT INTO tickets VALUES(?,?,?,?,?,?,?,?,?)",
                       (key, '21', hashlib.sha256(audio).hexdigest(), time.time()*1000+60000,
                        job["id"], "11", json.dumps(job), "voice", key))
            db.commit()
            db.close()
            state = root/'helpers.json'
            client = Client()
            state.write_text(json.dumps(dict(schemaVersion=1, rows=[dict(job,stop="closed")])))
            await userbot.dispatch(client,root,key,audio)
            state.write_text(json.dumps(dict(schemaVersion=1,rows=[job])))
            await userbot.dispatch(client,root,key,audio+b"X")
            self.assertFalse(client.calls)
            self.assertEqual(await userbot.dispatch(client,root,key,audio),dict(messageId="71"))
            await userbot.dispatch(client,root,key,audio)
            self.assertEqual(client.calls,[21])
            # A 12-byte stub must be rejected by structural Ogg/Opus validation
            self.assertFalse(userbot.is_valid_ogg_opus(b"OggSOpusHead"))

    def test_duration_and_rollback(self):
        import struct
        # Minimal BOS + OpusTags + audio page with pre-skip=312 and granule=48312+48000 -> 2s
        bos_body = b"OpusHead" + struct.pack("<BBHIhB", 1, 1, 312, 48000, 0, 0)
        bos = b"OggS" + struct.pack("<BBQIIIB", 0, 2, 0, 1, 0, 0, 1) + bytes([len(bos_body)]) + bos_body
        tags_body = b"OpusTags" + struct.pack("<I", 0)
        tags = b"OggS" + struct.pack("<BBQIIIB", 0, 0, 0, 1, 1, 0, 1) + bytes([len(tags_body)]) + tags_body
        page_unset = b"OggS" + struct.pack("<BBQIIIB", 0, 0, (1 << 64) - 1, 1, 2, 0, 1) + b"\x04abcd"
        page_final = b"OggS" + struct.pack("<BBQIIIB", 0, 4, 48312 + 48000, 1, 3, 0, 1) + b"\x04efgh"
        self.assertEqual(userbot.duration(bos + tags + page_unset + page_final), 2)
        self.assertEqual(userbot.duration(b"corrupt"), 1)
        self.assertEqual(userbot.duration(bos + tags + page_unset), 1)
        self.assertFalse(userbot.is_valid_ogg_opus(b"OggSOpusHead"))

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            db = sqlite3.connect(root / "delivery.sqlite")
            db.executescript("CREATE TABLE tickets(id,peer,sha,expires,job,account,scope,kind,parent);"
                             "CREATE TABLE ops(id,peer,phase);")
            self.assertIsNone(userbot.consume(db, "b" * 32, b"x", "11", root))
            self.assertFalse(db.in_transaction)
            db.close()


if __name__ == '__main__':
    unittest.main()
