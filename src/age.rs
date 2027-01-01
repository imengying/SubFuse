//! age v1 加密封装：使用官方 `age` crate（禁止手写密码学原语）。
//!
//! 随机熵来源：`age` 内部通过 `getrandom` 取随机（wasm 下由 wasm-bindgen 的
//! `getRandomValues` 提供）。调用方（Worker）先做长度与内容校验，本模块只负责加密。

use age::secrecy::SecretString;
use age::{Encryptor, scrypt, x25519};
use std::io::Write;
use std::str::FromStr;

#[derive(serde::Deserialize, serde::Serialize, Clone, Debug, Default)]
#[serde(default)]
pub struct AgeRequest {
    /// x25519 | passphrase
    pub mode: String,
    #[serde(default)]
    pub recipients: Vec<String>,
    #[serde(default)]
    pub passphrase: String,
    /// utf8 | base64
    #[serde(default)]
    pub encoding: String,
    pub data: String,
    #[serde(default)]
    pub armor: bool,
}

#[derive(serde::Deserialize, serde::Serialize, Clone, Debug, Default)]
#[serde(default)]
pub struct AgeResponse {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<crate::ir::ApiError>,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub ciphertext: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub encoding: String,
}

fn decode_data(req: &AgeRequest) -> Result<Vec<u8>, String> {
    match req.encoding.as_str() {
        "base64" | "b64" => crate::util::b64_decode_lenient(&req.data)
            .ok_or_else(|| "base64 数据解码失败".to_string()),
        _ => Ok(req.data.as_bytes().to_vec()),
    }
}

fn wrap_output(enc: Encryptor, data: &[u8], armor: bool) -> Result<Vec<u8>, String> {
    if armor {
        let mut inner: Vec<u8> = Vec::new();
        let mut w = enc
            .wrap_output(&mut inner)
            .map_err(|e| format!("age 加密失败: {e}"))?;
        w.write_all(data)
            .map_err(|e| format!("age 写入失败: {e}"))?;
        w.finish().map_err(|e| format!("age 收尾失败: {e}"))?;
        // 标准 age ASCII armor
        let mut armored: Vec<u8> = Vec::new();
        let mut arm = age::armor::ArmoredWriter::wrap_output(&mut armored, age::armor::Format::AsciiArmor)
            .map_err(|e| format!("armor 初始化失败: {e}"))?;
        arm.write_all(&inner)
            .map_err(|e| format!("armor 写入失败: {e}"))?;
        arm.finish().map_err(|e| format!("armor 收尾失败: {e}"))?;
        Ok(armored)
    } else {
        let mut out: Vec<u8> = Vec::new();
        let mut w = enc
            .wrap_output(&mut out)
            .map_err(|e| format!("age 加密失败: {e}"))?;
        w.write_all(data)
            .map_err(|e| format!("age 写入失败: {e}"))?;
        w.finish().map_err(|e| format!("age 收尾失败: {e}"))?;
        Ok(out)
    }
}

pub fn encrypt(req: &AgeRequest) -> Result<Vec<u8>, String> {
    let data = decode_data(req)?;
    match req.mode.as_str() {
        "x25519" => {
            if req.recipients.is_empty() {
                return Err("缺少收件公钥".into());
            }
            if req.recipients.len() > 8 {
                return Err("收件公钥最多 8 个".into());
            }
            let mut parsed = Vec::with_capacity(req.recipients.len());
            for r in &req.recipients {
                let rec = x25519::Recipient::from_str(r.trim())
                    .map_err(|_| format!("非法 age 收件公钥: {r}"))?;
                parsed.push(rec);
            }
            let refs: Vec<&dyn age::Recipient> = parsed.iter().map(|r| r as &dyn age::Recipient).collect();
            let enc = Encryptor::with_recipients(refs.iter().copied())
                .map_err(|e| format!("初始化加密器失败: {e}"))?;
            wrap_output(enc, &data, req.armor)
        }
        "passphrase" => {
            if req.passphrase.is_empty() {
                return Err("缺少口令".into());
            }
            let secret = SecretString::from(req.passphrase.clone());
            let rec = scrypt::Recipient::new(secret);
            let enc = Encryptor::with_recipients(std::iter::once(&rec as &dyn age::Recipient))
                .map_err(|e| format!("初始化加密器失败: {e}"))?;
            wrap_output(enc, &data, req.armor)
        }
        other => Err(format!("不支持的加密模式: {other}")),
    }
}

pub fn handle(req: AgeRequest) -> AgeResponse {
    match encrypt(&req) {
        Ok(bytes) => AgeResponse {
            ok: true,
            error: None,
            ciphertext: if req.armor {
                String::from_utf8_lossy(&bytes).into_owned()
            } else {
                crate::util::b64_encode_std(&bytes)
            },
            encoding: if req.armor { "armor".into() } else { "base64".into() },
        },
        Err(message) => AgeResponse {
            ok: false,
            error: Some(crate::ir::ApiError {
                code: "encrypt_failed".into(),
                message,
            }),
            ciphertext: String::new(),
            encoding: String::new(),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // 固定测试公钥：用 age 官方测试向量格式（x25519 recipient 是 bech32）
    const TEST_PUB: &str = "age1ql3z7hjy54pw3hyww5ayyfg7zqgvc7w3j2elw8zmrj2kg5sfn9aqmcac8p";

    #[test]
    fn x25519_encrypts_to_age_v1_header() {
        let req = AgeRequest {
            mode: "x25519".into(),
            recipients: vec![TEST_PUB.into()],
            passphrase: String::new(),
            encoding: "utf8".into(),
            data: "hello world".into(),
            armor: false,
        };
        let out = encrypt(&req).expect("should encrypt");
        let head = String::from_utf8_lossy(&out);
        assert!(head.starts_with("age-encryption.org/v1\n"));
        assert!(!head.contains("ssh-ed25519"));
        assert!(head.contains("-> X25519"));
    }

    #[test]
    fn passphrase_encrypts_and_armor_works() {
        let req = AgeRequest {
            mode: "passphrase".into(),
            recipients: vec![],
            passphrase: "correct horse battery staple".into(),
            encoding: "utf8".into(),
            data: "payload".into(),
            armor: false,
        };
        let out = encrypt(&req).expect("should encrypt");
        assert!(String::from_utf8_lossy(&out).starts_with("age-encryption.org/v1"));

        let armored = encrypt(&AgeRequest {
            armor: true,
            ..req
        })
        .expect("should armor");
        let text = String::from_utf8_lossy(&armored);
        assert!(text.starts_with("-----BEGIN AGE ENCRYPTED FILE-----"));
        assert!(text.contains("-----END AGE ENCRYPTED FILE-----"));
    }

    #[test]
    fn invalid_recipient_is_rejected() {
        let req = AgeRequest {
            mode: "x25519".into(),
            recipients: vec!["not-an-age-key".into()],
            encoding: "utf8".into(),
            data: "x".into(),
            ..Default::default()
        };
        assert!(encrypt(&req).is_err());
    }

    #[test]
    fn handle_wraps_result_and_errors() {
        let ok = handle(AgeRequest {
            mode: "passphrase".into(),
            passphrase: "pw".into(),
            encoding: "utf8".into(),
            data: "x".into(),
            ..Default::default()
        });
        assert!(ok.ok);
        assert_eq!(ok.encoding, "base64");
        let bad = handle(AgeRequest {
            mode: "unknown".into(),
            data: "x".into(),
            ..Default::default()
        });
        assert!(!bad.ok);
        assert!(bad.error.is_some());
    }
}
