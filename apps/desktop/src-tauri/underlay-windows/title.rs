use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

type UrlHash = [u8; 32];

#[derive(Copy, Clone, Serialize, Deserialize, PartialEq, Eq)]
struct Address {
    full: UrlHash,
    document: UrlHash,
}

fn address(raw: &str) -> Option<Address> {
    let mut url = url::Url::parse(raw).ok()?;
    if !matches!(url.scheme(), "http" | "https") {
        return None;
    }
    let full = Sha256::digest(url.as_str()).into();
    let document = if url.fragment().is_some() {
        url.set_fragment(None);
        Sha256::digest(url.as_str()).into()
    } else {
        full
    };
    Some(Address { full, document })
}

// Keep metadata bounded even for exceptionally long URLs. Their hashes still associate titles with navigation.
#[derive(Serialize, Deserialize)]
pub(super) struct Snapshot {
    pub title: String,
    pub url: Option<String>,
    current: Address,
    original: Option<UrlHash>,
    committed: i64,
}

impl Snapshot {
    pub fn new(title: String, current: &str, original: &str, committed: i64) -> Option<Self> {
        Some(Self {
            title,
            url: (current.len() <= 64 * 1024).then(|| current.to_owned()),
            current: address(current)?,
            original: address(original).map(|url| url.full),
            committed,
        })
    }
}

#[derive(Default)]
pub(super) struct Navigation {
    serial: u64,
    requested: Option<Address>,
    earliest_commit: i64,
    awaiting_commit: bool,
    last: Option<(Address, i64)>,
}

impl Navigation {
    pub fn begin(&mut self, serial: u64, requested: &str, earliest_commit: i64) {
        self.serial = serial;
        self.requested = address(requested);
        self.earliest_commit = earliest_commit;
        self.awaiting_commit = true;
    }

    pub fn accept(&mut self, sample: &Snapshot) -> Option<u64> {
        if self.awaiting_commit {
            // Ignore the prior document, even when reloading the same URL.
            // A fresh worker cannot have an older HTTP document on initial open.
            let requested = self.requested?;
            let matches =
                sample.current.full == requested.full || sample.original == Some(requested.full);
            let fragment_change = self.last.is_some_and(|(previous, time)| {
                sample.current == requested
                    && previous.full != requested.full
                    && previous.document == requested.document
                    && time == sample.committed
            });
            if (sample.committed < self.earliest_commit && !fragment_change)
                || (self.serial != 0 && !matches)
            {
                return None;
            }
            self.awaiting_commit = false;
        }
        // Once associated, redirects, in-page links and dynamic title changes
        // belong to this explicit navigation until the next address-bar command.
        self.last = Some((sample.current, sample.committed));
        Some(self.serial)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample(url: &str, original: &str, committed: i64) -> Snapshot {
        Snapshot::new("Page title".into(), url, original, committed).unwrap()
    }

    #[test]
    fn tracks_redirects_and_dynamic_changes_only_after_the_matching_commit() {
        let a = "https://example.org/a";
        let b = "https://example.org/b";
        let redirected = "https://example.net/final";
        let mut navigation = Navigation::default();
        navigation.begin(0, a, 0);
        assert_eq!(navigation.accept(&sample(redirected, "", 5)), Some(0));
        navigation.begin(1, b, 10);
        assert_eq!(navigation.accept(&sample(a, a, 11)), None);
        assert_eq!(navigation.accept(&sample(redirected, b, 12)), Some(1));
        assert_eq!(navigation.accept(&sample(redirected, b, 12)), Some(1));
        assert_eq!(navigation.accept(&sample(a, a, 13)), Some(1));
        navigation.begin(2, a, 20);
        assert_eq!(navigation.accept(&sample(a, a, 13)), None);
        assert_eq!(navigation.accept(&sample(a, a, 21)), Some(2));
    }

    #[test]
    fn accepts_a_same_document_fragment_without_accepting_a_stale_reload() {
        let a = "https://example.org/#first";
        let b = "https://example.org/#second";
        let mut navigation = Navigation::default();
        navigation.begin(0, a, 0);
        assert_eq!(navigation.accept(&sample(a, a, 4)), Some(0));
        navigation.begin(1, b, 10);
        assert_eq!(navigation.accept(&sample(a, a, 4)), None);
        assert_eq!(navigation.accept(&sample(b, a, 4)), Some(1));
        navigation.begin(2, b, 20);
        assert_eq!(navigation.accept(&sample(b, b, 4)), None);
        assert_eq!(navigation.accept(&sample(b, b, 24)), Some(2));
    }

    #[test]
    fn ignores_non_web_entries_and_bounds_the_wire_data_for_long_urls() {
        assert!(Snapshot::new("".into(), "about:blank", "", 1).is_none());
        let url = format!("https://example.org/?{}", "a".repeat(90000));
        let snapshot = sample(&url, &url, 10);
        let mut navigation = Navigation::default();
        navigation.begin(42, &url, 1);
        assert_eq!(navigation.accept(&snapshot), Some(42));
        assert!(serde_json::to_vec(&snapshot).unwrap().len() < 512);
    }
}
