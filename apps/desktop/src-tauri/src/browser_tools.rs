//! Element picking and screenshots for the built-in browser on Windows.
//!
//! The picker runs in an isolated world, so page scripts can neither replace
//! its functions nor read its state. Its result is still page content: the
//! front end treats it as untrusted text.

use crate::underlay_windows::devtools;
use serde_json::{json, Value};
use std::{
    sync::atomic::{AtomicU64, Ordering},
    time::Duration,
};
use tauri::WebviewWindow;

const PICK: &str = include_str!("../underlay-windows/pick.js");
const CANCEL: &str = "globalThis.__aurqisPickCancel?.()";
const PICKING: &str = "typeof globalThis.__aurqisPickCancel === 'function'";
const VIEWPORT: &str = "({width: innerWidth, height: innerHeight, dpr: devicePixelRatio})";
const REPLY_LIMIT: Option<Duration> = Some(Duration::from_secs(15));
const MAX_EDGE: f64 = 2048.0;
const MAX_IMAGE: usize = 4 * (20 * 1024 * 1024usize).div_ceil(3);

async fn evaluate(
    window: &WebviewWindow,
    session: u64,
    expression: &str,
    limit: Option<Duration>,
) -> Result<Value, String> {
    let tree = devtools(window, session, "Page.getFrameTree", json!({}), REPLY_LIMIT).await?;
    let world = devtools(
        window,
        session,
        "Page.createIsolatedWorld",
        json!({"frameId": tree["frameTree"]["frame"]["id"], "worldName": "aurqis-tools"}),
        REPLY_LIMIT,
    )
    .await?;
    let mut reply = devtools(
        window,
        session,
        "Runtime.evaluate",
        json!({
            "expression": expression,
            "contextId": world["executionContextId"],
            "awaitPromise": true,
            "returnByValue": true,
        }),
        limit,
    )
    .await?;
    if let Some(error) = reply["exceptionDetails"].as_object() {
        return Err(error["text"].as_str().unwrap_or("Page script failed").into());
    }
    Ok(reply["result"]["value"].take())
}

/// Clips to the viewport and limits the longest edge of the resulting image.
fn clip(viewport: &Value, rect: Option<&Value>) -> Option<Value> {
    let number = |value: &Value| value.as_f64().filter(|n| n.is_finite());
    let (width, height) = (number(&viewport["width"])?, number(&viewport["height"])?);
    let dpr = number(&viewport["dpr"]).filter(|n| *n > 0.0)?;
    let (mut left, mut top, mut right, mut bottom) = (0.0, 0.0, width, height);
    if let Some(rect) = rect {
        const PADDING: f64 = 8.0;
        let (x, y) = (number(&rect["x"])?, number(&rect["y"])?);
        left = (x - PADDING).clamp(0.0, width);
        top = (y - PADDING).clamp(0.0, height);
        right = (x + number(&rect["width"])? + PADDING).clamp(0.0, width);
        bottom = (y + number(&rect["height"])? + PADDING).clamp(0.0, height);
    }
    let (w, h) = (right - left, bottom - top);
    if w < 1.0 || h < 1.0 {
        return None;
    }
    let scale = (MAX_EDGE / (w.max(h) * dpr)).min(1.0);
    Some(json!({"x": left, "y": top, "width": w, "height": h, "scale": scale}))
}

async fn screenshot(window: &WebviewWindow, session: u64, clip: Value) -> Result<String, String> {
    let mut reply = devtools(
        window,
        session,
        "Page.captureScreenshot",
        json!({"format": "png", "clip": clip}),
        REPLY_LIMIT,
    )
    .await?;
    match reply["data"].take() {
        Value::String(data) if !data.is_empty() && data.len() <= MAX_IMAGE => Ok(data),
        _ => Err("Invalid browser frame".into()),
    }
}

#[tauri::command]
pub async fn browser_capture(window: WebviewWindow, session: u64) -> Result<String, String> {
    let viewport = evaluate(&window, session, VIEWPORT, REPLY_LIMIT).await?;
    let area = clip(&viewport, None).ok_or("The browser page has no visible area")?;
    screenshot(&window, session, area).await
}

static CANCELS: AtomicU64 = AtomicU64::new(0);

/// Waits for one pick. None means that the page was replaced: DevTools drops
/// the pending call without an answer when navigation changes the renderer.
async fn pick_once(window: &WebviewWindow, session: u64) -> Result<Option<Value>, String> {
    let pick = evaluate(window, session, PICK, None);
    tokio::pin!(pick);
    let mut missing = 0;
    loop {
        tokio::select! {
            picked = &mut pick => return unless_replaced(picked),
            _ = tokio::time::sleep(Duration::from_secs(1)) => {}
        }
        let alive = tokio::select! {
            picked = &mut pick => return unless_replaced(picked),
            alive = evaluate(window, session, PICKING, REPLY_LIMIT) => alive,
        };
        match alive {
            Ok(Value::Bool(true)) => missing = 0,
            Err(error) if !page_went_away(&error) => return Err(error),
            // A finished pick also clears the marker just before it answers.
            _ => missing += 1,
        }
        if missing == 2 {
            return Ok(None);
        }
    }
}

/// Waits for a click in the page, across navigations. Resolves to null when
/// the user cancels.
#[tauri::command]
pub async fn browser_pick_element(window: WebviewWindow, session: u64) -> Result<Value, String> {
    let started = CANCELS.load(Ordering::Relaxed);
    let element = loop {
        if let Some(element) = pick_once(&window, session).await? {
            break element;
        }
        if CANCELS.load(Ordering::Relaxed) != started {
            return Ok(Value::Null);
        }
    };
    if !element.is_object() {
        return Ok(Value::Null);
    }
    let image = match clip(&element["viewport"], Some(&element["rect"])) {
        Some(area) => screenshot(&window, session, area).await.ok(),
        None => None,
    };
    Ok(json!({"element": element, "image": image}))
}

#[tauri::command]
pub async fn browser_cancel_pick(window: WebviewWindow, session: u64) -> Result<(), String> {
    CANCELS.fetch_add(1, Ordering::Relaxed);
    evaluate(&window, session, CANCEL, REPLY_LIMIT)
        .await
        .map(|_| ())
}

fn unless_replaced(picked: Result<Value, String>) -> Result<Option<Value>, String> {
    match picked {
        Err(error) if page_went_away(&error) => Ok(None),
        picked => picked.map(Some),
    }
}

fn page_went_away(error: &str) -> bool {
    let error = error.to_ascii_lowercase();
    ["context was destroyed", "navigated", "promise was collected", "cannot find context"]
        .iter()
        .any(|known| error.contains(known))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clips_an_element_to_the_viewport_and_limits_its_size() {
        let viewport = json!({"width": 1000, "height": 800, "dpr": 1.5});
        let inside = clip(
            &viewport,
            Some(&json!({"x": 100, "y": 50, "width": 200, "height": 40})),
        );
        assert_eq!(
            inside,
            Some(json!({"x": 92.0, "y": 42.0, "width": 216.0, "height": 56.0, "scale": 1.0}))
        );
        let edge = clip(
            &viewport,
            Some(&json!({"x": -20, "y": 700, "width": 4000, "height": 900})),
        )
        .unwrap();
        assert_eq!((edge["x"].as_f64(), edge["width"].as_f64()), (Some(0.0), Some(1000.0)));
        assert_eq!(edge["height"].as_f64(), Some(108.0));
        let large = clip(&json!({"width": 4096, "height": 800, "dpr": 2}), None).unwrap();
        assert_eq!(large["scale"].as_f64(), Some(0.25));
        let outside = json!({"x": 5000, "y": 0, "width": 10, "height": 10});
        assert_eq!(clip(&viewport, Some(&outside)), None);
        assert_eq!(clip(&Value::Null, None), None);
    }
}
