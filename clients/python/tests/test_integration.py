"""The Python client against a real Coreline server (ADR-0105).

Run by ``clients/python/integration.test.ts`` (``npm test`` with ``DATABASE_URL``), which starts a server with the
starter schema and passes ``CORELINE_TEST_SERVER``, ``CORELINE_TEST_ADMIN_KEY`` (an administrator's API key) and
``CORELINE_TEST_ARTIST_KEY`` (a user without a role). Skipped when those are not set.
"""

import os
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))

from coreline_api import (  # noqa: E402
    AuthenticationError,
    ConflictError,
    Coreline,
    NotFoundError,
    PermissionDeniedError,
    ValidationError,
    link,
    ops,
)

SERVER = os.environ.get("CORELINE_TEST_SERVER")


@unittest.skipUnless(SERVER, "CORELINE_TEST_SERVER not set (run through integration.test.ts)")
class TestLive(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.cl = Coreline(SERVER, os.environ["CORELINE_TEST_ADMIN_KEY"], timeout=30)
        cls.artist = Coreline(SERVER, os.environ["CORELINE_TEST_ARTIST_KEY"], timeout=30)
        cls.project = cls.cl.create("project", {"name": "Python", "code": "py"})
        cls.p = link("project", cls.project["id"])

    def statuses(self, type):
        """The status keys of a type's ``status`` field, read from the schema (schema is data)."""
        schema = self.cl.schema()
        field = {f["key"]: f for t in schema["entityTypes"] if t["key"] == type for f in t["fields"]}["status"]
        statuses = schema["statusLists"][field["settings"]["statusList"]]["statuses"]
        return [s["key"] for s in statuses if not s.get("hidden")]

    def test_server_and_account(self):
        self.assertEqual(self.cl.server_info()["status"], "ok")
        me = self.cl.whoami()
        self.assertEqual((me["user"]["login"], me["via"]), ("admin", "api_key"))
        self.assertIn("code", self.cl.fields("shot"))
        with self.assertRaises(NotFoundError):
            self.cl.entity_type("no_such_type")

    def test_sign_in_with_a_password(self):
        cl = Coreline.login(SERVER, "admin", os.environ["CORELINE_TEST_PASSWORD"])
        self.assertEqual(cl.whoami()["via"], "session")
        with self.assertRaises(AuthenticationError):
            Coreline.login(SERVER, "admin", "wrong-password")
        with self.assertRaises(AuthenticationError):
            Coreline(SERVER, "ctk_wrong").whoami()

    def test_find_shots_of_a_sequence_across_pages(self):
        seq_ops = [ops.create("sequence", {"project": self.p, "code": "sq010"}, ref="sq")]
        shot_ops = [ops.create("shot", {"project": self.p, "sequence": link("sequence", ref="sq"), "code": "sh%03d" % (n * 10)}) for n in range(5, 0, -1)]
        created = self.cl.batch(seq_ops + shot_ops)["records"]
        seq = created[0]
        flt = {"field": "sequence", "op": "is", "value": {"type": "sequence", "id": seq["id"]}}
        codes = [r["fields"]["code"] for r in self.cl.iter_find("shot", flt, sort="code", page_size=2)]
        self.assertEqual(codes, ["sh010", "sh020", "sh030", "sh040", "sh050"])
        self.assertEqual([r["fields"]["code"] for r in self.cl.find("shot", flt, sort="-code", limit=2)], ["sh050", "sh040"])
        self.assertEqual(self.cl.count("shot", flt), 5)
        self.assertEqual(self.cl.find_one("shot", {"and": [flt, {"field": "code", "op": "is", "value": "sh030"}]})["fields"]["code"], "sh030")
        self.assertIsNone(self.cl.find_one("shot", {"and": [flt, {"field": "code", "op": "is", "value": "nope"}]}))

    def test_update_status_with_optimistic_version(self):
        first, second = self.statuses("shot")[:2]
        shot = self.cl.create("shot", {"project": self.p, "code": "upd010", "status": first})
        updated = self.cl.update("shot", shot["id"], {"status": second}, version=shot["version"])
        self.assertEqual((updated["fields"]["status"], updated["version"]), (second, shot["version"] + 1))
        with self.assertRaises(ConflictError) as ctx:
            self.cl.update("shot", shot["id"], {"status": first}, version=shot["version"])
        self.assertEqual(ctx.exception.current["version"], updated["version"])
        again = self.cl.update("shot", shot["id"], {"status": first})
        self.assertEqual(again["fields"]["status"], first)
        self.assertEqual(self.cl.history("shot", shot["id"])[0]["changes"], {"status": [second, first]})
        with self.assertRaises(ValidationError):
            self.cl.update("shot", shot["id"], {"no_such_field": 1})
        with self.assertRaises(NotFoundError):
            self.cl.get("shot", 99999999)

    def test_bulk_update_and_undo(self):
        a = self.cl.create("shot", {"project": self.p, "code": "bulk010", "cut_in": 1001})
        b = self.cl.create("shot", {"project": self.p, "code": "bulk020", "cut_in": 1001})
        result = self.cl.bulk_update("shot", ids=[a["id"], b["id"]], compute={"cut_in": {"add": 8}}, expected_count=2)
        self.assertEqual(result["changed"], 2)
        self.assertEqual(self.cl.get("shot", a["id"])["fields"]["cut_in"], 1009)
        self.cl.undo(result["tx"])
        self.assertEqual(self.cl.get("shot", b["id"])["fields"]["cut_in"], 1001)

    def test_trash_and_restore(self):
        shot = self.cl.create("shot", {"project": self.p, "code": "del010"})
        flt = {"field": "code", "op": "is", "value": "del010"}
        self.assertEqual(self.cl.delete("shot", shot["id"])["matched"], 1)
        self.assertTrue(self.cl.get("shot", shot["id"])["deleted"])
        self.assertEqual(self.cl.find("shot", flt), [])
        self.assertEqual(len(self.cl.find("shot", flt, include_deleted=True)), 1)
        self.cl.restore("shot", shot["id"])
        self.assertFalse(self.cl.get("shot", shot["id"])["deleted"])

    def test_create_a_version_with_a_movie_and_download_it(self):
        shot = self.cl.create("shot", {"project": self.p, "code": "mov010"})
        version = self.cl.create("version", {"project": self.p, "code": "mov010_v001", "entity": link("shot", shot["id"])})
        fd, path = tempfile.mkstemp(suffix=".mov")
        data = os.urandom(3 * 1024 * 1024 + 17)
        os.write(fd, data)
        os.close(fd)
        self.addCleanup(os.remove, path)
        updated = self.cl.upload_to("version", version["id"], "media", path, version=version["version"])
        self.assertEqual(updated["fields"]["media"]["size"], len(data))
        folder = tempfile.mkdtemp()
        written = self.cl.download("version", version["id"], "media", folder)
        self.assertEqual(os.path.basename(written), os.path.basename(path))
        with open(written, "rb") as fh:
            self.assertEqual(fh.read(), data)
        info = self.cl.file_info(updated["fields"]["media"]["id"])
        self.assertEqual(info["size"], len(data))

    def test_follow(self):
        shot = self.cl.create("shot", {"project": self.p, "code": "fol010"})
        self.cl.follow("shot", shot["id"])
        self.assertIn(("shot", shot["id"]), [(f["type"], f["id"]) for f in self.cl.follows()])
        self.cl.unfollow("shot", shot["id"])
        self.assertNotIn(("shot", shot["id"]), [(f["type"], f["id"]) for f in self.cl.follows()])

    def test_permissions_come_from_the_server(self):
        shot = self.cl.create("shot", {"project": self.p, "code": "perm010"})
        self.assertEqual(self.artist.whoami()["user"]["login"], "ann")
        # A type the user may not see behaves as if it did not exist.
        with self.assertRaises(ValidationError):
            self.artist.get("shot", shot["id"])
        with self.assertRaises(ValidationError):
            self.artist.find("shot")
        with self.assertRaises(ValidationError):
            self.artist.create("shot", {"project": self.p, "code": "perm020"})
        with self.assertRaises(PermissionDeniedError):
            self.artist.request("GET", "/api/admin/users")


if __name__ == "__main__":
    unittest.main()
