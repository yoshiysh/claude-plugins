//! 保存の基礎と軽量ロック（`scripts/lib/storage.mjs` の Rust 移植 + `state.lock`）。
//! 一時ファイル・fsync・rename・親ディレクトリの fsync で書き込み、再読込の指紋照合を行う。

use crate::secrets::{describe_hits, scan_secrets};
use sha2::{Digest, Sha256};
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

static TMP_SEQ: AtomicU64 = AtomicU64::new(0);

#[derive(Debug)]
pub enum StorageError {
    SecretDetected(String),
    Io(String),
    VerifyMismatch,
    LockBusy(String),
}

impl StorageError {
    pub fn message(&self) -> String {
        match self {
            Self::SecretDetected(msg) => format!("秘密値の型を見つけたので書かない: {msg}"),
            Self::Io(msg) => format!("書けない: {msg}"),
            Self::VerifyMismatch => "再読込の指紋が一致しない".to_string(),
            Self::LockBusy(msg) => format!("ロックを取得できない: {msg}"),
        }
    }
}

pub fn sha256_bytes(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(7 + 64);
    hex.push_str("sha256:");
    for b in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{b:02x}");
    }
    hex
}

pub(crate) fn skip_fsync_value(val: Option<&str>) -> bool {
    val == Some("1")
}

pub fn skip_fsync() -> bool {
    skip_fsync_value(std::env::var("CLAUDE_PLUGINS_SKIP_FSYNC").ok().as_deref())
}

fn fsync_dir(dir: &Path) -> Result<(), StorageError> {
    if skip_fsync() {
        return Ok(());
    }
    let f = File::open(dir).map_err(|e| StorageError::Io(e.to_string()))?;
    f.sync_all().map_err(|e| StorageError::Io(e.to_string()))
}

fn temp_path_for(final_path: &Path) -> PathBuf {
    let seq = TMP_SEQ.fetch_add(1, Ordering::SeqCst);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let pid = std::process::id();
    let mut os = final_path.as_os_str().to_os_string();
    os.push(format!(".tmp-{pid}-{nanos:x}-{seq}"));
    PathBuf::from(os)
}

pub fn atomic_write(final_path: &Path, data: &[u8]) -> Result<(), StorageError> {
    let parent = final_path
        .parent()
        .ok_or_else(|| StorageError::Io("親ディレクトリが無い".to_string()))?;
    fs::create_dir_all(parent).map_err(|e| StorageError::Io(e.to_string()))?;
    let tmp = temp_path_for(final_path);
    let write_res = (|| {
        let mut f = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp)
            .map_err(|e| StorageError::Io(e.to_string()))?;
        f.write_all(data)
            .map_err(|e| StorageError::Io(e.to_string()))?;
        if !skip_fsync() {
            f.sync_all().map_err(|e| StorageError::Io(e.to_string()))?;
        }
        Ok(())
    })();
    if let Err(e) = write_res {
        let _ = fs::remove_file(&tmp);
        return Err(e);
    }
    if let Err(e) = fs::rename(&tmp, final_path) {
        let _ = fs::remove_file(&tmp);
        return Err(StorageError::Io(e.to_string()));
    }
    fsync_dir(parent)?;
    Ok(())
}

pub fn hash_file(path: &Path) -> Result<String, StorageError> {
    let bytes = fs::read(path).map_err(|e| StorageError::Io(e.to_string()))?;
    Ok(sha256_bytes(&bytes))
}

/// 秘密値走査 → atomic write → 再読込指紋照合を行って書き込む。
pub fn write_checked(final_path: &Path, data: &[u8]) -> Result<String, StorageError> {
    let hits = scan_secrets(data);
    if !hits.is_empty() {
        return Err(StorageError::SecretDetected(describe_hits(&hits)));
    }
    atomic_write(final_path, data)?;
    let expected = sha256_bytes(data);
    let actual = hash_file(final_path)?;
    if actual != expected {
        return Err(StorageError::VerifyMismatch);
    }
    Ok(expected)
}

/// 短時間の書き込み排他ロック（`state.lock`）。Drop で自動解放する。
/// 異常終了（SIGKILL 等）で残ったロックは保持 pid の生存を確認して回収する。
pub struct StateLock {
    path: PathBuf,
}

fn parse_lock_pid(path: &Path) -> Option<u32> {
    let text = fs::read_to_string(path).ok()?;
    for line in text.lines() {
        if let Some(rest) = line.strip_prefix("pid=") {
            return rest.trim().parse::<u32>().ok();
        }
    }
    None
}

/// Unix 環境で `kill -0 <pid>` によりプロセス生存を確認する。
/// 判定不能な場合は安全側（生存扱い: true）に倒す。
fn is_pid_alive(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    #[cfg(unix)]
    {
        match std::process::Command::new("kill")
            .args(["-0", &pid.to_string()])
            .output()
        {
            Ok(out) => {
                if out.status.success() {
                    true
                } else {
                    let stderr = String::from_utf8_lossy(&out.stderr);
                    // EPERM（権限不足）なら別ユーザーの生存プロセスなので生きている扱い
                    stderr.contains("Operation not permitted")
                }
            }
            Err(_) => true,
        }
    }
    #[cfg(not(unix))]
    {
        let _ = pid;
        true
    }
}

impl StateLock {
    pub fn acquire(state_dir: &Path) -> Result<Self, StorageError> {
        fs::create_dir_all(state_dir).map_err(|e| StorageError::Io(e.to_string()))?;
        let path = state_dir.join("state.lock");
        let max_attempts = 5;
        for attempt in 0..max_attempts {
            match OpenOptions::new().write(true).create_new(true).open(&path) {
                Ok(mut f) => {
                    let pid = std::process::id();
                    let _ = writeln!(f, "pid={pid}");
                    if !skip_fsync() {
                        let _ = f.sync_all();
                    }
                    return Ok(Self { path });
                }
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                    // 保持プロセスが既に死んでいれば stale lock として回収する
                    if let Some(holder_pid) = parse_lock_pid(&path)
                        && !is_pid_alive(holder_pid)
                    {
                        let _ = fs::remove_file(&path);
                        continue;
                    }
                    if attempt + 1 < max_attempts {
                        std::thread::sleep(std::time::Duration::from_millis(20));
                    }
                }
                Err(e) => return Err(StorageError::Io(e.to_string())),
            }
        }
        Err(StorageError::LockBusy(path.display().to_string()))
    }
}

impl Drop for StateLock {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.path);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn skip_fsync_only_triggers_for_literal_one() {
        assert!(!skip_fsync_value(None));
        assert!(skip_fsync_value(Some("1")));
        assert!(!skip_fsync_value(Some("0")));
        assert!(!skip_fsync_value(Some("true")));
        assert!(!skip_fsync_value(Some("")));
    }
}
