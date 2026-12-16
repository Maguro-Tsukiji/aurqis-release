//! Linear and Jira Cloud issue lists.
//!
//! Tokens are stored host-side and never return to the webview. Requests do
//! not follow redirects, so a token only ever reaches the configured host.

use crate::secrets::write_secret_file;
use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    io::Read,
    path::{Path, PathBuf},
    time::Duration,
};
use tauri::{AppHandle, Manager};

const LINEAR_URL: &str = "https://api.linear.app/graphql";
const LIMIT: usize = 50;
const MAX_REPLY: u64 = 8 * 1024 * 1024;
const ISSUE_FIELDS: &str = "identifier title url description branchName priorityLabel updatedAt \
                            state { name } labels { nodes { name } }";

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct Account {
    token: String,
    /// Jira only: site origin and account email.
    site: String,
    email: String,
    /// Display name returned by the service when the account was connected.
    name: String,
}

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(default)]
struct Store {
    linear: Option<Account>,
    jira: Option<Account>,
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TrackerIssue {
    key: String,
    title: String,
    url: String,
    body: String,
    status: String,
    priority: String,
    labels: Vec<String>,
    branch: String,
    updated_at: String,
}

impl Store {
    fn slot(&mut self, tracker: &str) -> Result<&mut Option<Account>, String> {
        match tracker {
            "linear" => Ok(&mut self.linear),
            "jira" => Ok(&mut self.jira),
            _ => Err("Unknown issue tracker".into()),
        }
    }
}

fn store_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    Ok(dir.join("issue-trackers.json"))
}

fn load(path: &Path) -> Store {
    std::fs::read_to_string(path)
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default()
}

fn save(path: &Path, store: &Store) -> Result<(), String> {
    let raw = serde_json::to_vec_pretty(store).map_err(|e| e.to_string())?;
    write_secret_file(path, &raw)
}

fn agent() -> ureq::Agent {
    ureq::AgentBuilder::new()
        .timeout(Duration::from_secs(20))
        .redirects(0)
        .build()
}

/// Accepts "example.atlassian.net" or a pasted page URL and keeps the origin.
fn jira_site(raw: &str) -> Result<String, String> {
    let raw = raw.trim();
    let full = if raw.contains("://") { raw.to_string() } else { format!("https://{raw}") };
    let url = url::Url::parse(&full).map_err(|_| "invalid_site".to_string())?;
    if url.scheme() != "https" || !url.username().is_empty() || url.password().is_some() {
        return Err("invalid_site".into());
    }
    match url.host_str() {
        Some(host) if host.contains('.') => Ok(url.origin().ascii_serialization()),
        _ => Err("invalid_site".into()),
    }
}

fn read_json(result: Result<ureq::Response, ureq::Error>) -> Result<Value, String> {
    match result {
        Ok(response) if response.status() < 300 => {
            serde_json::from_reader(response.into_reader().take(MAX_REPLY))
                .map_err(|e| format!("Unexpected response: {e}"))
        }
        Ok(response) => Err(format!("HTTP {}", response.status())),
        Err(ureq::Error::Status(401 | 403, _)) => Err("unauthorized".into()),
        Err(ureq::Error::Status(code, response)) => {
            let body: Value =
                serde_json::from_reader(response.into_reader().take(MAX_REPLY)).unwrap_or_default();
            let detail = body["errorMessages"][0].as_str().or(body["errors"][0]["message"].as_str());
            Err(format!("HTTP {code} {}", detail.unwrap_or_default()).trim().to_string())
        }
        Err(error) => Err(error.to_string()),
    }
}

fn linear(url: &str, account: &Account, query: &str, variables: Value) -> Result<Value, String> {
    let mut body = read_json(
        agent()
            .post(url)
            .set("Authorization", &account.token)
            .set("Content-Type", "application/json")
            .send_string(&json!({"query": query, "variables": variables}).to_string()),
    )?;
    if let Some(error) = body["errors"].get(0) {
        return Err(if error["extensions"]["code"] == "AUTHENTICATION_ERROR" {
            "unauthorized".into()
        } else {
            error["message"].as_str().unwrap_or("Linear error").into()
        });
    }
    Ok(body["data"].take())
}

fn jira(base: &str, account: &Account, path: &str, query: &[(&str, &str)]) -> Result<Value, String> {
    let basic = base64::engine::general_purpose::STANDARD
        .encode(format!("{}:{}", account.email, account.token));
    let mut request = agent()
        .get(&format!("{base}/rest/api/2/{path}"))
        .set("Authorization", &format!("Basic {basic}"))
        .set("Accept", "application/json");
    for (key, value) in query {
        request = request.query(key, value);
    }
    read_json(request.call())
}

fn text(value: &Value) -> String {
    value.as_str().unwrap_or_default().to_string()
}

fn linear_issues(url: &str, account: &Account, search: &str) -> Result<Vec<TrackerIssue>, String> {
    let data = if search.is_empty() {
        let query = format!(
            "query($first: Int!) {{ issues(first: $first, orderBy: updatedAt, filter: {{ \
             assignee: {{ isMe: {{ eq: true }} }}, \
             state: {{ type: {{ nin: [\"completed\", \"canceled\"] }} }} }}) \
             {{ nodes {{ {ISSUE_FIELDS} }} }} }}"
        );
        linear(url, account, &query, json!({"first": LIMIT}))?["issues"].take()
    } else {
        let query = format!(
            "query($first: Int!, $term: String!) {{ searchIssues(first: $first, term: $term) \
             {{ nodes {{ {ISSUE_FIELDS} }} }} }}"
        );
        linear(url, account, &query, json!({"first": LIMIT, "term": search}))?["searchIssues"].take()
    };
    let nodes = data["nodes"].as_array().ok_or("Unexpected response from Linear")?;
    Ok(nodes
        .iter()
        .map(|node| TrackerIssue {
            key: text(&node["identifier"]),
            title: text(&node["title"]),
            url: text(&node["url"]),
            body: text(&node["description"]),
            status: text(&node["state"]["name"]),
            priority: text(&node["priorityLabel"]),
            labels: names(&node["labels"]["nodes"]),
            branch: text(&node["branchName"]),
            updated_at: text(&node["updatedAt"]),
        })
        .collect())
}

fn names(list: &Value) -> Vec<String> {
    let list = list.as_array().map(Vec::as_slice).unwrap_or_default();
    list.iter().filter_map(|label| label["name"].as_str().or(label.as_str())).map(Into::into).collect()
}

/// Issue keys match exactly; anything else is a text search.
fn jql(search: &str) -> String {
    if search.is_empty() {
        return "assignee = currentUser() AND statusCategory != Done ORDER BY updated DESC".into();
    }
    let is_key = search.split_once('-').is_some_and(|(project, number)| {
        project.starts_with(|c: char| c.is_ascii_alphabetic())
            && project.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
            && !number.is_empty()
            && number.chars().all(|c| c.is_ascii_digit())
    });
    if is_key {
        return format!("key = \"{search}\"");
    }
    // The inner quotes make a phrase, so Lucene operators in user input are plain text.
    let words: String = search.chars().map(|c| if matches!(c, '"' | '\\') { ' ' } else { c }).collect();
    format!("text ~ \"\\\"{}\\\"\" ORDER BY updated DESC", words.trim())
}

fn jira_issues(base: &str, account: &Account, search: &str) -> Result<Vec<TrackerIssue>, String> {
    let limit = LIMIT.to_string();
    let data = jira(
        base,
        account,
        "search/jql",
        &[
            ("jql", &jql(search)),
            ("maxResults", &limit),
            ("fields", "summary,description,status,labels,priority,updated"),
        ],
    )?;
    let issues = data["issues"].as_array().ok_or("Unexpected response from Jira")?;
    Ok(issues
        .iter()
        .map(|issue| {
            let (key, fields) = (text(&issue["key"]), &issue["fields"]);
            TrackerIssue {
                url: format!("{}/browse/{key}", account.site),
                key,
                title: text(&fields["summary"]),
                body: text(&fields["description"]),
                status: text(&fields["status"]["name"]),
                priority: text(&fields["priority"]["name"]),
                labels: names(&fields["labels"]),
                branch: String::new(),
                updated_at: text(&fields["updated"]),
            }
        })
        .collect())
}

fn state(store: &Store) -> Value {
    let view = |account: &Option<Account>| {
        account.as_ref().map(|a| json!({"name": a.name, "site": a.site, "email": a.email}))
    };
    json!({"linear": view(&store.linear), "jira": view(&store.jira)})
}

#[tauri::command(async)]
pub fn tracker_state(app: AppHandle) -> Result<Value, String> {
    Ok(state(&load(&store_path(&app)?)))
}

/// Saves the account only after the service has accepted it.
#[tauri::command(async)]
pub fn tracker_connect(
    app: AppHandle,
    tracker: String,
    token: String,
    site: Option<String>,
    email: Option<String>,
) -> Result<Value, String> {
    let mut account = Account { token: token.trim().into(), ..Default::default() };
    if account.token.is_empty() {
        return Err("unauthorized".into());
    }
    account.name = if tracker == "jira" {
        account.site = jira_site(&site.unwrap_or_default())?;
        account.email = email.unwrap_or_default().trim().into();
        text(&jira(&account.site, &account, "myself", &[])?["displayName"])
    } else {
        text(&linear(LINEAR_URL, &account, "{ viewer { name } }", json!({}))?["viewer"]["name"])
    };
    let path = store_path(&app)?;
    let mut store = load(&path);
    *store.slot(&tracker)? = Some(account);
    save(&path, &store)?;
    Ok(state(&store))
}

#[tauri::command(async)]
pub fn tracker_disconnect(app: AppHandle, tracker: String) -> Result<Value, String> {
    let path = store_path(&app)?;
    let mut store = load(&path);
    *store.slot(&tracker)? = None;
    save(&path, &store)?;
    Ok(state(&store))
}

#[tauri::command(async)]
pub fn tracker_issues(
    app: AppHandle,
    tracker: String,
    search: String,
) -> Result<Vec<TrackerIssue>, String> {
    let mut store = load(&store_path(&app)?);
    let account = store.slot(&tracker)?.take().ok_or("not_connected")?;
    let search: String = search.trim().chars().take(200).collect();
    if tracker == "jira" {
        jira_issues(&account.site, &account, &search)
    } else {
        linear_issues(LINEAR_URL, &account, &search)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    /// Serves one response and returns the request it received.
    fn serve(status: &str, body: Value) -> (String, std::thread::JoinHandle<String>) {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let status = status.to_string();
        let thread = std::thread::spawn(move || {
            let (mut socket, _) = listener.accept().unwrap();
            let (mut request, mut buffer) = (Vec::new(), [0u8; 4096]);
            loop {
                let n = socket.read(&mut buffer).unwrap();
                request.extend_from_slice(&buffer[..n]);
                let text = String::from_utf8_lossy(&request);
                let Some((head, sent)) = text.split_once("\r\n\r\n") else { continue };
                let length = head.to_lowercase().lines().find_map(|line| {
                    line.strip_prefix("content-length:").and_then(|v| v.trim().parse::<usize>().ok())
                });
                if n == 0 || sent.len() >= length.unwrap_or(0) {
                    break;
                }
            }
            let body = body.to_string();
            write!(
                socket,
                "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            )
            .unwrap();
            String::from_utf8_lossy(&request).into_owned()
        });
        (base, thread)
    }

    fn account() -> Account {
        Account {
            token: "test-token".into(),
            site: "https://team.atlassian.net".into(),
            email: "me@example.invalid".into(),
            name: String::new(),
        }
    }

    #[test]
    fn reads_linear_issues_and_reports_rejected_tokens() {
        let (url, request) = serve(
            "200 OK",
            json!({"data": {"issues": {"nodes": [{
                "identifier": "ENG-7", "title": "Fix login", "url": "https://linear.app/t/issue/ENG-7",
                "description": null, "branchName": "me/eng-7", "priorityLabel": "High",
                "updatedAt": "2026-12-01T00:00:00Z", "state": {"name": "Todo"},
                "labels": {"nodes": [{"name": "bug"}]}
            }]}}}),
        );
        let issues = linear_issues(&url, &account(), "").unwrap();
        assert_eq!((issues[0].key.as_str(), issues[0].body.as_str()), ("ENG-7", ""));
        assert_eq!(issues[0].labels, ["bug"]);
        assert!(request.join().unwrap().contains("Authorization: test-token\r\n"));

        let error = json!({"errors": [{"message": "x", "extensions": {"code": "AUTHENTICATION_ERROR"}}]});
        let (url, _request) = serve("200 OK", error);
        assert_eq!(linear_issues(&url, &account(), "a").unwrap_err(), "unauthorized");
    }

    #[test]
    fn reads_jira_issues_and_never_follows_a_redirect() {
        let (base, request) = serve(
            "200 OK",
            json!({"issues": [{"key": "APP-3", "fields": {
                "summary": "Crash", "description": "steps", "status": {"name": "Open"},
                "labels": ["ios"], "priority": null, "updated": "2026-12-01T00:00:00.000+0900"
            }}]}),
        );
        let issues = jira_issues(&base, &account(), "").unwrap();
        assert_eq!(issues[0].url, "https://team.atlassian.net/browse/APP-3");
        assert_eq!((issues[0].labels[0].as_str(), issues[0].priority.as_str()), ("ios", ""));
        let request = request.join().unwrap();
        assert!(request.starts_with("GET /rest/api/2/search/jql?jql=assignee"));
        assert!(request.contains("Authorization: Basic bWVAZXhhbXBsZS5pbnZhbGlkOnRlc3QtdG9rZW4=\r\n"));

        let (base, _request) = serve("302 Found", json!({}));
        assert_eq!(jira_issues(&base, &account(), "").unwrap_err(), "HTTP 302");
    }

    #[test]
    fn builds_jql_that_user_input_cannot_extend() {
        assert_eq!(jql("app-12"), "key = \"app-12\"");
        assert_eq!(
            jql(r#"x" OR project = "Y\"#),
            r#"text ~ "\"x  OR project =  Y\"" ORDER BY updated DESC"#
        );
        assert!(jql("sign-in").starts_with("text ~ "));
    }

    #[test]
    fn accepts_only_https_sites_and_hides_tokens() {
        assert_eq!(jira_site(" team.atlassian.net ").unwrap(), "https://team.atlassian.net");
        assert_eq!(
            jira_site("https://team.atlassian.net/jira/software/projects/A").unwrap(),
            "https://team.atlassian.net"
        );
        for bad in ["", "team", "http://team.atlassian.net", "https://a:b@team.atlassian.net"] {
            assert!(jira_site(bad).is_err(), "{bad}");
        }
        let store = Store { linear: Some(account()), jira: None };
        assert!(!state(&store).to_string().contains("test-token"));
    }
}
