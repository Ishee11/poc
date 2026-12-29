"""Exercise the actual inline apply steps using synthetic credentials and local stubs only."""
import os
import pathlib
import subprocess
import tempfile
import textwrap
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]
SHA = "a"*40
TREE = "b"*40
DIGEST = "sha256:"+"c"*64
SECRET_PLACEHOLDERS = {"KNOWN_HOSTS": "fixture-known-placeholder", "DEPLOY_KEY": "fixture-key-placeholder"}


def apply_job(phase):
    return (ROOT/".github"/"workflows"/f"deploy-{phase}.yml").read_text().split("\n  apply:\n",1)[1]


class ApplyWorkflow(unittest.TestCase):
    def exercise(self, phase, **overrides):
        branch = "dev" if phase == "dev" else "master"
        with tempfile.TemporaryDirectory() as td:
            p = pathlib.Path(td)
            # Stubs never execute network commands and verify deploy credentials do not
            # leak into either the GitHub API or SSH child process environment.
            (p/"gh").write_text('''#!/bin/sh
test -z "${KNOWN_HOSTS+x}${DEPLOY_KEY+x}" || exit 99
test "$1" = api && test "$2" = "repos/Ishee11/poc/git/ref/heads/$BRANCH" || exit 99
echo "$REMOTE_SHA"
''')
            (p/"ssh").write_text('''#!/bin/sh
test -z "${KNOWN_HOSTS+x}${DEPLOY_KEY+x}${GH_TOKEN+x}" || exit 99
for arg do
    case "$arg" in
      UserKnownHostsFile=*) test -s "${arg#UserKnownHostsFile=}" || exit 99;;
      stage" "*|promote" "*) printf '%s\\n' "$arg" > "$SSH_CALL";;
    esac
done
''')
            for n in ("gh","ssh"):
                (p/n).chmod(0o700)
            env={"PATH": str(p)+":/usr/bin:/bin", "GITHUB_REPOSITORY":"Ishee11/poc",
                 "GITHUB_REF":"refs/heads/"+branch, "GITHUB_SHA":SHA,"REMOTE_SHA":SHA,
                 "TREE":TREE,"DIGEST":DIGEST,"HOST":"example.invalid",
                 "GH_TOKEN":"fixture-gh-token", "BRANCH":branch,"SSH_CALL":str(p/"ssh-called"),
                 **SECRET_PLACEHOLDERS,**overrides}
            script=textwrap.dedent(apply_job(phase).split("        run: |\n",1)[1])
            run=subprocess.run(["/bin/bash","-c",script],env=env,capture_output=True,text=True,timeout=10)
            called=(p/"ssh-called").read_text().strip() if (p/"ssh-called").exists() else None
            self.assertNotIn(SECRET_PLACEHOLDERS["KNOWN_HOSTS"],run.stdout+run.stderr)
            self.assertNotIn(SECRET_PLACEHOLDERS["DEPLOY_KEY"],run.stdout+run.stderr)
            return run,called

    def test_environment_fixed_and_secrets_only_in_apply_job(self):
        for phase in ("dev","prod"):
            with self.subTest(phase=phase):
                job=apply_job(phase)
                self.assertIn(f"environment: poker-{phase}\n",job)
                self.assertIn("permissions: { contents: read }",job)
                self.assertNotIn("uses:",job)
                self.assertIn("KNOWN_HOSTS: ${{ secrets.POKER_CD_KNOWN_HOSTS }}",job)
                self.assertIn("DEPLOY_KEY: ${{ secrets.POKER_CD_SSH_KEY }}",job)

    def test_exact_commands_and_credentials_removed_from_child_environment(self):
        for phase,cmd in (("dev",f"stage {SHA} {TREE} {DIGEST}"),("prod",f"promote {SHA} {TREE}")):
            with self.subTest(phase=phase):
                run,called=self.exercise(phase)
                self.assertEqual(run.returncode,0,run.stderr)
                self.assertEqual(called,cmd)

    def test_empty_environment_credentials_fail_closed(self):
        for phase in ("dev","prod"):
            for field,name in (("KNOWN_HOSTS","POKER_CD_KNOWN_HOSTS"),("DEPLOY_KEY","POKER_CD_SSH_KEY"),
                               ("HOST","POKER_CD_HOST")):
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
