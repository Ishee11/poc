"""Synthetic only: no Docker daemon or network required."""
import gzip
import hashlib
import io
import json
import pathlib
import ssl
import tarfile
import tempfile
import time
import unittest
from unittest.mock import patch
import dev_bundle as p
LABELS = {'org.opencontainers.image.revision': 'a'*40, 'io.poker.tree': 'b'*40,
          'io.poker.schema': 'c'*40, 'io.poker.index': 'd'*64, 'io.poker.sw': 'e'*64}


def layer(name, data):
    out = io.BytesIO()
    with tarfile.open(fileobj=out, mode='w', format=tarfile.USTAR_FORMAT) as tar:
        m = tarfile.TarInfo(name); m.size = len(data); tar.addfile(m, io.BytesIO(data))
    return out.getvalue()


def desc(data, media):
    return {'size':len(data), 'digest':p.digest_bytes(data), 'mediaType':media}


def fixture(directory, *, config_change=None, manifest_change=None):
    layers = [layer('etc/fixture',b'one'), layer('bin/fixture',b'two')]
    compressed = [gzip.compress(x, mtime=0) for x in layers]
    config = {'os':'linux','architecture':'amd64','rootfs':{'type':'layers','diff_ids':[p.digest_bytes(x) for x in layers]},
              'config':{'Labels':dict(LABELS)}}
    if config_change: config_change(config)
    raw_config = p.encoded(config)
    c = desc(raw_config, 'application/vnd.oci.image.config.v1+json')
    manifest = {'schemaVersion':2,'mediaType':'application/vnd.oci.image.manifest.v1+json','config':c,
                'layers':[desc(x, 'application/vnd.oci.image.layer.v1.tar+gzip') for x in compressed]}
    if manifest_change: manifest_change(manifest)
    raw = p.encoded(manifest)
    config_path = directory/'config'; config_path.write_bytes(raw_config)
    paths = [directory/f'layer{i}' for i in range(len(compressed))]
    for path,b in zip(paths,compressed): path.write_bytes(b)
    return raw, config_path, paths


class ArchiveTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(); self.addCleanup(self.tmp.cleanup)
        self.dir = pathlib.Path(self.tmp.name)

    def build(self, fixture_args=None, mutate=None):
        raw,c,l = fixture(self.dir,**(fixture_args or {}))
        digest = p.digest_bytes(raw)
        if mutate: raw,c,l = mutate(raw,c,l)
        return p.build_archive(self.dir/'bundle.tar',raw,c,l,digest=digest,labels=LABELS)

    def test_exact_deterministic_oci_archive(self):
        first = self.build(); out = self.dir/'bundle.tar'; data = out.read_bytes(); out.unlink()
        second = self.build(); self.assertEqual(second['archive_sha256'],first['archive_sha256'])
        self.assertEqual(out.read_bytes(),data)
        with tarfile.open(fileobj=io.BytesIO(data)) as tar:
            self.assertTrue(all(m.isfile() for m in tar))
            self.assertNotIn('manifest.json',tar.getnames())
            idx=json.load(tar.extractfile('index.json'))
            self.assertEqual(len(idx['manifests']),1)
            self.assertEqual(idx['manifests'][0]['digest'],first['manifest_digest'])
            self.assertEqual(idx['manifests'][0]['platform'],{'os':'linux','architecture':'amd64'})
            raw_manifest=tar.extractfile('blobs/sha256/'+first['manifest_digest'][7:]).read()
            self.assertEqual(p.digest_bytes(raw_manifest),first['manifest_digest'])
            m=json.loads(raw_manifest); config=tar.extractfile('blobs/sha256/'+m['config']['digest'][7:]).read()
            self.assertEqual(p.digest_bytes(config),first['image_id'])
            diffids=json.loads(config)['rootfs']['diff_ids']
            self.assertEqual(len(tar.getnames()), 2+1+1+len(m['layers']))
            for i,desc in enumerate(m['layers']):
                b=tar.extractfile('blobs/sha256/'+desc['digest'][7:]).read(); self.assertEqual(p.digest_bytes(gzip.decompress(b)),diffids[i])

    def rejected(self, pattern, **kw):
        with self.assertRaisesRegex(p.Refuse,pattern): self.build(**kw)
        self.assertFalse((self.dir/'bundle.tar').exists()); self.assertFalse((self.dir/'bundle.tar.part').exists())

    def test_manifest_digest(self):
        self.rejected('manifest digest mismatch',mutate=lambda raw,c,l:(raw+b' ',c,l))

    def test_config_digest(self):
        def mutate(raw,c,l):
            b=c.read_bytes(); c.write_bytes(b[:-1]+b' '); return raw,c,l
        self.rejected('blob digest mismatch',mutate=mutate)

    def test_compressed_digest(self):
        def mutate(raw,c,l):
            b=bytearray(l[0].read_bytes()); b[15]^=1;l[0].write_bytes(b);return raw,c,l
        self.rejected('blob digest mismatch',mutate=mutate)

    def test_diffid_mismatch_with_valid_compressed_descriptors(self):
        self.rejected('diffID mismatch',fixture_args={'config_change':lambda c:c['rootfs']['diff_ids'].reverse()})

    def test_incomplete_layer(self):
        def mutate(raw,c,l):l[1].write_bytes(l[1].read_bytes()[:-1]);return raw,c,l
        self.rejected('blob file size',mutate=mutate)

    def test_wrong_platform(self):
        self.rejected('platform',fixture_args={'config_change':lambda c:c.update(architecture='arm64')})

    def test_wrong_source_label(self):
        self.rejected('label mismatch',fixture_args={'config_change':lambda c:c['config']['Labels'].update({'io.poker.tree':'0'*40})})

    def test_wrong_asset_label(self):
        self.rejected('label mismatch',fixture_args={'config_change':lambda c:c['config']['Labels'].update({'io.poker.index':'0'*64})})

    def test_external_url(self):
        self.rejected('external or inline',fixture_args={'manifest_change':lambda m:m['layers'][0].update(urls=['https://evil.invalid/blob'])})

    def test_single_arch_only(self):
        self.rejected('single-image manifest',fixture_args={'manifest_change':lambda m:m.update(mediaType='application/vnd.oci.image.index.v1+json')})

    def test_unknown_media(self):
        self.rejected('media type',fixture_args={'manifest_change':lambda m:m['layers'][0].update(mediaType='application/vnd.oci.image.layer.v1.tar+zstd')})

    def test_oversized_compressed(self):
        self.rejected('descriptor digest or size',fixture_args={'manifest_change':lambda m:m['layers'][0].update(size=p.COMPRESSED_MAX+1)})

    def test_oversized_expanded(self):
        with patch.object(p,'UNCOMPRESSED_MAX',100): self.rejected('expanded layers exceed budget')

    def test_archive_size_bound(self):
        with patch.object(p,'ARCHIVE_MAX',100): self.rejected('raw archive exceeds budget')

    def test_duplicate_json_keys(self):
        with self.assertRaisesRegex(p.Refuse,'duplicate'):p.strict_json(b'{"a":1,"a":2}')

    def test_symlink_blob_rejected(self):
        def mutate(raw,c,l):
            b=l[0].read_bytes();l[0].unlink();real=self.dir/'real';real.write_bytes(b);l[0].symlink_to(real);return raw,c,l
        self.rejected('blob file size or type',mutate=mutate)

    def test_no_overwriting_archive(self):
        self.build(); before=(self.dir/'bundle.tar').read_bytes()
        with self.assertRaisesRegex(p.Refuse,'archive already exists'):self.build()
        self.assertEqual((self.dir/'bundle.tar').read_bytes(),before)

    def test_emitted_archive_tamper(self):
        raw,c,l=fixture(self.dir); dg=p.digest_bytes(raw); media,cf,ls=p.manifest_info(raw,dg)
        # Corrupt source after initial check before archive writing; emitted verification catches it.
        original=p.tar_entry
        def tamper(tar,name,data):
            if name==ls[0].name:data.write_bytes(b'X'*data.stat().st_size)
            return original(tar,name,data)
        with patch.object(p,'tar_entry',side_effect=tamper):
            with self.assertRaisesRegex(p.Refuse,'archive blob checksum'):p.build_archive(self.dir/'bundle.tar',raw,c,l,digest=dg,labels=LABELS)
        self.assertFalse((self.dir/'bundle.tar').exists())


class FakeResponse:
    def __init__(self,status,body=b'',headers=None,exception=None):
        self.status=status;self.body=io.BytesIO(body);self.headers=headers or {};self.exception=exception
    def getheader(self,k):return self.headers.get(k)
    def read1(self,n):
        if self.exception:raise self.exception
        return self.body.read(n)
    def close(self):pass


class RegistryTests(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory(); self.addCleanup(self.tmp.cleanup);self.dir=pathlib.Path(self.tmp.name)
        self.responses=[];self.calls=[];self.delays=[];self.logs=[]
        outer=self
        class Conn:
            def __init__(self,host,**kwargs):self.host=host
            def request(self,method,path,headers):outer.calls.append((self.host,method,path,headers))
            def getresponse(self):
                x=outer.responses.pop(0)
                if isinstance(x,Exception):raise x
                return x
            def close(self):pass
        self.registry=p.Registry(time.monotonic()+120,connect=Conn,sleep=self.delays.append,report=self.logs.append)
        self.registry.bearer='UNPRINTED_FAKE_BEARER'
        self.body=b'blob-bytes';self.digest=p.digest_bytes(self.body)
        self.d=p.Descriptor(self.digest,len(self.body),'application/vnd.oci.image.layer.v1.tar+gzip')
        self.dest=self.dir/'blob'

    def download(self):self.registry.blob(self.d,self.dest)

    def good(self):return FakeResponse(200,self.body,{'Content-Length':str(len(self.body))})

    def test_retry_timeout_and_503(self):
        self.responses=[TimeoutError(),FakeResponse(503),self.good()];self.download()
        self.assertEqual(self.dest.read_bytes(),self.body);self.assertEqual(len(self.calls),3);self.assertEqual(len(self.delays),2)

    def test_retry_short_body(self):
        self.responses=[FakeResponse(200,self.body[:3]),self.good()];self.download()
        self.assertEqual(self.dest.read_bytes(),self.body);self.assertEqual(len(self.calls),2)

    def test_reject_401_no_retry(self):
        self.responses=[FakeResponse(401),self.good()]
        with self.assertRaisesRegex(p.Refuse,'registry refused'):self.download()
        self.assertEqual(len(self.calls),1);self.assertFalse(self.dest.exists())

    def test_reject_tls_verify_no_retry(self):
        self.responses=[ssl.SSLCertVerificationError('fake!'),self.good()]
        with self.assertRaisesRegex(p.Refuse,'TLS verification'):self.download()
        self.assertEqual(len(self.calls),1)

    def test_no_retry_digest_mismatch_and_no_partial(self):
        self.responses=[FakeResponse(200,b'bad'+self.body[3:]), self.good()]
        with self.assertRaisesRegex(p.Refuse,'digest mismatch'):self.download()
        self.assertEqual(len(self.calls),1);self.assertFalse(self.dest.exists());self.assertFalse(self.dest.with_name('blob.part').exists())

    def test_max_attempts(self):
        self.responses=[TimeoutError() for _ in range(p.ATTEMPTS)]
        with self.assertRaisesRegex(p.Refuse,'retry budget'):self.download()
        self.assertEqual(len(self.calls),p.ATTEMPTS)

    def test_redirect_strips_authorization_and_sanitizes_logs(self):
        self.responses=[FakeResponse(307,headers={'Location':'https://pkg-containers.githubusercontent.com/blob?secret=SIGNATURE'}),self.good()]
        self.download();self.assertIn('Authorization',self.calls[0][3]);self.assertNotIn('Authorization',self.calls[1][3])
        self.assertNotIn('UNPRINTED_FAKE_BEARER',' '.join(self.logs));self.assertNotIn('SIGNATURE',' '.join(self.logs))

    def test_unknown_redirect_rejected(self):
        self.responses=[FakeResponse(307,headers={'Location':'https://evil.invalid/foo'}),self.good()]
        with self.assertRaisesRegex(p.Refuse,'CDN host'):self.download()
        self.assertEqual(len(self.calls),1)

    def test_no_http_or_userinfo(self):
        for url in ('http://pkg-containers.githubusercontent.com/x','https://foo@pkg-containers.githubusercontent.com/x','https://ghcr.io:444/v2/ishee11/poc/blobs/'+self.digest):
            with self.assertRaises(p.Refuse):p.parse_url(url,'blob')

    def test_retry_after_excess_refused(self):
        self.responses=[FakeResponse(429,headers={'Retry-After':'99999'}),self.good()]
        with self.assertRaisesRegex(p.Refuse,'delay exceeds budget'):self.download()
        self.assertEqual(len(self.calls),1)

    def test_no_token_redirect(self):
        self.responses=[FakeResponse(307,headers={'Location':'https://pkg-containers.githubusercontent.com/token'})]
        with self.assertRaisesRegex(p.Refuse,'unexpected token/manifest redirect'):self.registry.login(self.dir)
        self.assertFalse((self.dir/'anonymous-response.tmp').exists())

    def test_anonymous_token_removed_no_token_logs(self):
        self.responses=[FakeResponse(200,b'{"token":"UNPRINTED_TOKEN"}')];self.registry.login(self.dir)
        self.assertEqual(self.registry.bearer,'UNPRINTED_TOKEN');self.assertFalse((self.dir/'anonymous-response.tmp').exists())
        self.assertNotIn('UNPRINTED_TOKEN',' '.join(self.logs));self.assertNotIn('Authorization',self.calls[0][3])

    def test_total_deadline(self):
        self.registry.deadline=time.monotonic()-1
        with self.assertRaisesRegex(p.Refuse,'deadline exhausted'):self.download()
        self.assertFalse(self.calls)

if __name__=='__main__':unittest.main(verbosity=2)
