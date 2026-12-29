"""No Docker socket or network required. Exercise the exact orchestration and failure boundaries."""
import copy
import itertools
import json
import pathlib
import stat
import tempfile
import unittest
from unittest.mock import patch
from types import SimpleNamespace
import subprocess
import poker_release as r

SHA = "a"*40
MASTER = "b"*40
TREE = "c"*40
SCHEMA = "d"*40
DIG = "sha256:"+"e"*64
REF = r.REPO+"@"+DIG
ID = "sha256:"+"1"*64
OLDIMAGE = "sha256:"+"2"*64
ASSETS = ["3"*64,"4"*64]
OLDASSETS = ["5"*64,"6"*64]
CONF = {"approved_schema_trees":[SCHEMA], "public":"https://example.test",
        "bootstrap":{k:{"schema":SCHEMA,"image":OLDIMAGE,"database_id":t.db+"-id"} for k,t in r.TARGETS.items()}}
QUIET = SimpleNamespace(stdout=b"")


def bare(name, nets):
    n = list(sorted(nets))
    return {"Name":"/"+name, "Id":name+"-id","Image":OLDIMAGE,
            "State":{"Running":True,"Health":{"Status":"healthy"}},
            "Config":{"Image":"poker-local:release-old","Env":["FIXTURE_ONLY=x"],"Labels":None},
            "HostConfig":{"NetworkMode":n[0],"AutoRemove":False,"RestartPolicy":{"Name":"always","MaximumRetryCount":0},
                          "PortBindings":{}},
            "Mounts":[], "NetworkSettings":{"Networks":{k:{"NetworkID":k+"-id","Aliases":[name]} for k in n}}}


class Engine:
    def __init__(self):
        self.by = {}
        for phase,t in r.TARGETS.items():
            a = bare(t.app,t.networks); db = bare(t.db,[t.dbnet])
            a["HostConfig"]["PortBindings"]={"8080/tcp":[{"HostIp":t.bind[0],"HostPort":str(t.port)}]}
            db["Mounts"]=[{"Type":"volume","Name":t.volume,"Destination":"/var/lib/postgresql/data"}]
            self.by[t.app]=a; self.by[t.db]=db
        self.fail=None; self.calls=[]; self.images={REF:{"Id":ID,"RepoDigests":[REF],"Architecture":"amd64","Os":"linux",
            "Config":{"Labels":{"org.opencontainers.image.revision":SHA,"io.poker.tree":TREE,"io.poker.schema":SCHEMA,
                                "io.poker.index":ASSETS[0],"io.poker.sw":ASSETS[1]}}}}
        self.next=itertools.count(1); self.backups=0; self.ready=[]
    def obj(self,name):
        return self.by.get(name) or next((x for x in self.by.values() if x["Id"]==name),None)
    def step(self,op):
        self.calls.append(op)
        if self.fail==op:
            self.fail=None
            raise RuntimeError("injected fixture failure")
    def inspect(self,kind,name):
        o=self.images.get(name) if kind=="image" else self.obj(name)
        if o is None: raise subprocess.CalledProcessError(1,["docker"])
        return copy.deepcopy(o)
    def maybe(self,name):
        o=self.obj(name)
        return copy.deepcopy(o) if o else None
    def docker(self,*args,**kwargs):
        op=args[0]; self.step(op)
        if op=="update":
            self.obj(args[-1])["HostConfig"]["RestartPolicy"]["Name"]=args[1].split("=")[1]
        elif op=="stop": self.obj(args[-1])["State"]["Running"]=False
        elif op=="rename":
            o=self.obj(args[1]); del self.by[o["Name"][1:]]
            o["Name"]="/"+args[2]; self.by[args[2]]=o
        elif op=="start": self.obj(args[-1])["State"]["Running"]=True
        elif op=="rm":
            o=self.obj(args[-1]); del self.by[o["Name"][1:]]
        else: raise AssertionError(args)
        return QUIET
    def api(self,path,payload):
        if path.startswith("/containers/create"):
            self.step("create"); n=path.split("=")[1]
            o=bare(n, payload["NetworkingConfig"]["EndpointsConfig"].keys())
            o["Id"]="new-"+str(next(self.next)); o["Image"]=ID
            o["HostConfig"]=copy.deepcopy(payload["HostConfig"])
            o["Config"]={k:copy.deepcopy(v) for k,v in payload.items() if k not in ("HostConfig","NetworkingConfig")}
            o["State"]["Running"]=False; self.by[n]=o
            return {"Id":o["Id"]}
        self.step("connect"); n=path.split("/")[2]
        self.obj(payload["Container"])["NetworkSettings"]["Networks"][n]={"Aliases":["test"],"NetworkID":n+"-id"}
    def wait(self,t,identity,assets,public,features):
        self.step("health-new" if features else "health-original")
        obj=self.obj(t.app)
        if obj["Id"]!=identity or not obj["State"]["Running"]: raise RuntimeError("bad health")
        self.ready.append((t.app, identity, public, features))
    def probe(self,url,_):
        a=self.obj(r.TARGETS["dev" if "18080" in url else "prod"].app)
        return ASSETS if a and a["Image"]==ID else OLDASSETS
    def dump(self,t,d):
        self.step("backup"); self.backups+=1
        (d/"fixture.dump").write_bytes(b"synthetic")


class DockerClient(unittest.TestCase):
    def test_subprocess_env_does_not_inherit_credentials_or_remote_context(self):
        expected=("--config","/fixture/isolated","--host","unix:///var/run/docker.sock","pull",REF)
        with patch.dict(r.os.environ,{"DOCKER_AUTH_CONFIG":"fixture-secret","DOCKER_HOST":"tcp://fixture.invalid:2375",
                                     "DOCKER_CONFIG":"/fixture/untrusted","DOCKER_TLS_VERIFY":"0"}), \
             patch.object(r.subprocess,"run",return_value=QUIET) as run:
            r.docker(*expected,stdout=subprocess.DEVNULL,timeout=110)
        run.assert_called_once_with(["/usr/bin/docker",*expected],stderr=subprocess.DEVNULL,check=True,
                                    env={"PATH":"/usr/bin:/bin","HOME":"/root","LANG":"C"},
                                    stdout=subprocess.DEVNULL,timeout=110)


class Orchestration(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup); self.path=pathlib.Path(self.tmp.name)
        self.e=Engine()
        for name,val in dict(inspect=self.e.inspect,maybe=self.e.maybe,docker=self.e.docker,api=self.e.api,
                             private_dump=self.e.dump,wait_ready=self.e.wait,probe=self.e.probe,
                             database_ready=lambda *_: True,current_head=lambda *_:"branch",source_proof=lambda *_:SCHEMA).items():
            p=patch.object(r,name,val); p.start(); self.addCleanup(p.stop)
        p=patch.object(r.shutil,"disk_usage",lambda _:SimpleNamespace(free=20*1024**3)); p.start(); self.addCleanup(p.stop)
    def stage(self):
        return r.release("dev","stage",SHA,TREE,DIG,self.path,CONF)
    def promote(self,sha=MASTER,tree=TREE):
        return r.release("prod","promote",sha,tree,None,self.path,CONF)
    def rec(self,phase):
        return r.read(self.path/r.read(self.path/(phase+"-current.json"))["directory"]/"transaction.json")
    def test_journey_dev_then_master_same_tree_exact_image(self):
        self.stage(); self.promote()
        self.assertEqual(self.rec("dev")["ref"],self.rec("prod")["ref"])
        self.assertEqual(self.rec("prod")["sha"],MASTER)
        self.assertEqual(self.e.backups,2)
        for t in r.TARGETS.values():
            self.assertEqual(self.e.obj(t.db)["Id"],t.db+"-id")
            self.assertTrue(self.e.obj(t.db)["State"]["Running"])
            self.assertEqual(self.e.obj(t.app)["Config"]["Env"],["FIXTURE_ONLY=x"])
        self.assertTrue(any(x[2]==CONF["public"] and x[3] for x in self.e.ready))
        self.assertNotIn("FIXTURE_ONLY", "".join(p.read_text() for p in self.path.rglob("*.json")))
        self.stage(); self.promote()
        self.assertEqual(self.e.backups,2)
    def test_prod_without_stage_is_rejected(self):
        with self.assertRaises(r.Refused): self.promote()
        self.assertFalse(self.e.calls)
    def test_wrong_tree_rejected(self):
        self.stage()
        with self.assertRaises(r.Refused): self.promote(tree="f"*40)
        self.assertEqual(self.e.backups,1)
    def test_healthy_but_replaced_dev_container_rejected(self):
        self.stage(); self.e.obj(r.TARGETS["dev"].app)["Id"]="other"
        with self.assertRaises(r.Refused): self.promote()
    def test_image_metadata_and_schema_gate(self):
        for k,v in (("io.poker.tree","f"*40),("io.poker.schema","f"*40),("io.poker.sw","bad"),
                    ("org.opencontainers.image.revision",MASTER)):
            labels=self.e.images[REF]["Config"]["Labels"]; keep=labels[k]; labels[k]=v
            with self.subTest(k=k),self.assertRaises(r.Refused): self.stage()
            labels[k]=keep
        self.assertNotIn("stop",self.e.calls)
    def test_wrong_prod_bind_refused_before_backup(self):
        self.stage(); a=self.e.obj(r.TARGETS["prod"].app); a["HostConfig"]["PortBindings"]["8080/tcp"][0]["HostIp"]=""
        with self.assertRaises(r.Refused): self.promote()
        self.assertEqual(self.e.backups,1)
    def test_unknown_volume_and_role_mapping(self):
        t=r.TARGETS["dev"]; self.e.obj(t.db)["Mounts"][0]["Name"]="wrong"
        with self.assertRaises(r.Refused): self.stage()
        self.assertEqual(self.e.backups,0)
    def test_bootstrap_identity_must_be_operator_approved(self):
        for key in ("image","database_id","schema"):
            with patch.dict(CONF["bootstrap"]["dev"],{key:"accidentally wrong"}),self.assertRaises(r.Refused):
                self.stage()
        self.assertNotIn("stop",self.e.calls)
    def test_migration_requires_approved_transition(self):
        old="e"*40
        with patch.dict(CONF,{"approved_schema_trees":[old,SCHEMA]}),patch.dict(CONF["bootstrap"]["dev"],{"schema":old}):
            with self.assertRaisesRegex(r.Refused,"transition"): self.stage()
            self.assertNotIn("stop",self.e.calls)
            with patch.dict(CONF,{"compatible_schema_edges":[[old,SCHEMA]]}): self.stage()
    def test_exact_cached_image_makes_no_registry_pull(self):
        self.stage()
        self.promote()
        self.assertNotIn("pull",self.e.calls)
        self.assertEqual(self.rec("dev")["image"],self.rec("prod")["image"])

    def test_missing_image_retries_pull_only_before_backup(self):
        image=self.e.images.pop(REF)
        original=self.e.docker
        attempts=[]
        configs=[]
        def docker(*args,**kwargs):
            if args[0]=="--config":
                config=pathlib.Path(args[1])
                self.assertEqual(args,("--config",str(config),"--host","unix:///var/run/docker.sock","pull",REF))
                self.assertEqual(stat.S_IMODE(config.stat().st_mode),0o700)
                self.assertEqual(list(config.iterdir()),[config/"config.json"])
                self.assertEqual(stat.S_IMODE((config/"config.json").stat().st_mode),0o600)
                self.assertEqual(json.loads((config/"config.json").read_text()),{"auths":{"ghcr.io":{}}})
                self.assertTrue(all(not p.exists() for p in configs))
                configs.append(config)
                # Simulate the client writing its config even during a failed pull.
                (config/"config.json").write_text("{}")
                attempts.append((args,kwargs))
                self.e.calls.append("pull")
                if len(attempts)==1:
                    raise subprocess.TimeoutExpired(["docker","pull"],110)
                self.e.images[REF]=image
                return QUIET
            return original(*args,**kwargs)
        with patch.object(r,"docker",docker),patch.object(r.time,"sleep") as sleep:
            self.stage()
        self.assertEqual(len(attempts),2)
        self.assertEqual(len(set(configs)),2)
        self.assertTrue(all(not p.exists() for p in configs))
        for _,kwargs in attempts:
            self.assertEqual(kwargs,{"stdout":subprocess.DEVNULL,"timeout":110})
        sleep.assert_called_once_with(2)
        self.assertLess(self.e.calls.index("pull"),self.e.calls.index("backup"))

    def test_exhausted_pull_never_reaches_backup_or_stop(self):
        self.e.images.pop(REF)
        configs=[]
        def docker(*args,**kwargs):
            config=pathlib.Path(args[1])
            self.assertEqual(args,("--config",str(config),"--host","unix:///var/run/docker.sock","pull",REF))
            self.assertEqual(stat.S_IMODE(config.stat().st_mode),0o700)
            self.assertEqual(list(config.iterdir()),[config/"config.json"])
            self.assertEqual(stat.S_IMODE((config/"config.json").stat().st_mode),0o600)
            self.assertEqual(json.loads((config/"config.json").read_text()),{"auths":{"ghcr.io":{}}})
            self.assertTrue(all(not p.exists() for p in configs))
            configs.append(config)
            (config/"config.json").write_text("{}")
            self.e.calls.append("pull")
            raise subprocess.CalledProcessError(1,["docker","pull"])
        with patch.object(r,"docker",docker),patch.object(r.time,"sleep"),self.assertRaisesRegex(r.Refused,"bounded pull"):
            self.stage()
        self.assertEqual(self.e.calls,["pull","pull"])
        self.assertEqual(len(set(configs)),2)
        self.assertTrue(all(not p.exists() for p in configs))
        self.assertEqual(self.e.backups,0)

    def test_candidate_reference_never_accepts_tag_other_registry_or_option(self):
        with patch.object(r,"verify_image") as verify, patch.object(r,"docker") as docker:
            for ref in (r.REPO+":latest", "example.invalid/poc@"+DIG,
                        "--tls=false", r.REPO+"@sha256:bad"):
                with self.subTest(ref=ref),self.assertRaisesRegex(r.Refused,"invalid candidate"):
                    r.ensure_candidate(ref,TREE,[SCHEMA],SHA)
            verify.assert_not_called()
            docker.assert_not_called()

    def test_post_pull_verification_remains_authoritative(self):
        image=self.e.images.pop(REF)
        image["RepoDigests"]=[r.REPO+"@sha256:"+"f"*64]
        configs=[]
        def docker(*args,**kwargs):
            configs.append(pathlib.Path(args[1]))
            self.assertEqual(args,("--config",str(configs[-1]),"--host","unix:///var/run/docker.sock","pull",REF))
            self.e.images[REF]=image
        with patch.object(r,"docker",docker),patch.object(r.time,"sleep") as sleep:
            with self.assertRaisesRegex(r.Refused,"registry digest or platform mismatch"):
                self.stage()
        self.assertEqual(len(configs),1)
        self.assertFalse(configs[0].exists())
        self.assertEqual(self.e.backups,0)
        self.assertNotIn("stop",self.e.calls)
        sleep.assert_not_called()

    def test_staged_prod_image_identity_cannot_drift(self):
        self.stage()
        self.e.images[REF]["Id"]="sha256:"+"9"*64
        with self.assertRaisesRegex(r.Refused,"differs from verified"):
            self.promote()
        self.assertEqual(self.e.backups,1)
        self.assertNotIn("pull",self.e.calls)

    def test_timeout_preflight_never_reaches_mutation(self):
        fake_clock=[0]
        def long_backup(t,d):
            self.e.dump(t,d)
            fake_clock[0]=601
        with patch.object(r,"private_dump",long_backup),patch.object(r.time,"monotonic",lambda:fake_clock[0]),self.assertRaisesRegex(r.Refused,"switch time budget"):
            self.stage()
        self.assertEqual(self.e.backups,1)
        self.assertNotIn("stop",self.e.calls)

    def test_backup_failure_does_not_stop(self):
        self.e.fail="backup"
        with self.assertRaises(RuntimeError): self.stage()
        self.assertNotIn("stop",self.e.calls)
    def test_rollback_all_switch_boundaries(self):
        self.stage(); t=r.TARGETS["prod"]
        for op in ("update","stop","rename","create","connect","start","health-new"):
            with self.subTest(op=op):
                # verify dev's smoke before injecting a prod smoke failure
                if op=="health-new":
                    saved=self.e.wait
                    def health(target,*args):
                        if target == t: return saved(target,*args)
                    p=patch.object(r,"wait_ready",health); p.start()
                self.e.fail=op
                try:
                    with self.assertRaises(RuntimeError): self.promote()
                finally:
                    if op=="health-new": p.stop()
                self.assertEqual(self.e.obj(t.app)["Id"],t.app+"-id")
                self.assertTrue(self.e.obj(t.app)["State"]["Running"]); self.assertTrue(self.e.obj(t.db)["State"]["Running"])
                self.assertEqual(self.e.obj(t.app)["HostConfig"]["RestartPolicy"]["Name"],"always")
                self.assertFalse((self.path/"prod-pending.json").exists())
    def test_revert_exact_current_not_stale(self):
        self.stage(); self.promote()
        with self.assertRaises(r.Refused):
            r.release("prod","revert",SHA,TREE,None,self.path,CONF)
        r.release("prod","revert",MASTER,TREE,None,self.path,CONF)
        self.assertEqual(self.rec("prod")["status"],"reverted")
        self.assertTrue(any(x[2]==CONF["public"] and not x[3] for x in self.e.ready))
    def test_hard_interruption_rolls_back_before_retry(self):
        self.stage(); t=r.TARGETS["dev"]; rec=self.rec("dev"); d=r.read(self.path/"dev-current.json")["directory"]
        rec["status"]="prepared"; r.write_json(self.path/d/"transaction.json",rec)
        r.write_json(self.path/"dev-pending.json",{"directory":d,"intent":"deploy"})
        with self.assertRaisesRegex(r.Refused,"interrupted"): self.stage()
        self.assertEqual(self.e.obj(t.app)["Id"],t.app+"-id")
        self.assertTrue(self.e.obj(t.app)["State"]["Running"])
    def test_recover_interrupted_explicit_revert(self):
        for boundary in ("rm","rename","update","start","health-original"):
            with self.subTest(boundary=boundary):
                self.stage(); t=r.TARGETS["dev"]
                self.e.fail=boundary
                with self.assertRaises(RuntimeError):
                    r.release("dev","revert",SHA,TREE,None,self.path,CONF)
                self.assertEqual(r.read(self.path/"dev-pending.json")["intent"], "revert")
                with self.assertRaisesRegex(r.Refused,"interrupted"):
                    self.stage()
                self.assertEqual(self.e.obj(t.app)["Id"],t.app+"-id")
                self.assertTrue(self.e.obj(t.app)["State"]["Running"])
                self.assertEqual(self.rec("dev")["status"],"reverted")
    def test_stale_head_after_dump_does_not_stop(self):
        with patch.object(r,"current_head",side_effect=[True,r.Refused("stale")]),self.assertRaises(r.Refused):
            self.stage()
        self.assertEqual(self.e.backups,1)
        self.assertNotIn("stop",self.e.calls)
    def test_drift_while_backing_up_does_not_stop(self):
        def changed(t,d):
            self.e.dump(t,d); self.e.obj(t.db)["Id"]="operator-replaced-db"
        with patch.object(r,"private_dump",changed),self.assertRaisesRegex(r.Refused,"changed during backup"):
            self.stage()
        self.assertNotIn("stop",self.e.calls)
    def test_never_delete_unrelated_replacement(self):
        self.stage(); a=self.e.obj(r.TARGETS["dev"].app)
        a["Config"]["Labels"]["io.poker.release.transaction"]="another"
        with self.assertRaisesRegex(r.Refused,"another release"):
            r.release("dev","revert",SHA,TREE,None,self.path,CONF)
        self.assertNotIn("rm",self.e.calls)
    def test_low_disk_blocks_no_prune(self):
        with patch.object(r.shutil,"disk_usage",lambda _:SimpleNamespace(free=1024)),self.assertRaises(r.Refused):
            self.stage()
        self.assertFalse(self.e.calls)
    def test_command_allowlist(self):
        self.assertEqual(r.parse_command("dev",f"deploy-stream {SHA} {TREE} {DIG} 1 1 1 {'a'*64} 1024")[0],"deploy-stream")
        with self.assertRaises(r.Refused): r.parse_command("dev",f"stage {SHA} {TREE} {DIG}")
        self.assertEqual(r.parse_command("prod",f"promote {MASTER} {TREE}")[0],"promote")
        for role,cmd in (("dev",f"promote {SHA} {TREE}"),("prod",f"stage {SHA} {TREE} {DIG}"),
                         ("prod",f"promote {MASTER} {TREE};id"),("dev",f"stage {SHA} {TREE} latest"),
                         ("dev",""),("prod",f"promote {MASTER} {TREE}\nwhoami")):
            with self.subTest(cmd=cmd),self.assertRaises(r.Refused): r.parse_command(role,cmd)

if __name__=="__main__":
    unittest.main()
