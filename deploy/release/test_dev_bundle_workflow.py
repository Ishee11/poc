"""Run actual inline DEV artifact guards against local fixtures, never SSH/network."""
import hashlib
import json
import pathlib
import stat
import subprocess
import tempfile
import textwrap
import unittest
import zipfile

ROOT = pathlib.Path(__file__).resolve().parents[2]
WORKFLOW = (ROOT / '.github/workflows/deploy-dev.yml').read_text()
PAYLOAD = b'fixture-OCI-bundle\0\xff'
SHA = 'a' * 40
TREE = 'b' * 40
DIGEST = 'sha256:' + 'c' * 64
BUNDLE_SHA = hashlib.sha256(PAYLOAD).hexdigest()
RUN = '123456'
ATTEMPT = '2'
ARTIFACT = '987654'


def name_for(run=RUN, attempt=ATTEMPT, sha=SHA, tree=TREE, digest=DIGEST, bundle_sha=BUNDLE_SHA, bytes_=len(PAYLOAD)):
    return 'poker-dev-v1-' + hashlib.sha256(f'{run} {attempt} {sha} {tree} {digest} {bundle_sha} {bytes_}'.encode('ascii')).hexdigest()


def step_script(name):
    s = WORKFLOW.split(f'      - name: {name}\n', 1)[1]
    return textwrap.dedent(s.split('        run: |\n',1)[1].split('\n      - name:',1)[0])


class MetadataGuard(unittest.TestCase):
    def run_guard(self, overrides=None, metadata_overrides=None, workflow_overrides=None):
        with tempfile.TemporaryDirectory() as td:
            d = pathlib.Path(td)
            # Exact official artifact get API response; no real gh login or network.
            (d/'gh').write_text('''#!/bin/sh
set -eu
test "$#" = 2 && test "$1" = api && test "$2" = "repos/Ishee11/poc/actions/artifacts/$ARTIFACT_ID"
test -z "${KNOWN_HOSTS+x}${DEPLOY_KEY+x}${RELAY_KNOWN_HOSTS+x}${RELAY_KEY+x}"
printf '%s' "$METADATA"
''')
            (d/'gh').chmod(0o700)
            data={'id':int(ARTIFACT),'name':name_for(),'expired':False,'size_in_bytes':len(PAYLOAD)+200,
                  'workflow_run':{'id':int(RUN),'head_sha':SHA,'head_branch':'dev'}}
            if metadata_overrides: data.update(metadata_overrides)
            if workflow_overrides: data['workflow_run'].update(workflow_overrides)
            env={'PATH':str(d)+':/usr/bin:/bin','GITHUB_REPOSITORY':'Ishee11/poc','GITHUB_REF':'refs/heads/dev',
                 'GITHUB_SHA':SHA,'TREE':TREE,'DIGEST':DIGEST,'BUNDLE_SHA':BUNDLE_SHA,'BUNDLE_BYTES':str(len(PAYLOAD)),
                 'GITHUB_RUN_ID':RUN,'GITHUB_RUN_ATTEMPT':ATTEMPT,'BUILD_ATTEMPT':ATTEMPT,'ARTIFACT_ID':ARTIFACT,
                 'ARTIFACT_NAME':name_for(),'METADATA':json.dumps(data),'RUNNER_TEMP':str(d),'GITHUB_OUTPUT':str(d/'out')}
            if overrides: env.update(overrides)
            result=subprocess.run(['/bin/bash','-c',step_script('Validate exact same-attempt artifact metadata')],
                                  env=env,capture_output=True,text=True,timeout=10)
            out=(d/'out').read_text() if (d/'out').exists() else None
            directory=(d/'poker-dev-download')
            return result,out,(stat.S_IMODE(directory.stat().st_mode) if directory.exists() else None)

    def test_exact_metadata_and_private_directory(self):
        run,out,mode=self.run_guard()
        self.assertEqual(run.returncode,0,run.stderr)
        self.assertEqual(out,f'artifact_id={ARTIFACT}\nzip_bytes={len(PAYLOAD)+200}\n')
        self.assertEqual(mode,0o700)

    def test_wrong_attempt_rejects_cached_artifact(self):
        run,out,mode=self.run_guard({'BUILD_ATTEMPT':'1'})
        self.assertNotEqual(run.returncode,0); self.assertIsNone(out); self.assertIsNone(mode)
        self.assertIn('Re-run all jobs',run.stdout)

    def test_metadata_wrong_identity_never_outputs_id(self):
        for meta,flow in [({'id':1},None),({'name':'other-artifact'},None),({'expired':True},None),({'size_in_bytes':0},None),
                          ({'size_in_bytes':2**30},None),(None,{'id':1}),(None,{'head_sha':'f'*40}),(None,{'head_branch':'master'})]:
            with self.subTest(meta=meta,flow=flow):
                run,out,mode=self.run_guard(metadata_overrides=meta,workflow_overrides=flow)
                self.assertNotEqual(run.returncode,0); self.assertIsNone(out); self.assertIsNone(mode)

    def test_malformed_identity_no_download(self):
        for bad in ({'GITHUB_REPOSITORY':'oops/other'},{'GITHUB_REF':'refs/heads/master'}, {'ARTIFACT_ID':'1,2'},
                    {'ARTIFACT_NAME':name_for(attempt='1')}, {'DIGEST':'latest'}, {'BUNDLE_BYTES':'134217729'},
                    {'BUNDLE_SHA':'0'*64},{'GITHUB_RUN_ID':'0123456'}, {'BUNDLE_BYTES':'00'}):
            with self.subTest(bad=bad):
                run,out,mode=self.run_guard(overrides=bad)
                self.assertNotEqual(run.returncode,0);self.assertIsNone(out);self.assertIsNone(mode)


class ZipGuard(unittest.TestCase):
    def verify(self, entries=None, overrides=None, extra_path=False, symlink=False, chmod=0o700):
        with tempfile.TemporaryDirectory() as td:
            root=pathlib.Path(td); d=root/'poker-dev-download'; d.mkdir(mode=0o700);d.chmod(chmod)
            real=d/'downloaded.zip'
            if symlink:real=root/'downloaded.zip';(d/'unsafe.zip').symlink_to(real)
            with zipfile.ZipFile(real,'w',compression=zipfile.ZIP_STORED) as z:
                for name, mode, body in entries or [('bundle.tar',stat.S_IFREG,PAYLOAD)]:
                    info=zipfile.ZipInfo(name);info.external_attr=(mode|0o600)<<16;info.create_system=3
                    z.writestr(info,body)
            if extra_path:(d/'unexpected').write_bytes(b'extra')
            env={'PATH':'/usr/bin:/bin','BUNDLE_SHA':BUNDLE_SHA,'BUNDLE_BYTES':str(len(PAYLOAD)),
                 'ZIP_BYTES':str(real.stat().st_size),'RUNNER_TEMP':str(root)}
            if overrides:env.update(overrides)
            result=subprocess.run(['/bin/bash','-c',step_script('Verify and extract only the bounded OCI file')],
                                  env=env,capture_output=True,text=True,timeout=10)
            output=d/'verified.tar'
            data=output.read_bytes() if output.exists() else None
            partial=(d/'verified.tar.part').exists()
            return result,data,partial

    def test_exact_only_file(self):
        run,data,partial=self.verify()
        self.assertEqual(run.returncode,0,run.stderr);self.assertEqual(data,PAYLOAD);self.assertFalse(partial)

    def test_deny_zip_traversal_wrong_path_and_symlink(self):
        for name,mode in [('../bundle.tar',stat.S_IFREG),('/bundle.tar',stat.S_IFREG),('nested/bundle.tar',stat.S_IFREG),
                          ('bundle.tar',stat.S_IFLNK),('bundle.tar',stat.S_IFIFO),('bundle.tar/',stat.S_IFDIR)]:
            run,data,partial=self.verify([(name,mode,PAYLOAD)])
            self.assertNotEqual(run.returncode,0);self.assertIsNone(data);self.assertFalse(partial)

    def test_multiple_entries_denied(self):
        run,data,partial=self.verify([('bundle.tar',stat.S_IFREG,PAYLOAD),('unrelated',stat.S_IFREG,b'X')])
        self.assertNotEqual(run.returncode,0);self.assertIsNone(data);self.assertFalse(partial)

    def test_raw_hash_and_size_must_match(self):
        for bad in ({'BUNDLE_SHA':'f'*64}, {'BUNDLE_BYTES':str(len(PAYLOAD)+1)}, {'BUNDLE_BYTES':'134217729'}, {'ZIP_BYTES':'1'}):
            run,data,partial=self.verify(overrides=bad)
            self.assertNotEqual(run.returncode,0);self.assertIsNone(data);self.assertFalse(partial)

    def test_nonprivate_symlink_or_extra_input_denied(self):
        for kwargs in ({'chmod':0o755},{'symlink':True},{'extra_path':True}):
            run,data,partial=self.verify(**kwargs)
            self.assertNotEqual(run.returncode,0);self.assertIsNone(data);self.assertFalse(partial)

    def test_pins_scope_and_upload_contract(self):
        self.assertIn('actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9',WORKFLOW)
        self.assertIn('actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333',WORKFLOW)
        self.assertIn('retention-days: 1',WORKFLOW)
        self.assertIn('compression-level: 0',WORKFLOW)
        self.assertIn('overwrite: false',WORKFLOW)
        self.assertIn('skip-decompress: true',WORKFLOW)
        self.assertIn('digest-mismatch: error',WORKFLOW)
        build=WORKFLOW.split('\n  build-dev:',1)[1].split('\n  apply:',1)[0]
        self.assertNotIn('secrets.',build)
        self.assertIn('artifact_id: ${{ steps.upload.outputs.artifact-id }}',build)
        self.assertEqual(WORKFLOW.count('deploy-stream $GITHUB_SHA'),1)


if __name__ == '__main__': unittest.main(verbosity=2)
