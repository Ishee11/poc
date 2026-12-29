#!/usr/bin/python3 -I
"""Root-owned, phase-limited release handler for the standalone Poker host. Python >=3.11."""
import base64
import binascii
import copy
import dataclasses
import email.utils
import datetime
import gzip
import io
import fcntl
import hashlib
import http.client
import json
import os
import pathlib
import select
import re
import shutil
import signal
import socket
import ssl
import subprocess
import sys
import tempfile
import tarfile
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
import zlib

REPO = "ghcr.io/ishee11/poc"
STATE = pathlib.Path("/var/lib/poker-releases")
CFG = pathlib.Path("/etc/poker-release/config.json")
OID = r"[0-9a-f]{40}"
DIGEST = r"sha256:[0-9a-f]{64}"
HASH = r"[0-9a-f]{64}"
# This transport is deliberately scoped to the small amd64 Poker dev image.
# Raising limits or permitting new compression/platform formats is a review.
STREAM_ARCHIVE_MAX = 128 * 1024**2
STREAM_EXPANDED_MAX = 512 * 1024**2
STREAM_JSON_MAX = 2 * 1024**2
STREAM_LAYERS_MAX = 32
STREAM_MEMBERS_MAX = STREAM_LAYERS_MAX + 8
STREAM_IDLE_TIMEOUT = 30
STREAM_READ_BUDGET = 180
STREAM_IMPORT_BUDGET = 90
STREAM_META_BUDGET = 120
STREAM_DISK_RESERVE = 2 * 1024**3
LOCAL_DOCKER = "unix:///var/run/docker.sock"
ARTIFACT_REPO_ID = 1202364841
ARTIFACT_WORKFLOW_ID = 263274788
ARTIFACT_WORKFLOW_PATH = ".github/workflows/deploy-dev.yml"
DECIMAL = r"[1-9][0-9]{0,18}"
OCI_INDEX = "application/vnd.oci.image.index.v1+json"
DOCKER_INDEX = "application/vnd.docker.distribution.manifest.list.v2+json"
IMAGE_MANIFESTS = frozenset({"application/vnd.oci.image.manifest.v1+json",
                             "application/vnd.docker.distribution.manifest.v2+json"})
IMAGE_CONFIGS = frozenset({"application/vnd.oci.image.config.v1+json",
                           "application/vnd.docker.container.image.v1+json"})
GZIP_LAYERS = frozenset({"application/vnd.oci.image.layer.v1.tar+gzip",
                         "application/vnd.docker.image.rootfs.diff.tar.gzip"})
RAW_LAYERS = frozenset({"application/vnd.oci.image.layer.v1.tar",
                        "application/vnd.docker.image.rootfs.diff.tar"})


class Refused(Exception):
    """Only use non-secret, constant messages here."""


def need(ok, reason):
    if not ok:
        raise Refused(reason)


@dataclasses.dataclass(frozen=True)
class Target:
    app: str
    db: str
    port: int
    networks: frozenset
    dbnet: str
    volume: str
    bind: tuple


TARGETS = {
    "dev": Target("poker-app-dev", "poker-db-dev", 18080, frozenset({"poker-dev_default"}),
                  "poker-dev_default", "poker-dev_postgres_data_dev", ("", "0.0.0.0")),
    "prod": Target("poker-berlin-prod", "poker-berlin-db", 18085,
                   frozenset({"poker-berlin-edge", "poker-berlin-private"}),
                   "poker-berlin-private", "poker-berlin-pg-live", ("127.0.0.1",)),
}


@dataclasses.dataclass(frozen=True)
class StreamSpec:
    manifest_digest: str
    run_id: int
    attempt: int
    artifact_id: int
    bundle_sha: str
    bundle_bytes: int


def valid_stream_spec(spec):
    need(isinstance(spec, StreamSpec) and isinstance(spec.manifest_digest,str) and
         isinstance(spec.bundle_sha,str) and re.fullmatch(DIGEST, spec.manifest_digest) and
         re.fullmatch(HASH, spec.bundle_sha), "invalid stream identity")
    need(all(type(v) is int and 0 < v < 10**19 for v in
             (spec.run_id, spec.attempt, spec.artifact_id, spec.bundle_bytes)) and
         spec.attempt <= 10000 and spec.bundle_bytes <= STREAM_ARCHIVE_MAX,
         "stream size or numeric identity outside limits")
    return spec


def artifact_name(spec, sha, tree):
    valid_stream_spec(spec)
    need(re.fullmatch(OID,sha) and re.fullmatch(OID,tree), "invalid artifact source identity")
    # Must be byte-for-byte identical to the trusted build job's tuple.
    identity = f"{spec.run_id} {spec.attempt} {sha} {tree} {spec.manifest_digest} {spec.bundle_sha} {spec.bundle_bytes}"
    return "poker-dev-v1-" + hashlib.sha256(identity.encode("ascii")).hexdigest()


def parse_command(role, command):
    need(role in TARGETS, "unsupported deployment role")
    # No shell, user-controlled paths, options, hostnames or registry names.
    need(isinstance(command,str) and len(command) <= 512, "invalid command length")
    parts = command.split(" ")
    if parts[0] == "deploy-stream":
        need(role == "dev" and len(parts) == 9, "stream command not allowed for this key")
        verb,sha,tree,manifest,run,attempt,artifact,bundle_sha,size = parts
        need(re.fullmatch(OID,sha) and re.fullmatch(OID,tree) and re.fullmatch(DIGEST,manifest) and
             re.fullmatch(HASH,bundle_sha) and all(re.fullmatch(DECIMAL,x) for x in (run,attempt,artifact,size)),
             "invalid stream arguments")
        return verb,sha,tree,valid_stream_spec(StreamSpec(manifest,int(run),int(attempt),int(artifact),bundle_sha,int(size)))
    need(len(parts) in (3, 4), "invalid command")
    verb, sha, tree, *rest = parts
    need(re.fullmatch(OID, sha) and re.fullmatch(OID, tree), "invalid source identity")
    # The installed dev key may only deploy using authenticated artifact
    # provenance, or revert its current receipt. Historical registry staging
    # remains an internal code path for compatibility tests/operator rollback
    # of the handler itself, never a remote bypass of the new dev proof.
    need(not rest and ((role, verb) == ("prod", "promote") or verb == "revert"),
         "command not allowed for this key")
    return verb, sha, tree, rest[0] if rest else None


def write_json(path, value):
    tmp = path.with_suffix(".tmp")
    with tmp.open("w") as f:
        json.dump(value, f)
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, path)
    fd = os.open(path.parent, os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def read(path):
    return json.loads(path.read_text())


def digest(path):
    with path.open("rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


def docker(*args, **kwargs):
    # Never stream inspect, logs, database contents, registry auth or environment to Actions.
    return subprocess.run(["/usr/bin/docker", *args], stderr=subprocess.DEVNULL, check=True,
                          env={"PATH":"/usr/bin:/bin", "HOME":"/root", "LANG":"C"},
                          **kwargs)


def inspect(kind, name):
    return json.loads(docker(kind, "inspect", name, stdout=subprocess.PIPE).stdout)[0]


def maybe(name):
    try:
        return inspect("container", name)
    except subprocess.CalledProcessError:
        # Distinguish an unavailable daemon from a missing container when used by rollback.
        docker("version", "--format", "{{.Server.Version}}", stdout=subprocess.DEVNULL)
        return None


class UnixConnection(http.client.HTTPConnection):
    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.settimeout(self.timeout)
        self.sock.connect("/var/run/docker.sock")


def api(path, payload):
    h = UnixConnection("localhost", timeout=45)
    try:
        h.request("POST", path, json.dumps(payload), {"Content-Type": "application/json"})
        r = h.getresponse()
        data = r.read()
        need(r.status in (200, 201, 204), "Docker API refused change")
        return json.loads(data) if data else None
    finally:
        h.close()


def netnames(c):
    return set(c["NetworkSettings"]["Networks"])


def validate(t, app, db):
    need(app["Name"] == "/" + t.app and db["Name"] == "/" + t.db, "unexpected container")
    need(app["State"]["Running"] and db["State"]["Running"], "app or database stopped")
    need(not app["Mounts"] and not app["HostConfig"].get("AutoRemove"), "unexpected app mounts/lifetime")
    need(not (app["Config"].get("Labels") or {}).get("com.docker.compose.project"), "app no longer standalone")
    need(netnames(app) == t.networks and netnames(db) == {t.dbnet}, "unexpected network")
    binds = app["HostConfig"]["PortBindings"]
    need(set(binds) == {"8080/tcp"} and len(binds["8080/tcp"]) == 1, "unexpected published ports")
    b = binds["8080/tcp"][0]
    need(b.get("HostIp") in t.bind and b["HostPort"] == str(t.port), "unexpected bind address")
    need(any(m["Type"] == "volume" and m["Name"] == t.volume and
             m["Destination"] == "/var/lib/postgresql/data" for m in db["Mounts"]), "unexpected database volume")


def policy(c):
    p = c["HostConfig"]["RestartPolicy"]
    n = p["Name"] or "no"
    return f"on-failure:{p['MaximumRetryCount']}" if n == "on-failure" and p["MaximumRetryCount"] else n


def create_config(app, ref, token):
    cfg = copy.deepcopy(app["Config"])
    cfg["Image"] = ref
    cfg["Labels"] = {**(cfg.get("Labels") or {}), "io.poker.release.transaction": token}
    hc = copy.deepcopy(app["HostConfig"])
    cfg["HostConfig"] = hc
    eps = app["NetworkSettings"]["Networks"]
    main = next((k for k, v in eps.items()
                 if k == hc["NetworkMode"] or v.get("NetworkID") == hc["NetworkMode"]), None)
    need(main is not None, "unable to identify primary network")
    clean = {k: {f: e[f] for f in ("IPAMConfig","Links","Aliases","DriverOpts","GwPriority")
                 if e.get(f) is not None} for k, e in eps.items()}
    cfg["NetworkingConfig"] = {"EndpointsConfig": {main: clean.pop(main)}}
    return cfg, clean


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def probe(url, require_features, deadline=None):
    if deadline is None:
        deadline = time.monotonic() + 16
    o = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect)
    def get(path):
        remaining = deadline - time.monotonic()
        need(remaining > 0, "HTTP probe deadline")
        with o.open(url + path, timeout=min(4,remaining)) as r:
            need(r.status == 200, "HTTP probe failed")
            body = r.read(4 * 1024 * 1024 + 1)
            need(len(body) <= 4 * 1024 * 1024, "HTTP probe response too large")
            return body
    get("/health")
    index = get("/")
    if require_features:
        c = json.loads(get("/auth/config"))
        need(c.get("offline_first_version") == 1 and c.get("offline_timestamp_version") == 1
             and b'name="poker-local-first-session-writes" content="true"' in index, "offline capabilities missing")
    return [hashlib.sha256(index).hexdigest(), hashlib.sha256(get("/sw.js")).hexdigest()]


def wait_ready(t, old_id, assets, public, features):
    deadline = time.monotonic()+80
    while time.monotonic() < deadline:
        try:
            a = inspect("container", t.app)
            if (a["Id"] == old_id and a["State"].get("Health", {}).get("Status") == "healthy"
                    and probe(f"http://127.0.0.1:{t.port}", features, deadline) == assets
                    and (not public or probe(public, features, deadline) == assets)):
                return
        except (OSError, ValueError, Refused, subprocess.CalledProcessError):
            pass
        time.sleep(min(2, max(0,deadline-time.monotonic())))
    raise Refused("container health, offline capabilities, or served assets failed verification")


def database_ready(t):
    # Only schema metadata; never retrieve accounts, sessions, operations or balances.
    result = docker("exec",t.db,"sh","-ec",
                    """exec psql -XAt -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "${POSTGRES_DB:-$POSTGRES_USER}" -c "$1" """,
                    "sh", "SELECT to_regclass('public.sessions') IS NOT NULL AND "
                    "to_regclass('public.operations') IS NOT NULL", stdout=subprocess.PIPE)
    need(result.stdout.strip() == b"t", "database or expected schema not available")


def private_dump(t, directory,deadline=None):
    def bounded():
        return {"timeout":time_remaining(deadline)} if deadline is not None else {}
    p = directory / "db.dump"
    # Capacity gate before writing. pg_database_size is deliberately conservative.
    size = int(docker("exec", t.db, "sh", "-ec",
                      """exec psql -XAt -U "$POSTGRES_USER" -d "${POSTGRES_DB:-$POSTGRES_USER}" -c 'SELECT pg_database_size(current_database())'""",
                      stdout=subprocess.PIPE,**bounded()).stdout)
    need(shutil.disk_usage(directory).free > size + 2 * 1024**3, "insufficient disk headroom; nothing pruned")
    with p.open("xb") as f:
        docker("exec", t.db, "sh", "-ec", 'exec pg_dump -Fc -U "$POSTGRES_USER" -d "${POSTGRES_DB:-$POSTGRES_USER}"',
               stdout=f,**bounded())
        f.flush()
        os.fsync(f.fileno())
    with p.open("rb") as f:
        toc = docker("exec", "-i", t.db, "pg_restore", "--list", stdin=f, stdout=subprocess.PIPE,**bounded()).stdout
        need(all(b"TABLE DATA public " + table + b" " in toc for table in (b"sessions", b"operations")),
             "backup is missing expected ledger tables")
    # TOC alone is not data validation: traverse and decompress the full custom dump.
    with p.open("rb") as f:
        docker("exec", "-i", t.db, "pg_restore", "--file=/dev/null", stdin=f, stdout=subprocess.DEVNULL,**bounded())
    write_json(directory / "backup.json", {"sha256": digest(p), "bytes": p.stat().st_size})


def verify_image(ref, tree, schema, sha=None):
    image = inspect("image", ref)
    labels = image["Config"].get("Labels") or {}
    need(ref in (image.get("RepoDigests") or []) and re.fullmatch(DIGEST, image["Id"]) and
         image["Architecture"] == "amd64" and image["Os"] == "linux", "registry digest or platform mismatch")
    need(labels.get("io.poker.tree") == tree and labels.get("io.poker.schema") in schema,
         "unexpected source tree or migrations not reviewed for rollback compatibility")
    revision = labels.get("org.opencontainers.image.revision", "")
    need(re.fullmatch(OID, revision) and (sha is None or revision == sha), "image source SHA mismatch")
    assets = [labels.get("io.poker.index", ""), labels.get("io.poker.sw", "")]
    need(all(re.fullmatch(HASH, h) for h in assets), "image lacks asset fingerprints")
    return image["Id"], assets, labels["io.poker.schema"]


def ensure_candidate(ref, tree, schema, sha=None):
    """Reuse only an exact, locally verified immutable ref; otherwise pull at most twice."""
    need(re.fullmatch(re.escape(REPO)+"@"+DIGEST, ref), "invalid candidate image reference")
    try:
        return verify_image(ref, tree, schema, sha)
    except subprocess.CalledProcessError:
        pass
    # Pulls are allowed only before the DB backup and app switch. An interrupted
    # client may leave the exact image available; re-inspect rather than guessing.
    for attempt in range(2):
        try:
            # This package is public. Isolate the CLI config only for this pull.
            # Docker discovers native credential helpers when its auth map is
            # empty; an explicitly anonymous GHCR entry disables that fallback.
            with tempfile.TemporaryDirectory(prefix="poker-registry-") as config:
                path = pathlib.Path(config)/"config.json"
                with os.fdopen(os.open(path, os.O_WRONLY|os.O_CREAT|os.O_EXCL, 0o600), "w") as f:
                    json.dump({"auths":{"ghcr.io":{}}}, f)
                docker("--config", config, "--host", "unix:///var/run/docker.sock", "pull", ref,
                       stdout=subprocess.DEVNULL, timeout=110)
        except (subprocess.CalledProcessError, subprocess.TimeoutExpired):
            pass
        try:
            return verify_image(ref, tree, schema, sha)
        except subprocess.CalledProcessError:
            if attempt == 0:
                time.sleep(2)
    raise Refused("candidate image unavailable after bounded pull attempts; nothing switched")


def save_status(d, name):
    s = read(d/"transaction.json")
    s["status"] = name
    write_json(d/"transaction.json", s)


def revert(t, d, cfg):
    # Finish a bounded recovery sequence under lock even if the SSH client sends a
    # second TERM/HUP. SIGKILL/power loss is recovered from the on-disk intent.
    mask = signal.pthread_sigmask(signal.SIG_BLOCK, {signal.SIGHUP, signal.SIGTERM})
    try:
        _revert(t, d, cfg)
    finally:
        signal.pthread_sigmask(signal.SIG_SETMASK, mask)


def _revert(t, d, cfg):
    s = read(d/"transaction.json")
    cur, old = maybe(t.app), maybe(s["rollback"])
    if cur is None or cur["Id"] != s["old"]:
        need(old is not None and old["Id"] == s["old"], "original container missing; preserve state for operator")
        if cur:
            need((cur["Config"].get("Labels") or {}).get("io.poker.release.transaction") == d.name
                 and cur["Image"] == s["image"], "name now belongs to another release; refusing rollback")
            docker("rm", "-f", cur["Id"], stdout=subprocess.DEVNULL)
        docker("rename", s["old"], t.app)
    docker("update", "--restart="+s["policy"], s["old"], stdout=subprocess.DEVNULL)
    if not inspect("container", s["old"])["State"]["Running"]:
        docker("start", s["old"], stdout=subprocess.DEVNULL)
    same_db = inspect("container", t.db)
    validate(t, inspect("container", t.app), same_db)
    need(same_db["Id"] == s["db"], "database container changed during rollback")
    wait_ready(t, s["old"], s["previous_assets"], cfg["public"] if t == TARGETS["prod"] else None, False)
    database_ready(t)
    save_status(d, "reverted")


def select_dev_verified(root, tree):
    pointer = root/"dev-current.json"
    need(pointer.exists(), "dev has no verified release")
    d = root/read(pointer)["directory"]
    s = read(d/"transaction.json")
    need(s["phase"] == "dev" and s["status"] == "verified" and s["tree"] == tree,
         "master tree does not match verified dev release")
    # The artifact path is explicitly authorized for dev only. Keep the
    # production registry reference/RepoDigest contract unchanged; a future
    # production import must have its own reviewed approval and checks.
    need(s.get("transport") != "artifact", "artifact-staged dev is not approved for production promotion")
    t = TARGETS["dev"]
    a, db = inspect("container", t.app), inspect("container", t.db)
    validate(t, a, db)
    need(a["Id"] == s["new"] and a["Image"] == s["image"] and db["Id"] == s["db"]
         and a["Config"]["Image"] == s["ref"], "live dev drifted from receipt")
    wait_ready(t, a["Id"], s["assets"], None, True)
    database_ready(t)
    return s


GITHUB_API = "https://api.github.com/repos/Ishee11/poc"


SOURCE_ATTEMPTS = 3
SOURCE_TIMEOUT = 18
SOURCE_CALL_BUDGET = 60
SOURCE_CHAIN_BUDGET = 180
MAX_RETRY_AFTER = 10
SOURCE_ASSET_MAX = 3*1024*1024
# Preserve the previous decoded-file cap, plus bounded base64/JSON overhead.
SOURCE_BLOB_RESPONSE_MAX = 5*1024*1024


def retry_after(value):
    """Seconds to wait, including HTTP-date; invalid/missing headers use normal backoff."""
    if value is None:
        return None
    try:
        return max(0, int(value))
    except (ValueError, TypeError):
        try:
            return max(0, email.utils.parsedate_to_datetime(value).timestamp() - time.time())
        except (ValueError, TypeError, OverflowError, AttributeError):
            return None


def transient_network(error):
    # A certificate or other TLS authentication error is not transient.
    reason = error.reason if isinstance(error, urllib.error.URLError) else error
    return isinstance(reason, OSError) and not isinstance(reason, ssl.SSLError)


def get_official(url, maximum=3*1024*1024, deadline=None):
    # Fixed destinations only; no token, no arbitrary origin, no redirect, TLS
    # verification, bounded retries/response size. All output is intentionally static.
    parsed = urllib.parse.urlsplit(url)
    allowed = parsed.netloc == "api.github.com" and parsed.path.startswith("/repos/Ishee11/poc/")
    need(parsed.scheme == "https" and allowed and not parsed.fragment, "invalid source verification origin")
    end = min(deadline if deadline is not None else float("inf"), time.monotonic()+SOURCE_CALL_BUDGET)
    for attempt in range(SOURCE_ATTEMPTS):
        left = end-time.monotonic()
        need(left > 0, "source verification retry budget exhausted; no deployment permitted")
        attempt_end = time.monotonic()+min(SOURCE_TIMEOUT,left)
        delay = 2**attempt
        try:
            req = urllib.request.Request(url, headers={"User-Agent":"poker-cd-source-verifier/1",
                                                      "Accept":"application/vnd.github+json"})
            with urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect).open(
                    req, timeout=min(SOURCE_TIMEOUT,left)) as resp:
                need(resp.status == 200, "source verification response invalid")
                chunks = bytearray()
                while len(chunks) <= maximum:
                    if time.monotonic() >= attempt_end:
                        raise TimeoutError("source body deadline")
                    chunk = resp.read1(min(65536, maximum+1-len(chunks)))
                    if not chunk:
                        break
                    chunks.extend(chunk)
                need(len(chunks) <= maximum, "source verification response invalid")
                if time.monotonic() >= attempt_end:
                    raise TimeoutError("source body deadline")
                return bytes(chunks)
        except urllib.error.HTTPError as error:
            status = error.code
            wait = retry_after(error.headers.get("Retry-After") if error.headers else None)
            error.close()
            # Forbidden/unauthorized, missing resources and redirects fail closed.
            need(status == 429 or 500 <= status <= 599,
                 f"source HTTP status {status} refused; no deployment permitted")
            if wait is not None:
                need(wait <= MAX_RETRY_AFTER, "source retry-after exceeds verification budget; no deployment permitted")
                delay = max(delay, wait)
        except (OSError, ValueError) as error:
            need(transient_network(error), "source verification transport refused; no deployment permitted")
        if attempt+1 == SOURCE_ATTEMPTS or time.monotonic()+delay >= end:
            break
        time.sleep(delay)
    raise Refused("source verification unavailable after bounded retries; no deployment permitted")


def current_head(phase, sha, tree, deadline=None):
    branch = "dev" if phase == "dev" else "master"
    data = json.loads(get_official(GITHUB_API+"/branches/"+branch, deadline=deadline))
    need(data["name"] == branch and data["commit"]["sha"] == sha and
         data["commit"]["commit"]["tree"]["sha"] == tree, "host rejected obsolete branch/commit/tree")
    return branch


def verify_source_blob(entry, want, deadline):
    # Resolve only the immutable blob named by the trusted commit's tree.
    oid, size = entry.get("sha"), entry.get("size")
    need(entry.get("type") == "blob" and isinstance(oid, str) and re.fullmatch(OID, oid) and
         type(size) is int and 0 <= size <= SOURCE_ASSET_MAX, "source asset tree entry invalid")
    body = get_official(GITHUB_API+"/git/blobs/"+oid, maximum=SOURCE_BLOB_RESPONSE_MAX, deadline=deadline)
    try:
        blob = json.loads(body)
    except ValueError:
        raise Refused("source blob response invalid") from None
    need(isinstance(blob, dict) and blob.get("sha") == oid and blob.get("encoding") == "base64" and
         blob.get("truncated", False) is False and type(blob.get("size")) is int and blob.get("size") == size and
         isinstance(blob.get("content"), str), "source blob response invalid")
    # GitHub wraps base64 with line breaks; strip only LF and CRLF, never other
    # whitespace, invalid alphabet, or noncanonical padding. Check length both
    # before and after decoding to reject truncated/oversized content.
    encoded = blob["content"].replace("\r\n", "\n").replace("\n", "")
    need(len(encoded) == 4*((size+2)//3), "source blob encoded length mismatch")
    try:
        content = base64.b64decode(encoded, validate=True)
    except (ValueError, binascii.Error):
        raise Refused("source blob encoding invalid") from None
    need(len(content) == size and base64.b64encode(content).decode("ascii") == encoded,
         "source blob length or encoding mismatch")
    git_oid = hashlib.sha1(f"blob {len(content)}\0".encode()+content).hexdigest()  # Git object ID, not a credential.
    actual = hashlib.sha256(content).hexdigest()
    need(git_oid == oid and (want is None or actual == want),
         "image assets disagree with official commit")
    return actual


def source_proof(phase, sha, tree, image_assets, approved, deadline=None):
    deadline = min(deadline if deadline is not None else float("inf"), time.monotonic()+SOURCE_CHAIN_BUDGET)
    branch = current_head(phase, sha, tree, deadline)
    tree_doc = json.loads(get_official(GITHUB_API+"/git/trees/"+tree+"?recursive=1", deadline=deadline))
    paths = {i["path"]:i for i in tree_doc["tree"]}
    expected = paths.get("internal/infra/postgres/migrations", {})
    need(tree_doc["sha"] == tree and not tree_doc["truncated"] and expected.get("type") == "tree"
         and expected.get("sha") in approved, "actual migration tree was not approved")
    # For dev streaming, obtain the source's own asset hashes BEFORE receiving
    # any candidate bytes. Legacy digest pulls retain their original comparison.
    need(image_assets is None or len(image_assets) == 2, "image asset fingerprints missing")
    source_assets = [verify_source_blob(paths.get(path, {}), want, deadline)
                     for path,want in zip(("web/index.html","web/sw.js"),
                                         [None,None] if image_assets is None else image_assets)]
    q = urllib.parse.urlencode({"branch":branch, "head_sha":sha, "event":"push", "per_page":5})
    runs = json.loads(get_official(GITHUB_API+"/actions/workflows/ci.yml/runs?"+q, deadline=deadline))["workflow_runs"]
    runs = [i for i in runs if i["event"] == "push" and i["head_sha"] == sha and i["head_branch"] == branch
            and i["head_repository"]["full_name"].lower() == "ishee11/poc"]
    need(bool(runs), "no trusted push CI run")
    run = max(runs,key=lambda i:i["id"])
    need(run["status"]=="completed" and run["conclusion"]=="success", "push CI not green")
    jobs = json.loads(get_official(GITHUB_API+f"/actions/runs/{int(run['id'])}/jobs?filter=latest&per_page=100", deadline=deadline))["jobs"]
    need({"lint","test","web-check","release-contract"} <=
         {job["name"] for job in jobs if job.get("conclusion")=="success"}, "required CI jobs did not pass")
    return (expected["sha"], source_assets) if image_assets is None else expected["sha"]


def strict_json(raw):
    def unique(pairs):
        doc = {}
        for k,v in pairs:
            need(k not in doc, "duplicate JSON key")
            doc[k] = v
        return doc
    def no_constant(_):
        raise Refused("non-finite JSON value")
    try:
        doc = json.loads(raw, object_pairs_hook=unique, parse_constant=no_constant)
    except (ValueError, UnicodeError, RecursionError):
        raise Refused("invalid JSON document") from None
    need(isinstance(doc,dict), "JSON object required")
    return doc


def positive_int(value, maximum=10**19-1):
    return type(value) is int and 0 < value <= maximum


def time_remaining(deadline):
    left = deadline-time.monotonic()
    need(left > 0, "stream preflight deadline exhausted; nothing switched")
    return left


def official_repo(doc):
    return isinstance(doc,dict) and doc.get("id") == ARTIFACT_REPO_ID and \
        isinstance(doc.get("full_name"),str) and doc["full_name"].lower() == "ishee11/poc"


def authorized_artifact_run(run,spec,sha):
    return (run.get("id") == spec.run_id and run.get("run_attempt") == spec.attempt and
            run.get("workflow_id") == ARTIFACT_WORKFLOW_ID and run.get("path") == ARTIFACT_WORKFLOW_PATH and
            run.get("head_sha") == sha and run.get("head_branch") == "dev" and
            run.get("event") in ("push","workflow_dispatch") and run.get("status") == "in_progress" and
            run.get("conclusion") is None and official_repo(run.get("repository")) and
            official_repo(run.get("head_repository")))


def current_artifact_run(spec,sha,deadline):
    valid_stream_spec(spec)
    run = strict_json(get_official(GITHUB_API+f"/actions/runs/{spec.run_id}",deadline=deadline))
    need(authorized_artifact_run(run,spec,sha), "artifact deployment run is obsolete or no longer active")


def artifact_proof(spec, sha, tree, deadline):
    """Independently trust the public GitHub build, not the SSH caller's hash."""
    valid_stream_spec(spec)
    expected_name = artifact_name(spec,sha,tree)
    deadline = min(deadline,time.monotonic()+STREAM_META_BUDGET)
    def fetch(path):
        return strict_json(get_official(GITHUB_API+path,deadline=deadline))
    run_path = f"/actions/runs/{spec.run_id}"
    # The current run and its numbered attempt are different API resources.
    # Checking both prevents a replay of an old artifact after a partial rerun.
    need(authorized_artifact_run(fetch(run_path),spec,sha), "artifact is not from the current authorized dev workflow run")
    attempt_path = f"{run_path}/attempts/{spec.attempt}"
    need(authorized_artifact_run(fetch(attempt_path),spec,sha), "artifact workflow attempt identity mismatch")
    jobs = fetch(attempt_path+"/jobs?per_page=100")
    rows = jobs.get("jobs")
    need(isinstance(rows,list) and type(jobs.get("total_count")) is int and
         jobs["total_count"] == len(rows) and len(rows) <= 100, "incomplete artifact workflow job evidence")
    def require_job(name,status,conclusion):
        matched = [j for j in rows if isinstance(j,dict) and j.get("name") == name]
        need(len(matched)==1, "required artifact workflow job missing or ambiguous")
        j = matched[0]
        need(j.get("run_id") == spec.run_id and j.get("run_attempt") == spec.attempt and
             j.get("head_sha") == sha and j.get("head_branch") == "dev" and
             j.get("status") == status and j.get("conclusion") == conclusion and
             isinstance(j.get("labels"),list) and "ubuntu-latest" in j["labels"] and "self-hosted" not in j["labels"],
             "artifact workflow job not authorized or successful")
        return j
    require_job("gate / gate","completed","success")
    build = require_job("build-dev","completed","success")
    require_job("apply","in_progress",None)
    artifact = fetch(f"/actions/artifacts/{spec.artifact_id}")
    def matches_artifact(a):
        parent = a.get("workflow_run") if isinstance(a,dict) else None
        # API size/digest refer to the Actions ZIP, not the raw extracted tar.
        # The immutable name commits to the raw tar size/hash instead; ZIP
        # metadata is still required, bounded and consistent across endpoints.
        return (isinstance(parent,dict) and a.get("id") == spec.artifact_id and
                a.get("name") == expected_name and a.get("expired") is False and
                positive_int(a.get("size_in_bytes"),spec.bundle_bytes+1024**2) and
                isinstance(a.get("digest"),str) and re.fullmatch(DIGEST,a["digest"]) and
                parent.get("id") == spec.run_id and parent.get("repository_id") == ARTIFACT_REPO_ID and
                parent.get("head_repository_id") == ARTIFACT_REPO_ID and parent.get("head_branch") == "dev" and
                parent.get("head_sha") == sha)
    need(matches_artifact(artifact), "artifact identity, size, hash or run binding mismatch")
    def timestamp(value):
        try:
            ts = datetime.datetime.fromisoformat(value.replace("Z","+00:00"))
            need(ts.tzinfo is not None, "artifact timestamp has no timezone")
            return ts
        except (AttributeError,ValueError,TypeError):
            raise Refused("artifact timestamp invalid") from None
    born = timestamp(artifact.get("created_at"))
    expires = timestamp(artifact.get("expires_at"))
    need(timestamp(build.get("started_at")) <= born <= timestamp(build.get("completed_at")),
         "artifact was not created during this successful build attempt")
    need(born < expires and expires > datetime.datetime.now(datetime.timezone.utc), "artifact has expired")
    listed = fetch(run_path+"/artifacts?per_page=100")
    items = listed.get("artifacts")
    need(isinstance(items,list) and type(listed.get("total_count")) is int and
         listed["total_count"] == len(items) and len(items) <= 100, "incomplete artifact listing")
    matches = [a for a in items if isinstance(a,dict) and
               (a.get("name") == expected_name or a.get("id") == spec.artifact_id)]
    need(len(matches)==1 and matches_artifact(matches[0]) and
         all(matches[0].get(k)==artifact.get(k) for k in ("digest","size_in_bytes","created_at","expires_at")),
         "immutable artifact listing disagrees with official artifact identity")
    return {"artifact_id":spec.artifact_id,"run_id":spec.run_id,"attempt":spec.attempt,
            "bundle_sha":spec.bundle_sha,"bundle_bytes":spec.bundle_bytes,
            "archive_digest":artifact["digest"],"archive_bytes":artifact["size_in_bytes"]}


def receive_bundle(spec, path, deadline, fd=0):
    """Exact bounded stdin to a private, caller-generated path. Never unpack."""
    valid_stream_spec(spec)
    deadline = min(deadline,time.monotonic()+STREAM_READ_BUDGET)
    left = spec.bundle_bytes
    h = hashlib.sha256()
    def chunk(n):
        wait = min(time_remaining(deadline),STREAM_IDLE_TIMEOUT)
        ready,_,_ = select.select([fd],[],[],wait)
        need(bool(ready), "stream input timed out; nothing switched")
        time_remaining(deadline)
        return os.read(fd,n)
    created = False
    try:
        with path.open("xb") as f:
            created = True
            while left:
                data = chunk(min(1024**2,left))
                need(bool(data), "truncated stream input")
                f.write(data); h.update(data); left -= len(data)
            need(not chunk(1), "extra bytes after stream input")
            need(h.hexdigest() == spec.bundle_sha, "stream payload hash mismatch")
            f.flush(); os.fsync(f.fileno())
    except BaseException:
        # path was allocated in the handler's own private temp directory. The
        # caller's context manager also removes its conversion files on error.
        if created and path.exists(): path.unlink()
        raise


def stream_capacity(root, spec,deadline):
    """Space for incoming tar, verified layers, canonical tar + daemon + backup."""
    result = docker("--host",LOCAL_DOCKER,"info","--format","{{.DockerRootDir}}",
                    stdout=subprocess.PIPE,stdin=subprocess.DEVNULL,timeout=min(10,time_remaining(deadline))).stdout.decode("utf-8").strip()
    storage = pathlib.Path(result)
    need(storage.is_absolute() and storage.is_dir(), "unable to determine local Docker storage")
    tmp_need = spec.bundle_bytes + 2*STREAM_EXPANDED_MAX + 32*1024**2
    daemon_need = STREAM_EXPANDED_MAX + 32*1024**2
    if os.stat(root).st_dev == os.stat(storage).st_dev:
        need(shutil.disk_usage(root).free > tmp_need+daemon_need+STREAM_DISK_RESERVE,
             "insufficient shared stream storage headroom; nothing pruned")
    else:
        need(shutil.disk_usage(root).free > tmp_need+STREAM_DISK_RESERVE and
             shutil.disk_usage(storage).free > daemon_need+STREAM_DISK_RESERVE,
             "insufficient stream or Docker storage headroom; nothing pruned")


@dataclasses.dataclass(frozen=True)
class PreparedStreamImage:
    config_id: str
    diff_ids: tuple
    schema: str
    assets: tuple
    archive: pathlib.Path
    tag: str
    sha: str
    tree: str


def prepare_stream_image(bundle, directory, spec, sha, tree, source_schema, source_assets, deadline):
    """Verify exact OCI evidence, create our own safe single-image Docker tar."""
    valid_stream_spec(spec)
    need(bundle.stat().st_size == spec.bundle_bytes and len(source_assets)==2,
         "stream size or source proof mismatch")
    h = hashlib.sha256()
    with bundle.open("rb") as f:
        while data := f.read(1024**2):
            time_remaining(deadline); h.update(data)
    need(h.hexdigest()==spec.bundle_sha,"stream bundle hash changed before validation")
    used = set()
    members = {}
    cursor = 0
    try:
        # r: deliberately does not accept a compressed *outer* archive.
        with tarfile.open(bundle,mode="r:") as outer:
            for m in outer:
                time_remaining(deadline)
                need(len(members)<STREAM_MEMBERS_MAX and m.name not in members,
                     "too many or duplicate OCI archive members")
                # Reject extended metadata/longname/sparse tricks, not merely
                # normalized paths. The trusted producer emits canonical names.
                need(not m.pax_headers and not outer.pax_headers and m.sparse is None and
                     m.offset == cursor and m.offset_data == m.offset+512 and m.size >= 0,
                     "unexpected OCI tar metadata")
                cursor = m.offset_data + ((m.size+511)//512)*512
                need(cursor <= spec.bundle_bytes, "OCI tar entry extends past input")
                if m.isdir():
                    need(m.name in ("blobs","blobs/sha256") and m.size==0,
                         "unexpected OCI directory")
                else:
                    need(m.type in (tarfile.REGTYPE,tarfile.AREGTYPE) and
                         (m.name in ("oci-layout","index.json") or re.fullmatch(r"blobs/sha256/"+HASH,m.name)) and
                         positive_int(m.size,STREAM_ARCHIVE_MAX), "unexpected OCI archive entry")
                members[m.name] = m
            # tarfile stops at a zero header; refuse hidden trailing payloads.
            need(spec.bundle_bytes >= cursor+1024, "truncated OCI tar terminator")
            with bundle.open("rb") as tail:
                tail.seek(cursor)
                while data := tail.read(1024**2):
                    time_remaining(deadline)
                    need(not any(data), "unexpected bytes after OCI tar terminator")

            def member(name):
                m = members.get(name)
                need(m is not None and m.type in (tarfile.REGTYPE,tarfile.AREGTYPE), "required OCI blob missing")
                return m
            def read_small(name):
                m = member(name)
                need(m.size <= STREAM_JSON_MAX, "OCI JSON exceeds limit")
                with outer.extractfile(m) as f:
                    data = f.read(STREAM_JSON_MAX+1)
                need(len(data)==m.size, "truncated OCI metadata")
                return data
            def descriptor(desc, allowed, platform=False):
                need(isinstance(desc,dict) and isinstance(desc.get("digest"),str) and
                     re.fullmatch(DIGEST,desc["digest"]) and positive_int(desc.get("size"),STREAM_ARCHIVE_MAX) and
                     isinstance(desc.get("mediaType"),str) and desc["mediaType"] in allowed and not any(k in desc for k in ("urls","data","artifactType")),
                     "invalid or unsupported OCI descriptor")
                if platform:
                    p = desc.get("platform")
                    need(isinstance(p,dict) and p.get("architecture")=="amd64" and
                         p.get("os")=="linux" and p.get("variant") in (None,"") and
                         not p.get("os.version") and not p.get("os.features"), "unsupported OCI platform")
                elif "platform" in desc:
                    raise Refused("unexpected OCI blob platform")
                name = "blobs/sha256/"+desc["digest"].split(":",1)[1]
                m = member(name)
                need(m.size == desc["size"], "OCI descriptor size mismatch")
                h = hashlib.sha256(); count = 0
                with outer.extractfile(m) as f:
                    while data := f.read(1024**2):
                        time_remaining(deadline)
                        count += len(data); h.update(data)
                need(count==m.size and "sha256:"+h.hexdigest()==desc["digest"], "OCI blob digest mismatch")
                used.add(name)
                return name
            def document(desc, allowed, platform=False):
                name = descriptor(desc,allowed,platform)
                return strict_json(read_small(name))
            def single(doc, media):
                need(doc.get("schemaVersion")==2 and type(doc["schemaVersion"]) is int and
                     doc.get("mediaType",media)==media and "artifactType" not in doc and "subject" not in doc and
                     isinstance(doc.get("manifests"),list) and len(doc["manifests"])==1,
                     "OCI index must contain exactly one verified image")
                return doc["manifests"][0]
            need(strict_json(read_small("oci-layout"))=={"imageLayoutVersion":"1.0.0"}, "unsupported OCI layout")
            root_desc = single(strict_json(read_small("index.json")),OCI_INDEX)
            need(isinstance(root_desc,dict) and root_desc.get("digest")==spec.manifest_digest,
                 "OCI root manifest differs from the immutable registry digest")
            root_doc = document(root_desc,IMAGE_MANIFESTS|{OCI_INDEX,DOCKER_INDEX},True)
            manifest_type = root_desc["mediaType"]
            if manifest_type in (OCI_INDEX,DOCKER_INDEX):
                child = single(root_doc,manifest_type)
                root_doc = document(child,IMAGE_MANIFESTS,True)
                manifest_type = child["mediaType"]
            need(root_doc.get("schemaVersion")==2 and type(root_doc["schemaVersion"]) is int and
                 root_doc.get("mediaType",manifest_type)==manifest_type and
                 "artifactType" not in root_doc and "subject" not in root_doc,
                 "unsupported OCI image manifest")
            layers = root_doc.get("layers")
            need(isinstance(layers,list) and 0 < len(layers) <= STREAM_LAYERS_MAX,
                 "unsupported OCI layer count")
            config_desc = root_doc.get("config")
            config_name = descriptor(config_desc,IMAGE_CONFIGS)
            config_bytes = read_small(config_name)
            config = strict_json(config_bytes)
            rootfs,details = config.get("rootfs"),config.get("config")
            need(config.get("architecture")=="amd64" and config.get("os")=="linux" and
                 isinstance(rootfs,dict) and rootfs.get("type")=="layers" and isinstance(details,dict),
                 "OCI config identity or platform mismatch")
            diff_ids = rootfs.get("diff_ids")
            need(isinstance(diff_ids,list) and len(diff_ids)==len(layers) and
                 all(isinstance(d,str) and re.fullmatch(DIGEST,d) for d in diff_ids), "invalid OCI diffIDs")
            labels = details.get("Labels")
            need(isinstance(labels,dict) and labels.get("org.opencontainers.image.revision")==sha and
                 labels.get("io.poker.tree")==tree and labels.get("io.poker.schema")==source_schema and
                 [labels.get("io.poker.index"),labels.get("io.poker.sw")]==list(source_assets),
                 "OCI image labels differ from independently verified source")
            layer_files = []
            layer_names_seen = set()
            expanded = 0
            for i,(desc,want) in enumerate(zip(layers,diff_ids)):
                name = descriptor(desc,GZIP_LAYERS|RAW_LAYERS)
                need(name not in layer_names_seen,"duplicate OCI layer descriptor")
                layer_names_seen.add(name)
                out = directory/f"layer-{i:03d}.tar"
                h = hashlib.sha256()
                with outer.extractfile(member(name)) as raw, out.open("xb") as f:
                    source = gzip.GzipFile(fileobj=raw) if desc["mediaType"] in GZIP_LAYERS else raw
                    try:
                        while data := source.read(min(1024**2,STREAM_EXPANDED_MAX+1-expanded)):
                            time_remaining(deadline)
                            expanded += len(data)
                            need(expanded<=STREAM_EXPANDED_MAX, "OCI expanded layer bytes exceed limit")
                            h.update(data); f.write(data)
                    finally:
                        if source is not raw: source.close()
                need(out.stat().st_size > 0 and "sha256:"+h.hexdigest()==want, "OCI uncompressed layer diffID mismatch")
                layer_files.append(out)
            need({name for name in members if name.startswith("blobs/sha256/")}==used,
                 "unexpected unreferenced OCI blob")
    except (tarfile.TarError, OSError, EOFError, ValueError, RecursionError, zlib.error):
        raise Refused("invalid or unreadable OCI archive") from None

    # Only *our* synthesized legacy Docker save layout reaches docker image
    # load. Layer tar bytes are never extracted to the host filesystem.
    time_remaining(deadline)
    archive = directory/"docker-import.tar"
    config_id = config_desc["digest"]
    config_file = config_id.split(":",1)[1]+".json"
    tag = "poker-cd-dev-import:"+uuid.uuid4().hex
    layer_names = [f"layer-{i:03d}/layer.tar" for i in range(len(layer_files))]
    def add(t,name,data):
        info=tarfile.TarInfo(name); info.size=len(data); info.mode=0o600
        t.addfile(info,io.BytesIO(data))
    with archive.open("xb") as raw, tarfile.open(fileobj=raw,mode="w",format=tarfile.USTAR_FORMAT) as t:
        add(t,config_file,config_bytes)
        add(t,"manifest.json",json.dumps([{"Config":config_file,"RepoTags":[tag],"Layers":layer_names}],
                                        separators=(",",":")).encode("utf-8"))
        for name,path in zip(layer_names,layer_files):
            time_remaining(deadline)
            info=tarfile.TarInfo(name); info.size=path.stat().st_size; info.mode=0o600
            with path.open("rb") as f: t.addfile(info,f)
    time_remaining(deadline)
    return PreparedStreamImage(config_id,tuple(diff_ids),source_schema,tuple(source_assets),archive,tag,sha,tree)


def inspect_local_image(ref, deadline):
    return json.loads(docker("--host",LOCAL_DOCKER,"image","inspect",ref,
                             stdout=subprocess.PIPE,stdin=subprocess.DEVNULL,timeout=min(15,time_remaining(deadline))).stdout)[0]


def verify_stream_image(image, prepared):
    need(isinstance(image,dict) and isinstance(image.get("Config"),dict) and
         isinstance(image["Config"].get("Labels"),dict) and isinstance(image.get("RootFS"),dict),
         "loaded image inspect response invalid")
    labels=image["Config"]["Labels"]
    rootfs=image["RootFS"]
    need(image.get("Id")==prepared.config_id and image.get("Architecture")=="amd64" and image.get("Os")=="linux" and
         rootfs.get("Type")=="layers" and rootfs.get("Layers")==list(prepared.diff_ids) and
         labels.get("org.opencontainers.image.revision")==prepared.sha and labels.get("io.poker.tree")==prepared.tree and
         labels.get("io.poker.schema")==prepared.schema and
         [labels.get("io.poker.index"),labels.get("io.poker.sw")] == list(prepared.assets),
         "loaded image exact config ID, layers, platform or labels mismatch")
    return prepared.config_id


def load_stream_image(prepared, deadline):
    # No fake RepoDigest and no mutable tag in the deployment. Re-use only an
    # existing image whose exact config ID AND rootfs DiffIDs match the proof.
    try:
        return verify_stream_image(inspect_local_image(prepared.config_id,deadline),prepared)
    except subprocess.CalledProcessError:
        pass
    # The randomly generated tag belongs only to this handler. Never replace
    # an existing tag even on an improbable collision.
    try:
        inspect_local_image(prepared.tag,deadline)
    except subprocess.CalledProcessError:
        pass
    else:
        raise Refused("temporary image tag unexpectedly exists")
    docker("--host",LOCAL_DOCKER,"image","load","--input",str(prepared.archive),
           stdout=subprocess.DEVNULL,stdin=subprocess.DEVNULL,timeout=min(STREAM_IMPORT_BUDGET,time_remaining(deadline)))
    need(inspect_local_image(prepared.tag,deadline).get("Id")==prepared.config_id,
         "temporary imported tag did not identify expected image")
    return verify_stream_image(inspect_local_image(prepared.config_id,deadline),prepared)


def stream_candidate(spec,sha,tree,root,cfg,deadline):
    # No bytes or Docker imports are trusted until independent official
    # provenance and the source tree/assets/CI have all been verified.
    proof = artifact_proof(spec,sha,tree,deadline)
    schema,assets = source_proof("dev",sha,tree,None,cfg["approved_schema_trees"],deadline=deadline)
    stream_capacity(root,spec,deadline)
    with tempfile.TemporaryDirectory(prefix="dev-stream-",dir=root) as td:
        directory = pathlib.Path(td)
        bundle = directory/"bundle.tar"
        receive_bundle(spec,bundle,deadline)
        prepared = prepare_stream_image(bundle,directory,spec,sha,tree,schema,assets,deadline)
        current_artifact_run(spec,sha,deadline)
        current_head("dev",sha,tree,deadline=deadline)  # stale input must not import an image
        image_id = load_stream_image(prepared,deadline)
        proof.update(config_id=image_id,diff_ids=list(prepared.diff_ids))
    return image_id,list(assets),schema,proof

def release(phase, verb, sha, tree, registry_digest, root, cfg):
    # One preflight deadline starts BEFORE metadata, transfer or import, and
    # leaves five minutes in the 15-minute apply job for switch and rollback.
    switch_deadline = time.monotonic()+10*60
    need((phase,verb) in {("dev","stage"),("dev","deploy-stream"),("dev","revert"),
                         ("prod","promote"),("prod","revert")}, "invalid release phase or operation")
    stream = valid_stream_spec(registry_digest) if verb == "deploy-stream" else None
    if stream is not None:
        registry_digest = stream.manifest_digest
    t = TARGETS[phase]
    pointer = root/(phase+"-current.json")
    pending = root/(phase+"-pending.json")
    if pending.exists():
        p = read(pending)
        d = root/p["directory"]
        s = read(d/"transaction.json")
        need(s["phase"] == phase, "ambiguous pending transaction")
        need(p.get("intent") in {"deploy","revert"}, "unknown pending action: operator inspection required")
        if p["intent"] == "deploy" and s["status"] == "verified" and pointer.exists() and read(pointer)["directory"] == d.name:
            pending.unlink()
        else:
            # Even 'verified' before the pointer commit is not published: restore known previous.
            revert(t, d, cfg)
            pending.unlink()
            raise Refused("interrupted release recovered; inspect status and deliberately rerun")
    if verb == "revert":
        need(pointer.exists(), "no current receipt")
        d = root/read(pointer)["directory"]
        s = read(d/"transaction.json")
        need((s["sha"],s["tree"],s["phase"],s["status"]) == (sha,tree,phase,"verified"),
             "refusing rollback of a different release")
        write_json(pending, {"directory": d.name, "intent": "revert"})
        revert(t, d, cfg)
        pending.unlink()
        return
    if stream is not None:
        current_head(phase,sha,tree,deadline=switch_deadline)
    else:
        current_head(phase, sha, tree)  # Reject stale requests before pulling any image.
    staged = None
    if phase == "prod":
        staged = select_dev_verified(root, tree)
        registry_digest = staged["ref"].split("@")[1]
    ref = REPO+"@"+registry_digest
    need(shutil.disk_usage(root).free > 2 * 1024**3, "insufficient free disk; nothing pruned")
    artifact = None
    runtime_ref = ref
    if stream is not None:
        # Never receive/import a newly rebuilt but different manifest for an
        # already verified identical source. The existing receipt is immutable.
        if pointer.exists():
            recorded = read(root/read(pointer)["directory"]/"transaction.json")
            if recorded.get("status")=="verified" and (recorded.get("sha"),recorded.get("tree"))==(sha,tree):
                need(recorded.get("ref")==ref,"verified source already belongs to a different manifest")
        image_id,assets,image_schema,artifact = stream_candidate(stream,sha,tree,root,cfg,switch_deadline)
        # create by exact config ID, not an unverified mutable local tag. The
        # registry manifest identity remains separately recorded as `ref`.
        runtime_ref = image_id
        current_artifact_run(stream,sha,switch_deadline)
        current_head(phase,sha,tree,deadline=switch_deadline)
    else:
        image_id, assets, image_schema = ensure_candidate(ref, tree, cfg["approved_schema_trees"], sha if phase == "dev" else None)
        need(staged is None or image_id == staged["image"], "candidate image differs from verified live dev receipt")
        need(source_proof(phase, sha, tree, assets, cfg["approved_schema_trees"]) == image_schema,
             "image migration label differs from reviewed source")
    a, db = inspect("container", t.app), inspect("container", t.db)
    validate(t, a, db)
    public = cfg["public"] if phase == "prod" else None
    local = f"http://127.0.0.1:{t.port}"
    if pointer.exists():
        last = read(root/read(pointer)["directory"]/"transaction.json")
        need(last["status"] in ("verified","reverted") and last["phase"] == phase,
             "last receipt is not a trusted baseline")
        previous_schema = last["schema"] if last["status"] == "verified" else last["old_schema"]
        expected_id = last["new"] if last["status"] == "verified" else last["old"]
        expected_image = last["image"] if last["status"] == "verified" else last["old_image"]
        need(a["Id"] == expected_id and a["Image"] == expected_image and db["Id"] == last["db"],
             "live app or database differs from its last release receipt")
        if last["status"] == "verified" and (last["sha"], last["tree"]) == (sha,tree):
            need(a["Id"] == last["new"] and a["Image"] == image_id == last["image"] and
                 db["Id"] == last["db"] and ref == last["ref"] and
                 runtime_ref == last.get("runtime_ref",last["ref"]) and a["Config"]["Image"] == runtime_ref,
                 "release identity drift; refusing to recreate")
            wait_ready(t, a["Id"], assets, public, True)
            database_ready(t)
            return
    else:
        baseline = cfg["bootstrap"][phase]
        previous_schema = baseline["schema"]
        need(a["Image"] == baseline["image"] and db["Id"] == baseline["database_id"],
             "first deploy refused: runtime does not match operator-approved baseline")
    need(previous_schema in cfg["approved_schema_trees"] and
         (previous_schema == image_schema or [previous_schema,image_schema] in cfg.get("compatible_schema_edges",[])),
         "migration transition not approved for application-only rollback")
    prev_assets = probe(local, False)
    need(not public or probe(public, False) == prev_assets, "current public route does not match live app")
    token = phase+"-"+uuid.uuid4().hex
    d = root/token
    d.mkdir(mode=0o700)
    config, extra = create_config(a, runtime_ref, token)
    if stream is not None:
        private_dump(t,d,deadline=switch_deadline)
        current_artifact_run(stream,sha,switch_deadline)
        current_head(phase,sha,tree,deadline=switch_deadline)
    else:
        private_dump(t, d)
        # Another commit may land while pulling/backing up. Never change the app for an obsolete request.
        current_head(phase, sha, tree)
    latest, latest_db = inspect("container", t.app), inspect("container", t.db)
    validate(t, latest, latest_db)
    need(latest["Id"] == a["Id"] and latest_db["Id"] == db["Id"] and
         latest["Config"] == a["Config"] and latest["HostConfig"] == a["HostConfig"],
         "live containers changed during backup; nothing switched")
    need(time.monotonic() < switch_deadline, "preflight exceeded switch time budget; nothing switched")
    oldname = t.app+"-rollback-"+token.rsplit("-",1)[1][:12]
    s = {"phase":phase,"sha":sha,"tree":tree,"ref":ref,"image":image_id,"assets":assets,
         "old":a["Id"],"old_image":a["Image"],"schema":image_schema,"old_schema":previous_schema,
         "db":db["Id"],"policy":policy(a),"rollback":oldname,
         "previous_assets":prev_assets,"status":"prepared"}
    if stream is not None:
        s.update(transport="artifact",runtime_ref=runtime_ref,artifact=artifact)
    write_json(d/"transaction.json", s)
    write_json(pending, {"directory": token, "intent": "deploy"})
    try:
        docker("update", "--restart=no", a["Id"], stdout=subprocess.DEVNULL)
        docker("stop", "-t", "20", a["Id"], stdout=subprocess.DEVNULL)
        docker("rename", a["Id"], oldname)
        new = api("/containers/create?name="+urllib.parse.quote(t.app), config)["Id"]
        for net, ep in extra.items():
            api("/networks/"+urllib.parse.quote(net)+"/connect", {"Container":new, "EndpointConfig":ep})
        docker("start", new, stdout=subprocess.DEVNULL)
        wait_ready(t, new, assets, public, True)
        current, current_db = inspect("container", t.app), inspect("container", t.db)
        validate(t, current, current_db)
        need(current["Id"] == new and current["Image"] == image_id and current_db["Id"] == db["Id"] and
             current["Config"]["Env"] == a["Config"]["Env"] and current["Config"]["Image"] == runtime_ref,
             "post-deploy identity/config mismatch")
        database_ready(t)
        s.update(new=new, status="verified")
        write_json(d/"transaction.json", s)
        write_json(pointer, {"directory":token})
    except BaseException:
        revert(t, d, cfg)
        pending.unlink()
        raise
    pending.unlink()


def main():
    need(os.geteuid() == 0, "root-owned forced command required")
    os.umask(0o077)
    need(len(sys.argv)==3 and sys.argv[1] == "forced", "forced <dev|prod> expected")
    role = sys.argv[2]
    args = parse_command(role, os.environ.get("SSH_ORIGINAL_COMMAND",""))
    os.environ.clear()
    os.environ.update({"PATH":"/usr/bin:/bin","HOME":"/root","LANG":"C"})

    need(CFG.is_file() and CFG.stat().st_uid == 0 and not (CFG.stat().st_mode & 0o022), "unsafe/missing host config")
    cfg = read(CFG)
    need(digest(pathlib.Path("/etc/machine-id")) == cfg["machine_id_file_sha256"], "wrong host")
    need(role in cfg["enabled"], "host-side deployment disabled")
    endpoint = urllib.parse.urlsplit(cfg["public"])
    need(endpoint.scheme=="https" and endpoint.hostname and not endpoint.username and
         not endpoint.password and not endpoint.query and not endpoint.fragment and endpoint.path in ("","/"),
         "invalid production public origin")
    cfg["public"] = cfg["public"].rstrip("/")
    STATE.mkdir(mode=0o700,parents=True,exist_ok=True)
    need(STATE.stat().st_uid==0 and not (STATE.stat().st_mode & 0o077), "unsafe state directory permissions")
    for sig in (signal.SIGHUP, signal.SIGTERM):
        signal.signal(sig, lambda *_: (_ for _ in ()).throw(Refused("release interrupted")))
    with (STATE/"lock").open("a+") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise Refused("another release is active; retry after checking its outcome")
        release(role, *args, STATE, cfg)


if __name__=="__main__":
    try:
        main()
        print("Release operation verified")
    except Refused as e:
        sys.exit("Stopped: "+str(e))
    except BaseException as e:
        # A command/traceback may contain private Docker configuration. Keep the error class only.
        sys.exit("Stopped: "+type(e).__name__+"; inspect private server transaction state")
