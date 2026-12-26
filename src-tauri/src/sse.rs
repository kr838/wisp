//! Minimal SSE parsing used by the streaming chat client.
//!
//! Kept dependency-free so it can be exercised by an integration test (`tests/sse.rs`)
//! without pulling in the Tauri runtime.

/// Incremental SSE line splitter that never cuts a multi-byte UTF-8 character.
///
/// Bytes arrive in arbitrary chunks, so a Chinese character (or an emoji) can straddle a
/// chunk boundary. Decoding each chunk independently with `from_utf8_lossy` replaces the
/// split character with U+FFFD in the streamed output — a visible corruption that shows up
/// in exactly the languages this app is used with. The splitter therefore works on bytes,
/// cuts complete lines, and only then decodes.
#[derive(Default)]
pub struct SseBuffer {
    buf: Vec<u8>,
    /// Set once a single line exceeded `MAX_LINE_BYTES`. The rest of that line is discarded
    /// instead of accumulated: a gateway that never sends `\n` used to grow this buffer until
    /// the process ran out of memory.
    discarding: bool,
}

/// Longest single SSE line that is kept.
///
/// A `data:` line carries one JSON delta. Even a large tool call or reasoning blob is far
/// below this; anything larger is a malformed or hostile stream.
const MAX_LINE_BYTES: usize = 4 * 1024 * 1024;

impl SseBuffer {
    /// Append a chunk and return every complete line it now contains (decoded).
    pub fn push(&mut self, chunk: &[u8]) -> Vec<String> {
        let mut lines = Vec::new();
        let mut rest = chunk;
        loop {
            // A discarded line ends here and is dropped; carry on with the next one.
            if self.discarding {
                match rest.iter().position(|b| *b == b'\n') {
                    Some(pos) => {
                        self.discarding = false;
                        rest = &rest[pos + 1..];
                        continue;
                    }
                    None => return lines,
                }
            }
            self.buf.extend_from_slice(rest);
            match self.buf.iter().position(|b| *b == b'\n') {
                Some(pos) => {
                    let line: Vec<u8> = self.buf.drain(..=pos).collect();
                    lines.push(decode_line(&line));
                    rest = &[];
                    if self.buf.len() > MAX_LINE_BYTES {
                        // A partial line is already too large: drop it and skip to the newline.
                        self.buf.clear();
                        self.discarding = true;
                    }
                    continue;
                }
                None => {
                    if self.buf.len() > MAX_LINE_BYTES {
                        self.buf.clear();
                        self.discarding = true;
                    }
                    return lines;
                }
            }
        }
    }

    /// Flush whatever is left (a final line without a newline).
    pub fn finish(&mut self) -> Option<String> {
        if self.discarding {
            self.discarding = false;
            return None;
        }
        if self.buf.is_empty() {
            return None;
        }
        let line = std::mem::take(&mut self.buf);
        Some(String::from_utf8_lossy(&line).into_owned())
    }
}

/// Decode one raw line, dropping the trailing `\n` (and an optional `\r`).
fn decode_line(line: &[u8]) -> String {
    let mut end = line.len().saturating_sub(1);
    if end > 0 && line[end - 1] == b'\r' {
        end -= 1;
    }
    String::from_utf8_lossy(&line[..end]).into_owned()
}

/// Truncate to at most `max` characters (never splits a UTF-8 sequence).
pub fn truncate_chars(s: &str, max: usize) -> String {
    if s.chars().count() <= max {
        return s.to_string();
    }
    s.chars().take(max).collect::<String>() + "…"
}
