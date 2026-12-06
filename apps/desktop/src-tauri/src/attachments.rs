// Agent avatars, bundled adapter icons, and attachment storage (included by lib.rs).

/// Agent icons, like the AI message board's avatars: one image file per
/// agent under the app data dir, changeable from the settings screen.
/// The frontend receives a data URL so no asset-protocol setup is needed.
const AVATAR_EXTS: [&str; 4] = ["png", "jpg", "jpeg", "webp"];

fn valid_adapter_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

fn avatar_file(state: &HostState, adapter_id: &str) -> Option<PathBuf> {
    if !valid_adapter_id(adapter_id) {
        return None;
    }
    let dir = state.avatars_dir.lock().unwrap().clone();
    if dir.as_os_str().is_empty() {
        return None;
    }
    AVATAR_EXTS
        .iter()
        .map(|ext| dir.join(format!("{adapter_id}.{ext}")))
        .find(|p| p.exists())
}

fn avatar_data_url_bytes(bytes: &[u8], mime: &str) -> String {
    use base64::Engine;
    format!(
        "data:{mime};base64,{}",
        base64::engine::general_purpose::STANDARD.encode(bytes)
    )
}

fn avatar_data_url(path: &PathBuf) -> Option<String> {
    let bytes = std::fs::read(path).ok()?;
    let mime = match path.extension().and_then(|e| e.to_str()).unwrap_or("") {
        "png" => "image/png",
        "webp" => "image/webp",
        "gif" => "image/gif",
        _ => "image/jpeg",
    };
    Some(avatar_data_url_bytes(&bytes, mime))
}

#[tauri::command]
fn agent_avatar(state: State<'_, HostState>, adapter_id: String) -> Option<String> {
    avatar_file(&state, &adapter_id).and_then(|p| avatar_data_url(&p))
}

fn bundled_adapter_icon_bytes(adapter_id: &str) -> Option<&'static [u8]> {
    match adapter_id {
        "antigravity" => Some(include_bytes!("../../../../adapters/antigravity/icon.png")),
        "claude-code" => Some(include_bytes!("../../../../adapters/claude-code/icon.png")),
        "codex" => Some(include_bytes!("../../../../adapters/codex/icon.png")),
        "chatgpt-dot" => Some(include_bytes!("../../../../adapters/dot/icon.png")),
        "muse" => Some(include_bytes!("../../../../adapters/muse-queue/icon.png")),
        "opencode" => Some(include_bytes!("../../../../adapters/opencode/icon.png")),
        _ => None,
    }
}

fn find_icon_in_folder(folder: &std::path::Path) -> Option<PathBuf> {
    AVATAR_EXTS
        .iter()
        .map(|ext| folder.join(format!("icon.{ext}")))
        .find(|p| p.exists())
}

fn resolve_adapter_default_icon(adapter_id: &str, roots: &[PathBuf]) -> Option<String> {
    if !valid_adapter_id(adapter_id) {
        return None;
    }
    let mut found: Option<PathBuf> = None;
    for root in roots {
        if let Ok(entries) = std::fs::read_dir(root) {
            for entry in entries.flatten() {
                let folder = entry.path();
                let Ok(raw) = std::fs::read_to_string(folder.join("agent-adapter.json")) else {
                    continue;
                };
                let Ok(v) = serde_json::from_str::<serde_json::Value>(&raw) else {
                    continue;
                };
                if v.get("id").and_then(|i| i.as_str()) != Some(adapter_id) {
                    continue;
                }
                if let Some(p) = find_icon_in_folder(&folder) {
                    found = Some(p);
                }
            }
        }
        if found.is_none() && adapter_id == "chatgpt-dot" {
            found = find_icon_in_folder(&root.join("dot"));
        }
    }
    found
        .and_then(|p| avatar_data_url(&p))
        .or_else(|| {
            bundled_adapter_icon_bytes(adapter_id)
                .map(|bytes| avatar_data_url_bytes(bytes, "image/png"))
        })
}

/// An adapter package may bundle a default icon — icon.png /
/// icon.jpg / icon.webp next to its agent-adapter.json, normally
/// the icon of the app the adapter fronts. It is the fallback
/// shown for the adapter's agents until a per-agent icon is set.
/// User-installed packages win over repo ones, mirroring
/// discover_agent_packages; built-in adapters fall back to the
/// embedded PNG assets when running outside a repo checkout.
#[tauri::command]
fn adapter_default_icon(adapter_id: String) -> Option<String> {
    let mut roots = vec![std::path::PathBuf::from(project_root()).join("adapters")];
    if let Some(dir) = AGENT_PACKAGES_DIR.get() {
        roots.push(dir.clone());
    }
    resolve_adapter_default_icon(&adapter_id, &roots)
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct StoredAttachment {
    id: String,
    name: String,
    mime: String,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct ResolvedComposerAttachment {
    kind: String,
    id: Option<String>,
    name: String,
    mime: Option<String>,
    path: String,
    ext: String,
    is_dir: bool,
    data_url: Option<String>,
}

fn attachments_dir(app: &AppHandle) -> Option<PathBuf> {
    app.path().app_data_dir().ok().map(|d| d.join("attachments"))
}

fn sniff_image_bytes(bytes: &[u8]) -> Option<(&'static str, &'static str)> {
    if bytes.len() < 4 {
        return None;
    }
    if bytes.starts_with(&[0x89, 0x50, 0x4E, 0x47]) {
        Some(("png", "image/png"))
    } else if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        Some(("jpg", "image/jpeg"))
    } else if bytes.starts_with(b"GIF8") {
        Some(("gif", "image/gif"))
    } else if bytes.len() >= 12 && bytes.starts_with(b"RIFF") && &bytes[8..12] == b"WEBP" {
        Some(("webp", "image/webp"))
    } else {
        None
    }
}

fn next_attachment_seq() -> Option<(u128, u64)> {
    static COUNTER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let seq = COUNTER.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let millis = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .ok()?
        .as_millis();
    Some((millis, seq))
}

fn encode_data_url(mime: &str, bytes: &[u8]) -> String {
    use base64::Engine;
    format!(
        "data:{mime};base64,{}",
        base64::engine::general_purpose::STANDARD.encode(bytes)
    )
}

fn sanitize_pasted_filename(raw: &str) -> String {
    let base = raw
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or("")
        .trim();
    let cleaned: String = base
        .chars()
        .filter(|c| !c.is_control() && !matches!(c, '\0' | '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*'))
        .collect();
    let trimmed = cleaned.trim_matches('.');
    if trimmed.is_empty() {
        "file".to_string()
    } else {
        trimmed.chars().take(120).collect()
    }
}

/// Copy an agent-referenced image into the app's own attachment store
/// (spec v1.4 message attachments). The agent's file may live in a
/// worktree that later gets discarded, so the chat keeps its own copy.
/// Images only, 20 MB cap; anything else is refused with None.
#[tauri::command]
fn store_attachment(app: AppHandle, path: String, name: String) -> Option<StoredAttachment> {
    let src = PathBuf::from(&path);
    let ext = src.extension().and_then(|e| e.to_str()).unwrap_or("").to_lowercase();
    let expected_mime = match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "gif" => "image/gif",
        _ => return None,
    };
    let meta = std::fs::metadata(&src).ok()?;
    if !meta.is_file() || meta.len() > 20 * 1024 * 1024 {
        return None;
    }
    // The extension alone is not proof: sniff the magic bytes so a
    // non-image file renamed to .png is refused, per spec v1.4.
    let mut head = [0u8; 12];
    let n = {
        use std::io::Read;
        let mut f = std::fs::File::open(&src).ok()?;
        f.read(&mut head).ok()?
    };
    let (_, sniffed_mime) = sniff_image_bytes(&head[..n])?;
    if sniffed_mime != expected_mime {
        return None;
    }
    let dir = attachments_dir(&app)?;
    std::fs::create_dir_all(&dir).ok()?;
    let (millis, seq) = next_attachment_seq()?;
    let id = format!("att-{millis}-{seq}");
    std::fs::copy(&src, dir.join(format!("{id}.{ext}"))).ok()?;
    let fallback = src.file_name().and_then(|n| n.to_str()).unwrap_or("image").to_string();
    Some(StoredAttachment { id, name: if name.is_empty() { fallback } else { name }, mime: expected_mime.to_string() })
}

#[tauri::command]
fn store_attachment_bytes(
    app: AppHandle,
    bytes_base64: String,
    name: String,
    mime: Option<String>,
) -> Result<ResolvedComposerAttachment, String> {
    use base64::Engine;
    use image::ImageEncoder;
    let payload = bytes_base64
        .split_once(";base64,")
        .map(|(_, b)| b)
        .unwrap_or(bytes_base64.as_str())
        .trim();
    if payload.is_empty() {
        return Err("添付データが空です".to_string());
    }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(payload)
        .map_err(|_| "添付データのデコードに失敗しました".to_string())?;
    if bytes.is_empty() || bytes.len() > 20 * 1024 * 1024 {
        return Err("添付ファイルサイズが上限（20MB）を超えています".to_string());
    }

    let dir = attachments_dir(&app).ok_or_else(|| "添付保存先フォルダを取得できません".to_string())?;
    std::fs::create_dir_all(&dir).map_err(|e| format!("添付フォルダを作成できません: {e}"))?;
    let (millis, seq) = next_attachment_seq().ok_or_else(|| "タイムスタンプ取得に失敗しました".to_string())?;

    let wants_image = mime
        .as_deref()
        .is_some_and(|m| m.to_ascii_lowercase().starts_with("image/"));

    if let Some((ext, sniffed_mime)) = sniff_image_bytes(&bytes) {
        let id = format!("att-{millis}-{seq}");
        let dest = dir.join(format!("{id}.{ext}"));
        std::fs::write(&dest, &bytes).map_err(|e| format!("画像の保存に失敗しました: {e}"))?;
        let display_name = if name.trim().is_empty() {
            format!("image.{ext}")
        } else {
            sanitize_pasted_filename(&name)
        };
        let canonical = std::fs::canonicalize(&dest).unwrap_or(dest);
        return Ok(ResolvedComposerAttachment {
            kind: "image".to_string(),
            id: Some(id),
            name: display_name,
            mime: Some(sniffed_mime.to_string()),
            path: canonical.to_string_lossy().into_owned(),
            ext: ext.to_string(),
            is_dir: false,
            data_url: Some(encode_data_url(sniffed_mime, &bytes)),
        });
    }

    if wants_image {
        let decoded = image::load_from_memory(&bytes)
            .map_err(|_| "対応していない画像形式です".to_string())?;
        let rgba = decoded.to_rgba8();
        let mut png_bytes = Vec::new();
        image::codecs::png::PngEncoder::new(&mut png_bytes)
            .write_image(&rgba, rgba.width(), rgba.height(), image::ExtendedColorType::Rgba8)
            .map_err(|e| format!("画像の PNG 変換に失敗しました: {e}"))?;
        let id = format!("att-{millis}-{seq}");
        let dest = dir.join(format!("{id}.png"));
        std::fs::write(&dest, &png_bytes).map_err(|e| format!("画像の保存に失敗しました: {e}"))?;
        let display_name = if name.trim().is_empty() {
            "image.png".to_string()
        } else {
            sanitize_pasted_filename(&name)
        };
        let canonical = std::fs::canonicalize(&dest).unwrap_or(dest);
        return Ok(ResolvedComposerAttachment {
            kind: "image".to_string(),
            id: Some(id),
            name: display_name,
            mime: Some("image/png".to_string()),
            path: canonical.to_string_lossy().into_owned(),
            ext: "png".to_string(),
            is_dir: false,
            data_url: Some(encode_data_url("image/png", &png_bytes)),
        });
    }

    if bytes.len() > 10 * 1024 * 1024 {
        return Err("ペーストできるファイルサイズは 10MB までです".to_string());
    }
    let safe_name = sanitize_pasted_filename(&name);
    let sub = dir.join(format!("pasted-{millis}-{seq}"));
    std::fs::create_dir_all(&sub).map_err(|e| format!("添付フォルダを作成できません: {e}"))?;
    let dest = sub.join(&safe_name);
    std::fs::write(&dest, &bytes).map_err(|e| format!("ファイルの保存に失敗しました: {e}"))?;
    let ext = std::path::Path::new(&safe_name)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let canonical = std::fs::canonicalize(&dest).unwrap_or(dest);
    Ok(ResolvedComposerAttachment {
        kind: "file".to_string(),
        id: None,
        name: safe_name,
        mime: None,
        path: canonical.to_string_lossy().into_owned(),
        ext,
        is_dir: false,
        data_url: None,
    })
}

#[tauri::command]
fn inspect_local_attachment(
    app: AppHandle,
    path: String,
    base_dir: Option<String>,
) -> Result<ResolvedComposerAttachment, String> {
    let (canonical, _) = link_opener::resolve_safe_local_path(&path, base_dir.as_deref())?;
    let meta = std::fs::metadata(&canonical)
        .map_err(|e| format!("ファイル情報を取得できませんでした: {e}"))?;
    let is_dir = meta.is_dir();
    let name = canonical
        .file_name()
        .and_then(|n| n.to_str())
        .filter(|s| !s.is_empty())
        .unwrap_or("file")
        .to_string();
    let ext = if is_dir {
        String::new()
    } else {
        canonical
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("")
            .to_ascii_lowercase()
    };
    let path_str = canonical.to_string_lossy().into_owned();

    if meta.is_file()
        && meta.len() <= 20 * 1024 * 1024
        && matches!(ext.as_str(), "png" | "jpg" | "jpeg" | "webp" | "gif")
    {
        if let Ok(bytes) = std::fs::read(&canonical) {
            if let Some((sniffed_ext, sniffed_mime)) = sniff_image_bytes(&bytes) {
                if let (Some(dir), Some((millis, seq))) = (attachments_dir(&app), next_attachment_seq()) {
                    if std::fs::create_dir_all(&dir).is_ok() {
                        let id = format!("att-{millis}-{seq}");
                        let dest = dir.join(format!("{id}.{sniffed_ext}"));
                        if std::fs::write(&dest, &bytes).is_ok() {
                            return Ok(ResolvedComposerAttachment {
                                kind: "image".to_string(),
                                id: Some(id),
                                name,
                                mime: Some(sniffed_mime.to_string()),
                                path: path_str,
                                ext: ext,
                                is_dir: false,
                                data_url: Some(encode_data_url(sniffed_mime, &bytes)),
                            });
                        }
                    }
                }
            }
        }
    }

    Ok(ResolvedComposerAttachment {
        kind: "file".to_string(),
        id: None,
        name,
        mime: None,
        path: path_str,
        ext,
        is_dir,
        data_url: None,
    })
}

/// Resolve a stored attachment back to a data URL for display. The id
/// is host-generated (att-<millis>-<seq>); anything else is refused.
#[tauri::command]
fn attachment_data_url(app: AppHandle, id: String) -> Option<String> {
    stored_attachment_data_url(&attachments_dir(&app)?, &id)
}

fn stored_attachment_data_url(dir: &std::path::Path, id: &str) -> Option<String> {
    if id.is_empty() || !id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
        return None;
    }
    for ext in ["png", "jpg", "jpeg", "webp", "gif"] {
        let p = dir.join(format!("{id}.{ext}"));
        if p.symlink_metadata().is_ok_and(|m| m.is_file() && m.len() <= 20 * 1024 * 1024) {
            return avatar_data_url(&p);
        }
    }
    None
}

/// Phone-sized rendering of a stored attachment: snapshots inline
/// images as data URLs and drop anything whose base64 passes ~2M
/// chars, so a multi-MB PNG would reach the phone as a bare file
/// name. Downscale to at most 1280px and re-encode as JPEG, which
/// lands far below that cap; small originals pass through as-is.
#[tauri::command]
fn attachment_phone_url(app: AppHandle, id: String) -> Option<String> {
    use base64::Engine;
    use image::ImageEncoder;
    if id.is_empty() || !id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
        return None;
    }
    let dir = attachments_dir(&app)?;
    let mut found: Option<PathBuf> = None;
    for ext in ["png", "jpg", "jpeg", "webp", "gif"] {
        let p = dir.join(format!("{id}.{ext}"));
        if p.exists() {
            found = Some(p);
            break;
        }
    }
    let p = found?;
    let bytes = std::fs::read(&p).ok()?;
    if bytes.len() <= 1_400_000 {
        return avatar_data_url(&p);
    }
    let img = image::load_from_memory(&bytes).ok()?;
    let thumb = img.thumbnail(1280, 1280).to_rgb8();
    let mut cur = std::io::Cursor::new(Vec::new());
    image::codecs::jpeg::JpegEncoder::new_with_quality(&mut cur, 82)
        .write_image(&thumb, thumb.width(), thumb.height(), image::ExtendedColorType::Rgb8)
        .ok()?;
    Some(format!(
        "data:image/jpeg;base64,{}",
        base64::engine::general_purpose::STANDARD.encode(cur.into_inner())
    ))
}

/// Icon framing, the AI message board's model: a per-agent
/// {scale, x, y} applied as a transform over the stored image, kept
/// in frames.json next to the images so the picture itself is never
/// re-cropped and the adjustment can be redone at any time.
#[derive(serde::Serialize, serde::Deserialize, Clone, Copy)]
struct AvatarFrame {
    scale: f64,
    x: f64,
    y: f64,
}

fn avatar_frames_path(state: &HostState) -> Option<PathBuf> {
    let dir = state.avatars_dir.lock().unwrap().clone();
    if dir.as_os_str().is_empty() {
        return None;
    }
    Some(dir.join("frames.json"))
}

fn load_avatar_frames(state: &HostState) -> std::collections::HashMap<String, AvatarFrame> {
    avatar_frames_path(state)
        .and_then(|p| std::fs::read_to_string(p).ok())
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or_default()
}

fn save_avatar_frames(
    state: &HostState,
    frames: &std::collections::HashMap<String, AvatarFrame>,
) -> Result<(), String> {
    let path = avatar_frames_path(state).ok_or("avatars dir is not ready")?;
    let text = serde_json::to_string_pretty(frames).map_err(|e| e.to_string())?;
    std::fs::write(path, text).map_err(|e| e.to_string())
}

fn drop_avatar_frame(state: &HostState, adapter_id: &str) {
    let mut frames = load_avatar_frames(state);
    if frames.remove(adapter_id).is_some() {
        let _ = save_avatar_frames(state, &frames);
    }
}

#[tauri::command]
fn agent_avatar_frame(state: State<'_, HostState>, adapter_id: String) -> Option<AvatarFrame> {
    load_avatar_frames(&state).get(&adapter_id).copied()
}

#[tauri::command]
fn set_agent_avatar_frame(
    state: State<'_, HostState>,
    adapter_id: String,
    scale: f64,
    x: f64,
    y: f64,
) -> Result<(), String> {
    if !valid_adapter_id(&adapter_id) {
        return Err("invalid adapter id".into());
    }
    let frame = AvatarFrame {
        scale: scale.clamp(0.5, 3.0),
        x: x.clamp(-100.0, 100.0),
        y: y.clamp(-100.0, 100.0),
    };
    let mut frames = load_avatar_frames(&state);
    if (frame.scale - 1.0).abs() < 0.001 && frame.x.abs() < 0.01 && frame.y.abs() < 0.01 {
        frames.remove(&adapter_id);
    } else {
        frames.insert(adapter_id, frame);
    }
    save_avatar_frames(&state, &frames)
}

#[tauri::command]
fn set_agent_avatar(
    state: State<'_, HostState>,
    adapter_id: String,
    source_path: String,
) -> Result<String, String> {
    if !valid_adapter_id(&adapter_id) {
        return Err("invalid adapter id".into());
    }
    let src = PathBuf::from(&source_path);
    let ext = src
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_lowercase();
    if !AVATAR_EXTS.contains(&ext.as_str()) {
        return Err("対応形式は png / jpg / webp です".into());
    }
    let dir = state.avatars_dir.lock().unwrap().clone();
    if dir.as_os_str().is_empty() {
        return Err("avatars dir is not ready".into());
    }
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    for e in AVATAR_EXTS {
        let p = dir.join(format!("{adapter_id}.{e}"));
        if p.exists() {
            let _ = std::fs::remove_file(&p);
        }
    }
    let dest = dir.join(format!("{adapter_id}.{ext}"));
    std::fs::copy(&src, &dest).map_err(|e| format!("アイコンの保存に失敗しました: {e}"))?;
    drop_avatar_frame(&state, &adapter_id);
    avatar_data_url(&dest).ok_or_else(|| "保存したアイコンを読み直せませんでした".to_string())
}

#[tauri::command]
fn clear_agent_avatar(state: State<'_, HostState>, adapter_id: String) -> Result<(), String> {
    if !valid_adapter_id(&adapter_id) {
        return Err("invalid adapter id".into());
    }
    let dir = state.avatars_dir.lock().unwrap().clone();
    for e in AVATAR_EXTS {
        let p = dir.join(format!("{adapter_id}.{e}"));
        if p.exists() {
            let _ = std::fs::remove_file(&p);
        }
    }
    drop_avatar_frame(&state, &adapter_id);
    Ok(())
}

#[cfg(test)]
mod attachment_tests {
    use super::*;

    #[test]
    fn sniff_image_bytes_validates_supported_formats() {
        assert_eq!(sniff_image_bytes(&[0x89, 0x50, 0x4E, 0x47, 0x0D]), Some(("png", "image/png")));
        assert_eq!(sniff_image_bytes(&[0xFF, 0xD8, 0xFF, 0xE0]), Some(("jpg", "image/jpeg")));
        assert_eq!(sniff_image_bytes(b"GIF89a"), Some(("gif", "image/gif")));
        assert_eq!(sniff_image_bytes(b"RIFF\x00\x00\x00\x00WEBP"), Some(("webp", "image/webp")));
        assert_eq!(sniff_image_bytes(b"not-an-image"), None);
    }

    #[test]
    fn sanitize_pasted_filename_strips_unsafe_chars() {
        assert_eq!(sanitize_pasted_filename("../foo/bar:baz?.md"), "barbaz.md");
        assert_eq!(sanitize_pasted_filename("..."), "file");
        assert_eq!(sanitize_pasted_filename("context-menu-proposal.md"), "context-menu-proposal.md");
    }
}

#[cfg(test)]
mod adapter_icon_tests {
    use super::*;

    #[test]
    fn resolve_adapter_default_icon_falls_back_to_bundled_pngs_without_disk_adapters() {
        let empty_roots: Vec<PathBuf> = Vec::new();
        for id in [
            "antigravity",
            "claude-code",
            "codex",
            "chatgpt-dot",
            "muse",
            "opencode",
        ] {
            let url = resolve_adapter_default_icon(id, &empty_roots)
                .unwrap_or_else(|| panic!("expected bundled icon for {id}"));
            assert!(url.starts_with("data:image/png;base64,"), "bad url for {id}");
        }
        assert_eq!(resolve_adapter_default_icon("unknown-custom", &empty_roots), None);
        assert_eq!(resolve_adapter_default_icon("../bad", &empty_roots), None);
    }

    #[test]
    fn resolve_adapter_default_icon_prefers_later_root_package_override() {
        let base = std::env::temp_dir().join(format!(
            "aurqis2-adapter-icon-test-{}",
            std::process::id()
        ));
        let pkg = base.join("custom-claude");
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&pkg).unwrap();
        std::fs::write(pkg.join("agent-adapter.json"), r#"{"id":"claude-code"}"#).unwrap();
        std::fs::write(pkg.join("icon.webp"), b"RIFF0000WEBP").unwrap();

        let url = resolve_adapter_default_icon("claude-code", &[base.clone()])
            .expect("custom webp icon should override bundled fallback");
        assert!(url.starts_with("data:image/webp;base64,"));

        let _ = std::fs::remove_dir_all(&base);
    }
}
