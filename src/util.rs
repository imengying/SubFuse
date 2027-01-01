use base64::Engine;
use base64::engine::general_purpose::{STANDARD, STANDARD_NO_PAD, URL_SAFE_NO_PAD};
use sha2::{Digest, Sha256};

pub fn sha256_hex(data: &[u8]) -> String {
    let mut h = Sha256::new();
    h.update(data);
    hex_encode(&h.finalize())
}

pub fn hex_encode(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

/// 宽松 Base64 解码：忽略空白与非法字符，兼容 URL-safe 与缺失 padding。
pub fn b64_decode_lenient(input: &str) -> Option<Vec<u8>> {
    let mut buf: Vec<u8> = Vec::with_capacity(input.len() + 3);
    for b in input.bytes() {
        let c = match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' => b,
            b'+' | b'-' => b'+',
            b'/' | b'_' => b'/',
            b'=' => continue,
            _ => continue,
        };
        buf.push(c);
    }
    if buf.is_empty() || buf.len() % 4 == 1 {
        return None;
    }
    while !buf.len().is_multiple_of(4) {
        buf.push(b'=');
    }
    STANDARD.decode(&buf).ok()
}

pub fn b64_encode_std(data: &[u8]) -> String {
    STANDARD.encode(data)
}

pub fn b64_encode_url(data: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(data)
}

pub fn b64_encode_std_nopad(data: &[u8]) -> String {
    STANDARD_NO_PAD.encode(data)
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

/// 百分号解码；非法序列原样保留，永不 panic。
pub fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len()
            && let (Some(h), Some(l)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2]))
        {
            out.push((h << 4) | l);
            i += 3;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

pub fn percent_encode(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' => {
                out.push(b as char)
            }
            _ => {
                out.push('%');
                out.push_str(&format!("{:02X}", b));
            }
        }
    }
    out
}

pub fn trim_ascii(s: &str) -> String {
    s.trim().to_string()
}
