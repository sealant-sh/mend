"""Asks a real GitLab Community Edition what Mend asks it, and keeps every answer.

  python3 -I capture.py BASE TOKEN DIR

BASE is the GitLab's URL (http://127.0.0.1:8080), TOKEN an `api` personal access token of its
administrator, made up for the run, and DIR where each answer goes, as DIR/<name>.json:
{"status": N, "headers": [[name, value], ...], "body": "..."}. `gitlab_ce_tests.blood` reads them
through `pkg/forge`. The requests are the ones `pkg/forge/src/mr.blood` makes, with the same
bodies; the rest only set up what they need: a project in a subgroup, a fork of it whose own
`mend/fix` has a merge request into the project, and a second branch to try a squash the project
does not allow. It needs a GitLab of its own: it makes users, groups and projects.
"""

import json
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

BASE, TOKEN, DIR = sys.argv[1].rstrip("/"), sys.argv[2], sys.argv[3]
API = BASE + "/api/v4"
os.makedirs(DIR, exist_ok=True)
CHECKING = {"checking", "unchecked", "preparing", "approvals_syncing"}


def ask(method, path, body=None, token=TOKEN):
    data = None if body is None else json.dumps(body).encode()
    req = urllib.request.Request(API + path, data=data, method=method)
    req.add_header("PRIVATE-TOKEN", token)
    req.add_header("Accept", "application/json")
    req.add_header("User-Agent", "mend")
    if data is not None:
        req.add_header("Content-Type", "application/json")
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            return r.status, list(r.headers.items()), r.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as e:
        return e.code, list(e.headers.items()), e.read().decode("utf-8", "replace")


def keep(name, got):
    status, headers, body = got
    # Only what the readers look at, and never a header that could carry a token.
    kept = [[k, v] for k, v in headers if k.lower() in ("content-type", "retry-after", "ratelimit-reset", "location")]
    with open(os.path.join(DIR, name + ".json"), "w") as f:
        json.dump({"status": status, "headers": kept, "body": body}, f, indent=1)
    print(f"{name}: {status} {body[:300]}")
    return got


def must(got, *ok):
    if got[0] not in ok:
        sys.exit(f"setup failed: {got[0]} {got[2][:500]}")
    return json.loads(got[2]) if got[2] else {}


def enc(path):
    return urllib.parse.quote(path, safe="")


def commit(project, branch, name, token=TOKEN):
    """A commit adding `name` on `branch`: made from main when the branch is not there yet, on top
    of it when it is (a fork has its project's branches from the start)."""
    there = ask("GET", f"/projects/{project}/repository/branches/{enc(branch)}", None, token)[0] == 200
    body = {"branch": branch, "commit_message": f"add {name}", "actions": [{"action": "create", "file_path": name, "content": f"{name}\n"}]}
    if not there:
        body["start_branch"] = "main"
    must(ask("POST", f"/projects/{project}/repository/commits", body, token), 201)


def settled(project, iid, seen):
    """The merge request once GitLab knows whether it may be merged, within two minutes; each
    status it went through kept in `seen`."""
    for _ in range(120):
        mr = must(ask("GET", f"/projects/{project}/merge_requests/{iid}"), 200)
        s = mr.get("detailed_merge_status", "")
        if not seen or seen[-1] != s:
            seen.append(s)
        if s not in CHECKING:
            return mr
        time.sleep(1)  # wait: GitLab checks a merge request in the background
    sys.exit(f"merge request !{iid} still {seen[-1]} after two minutes")


# The project, in a subgroup, as Mend names one: by its whole path.
group = must(ask("POST", "/groups", {"name": "mend-ce", "path": "mend-ce", "visibility": "public"}), 201)
sub = must(ask("POST", "/groups", {"name": "team", "path": "team", "parent_id": group["id"], "visibility": "public"}), 201)
project = must(ask("POST", "/projects", {"name": "app", "path": "app", "namespace_id": sub["id"], "initialize_with_readme": True, "visibility": "public", "default_branch": "main"}), 201)
P = enc("mend-ce/team/app")
commit(P, "mend/fix", "fix.txt")
commit(P, "mend/two", "two.txt")
commit(P, "feature/x", "slash.txt")

# Someone who may fork it, and their fork's own mend/fix, with a merge request into the project.
user = must(ask("POST", "/users", {"email": "forker@example.com", "username": "forker", "name": "Forker", "password": "a long made-up password for CE", "skip_confirmation": True}), 201)
ftok = must(ask("POST", f"/users/{user['id']}/personal_access_tokens", {"name": "forker", "scopes": ["api"], "expires_at": time.strftime("%Y-%m-%d", time.gmtime(time.time() + 2 * 86400))}), 201)["token"]
fork = must(ask("POST", f"/projects/{project['id']}/fork", {}, ftok), 201, 202)
for _ in range(120):
    f = must(ask("GET", f"/projects/{fork['id']}", None, ftok), 200)
    if f.get("import_status") in ("finished", "none"):
        break
    time.sleep(1)  # wait: GitLab makes a fork in the background
commit(fork["id"], "mend/fix", "theirs.txt", ftok)
fork_mr = must(ask("POST", f"/projects/{fork['id']}/merge_requests", {"source_branch": "mend/fix", "target_branch": "main", "target_project_id": project["id"], "title": "Not yours"}, ftok), 201)

# What Mend asks, in its order.
keep("user", ask("GET", "/user"))
keep("project", ask("GET", f"/projects/{P}"))
keep("open_fork_only", ask("GET", f"/projects/{P}/merge_requests?state=opened&source_branch=mend%2Ffix&target_branch=main&per_page=30"))
keep("fork_one", ask("GET", f"/projects/{P}/merge_requests/{fork_mr['iid']}"))
made = keep("made", ask("POST", f"/projects/{P}/merge_requests", {"source_branch": "mend/fix", "target_branch": "main", "title": "Fix the login loop", "description": "", "remove_source_branch": False}))
iid = json.loads(made[2])["iid"]
keep("just_made", ask("GET", f"/projects/{P}/merge_requests/{iid}"))
seen = []
mr = settled(P, iid, seen)
with open(os.path.join(DIR, "statuses.json"), "w") as f:
    json.dump(seen, f)
print("statuses after it was made:", seen)
keep("settled", ask("GET", f"/projects/{P}/merge_requests/{iid}"))
keep("dup", ask("POST", f"/projects/{P}/merge_requests", {"source_branch": "mend/fix", "target_branch": "main", "title": "Fix the login loop", "description": "", "remove_source_branch": False}))
keep("branch_main", ask("GET", f"/projects/{P}/repository/branches/main"))
keep("branch_slash", ask("GET", f"/projects/{P}/repository/branches/feature%2Fx"))
keep("branch_missing", ask("GET", f"/projects/{P}/repository/branches/trunk"))
keep("nobase", ask("POST", f"/projects/{P}/merge_requests", {"source_branch": "mend/fix", "target_branch": "trunk", "title": "Fix the login loop", "description": "", "remove_source_branch": False}))
keep("open_both", ask("GET", f"/projects/{P}/merge_requests?state=opened&source_branch=mend%2Ffix&target_branch=main&per_page=30"))
keep("moved", ask("PUT", f"/projects/{P}/merge_requests/{iid}/merge", {"sha": "0" * 40, "squash": True, "should_remove_source_branch": False}))

# A squash the project does not allow, on a second merge request.
two = must(ask("POST", f"/projects/{P}/merge_requests", {"source_branch": "mend/two", "target_branch": "main", "title": "Two", "description": "", "remove_source_branch": False}), 201)
two = settled(P, two["iid"], [])
must(ask("PUT", f"/projects/{project['id']}", {"squash_option": "never"}), 200)
keep("project_never", ask("GET", f"/projects/{P}"))
keep("squash_never", ask("PUT", f"/projects/{P}/merge_requests/{two['iid']}/merge", {"sha": two["sha"], "squash": True, "should_remove_source_branch": False}))
must(ask("PUT", f"/projects/{project['id']}", {"squash_option": "default_off"}), 200)

# Does a merge request GitLab must check again clear by itself, or only once something reads it
# alone? A push to its branch marks it; then only the list is read for a minute, then it alone.
commit(P, "mend/fix", "more.txt")
by_list = []
for _ in range(60):
    listed = must(ask("GET", f"/projects/{P}/merge_requests?state=opened&source_branch=mend%2Ffix&target_branch=main&per_page=30"), 200)
    s = next((m.get("detailed_merge_status", "") for m in listed if m["iid"] == iid), "")
    if not by_list or by_list[-1] != s:
        by_list.append(s)
    if s not in CHECKING and len(by_list) > 1:
        break
    time.sleep(1)  # wait: whether GitLab checks it with no one reading it alone
by_read = []
mr = settled(P, iid, by_read)
with open(os.path.join(DIR, "unchecked.json"), "w") as f:
    json.dump({"by_list": by_list, "by_read": by_read}, f)
print("after a push, read by the list alone:", by_list, "then read alone:", by_read)

# Merged, squashed, at the head Mend saw.
keep("merged", ask("PUT", f"/projects/{P}/merge_requests/{iid}/merge", {"sha": mr["sha"], "squash": True, "should_remove_source_branch": False}))
keep("merged_read", ask("GET", f"/projects/{P}/merge_requests/{iid}"))

# Refusals.
keep("unauth", ask("GET", f"/projects/{P}", None, "glpat-not-a-token-of-this-gitlab"))
rtok = must(ask("POST", f"/users/{user['id']}/personal_access_tokens", {"name": "read", "scopes": ["read_user"], "expires_at": time.strftime("%Y-%m-%d", time.gmtime(time.time() + 2 * 86400))}), 201)["token"]
keep("scope", ask("GET", f"/projects/{P}", None, rtok))
keep("notfound", ask("GET", f"/projects/{enc('mend-ce/team/none')}"))
keep("version", ask("GET", "/version"))
