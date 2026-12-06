//! Select one operation before sending. Errors never choose a fallback mutation.
pub(crate) fn send_method(is_dot: bool, can_resume: bool, stale: bool, closed: Option<bool>) -> Result<&'static str, String> {
    if !can_resume { return Ok("session.send"); }
    if is_dot {
        return match closed {
            Some(true) => Ok("session.resume"),
            Some(false) => Ok("session.send"),
            None => Err("Dot session lifecycle is unconfirmed; no message sent".to_string()),
        };
    }
    Ok(if stale { "session.resume" } else { "session.send" })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn non_resumable_is_never_resumed() {
        assert_eq!(send_method(true, false, true, Some(true)).unwrap(), "session.send");
        assert_eq!(send_method(false, false, true, None).unwrap(), "session.send");
    }
    #[test]
    fn dot_uses_current_lifecycle_not_process_age() {
        for stale in [false, true] {
            assert_eq!(send_method(true, true, stale, Some(true)).unwrap(), "session.resume");
            assert_eq!(send_method(true, true, stale, Some(false)).unwrap(), "session.send");
            assert!(send_method(true, true, stale, None).is_err());
        }
    }
    #[test]
    fn other_adapters_preserve_explicit_restart_resume() {
        assert_eq!(send_method(false, true, true, None).unwrap(), "session.resume");
        assert_eq!(send_method(false, true, false, None).unwrap(), "session.send");
    }
}
