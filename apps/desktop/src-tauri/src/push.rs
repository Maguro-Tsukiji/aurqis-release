//! Web Push to paired phones: RFC 8291 payload encryption and RFC 8292 sender
//! identification. The push service relays the message but cannot read it.
//!
//! The phone makes the sender key and hands it to every desktop it is paired
//! with, because a browser keeps a single subscription bound to a single key.
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use ring::{aead, agreement, hkdf, rand::SystemRandom, signature};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::time::Duration;

const RECORD_SIZE: u32 = 4096;
// One record holds the text, a delimiter byte and a 16-byte tag.
const MAX_PLAINTEXT: usize = 3000;
const TTL_SECONDS: u32 = 12 * 60 * 60;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PushTarget {
    pub(crate) endpoint: String,
    pub(crate) p256dh: String,
    pub(crate) auth: String,
    /// Sender key pair made by the phone (base64url P-256 scalar and point).
    pub(crate) sender_private: String,
    pub(crate) sender_public: String,
    #[serde(default)]
    pub(crate) waiting: bool,
    #[serde(default)]
    pub(crate) finished: bool,
}

#[derive(Debug, PartialEq)]
pub(crate) enum PushError {
    /// The subscription no longer exists and should be forgotten.
    Gone,
    Failed(String),
}

fn failed(what: &str) -> PushError {
    PushError::Failed(format!("プッシュ通知を送れませんでした ({what})"))
}

fn decode(text: &str) -> Result<Vec<u8>, PushError> {
    URL_SAFE_NO_PAD
        .decode(text.trim_end_matches('='))
        .map_err(|_| failed("key"))
}

/// The phone chooses the address this machine posts to, so only the push
/// services of the major browsers are accepted.
fn push_origin(endpoint: &str) -> Result<String, PushError> {
    let url = url::Url::parse(endpoint).map_err(|_| failed("endpoint"))?;
    let host = url.host_str().unwrap_or("");
    let known = host == "fcm.googleapis.com"
        || [".push.services.mozilla.com", ".push.apple.com", ".notify.windows.com"]
            .iter()
            .any(|suffix| host.ends_with(suffix));
    if url.scheme() != "https"
        || url.port().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
        || !known
    {
        return Err(failed("endpoint"));
    }
    Ok(format!("https://{host}"))
}

impl PushTarget {
    pub(crate) fn validate(&self) -> Result<(), PushError> {
        push_origin(&self.endpoint)?;
        let point = |text: &str| Ok(matches!(decode(text)?.as_slice(), [4, rest @ ..] if rest.len() == 64));
        if !point(&self.p256dh)? || decode(&self.auth)?.len() != 16 || !point(&self.sender_public)? {
            return Err(failed("key"));
        }
        self.signing_key().map(|_| ())
    }

    fn signing_key(&self) -> Result<signature::EcdsaKeyPair, PushError> {
        signature::EcdsaKeyPair::from_private_key_and_public_key(
            &signature::ECDSA_P256_SHA256_FIXED_SIGNING,
            &decode(&self.sender_private)?,
            &decode(&self.sender_public)?,
            &SystemRandom::new(),
        )
        .map_err(|_| failed("key"))
    }

    fn authorization(&self, now_secs: u64) -> Result<String, PushError> {
        let claims = json!({
            "aud": push_origin(&self.endpoint)?,
            "exp": now_secs + 12 * 60 * 60,
            "sub": "https://aurqis.dev",
        });
        let unsigned = format!(
            "{}.{}",
            URL_SAFE_NO_PAD.encode(r#"{"typ":"JWT","alg":"ES256"}"#),
            URL_SAFE_NO_PAD.encode(claims.to_string())
        );
        let signed = self
            .signing_key()?
            .sign(&SystemRandom::new(), unsigned.as_bytes())
            .map_err(|_| failed("sign"))?;
        Ok(format!(
            "vapid t={unsigned}.{}, k={}",
            URL_SAFE_NO_PAD.encode(signed.as_ref()),
            self.sender_public.trim_end_matches('=')
        ))
    }

    fn encrypt(&self, plaintext: &[u8]) -> Result<Vec<u8>, PushError> {
        let rng = SystemRandom::new();
        let private = agreement::EphemeralPrivateKey::generate(&agreement::ECDH_P256, &rng)
            .map_err(|_| failed("key"))?;
        let public = private.compute_public_key().map_err(|_| failed("key"))?;
        let mut salt = [0u8; 16];
        getrandom::getrandom(&mut salt).map_err(|_| failed("random"))?;
        let receiver = decode(&self.p256dh)?;
        let auth = decode(&self.auth)?;
        agreement::agree_ephemeral(
            private,
            &agreement::UnparsedPublicKey::new(&agreement::ECDH_P256, &receiver),
            |shared| seal(shared, public.as_ref(), &receiver, &auth, &salt, plaintext),
        )
        .map_err(|_| failed("key"))?
    }

    /// Blocking.
    pub(crate) fn send(&self, message: &Value) -> Result<(), PushError> {
        let origin_checked = push_origin(&self.endpoint).map(|_| self.endpoint.as_str())?;
        let body = self.encrypt(message.to_string().as_bytes())?;
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_err(|_| failed("clock"))?
            .as_secs();
        let result = ureq::AgentBuilder::new()
            .timeout(Duration::from_secs(15))
            .redirects(0)
            .build()
            .post(origin_checked)
            .set("Authorization", &self.authorization(now)?)
            .set("Content-Encoding", "aes128gcm")
            .set("Content-Type", "application/octet-stream")
            .set("TTL", &TTL_SECONDS.to_string())
            .set("Urgency", "high")
            .send_bytes(&body);
        match result {
            Ok(response) if (200..300).contains(&response.status()) => Ok(()),
            Ok(response) => Err(failed(&format!("HTTP {}", response.status()))),
            Err(ureq::Error::Status(404 | 410, _)) => Err(PushError::Gone),
            Err(ureq::Error::Status(code, _)) => Err(failed(&format!("HTTP {code}"))),
            Err(ureq::Error::Transport(e)) => Err(failed(&e.kind().to_string())),
        }
    }
}

struct Len(usize);
impl hkdf::KeyType for Len {
    fn len(&self) -> usize {
        self.0
    }
}

fn expand<const N: usize>(prk: &hkdf::Prk, info: &[&[u8]]) -> Result<[u8; N], PushError> {
    let mut out = [0u8; N];
    prk.expand(info, Len(N))
        .and_then(|okm| okm.fill(&mut out))
        .map_err(|_| failed("derive"))?;
    Ok(out)
}

fn seal(
    shared: &[u8],
    sender: &[u8],
    receiver: &[u8],
    auth: &[u8],
    salt: &[u8; 16],
    plaintext: &[u8],
) -> Result<Vec<u8>, PushError> {
    if plaintext.len() > MAX_PLAINTEXT {
        return Err(failed("too long"));
    }
    let prk = hkdf::Salt::new(hkdf::HKDF_SHA256, auth).extract(shared);
    let ikm: [u8; 32] = expand(&prk, &[b"WebPush: info\0", receiver, sender])?;
    let prk = hkdf::Salt::new(hkdf::HKDF_SHA256, salt).extract(&ikm);
    let key: [u8; 16] = expand(&prk, &[b"Content-Encoding: aes128gcm\0"])?;
    let nonce: [u8; 12] = expand(&prk, &[b"Content-Encoding: nonce\0"])?;

    let mut record = plaintext.to_vec();
    record.push(2); // last record
    aead::LessSafeKey::new(
        aead::UnboundKey::new(&aead::AES_128_GCM, &key).map_err(|_| failed("seal"))?,
    )
    .seal_in_place_append_tag(
        aead::Nonce::assume_unique_for_key(nonce),
        aead::Aad::empty(),
        &mut record,
    )
    .map_err(|_| failed("seal"))?;

    let mut body = salt.to_vec();
    body.extend_from_slice(&RECORD_SIZE.to_be_bytes());
    body.push(sender.len() as u8);
    body.extend_from_slice(sender);
    body.append(&mut record);
    Ok(body)
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use ring::signature::KeyPair;

    // RFC 8291, section 5 and appendix A.
    const UA_PUBLIC: &str = "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4";
    const AS_PUBLIC: &str = "BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8";
    const AS_PRIVATE: &str = "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw";
    const AUTH: &str = "BTBZMqHH6r4Tts7J_aSIgg";

    pub(crate) fn target(endpoint: &str) -> PushTarget {
        PushTarget {
            endpoint: endpoint.into(),
            p256dh: UA_PUBLIC.into(),
            auth: AUTH.into(),
            sender_private: AS_PRIVATE.into(),
            sender_public: AS_PUBLIC.into(),
            waiting: true,
            finished: false,
        }
    }

    #[test]
    fn encryption_matches_the_rfc_8291_example() {
        let bytes = |s: &str| decode(s).unwrap();
        let salt: [u8; 16] = bytes("DGv6ra1nlYgDCS1FRnbzlw").try_into().unwrap();
        let body = seal(
            &bytes("kyrL1jIIOHEzg3sM2ZWRHDRB62YACZhhSlknJ672kSs"),
            &bytes(AS_PUBLIC),
            &bytes(UA_PUBLIC),
            &bytes(AUTH),
            &salt,
            b"When I grow up, I want to be a watermelon",
        )
        .unwrap();
        assert_eq!(
            URL_SAFE_NO_PAD.encode(body),
            "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN"
        );
    }

    #[test]
    fn authorization_is_signed_for_the_push_service() {
        let target = target("https://fcm.googleapis.com/fcm/send/abc");
        let header = target.authorization(1_000).unwrap();
        let (token, key) = header.strip_prefix("vapid t=").unwrap().split_once(", k=").unwrap();
        assert_eq!(key, AS_PUBLIC);
        let (unsigned, signed) = token.rsplit_once('.').unwrap();
        let claims: Value =
            serde_json::from_slice(&decode(unsigned.split_once('.').unwrap().1).unwrap()).unwrap();
        assert_eq!(claims["aud"], "https://fcm.googleapis.com");
        assert_eq!(claims["exp"], 44_200);
        signature::UnparsedPublicKey::new(
            &signature::ECDSA_P256_SHA256_FIXED,
            target.signing_key().unwrap().public_key().as_ref(),
        )
        .verify(unsigned.as_bytes(), &decode(signed).unwrap())
        .unwrap();
    }

    #[test]
    fn only_known_push_services_are_contacted() {
        for ok in [
            "https://fcm.googleapis.com/fcm/send/x",
            "https://updates.push.services.mozilla.com/wpush/v2/x",
            "https://web.push.apple.com/x",
            "https://wns2-par02p.notify.windows.com/w/?token=x",
        ] {
            assert_eq!(target(ok).validate(), Ok(()), "{ok}");
        }
        for bad in [
            "http://fcm.googleapis.com/x",
            "https://fcm.googleapis.com:8443/x",
            "https://fcm.googleapis.com.evil.example/x",
            "https://user@fcm.googleapis.com/x",
            "https://evilpush.apple.com.example/x",
            "https://127.0.0.1/x",
            "http://192.168.1.1/admin",
            "",
        ] {
            assert!(target(bad).validate().is_err(), "{bad}");
        }
    }

    #[test]
    fn malformed_keys_are_rejected() {
        let good = target("https://web.push.apple.com/x");
        assert!(PushTarget { p256dh: "AAAA".into(), ..good.clone() }.validate().is_err());
        assert!(PushTarget { auth: "AAAA".into(), ..good.clone() }.validate().is_err());
        // A public key that does not belong to the private one.
        assert!(PushTarget { sender_public: UA_PUBLIC.into(), ..good.clone() }.validate().is_err());
        assert!(good.encrypt(&[b'a'; MAX_PLAINTEXT + 1]).is_err());
        assert!(good.encrypt(b"hello").is_ok());
    }
}
