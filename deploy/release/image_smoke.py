#!/usr/bin/env python3
"""Check the real app binary's served assets and offline flags in a disposable, isolated DB."""
import json
import os
import pathlib
import subprocess as sp
import sys
import time
import uuid
import poker_release as r


def dc(*args):
    return sp.check_output(["docker",*args],stderr=sp.DEVNULL).decode().strip()


def main(ref):
    r.need(os.getenv("GITHUB_ACTIONS")=="true" and os.getenv("RUNNER_ENVIRONMENT")=="github-hosted",
           "isolated, hosted runner required")
    root=pathlib.Path(__file__).resolve().parents[2]
    fixture="poker-image-"+uuid.uuid4().hex[:12]
    db,app=fixture+"-pg",fixture+"-app"
    try:
        dc("network","create","--internal",fixture)
        dc("run","-d","--name",db,"--network",fixture,"--tmpfs","/var/lib/postgresql/data",
           "-e","POSTGRES_USER=fixture","-e","POSTGRES_DB=fixture","-e","POSTGRES_PASSWORD=fixture-only","postgres:16-alpine")
        for _ in range(60):
            if sp.run(["docker","exec",db,"pg_isready","-U","fixture","-d","fixture","-h","127.0.0.1"],
                      stdout=sp.DEVNULL,stderr=sp.DEVNULL).returncode==0: break
            time.sleep(1)
        else: raise RuntimeError("fixture database did not start")
        identity=dc("run","-d","--name",app,"--network",fixture,
                    "-e","DATABASE_URL=postgres://fixture:fixture-only@"+db+":5432/fixture?sslmode=disable",
                    "-e","AUTH_ENABLED=true","-e","AUTH_SEED_ADMIN_EMAIL=ci@example.invalid",
                    "-e","AUTH_SEED_ADMIN_PASSWORD=not-a-real-password-for-ci","-e","PUSH_ENABLED=false",
                    "-e","TELEGRAM_LOGIN_BOT_ENABLED=false","-e","TELEGRAM_OIDC_ENABLED=false",ref)
        # No published ports and no Internet route: only the disposable Linux runner can probe it.
        c=json.loads(dc("inspect",app))[0]
        addr=c["NetworkSettings"]["Networks"][fixture]["IPAddress"]
        assets=[r.digest(root/"web"/s) for s in ("index.html","sw.js")]
        for _ in range(60):
            try:
                c=r.inspect("container",app)
                if (c["Id"]==identity and c["State"]["Health"]["Status"]=="healthy" and
                        r.probe("http://"+addr+":8080",True)==assets): break
            except (OSError,ValueError,KeyError,r.Refused): pass
            time.sleep(1)
        else: raise RuntimeError("actual release image /health, offline flags, HTML or service worker mismatch")
        print("Exact compiled image served expected / and /sw.js and offline capability flags.")
    finally:
        for obj in (app,db):
            sp.run(["docker","rm","-fv",obj],stdout=sp.DEVNULL,stderr=sp.DEVNULL)
        sp.run(["docker","network","rm",fixture],stdout=sp.DEVNULL,stderr=sp.DEVNULL)

if __name__=="__main__":
    main(sys.argv[1])
