#!/usr/bin/env python3
"""Real Docker/registry/Postgres smoke. GitHub-hosted disposable runners only."""
import hashlib
import json
import os
import pathlib
import socket
import subprocess as sp
import tempfile
import time
import uuid
from unittest.mock import patch
import poker_release as r

TAG = "poker-cd-fixture-"+uuid.uuid4().hex[:12]
SHA, MASTER, TREE, SCHEMA = (c*40 for c in "abcd")
LABEL = "io.poker.ci.fixture="+TAG


def cmd(*args, **kw):
    return sp.check_output(args, stderr=sp.PIPE, **kw).decode().strip()


def dc(*args, **kw):
    return cmd("docker", *args, **kw)


def port():
    with socket.socket() as s:
        s.bind(("127.0.0.1",0))
        return s.getsockname()[1]


def rows(t):
    return dc("exec",t.db,"psql","-U","fixture","-Atqc","SELECT id FROM sessions ORDER BY id")


def wait(fn):
    for _ in range(60):
        try:
            if fn():
                return
        except (OSError,ValueError,sp.CalledProcessError):
            pass
        time.sleep(1)
    raise RuntimeError("fixture readiness timeout")


def main():
    if not (os.environ.get("GITHUB_ACTIONS")=="true" and os.environ.get("RUNNER_ENVIRONMENT")=="github-hosted"):
        raise SystemExit("refusing to touch Docker outside an ephemeral hosted CI runner")
    objects=[]; nets=[]; volumes=[]; images=[]
    try:
        # All fixture object names are unique. No system cleanup, prune or real database mount.
        with tempfile.TemporaryDirectory() as td:
            d=pathlib.Path(td)
            state=d/"state"; state.mkdir()
            registry=TAG+"-registry"; registry_port=port(); repo=f"127.0.0.1:{registry_port}/poker"
            dc("run","-d","--label",LABEL,"--name",registry,"--tmpfs","/var/lib/registry","-p",f"127.0.0.1:{registry_port}:5000","registry:2")
            objects.append(registry)
            binary=d/"serve.go"
            binary.write_text('''package main
import("fmt"; "net/http"; "os")
var version string
func main(){
 if len(os.Args)>1 {res,err:=http.Get("http://127.0.0.1:8080/health"); if err!=nil || res.StatusCode!=200 {os.Exit(1)}; res.Body.Close(); return}
 http.HandleFunc("/health",func(w http.ResponseWriter,_ *http.Request){fmt.Fprint(w,"ok")})
 http.HandleFunc("/auth/config",func(w http.ResponseWriter,_ *http.Request){fmt.Fprint(w,`{"offline_first_version":1,"offline_timestamp_version":1}`)})
 http.HandleFunc("/sw.js",func(w http.ResponseWriter,_ *http.Request){fmt.Fprint(w,version)})
 http.HandleFunc("/",func(w http.ResponseWriter,_ *http.Request){fmt.Fprint(w,`<meta name="poker-local-first-session-writes" content="true" />`+version)})
 if http.ListenAndServe(":8080",nil)!=nil {os.Exit(1)}
}''')
            (d/"Dockerfile").write_text("FROM scratch\nCOPY serve /serve\nHEALTHCHECK --interval=1s --timeout=2s --retries=3 CMD [\"/serve\",\"check\"]\nENTRYPOINT [\"/serve\"]\n")
            old=TAG+":old"; new=repo+":new"
            for name,v in ((old,"before"),(new,"after")):
                cmd("go","build","-trimpath","-ldflags","-s -w -X main.version="+v,"-o",str(d/"serve"),str(binary),
                    env={**os.environ,"CGO_ENABLED":"0"})
                index='<meta name="poker-local-first-session-writes" content="true" />'+v
                dc("build","-t",name,"--label",LABEL,"--label","org.opencontainers.image.revision="+SHA,
                   "--label","io.poker.tree="+TREE,"--label","io.poker.schema="+SCHEMA,
                   "--label","io.poker.index="+hashlib.sha256(index.encode()).hexdigest(),
                   "--label","io.poker.sw="+hashlib.sha256(v.encode()).hexdigest(),str(d))
                images.append(name)
            dc("push",new)
            ref=json.loads(dc("inspect",new))[0]["RepoDigests"][0]
            tg={}
            for phase in ("dev","prod"):
                root=TAG+"-"+phase; app=root+"-app"; db=root+"-db"; net=root+"-net"; vol=root+"-pg"; pt=port()
                dc("network","create","--label",LABEL,net); nets.append(net)
                dc("volume","create","--label",LABEL,vol); volumes.append(vol)
                dc("run","-d","--name",db,"--label",LABEL,"--network",net,
                   "-v",vol+":/var/lib/postgresql/data","-e","POSTGRES_USER=fixture",
                   "-e","POSTGRES_PASSWORD=fixture-only","-e","POSTGRES_DB=fixture","postgres:16-alpine")
                objects.append(db)
                wait(lambda: dc("exec",db,"pg_isready","-h","127.0.0.1","-U","fixture","-d","fixture").endswith("accepting connections"))
                dc("exec",db,"psql","-U","fixture","-v","ON_ERROR_STOP=1","-c",
                   "CREATE TABLE sessions (id int); CREATE TABLE operations (id int); INSERT INTO sessions VALUES (42)")
                dc("run","-d","--name",app,"--label",LABEL,"--network",net,"--restart","unless-stopped",
                   "-e","FIXTURE=only","-p",f"127.0.0.1:{pt}:8080",old)
                objects.append(app)
                networks={net}
                if phase=="prod":
                    edge=root+"-edge"; dc("network","create","--label",LABEL,edge); nets.append(edge)
                    dc("network","connect",edge,app); networks.add(edge)
                tg[phase]=r.Target(app,db,pt,frozenset(networks),net,vol,("127.0.0.1",))
                wait(lambda: r.probe(f"http://127.0.0.1:{pt}",True))
            cfg={"public":f"http://127.0.0.1:{tg['prod'].port}","approved_schema_trees":[SCHEMA]}
            with (patch.object(r,"TARGETS",tg), patch.object(r,"REPO",repo),
                  patch.object(r,"source_proof",lambda *_: SCHEMA), patch.object(r,"current_head",lambda *_: True)):
                ids={k:r.inspect("container",t.db)["Id"] for k,t in tg.items()}
                cfg["bootstrap"]={k:{"schema":SCHEMA,"image":r.inspect("container",t.app)["Image"],
                                      "database_id":ids[k]} for k,t in tg.items()}
                originals={k:r.inspect("container",t.app)["Id"] for k,t in tg.items()}
                r.release("dev","stage",SHA,TREE,ref.split("@")[1],state,cfg)
                r.release("prod","promote",MASTER,TREE,None,state,cfg)
                r.release("prod","promote",MASTER,TREE,None,state,cfg)
                for k,t in tg.items():
                    assert rows(t)=="42" and ids[k]==r.inspect("container",t.db)["Id"]
                    assert r.inspect("container",t.app)["Config"]["Image"]==ref
                # Independently restore the staged backup to an empty fixture database; the
                # production rollout itself never restores against its live database.
                db=tg["dev"].db
                dep=state/r.read(state/"dev-current.json")["directory"]
                dump=dep/"db.dump"
                assert r.digest(dump)==r.read(dep/"backup.json")["sha256"]
                dc("exec",db,"createdb","-U","fixture","verify_dump")
                with dump.open("rb") as f: dc("exec","-i",db,"pg_restore","-U","fixture","-e","-d","verify_dump",stdin=f)
                assert dc("exec",db,"psql","-U","fixture","-d","verify_dump","-Atqc","SELECT id FROM sessions")=="42"
                r.release("prod","revert",MASTER,TREE,None,state,cfg)
                assert originals["prod"]==r.inspect("container",tg["prod"].app)["Id"] and rows(tg["prod"])=="42"
                print("Verified: Docker deploy dev + prod (two networks), same digest, exact rollback, real PostgreSQL restore=42.")
    finally:
        # Include rollback containers retained under new names. The filter belongs only to today's random tag.
        for table,command in (("container",("rm","-f")),("network",("network","rm")),("volume",("volume","rm"))):
            ids=dc(table,"ls","-q",*(["-a"] if table=="container" else []),"--filter","label="+LABEL).splitlines()
            for item in ids: dc(*command,item)
        for tag in images: dc("image","rm",tag)

if __name__=="__main__":
    main()
