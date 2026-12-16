//! GitLab merge requests and issues, backed by the user's `glab` CLI the same
//! way `github.rs` uses `gh`: AURQIS never sees or stores a GitLab token.
//! Results use the GitHub pane's field names so the UI renders both.

use crate::github::{resolve_cli, run_cli_checked, truncate_chars};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Project {
    pub host: String,
    /// Full path, including nested groups.
    pub path: String,
}

impl Project {
    pub fn web_url(&self) -> String {
        format!("https://{}/{}", self.host, self.path)
    }
    fn rest(&self, tail: &str) -> String {
        format!("projects/{}/{tail}", self.path.replace('/', "%2F"))
    }
}

/// Recognizes a GitLab remote by a host name label starting with `gitlab`
/// (gitlab.com, gitlab.example.com). Other host names could be any forge.
pub(crate) fn parse_remote(remote: &str) -> Option<Project> {
    let s = remote.trim();
    let (authority, path) = if let Some(rest) = ["https://", "http://", "ssh://"].iter().find_map(|p| s.strip_prefix(p)) {
        rest.split_once('/')?
    } else {
        let (lhs, path) = s.split_once(':')?;
        if lhs.contains('/') {
            return None;
        }
        (lhs, path)
    };
    let host = authority.rsplit_once('@').map_or(authority, |(_, h)| h);
    let host = host.split_once(':').map_or(host, |(h, _)| h).to_ascii_lowercase();
    let valid_host = host.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-'));
    if !valid_host || host.starts_with('-') || !host.split('.').any(|label| label.starts_with("gitlab")) {
        return None;
    }
    let path = path.trim_matches('/');
    let path = path.strip_suffix(".git").unwrap_or(path);
    let valid_segment = |seg: &str| {
        !seg.is_empty() && seg != "." && seg != ".." && !seg.starts_with('-')
            && seg.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
    };
    (path.contains('/') && path.split('/').all(valid_segment)).then(|| Project { host, path: path.to_string() })
}

pub(crate) fn resolve_glab() -> Option<PathBuf> {
    #[cfg(windows)]
    let extra = [std::env::var_os("ProgramFiles"), std::env::var_os("ProgramFiles(x86)"), std::env::var_os("LOCALAPPDATA").map(|d| PathBuf::from(d).join("Programs").into())]
        .into_iter().flatten().map(|dir| PathBuf::from(dir).join("glab").join("glab.exe")).collect();
    #[cfg(not(windows))]
    let extra = [Some("/opt/homebrew/bin".into()), Some("/usr/local/bin".into()), std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".local/bin"))]
        .into_iter().flatten().map(|dir: PathBuf| dir.join("glab")).collect();
    resolve_cli("glab", extra)
}

fn require_glab() -> Result<PathBuf, String> {
    resolve_glab().ok_or_else(|| "glab CLI が見つかりません。GitLab CLI をインストールしてください".to_string())
}

/// `fields` go out as plain strings (`--raw-field`): `--field` would read files for values starting with `@`.
fn api(glab: &Path, project: &Project, method: &str, endpoint: &str, fields: &[(&str, &str)]) -> Result<String, String> {
    let fields: Vec<String> = fields.iter().map(|(k, v)| format!("--raw-field={k}={v}")).collect();
    let mut args = vec!["api", "--hostname", &project.host, "--method", method];
    args.extend(fields.iter().map(String::as_str));
    args.push(endpoint);
    run_cli_checked(glab, None, &args)
}

fn graphql(glab: &Path, project: &Project, query: &str, extra: &[(&str, &str)]) -> Result<Value, String> {
    let mut fields = vec![("query", query), ("path", project.path.as_str())];
    fields.extend_from_slice(extra);
    project_data(&api(glab, project, "POST", "graphql", &fields)?)
}

fn project_data(raw: &str) -> Result<Value, String> {
    let mut reply: Value = serde_json::from_str(raw).map_err(|e| format!("GitLab JSON parse error: {e}"))?;
    if let Some(message) = reply["errors"][0]["message"].as_str() {
        return Err(format!("GitLab: {}", truncate_chars(message, 300)));
    }
    match reply["data"]["project"].take() {
        Value::Null => Err("GitLab のプロジェクトが見つからないか、アクセス権がありません".into()),
        project => Ok(project),
    }
}

pub(crate) fn authed(glab: &Path, project: &Project) -> bool {
    api(glab, project, "GET", "user", &[]).is_ok()
}

const OVERVIEW: &str = "query($path:ID!){project(fullPath:$path){\
mergeRequests(state:opened,first:20,sort:UPDATED_DESC){nodes{iid title draft author{username} sourceBranch targetBranch webUrl updatedAt headPipeline{status}}} \
issues(state:opened,first:20,sort:UPDATED_DESC){nodes{iid title author{username} labels{nodes{title}} webUrl updatedAt description}}}}";

fn checks_state(pipeline: &Value) -> &'static str {
    match pipeline["status"].as_str().unwrap_or("") {
        "SUCCESS" => "pass",
        "FAILED" | "CANCELED" => "fail",
        "CREATED" | "WAITING_FOR_RESOURCE" | "PREPARING" | "WAITING_FOR_CALLBACK" | "PENDING" | "RUNNING" | "SCHEDULED" | "CANCELING" => "pending",
        _ => "none",
    }
}

fn number(item: &Value) -> u64 {
    item["iid"].as_str().and_then(|s| s.parse().ok()).unwrap_or(0)
}

fn map_overview(project: &Value) -> (Vec<Value>, Vec<Value>) {
    let nodes = |key: &str| project[key]["nodes"].as_array().cloned().unwrap_or_default();
    let text = |v: &Value| v.as_str().unwrap_or("").to_string();
    let prs = nodes("mergeRequests").iter().map(|m| json!({
        "number": number(m), "title": text(&m["title"]), "state": "OPEN", "isDraft": m["draft"] == true,
        "author": text(&m["author"]["username"]), "headRefName": text(&m["sourceBranch"]), "baseRefName": text(&m["targetBranch"]),
        "url": text(&m["webUrl"]), "updatedAt": text(&m["updatedAt"]), "checksState": checks_state(&m["headPipeline"]),
    })).collect();
    let issues = nodes("issues").iter().map(|i| json!({
        "number": number(i), "title": text(&i["title"]), "state": "OPEN", "author": text(&i["author"]["username"]),
        "labels": i["labels"]["nodes"].as_array().into_iter().flatten().filter_map(|l| l["title"].as_str()).collect::<Vec<_>>(),
        "url": text(&i["webUrl"]), "updatedAt": text(&i["updatedAt"]), "body": truncate_chars(i["description"].as_str().unwrap_or(""), 1500),
    })).collect();
    (prs, issues)
}

/// Open merge requests and issues, in the GitHub pane's shape.
pub(crate) fn lists(glab: &Path, project: &Project) -> Result<(Vec<Value>, Vec<Value>), String> {
    graphql(glab, project, OVERVIEW, &[]).map(|data| map_overview(&data))
}

const FAILED_JOBS: &str = "query($path:ID!,$iid:String!){project(fullPath:$path){mergeRequest(iid:$iid){headPipeline{\
jobs(statuses:[FAILED],retried:false){nodes{id name webPath allowFailure}}}}}}";

#[derive(Debug, PartialEq)]
struct Job {
    id: String,
    name: String,
    /// Where the job ran: a fork's merge request has its pipeline in the fork.
    project: Project,
}

/// Jobs allowed to fail do not fail the pipeline, so they are left out.
fn failed_jobs(host: &str, data: &Value) -> Vec<Job> {
    data["mergeRequest"]["headPipeline"]["jobs"]["nodes"].as_array().into_iter().flatten()
        .filter(|job| job["allowFailure"] != true)
        .filter_map(|job| {
            let id = job["id"].as_str()?.rsplit('/').next()?;
            let (path, _) = job["webPath"].as_str()?.split_once("/-/jobs/")?;
            let project = parse_remote(&format!("https://{host}{path}"))?;
            (!id.is_empty() && id.bytes().all(|b| b.is_ascii_digit()))
                .then(|| Job { id: id.into(), name: job["name"].as_str().unwrap_or("").into(), project })
        })
        .collect()
}

/// A job trace without colors, section markers, timestamps and overwritten progress lines, cut at the final error.
fn tail_trace(raw: &str) -> String {
    let mut plain = String::with_capacity(raw.len());
    let mut chars = raw.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\u{1b}' && chars.peek() == Some(&'[') {
            chars.next();
            while chars.next().is_some_and(|c| !c.is_ascii_alphabetic()) {}
        } else {
            plain.push(c);
        }
    }
    let mut lines: Vec<&str> = plain.lines()
        .map(|line| line.trim_end_matches('\r').rsplit('\r').next().unwrap_or(""))
        // "2026-12-15T17:40:26.123456Z 01O text" (FF_TIMESTAMPS, on by default)
        .map(|line| match line.split_once(' ') {
            Some((time, rest)) if time.ends_with('Z') && time.contains('T') && time.len() >= 20 => rest.get(3..).map_or("", |r| r.strip_prefix(['+', ' ']).unwrap_or(r)),
            _ => line,
        })
        .filter(|line| !line.starts_with("section_start:") && !line.starts_with("section_end:"))
        .collect();
    if let Some(error) = lines.iter().rposition(|line| line.starts_with("ERROR: Job failed")) {
        lines.truncate(error + 1);
    }
    let text = lines[lines.len().saturating_sub(120)..].join("\n");
    let skip = text.chars().count().saturating_sub(8000);
    text.chars().skip(skip).collect::<String>().trim().to_string()
}

pub(crate) fn failures(project: &Project, number: u64) -> Result<Value, String> {
    let glab = require_glab()?;
    let data = graphql(&glab, project, FAILED_JOBS, &[("iid", &number.to_string())])?;
    Ok(failed_jobs(&project.host, &data).into_iter().enumerate().map(|(i, Job { id, name, project })| {
        // Each log is a separate download; the first few are enough to start on.
        let log = (i < 3).then(|| api(&glab, &project, "GET", &project.rest(&format!("jobs/{id}/trace")), &[]).ok()).flatten();
        json!({ "name": name, "url": format!("{}/-/jobs/{id}", project.web_url()), "log": log.map(|l| tail_trace(&l)).unwrap_or_default() })
    }).collect())
}

/// Opens a merge request from an already pushed branch into the default branch.
pub(crate) fn create(project: &Project, branch: &str, title: &str, body: &str, draft: bool) -> Result<String, String> {
    let glab = require_glab()?;
    let data = graphql(&glab, project, "query($path:ID!){project(fullPath:$path){repository{rootRef}}}", &[])?;
    let target = data["repository"]["rootRef"].as_str().ok_or("GitLab の既定ブランチを確認できませんでした")?;
    if target == branch {
        return Err(format!("既定ブランチ（{target}）からは作成できません。別のブランチに切り替えてください"));
    }
    let title = if draft { format!("Draft: {title}") } else { title.to_string() };
    let raw = api(&glab, project, "POST", &project.rest("merge_requests"), &[
        ("source_branch", branch), ("target_branch", target), ("title", &title), ("description", body),
    ])?;
    let reply: Value = serde_json::from_str(&raw).map_err(|e| format!("GitLab JSON parse error: {e}"))?;
    reply["web_url"].as_str().map(str::to_string)
        .ok_or_else(|| "glab の出力から作成済み MR の URL を確認できませんでした。MR 一覧を確認してください".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn project() -> Project {
        Project { host: "gitlab.com".into(), path: "group/sub/app".into() }
    }

    #[test]
    fn recognizes_gitlab_remotes_only() {
        for remote in [
            "https://gitlab.com/group/sub/app.git", "https://user:pw@gitlab.com/group/sub/app", "git@gitlab.com:group/sub/app.git",
            "ssh://git@gitlab.com:2222/group/sub/app.git",
        ] {
            assert_eq!(parse_remote(remote), Some(project()), "{remote}");
        }
        assert_eq!(parse_remote("git@gitlab.example.co.jp:a/b.git").unwrap().host, "gitlab.example.co.jp");
        for remote in [
            "https://github.com/a/b.git", "https://notgitlab.com/a/b", "https://gitlab.com/only", "https://gitlab.com/a/../b",
            "https://gitlab.com/a/-x", "git@-gitlab.com:a/b", "https://gitlab.com/a/b?x=1", "D:/gitlab/repo", "",
        ] {
            assert_eq!(parse_remote(remote), None, "{remote}");
        }
        assert_eq!(project().rest("merge_requests"), "projects/group%2Fsub%2Fapp/merge_requests");
    }

    #[test]
    fn maps_merge_requests_and_issues_to_the_pane_shape() {
        let data = project_data(&json!({"data":{"project":{
            "mergeRequests":{"nodes":[
                {"iid":"12","title":"Fix","draft":true,"author":{"username":"a"},"sourceBranch":"f","targetBranch":"main","webUrl":"u","updatedAt":"t","headPipeline":{"status":"FAILED"}},
                {"iid":"13","title":"No CI","draft":false,"author":null,"headPipeline":null}]},
            "issues":{"nodes":[{"iid":"7","title":"Bug","author":{"username":"b"},"labels":{"nodes":[{"title":"type::bug"}]},"webUrl":"i","updatedAt":"t","description":null}]}
        }}}).to_string()).unwrap();
        let (prs, issues) = map_overview(&data);
        assert_eq!((prs[0]["number"].as_u64(), prs[0]["isDraft"].as_bool(), prs[0]["checksState"].as_str()), (Some(12), Some(true), Some("fail")));
        assert_eq!((prs[1]["author"].as_str(), prs[1]["checksState"].as_str()), (Some(""), Some("none")));
        assert_eq!((issues[0]["number"].as_u64(), &issues[0]["labels"], issues[0]["body"].as_str()), (Some(7), &json!(["type::bug"]), Some("")));
    }

    #[test]
    fn reports_api_errors_and_missing_projects() {
        assert!(project_data(r#"{"errors":[{"message":"bad query"}]}"#).unwrap_err().contains("bad query"));
        assert!(project_data(r#"{"data":{"project":null}}"#).is_err());
    }

    #[test]
    fn lists_only_jobs_that_fail_the_pipeline() {
        let data = json!({"mergeRequest":{"headPipeline":{"jobs":{"nodes":[
            {"id":"gid://gitlab/Ci::Build/42","name":"test","webPath":"/fork.owner/app/-/jobs/42","allowFailure":false},
            {"id":"gid://gitlab/Ci::Build/43","name":"lint","webPath":"/x","allowFailure":true}]}}}});
        let ran_in = Project { host: "gitlab.com".into(), path: "fork.owner/app".into() };
        assert_eq!(failed_jobs("gitlab.com", &data), [Job { id: "42".into(), name: "test".into(), project: ran_in }]);
        assert!(failed_jobs("gitlab.com", &json!({"mergeRequest":{"headPipeline":null}})).is_empty());
    }

    #[test]
    fn trace_is_cleaned_and_ends_at_the_failure() {
        let raw = "section_start:1:step\r\u{1b}[0K\u{1b}[32;1m$ go test\u{1b}[0;m\n10%\r50%\r100%\n2026-12-15T17:40:26.123456Z 01O --- FAIL: TestX\n2026-12-15T17:40:26.123456Z 01O+again\nERROR: Job failed: exit code 1\ncleanup\n";
        assert_eq!(tail_trace(raw), "$ go test\n100%\n--- FAIL: TestX\nagain\nERROR: Job failed: exit code 1");
    }
}
