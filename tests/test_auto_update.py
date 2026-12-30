"""Offline deployment-transaction regressions; no Docker daemon or upstream network."""
import importlib.util
import io
import json
from pathlib import Path
import tarfile
import tempfile
import unittest

SPEC = importlib.util.spec_from_file_location("brain_update", Path(__file__).parents[1] / "deploy/auto-update.py")
U = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(U)

OLD, NEW = "1" * 40, "2" * 40
OLD_IMAGE, NEW_IMAGE = "sha256:" + "a" * 64, "sha256:" + "b" * 64
OLD_VOLUME = "brain_vault_data"


def add_file(archive, name, data=b"{}"):
    entry = tarfile.TarInfo(name)
    entry.size = len(data)
    archive.addfile(entry, io.BytesIO(data))


class FakeDocker:
    """Models only the command boundary; records real CLI args and simulates failures."""
    def __init__(self, directory, state):
        self.directory, self.state = directory, state
        self.calls = []
        self.failure = {}
        self.head, self.ancestor = NEW, True
        self.initial_label = None
        self.image, self.volume = OLD_IMAGE, OLD_VOLUME
        self.managed, self.running = False, True
        self.volumes = {OLD_VOLUME: {"Driver": "local", "Options": None, "Labels": {}}}
        self.mount_type = "volume"
        self.extra_writer = False
        self.drift = False
        self.env = "secret-not-for-logs"
        self.service_id = "f" * 64

    def override(self):
        return json.loads((self.state / "compose.override.json").read_text())

    def fail(self, stage):
        if self.failure.get(stage, 0):
            self.failure[stage] -= 1
            raise U.UpdateError(f"{stage} failed (mock).")

    def run(self, args, *, stage, cwd=None, env=None, capture=False, output=None,
            timeout=300, allowed=(0,)):
        args = list(map(str, args))
        self.calls.append((stage, args))
        if stage == "Start managed Brain service":
            o = self.override()
            self.image = o["services"][U.SERVICE]["image"]
            self.volume = o["volumes"][U.VOLUME]["name"]
            self.running, self.managed = True, True
            self.fail(stage)  # Can fail after the public service exists.
            return 0
        self.fail(stage)
        if stage == "Identify Docker context":
            return "default"
        if stage == "Inspect Docker context endpoint":
            return "unix:///var/run/docker.sock"
        if stage == "Verify Linux Docker daemon":
            return "linux"
        if stage == "Find current service for recovery":
            return self.service_id
        if stage == "Inspect container":
            name = args[-1]
            if name != U.SERVICE:
                return json.dumps([{"State": {"Status": "running", "Health": {"Status": "healthy"}}}])
            files = [str(self.directory / "docker-compose.yml")]
            if self.managed:
                files.append(str(self.state / "compose.override.json"))
            return json.dumps([{
                "Id": self.service_id, "Image": self.image,
                "Config": {"Labels": {"com.docker.compose.project": "brain",
                                      "com.docker.compose.service": U.SERVICE,
                                      "com.docker.compose.project.working_dir": str(self.directory),
                                      "com.docker.compose.project.config_files": ",".join(files)},
                           "Env": [f"VAULT_API_KEY={self.env}"]},
                "Mounts": [{"Type": self.mount_type, "Destination": U.ROOT, "RW": True, "Name": self.volume}],
                "State": {"Status": "running" if self.running else "exited", "Health": {"Status": "healthy"}},
            }])
        if stage == "Inspect volume":
            return json.dumps([self.volumes[args[-1]]])
        if stage == "Inspect image":
            label = self.initial_label if args[-1] == OLD_IMAGE else NEW
            return json.dumps([{"Id": OLD_IMAGE if args[-1] == OLD_IMAGE else NEW_IMAGE,
                                "Config": {"Labels": {} if label is None else {"org.opencontainers.image.revision": label}}}])
        if stage in ("Validate Compose configuration", "Validate managed image and volume"):
            managed = str(self.state / "compose.override.json") in args
            if managed:
                o = self.override()
                image = o["services"][U.SERVICE]["image"]
                volume = o["volumes"][U.VOLUME]
            else:
                image, volume = "ai-brain-vault:latest", {"name": OLD_VOLUME}
            return json.dumps({"services": {U.SERVICE: {"image": image,
                                "environment": {"VAULT_API_KEY": self.env},
                                "volumes": [{"type": "volume", "source": U.VOLUME, "target": U.ROOT}]}},
                               "volumes": {U.VOLUME: volume}})
        if stage == "Create upstream object store":
            Path(args[-1]).mkdir()
        if stage == "Resolve immutable commit":
            return self.head
        if stage == "Validate ancestry":
            return 0 if self.ancestor else 1
        if stage == "Export verified source":
            with tarfile.open(fileobj=output, mode="w") as archive:
                add_file(archive, "Dockerfile", b"fixture")
        if stage == "Stop existing Brain service":
            self.running = False
        if stage in ("Check offline vault", "Check rollback vault users"):
            if self.extra_writer:
                return "e" * 64
            return self.service_id if self.running and f"volume={self.volume}" in args else ""
        if stage == "Stream full offline backup":
            with tarfile.open(fileobj=output, mode="w:gz") as archive:
                add_file(archive, "brain-bundle/manifest.json")
        if stage == "Create replacement vault volume":
            label = args[args.index("--label") + 1]
            key, value = label.split("=", 1)
            self.volumes[args[-1]] = {"Driver": "local", "Options": None, "Labels": {key: value}}
        if stage == "Find owned helper":
            return ""
        if stage == "Verify isolated MCP initialization and ping" and self.drift:
            (self.directory / ".env").write_text("modified during update")
        return "" if capture else 0


class UpdateTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        base = Path(self.temp.name)
        self.directory = base / "checkout"
        self.directory.mkdir()
        (self.directory / "docker-compose.yml").write_text("stock compose fixture")
        (self.directory / ".env").write_text("VAULT_API_KEY=secret-not-for-logs")
        self.state = base / "private"
        self.state.mkdir(mode=0o700)
        self.fake = FakeDocker(self.directory, self.state)
        self.updater = U.Updater(self.directory, self.state, self.fake)

    def saved(self):
        return json.loads((self.state / "state.json").read_text())

    def stages(self):
        return [s for s, _ in self.fake.calls]

    def assert_old(self):
        self.assertEqual(self.fake.image, OLD_IMAGE)
        self.assertEqual(self.fake.volume, OLD_VOLUME)
        self.assertTrue(self.fake.running)

    def test_dry_run_fetches_only_checks_not_docker_mutations(self):
        self.updater.execute(OLD)
        self.assert_old()
        self.assertNotIn("Build isolated validation image", self.stages())
        self.assertNotIn("Stop existing Brain service", self.stages())
        self.assertFalse((self.state / "state.json").exists())
        self.assertIn(U.UPSTREAM, [a for s, args in self.fake.calls if s == "Fetch canonical public main" for a in args])

    def test_current_commit_initializes_state(self):
        self.fake.head = OLD
        self.updater.execute(OLD, apply=True)
        self.assert_old()
        self.assertEqual(self.saved()["active"]["revision"], OLD)

    def test_non_fast_forward_and_bad_trust_refused_before_build(self):
        self.fake.ancestor = False
        with self.assertRaisesRegex(U.UpdateError, "fast-forward"):
            self.updater.execute(OLD, apply=True)
        self.assertNotIn("Build isolated validation image", self.stages())
        self.assert_old()
        with self.assertRaises(U.UpdateError):
            self.updater.execute("main", apply=True)

    def test_existing_image_label_requires_matching_trusted_commit(self):
        self.fake.initial_label = NEW
        with self.assertRaisesRegex(U.UpdateError, "revision label"):
            self.updater.execute(OLD, apply=True)
        self.assertNotIn("Fetch canonical public main", self.stages())

    def test_bind_mount_refused(self):
        self.fake.mount_type = "bind"
        with self.assertRaisesRegex(U.UpdateError, "named vault volume"):
            self.updater.execute(OLD, apply=True)
        self.assert_old()

    def test_failed_tests_never_stop_live_or_create_backup_and_retry_is_throttled(self):
        self.fake.failure["Run isolated full test suite"] = 1
        with self.assertRaises(U.UpdateError):
            self.updater.execute(OLD, apply=True)
        self.assert_old()
        self.assertNotIn("Stop existing Brain service", self.stages())
        self.assertIsNone(self.saved()["pending"])
        self.updater.execute(apply=True)
        self.assertEqual(self.stages().count("Run isolated full test suite"), 1)

    def test_full_update_gates_in_order_pins_exact_image_and_retains_backup(self):
        self.updater.execute(OLD, apply=True)
        stages = self.stages()
        ordered = ["Run isolated full test suite", "Build production candidate", "Retain exact rollback image",
                   "Stop existing Brain service", "Stream full offline backup", "Create replacement vault volume",
                   "Verify bundle and restore into new vault volume", "Start isolated candidate",
                   "Verify isolated MCP initialization and ping", "Stop healthy isolated candidate",
                   "Start managed Brain service"]
        self.assertEqual([stages.index(stage) for stage in ordered], sorted(stages.index(stage) for stage in ordered))
        active = self.saved()["active"]
        self.assertEqual(active["revision"], NEW)
        self.assertEqual(active["image"], NEW_IMAGE)
        self.assertNotEqual(active["volume"], OLD_VOLUME)
        self.assertIn(OLD_VOLUME, self.fake.volumes)
        self.assertEqual(self.fake.volume, active["volume"])
        self.assertIsNone(self.saved()["pending"])
        self.assertEqual(len(list(self.state.glob("vault-*.tar.gz"))), 1)
        self.assertEqual((self.directory / ".env").read_text(), "VAULT_API_KEY=secret-not-for-logs")
        self.assertEqual((self.directory / "docker-compose.yml").read_text(), "stock compose fixture")
        for stage, args in self.fake.calls:
            if stage in ("Run isolated full test suite", "Start isolated candidate", "Stream full offline backup",
                         "Verify bundle and restore into new vault volume"):
                self.assertIn("--network", args)
                self.assertIn("none", args)
                self.assertFalse(any("docker.sock" in a for a in args))
        self.assertEqual(self.fake.override()["services"][U.SERVICE]["image"], NEW_IMAGE)
        self.updater.execute(apply=True)
        self.assertEqual(self.stages().count("Start managed Brain service"), 1)

    def test_failed_backup_rolls_back_without_creating_replacement_volume(self):
        self.fake.failure["Stream full offline backup"] = 1
        with self.assertRaises(U.UpdateError):
            self.updater.execute(OLD, apply=True)
        self.assert_old()
        self.assertEqual(set(self.fake.volumes), {OLD_VOLUME})
        self.assertIsNone(self.saved()["pending"])

    def test_failed_preflight_keeps_candidate_volume_and_restores_old(self):
        self.fake.failure["Verify isolated MCP initialization and ping"] = 1
        with self.assertRaises(U.UpdateError):
            self.updater.execute(OLD, apply=True)
        self.assert_old()
        self.assertEqual(len(self.fake.volumes), 2)
        self.assertEqual(self.saved()["active"]["revision"], OLD)

    def test_failed_promotion_keeps_potential_new_writes_separate(self):
        self.fake.failure["Start managed Brain service"] = 1
        with self.assertRaises(U.UpdateError):
            self.updater.execute(OLD, apply=True)
        self.assert_old()
        self.assertEqual(self.stages().count("Start managed Brain service"), 2)
        self.assertEqual(len(self.fake.volumes), 2)
        self.assertIn(OLD_VOLUME, self.fake.volumes)
        self.assertEqual(self.saved()["active"]["image"], OLD_IMAGE)

    def test_failed_rollback_persists_transaction_next_run_recovers(self):
        self.fake.failure["Start managed Brain service"] = 2
        with self.assertRaises(U.UpdateError):
            self.updater.execute(OLD, apply=True)
        self.assertIsNotNone(self.saved()["pending"])
        self.updater.execute(apply=True)
        self.assert_old()
        self.assertIsNone(self.saved()["pending"])

    def test_external_writer_blocks_offline_backup(self):
        self.fake.extra_writer = True
        with self.assertRaisesRegex(U.UpdateError, "running container"):
            self.updater.execute(OLD, apply=True)
        self.assertNotIn("Stream full offline backup", self.stages())
        self.assertIsNotNone(self.saved()["pending"])
        self.fake.extra_writer = False
        self.updater.execute(apply=True)
        self.assert_old()

    def test_local_config_changes_never_overwritten_and_recovery_waits(self):
        self.fake.drift = True
        with self.assertRaisesRegex(U.UpdateError, "before promotion"):
            self.updater.execute(OLD, apply=True)
        self.assertEqual((self.directory / ".env").read_text(), "modified during update")
        self.assertIsNotNone(self.saved()["pending"])
        self.assertNotIn("Start managed Brain service", self.stages())
        (self.directory / ".env").write_text("VAULT_API_KEY=secret-not-for-logs")
        self.updater.execute(apply=True)
        self.assert_old()

    def test_private_state_lock_refuses_concurrent_runs(self):
        with U.locked_state(self.state):
            with self.assertRaisesRegex(U.UpdateError, "holds the lock"):
                with U.locked_state(self.state):
                    pass

    def test_source_archive_rejects_symlink_and_traversal(self):
        for name, symlink in [("../outside", False), ("link", True)]:
            archive, dest = self.state / "archive.tar", self.state / "tree"
            dest.mkdir(exist_ok=True)
            with tarfile.open(archive, "w") as tar:
                if symlink:
                    entry = tarfile.TarInfo(name)
                    entry.type = tarfile.SYMTYPE
                    entry.linkname = "/etc/passwd"
                    tar.addfile(entry)
                else:
                    add_file(tar, name)
            with self.assertRaisesRegex(U.UpdateError, "Unsupported source archive"):
                U.extract_source(archive, dest)


if __name__ == "__main__":
    unittest.main()
