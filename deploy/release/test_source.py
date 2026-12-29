"""Model authorized public GitHub responses; no online access, no private token."""
import base64
import hashlib
import json
import unittest
from unittest.mock import patch
import poker_release as r
from test_release import SHA,TREE,SCHEMA


class Source(unittest.TestCase):
    def setUp(self):
        self.body={"web/index.html":b"index","web/sw.js":b"worker"}
        self.blobs={}
        self.calls=[]
        self.assets=[hashlib.sha256(v).hexdigest() for v in self.body.values()]
        self.branch={"name":"dev","commit":{"sha":SHA,"commit":{"tree":{"sha":TREE}}}}
        self.tree={"truncated":False,"sha":TREE,"tree":[{"path":"internal/infra/postgres/migrations","type":"tree","sha":SCHEMA}]}
        for p,b in self.body.items():
            oid=hashlib.sha1(f"blob {len(b)}\0".encode()+b).hexdigest()
            self.tree["tree"].append({"path":p,"type":"blob","sha":oid,"size":len(b)})
            self.blobs[oid]={"sha":oid,"size":len(b),"encoding":"base64",
                             "content":base64.b64encode(b).decode("ascii")+"\n"}
        self.run={"id":911,"event":"push","head_sha":SHA,"head_branch":"dev","head_repository":{"full_name":"Ishee11/poc"},
                  "status":"completed","conclusion":"success"}
        self.jobs=[{"name":n,"conclusion":"success"} for n in ("lint","test","web-check","release-contract")]
    def fetch(self,url,**opts):
        self.calls.append((url,opts))
        self.assertTrue(url.startswith(r.GITHUB_API+"/"),"unexpected source host")
        if "/branches/" in url: v=self.branch
        elif "/git/trees/" in url: v=self.tree
        elif "/git/blobs/" in url: v=self.blobs[url.rsplit("/",1)[-1]]
        elif "/actions/workflows/" in url: v={"workflow_runs":[self.run]}
        elif "/actions/runs/911/jobs" in url: v={"jobs":self.jobs}
        else: raise AssertionError(url)
        return json.dumps(v).encode()
    def proof(self):
        with patch.object(r,"get_official",self.fetch):
            return r.source_proof("dev",SHA,TREE,self.assets,[SCHEMA])
    def test_exact_trusted_source(self):
        self.assertEqual(self.proof(),SCHEMA)
        blob_calls=[(url,opts) for url,opts in self.calls if "/git/blobs/" in url]
        self.assertEqual([url for url,_ in blob_calls],
                         [r.GITHUB_API+"/git/blobs/"+entry["sha"] for entry in self.tree["tree"][1:]])
        self.assertTrue(all(opts["maximum"]==r.SOURCE_BLOB_RESPONSE_MAX for _,opts in blob_calls))
        # Branch, tree, both immutable blobs and CI use a single chain budget.
        self.assertEqual(len({opts["deadline"] for _,opts in self.calls}),1)
        self.assertEqual(len(self.calls),6)
    def test_stream_source_proof_returns_official_fingerprints_not_caller_labels(self):
        with patch.object(r,"get_official",self.fetch):
            self.assertEqual(r.source_proof("dev",SHA,TREE,None,[SCHEMA]),(SCHEMA,self.assets))
        self.assertEqual(len(self.calls),6)
    def test_stale_branch(self):
        self.branch["commit"]["sha"]="f"*40
        with self.assertRaises(r.Refused): self.proof()
    def test_truncated_source_tree(self):
        self.tree["truncated"]=True
        with self.assertRaises(r.Refused): self.proof()
    def test_real_blob_required(self):
        oid=self.tree["tree"][1]["sha"]
        self.blobs[oid]["content"]=base64.b64encode(b"other").decode("ascii")
        with self.assertRaisesRegex(r.Refused,"disagree with official commit"): self.proof()

    def test_blob_response_sha_encoding_and_size_are_strict(self):
        oid=self.tree["tree"][1]["sha"]
        blob=self.blobs[oid]
        for k,bad in (("sha","f"*40),("encoding","utf-8"),("size",True),("size",5.0),
                      ("size",-1),("size",4),("size",r.SOURCE_ASSET_MAX+1),
                      ("truncated",True),("content",None)):
            with self.subTest(field=k,bad=bad),patch.dict(blob,{k:bad}),self.assertRaises(r.Refused):
                self.proof()

    def test_invalid_or_truncated_base64_is_rejected(self):
        oid=self.tree["tree"][1]["sha"]
        valid=self.blobs[oid]["content"].strip("\n")
        # First asset has 5 bytes with one padding character; alter its unused
        # bits without changing decoded bytes, then reject noncanonical encoding.
        alphabet="ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
        noncanonical=valid[:-2]+alphabet[alphabet.index(valid[-2])+1]+"="
        self.assertEqual(base64.b64decode(noncanonical),self.body["web/index.html"])
        for bad in (valid[:-1],valid+"=",valid[:2]+" "+valid[2:],valid[:2]+"\t"+valid[2:],
                    valid[:2]+"\r"+valid[2:],valid[:2]+"!"+valid[3:],"é"+valid[1:],noncanonical):
            with self.subTest(bad=bad),patch.dict(self.blobs[oid],{"content":bad}),self.assertRaises(r.Refused):
                self.proof()

    def test_decoded_length_must_agree_even_with_same_base64_length(self):
        oid=self.tree["tree"][1]["sha"]
        # 4, 5 and 6 decoded bytes each occupy eight base64 characters.
        for raw in (b"four", b"worker"):
            with self.subTest(raw=raw),patch.dict(self.blobs[oid],{"content":base64.b64encode(raw).decode()}),self.assertRaisesRegex(r.Refused,"length or encoding mismatch"):
                self.proof()

    def test_git_hub_line_breaks_and_crlf_are_allowed(self):
        oid=self.tree["tree"][1]["sha"]
        encoded=self.blobs[oid]["content"].strip("\n")
        for newline in ("\n","\r\n"):
            with self.subTest(newline=newline),patch.dict(self.blobs[oid],{"content":encoded[:4]+newline+encoded[4:]+newline}):
                self.assertEqual(self.proof(),SCHEMA)

    def test_nonblob_or_invalid_tree_sha_or_size_refused_before_blob_request(self):
        entry=self.tree["tree"][1]
        for k,bad in (("type","tree"),("sha","../branches/dev"),("sha","https://else.invalid"),
                      ("size",True),("size",-1),("size",r.SOURCE_ASSET_MAX+1)):
            self.calls.clear()
            with self.subTest(field=k,bad=bad),patch.dict(entry,{k:bad}),self.assertRaisesRegex(r.Refused,"tree entry invalid"):
                self.proof()
            self.assertEqual(len(self.calls),2)
        self.calls.clear()
        self.tree["tree"].pop(1)
        with self.assertRaisesRegex(r.Refused,"tree entry invalid"): self.proof()
        self.assertEqual(len(self.calls),2)

    def test_exact_git_oid_but_different_image_sha256_refused(self):
        self.assets[0]="f"*64
        with self.assertRaisesRegex(r.Refused,"disagree with official commit"): self.proof()

    def test_both_image_assets_required(self):
        self.assets.pop()
        with self.assertRaisesRegex(r.Refused,"fingerprints missing"): self.proof()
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
