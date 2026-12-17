"""独立 SMB 同步脚本的离线失败演练。运行时不连接网络，不需要第三方依赖。"""
import io
import importlib.util
from pathlib import Path
import os
import sqlite3
import tempfile
import time
import unittest

SPEC = importlib.util.spec_from_file_location('pull', Path(__file__).resolve().parents[1] / 'scripts' / 'pull-smb.py')
pull = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(pull)


class Share:
    def __init__(self, files):
        self.files = files

    def listdir(self, src):
        return self.files.keys()

    def open_file(self, name, mode):
        assert mode == 'rb'
        return io.BytesIO(self.files[name.split('\\')[-1]])


def name(age):
    return time.strftime('gp-%Y%m%dT%H%M%SZ.sqlite', time.gmtime(time.time() - age))


class TestPull(unittest.TestCase):
    def setUp(self):
        base = tempfile.TemporaryDirectory()
        self.addCleanup(base.cleanup)
        self.root = Path(base.name)
        self.dest = self.root / 'dest'
        self.dest.mkdir()
        db = sqlite3.connect(self.root / 'source.sqlite')
        for table in pull.REQUIRED:
            db.execute(f'CREATE TABLE {table} (id INTEGER PRIMARY KEY)')
        db.close()
        self.good = (self.root / 'source.sqlite').read_bytes()
        self.latest = name(50)

    def test_publish(self):
        files = {name(100+i*600): self.good for i in range(30)}
        files.update({self.latest: self.good, '../other.sqlite': b'bad', 'gp-.sqlite': b'bad'})
        latest, age, added = pull.sync(Share(files), 's', self.dest)
        self.assertEqual((latest, added), (self.latest, 24))
        self.assertTrue(49 <= age < 70)
        self.assertEqual(len(list(self.dest.iterdir())), 24)
        self.assertEqual(pull.sync(Share(files), 's', self.dest)[2], 0)
        self.assertEqual((self.dest / latest).read_bytes(), self.good)
        self.assertAlmostEqual((self.dest / latest).stat().st_mtime, pull.timestamp(latest), delta=1)
        self.assertFalse((self.root / 'other.sqlite').exists())

    def test_failure_does_not_replace_backup_or_leave_temporary_files(self):
        safe = self.dest / name(70)
        safe.write_bytes(self.good)
        for files, error in [
            ({}, FileNotFoundError),
            ({name(1810): self.good}, TimeoutError),
            ({name(-400): self.good}, TimeoutError),
            ({self.latest: b'partial'}, sqlite3.DatabaseError),
            ({self.latest: b''}, sqlite3.DatabaseError),
        ]:
            with self.assertRaises(error):
                pull.sync(Share(files), 's', self.dest)
            self.assertEqual([safe], list(self.dest.iterdir()))
            self.assertEqual(safe.read_bytes(), self.good)

    def test_name_collision_keeps_existing_file(self):
        output = self.dest / self.latest
        output.write_bytes(b'different')
        with self.assertRaises(ValueError):
            pull.sync(Share({self.latest: self.good}), 's', self.dest)
        self.assertEqual(output.read_bytes(), b'different')

    @unittest.skipUnless(hasattr(os, 'getuid'), 'POSIX')
    def test_settings_are_data_and_must_be_private(self):
        cred = self.root / 'cred'
        cred.write_text("NAS_HOST=localhost\nNAS_SHARE=test\nSMB_USER='tester'\nSMB_PASS=\"a=b $PATH\"\n")
        cred.chmod(0o644)
        with self.assertRaises(PermissionError):
            pull.read_settings(cred)
        cred.chmod(0o600)
        self.assertEqual(pull.read_settings(cred), ('localhost', 'test', 'tester', 'a=b $PATH'))


PUSH_SPEC = importlib.util.spec_from_file_location('push', SPEC.origin.replace('pull-smb.py', 'push-smb.py'))
push = importlib.util.module_from_spec(PUSH_SPEC)
PUSH_SPEC.loader.exec_module(push)


class LocalShare:
    def __init__(self, root):
        self.root = root

    def path(self, name):
        return self.root / name.split('\\')[-1]

    def listdir(self, _):
        return [p.name for p in self.root.iterdir()]

    def open_file(self, name, mode):
        return self.path(name).open(mode)

    def utime(self, name, times):
        os.utime(self.path(name), times)

    def rename(self, src, dest):
        self.path(src).rename(self.path(dest))

    def remove(self, name):
        self.path(name).unlink()


class TestPush(unittest.TestCase):
    def setUp(self):
        import json
        base = tempfile.TemporaryDirectory()
        self.addCleanup(base.cleanup)
        self.root = Path(base.name)
        (self.root / 'data/switch').mkdir(parents=True)
        self.role = self.root / 'data/switch/role.json'
        self.since = int((time.time()-1200)*1000)
        self.role.write_text(json.dumps(dict(instance='imac', role='active', roleChangedAt=self.since)))
        self.remote = self.root / 'remote'
        self.remote.mkdir()
        self.smb = LocalShare(self.remote)
        (self.root / 'backup').mkdir()
        self.files = []
        for age in (10, 130, 726, 1210):
            file = self.root / 'backup' / name(age).replace('Z','').replace('T','')
            db = sqlite3.connect(file)
            for table in pull.REQUIRED:
                db.execute(f'CREATE TABLE {table} (id INTEGER PRIMARY KEY)')
            db.close()
            os.utime(file, (time.time()-age, time.time()-age))
            self.files.append(file)

    def test_reverse(self):
        self.assertEqual(push.sync(self.smb, 'remote', self.root, self.since), (self.files[1].name, 2))
        self.assertEqual(sorted(self.remote.iterdir(),reverse=True), [self.remote/f.name for f in self.files[1:3]])
        self.assertEqual(push.sync(self.smb, 'remote', self.root, self.since)[1],0)
        self.role.write_text('{"instance":"imac","role":"standby"}')
        with self.assertRaises(PermissionError):
            push.sync(self.smb, 'remote', self.root, self.since)

    def test_changed_role_removes_unpublished_copy(self):
        with self.assertRaises(PermissionError):
            push.send(self.smb, 'remote', self.files[1], lambda: False)
        self.assertEqual(list(self.remote.iterdir()), [])

    def test_retention_only_matches_compact_names(self):
        names = [name(i*3600).replace('Z','').replace('T','') for i in range(24*10)]
        removed = set(push.prune_names(names+['gp-unknown.sqlite','readme','gp-20251201T222222Z.sqlite']))
        self.assertTrue(removed)
        self.assertTrue(removed <= set(names))
        self.assertTrue(removed.isdisjoint(names[:24]))
        self.assertGreaterEqual(len({n[3:11] for n in names if n not in removed}),7)


if __name__ == '__main__':
    unittest.main()
