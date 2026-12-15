//! SCRAM-SHA-256 sign-in (RFC 5802, RFC 7677), for IMAP and SMTP.
//!
//! The password is never sent. Each side proves it knows it, so a server
//! that only keeps salted hashes can still check the client, and the client
//! can tell the server really has the account.
//!
//! This is used only when a server offers no plain password sign-in. A
//! server may list SCRAM and still be unable to do it for an account whose
//! password it stores in another form, and trying it first would then fail
//! where the password works.
//!
//! Without channel binding: the connection is already TLS with a checked
//! certificate. Names and passwords are sent as typed. The standard has them
//! normalised first (SASLprep), which changes nothing for ASCII.

use std::num::NonZeroU32;

use base64::Engine;
use ring::rand::SecureRandom;
use ring::{digest, hmac, pbkdf2};

use super::error::MailError;

/// The name servers list it under.
pub const MECHANISM: &str = "SCRAM-SHA-256";

/// A server chooses how many rounds the password goes through. More than
/// this would hold the app up for no gain; it is a hundred times what
/// servers use today.
const MAX_ROUNDS: u32 = 10_000_000;

fn b64(bytes: &[u8]) -> String {
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

fn mac(key: &[u8], message: &[u8]) -> Vec<u8> {
    hmac::sign(&hmac::Key::new(hmac::HMAC_SHA256, key), message)
        .as_ref()
        .to_vec()
}

/// A user name as it goes into a message, where "," and "=" have meaning.
fn sasl_name(name: &str) -> String {
    name.replace('=', "=3D").replace(',', "=2C")
}

enum Step {
    First,
    /// Waiting for the server's proof, which has to be this.
    Proof(Vec<u8>),
    Done,
}

/// One sign-in. Feed it what the server sends; it answers what to send back.
pub struct Scram {
    username: String,
    password: String,
    nonce: String,
    first_bare: String,
    step: Step,
}

impl Scram {
    pub fn new(username: &str, password: &str) -> Result<Self, MailError> {
        let mut random = [0u8; 18];
        ring::rand::SystemRandom::new()
            .fill(&mut random)
            .map_err(|_| MailError::new("engine", "No random numbers are available"))?;
        Ok(Self::with_nonce(username, password, &b64(&random)))
    }

    fn with_nonce(username: &str, password: &str, nonce: &str) -> Self {
        Self {
            username: username.to_string(),
            password: password.to_string(),
            nonce: nonce.to_string(),
            first_bare: String::new(),
            step: Step::First,
        }
    }

    /// The opening message. "n,," says no channel binding and no other
    /// identity than the user name.
    pub fn first(&mut self) -> String {
        self.first_bare = format!("n={},r={}", sasl_name(&self.username), self.nonce);
        format!("n,,{}", self.first_bare)
    }

    /// The answer to the server's challenge: the proof that this side knows
    /// the password.
    pub fn respond(&mut self, challenge: &str) -> Result<String, MailError> {
        let refused = || MailError::new("server", "The server's sign-in challenge is not valid");
        let field = |name: &str| {
            challenge
                .split(',')
                .find_map(|part| part.strip_prefix(name))
                .ok_or_else(refused)
        };
        let nonce = field("r=")?;
        // The server's nonce has to continue ours, or this is an answer to
        // somebody else's sign-in.
        if !nonce.starts_with(&self.nonce) || nonce.len() == self.nonce.len() {
            return Err(refused());
        }
        let salt = base64::engine::general_purpose::STANDARD
            .decode(field("s=")?)
            .map_err(|_| refused())?;
        let rounds = field("i=")?
            .parse::<u32>()
            .ok()
            .filter(|n| *n <= MAX_ROUNDS)
            .and_then(NonZeroU32::new)
            .ok_or_else(refused)?;

        let mut salted = [0u8; digest::SHA256_OUTPUT_LEN];
        pbkdf2::derive(
            pbkdf2::PBKDF2_HMAC_SHA256,
            rounds,
            &salt,
            self.password.as_bytes(),
            &mut salted,
        );
        let client_key = mac(&salted, b"Client Key");
        let stored_key = digest::digest(&digest::SHA256, &client_key);
        // "biws" is base64 of "n,,", the start of the opening message.
        let without_proof = format!("c=biws,r={nonce}");
        let auth_message = format!("{},{challenge},{without_proof}", self.first_bare);
        let signature = mac(stored_key.as_ref(), auth_message.as_bytes());
        let proof: Vec<u8> = client_key
            .iter()
            .zip(&signature)
            .map(|(key, sig)| key ^ sig)
            .collect();
        let server_key = mac(&salted, b"Server Key");
        self.step = Step::Proof(mac(&server_key, auth_message.as_bytes()));
        Ok(format!("{without_proof},p={}", b64(&proof)))
    }

    /// Check the server's last message: its proof that it knows the password
    /// too. A server that cannot show it is not the one the account is on.
    pub fn check(&mut self, last: &str) -> Result<(), MailError> {
        let Step::Proof(expected) = &self.step else {
            return Err(MailError::new("server", "The server ended sign-in early"));
        };
        let shown = last
            .split(',')
            .find_map(|part| part.strip_prefix("v="))
            .and_then(|v| base64::engine::general_purpose::STANDARD.decode(v).ok());
        // Both sides are public once sent, so nothing is learned from how
        // long this comparison takes.
        let matches = shown.is_some_and(|shown| shown == *expected);
        if !matches {
            return Err(MailError::new(
                "auth",
                "The server did not prove it knows the password",
            ));
        }
        self.step = Step::Done;
        Ok(())
    }

    /// Whether the server's proof was seen and was right.
    pub fn verified(&self) -> bool {
        matches!(self.step, Step::Done)
    }

    /// One turn for a protocol that hands over each server message in order
    /// (IMAP's AUTHENTICATE): what to send back. An empty answer ends it.
    /// After a message that is wrong the answer is "*", which a server
    /// takes as giving up.
    pub fn turn(&mut self, challenge: &[u8]) -> Vec<u8> {
        let text = String::from_utf8_lossy(challenge);
        let answer = match self.step {
            Step::First if self.first_bare.is_empty() => Ok(self.first()),
            Step::First => self.respond(&text),
            Step::Proof(_) => self.check(&text).map(|_| String::new()),
            Step::Done => Ok(String::new()),
        };
        answer.unwrap_or_else(|_| "*".to_string()).into_bytes()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // The exchange printed in RFC 7677 section 3.
    const NONCE: &str = "rOprNGfwEbeRWgbNEkqO";
    const CHALLENGE: &str =
        "r=rOprNGfwEbeRWgbNEkqO%hvYDpWUa2RaTCAfuxFIlj)hNlF$k0,s=W22ZaJ0SNY7soEsUEjb6gQ==,i=4096";
    const PROOF: &str = "c=biws,r=rOprNGfwEbeRWgbNEkqO%hvYDpWUa2RaTCAfuxFIlj)hNlF$k0,p=dHzbZapWIk4jUhN+Ute9ytag9zjfMHgsqmmiz7AndVQ=";
    const SERVER_PROOF: &str = "v=6rriTRBi23WpRR/wtup+mMhUZUn/dB5nLTJRsjl95G4=";

    #[test]
    fn follows_the_exchange_in_the_standard() {
        let mut scram = Scram::with_nonce("user", "pencil", NONCE);
        assert_eq!(scram.first(), "n,,n=user,r=rOprNGfwEbeRWgbNEkqO");
        assert_eq!(scram.respond(CHALLENGE).unwrap(), PROOF);
        assert!(!scram.verified());
        scram.check(SERVER_PROOF).unwrap();
        assert!(scram.verified());
    }

    #[test]
    fn a_wrong_password_gives_another_proof() {
        let mut scram = Scram::with_nonce("user", "pencils", NONCE);
        scram.first();
        assert_ne!(scram.respond(CHALLENGE).unwrap(), PROOF);
    }

    #[test]
    fn a_server_that_does_not_know_the_password_is_not_trusted() {
        let mut scram = Scram::with_nonce("user", "pencil", NONCE);
        scram.first();
        scram.respond(CHALLENGE).unwrap();
        let err = scram
            .check("v=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=")
            .unwrap_err();
        assert_eq!(err.kind, "auth");
        assert!(scram.check("e=invalid-proof").is_err());
        assert!(!scram.verified());
    }

    #[test]
    fn a_challenge_that_is_not_for_this_sign_in_is_refused() {
        let mut scram = Scram::with_nonce("user", "pencil", NONCE);
        scram.first();
        for bad in [
            // Someone else's nonce.
            "r=AAAAAAAAAAAAAAAAAAAA%hvYDpWUa2RaTCAfuxFIlj)hNlF$k0,s=W22ZaJ0SNY7soEsUEjb6gQ==,i=4096",
            // Ours handed back with nothing added.
            "r=rOprNGfwEbeRWgbNEkqO,s=W22ZaJ0SNY7soEsUEjb6gQ==,i=4096",
            // Rounds that would never finish, or none.
            "r=rOprNGfwEbeRWgbNEkqOx,s=W22ZaJ0SNY7soEsUEjb6gQ==,i=4000000000",
            "r=rOprNGfwEbeRWgbNEkqOx,s=W22ZaJ0SNY7soEsUEjb6gQ==,i=0",
            "r=rOprNGfwEbeRWgbNEkqOx,s=not base64,i=4096",
            "",
        ] {
            assert!(scram.respond(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn a_user_name_cannot_add_a_field() {
        let mut scram = Scram::with_nonce("ada,a=root", "pw", NONCE);
        assert_eq!(scram.first(), "n,,n=ada=2Ca=3Droot,r=rOprNGfwEbeRWgbNEkqO");
    }

    #[test]
    fn takes_the_servers_messages_in_turn() {
        let mut scram = Scram::with_nonce("user", "pencil", NONCE);
        assert_eq!(scram.turn(b""), b"n,,n=user,r=rOprNGfwEbeRWgbNEkqO");
        assert_eq!(scram.turn(CHALLENGE.as_bytes()), PROOF.as_bytes());
        assert_eq!(scram.turn(SERVER_PROOF.as_bytes()), b"");
        assert!(scram.verified());

        let mut scram = Scram::with_nonce("user", "pencil", NONCE);
        scram.turn(b"");
        assert_eq!(scram.turn(b"r=wrong,s=AAAA,i=4096"), b"*");
        assert!(!scram.verified());
    }
}
