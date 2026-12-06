//! Pure registration gate; does not read files, connect, or authenticate.
use std::ffi::OsStr;

pub(crate) fn launch_args(local: Option<&OsStr>, relay: Option<&OsStr>, token: Option<&OsStr>) -> Option<&'static [&'static str]> {
    let nonempty = |v: Option<&OsStr>| {
        v.and_then(OsStr::to_str).map(|s| !s.trim().is_empty()).unwrap_or(false)
    };
    match local {
        Some(_) if nonempty(local) && relay.is_none() && token.is_none() => Some(&["adapters/dot/start_local.py"]),
        None if nonempty(relay) && nonempty(token) => Some(&["adapters/dot/main.py"]),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn check(l: Option<&str>, r: Option<&str>, t: Option<&str>) -> bool {
        launch_args(l.map(OsStr::new), r.map(OsStr::new), t.map(OsStr::new)).is_some()
    }
    #[test]
    fn local_uses_wrapper_remote_keeps_legacy_entrypoint() {
        assert_eq!(launch_args(Some(OsStr::new("binding")), None, None), Some(&["adapters/dot/start_local.py"][..]));
        assert_eq!(launch_args(None, Some(OsStr::new("url")), Some(OsStr::new("token"))), Some(&["adapters/dot/main.py"][..]));
    }
    #[test]
    fn local_only_requires_nonempty_binding() {
        assert!(check(Some("D:\\binding.json"), None, None));
        assert!(!check(Some(""), None, None));
        assert!(!check(Some(" \t"), None, None));
        assert!(!check(None, None, None));
    }
    #[test]
    fn remote_mode_preserves_complete_nonempty_configuration() {
        assert!(check(None, Some("https://relay.example"), Some("test-token")));
        for missing in [None, Some(""), Some(" \t")] {
            assert!(!check(None, missing, Some("test-token")));
            assert!(!check(None, Some("https://relay.example"), missing));
        }
    }
    #[test]
    fn mixed_modes_fail_even_when_variables_are_empty() {
        for local in [Some("binding.json"), Some(""), Some(" ")] {
            for legacy in [Some("value"), Some(""), Some(" ")] {
                assert!(!check(local, legacy, None));
                assert!(!check(local, None, legacy));
                assert!(!check(local, legacy, legacy));
            }
        }
    }
    #[cfg(windows)]
    #[test]
    fn invalid_unicode_configuration_fails_closed() {
        use std::os::windows::ffi::OsStringExt;
        let invalid = std::ffi::OsString::from_wide(&[0xd800]);
        assert!(launch_args(Some(&invalid), None, None).is_none());
        assert!(launch_args(None, Some(&invalid), Some(OsStr::new("token"))).is_none());
        assert!(launch_args(Some(OsStr::new("binding")), Some(&invalid), None).is_none());
    }
}
