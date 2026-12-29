"""Execute the real apply scripts against local stubs; no network, keys or host access."""
import hashlib
import pathlib
import subprocess
import tempfile
import textwrap
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]
SHA = "a"*40
TREE = "b"*40
DIGEST = "sha256:"+"c"*64
BUNDLE = b"fixture OCI stream without real image data\x00\xff"
BUNDLE_SHA = hashlib.sha256(BUNDLE).hexdigest()
RUN_ID = "123456"
ATTEMPT = "2"
ARTIFACT_ID = "987654"
SECRET_PLACEHOLDERS = {"KNOWN_HOSTS": "fixture-known-placeholder", "DEPLOY_KEY": "fixture-key-placeholder",
                       "RELAY_KNOWN_HOSTS":"fixture-relay-known-placeholder","RELAY_KEY":"fixture-relay-key-placeholder"}


def apply_job(phase):
    return (ROOT/".github"/"workflows"/f"deploy-{phase}.yml").read_text().split("\n  apply:\n",1)[1]


class ApplyWorkflow(unittest.TestCase):
    def exercise(self, phase, **overrides):
        branch = "dev" if phase == "dev" else "master"
        with tempfile.TemporaryDirectory() as td:
            p = pathlib.Path(td)
            # The gh stub never talks to GitHub. Verify the four secret values
            # were removed before the external API and SSH child processes.
            (p/"gh").write_text('''#!/bin/sh
test -z "${KNOWN_HOSTS+x}${DEPLOY_KEY+x}${RELAY_KNOWN_HOSTS+x}${RELAY_KEY+x}" || exit 99
test "$1" = api && test "$2" = "repos/Ishee11/poc/git/ref/heads/$BRANCH" || exit 99
echo "$REMOTE_SHA"
''')
            # ssh -G only prints the local effective OpenSSH configuration; it
            # does not connect. This catches accidental pin fallback, -W usage,
            # wrong keys, and real parser errors without touching either server.
            (p/"ssh").write_text('''#!/bin/sh
set -eu
test -z "${KNOWN_HOSTS+x}${DEPLOY_KEY+x}${RELAY_KNOWN_HOSTS+x}${RELAY_KEY+x}${GH_TOKEN+x}"
test "$#" = 5 && test "$1" = -F && test "$3" = -T && test "$4" = poker-deployment
d=$(dirname "$2")
test "$(cat "$d/known")" = fixture-known-placeholder
test "$(cat "$d/key")" = fixture-key-placeholder
test "$(cat "$d/relay-known")" = fixture-relay-known-placeholder
test "$(cat "$d/relay-key")" = fixture-relay-key-placeholder
for f in config known key relay-known relay-key; do test "$(stat -c %a "$d/$f")" = 600; done
target=$(/usr/bin/ssh -G -F "$2" poker-deployment 2>/dev/null)
relay=$(/usr/bin/ssh -G -F "$2" poker-relay 2>/dev/null)
test_cfg() { printf '%s\\n' "$1" | grep -Fx "$2" >/dev/null; }
for cfg in "$target" "$relay"; do
    for option in 'user root' 'port 22' 'batchmode yes' 'identitiesonly yes' 'forwardagent no' 'clearallforwardings yes' 'globalknownhostsfile /dev/null' 'hostkeyalgorithms ssh-ed25519'; do
        test_cfg "$cfg" "$option"
    done
    printf '%s\\n' "$cfg" | grep -Eq '^stricthostkeychecking (yes|true)$'
done
test_cfg "$target" 'hostname example.invalid'
test_cfg "$target" 'hostkeyalias poker-deployment'
test_cfg "$target" "identityfile $d/key"
test_cfg "$target" "userknownhostsfile $d/known"
test_cfg "$target" "proxycommand /usr/bin/ssh -F $d/config -T poker-relay relay"
test_cfg "$relay" 'hostname relay.invalid'
test_cfg "$relay" 'hostkeyalias poker-relay'
test_cfg "$relay" "identityfile $d/relay-key"
test_cfg "$relay" "userknownhostsfile $d/relay-known"
if printf '%s\\n' "$relay" | grep '^proxycommand ' | grep -qv '^proxycommand none$'; then exit 99; fi
printf '%s\\n' "$5" > "$SSH_CALL"
if [ "$BRANCH" = dev ]; then cat > "$SSH_STREAM"; fi
''')
            for n in ("gh","ssh"):
                (p/n).chmod(0o700)
            bundle_dir = p/"poker-dev-download"
            bundle_dir.mkdir(mode=0o700)
            (bundle_dir/"verified.tar").write_bytes(BUNDLE)
            env={"PATH": str(p)+":/usr/bin:/bin", "GITHUB_REPOSITORY":"Ishee11/poc",
                 "GITHUB_REF":"refs/heads/"+branch, "GITHUB_SHA":SHA,"REMOTE_SHA":SHA,
                 "TREE":TREE,"DIGEST":DIGEST,"HOST":"example.invalid","RELAY_HOST":"relay.invalid",
                 "GH_TOKEN":"fixture-gh-token", "BRANCH":branch,"SSH_CALL":str(p/"ssh-called"),
                 "SSH_STREAM":str(p/"ssh-stream"), "RUNNER_TEMP":str(p),
                 "GITHUB_RUN_ID":RUN_ID,"GITHUB_RUN_ATTEMPT":ATTEMPT,"BUILD_ATTEMPT":ATTEMPT,
                 "ARTIFACT_ID":ARTIFACT_ID,"BUNDLE_BYTES":str(len(BUNDLE)),"BUNDLE_SHA":BUNDLE_SHA,
                 **SECRET_PLACEHOLDERS,**overrides}
            script=textwrap.dedent(apply_job(phase).rsplit("        run: |\n",1)[1])
            run=subprocess.run(["/bin/bash","-c",script],env=env,capture_output=True,text=True,timeout=10)
            called=(p/"ssh-called").read_text().strip() if (p/"ssh-called").exists() else None
            if phase == "dev" and called is not None:
                self.assertEqual((p/"ssh-stream").read_bytes(), BUNDLE)
            for value in SECRET_PLACEHOLDERS.values():
                self.assertNotIn(value,run.stdout+run.stderr)
            return run,called

    def test_environment_fixed_and_secrets_only_in_apply_job(self):
        for phase in ("dev","prod"):
            with self.subTest(phase=phase):
                job=apply_job(phase)
                self.assertIn(f"environment: poker-{phase}\n",job)
                if phase == "prod":
                    self.assertIn("permissions: { contents: read }",job)
                    self.assertNotIn("uses:",job)
                else:
                    self.assertIn("permissions: { contents: read, actions: read }",job)
                    self.assertNotIn("actions/checkout",job)
                    self.assertEqual(job.count("uses:"),1)
                    self.assertIn("artifact-ids: ${{ steps.candidate.outputs.artifact_id }}",job)
                    self.assertIn("skip-decompress: true",job)
                for label,secret in (("KNOWN_HOSTS","POKER_CD_KNOWN_HOSTS"),("DEPLOY_KEY","POKER_CD_SSH_KEY"),
                                     ("RELAY_KNOWN_HOSTS","POKER_CD_RELAY_KNOWN_HOSTS"),("RELAY_KEY","POKER_CD_RELAY_SSH_KEY")):
                    self.assertIn(f"{label}: ${{{{ secrets.{secret} }}}}",job)
                self.assertIn("RELAY_HOST: ${{ vars.POKER_CD_RELAY_HOST }}",job)

    def test_exact_commands_pinned_two_ssh_legs_and_no_credentials_in_environment(self):
        for phase,cmd in (("dev",f"deploy-stream {SHA} {TREE} {DIGEST} {RUN_ID} {ATTEMPT} {ARTIFACT_ID} {BUNDLE_SHA} {len(BUNDLE)}"),("prod",f"promote {SHA} {TREE}")):
            with self.subTest(phase=phase):
                run,called=self.exercise(phase)
                self.assertEqual(run.returncode,0,run.stderr)
                self.assertEqual(called,cmd)

    def test_empty_environment_credentials_fail_closed(self):
        for phase in ("dev","prod"):
            for field,name in (("KNOWN_HOSTS","POKER_CD_KNOWN_HOSTS"),("DEPLOY_KEY","POKER_CD_SSH_KEY"),
                               ("HOST","POKER_CD_HOST"),("RELAY_HOST","POKER_CD_RELAY_HOST"),
                               ("RELAY_KNOWN_HOSTS","POKER_CD_RELAY_KNOWN_HOSTS"),("RELAY_KEY","POKER_CD_RELAY_SSH_KEY")):
                with self.subTest(phase=phase,field=field):
                    run,called=self.exercise(phase,**{field:""})
                    self.assertNotEqual(run.returncode,0)
                    self.assertIn(name,run.stdout)
                    self.assertIsNone(called)

    def test_stale_wrong_branch_and_invalid_digest_do_not_reach_ssh(self):
        for phase in ("dev","prod"):
            for overrides in ({"REMOTE_SHA":"f"*40},{"GITHUB_REF":"refs/heads/another"}):
                with self.subTest(phase=phase,overrides=overrides):
                    run,called=self.exercise(phase,**overrides)
                    self.assertNotEqual(run.returncode,0)
                    self.assertIsNone(called)
        run,called=self.exercise("dev",DIGEST="latest")
        self.assertNotEqual(run.returncode,0)
        self.assertIsNone(called)

    def test_host_configuration_injection_or_same_host_refused(self):
        for phase in ("dev","prod"):
            for overrides in ({"HOST":"example.invalid\nProxyCommand untrusted"},
                              {"RELAY_HOST":"relay.invalid # comment"},
                              {"RELAY_HOST":"example.invalid"}):
                with self.subTest(phase=phase,overrides=overrides):
                    run,called=self.exercise(phase,**overrides)
                    self.assertNotEqual(run.returncode,0)
                    self.assertIsNone(called)

    def test_artifact_drift_or_wrong_attempt_never_reaches_ssh(self):
        for overrides in ({"BUILD_ATTEMPT":"1"}, {"ARTIFACT_ID":"1,2"}, {"BUNDLE_BYTES":"134217729"},
                          {"BUNDLE_BYTES":str(len(BUNDLE)+1)}, {"BUNDLE_SHA":"0"*64}, {"GITHUB_RUN_ID":"123;id"}):
            with self.subTest(overrides=overrides):
                run,called=self.exercise("dev",**overrides)
                self.assertNotEqual(run.returncode,0)
                self.assertIsNone(called)
