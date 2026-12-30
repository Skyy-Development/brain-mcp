#!/usr/bin/env python3
"""Opt-in host-side updater for the stock Brain MCP Docker Compose deployment.

Only trusts the explicitly selected public upstream's fast-forward main history.
Uses a new vault volume for every update; the previous database is never migrated.
"""
from __future__ import annotations

import argparse
import contextlib
import fcntl
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import signal
import stat
import subprocess
import sys
import tarfile
import tempfile
import time
import uuid

UPSTREAM = "https://github.com/Skyy-Development/brain-mcp.git"
SERVICE = "ai-brain-vault"
VOLUME = "vault_data"
ROOT = "/data/vault"
SHA = re.compile(r"[0-9a-f]{40}\Z")
IMAGE_ID = re.compile(r"sha256:[0-9a-f]{64}\Z")
IDENT = re.compile(r"[a-zA-Z0-9][a-zA-Z0-9_.-]*\Z")
WAIT = 180
RETRY_SECONDS = 3600
RUN_LABEL = "io.brain-mcp.updater.run"


class UpdateError(RuntimeError):
    pass


def require(condition, message):
    if not condition:
        raise UpdateError(message)


def log(message):
    print(f"[brain-update] {message}", flush=True)


def validate_sha(value):
    require(isinstance(value, str) and SHA.fullmatch(value), "Expected full 40-character commit SHA.")
    return value


def validate_id(value, pattern=IDENT):
    require(isinstance(value, str) and pattern.fullmatch(value), "Invalid deployment identifier.")
    return value


def git_env():
    # Ignore ambient credential helpers, rewrite rules, askpass and repository settings.
    env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
    env.update(GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL=os.devnull,
               GIT_TERMINAL_PROMPT="0", GIT_ASKPASS="/bin/false")
    return env


class Runner:
    def run(self, args, *, stage, cwd=None, env=None, capture=False, output=None,
            timeout=300, allowed=(0,)):
        # No raw stderr/argv: Compose and Docker may include credentials or vault text.
        try:
            result = subprocess.run(
                [str(a) for a in args], cwd=cwd, env=env, stdin=subprocess.DEVNULL,
                stdout=output if output is not None else (subprocess.PIPE if capture else subprocess.DEVNULL),
                stderr=subprocess.DEVNULL, timeout=timeout, check=False,
            )
        except (OSError, subprocess.TimeoutExpired) as exc:
            raise UpdateError(f"{stage} failed ({type(exc).__name__}).") from None
        require(result.returncode in allowed, f"{stage} failed (exit {result.returncode}).")
        return result.stdout.decode("utf8").strip() if capture else result.returncode


def atomic_json(path, value):
    fd, filename = tempfile.mkstemp(prefix=".update-", dir=path.parent)
    try:
        with os.fdopen(fd, "w") as stream:
            json.dump(value, stream, sort_keys=True, indent=2)
            stream.write("\n")
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(filename, path)
        dfd = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(dfd)
        finally:
            os.close(dfd)
    finally:
        if os.path.exists(filename):
            os.unlink(filename)


@contextlib.contextmanager
def locked_state(path):
    path.mkdir(mode=0o700, parents=True, exist_ok=True)
    require(not path.is_symlink() and path.is_dir(), "State path must be a real private directory.")
    info = path.stat()
    require(info.st_uid == os.geteuid() and stat.S_IMODE(info.st_mode) & 0o077 == 0,
            "State directory must be owned by the updater and mode 0700.")
    fd = os.open(path / "lock", os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    try:
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise UpdateError("Another updater invocation holds the lock.") from None
        yield
    finally:
        os.close(fd)


def extract_source(archive, dest):
    # git archive can carry symbolic links. Do not follow them even from trusted upstream.
    with tarfile.open(archive, "r:") as source:
        for member in source:
            rel = PurePosixPath(member.name)
            require(not rel.is_absolute() and ".." not in rel.parts and
                    (member.isfile() or member.isdir()), "Unsupported source archive entry.")
            target = dest.joinpath(*rel.parts)
            if member.isdir():
                target.mkdir(parents=True, exist_ok=True)
            else:
                target.parent.mkdir(parents=True, exist_ok=True)
                with source.extractfile(member) as src, target.open("xb") as dst:
                    while chunk := src.read(1024 * 1024):
                        dst.write(chunk)
                target.chmod(0o755 if member.mode & 0o111 else 0o644)


class Updater:
    def __init__(self, project_dir, state_dir, runner=None):
        self.project_dir = Path(project_dir).resolve()
        self.state_dir = Path(state_dir).absolute()
        require(self.project_dir.is_dir(), "Compose project directory does not exist.")
        require(not self.state_dir.resolve().is_relative_to(self.project_dir),
                "Use a private state directory outside the Compose checkout.")
        require("," not in str(self.state_dir), "State directory cannot contain commas.")
        self.base = self.project_dir / "docker-compose.yml"
        require(self.base.is_file(), "Stock docker-compose.yml is required.")
        self.override = self.state_dir / "compose.override.json"
        self.state_file = self.state_dir / "state.json"
        self.git_dir = self.state_dir / "upstream.git"
        self.runner = runner or Runner()
        self.project = None

    def cmd(self, args, **kwargs):
        return self.runner.run(args, **kwargs)

    def docker(self, *args, **kwargs):
        return self.cmd(["docker", *args], **kwargs)

    def git(self, *args, **kwargs):
        return self.cmd(["git", "-c", "http.followRedirects=false", "-c", "credential.helper=",
                         "-c", "protocol.file.allow=never", "--git-dir", self.git_dir, *args],
                        env=git_env(), **kwargs)

    def compose(self, *args, managed=False, **kwargs):
        require(self.project is not None, "Compose project has not been verified.")
        files = ["-f", self.base]
        if managed:
            files.extend(["-f", self.override])
        return self.docker("compose", "--project-directory", self.project_dir,
                           "-p", self.project, *files, *args, cwd=self.project_dir, **kwargs)

    def get_json(self, args, stage):
        try:
            return json.loads(self.cmd(args, stage=stage, capture=True))
        except (ValueError, TypeError):
            raise UpdateError(f"{stage} returned invalid JSON.") from None

    def inspect(self, kind, name):
        data = self.get_json(["docker", kind, "inspect", name], f"Inspect {kind}")
        require(isinstance(data, list) and len(data) == 1, f"Unexpected {kind} inspection result.")
        return data[0]

    def validate_daemon(self):
        endpoint = os.environ.get("DOCKER_HOST")
        if not endpoint:
            context = validate_id(self.docker("context", "show", stage="Identify Docker context", capture=True))
            endpoint = self.docker("context", "inspect", context,
                                   "--format", "{{.Endpoints.docker.Host}}",
                                   stage="Inspect Docker context endpoint", capture=True)
        require(endpoint.startswith("unix:///"), "Updater requires a local Unix-socket Docker daemon.")
        require(self.docker("info", "--format", "{{.OSType}}", stage="Verify Linux Docker daemon", capture=True) == "linux",
                "Updater supports Linux Docker hosts only.")

    def read_state(self):
        if not self.state_file.exists():
            return None
        require(self.state_file.is_file() and not self.state_file.is_symlink(),
                "Managed state is not a regular file.")
        try:
            state = json.loads(self.state_file.read_text())
            require(state["version"] == 1 and state["project_dir"] == str(self.project_dir),
                    "State belongs to a different deployment.")
            self.project = validate_id(state["project"])
            self.check_active_record(state["active"])
            return state
        except (KeyError, ValueError, TypeError):
            raise UpdateError("Managed state is invalid. No deployment changes made.") from None

    @staticmethod
    def check_active_record(active):
        validate_sha(active["revision"])
        validate_id(active["image"], IMAGE_ID)
        validate_id(active["volume"])
        require(isinstance(active["managed"], bool), "Invalid deployment state.")

    def observe(self, active=None, require_health=True):
        info = self.inspect("container", SERVICE)
        labels = info.get("Config", {}).get("Labels") or {}
        project = validate_id(labels.get("com.docker.compose.project"))
        require(self.project is None or project == self.project, "Compose project name changed.")
        self.project = project
        require(labels.get("com.docker.compose.service") == SERVICE and
                Path(labels.get("com.docker.compose.project.working_dir", "")).resolve() == self.project_dir,
                "Running container belongs to a different Compose deployment.")
        files = [Path(p).resolve() for p in labels.get("com.docker.compose.project.config_files", "").split(",") if p]
        expected = [self.base.resolve()]
        if active and active["managed"]:
            expected.append(self.override.resolve())
        require(files == expected, "Custom/unknown Compose files detected; updater supports stock configuration only.")
        mounts = info.get("Mounts", [])
        require(len(mounts) == 1 and mounts[0].get("Type") == "volume" and
                mounts[0].get("Destination") == ROOT and mounts[0].get("RW") is True,
                "Only the stock single writable named vault volume is supported (no bind/custom mounts).")
        volume = validate_id(mounts[0].get("Name"))
        image = validate_id(info.get("Image"), IMAGE_ID)
        details = self.inspect("volume", volume)
        require(details.get("Driver") == "local" and not details.get("Options"), "Only plain local Docker volumes are supported.")
        if active:
            require(volume == active["volume"] and image == active["image"],
                    "Running image/volume differs from managed state; refusing to overwrite manual changes.")
        else:
            require(volume == f"{project}_{VOLUME}", "Initial volume does not match the stock Compose project volume.")
        if require_health:
            require(info.get("State", {}).get("Status") == "running" and
                    info.get("State", {}).get("Health", {}).get("Status") == "healthy",
                    "Live Brain must be running and healthy before updating.")
        return info, image, volume

    def config(self, live_info, managed=False):
        try:
            cfg = json.loads(self.compose("config", "--format", "json", managed=managed,
                                          stage="Validate Compose configuration", capture=True))
            service = cfg["services"][SERVICE]
            mounts = service.get("volumes", [])
            require(len(mounts) == 1 and mounts[0].get("type") == "volume" and
                    mounts[0].get("source") == VOLUME and mounts[0].get("target") == ROOT and
                    not mounts[0].get("read_only"), "Custom vault mount configuration is not supported.")
            require(not service.get("entrypoint") and not service.get("command") and
                    not service.get("privileged") and not service.get("devices") and
                    not service.get("cap_add") and not service.get("network_mode"),
                    "Custom service runtime configuration is not supported.")
            live_env = dict(item.split("=", 1) for item in live_info["Config"].get("Env", []) if "=" in item)
            env = service.get("environment", {})
            require(isinstance(env, dict) and all(v is None or live_env.get(k) == str(v) for k, v in env.items()),
                    "Compose environment differs from the running container. Apply local configuration separately first.")
            return cfg
        except (KeyError, ValueError, TypeError):
            raise UpdateError("Could not validate Compose service configuration.") from None

    def config_fingerprint(self):
        digest = hashlib.sha256()
        for path in (self.base, self.project_dir / ".env"):
            digest.update(path.name.encode())
            if path.exists():
                require(path.is_file(), "Compose configuration path is not a regular file.")
                digest.update(b"present\0")
                with path.open("rb") as stream:
                    while chunk := stream.read(1024 * 1024):
                        digest.update(chunk)
            else:
                digest.update(b"absent\0")
        # A local edit is never overwritten or silently incorporated during cutover.
        return digest.hexdigest()

    def fetch(self, current):
        validate_sha(current)
        if not self.git_dir.exists():
            self.cmd(["git", "init", "--bare", self.git_dir], env=git_env(), stage="Create upstream object store")
        self.git("fetch", "--no-tags", "--no-recurse-submodules", UPSTREAM,
                 "+refs/heads/main:refs/updater/candidate", stage="Fetch canonical public main", timeout=600)
        head = validate_sha(self.git("rev-parse", "refs/updater/candidate^{commit}", stage="Resolve immutable commit", capture=True))
        # Non-fast-forward histories are never accepted implicitly, including a reset of main.
        if self.git("merge-base", "--is-ancestor", current, head, stage="Validate ancestry", allowed=(0, 1)) != 0:
            raise UpdateError("Upstream main is not a fast-forward of the trusted deployed commit.")
        return head

    def build(self, revision, run):
        log(f"Staging public commit {revision}; live service remains running.")
        tag = f"ai-brain-vault-updater:commit-{revision}"
        test_tag = f"ai-brain-vault-updater:validation-{run}"
        with tempfile.TemporaryDirectory(prefix="stage-", dir=self.state_dir) as directory:
            directory = Path(directory)
            archive, source = directory / "source.tar", directory / "source"
            source.mkdir()
            with archive.open("xb") as stream:
                self.git("archive", "--format=tar", revision, stage="Export verified source", output=stream, timeout=300)
            extract_source(archive, source)
            self.docker("build", "--target", "validation", "--label",
                        f"org.opencontainers.image.revision={revision}", "-t", test_tag, source,
                        stage="Build isolated validation image", timeout=3600)
            try:
                self.docker("run", "--rm", "--network", "none", "--name", f"brain-updater-{run}-test",
                            "--label", f"{RUN_LABEL}={run}", "--security-opt", "no-new-privileges",
                            test_tag, stage="Run isolated full test suite", timeout=3600)
                self.docker("build", "--target", "runtime", "--label",
                            f"org.opencontainers.image.revision={revision}", "-t", tag, source,
                            stage="Build production candidate", timeout=3600)
            finally:
                self.remove_helper(run, "test")
                try:
                    self.docker("image", "rm", test_tag, stage="Discard temporary validation image tag")
                except UpdateError:
                    log("Temporary validation image tag retained; safe to remove when unused.")
            image = self.inspect("image", tag)
            require(image.get("Config", {}).get("Labels", {}).get("org.opencontainers.image.revision") == revision,
                    "Candidate image revision label mismatch.")
            return validate_id(image.get("Id"), IMAGE_ID)

    def remove_helper(self, run, kind):
        name = f"brain-updater-{run}-{kind}"
        # Never remove an unrelated container on a name collision.
        out = self.docker("ps", "-aq", "--filter", f"name=^/{name}$",
                          "--filter", f"label={RUN_LABEL}={run}", stage="Find owned helper", capture=True)
        for cid in out.splitlines():
            details = self.inspect("container", validate_id(cid))
            require(details.get("Name") == f"/{name}" and
                    (details.get("Config", {}).get("Labels") or {}).get(RUN_LABEL) == run,
                    "Container name/ownership mismatch.")
            self.docker("rm", "-f", cid, stage="Remove owned helper")

    def require_no_writers(self, volume):
        out = self.docker("ps", "-q", "--filter", f"volume={volume}", stage="Check offline vault", capture=True)
        require(not out, "Another running container still mounts the vault; refusing offline backup.")

    def write_override(self, active):
        self.check_active_record(active)
        atomic_json(self.override, {"services": {SERVICE: {"image": active["image"]}},
                                    "volumes": {VOLUME: {"external": True, "name": active["volume"]}}})

    def assert_managed_config(self, expected):
        self.check_active_record(expected)
        cfg = json.loads(self.compose("config", "--format", "json", managed=True,
                                      stage="Validate managed image and volume", capture=True))
        require(cfg["services"][SERVICE]["image"] == expected["image"] and
                cfg["volumes"][VOLUME]["name"] == expected["volume"] and
                cfg["volumes"][VOLUME]["external"] is True,
                "Managed Compose image or volume resolution mismatch.")

    def smoke(self, container):
        self.docker("exec", container, "node", "-e",
                    "const p=process.env.VAULT_HTTP_PORT||4173;"
                    "fetch('http://127.0.0.1:'+p+'/health').then(async r=>{"
                    "const d=await r.json();process.exit(r.ok&&d.status==='ok'&&d.service==='ai-brain-vault'?0:1)"
                    "}).catch(()=>process.exit(1))", stage="Verify Brain HTTP health")

    def smoke_mcp(self, container):
        self.docker("exec", container, "node", "--input-type=module", "-e",
                    "import {Client} from '@modelcontextprotocol/sdk/client/index.js';"
                    "import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';"
                    "const c=new Client({name:'brain-updater',version:'1.0.0'});"
                    "try{await c.connect(new StreamableHTTPClientTransport(new URL('http://127.0.0.1:4173/mcp')));"
                    "await c.ping();await c.close()}catch{process.exit(1)}",
                    stage="Verify isolated MCP initialization and ping", timeout=90)

    def retain_image(self, image):
        validate_id(image, IMAGE_ID)
        self.docker("tag", image, "ai-brain-vault-updater:retained-" + image.split(":")[1],
                    stage="Retain exact rollback image")

    def backup(self, pending):
        run, old = pending["run"], pending["old"]
        path = self.state_dir / pending["backup"]
        part = path.with_suffix(path.suffix + ".partial")
        require(not path.exists(), "Backup archive already exists.")
        with part.open("xb") as stream:
            self.docker("run", "--rm", "--network", "none", "--name", f"brain-updater-{run}-backup",
                        "--label", f"{RUN_LABEL}={run}", "--security-opt", "no-new-privileges",
                        "--mount", f"type=volume,source={old['volume']},target={ROOT}",
                        "--entrypoint", "sh", old["image"], "-ec",
                        "node dist/cli.js backup /tmp/brain-bundle --full --offline --root /data/vault >&2; "
                        "tar -czf - -C /tmp brain-bundle",
                        stage="Stream full offline backup", output=stream, timeout=1800)
            stream.flush()
            os.fsync(stream.fileno())
        # The restore command checks all manifest files and the database; no partial archive is publishable.
        try:
            with tarfile.open(part, "r:gz") as archive:
                manifest = False
                for member in archive:
                    rel = PurePosixPath(member.name)
                    require(not rel.is_absolute() and ".." not in rel.parts and
                            rel.parts and rel.parts[0] == "brain-bundle" and
                            (member.isfile() or member.isdir()), "Invalid offline bundle archive entry.")
                    manifest |= member.name == "brain-bundle/manifest.json" and member.isfile()
                require(manifest, "Offline archive missing verified bundle manifest.")
        except (tarfile.TarError, EOFError):
            raise UpdateError("Offline archive unreadable.") from None
        os.rename(part, path)
        dfd = os.open(self.state_dir, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(dfd)
        finally:
            os.close(dfd)

    def restore(self, pending):
        run, old, candidate = pending["run"], pending["old"], pending["candidate"]
        archive = self.state_dir / pending["backup"]
        self.docker("volume", "create", "--label", f"{RUN_LABEL}={run}",
                    candidate["volume"], stage="Create replacement vault volume")
        details = self.inspect("volume", candidate["volume"])
        require(details.get("Labels", {}).get(RUN_LABEL) == run and details.get("Driver") == "local" and
                not details.get("Options"), "Replacement volume is not owned by updater.")
        self.docker("run", "--rm", "--network", "none", "--name", f"brain-updater-{run}-restore",
                    "--label", f"{RUN_LABEL}={run}", "--security-opt", "no-new-privileges", "--user", "0:0",
                    "--mount", f"type=volume,source={candidate['volume']},target={ROOT}",
                    "--mount", f"type=bind,source={archive},target=/backup.tar.gz,readonly",
                    "--entrypoint", "sh", old["image"], "-ec",
                    'test -z "$(ls -A /data/vault)"; mkdir -m 700 /tmp/recovery; '
                    "tar -xzf /backup.tar.gz -C /tmp/recovery; "
                    "node dist/cli.js restore /tmp/recovery/brain-bundle --root /tmp/recovery/vault >&2; "
                    "cp -a /tmp/recovery/vault/. /data/vault/; chown -R node:node /data/vault; sync -f /data/vault",
                    stage="Verify bundle and restore into new vault volume", timeout=1800)

    def preflight(self, pending):
        run, candidate = pending["run"], pending["candidate"]
        name = f"brain-updater-{run}-preflight"
        try:
            self.docker("run", "-d", "--network", "none", "--name", name,
                        "--label", f"{RUN_LABEL}={run}", "--security-opt", "no-new-privileges",
                        "--mount", f"type=volume,source={candidate['volume']},target={ROOT}",
                        "-e", "VAULT_WATCH=false", "-e", "VAULT_EMBEDDINGS=none",
                        "-e", "VAULT_HTTP_HOST=127.0.0.1", "-e", "VAULT_HTTP_PORT=4173",
                        candidate["image"], stage="Start isolated candidate")
            deadline = time.monotonic() + WAIT
            while time.monotonic() < deadline:
                info = self.inspect("container", name)
                state = info.get("State", {})
                require(state.get("Status") == "running", "Isolated candidate exited.")
                status = state.get("Health", {}).get("Status")
                if status == "healthy":
                    self.smoke(name)
                    self.smoke_mcp(name)
                    self.docker("stop", "--time", "20", name, stage="Stop healthy isolated candidate")
                    return
                require(status != "unhealthy", "Isolated candidate failed health checks.")
                time.sleep(2)
            raise UpdateError("Isolated candidate health check timed out.")
        finally:
            self.remove_helper(run, "preflight")

    def deploy(self, active):
        self.write_override(active)
        self.assert_managed_config(active)
        # Exact image ID, not mutable latest tag; no build/pull and no proxy restart.
        self.compose("up", "-d", "--no-deps", "--force-recreate", "--no-build",
                     "--pull", "never", "--wait", "--wait-timeout", str(WAIT), SERVICE, managed=True,
                     stage="Start managed Brain service", timeout=WAIT + 90)
        self.observe(active)
        self.smoke(SERVICE)

    def recover(self, state):
        pending = state["pending"]
        old = pending["old"].copy()
        self.check_active_record(old)
        self.check_active_record(pending["candidate"])
        validate_id(pending["run"])
        log("Recovering interrupted/failed update; preserving the candidate volume.")
        for kind in ("backup", "restore", "preflight", "test"):
            self.remove_helper(pending["run"], kind)
        # If candidate was partially exposed, retain its volume with any writes; never
        # run previous code against potentially migrated candidate schema.
        require(self.config_fingerprint() == pending["config_fingerprint"],
                "Local Compose configuration changed during update. Restore the original configuration before recovery.")
        # A concurrent external writer is unsafe; the one Compose service being
        # recreated is the only allowed running container mounting the previous vault.
        writers = self.docker("ps", "-q", "--no-trunc", "--filter", f"volume={old['volume']}",
                              stage="Check rollback vault users", capture=True).splitlines()
        if writers:
            live = self.inspect("container", SERVICE)
            require(writers == [live.get("Id")], "Another container is using the previous vault.")
        # Do not recreate an unknown or manually replaced container, even
        # when it has the same service name. A missing container is recoverable.
        possible = self.docker("ps", "-aq", "--filter", f"name=^/{SERVICE}$",
                               stage="Find current service for recovery", capture=True)
        if possible:
            live = self.inspect("container", SERVICE)
            labels = live.get("Config", {}).get("Labels") or {}
            mounts = live.get("Mounts", [])
            valid_pair = any(live.get("Image") == a["image"] and len(mounts) == 1 and
                             mounts[0].get("Type") == "volume" and mounts[0].get("Name") == a["volume"] and
                             mounts[0].get("Destination") == ROOT
                             for a in (old, pending["candidate"]))
            require(labels.get("com.docker.compose.project") == self.project and
                    labels.get("com.docker.compose.service") == SERVICE and valid_pair,
                    "Unrecognized deployment appeared during recovery; refusing to replace it.")
        old["managed"] = True
        self.deploy(old)
        state["active"], state["pending"] = old, None
        atomic_json(self.state_file, state)
        log("Previous healthy image and untouched vault are active. Candidate data retained for review.")

    def execute(self, trusted_commit=None, apply=False):
        self.validate_daemon()
        state = self.read_state()
        if state and state.get("pending"):
            require(apply, "Interrupted transaction found. Run --apply to recover the previous deployment.")
            self.recover(state)
            return
        if state is None:
            current = validate_sha(trusted_commit)
            info, image, volume = self.observe()
            current_image = self.inspect("image", image)
            label = (current_image.get("Config", {}).get("Labels") or {}).get("org.opencontainers.image.revision")
            require(label is None or label == current, "Declared trusted commit does not match the live image revision label.")
            active = {"revision": current, "image": image, "volume": volume, "managed": False}
            state = {"version": 1, "project_dir": str(self.project_dir), "project": self.project,
                     "active": active, "pending": None}
        else:
            active = state["active"]
            if trusted_commit:
                require(trusted_commit == active["revision"], "Trusted commit does not match persisted state.")
            info, _, _ = self.observe(active)
        self.config(info, active["managed"])
        if active["managed"]:
            self.assert_managed_config(active)
        revision = self.fetch(active["revision"])
        if not apply:
            log(f"Dry run: installed {active['revision']}; upstream {revision}. No service or volume changes.")
            return
        if revision == active["revision"]:
            atomic_json(self.state_file, state)
            log(f"Already up to date at {revision}.")
            return
        last = state.get("last_attempt", {})
        if last.get("revision") == revision and time.time() - last.get("time", 0) < RETRY_SECONDS:
            log("Same candidate recently attempted; waiting for retry cooldown.")
            return
        run = uuid.uuid4().hex[:16]
        state["last_attempt"] = {"revision": revision, "time": int(time.time())}
        atomic_json(self.state_file, state)
        image = self.build(revision, run)
        # Re-read deployment after long build/test; never overwrite a concurrent manual deployment.
        info, _, _ = self.observe(active)
        self.config(info, active["managed"])
        if active["managed"]:
            self.assert_managed_config(active)
        fingerprint = self.config_fingerprint()
        self.retain_image(active["image"])
        candidate = {"revision": revision, "image": image,
                     "volume": f"{self.project}_brain_update_{revision[:12]}_{run}", "managed": True}
        pending = {"run": run, "old": active, "candidate": candidate,
                   "backup": f"vault-{active['revision'][:12]}-{run}.tar.gz", "config_fingerprint": fingerprint}
        # Persist the transaction journal before stopping or touching the live service.
        state["pending"] = pending
        atomic_json(self.state_file, state)
        try:
            log("Candidate passed tests; entering offline backup and compatibility gate.")
            require(self.config_fingerprint() == fingerprint, "Local Compose configuration changed before shutdown.")
            self.compose("stop", SERVICE, managed=active["managed"], stage="Stop existing Brain service", timeout=120)
            self.require_no_writers(active["volume"])
            self.backup(pending)
            self.restore(pending)
            self.preflight(pending)
            self.require_no_writers(active["volume"])
            self.require_no_writers(candidate["volume"])
            old_info, _, _ = self.observe(active, require_health=False)
            require(old_info.get("State", {}).get("Status") == "exited",
                    "Original service changed unexpectedly during offline update.")
            require(self.config_fingerprint() == fingerprint, "Local Compose configuration changed before promotion.")
            log("Backup restored and isolated candidate healthy. Promoting exact candidate image.")
            self.deploy(candidate)
            state["active"], state["pending"] = candidate, None
            atomic_json(self.state_file, state)
        except BaseException:
            state["active"], state["pending"] = active, pending
            atomic_json(self.state_file, state)
            try:
                self.recover(state)
            except Exception:
                log("Automatic recovery did not complete; transaction journal retained. Run --apply again after resolving Docker/service availability.")
            raise
        log(f"Update complete at {revision}. Previous volume and verified backup retained.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--project-dir", required=True, help="Existing stock Compose directory")
    parser.add_argument("--state-dir", required=True, help="Private updater state directory outside checkout (0700)")
    parser.add_argument("--trusted-commit", help="Full deployed public main commit SHA, required on first run")
    parser.add_argument("--apply", action="store_true", help="Opt in to applying verified updates; default is dry run")
    args = parser.parse_args()
    # SIGTERM from systemd runs the same failure recovery path; SIGKILL/power loss
    # are detected via the durable pending journal on the next --apply.
    def terminate(_signal, _frame):
        raise UpdateError("Updater interrupted.")
    signal.signal(signal.SIGTERM, terminate)
    os.umask(0o077)
    try:
        updater = Updater(args.project_dir, args.state_dir)
        with locked_state(updater.state_dir):
            updater.execute(args.trusted_commit, args.apply)
        return 0
    except (UpdateError, OSError, KeyboardInterrupt) as exc:
        # Raw OSError may disclose local paths. UpdateError messages are curated.
        log(str(exc) if isinstance(exc, UpdateError) else "Updater could not complete.")
        return 1


if __name__ == "__main__":
    sys.exit(main())
