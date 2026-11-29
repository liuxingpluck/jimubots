use std::env;
use std::fs;
use std::path::Path;

const DEFAULT_SHELL_VERSION: &str = "0.8.001";
const FALLBACK_VERSION_JSON: &str =
    "{\n  \"appVersion\": \"0.8.001\",\n  \"shellVersion\": \"0.8.001\"\n}\n";

fn skip_ws(bytes: &[u8], mut i: usize) -> usize {
    while i < bytes.len() && bytes[i].is_ascii_whitespace() {
        i += 1;
    }
    i
}

fn parse_json_string(raw: &str, start: usize) -> Option<(String, usize)> {
    let bytes = raw.as_bytes();
    if bytes.get(start) != Some(&b'"') {
        return None;
    }
    let mut i = start + 1;
    let mut out = String::new();
    while i < bytes.len() {
        let b = bytes[i];
        if b == b'"' {
            return Some((out, i + 1));
        }
        if b == b'\\' {
            i += 1;
            let esc = *bytes.get(i)?;
            match esc {
                b'"' => out.push('"'),
                b'\\' => out.push('\\'),
                b'/' => out.push('/'),
                b'b' => out.push('\u{0008}'),
                b'f' => out.push('\u{000C}'),
                b'n' => out.push('\n'),
                b'r' => out.push('\r'),
                b't' => out.push('\t'),
                b'u' => {
                    let hex = raw.get(i + 1..i + 5)?;
                    let code = u32::from_str_radix(hex, 16).ok()?;
                    if let Some(ch) = char::from_u32(code) {
                        out.push(ch);
                    }
                    i += 4;
                }
                _ => {
                    let ch = raw[i..].chars().next()?;
                    out.push(ch);
                    i += ch.len_utf8();
                    continue;
                }
            }
            i += 1;
            continue;
        }
        let ch = raw[i..].chars().next()?;
        out.push(ch);
        i += ch.len_utf8();
    }
    None
}

fn skip_json_value(raw: &str, start: usize) -> Option<usize> {
    let bytes = raw.as_bytes();
    let mut i = skip_ws(bytes, start);
    let first = *bytes.get(i)?;
    if first == b'"' {
        return parse_json_string(raw, i).map(|(_, next)| next);
    }
    if first == b'{' || first == b'[' {
        let mut depth: usize = 0;
        while i < bytes.len() {
            let b = bytes[i];
            if b == b'"' {
                let (_, next) = parse_json_string(raw, i)?;
                i = next;
                continue;
            }
            if b == b'{' || b == b'[' {
                depth += 1;
            } else if b == b'}' || b == b']' {
                depth = depth.saturating_sub(1);
                if depth == 0 {
                    return Some(i + 1);
                }
            }
            i += 1;
        }
        return None;
    }
    while i < bytes.len() && !matches!(bytes[i], b',' | b'}' | b']') && !bytes[i].is_ascii_whitespace()
    {
        i += 1;
    }
    Some(i)
}

fn extract_top_level_string_field(raw: &str, target_key: &str) -> Option<String> {
    let clean = raw.trim_start_matches('\u{feff}');
    let bytes = clean.as_bytes();
    let mut i = skip_ws(bytes, 0);
    if bytes.get(i) != Some(&b'{') {
        return None;
    }
    i += 1;

    loop {
        i = skip_ws(bytes, i);
        match bytes.get(i) {
            Some(b'}') | None => return None,
            Some(b',') => {
                i += 1;
                continue;
            }
            Some(b'"') => {}
            Some(_) => return None,
        }

        let (key, after_key) = parse_json_string(clean, i)?;
        i = skip_ws(bytes, after_key);
        if bytes.get(i) != Some(&b':') {
            return None;
        }
        i = skip_ws(bytes, i + 1);

        if key == target_key && bytes.get(i) == Some(&b'"') {
            let (val, after_val) = parse_json_string(clean, i)?;
            let trimmed = val
                .trim()
                .trim_start_matches(['v', 'V'])
                .trim();
            if !trimmed.is_empty() && !trimmed.chars().any(char::is_control) {
                return Some(trimmed.to_string());
            }
            i = after_val;
        } else {
            i = skip_json_value(clean, i)?;
        }

        i = skip_ws(bytes, i);
        match bytes.get(i) {
            Some(b',') => i += 1,
            Some(b'}') | None => return None,
            Some(_) => return None,
        }
    }
}

fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    println!("cargo:rerun-if-changed=../../../version.json");

    let manifest_dir = env::var("CARGO_MANIFEST_DIR").unwrap_or_else(|_| ".".to_string());
    let version_json_path = Path::new(&manifest_dir)
        .join("..")
        .join("..")
        .join("..")
        .join("version.json");

    let raw_version_json = fs::read_to_string(&version_json_path)
        .ok()
        .filter(|text| !text.trim().is_empty())
        .unwrap_or_else(|| FALLBACK_VERSION_JSON.to_string());

    let shell_version = extract_top_level_string_field(&raw_version_json, "shellVersion")
        .unwrap_or_else(|| DEFAULT_SHELL_VERSION.to_string());

    println!("cargo:rustc-env=JIMUBOTS_SHELL_VERSION={shell_version}");

    if let Ok(out_dir) = env::var("OUT_DIR") {
        let snapshot_path = Path::new(&out_dir).join("version_snapshot.json");
        let _ = fs::write(snapshot_path, raw_version_json);
    }

    tauri_build::build();
}
