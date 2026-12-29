"""Synthetic dev stream/provenance/OCI contracts; no network or Docker socket."""
import dataclasses
import datetime
import gzip
import hashlib
import io
import json
import os
import pathlib
import subprocess
import tarfile
import tempfile
import time
import unittest
from unittest.mock import patch, Mock

import poker_release as r
from test_release import SHA,TREE,SCHEMA,ASSETS,MASTER,ID,DIG,CONF,Engine


def encoded(doc):
    return json.dumps(doc,separators=(",",":"),sort_keys=True).encode("utf-8")


def sha(data):
    return "sha256:"+hashlib.sha256(data).hexdigest()


def blob_name(value):
    return "blobs/sha256/"+value.split(":",1)[1]


def desc(data,media):
    return {"mediaType":media,"digest":sha(data),"size":len(data)}


def raw_layer():
    f=io.BytesIO()
    with tarfile.open(fileobj=f,mode="w",format=tarfile.USTAR_FORMAT) as t:
        body=b"synthetic layer content"
        h=tarfile.TarInfo("fixture.txt");h.size=len(body)
        t.addfile(h,io.BytesIO(body))
    return f.getvalue()


def fixture(*,bad_diff=False,bad_labels=False,bad_platform=False,descriptor_size=False,
            foreign_url=False,duplicate_layer=False):
    layer=raw_layer(); compressed=gzip.compress(layer,mtime=0)
    config={"architecture":"arm64" if bad_platform else "amd64","os":"linux",
            "config":{"Labels":{"org.opencontainers.image.revision":MASTER if bad_labels else SHA,
                                "io.poker.tree":TREE,"io.poker.schema":SCHEMA,
                                "io.poker.index":ASSETS[0],"io.poker.sw":ASSETS[1]}},
            "rootfs":{"type":"layers","diff_ids":[DIG if bad_diff else sha(layer)]*(2 if duplicate_layer else 1)}}
    config_bytes=encoded(config)
    ld=desc(compressed,"application/vnd.docker.image.rootfs.diff.tar.gzip")
    if descriptor_size: ld["size"]+=1
    if foreign_url: ld["urls"]=["https://untrusted.invalid/layer"]
    mt="application/vnd.docker.distribution.manifest.v2+json"
    manifest=encoded({"schemaVersion":2,"mediaType":mt,
                      "config":desc(config_bytes,"application/vnd.docker.container.image.v1+json"),
                      "layers":[ld]*(2 if duplicate_layer else 1)})
    root=desc(manifest,mt); root["platform"]={"os":"linux","architecture":"amd64"}
    index=encoded({"schemaVersion":2,"mediaType":r.OCI_INDEX,"manifests":[root]})
    entries=[("oci-layout",encoded({"imageLayoutVersion":"1.0.0"})),("index.json",index),
             (blob_name(sha(manifest)),manifest),(blob_name(sha(config_bytes)),config_bytes),
             (blob_name(sha(compressed)),compressed)]
    return entries,sha(manifest),sha(config_bytes),sha(layer),layer,config_bytes


def tar_bytes(entries,*,symlink=None):
    f=io.BytesIO()
    with tarfile.open(fileobj=f,mode="w",format=tarfile.USTAR_FORMAT) as t:
        for name,body in entries:
            h=tarfile.TarInfo(name);h.size=len(body)
            if name==symlink:
                h.type=tarfile.SYMTYPE;h.linkname="/etc/passwd";h.size=0;t.addfile(h)
            else:t.addfile(h,io.BytesIO(body))
    return f.getvalue()


def spec_for(raw,manifest=DIG):
    return r.StreamSpec(manifest,1234,2,9876,hashlib.sha256(raw).hexdigest(),len(raw))


class Protocol(unittest.TestCase):
    def test_exact_stream_grammar_and_hashed_tuple_name(self):
        data=b"fixture"; spec=spec_for(data)
        cmd=f"deploy-stream {SHA} {TREE} {spec.manifest_digest} 1234 2 9876 {spec.bundle_sha} 7"
        self.assertEqual(r.parse_command("dev",cmd),("deploy-stream",SHA,TREE,spec))
        identity=f"1234 2 {SHA} {TREE} {spec.manifest_digest} {spec.bundle_sha} 7"
        self.assertEqual(r.artifact_name(spec,SHA,TREE),"poker-dev-v1-"+hashlib.sha256(identity.encode("ascii")).hexdigest())
        for role,bad in (("prod",cmd),("dev",cmd.replace(" 1234 "," 001234 ")),
                         ("dev",cmd+" /tmp/evil"),("dev",cmd.replace(" 9876 "," -1 ")),
                         ("dev",cmd[:-1]+str(r.STREAM_ARCHIVE_MAX+1)),("dev",cmd.replace(" 2 "," true ")),
                         ("dev",f"stage {SHA} {TREE} {DIG}"),("dev",cmd+"\n")):
            with self.subTest(role=role,cmd=bad),self.assertRaises(r.Refused):r.parse_command(role,bad)
        self.assertEqual(r.parse_command("prod",f"promote {MASTER} {TREE}"),("promote",MASTER,TREE,None))
        self.assertEqual(r.parse_command("dev",f"revert {SHA} {TREE}"),("revert",SHA,TREE,None))

    def test_exact_stream_fd_and_cleanup_on_refusal(self):
        with tempfile.TemporaryDirectory() as td:
            p=pathlib.Path(td); src=p/"input";dst=p/"received";raw=b"synthetic bytes"
            spec=spec_for(raw)
            for body,actual in ((raw[:-1],spec),(raw+b"!",spec),(b"x"*len(raw),spec)):
                src.write_bytes(body)
                with src.open("rb") as f,self.assertRaises(r.Refused):r.receive_bundle(actual,dst,time.monotonic()+1,f.fileno())
                self.assertFalse(dst.exists())
            src.write_bytes(raw)
            with src.open("rb") as f:r.receive_bundle(spec,dst,time.monotonic()+1,f.fileno())
            self.assertEqual(dst.read_bytes(),raw)
            # Refuse pre-existing path without deleting anything not created by this invocation.
            with src.open("rb") as f,self.assertRaises(FileExistsError):r.receive_bundle(spec,dst,time.monotonic()+1,f.fileno())
            self.assertEqual(dst.read_bytes(),raw)

    def test_stalled_fd_obeys_idle_or_total_deadline(self):
        with tempfile.TemporaryDirectory() as td:
            dst=pathlib.Path(td)/"received"; rd,wr=os.pipe()
            try:
                with patch.object(r,"STREAM_IDLE_TIMEOUT",0.02),self.assertRaises(r.Refused):
                    r.receive_bundle(spec_for(b"fixture"),dst,time.monotonic()+1,rd)
                self.assertFalse(dst.exists())
            finally:os.close(rd);os.close(wr)


class Metadata(unittest.TestCase):
    def setUp(self):
        self.spec=spec_for(b"fixture"); self.path=f"/actions/runs/{self.spec.run_id}"; self.attempt=self.path+"/attempts/2"
        repo={"id":r.ARTIFACT_REPO_ID,"full_name":"Ishee11/poc"}
        self.run={"id":self.spec.run_id,"run_attempt":2,"workflow_id":r.ARTIFACT_WORKFLOW_ID,
                  "path":r.ARTIFACT_WORKFLOW_PATH,"head_sha":SHA,"head_branch":"dev","event":"push",
                  "status":"in_progress","conclusion":None,"repository":repo,"head_repository":repo.copy()}
        self.verification=self.run.copy()
        base={"run_id":self.spec.run_id,"run_attempt":2,"head_sha":SHA,"head_branch":"dev","labels":["ubuntu-latest"],
              "started_at":"2026-01-01T01:00:00Z","completed_at":"2026-01-01T01:05:00Z"}
        self.jobs=[dict(base,name="gate / gate",status="completed",conclusion="success"),
                   dict(base,name="build-dev",status="completed",conclusion="success"),
                   dict(base,name="apply",status="in_progress",conclusion=None)]
        self.artifact={"id":self.spec.artifact_id,"name":r.artifact_name(self.spec,SHA,TREE),"expired":False,
                       "size_in_bytes":1000,"digest":DIG,"created_at":"2026-01-01T01:03:00Z",
                       "expires_at":(datetime.datetime.now(datetime.timezone.utc)+datetime.timedelta(days=1)).isoformat(),
                       "workflow_run":{"id":self.spec.run_id,"repository_id":r.ARTIFACT_REPO_ID,
                                       "head_repository_id":r.ARTIFACT_REPO_ID,"head_branch":"dev","head_sha":SHA}}
        self.listed=[self.artifact.copy()];self.calls=[]
    def fetch(self,url,**kw):
        self.calls.append((url,kw)); path=url.removeprefix(r.GITHUB_API)
        if path==self.path:return encoded(self.run)
        if path==self.attempt:return encoded(self.verification)
        if path==self.attempt+"/jobs?per_page=100":return encoded({"jobs":self.jobs,"total_count":len(self.jobs)})
        if path==f"/actions/artifacts/{self.spec.artifact_id}":return encoded(self.artifact)
        if path==self.path+"/artifacts?per_page=100":return encoded({"artifacts":self.listed,"total_count":len(self.listed)})
        raise AssertionError(path)
    def proof(self):
        with patch.object(r,"get_official",self.fetch):return r.artifact_proof(self.spec,SHA,TREE,time.monotonic()+30)
    def test_exact_public_build_and_artifact_binding(self):
        result=self.proof(); self.assertEqual(result["bundle_sha"],self.spec.bundle_sha)
        self.assertEqual(result["archive_digest"],DIG)
        self.assertEqual(len(self.calls),5)
        self.assertEqual(len({ kw["deadline"] for _,kw in self.calls}),1)
    def test_run_attempt_workflow_branch_repo_and_status_mutations(self):
        for doc in (self.run,self.verification):
            for k,v in (("run_attempt",1),("workflow_id",r.ARTIFACT_WORKFLOW_ID+1),("path",".github/workflows/evil.yml"),
                        ("head_sha",MASTER),("head_branch","master"),("event","pull_request_target"),
                        ("status","completed"),("head_repository",{"id":1,"full_name":"Ishee11/poc"})):
                with self.subTest(k=k),patch.dict(doc,{k:v}),self.assertRaises(r.Refused):self.proof()
    def test_gate_build_and_current_apply_all_required(self):
        faults=((self.jobs[0],"conclusion","skipped"),(self.jobs[1],"status","in_progress"),
                (self.jobs[1],"run_attempt",1),(self.jobs[1],"head_sha",MASTER),
                (self.jobs[1],"labels",["self-hosted","ubuntu-latest"]),(self.jobs[2],"status","completed"))
        for doc,k,v in faults:
            with self.subTest(k=k),patch.dict(doc,{k:v}),self.assertRaises(r.Refused):self.proof()
    def test_artifact_name_id_timestamp_digest_size_and_run_required(self):
        for k,v in (("id",1),("name","poker-dev-v1-attacker"),("expired",True),("size_in_bytes",0),
                    ("size_in_bytes",r.STREAM_ARCHIVE_MAX),("digest","bad"),("created_at","2025-01-01T00:00:00Z"),
                    ("expires_at","2025-01-01T00:00:00Z"),("workflow_run",{"id":11})):
            with self.subTest(k=k),patch.dict(self.artifact,{k:v}),self.assertRaises(r.Refused):self.proof()
        self.listed.append(self.artifact.copy())
        with self.assertRaises(r.Refused):self.proof()
    def test_canceled_or_retried_run_refused_at_later_recheck(self):
        for k,v in (("status","completed"),("run_attempt",3),("head_sha",MASTER)):
            with patch.dict(self.run,{k:v}),patch.object(r,"get_official",self.fetch),self.assertRaises(r.Refused):
                r.current_artifact_run(self.spec,SHA,time.monotonic()+30)


class Archive(unittest.TestCase):
    def prepare(self,raw,manifest,d):
        bundle=d/"bundle.tar";bundle.write_bytes(raw)
        return r.prepare_stream_image(bundle,d,spec_for(raw,manifest),SHA,TREE,SCHEMA,ASSETS,time.monotonic()+10)
    def test_exact_docker_schema2_normalized_archive(self):
        entries,manifest,config,layerid,layer,config_bytes=fixture()
        with tempfile.TemporaryDirectory() as td:
            prepared=self.prepare(tar_bytes(entries),manifest,pathlib.Path(td))
            self.assertEqual(prepared.config_id,config)
            self.assertEqual(prepared.diff_ids,(layerid,))
            with tarfile.open(prepared.archive,"r:") as t:
                doc=json.load(t.extractfile("manifest.json")); self.assertEqual(len(doc),1)
                self.assertEqual(doc[0]["RepoTags"],[prepared.tag]);self.assertRegex(prepared.tag,r"^poker-cd-dev-import:[0-9a-f]{32}$")
                self.assertEqual(t.extractfile(doc[0]["Config"]).read(),config_bytes)
                self.assertEqual(t.extractfile(doc[0]["Layers"][0]).read(),layer)
                self.assertEqual(set(t.getnames()),{"manifest.json",doc[0]["Config"],doc[0]["Layers"][0]})
    def test_inconsistent_descriptors_diffid_platform_and_labels_fail(self):
        for bad in ("bad_diff","bad_labels","bad_platform","descriptor_size","foreign_url","duplicate_layer"):
            entries,manifest,*_=fixture(**{bad:True})
            with self.subTest(bad=bad),tempfile.TemporaryDirectory() as td,self.assertRaises(r.Refused):
                self.prepare(tar_bytes(entries),manifest,pathlib.Path(td))
    def test_archive_path_link_duplicate_unreferenced_or_blob_hash_fail(self):
        entries,manifest,*_=fixture()
        examples=[(entries+[("../escape",b"bad")],None), (entries+[entries[0]],None),
                  (entries+[("blobs/sha256/"+"0"*64,b"extra")],None),
                  (entries,entries[-1][0]),(entries[:-1]+[(entries[-1][0],b"x"*len(entries[-1][1]))],None)]
        for rows,symlink in examples:
            with tempfile.TemporaryDirectory() as td,self.assertRaises(r.Refused):self.prepare(tar_bytes(rows,symlink=symlink),manifest,pathlib.Path(td))
    def test_terminator_root_digest_and_expanded_cap_fail(self):
        entries,manifest,*_=fixture();raw=tar_bytes(entries)
        for data,root in ((raw+b"hidden trailing bytes",manifest),(raw,DIG)):
            with tempfile.TemporaryDirectory() as td,self.assertRaises(r.Refused):self.prepare(data,root,pathlib.Path(td))
        with tempfile.TemporaryDirectory() as td,patch.object(r,"STREAM_EXPANDED_MAX",64),self.assertRaises(r.Refused):
            self.prepare(raw,manifest,pathlib.Path(td))
    def test_config_id_and_rootfs_checked_after_load_and_for_cache(self):
        entries,manifest,config,layerid,*_=fixture()
        with tempfile.TemporaryDirectory() as td:
            prepared=self.prepare(tar_bytes(entries),manifest,pathlib.Path(td))
            image={"Id":config,"Architecture":"amd64","Os":"linux","RootFS":{"Type":"layers","Layers":[layerid]},
                   "Config":{"Labels":{"org.opencontainers.image.revision":SHA,"io.poker.tree":TREE,
                                       "io.poker.schema":SCHEMA,"io.poker.index":ASSETS[0],"io.poker.sw":ASSETS[1]}}}
            with patch.object(r,"inspect_local_image",return_value=image),patch.object(r,"docker") as dc:
                self.assertEqual(r.load_stream_image(prepared,time.monotonic()+30),config);dc.assert_not_called()
            for k,bad in (("Id",ID),("RootFS",{"Type":"layers","Layers":[DIG]}),("Architecture","arm64")):
                with patch.dict(image,{k:bad}),patch.object(r,"inspect_local_image",return_value=image),patch.object(r,"docker") as dc,self.assertRaises(r.Refused):
                    r.load_stream_image(prepared,time.monotonic()+30)
                dc.assert_not_called()
            missing=subprocess.CalledProcessError(1,["docker"])
            with patch.object(r,"inspect_local_image",side_effect=[missing,missing,image,image]),patch.object(r,"docker") as dc:
                self.assertEqual(r.load_stream_image(prepared,time.monotonic()+30),config)
            self.assertEqual(dc.call_args.args,("--host",r.LOCAL_DOCKER,"image","load","--input",str(prepared.archive)))


class Candidate(unittest.TestCase):
    def test_proof_and_source_before_payload_stale_run_before_load_and_cleanup(self):
        spec=spec_for(b"fixture"); calls=[]
        prepared=r.PreparedStreamImage(ID,(DIG,),SCHEMA,tuple(ASSETS),pathlib.Path("unused"),"fixture:only",SHA,TREE)
        captured=[]
        def step(name,result=None):
            def call(*args,**kwargs):
                calls.append(name)
                if name=="receive":
                    captured.append(args[1].parent)
                    args[1].write_bytes(b"fixture")
                return result
            return call
        with tempfile.TemporaryDirectory() as td, \
             patch.object(r,"artifact_proof",side_effect=step("artifact",{"artifact_id":9876})), \
             patch.object(r,"source_proof",side_effect=step("source",(SCHEMA,ASSETS))), \
             patch.object(r,"stream_capacity",side_effect=step("capacity")), \
             patch.object(r,"receive_bundle",side_effect=step("receive")), \
             patch.object(r,"prepare_stream_image",side_effect=step("validate",prepared)), \
             patch.object(r,"current_artifact_run",side_effect=step("run")), \
             patch.object(r,"current_head",side_effect=step("head")), \
             patch.object(r,"load_stream_image",side_effect=step("load",ID)):
            self.assertEqual(r.stream_candidate(spec,SHA,TREE,pathlib.Path(td),CONF,time.monotonic()+10)[:3],(ID,ASSETS,SCHEMA))
            self.assertEqual(calls,["artifact","source","capacity","receive","validate","run","head","load"])
            self.assertFalse(captured[0].exists())
            calls.clear()
            with patch.object(r,"source_proof",side_effect=r.Refused("bad source")),self.assertRaises(r.Refused):
                r.stream_candidate(spec,SHA,TREE,pathlib.Path(td),CONF,time.monotonic()+10)
            self.assertEqual(calls,["artifact"])
            calls.clear()
            with patch.object(r,"current_artifact_run",side_effect=r.Refused("canceled attempt")),self.assertRaises(r.Refused):
                r.stream_candidate(spec,SHA,TREE,pathlib.Path(td),CONF,time.monotonic()+10)
            self.assertEqual(calls,["artifact","source","capacity","receive","validate"])
            self.assertFalse(captured[-1].exists())

    def test_no_disk_headroom_refused_without_loading(self):
        with tempfile.TemporaryDirectory() as td:
            root=pathlib.Path(td)
            with patch.object(r,"docker",return_value=type("Output",(),{"stdout":str(root).encode()})()), \
                 patch.object(r.shutil,"disk_usage",return_value=type("Usage",(),{"free":1024**2})()),self.assertRaises(r.Refused):
                r.stream_capacity(root,spec_for(b"fixture"),time.monotonic()+10)


class StreamRelease(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory();self.addCleanup(self.tmp.cleanup);self.path=pathlib.Path(self.tmp.name)
        self.e=Engine();self.proof={"artifact_id":9876,"run_id":1234,"attempt":2,"config_id":ID,"diff_ids":[DIG]}
        for k,v in {"inspect":self.e.inspect,"maybe":self.e.maybe,"docker":self.e.docker,"api":self.e.api,
                    "private_dump":lambda t,d,**kw:self.e.dump(t,d),"wait_ready":self.e.wait,"probe":self.e.probe,
                    "database_ready":lambda *_:True,"current_head":lambda *_,**kw:True,
                    "current_artifact_run":lambda *_:True,"source_proof":lambda *_,**kw:SCHEMA,
                    "stream_candidate":lambda *args:(ID,ASSETS,SCHEMA,self.proof)}.items():
            p=patch.object(r,k,v);p.start();self.addCleanup(p.stop)
        p=patch.object(r.shutil,"disk_usage",return_value=type("Usage",(),{"free":20*1024**3})());p.start();self.addCleanup(p.stop)
    def stage(self):return r.release("dev","deploy-stream",SHA,TREE,spec_for(b"fixture"),self.path,CONF)
    def record(self):return r.read(self.path/r.read(self.path/"dev-current.json")["directory"]/"transaction.json")
    def test_dev_stream_exact_runtime_identity_idempotent_revert_and_prod_refusal(self):
        dev,prod=r.TARGETS["dev"],r.TARGETS["prod"]
        old=self.e.obj(dev.app)["Id"]; db=self.e.obj(dev.db)["Id"]; prod_id=self.e.obj(prod.app)["Id"]
        self.stage();rec=self.record()
        self.assertEqual(rec["transport"],"artifact");self.assertEqual(rec["ref"],r.REPO+"@"+DIG)
        self.assertEqual(rec["runtime_ref"],ID);self.assertEqual(rec["artifact"],self.proof)
        self.assertEqual(self.e.obj(dev.app)["Config"]["Image"],ID);self.assertEqual(self.e.obj(dev.db)["Id"],db)
        self.stage();self.assertEqual(self.e.backups,1)
        different=dataclasses.replace(spec_for(b"fixture"),manifest_digest="sha256:"+"f"*64)
        with patch.object(r,"stream_candidate") as importer,self.assertRaises(r.Refused):
            r.release("dev","deploy-stream",SHA,TREE,different,self.path,CONF)
        importer.assert_not_called()
        with self.assertRaises(r.Refused):r.release("prod","promote",MASTER,TREE,None,self.path,CONF)
        self.assertEqual(self.e.obj(prod.app)["Id"],prod_id);self.assertEqual(self.e.backups,1)
        r.release("dev","revert",SHA,TREE,None,self.path,CONF)
        self.assertEqual(self.e.obj(dev.app)["Id"],old);self.assertEqual(self.e.obj(dev.db)["Id"],db)
    def test_transport_refusal_and_stale_run_do_not_switch_or_backup(self):
        with patch.object(r,"stream_candidate",side_effect=r.Refused("bad synthetic stream")),self.assertRaises(r.Refused):self.stage()
        self.assertEqual(self.e.backups,0);self.assertNotIn("stop",self.e.calls)
        with patch.object(r,"current_artifact_run",side_effect=[True,r.Refused("obsolete run")]),self.assertRaises(r.Refused):self.stage()
        self.assertEqual(self.e.backups,1);self.assertNotIn("stop",self.e.calls)


if __name__ == "__main__": unittest.main()
