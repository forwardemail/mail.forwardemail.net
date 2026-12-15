//! Typed errors for the mail engine.
//!
//! The kind lets the UI say something specific ("wrong password", "the
//! server's certificate is not trusted") instead of "Request failed". The
//! message is the server's or the system's own text, passed through the log
//! redaction so an address or credential in it does not reach the UI or logs.

use serde::Serialize;

#[derive(Debug, Clone, Serialize)]
pub struct MailError {
    pub kind: &'static str,
    pub message: String,
    /// Which recipient the server refused, counted from 0 in the list the
    /// caller gave. The address itself stays out of the message.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub recipient: Option<usize>,
    /// The SHA-256 fingerprint of a certificate that was not trusted, so the
    /// user can compare it with the one the server's owner gave them and
    /// choose to trust it (kind "cert").
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fingerprint: Option<String>,
    /// The server that is on this computer or the local network (kind
    /// "local"), so the app can ask the user to allow that one. After a
    /// redirect it is not the one the user typed.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub host: Option<String>,
    /// The port on that server. Allowing a server allows only that port.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub port: Option<u16>,
    /// Where a calendar or contacts server sent the app on to, when that
    /// other server asked for the password (kind "moved"). The password is
    /// only sent there once the user agrees to use that address instead.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
}

impl MailError {
    pub fn new(kind: &'static str, message: impl AsRef<str>) -> Self {
        Self {
            kind,
            message: crate::redaction::redact(message.as_ref()),
            recipient: None,
            fingerprint: None,
            host: None,
            port: None,
            url: None,
        }
    }

    /// A server on this computer or the local network the user has not allowed.
    pub fn local(host: &str, port: u16) -> Self {
        Self {
            host: Some(super::local_hosts::normalize(host)),
            port: Some(port),
            ..Self::new(
                "local",
                "That server is on this computer or the local network",
            )
        }
    }

    /// A calendar or contacts server on another host than the one entered
    /// asked for the password.
    pub fn moved(url: String) -> Self {
        Self {
            url: Some(url),
            ..Self::new(
                "moved",
                "The server sent the app on to another server that asks for your password",
            )
        }
    }

    pub fn recipient(index: usize, message: impl AsRef<str>) -> Self {
        Self {
            recipient: Some(index),
            ..Self::new("recipient", message)
        }
    }

    pub fn input(message: impl AsRef<str>) -> Self {
        Self::new("input", message)
    }

    pub fn timeout(what: &str) -> Self {
        Self::new("timeout", format!("Timed out {what}"))
    }

    /// The connection went away after a command that must not run twice was
    /// sent, so it may or may not have been done.
    pub fn unconfirmed(cause: &MailError) -> Self {
        Self::new(
            "unconfirmed",
            format!("The server may have done this already: {}", cause.message),
        )
    }

    /// The connection is gone, so the next call should sign in again.
    pub fn is_connection(&self) -> bool {
        matches!(self.kind, "network" | "timeout" | "closed")
    }
}

impl From<async_imap::error::Error> for MailError {
    fn from(err: async_imap::error::Error) -> Self {
        use async_imap::error::Error as E;
        match err {
            E::Io(e) => MailError::new("network", e.to_string()),
            E::ConnectionLost => MailError::new("closed", "The server closed the connection"),
            E::No(text) | E::Bad(text) => refusal(&text),
            other => MailError::new("server", other.to_string()),
        }
    }
}

/// A NO or BAD answer, as async-imap reports it: the Debug text of the
/// response code and the server's words, such as
/// `code: Some(TryCreate), info: Some("Mailbox doesn't exist")` or
/// `code: None, info: Some("[OVERQUOTA] Quota exceeded")`. imap-proto parses
/// only some codes; the others stay at the start of the text.
pub(super) fn refusal(raw: &str) -> MailError {
    let info = server_words(raw);
    let (code, words) = split_code(raw, &info);
    let kind = match code.as_deref() {
        Some("AUTHENTICATIONFAILED" | "AUTHORIZATIONFAILED" | "EXPIRED") => "auth",
        Some("UNAVAILABLE" | "LIMIT" | "INUSE" | "THROTTLED") => "busy",
        Some("OVERQUOTA") => "quota",
        // The folder asked about is not there.
        Some("NONEXISTENT") => "missing",
        // The folder a message was to go into is not there. Not "missing":
        // the app counts that as "already gone", and a delete into a Trash
        // folder that does not exist would look done when it was not.
        Some("TRYCREATE") => "nofolder",
        Some("ALREADYEXISTS") => "exists",
        Some("PRIVACYREQUIRED") => "tls",
        _ => "server",
    };
    let message = if words.is_empty() {
        "The server refused this".to_string()
    } else {
        words
    };
    MailError::new(kind, message)
}

/// The server's own words out of async-imap's text, or "" when it sent none.
fn server_words(raw: &str) -> String {
    let start = ["info: Some(\"", "information: Some(\""]
        .iter()
        .find_map(|key| raw.find(key).map(|at| at + key.len()));
    let Some(start) = start else {
        // Not the shape above: the text is all there is.
        return if raw.contains("code:") || raw.contains("outcome:") {
            String::new()
        } else {
            raw.trim().to_string()
        };
    };
    // Undo Debug's escaping up to the closing quote.
    let mut out = String::new();
    let mut chars = raw[start..].chars();
    while let Some(c) = chars.next() {
        match c {
            '"' => break,
            '\\' => match chars.next() {
                Some('n') => out.push(' '),
                Some('t') => out.push(' '),
                Some(other) => out.push(other),
                None => break,
            },
            c => out.push(c),
        }
    }
    out.trim().to_string()
}

/// The response code, upper case, from a parsed `code: Some(Name...)` or a
/// leading `[NAME ...]` in the words, and the words without that bracket.
fn split_code(raw: &str, words: &str) -> (Option<String>, String) {
    if let Some(rest) = words.strip_prefix('[') {
        if let Some(end) = rest.find(']') {
            let code = rest[..end]
                .split_whitespace()
                .next()
                .unwrap_or("")
                .to_ascii_uppercase();
            let after = rest[end + 1..].trim().to_string();
            return ((!code.is_empty()).then_some(code), after);
        }
    }
    let parsed = raw.find("code: Some(").map(|at| {
        raw[at + "code: Some(".len()..]
            .chars()
            .take_while(|c| c.is_ascii_alphanumeric())
            .collect::<String>()
            .to_ascii_uppercase()
    });
    (parsed.filter(|c| !c.is_empty()), words.to_string())
}

impl From<std::io::Error> for MailError {
    fn from(err: std::io::Error) -> Self {
        // rustls reports a certificate or handshake failure as InvalidData.
        if err.kind() == std::io::ErrorKind::InvalidData {
            return MailError::new("tls", err.to_string());
        }
        MailError::new("network", err.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn no(text: &str) -> MailError {
        async_imap::error::Error::No(text.to_string()).into()
    }

    #[test]
    fn a_refusal_names_what_the_server_meant_and_keeps_only_its_words() {
        let full = no(r#"code: None, info: Some("[OVERQUOTA] Quota exceeded (Mailbox)")"#);
        assert_eq!(full.kind, "quota");
        assert_eq!(full.message, "Quota exceeded (Mailbox)");

        let missing = no(r#"code: Some(TryCreate), info: Some("Mailbox doesn't exist: Drafts")"#);
        assert_eq!(missing.kind, "nofolder");
        assert_eq!(missing.message, "Mailbox doesn't exist: Drafts");

        let busy = no(r#"code: None, info: Some("[UNAVAILABLE] Try again later")"#);
        assert_eq!(busy.kind, "busy");

        let exists = no(r#"code: None, info: Some("[ALREADYEXISTS] Mailbox exists")"#);
        assert_eq!(exists.kind, "exists");
    }

    #[test]
    fn a_refusal_without_a_known_code_is_the_server_saying_no() {
        let plain = no(r#"code: None, info: Some("Invalid \"messageset\"")"#);
        assert_eq!(plain.kind, "server");
        assert_eq!(plain.message, r#"Invalid "messageset""#);

        let nothing = no("code: None, info: None");
        assert_eq!(nothing.kind, "server");
        assert_eq!(nothing.message, "The server refused this");

        let outcome = no(r#"outcome: Outcome { code: None, information: Some("Nope") }"#);
        assert_eq!(outcome.message, "Nope");
    }
}
