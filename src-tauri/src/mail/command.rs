//! Sending a command and reading all of its answer, including whether the
//! server said OK.
//!
//! The library's own fetch, store, expunge, list, search and capability calls
//! stop reading at the server's last line without looking at what it says. A
//! command the server refused then looked like one that worked: a flag change
//! on a folder the account may not change reported success, and a fetch the
//! server turned down for now looked like a message that was gone. Everything
//! here reads that last line and turns NO or BAD into an error.

use async_imap::imap_proto::{
    AttributeValue, BodyStructure, MailboxDatum, MessageSection, Outcome, Response, ResponseCode,
    SectionPath, Status,
};
use async_imap::types::UnsolicitedResponse;

use super::error::{refusal, MailError};
use super::imap::Session;

/// One line a server sent, parsed.
///
/// The library does not let its own type for one be named outside it, so a
/// struct here cannot hold it directly. It can be held inside this enum of
/// the library's, which is all the enum is used for.
pub(super) struct Line(UnsolicitedResponse);

impl Line {
    pub fn parsed(&self) -> &Response<'_> {
        match &self.0 {
            UnsolicitedResponse::Other(data) => data.parsed(),
            _ => unreachable!("a line is only ever wrapped as Other"),
        }
    }
}

/// What the server sent for one command.
pub(super) struct Answer {
    /// Every line before the last one. A server may add news about the open
    /// folder to any answer, so the reader picks out what it asked for.
    pub data: Vec<Line>,
    /// The last line, which said OK.
    pub done: Line,
}

/// What the last line of an answer means for the command.
fn verdict(status: &Status, outcome: &Outcome<'_>) -> Result<(), MailError> {
    match status {
        Status::Ok => Ok(()),
        // The same text the library writes for the commands it does check,
        // so one function reads both.
        _ => Err(refusal(&format!(
            "code: {:?}, info: {:?}",
            outcome.code,
            outcome.information.as_deref()
        ))),
    }
}

/// The verdict of a line, when it is the last line of the command `id`.
pub(super) fn last_line(
    response: &Response<'_>,
    id: &async_imap::imap_proto::RequestId,
) -> Option<Result<(), MailError>> {
    match response {
        Response::Done {
            tag,
            status,
            outcome,
        } if tag == id => Some(verdict(status, outcome)),
        _ => None,
    }
}

pub(super) async fn read(session: &mut Session) -> Result<Line, MailError> {
    // An answer that cannot be read leaves the connection out of step, so it
    // counts as a lost connection and the next call signs in again.
    let response = session
        .read_response()
        .await
        .map_err(|err| MailError::new("network", err.to_string()))?
        .ok_or_else(|| MailError::new("closed", "The server closed the connection"))?;
    Ok(Line(UnsolicitedResponse::Other(response)))
}

/// Send one command and read its whole answer. The caller sets the time limit.
pub(super) async fn run(session: &mut Session, command: &str) -> Result<Answer, MailError> {
    let id = session.run_command(command).await?;
    let mut data = Vec::new();
    loop {
        let response = read(session).await?;
        match last_line(response.parsed(), &id) {
            Some(Ok(())) => {
                return Ok(Answer {
                    data,
                    done: response,
                })
            }
            Some(Err(refused)) => return Err(refused),
            None => data.push(response),
        }
    }
}

#[cfg(test)]
impl Answer {
    /// A whole answer as a server sends it, the last line included, read
    /// the way a session reads one, for the tests.
    pub async fn from_lines(lines: &[u8]) -> Self {
        use tokio::io::AsyncWriteExt;
        let (client, mut server) = tokio::io::duplex(64 * 1024);
        server.write_all(lines).await.unwrap();
        drop(server);
        let mut client = async_imap::Client::new(client);
        let mut data = Vec::new();
        while let Some(line) = client.read_response().await.expect("a line") {
            data.push(Line(UnsolicitedResponse::Other(line)));
        }
        let done = data.pop().expect("an answer has a last line");
        Answer { data, done }
    }
}

/// What the server said about one message.
pub(super) struct Fetched(Line);

#[cfg(test)]
impl Fetched {
    /// A FETCH line as a server sends it, read the way a session reads one,
    /// for the tests.
    pub async fn from_line(line: &[u8]) -> Self {
        use tokio::io::AsyncWriteExt;
        let (client, mut server) = tokio::io::duplex(64 * 1024);
        server.write_all(line).await.unwrap();
        let mut client = async_imap::Client::new(client);
        let data = client
            .read_response()
            .await
            .expect("a line")
            .expect("not the end of the stream");
        Fetched(Line(UnsolicitedResponse::Other(data)))
    }
}

impl Fetched {
    fn attributes(&self) -> &[AttributeValue<'_>] {
        match self.0.parsed() {
            Response::Fetch(_, attributes) => attributes,
            _ => &[],
        }
    }

    pub fn uid(&self) -> Option<u32> {
        self.attributes().iter().find_map(|a| match a {
            AttributeValue::Uid(uid) => Some(*uid),
            _ => None,
        })
    }

    pub fn size(&self) -> Option<u32> {
        self.attributes().iter().find_map(|a| match a {
            AttributeValue::Rfc822Size(size) => Some(*size),
            _ => None,
        })
    }

    /// The message's flags and keywords. \Recent is left out: it says
    /// nothing about the message itself.
    pub fn flags(&self) -> Vec<String> {
        flags_of(self.attributes())
    }

    pub fn is_deleted(&self) -> bool {
        self.flags()
            .iter()
            .any(|flag| flag.eq_ignore_ascii_case("\\Deleted"))
    }

    /// When the server received the message, RFC 3339.
    pub fn internal_date(&self) -> Option<String> {
        self.attributes().iter().find_map(|a| match a {
            AttributeValue::InternalDate(date) => rfc3339(date),
            _ => None,
        })
    }

    pub fn header(&self) -> Option<&[u8]> {
        self.attributes().iter().find_map(|a| match a {
            AttributeValue::BodySection {
                section: Some(SectionPath::Full(MessageSection::Header)),
                data: Some(header),
                ..
            }
            | AttributeValue::Rfc822Header(Some(header)) => Some(header.as_ref()),
            _ => None,
        })
    }

    /// The whole message.
    pub fn body(&self) -> Option<&[u8]> {
        self.attributes().iter().find_map(|a| match a {
            AttributeValue::BodySection {
                section: None,
                data: Some(body),
                ..
            }
            | AttributeValue::Rfc822(Some(body)) => Some(body.as_ref()),
            _ => None,
        })
    }

    pub fn section(&self, path: &SectionPath) -> Option<&[u8]> {
        self.attributes().iter().find_map(|a| match a {
            AttributeValue::BodySection {
                section: Some(found),
                data: Some(data),
                ..
            } if found == path => Some(data.as_ref()),
            _ => None,
        })
    }

    pub fn bodystructure(&self) -> Option<&BodyStructure<'_>> {
        self.attributes().iter().find_map(|a| match a {
            AttributeValue::BodyStructure(structure) => Some(structure),
            _ => None,
        })
    }
}

fn flags_of(attributes: &[AttributeValue<'_>]) -> Vec<String> {
    attributes
        .iter()
        .filter_map(|a| match a {
            AttributeValue::Flags(flags) => Some(flags),
            _ => None,
        })
        .flatten()
        .filter(|flag| !flag.eq_ignore_ascii_case("\\Recent"))
        .map(|flag| flag.to_string())
        .collect()
}

/// A FETCH or STORE command's answer, one entry for each message the server
/// reported on. The caller sets the time limit.
pub(super) async fn fetch(session: &mut Session, command: &str) -> Result<Vec<Fetched>, MailError> {
    let answer = run(session, command).await?;
    Ok(answer
        .data
        .into_iter()
        .filter(|response| matches!(response.parsed(), Response::Fetch(..)))
        .map(Fetched)
        .collect())
}

const MONTHS: [&str; 12] = [
    "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
];

/// An IMAP date-time ("17-Jul-1996 02:44:25 -0700", the day may be one
/// digit) as RFC 3339. None when it is not written that way.
fn rfc3339(date: &str) -> Option<String> {
    let number = |text: &str, digits: usize| -> Option<u32> {
        (text.len() == digits && text.bytes().all(|b| b.is_ascii_digit()))
            .then(|| text.parse().ok())
            .flatten()
    };
    let mut words = date.split_whitespace();
    let (day, time, zone) = (words.next()?, words.next()?, words.next()?);
    if words.next().is_some() {
        return None;
    }

    let mut parts = day.split('-');
    let (day, month, year) = (parts.next()?, parts.next()?, parts.next()?);
    let day = number(day, day.len().clamp(1, 2))?;
    let month = MONTHS.iter().position(|m| m.eq_ignore_ascii_case(month))? + 1;
    let year = number(year, 4)?;

    let mut parts = time.split(':');
    let hour = number(parts.next()?, 2)?;
    let minute = number(parts.next()?, 2)?;
    let second = number(parts.next()?, 2)?;

    let sign = zone.chars().next().filter(|c| *c == '+' || *c == '-')?;
    let offset = zone.get(1..)?;
    number(offset, 4)?;
    if !(1..=31).contains(&day) || hour > 23 || minute > 59 || second > 60 {
        return None;
    }
    Some(format!(
        "{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}{sign}{}:{}",
        &offset[..2],
        &offset[2..]
    ))
}

/// What the server said when a folder was opened.
#[derive(Debug, Default, PartialEq)]
pub(super) struct Opened {
    pub exists: u32,
    pub uid_validity: Option<u32>,
    pub uid_next: Option<u32>,
    pub highest_modseq: Option<u64>,
    /// The account may read this folder but not change it.
    pub read_only: bool,
    /// The flags a change to a message is kept for, and `\*` when any
    /// keyword is. None when the server did not say, which means all of them
    /// (RFC 3501, 7.1).
    pub permanent: Option<Vec<String>>,
}

impl Opened {
    /// Take in one line of the answer to SELECT or EXAMINE.
    pub fn note(&mut self, response: &Response<'_>) {
        match response {
            Response::MailboxData(MailboxDatum::Exists(count)) => self.exists = *count,
            Response::Data {
                status: Status::Ok,
                outcome,
            } => match &outcome.code {
                Some(ResponseCode::UidValidity(value)) => self.uid_validity = Some(*value),
                Some(ResponseCode::UidNext(value)) => self.uid_next = Some(*value),
                Some(ResponseCode::HighestModSeq(value)) => self.highest_modseq = Some(*value),
                Some(ResponseCode::PermanentFlags(flags)) => {
                    self.permanent = Some(flags.iter().map(|f| f.to_string()).collect())
                }
                _ => {}
            },
            // The last line says whether the folder was opened for changes.
            Response::Done { outcome, .. } => {
                if matches!(outcome.code, Some(ResponseCode::ReadOnly)) {
                    self.read_only = true;
                }
            }
            _ => {}
        }
    }
}

/// Whether the server keeps a flag or keyword set on a message in a folder
/// that answered SELECT with these permanent flags.
pub(super) fn is_kept(permanent: Option<&[String]>, flag: &str) -> bool {
    let Some(permanent) = permanent else {
        return true;
    };
    permanent.iter().any(|kept| kept.eq_ignore_ascii_case(flag))
        || (!flag.starts_with('\\') && permanent.iter().any(|kept| kept == "\\*"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parsed(line: &[u8]) -> Response<'_> {
        Response::parse(line).expect("a line a server may send").1
    }

    fn tag() -> async_imap::imap_proto::RequestId {
        match parsed(b"A1 OK done\r\n") {
            Response::Done { tag, .. } => tag,
            _ => unreachable!(),
        }
    }

    #[test]
    fn a_command_the_server_refuses_is_an_error() {
        let id = tag();
        assert!(matches!(
            last_line(&parsed(b"A1 OK Store completed\r\n"), &id),
            Some(Ok(()))
        ));

        let no = last_line(&parsed(b"A1 NO [NOPERM] You may not change this\r\n"), &id)
            .expect("the last line")
            .expect_err("a refusal");
        assert_eq!(no.kind, "server");
        assert_eq!(no.message, "You may not change this");

        let bad = last_line(&parsed(b"A1 BAD Unknown command\r\n"), &id)
            .expect("the last line")
            .expect_err("a refusal");
        assert_eq!(bad.message, "Unknown command");
    }

    #[test]
    fn a_refusal_for_now_is_not_taken_for_a_missing_message() {
        let id = tag();
        let busy = last_line(&parsed(b"A1 NO [THROTTLED] Too many requests\r\n"), &id)
            .expect("the last line")
            .expect_err("a refusal");
        assert_eq!(busy.kind, "busy");
        let full = last_line(&parsed(b"A1 NO [OVERQUOTA] Quota exceeded\r\n"), &id)
            .expect("the last line")
            .expect_err("a refusal");
        assert_eq!(full.kind, "quota");
    }

    #[test]
    fn only_the_commands_own_last_line_ends_it() {
        let id = tag();
        assert!(last_line(&parsed(b"A2 NO not this command\r\n"), &id).is_none());
        assert!(last_line(&parsed(b"* NO Mailbox is 95% full\r\n"), &id).is_none());
        assert!(last_line(&parsed(b"* 4 EXISTS\r\n"), &id).is_none());
    }

    fn opened(lines: &[&[u8]]) -> Opened {
        let mut out = Opened::default();
        for line in lines {
            out.note(&parsed(line));
        }
        out
    }

    #[test]
    fn opening_a_folder_reads_its_numbers_and_what_may_be_changed() {
        let folder = opened(&[
            b"* 172 EXISTS\r\n",
            b"* 1 RECENT\r\n",
            b"* OK [UNSEEN 12] Message 12 is first unseen\r\n",
            b"* OK [UIDVALIDITY 3857529045] UIDs valid\r\n",
            b"* OK [UIDNEXT 4392] Predicted next UID\r\n",
            b"* FLAGS (\\Answered \\Flagged \\Deleted \\Seen \\Draft)\r\n",
            b"* OK [PERMANENTFLAGS (\\Deleted \\Seen \\*)] Limited\r\n",
            b"* OK [HIGHESTMODSEQ 715194045007] Highest\r\n",
            b"A1 OK [READ-WRITE] SELECT completed\r\n",
        ]);
        assert_eq!(folder.exists, 172);
        assert_eq!(folder.uid_validity, Some(3857529045));
        assert_eq!(folder.uid_next, Some(4392));
        assert_eq!(folder.highest_modseq, Some(715194045007));
        assert!(!folder.read_only);
        let permanent = folder.permanent.as_deref();
        assert!(is_kept(permanent, "\\Seen"));
        assert!(is_kept(permanent, "\\seen"));
        assert!(is_kept(permanent, "Project"));
        // Not in the list, and \* only covers keywords.
        assert!(!is_kept(permanent, "\\Flagged"));
    }

    #[test]
    fn a_folder_opened_read_only_says_so() {
        let folder = opened(&[
            b"* 3 EXISTS\r\n",
            b"* OK [PERMANENTFLAGS ()] No permanent flags permitted\r\n",
            b"A1 OK [READ-ONLY] SELECT completed\r\n",
        ]);
        assert!(folder.read_only);
        assert!(!is_kept(folder.permanent.as_deref(), "\\Seen"));
        assert!(!is_kept(folder.permanent.as_deref(), "Project"));
    }

    #[test]
    fn a_server_without_keywords_keeps_only_the_flags_it_lists() {
        let folder = opened(&[
            b"* OK [PERMANENTFLAGS (\\Seen \\Answered \\Flagged \\Deleted \\Draft $MDNSent)] ok\r\n",
            b"A1 OK [READ-WRITE] done\r\n",
        ]);
        let permanent = folder.permanent.as_deref();
        assert!(is_kept(permanent, "\\Flagged"));
        assert!(is_kept(permanent, "$MDNSent"));
        assert!(!is_kept(permanent, "Project"));
    }

    #[test]
    fn a_server_that_does_not_say_keeps_every_flag() {
        let folder = opened(&[b"* 1 EXISTS\r\n", b"A1 OK done\r\n"]);
        assert_eq!(folder.permanent, None);
        assert!(is_kept(None, "Project"));
        assert!(is_kept(None, "\\Deleted"));
    }

    #[test]
    fn reads_what_a_fetch_says_about_a_message() {
        let line = b"* 12 FETCH (UID 4827 FLAGS (\\Seen \\Recent $Forwarded) RFC822.SIZE 44827 INTERNALDATE \" 7-Jul-1996 02:44:25 -0700\")\r\n";
        let Response::Fetch(_, attributes) = parsed(line) else {
            panic!("a fetch");
        };
        assert_eq!(flags_of(&attributes), ["\\Seen", "$Forwarded"]);
    }

    #[test]
    fn writes_the_servers_date_as_rfc_3339() {
        assert_eq!(
            rfc3339("17-Jul-1996 02:44:25 -0700").as_deref(),
            Some("1996-07-17T02:44:25-07:00")
        );
        assert_eq!(
            rfc3339(" 7-jul-2026 23:59:60 +0000").as_deref(),
            Some("2026-07-07T23:59:60+00:00")
        );
        assert_eq!(rfc3339("17-Foo-1996 02:44:25 -0700"), None);
        assert_eq!(rfc3339("17-Jul-1996 02:44 -0700"), None);
        assert_eq!(rfc3339("17-Jul-1996 02:44:25"), None);
        assert_eq!(rfc3339("17-Jul-1996 02:44:25 0700"), None);
        assert_eq!(rfc3339(""), None);
    }
}
