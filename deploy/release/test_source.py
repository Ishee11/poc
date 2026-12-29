"""Model authorized public GitHub responses; no online access, no private token."""
import hashlib
import json
import unittest
from unittest.mock import patch
from urllib.parse import urlsplit
import poker_release as r
from test_release import SHA,TREE,SCHEMA


class Source(unittest.TestCase):
    def setUp(self):
        self.body={"web/index.html":b"index","web/sw.js":b"worker"}
        self.assets=[hashlib.sha256(v).hexdigest() for v in self.body.values()]
        self.branch={"name":"dev","commit":{"sha":SHA,"commit":{"tree":{"sha":TREE}}}}
        self.tree={"truncated":False,"sha":TREE,"tree":[{"path":"internal/infra/postgres/migrations","type":"tree","sha":SCHEMA}]}
        for p,b in self.body.items():
            oid=hashlib.sha1(f"blob {len(b)}\0".encode()+b).hexdigest()
            self.tree["tree"].append({"path":p,"type":"blob","sha":oid})
        self.run={"id":911,"event":"push","head_sha":SHA,"head_branch":"dev","head_repository":{"full_name":"Ishee11/poc"},
                  "status":"completed","conclusion":"success"}
        self.jobs=[{"name":n,"conclusion":"success"} for n in ("lint","test","web-check","release-contract")]
    def fetch(self,url,**_):
        if url.startswith(r.GITHUB_RAW): return self.body[url.split(SHA+"/")[1]]
        if "/branches/" in url: v=self.branch
        elif "/git/trees/" in url: v=self.tree
        elif "/actions/workflows/" in url: v={"workflow_runs":[self.run]}
        elif "/actions/runs/911/jobs" in url: v={"jobs":self.jobs}
        else: raise AssertionError(url)
        return json.dumps(v).encode()
    def proof(self):
        with patch.object(r,"get_official",self.fetch):
            return r.source_proof("dev",SHA,TREE,self.assets,[SCHEMA])
    def test_exact_trusted_source(self): self.assertEqual(self.proof(),SCHEMA)
    def test_stale_branch(self):
        self.branch["commit"]["sha"]="f"*40
        with self.assertRaises(r.Refused): self.proof()
    def test_truncated_source_tree(self):
        self.tree["truncated"]=True
        with self.assertRaises(r.Refused): self.proof()
    def test_real_blob_required(self):
        self.body["web/index.html"]=b"another page"
        with self.assertRaises(r.Refused): self.proof()
    def test_failed_or_untrusted_ci(self):
        for k,bad in (("event","pull_request"),("head_sha","f"*40),("head_repository",{"full_name":"someone/fork"}),
                    ("conclusion","failed"),("status","in_progress")):
            original=self.run[k];self.run[k]=bad
            with self.subTest(k=k), self.assertRaises(r.Refused): self.proof()
            self.run[k]=original
    def test_required_jobs_cannot_be_skipped(self):
        self.jobs[-1]["conclusion"]="skipped"
        with self.assertRaises(r.Refused): self.proof()
    def test_real_schema_matches_allowlist(self):
        self.tree["tree"][0]["sha"]="e"*40
        with self.assertRaises(r.Refused): self.proof()
