#!/usr/bin/env python3
"""Real Docker/registry/Postgres smoke. GitHub-hosted disposable runners only."""
import hashlib
import io
import json
import os
import pathlib
import socket
import subprocess as sp
import tempfile
import tarfile
import time
import uuid
import urllib.request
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


def registry_oci_bundle(repo,ref,path,stream_sha,stream_tree):
    """Export exact manifest/config/layers from only this disposable local registry."""
    manifest_digest=ref.split("@",1)[1]
    origin="http://"+repo.split("/",1)[0]+"/v2/poker/"
    opener=urllib.request.build_opener(urllib.request.ProxyHandler({}),r.NoRedirect)
    def fetch(relative,maximum):
        req=urllib.request.Request(origin+relative,headers={"Accept":", ".join(sorted(r.IMAGE_MANIFESTS))})
        with opener.open(req,timeout=10) as response:
            data=response.read(maximum+1)
            if response.status!=200 or len(data)>maximum:raise RuntimeError("fixture registry response invalid")
            return data
    manifest=fetch("manifests/"+manifest_digest,r.STREAM_JSON_MAX)
    assert "sha256:"+hashlib.sha256(manifest).hexdigest()==manifest_digest
    doc=json.loads(manifest)
    assert doc["mediaType"] in r.IMAGE_MANIFESTS
    index={"schemaVersion":2,"mediaType":r.OCI_INDEX,"manifests":[{"mediaType":doc["mediaType"],
           "digest":manifest_digest,"size":len(manifest),"platform":{"os":"linux","architecture":"amd64"}}]}
    entries={"oci-layout":b'{"imageLayoutVersion":"1.0.0"}',"index.json":json.dumps(index).encode(),
             "blobs/sha256/"+manifest_digest.split(":")[1]:manifest}
    for descriptor in [doc["config"],*doc["layers"]]:
        data=fetch("blobs/"+descriptor["digest"],descriptor["size"])
        assert len(data)==descriptor["size"] and "sha256:"+hashlib.sha256(data).hexdigest()==descriptor["digest"]
        entries["blobs/sha256/"+descriptor["digest"].split(":")[1]]=data
    with tarfile.open(path,"w",format=tarfile.USTAR_FORMAT) as t:
        for name,data in sorted(entries.items()):
            info=tarfile.TarInfo(name); info.size=len(data); info.mode=0o600
            t.addfile(info,io.BytesIO(data))
    config=json.loads(entries["blobs/sha256/"+doc["config"]["digest"].split(":")[1]])
    assert config["config"]["Labels"]["org.opencontainers.image.revision"]==stream_sha
    assert config["config"]["Labels"]["io.poker.tree"]==stream_tree
    spec=r.StreamSpec(manifest_digest,123,1,456,r.digest(path),path.stat().st_size)
    return spec,doc["config"]["digest"],config["rootfs"]["diff_ids"]


def stage_fixture_stream(path,spec,sha,tree,state,cfg):
    # Exercise the actual bounded stdin reader; no fake copy/extract or image
    # daemon. Only official GitHub metadata is synthetic for this fixture.
    old=os.dup(0)
    try:
        with path.open("rb") as f:
            os.dup2(f.fileno(),0)
            r.release("dev","deploy-stream",sha,tree,spec,state,cfg)
    finally:
        os.dup2(old,0); os.close(old)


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
                  patch.object(r,"source_proof",lambda *_,**__: SCHEMA), patch.object(r,"current_head",lambda *_,**__: True)):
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
                # Separately exercise the new dev-only path with actual Docker
                # image import from exact OCI bytes. The local registry is used
                # only to construct the verified fixture; stage is forbidden
                # from taking the registry-pull path.
                stream_sha,stream_tree="e"*40,"f"*40
                version="artifact-stream"; stream_tag=repo+":stream"
                stream_context=d/"stream-image";stream_context.mkdir()
                (stream_context/"Dockerfile").write_bytes((d/"Dockerfile").read_bytes())
                cmd("go","build","-trimpath","-ldflags","-s -w -X main.version="+version,"-o",str(stream_context/"serve"),str(binary),
                    env={**os.environ,"CGO_ENABLED":"0","GOOS":"linux","GOARCH":"amd64"})
                index='<meta name="poker-local-first-session-writes" content="true" />'+version
                assets=[hashlib.sha256(index.encode()).hexdigest(),hashlib.sha256(version.encode()).hexdigest()]
                dc("buildx","build","--platform","linux/amd64","--provenance=false","--load","-t",stream_tag,
                   "--label",LABEL,"--label","org.opencontainers.image.revision="+stream_sha,
                   "--label","io.poker.tree="+stream_tree,"--label","io.poker.schema="+SCHEMA,
                   "--label","io.poker.index="+assets[0],"--label","io.poker.sw="+assets[1],str(stream_context))
                images.append(stream_tag);dc("push",stream_tag)
                stream_ref=json.loads(dc("image","inspect",stream_tag))[0]["RepoDigests"][0]
                bundle=d/"bundle.tar"
                spec,identity,diff_ids=registry_oci_bundle(repo,stream_ref,bundle,stream_sha,stream_tree)
                # Force a real import rather than a preexisting image-cache hit.
                dc("image","rm",stream_tag);images.remove(stream_tag)
                existing=sp.run(["docker","image","inspect",identity],stdout=sp.PIPE,stderr=sp.DEVNULL)
                if existing.returncode==0:
                    obj=json.loads(existing.stdout)[0]
                    assert obj["Config"]["Labels"]["io.poker.ci.fixture"]==TAG
                    if stream_ref in (obj.get("RepoDigests") or []): dc("image","rm",stream_ref)
                    if sp.run(["docker","image","inspect",identity],stdout=sp.DEVNULL,stderr=sp.DEVNULL).returncode==0:
                        dc("image","rm",identity)
                assert sp.run(["docker","image","inspect",identity],stdout=sp.DEVNULL,stderr=sp.DEVNULL).returncode!=0
                previous_dev=r.inspect("container",tg["dev"].app)["Id"]
                previous_prod=r.inspect("container",tg["prod"].app)["Id"]
                with (patch.object(r,"source_proof",lambda *_,**__:(SCHEMA,assets)),
                      patch.object(r,"artifact_proof",lambda *_:{"artifact_id":456,"run_id":123,"attempt":1,
                                                                  "bundle_sha":spec.bundle_sha,"bundle_bytes":spec.bundle_bytes}),
                      patch.object(r,"current_artifact_run",lambda *_:None),
                      patch.object(r,"ensure_candidate",side_effect=AssertionError("stream attempted registry pull"))):
                    stage_fixture_stream(bundle,spec,stream_sha,stream_tree,state,cfg)
                    loaded=r.inspect("image",identity)
                    assert loaded["Id"]==identity and loaded["RootFS"]["Layers"]==diff_ids
                    tags=[tag for tag in loaded.get("RepoTags",[]) if tag.startswith("poker-cd-dev-import:")]
                    assert len(tags)==1;images.extend(tags)
                    app=r.inspect("container",tg["dev"].app)
                    assert app["Image"]==identity and app["Config"]["Image"]==identity and rows(tg["dev"])=="42"
                    pointer=r.read(state/"dev-current.json")
                    record=r.read(state/pointer["directory"]/"transaction.json")
                    assert record["ref"]==stream_ref and record["runtime_ref"]==identity and record["transport"]=="artifact"
                    assert record["artifact"]["diff_ids"]==diff_ids and record["artifact"]["bundle_sha"]==spec.bundle_sha
                    docker_fn=r.docker
                    def prohibit_reload(*args,**kwargs):
                        assert "load" not in args,"verified repeated stage unexpectedly imported image again"
                        return docker_fn(*args,**kwargs)
                    with patch.object(r,"docker",prohibit_reload):
                        stage_fixture_stream(bundle,spec,stream_sha,stream_tree,state,cfg)
                    assert r.read(state/"dev-current.json")==pointer and r.inspect("container",tg["dev"].app)["Id"]==app["Id"]
                    try:r.release("prod","promote",MASTER,stream_tree,None,state,cfg)
                    except r.Refused:pass
                    else:raise RuntimeError("dev artifact unexpectedly authorized production promotion")
                    assert r.inspect("container",tg["prod"].app)["Id"]==previous_prod
                    r.release("dev","revert",stream_sha,stream_tree,None,state,cfg)
                    assert r.inspect("container",tg["dev"].app)["Id"]==previous_dev
                    assert rows(tg["dev"])=="42" and ids["dev"]==r.inspect("container",tg["dev"].db)["Id"]
                print("Verified: real Docker OCI stream import by exact config ID/diffIDs, idempotent cached repeat, dev rollback, unchanged production and database.")
    finally:
        # Include rollback containers retained under new names. The filter belongs only to today's random tag.
        for table,command in (("container",("rm","-f")),("network",("network","rm")),("volume",("volume","rm"))):
            ids=dc(table,"ls","-q",*(["-a"] if table=="container" else []),"--filter","label="+LABEL).splitlines()
            for item in ids: dc(*command,item)
        for tag in images: dc("image","rm",tag)

if __name__=="__main__":
    main()
