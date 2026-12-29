#!/usr/bin/python3 -I
"""Root-owned, phase-limited release handler for the standalone Poker host. Python >=3.11."""
import base64
import binascii
import copy
import dataclasses
import email.utils
import fcntl
import hashlib
import http.client
import json
import os
import pathlib
import re
import shutil
import signal
import socket
import ssl
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid

REPO = "ghcr.io/ishee11/poc"
STATE = pathlib.Path("/var/lib/poker-releases")
CFG = pathlib.Path("/etc/poker-release/config.json")
OID = r"[0-9a-f]{40}"
DIGEST = r"sha256:[0-9a-f]{64}"
HASH = r"[0-9a-f]{64}"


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


def parse_command(role, command):
    need(role in TARGETS, "unsupported deployment role")
    # No shell, user-controlled paths, options, hostnames or registry names.
    parts = command.split(" ")
    need(len(parts) in (3, 4), "invalid command")
    verb, sha, tree, *rest = parts
    need(re.fullmatch(OID, sha) and re.fullmatch(OID, tree), "invalid source identity")
    if (role, verb) == ("dev", "stage"):
        need(len(rest) == 1 and re.fullmatch(DIGEST, rest[0]), "invalid digest")
    else:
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


def private_dump(t, directory):
    p = directory / "db.dump"
    # Capacity gate before writing. pg_database_size is deliberately conservative.
    size = int(docker("exec", t.db, "sh", "-ec",
                      """exec psql -XAt -U "$POSTGRES_USER" -d "${POSTGRES_DB:-$POSTGRES_USER}" -c 'SELECT pg_database_size(current_database())'""",
                      stdout=subprocess.PIPE).stdout)
    need(shutil.disk_usage(directory).free > size + 2 * 1024**3, "insufficient disk headroom; nothing pruned")
    with p.open("xb") as f:
        docker("exec", t.db, "sh", "-ec", 'exec pg_dump -Fc -U "$POSTGRES_USER" -d "${POSTGRES_DB:-$POSTGRES_USER}"',
               stdout=f)
        f.flush()
        os.fsync(f.fileno())
    with p.open("rb") as f:
        toc = docker("exec", "-i", t.db, "pg_restore", "--list", stdin=f, stdout=subprocess.PIPE).stdout
        need(all(b"TABLE DATA public " + table + b" " in toc for table in (b"sessions", b"operations")),
             "backup is missing expected ledger tables")
    # TOC alone is not data validation: traverse and decompress the full custom dump.
    with p.open("rb") as f:
        docker("exec", "-i", t.db, "pg_restore", "--file=/dev/null", stdin=f, stdout=subprocess.DEVNULL)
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
    need(git_oid == oid and hashlib.sha256(content).hexdigest() == want,
         "image assets disagree with official commit")


def source_proof(phase, sha, tree, image_assets, approved):
    deadline = time.monotonic()+SOURCE_CHAIN_BUDGET
    branch = current_head(phase, sha, tree, deadline)
    tree_doc = json.loads(get_official(GITHUB_API+"/git/trees/"+tree+"?recursive=1", deadline=deadline))
    paths = {i["path"]:i for i in tree_doc["tree"]}
    expected = paths.get("internal/infra/postgres/migrations", {})
    need(tree_doc["sha"] == tree and not tree_doc["truncated"] and expected.get("type") == "tree"
         and expected.get("sha") in approved, "actual migration tree was not approved")
    need(len(image_assets) == 2, "image asset fingerprints missing")
    for path, want in zip(("web/index.html","web/sw.js"), image_assets):
        verify_source_blob(paths.get(path, {}), want, deadline)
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
    return expected["sha"]


def release(phase, verb, sha, tree, registry_digest, root, cfg):
    # Reserve five minutes in the 15-minute apply job for switch and rollback.
    switch_deadline = time.monotonic()+10*60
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
    current_head(phase, sha, tree)  # Reject stale requests before pulling any image.
    staged = None
    if phase == "prod":
        staged = select_dev_verified(root, tree)
        registry_digest = staged["ref"].split("@")[1]
    ref = REPO+"@"+registry_digest
    need(shutil.disk_usage(root).free > 2 * 1024**3, "insufficient free disk; nothing pruned")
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
                 db["Id"] == last["db"] and ref == last["ref"], "release identity drift; refusing to recreate")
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
    config, extra = create_config(a, ref, token)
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
             current["Config"]["Env"] == a["Config"]["Env"] and current["Config"]["Image"] == ref,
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
