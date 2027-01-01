// The original godotenv deployment files allow "NAME: value", unquoted
// spaces and repeated keys. Parse the whole file before opening any data path.
use anyhow::{bail, ensure, Context, Result};
use std::{collections::HashMap, env, ffi::OsString, fs, io};
use zeroize::Zeroizing;

#[derive(Default)]
pub(super) struct Environment(HashMap<String, Zeroizing<String>>);

impl Environment {
    pub(super) fn read() -> Result<Self> {
        match fs::read_to_string(".env") {
            Ok(s) => Self::parse(&Zeroizing::new(s)),
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(Self::default()),
            Err(e) => Err(e).context("read .env"),
        }
    }

    pub(super) fn value(&self, key: &str) -> Option<OsString> {
        env::var_os(key).or_else(|| self.0.get(key).map(|s| s.as_str().into()))
    }

    fn parse(text: &str) -> Result<Self> {
        let mut values = Self::default();
        let text = Zeroizing::new(text.replace("\r\n", "\n"));
        let mut lines = text.lines().enumerate();
        while let Some((index, line)) = lines.next() {
            let line = line.trim_start();
            if line.is_empty() || line.starts_with('#') {
                continue;
            }
            let line = line
                .strip_prefix("export")
                .filter(|s| s.starts_with(char::is_whitespace))
                .unwrap_or(line);
            let Some((key, value)) = line.split_once(['=', ':']) else {
                bail!("invalid .env assignment on line {}", index + 1)
            };
            let key = key.trim();
            ensure!(
                !key.is_empty()
                    && key
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b"_.".contains(&b)),
                "invalid .env variable on line {}",
                index + 1
            );
            let value = value.trim_start();
            let parsed = if let Some(q @ ('\'' | '"')) = value.chars().next() {
                let mut s = String::new();
                let mut piece = &value[1..];
                loop {
                    if let Some((i, _)) = piece
                        .match_indices(q)
                        .find(|(i, _)| !piece[..*i].ends_with('\\'))
                    {
                        let tail = piece[i + 1..].trim();
                        ensure!(
                            tail.is_empty() || tail.starts_with('#'),
                            "invalid .env suffix on line {}",
                            index + 1
                        );
                        s.push_str(&piece[..i]);
                        break;
                    }
                    s.push_str(piece);
                    s.push('\n');
                    piece = lines.next().context("unterminated quoted value in .env")?.1;
                }
                if q == '\'' {
                    s
                } else {
                    values.expand(&s, true)
                }
            } else {
                let end = value
                    .rmatch_indices('#')
                    .find(|(i, _)| value[..*i].ends_with(char::is_whitespace))
                    .map_or(value.len(), |(i, _)| i);
                values.expand(value[..end].trim_end(), false)
            };
            ensure!(
                !parsed.contains('\0'),
                "invalid .env value on line {}",
                index + 1
            );
            values.0.insert(key.to_owned(), Zeroizing::new(parsed));
        }
        Ok(values)
    }

    // Only substitute variables already defined in this file. No shell access.
    fn expand(&self, mut input: &str, quoted: bool) -> String {
        let mut out = String::new();
        while let Some(c) = input.chars().next() {
            input = &input[c.len_utf8()..];
            if c == '\\' && (quoted || input.starts_with('$')) {
                let escaped = input.chars().next().unwrap_or('\\');
                out.push(match escaped {
                    'n' => '\n',
                    'r' => '\r',
                    other => other,
                });
                input = input.get(escaped.len_utf8()..).unwrap_or_default();
            } else if c == '$' {
                let name = input
                    .strip_prefix('{')
                    .or_else(|| input.strip_prefix('('))
                    .unwrap_or(input);
                let n = name
                    .bytes()
                    .take_while(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || *b == b'_')
                    .count();
                if n == 0 {
                    out.push('$');
                    continue;
                }
                if let Some(value) = self.0.get(&name[..n]) {
                    out.push_str(value);
                }
                input = name[n..].strip_prefix('}').unwrap_or(&name[n..]);
            } else {
                out.push(c);
            }
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn legacy_assignments_and_expansion() {
        let e=Environment::parse("ROOT: /srv/Star SSH # path\r\nDB=old\nexport DB = ${ROOT}/data\nLOG='literal $ROOT'\nKEY=\"left\\nright\"\nMULTI=\"a\nb\"").unwrap();
        assert_eq!(e.0["DB"].as_str(), "/srv/Star SSH/data");
        assert_eq!(e.0["LOG"].as_str(), "literal $ROOT");
        assert_eq!(e.0["KEY"].as_str(), "left\nright");
        assert_eq!(e.0["MULTI"].as_str(), "a\nb");
    }
    #[test]
    fn invalid_file_is_rejected_without_echoing_values() {
        for s in ["A=valid\nbroken", "A='secret", "A=\"secret\"extra"] {
            let err = Environment::parse(s).err().unwrap();
            assert!(!err.to_string().contains("secret"));
        }
    }
}
