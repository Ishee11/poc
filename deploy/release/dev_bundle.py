#!/usr/bin/python3
"""Build a deterministic, verified OCI tar for the restricted Poker dev release.

Only the fixed public GHCR Poker repository is supported. Preserve raw registry
manifest/config/compressed layer bytes, verify every digest/size and uncompressed
DiffID, and validate exact build source/asset labels. Never invoke Docker or read
registry credentials. No token, signed URL or image contents are logged.
"""
import argparse
import dataclasses
import gzip
import hashlib
import http.client
import io
import json
import os
import pathlib
import re
import shutil
import signal
import socket
import ssl
import sys
import tarfile
import tempfile
import time
import urllib.parse
import zlib

REPO = "ishee11/poc"
HOST = "ghcr.io"
OID = re.compile(r"[0-9a-f]{40}\Z")
MAX_LAYERS = 64
SHA256 = re.compile(r"sha256:[0-9a-f]{64}\Z")
HEX = re.compile(r"[0-9a-f]{64}\Z")
MANIFEST_TYPES = {"application/vnd.oci.image.manifest.v1+json", "application/vnd.docker.distribution.manifest.v2+json"}
CONFIG_TYPES = {"application/vnd.oci.image.config.v1+json", "application/vnd.docker.container.image.v1+json"}
GZIP_TYPES = {"application/vnd.oci.image.layer.v1.tar+gzip", "application/vnd.docker.image.rootfs.diff.tar.gzip"}
RAW_TYPES = {"application/vnd.oci.image.layer.v1.tar", "application/vnd.docker.image.rootfs.diff.tar"}
CDN_HOSTS = {"pkg-containers.githubusercontent.com", "github-registry-files.githubusercontent.com"}
MIB = 1024 * 1024
META_MAX = 2 * MIB
COMPRESSED_MAX = 128 * MIB
UNCOMPRESSED_MAX = 512 * MIB
MIN_FREE = 768 * MIB
ARCHIVE_MAX = 128 * MIB
CHUNK = 256 * 1024
ATTEMPTS = 4
SOCKET_TIMEOUT = 18
ATTEMPT_TIMEOUT = 45
TOTAL_TIMEOUT = 540


class Refuse(Exception):
    """Only constant, non-sensitive operator-readable text."""


class Retry(Exception):
    """Transient network event only; safe message, no underlying URL."""

    def __init__(self, reason, delay=1):
        super().__init__(reason)
        self.delay = delay


def need(ok, reason):
    if not ok:
        raise Refuse(reason)


def digest_bytes(data):
    return "sha256:" + hashlib.sha256(data).hexdigest()


def encoded(data):
    return json.dumps(data, sort_keys=True, separators=(",", ":"), ensure_ascii=True).encode("ascii")


def strict_json(raw, reason="invalid JSON"):
    def pairs(items):
        out = {}
        for k, v in items:
            need(k not in out, "duplicate JSON key")
            out[k] = v
        return out
    try:
        return json.loads(raw, object_pairs_hook=pairs, parse_constant=lambda _: (_ for _ in ()).throw(Refuse("non-finite JSON value")))
    except (ValueError, UnicodeError, RecursionError):
        raise Refuse(reason) from None


@dataclasses.dataclass(frozen=True)
class Descriptor:
    digest: str
    size: int
    media: str

    @property
    def name(self):
        return "blobs/sha256/" + self.digest[7:]


def descriptor(value, types, cap):
    need(isinstance(value, dict), "malformed descriptor")
    d, size, media = value.get("digest"), value.get("size"), value.get("mediaType")
    need(isinstance(d, str) and SHA256.fullmatch(d) and type(size) is int and 0 < size <= cap,
         "descriptor digest or size not allowed")
    need(isinstance(media, str) and media in types, "descriptor media type not allowed")
    need("urls" not in value and "data" not in value, "external or inline descriptor not allowed")
    return Descriptor(d, size, media)


def manifest_info(raw, expected):
    need(isinstance(expected, str) and SHA256.fullmatch(expected) and len(raw) <= META_MAX
         and digest_bytes(raw) == expected, "registry manifest digest mismatch")
    manifest = strict_json(raw, "invalid manifest JSON")
    need(isinstance(manifest, dict) and type(manifest.get("schemaVersion")) is int
         and manifest["schemaVersion"] == 2 and isinstance(manifest.get("mediaType"), str)
         and manifest["mediaType"] in MANIFEST_TYPES,
         "not an approved single-image manifest")
    need("manifests" not in manifest and "subject" not in manifest and "artifactType" not in manifest,
         "image index or artifact manifest not allowed")
    config = descriptor(manifest.get("config"), CONFIG_TYPES, META_MAX)
    layers_raw = manifest.get("layers")
    need(isinstance(layers_raw, list) and 1 <= len(layers_raw) <= MAX_LAYERS, "unexpected layer count")
    layers = [descriptor(layer, GZIP_TYPES | RAW_TYPES, COMPRESSED_MAX) for layer in layers_raw]
    need(sum(l.size for l in layers) <= COMPRESSED_MAX, "compressed layers exceed budget")
    need(len({d.digest for d in [config, *layers]}) == len(layers) + 1, "unexpected repeated descriptors")
    return manifest["mediaType"], config, layers


def config_info(raw, desc, layer_count, labels):
    need(len(raw) == desc.size and digest_bytes(raw) == desc.digest, "config digest or size mismatch")
    config = strict_json(raw, "invalid image config JSON")
    need(isinstance(config, dict) and config.get("os") == "linux" and config.get("architecture") == "amd64",
         "unexpected image platform")
    fs = config.get("rootfs")
    need(isinstance(fs, dict) and fs.get("type") == "layers", "invalid rootfs")
    ids = fs.get("diff_ids")
    need(isinstance(ids, list) and len(ids) == layer_count and all(isinstance(d, str) and SHA256.fullmatch(d) for d in ids),
         "rootfs diffIDs invalid")
    cfg = config.get("config")
    need(isinstance(cfg, dict) and isinstance(cfg.get("Labels"), dict), "image identity labels missing")
    actual = cfg["Labels"]
    need(all(actual.get(k) == v for k, v in labels.items()), "image source/tree/schema label mismatch")
    need(all(isinstance(actual.get(k), str) and HEX.fullmatch(actual[k]) for k in ("io.poker.index", "io.poker.sw")),
         "image asset labels missing")
    return ids, {k: actual[k] for k in ("io.poker.index", "io.poker.sw")}


def check_file(path, desc):
    need(path.is_file() and not path.is_symlink() and path.stat().st_size == desc.size, "blob file size or type mismatch")
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        while data := stream.read(CHUNK):
            digest.update(data)
    need("sha256:" + digest.hexdigest() == desc.digest, "blob digest mismatch")


def verify_layer(path, desc, expected_diff, remaining):
    check_file(path, desc)
    h, size = hashlib.sha256(), 0
    try:
        stream = gzip.open(path, "rb") if desc.media in GZIP_TYPES else path.open("rb")
        with stream:
            while chunk := stream.read(CHUNK):
                size += len(chunk)
                need(size <= remaining, "expanded layers exceed budget")
                h.update(chunk)
    except (gzip.BadGzipFile, EOFError, OSError, zlib.error):
        raise Refuse("layer decompression failed") from None
    need(size > 0 and "sha256:" + h.hexdigest() == expected_diff, "uncompressed layer diffID mismatch")
    return size


def parse_url(url, kind):
    try:
        p = urllib.parse.urlsplit(url)
        port = p.port
    except ValueError:
        raise Refuse("invalid registry URL") from None
    need(p.scheme == "https" and p.hostname is not None and port in (None, 443)
         and not p.username and not p.password and not p.fragment, "unsafe registry URL")
    need(p.hostname == HOST or (kind == "blob" and p.hostname in CDN_HOSTS), "unexpected registry CDN host")
    need(p.netloc.lower() in {p.hostname, p.hostname+":443"}, "noncanonical registry authority")
    need(p.path.startswith("/"), "invalid registry path")
    if p.hostname == HOST:
        prefixes = {"token": "/token", "manifest": f"/v2/{REPO}/manifests/", "blob": f"/v2/{REPO}/blobs/"}
        want = prefixes[kind]
        if kind == "token":
            need(p.path == want, "unexpected token path")
        else:
            need(p.path.startswith(want) and SHA256.fullmatch(p.path[len(want):]), "unexpected registry object path")
    return p


class Registry:
    def __init__(self, deadline, connect=http.client.HTTPSConnection, sleep=time.sleep, report=print):
        self.deadline, self.connect, self.sleep, self.report = deadline, connect, sleep, report
        self.context = ssl.create_default_context()
        self.bearer = None

    def remaining(self, cutoff):
        now = time.monotonic()
        need(now < self.deadline, "total download deadline exhausted")
        if now >= cutoff:
            raise Retry("attempt deadline", 0)
        return min(self.deadline, cutoff) - now

    def one(self, url, kind, output, cap, expected_size, expected_hash):
        cutoff = time.monotonic() + ATTEMPT_TIMEOUT
        for _ in range(4):
            p = parse_url(url, kind)
            headers = {"User-Agent": "poker-exact-preseed/1", "Accept-Encoding": "identity"}
            if kind == "manifest":
                headers["Accept"] = ", ".join(sorted(MANIFEST_TYPES))
            if kind != "token" and p.hostname == HOST:
                need(self.bearer is not None, "no public registry token")
                headers["Authorization"] = "Bearer " + self.bearer
            conn = self.connect(p.hostname, timeout=min(SOCKET_TIMEOUT, self.remaining(cutoff)), context=self.context)
            response = None
            try:
                conn.request("GET", p.path + (("?" + p.query) if p.query else ""), headers=headers)
                response = conn.getresponse()
                status = response.status
                if status in (301, 302, 303, 307, 308):
                    need(kind == "blob", "unexpected token/manifest redirect")
                    loc = response.getheader("Location")
                    need(isinstance(loc, str) and len(loc) <= 8192, "invalid blob redirect")
                    url = urllib.parse.urljoin(url, loc)
                    next_url = parse_url(url, kind)
                    # No credentials on any CDN, and no redirect from CDN back to GHCR.
                    need(p.hostname == HOST or next_url.hostname in CDN_HOSTS, "unexpected CDN redirect chain")
                    continue
                if status == 429 or 500 <= status <= 599:
                    ra = response.getheader("Retry-After")
                    delay = 1
                    if ra is not None:
                        need(ra.isascii() and ra.isdigit() and int(ra) <= 8, "server retry delay exceeds budget")
                        delay = int(ra)
                    raise Retry("transient HTTP status", delay)
                need(status == 200, "registry refused object")
                need(response.getheader("Content-Encoding") in (None, "identity"), "unexpected response content encoding")
                length = response.getheader("Content-Length")
                if length is not None:
                    need(length.isascii() and length.isdigit() and 0 < int(length) <= cap, "response size above budget")
                    if expected_size is not None and int(length) != expected_size:
                        raise Refuse("registry content-length disagrees with descriptor")
                h = hashlib.sha256()
                size = 0
                with output.open("xb") as f:
                    while True:
                        self.remaining(cutoff)
                        chunk = response.read1(CHUNK)
                        if not chunk:
                            break
                        size += len(chunk)
                        need(size <= cap and (expected_size is None or size <= expected_size), "download exceeds expected size")
                        f.write(chunk)
                        h.update(chunk)
                if expected_size is not None and size < expected_size:
                    raise Retry("incomplete object", 1)
                if length is not None and size < int(length):
                    raise Retry("incomplete response", 1)
                need(size > 0, "empty registry object")
                if expected_hash is not None:
                    need("sha256:" + h.hexdigest() == expected_hash, "downloaded digest mismatch")
                return size
            except ssl.SSLCertVerificationError:
                raise Refuse("registry TLS verification failed") from None
            except (TimeoutError, socket.gaierror, ConnectionError, http.client.IncompleteRead,
                    http.client.RemoteDisconnected, ssl.SSLError):
                raise Retry("transient connection error", 1) from None
            finally:
                if response is not None:
                    response.close()
                conn.close()
        raise Refuse("too many registry redirects")

    def fetch(self, url, kind, destination, cap, expected_size=None, expected_hash=None):
        part = destination.with_name(destination.name + ".part")
        need(not destination.exists() and not part.exists(), "work file already exists")
        for n in range(ATTEMPTS):
            try:
                size = self.one(url, kind, part, cap, expected_size, expected_hash)
                part.rename(destination)
                self.report(f"{kind} verified transfer: {size} bytes")
                return
            except Retry as e:
                part.unlink(missing_ok=True)
                if n + 1 == ATTEMPTS:
                    raise Refuse(f"{kind} not available within retry budget") from None
                delay = min(max(e.delay, 1 << n), 8)
                need(self.deadline - time.monotonic() > delay, "total download deadline exhausted")
                self.report(f"{kind} retry {n+2}/{ATTEMPTS}: {e}")
                self.sleep(delay)
            except BaseException:
                part.unlink(missing_ok=True)
                raise

    def login(self, directory):
        token_path = directory / "anonymous-response.tmp"
        query = urllib.parse.urlencode({"service": HOST, "scope": f"repository:{REPO}:pull"})
        # Never retain anonymous bearer on disk after parsing.
        try:
            self.fetch(f"https://{HOST}/token?{query}", "token", token_path, 64 * 1024)
            data = strict_json(token_path.read_bytes(), "invalid public token response")
            need(isinstance(data, dict), "invalid public token response")
            token = data.get("token") or data.get("access_token")
            need(isinstance(token, str) and 1 <= len(token) <= 16384 and token.isascii()
                 and not any(ch.isspace() for ch in token), "invalid public registry token")
            self.bearer = token
        finally:
            token_path.unlink(missing_ok=True)

    def blob(self, d, destination):
        self.fetch(f"https://{HOST}/v2/{REPO}/blobs/{d.digest}", "blob", destination, d.size, d.size, d.digest)


def tar_entry(tar, name, data):
    # Only names constructed internally from verified SHA256 or fixed layout names.
    need(name in ("index.json", "oci-layout") or re.fullmatch(r"blobs/sha256/[0-9a-f]{64}", name), "unsafe archive member")
    meta = tarfile.TarInfo(name)
    meta.mode, meta.uid, meta.gid, meta.mtime = 0o600, 0, 0, 0
    if isinstance(data, bytes):
        meta.size = len(data)
        tar.addfile(meta, io.BytesIO(data))
    else:
        need(data.is_file() and not data.is_symlink(), "invalid archive source")
        meta.size = data.stat().st_size
        with data.open("rb") as f:
            tar.addfile(meta, f)


def build_archive(output, manifest_raw, config_path, layer_paths, *, digest, labels):
    """Validate complete registry object graph; emit canonical raw OCI archive."""
    media, config, layers = manifest_info(manifest_raw, digest)
    need(len(layer_paths) == len(layers), "layer path count mismatch")
    check_file(config_path, config)
    diffs, _ = config_info(config_path.read_bytes(), config, len(layers), labels)
    expanded = 0
    for path, desc, diff in zip(layer_paths, layers, diffs):
        expanded += verify_layer(path, desc, diff, UNCOMPRESSED_MAX - expanded)
    need(not output.exists() and not output.is_symlink(), "archive already exists")
    part = output.with_name(output.name + ".part")
    need(not part.exists() and not part.is_symlink(), "archive partial already exists")
    index = {"schemaVersion": 2, "mediaType": "application/vnd.oci.image.index.v1+json", "manifests": [
        {"mediaType": media, "digest": digest, "size": len(manifest_raw),
         "platform": {"os": "linux", "architecture": "amd64"}}
    ]}
    try:
        with part.open("xb") as f, tarfile.open(fileobj=f, mode="w", format=tarfile.USTAR_FORMAT) as tar:
            tar_entry(tar, "oci-layout", b'{"imageLayoutVersion":"1.0.0"}')
            tar_entry(tar, "index.json", encoded(index))
            tar_entry(tar, "blobs/sha256/" + digest[7:], manifest_raw)
            tar_entry(tar, config.name, config_path)
            for path, desc in zip(layer_paths, layers):
                tar_entry(tar, desc.name, path)
        need(0 < part.stat().st_size <= ARCHIVE_MAX, "raw archive exceeds budget")
        # Catch corruption/change between initial validation and archive emission.
        verify_archive(part, digest, manifest_raw, config, layers, index)
        part.rename(output)
    except BaseException:
        part.unlink(missing_ok=True)
        raise
    ahash = hashlib.sha256()
    with output.open("rb") as f:
        while chunk := f.read(CHUNK):
            ahash.update(chunk)
    return {"archive_sha256": ahash.hexdigest(), "archive_bytes": output.stat().st_size,
            "manifest_digest": digest, "image_id": config.digest, "layer_count": len(layers),
            "compressed_bytes": sum(d.size for d in layers), "expanded_bytes": expanded}


def verify_archive(path, digest, manifest_raw, config, layers, index):
    fixed = {"oci-layout": b'{"imageLayoutVersion":"1.0.0"}', "index.json": encoded(index),
             "blobs/sha256/" + digest[7:]: manifest_raw}
    descriptors = {d.name: d for d in [config, *layers]}
    seen = set()
    with tarfile.open(path, "r:") as tar:
        for m in tar:
            need(m.isfile() and m.name not in seen and m.name in (fixed.keys() | descriptors.keys()), "unexpected archive entry")
            seen.add(m.name)
            with tar.extractfile(m) as member:
                if m.name in fixed:
                    need(m.size == len(fixed[m.name]) and member.read() == fixed[m.name], "archive metadata mismatch")
                else:
                    d = descriptors[m.name]
                    need(m.size == d.size, "archive descriptor size mismatch")
                    h = hashlib.sha256()
                    while chunk := member.read(CHUNK):
                        h.update(chunk)
                    need("sha256:" + h.hexdigest() == d.digest, "archive blob checksum mismatch")
    need(seen == fixed.keys() | descriptors.keys(), "archive members incomplete")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--digest", required=True)
    parser.add_argument("--sha", required=True)
    parser.add_argument("--tree", required=True)
    parser.add_argument("--schema", required=True)
    parser.add_argument("--index-sha", required=True)
    parser.add_argument("--sw-sha", required=True)
    parser.add_argument("--output", type=pathlib.Path, required=True)
    args = parser.parse_args()
    need(SHA256.fullmatch(args.digest) and all(OID.fullmatch(x) for x in (args.sha, args.tree, args.schema))
         and all(HEX.fullmatch(x) for x in (args.index_sha, args.sw_sha)), "invalid immutable source identity")
    labels = {"org.opencontainers.image.revision": args.sha, "io.poker.tree": args.tree, "io.poker.schema": args.schema,
              "io.poker.index": args.index_sha, "io.poker.sw": args.sw_sha}
    os.umask(0o077)
    output = args.output
    need(output.name == "bundle.tar" and output.parent.is_dir() and not output.parent.is_symlink()
         and output.parent.stat().st_uid == os.getuid() and output.parent.stat().st_mode & 0o077 == 0,
         "output must be bundle.tar inside a private owned directory")
    need(not output.exists() and not output.is_symlink(), "archive already exists")
    need(shutil.disk_usage(output.parent).free >= MIN_FREE, "insufficient temporary disk space")
    with tempfile.TemporaryDirectory(prefix="poker-bundle-fetch-", dir=output.parent) as temp:
        work = pathlib.Path(temp)
        registry = Registry(time.monotonic() + TOTAL_TIMEOUT)
        registry.login(work)
        manifest_path = work / "registry-manifest.json"
        registry.fetch(f"https://{HOST}/v2/{REPO}/manifests/{args.digest}", "manifest", manifest_path, META_MAX,
                       expected_hash=args.digest)
        raw = manifest_path.read_bytes()
        _, config, layers = manifest_info(raw, args.digest)
        config_path = work / "config.json"
        registry.blob(config, config_path)
        config_info(config_path.read_bytes(), config, len(layers), labels)
        layer_paths = []
        for i, d in enumerate(layers):
            path = work / f"layer-{i}.blob"
            registry.blob(d, path)
            layer_paths.append(path)
        receipt = build_archive(output, raw, config_path, layer_paths, digest=args.digest, labels=labels)
        print(json.dumps({"status": "OCI_BUNDLE_VERIFIED", **receipt}, sort_keys=True), flush=True)


if __name__ == "__main__":
    def on_alarm(_signum, _frame):
        raise Refuse("hard overall deadline exhausted")
    signal.signal(signal.SIGALRM, on_alarm)
    signal.alarm(TOTAL_TIMEOUT)
    try:
        main()
    except Refuse as e:
        print("STOPPED: " + str(e), file=sys.stderr, flush=True)
        sys.exit(1)
    except Exception as e:
        # Never reveal exception content (may contain signed URLs, file data).
        print("STOPPED: " + type(e).__name__, file=sys.stderr, flush=True)
        sys.exit(1)
    finally:
        signal.alarm(0)
