//! テストの一時フォルダ。
use std::fs;
use std::io::ErrorKind;
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};

static SEQ: AtomicUsize = AtomicUsize::new(0);

thread_local! {
    static PARENT: Parent = Parent::create();
}

/// テストのスレッドが終わると、中身ごと消える親フォルダ。
struct Parent(PathBuf);

impl Parent {
    /// pid は再利用されるので、前の実行の残りと名前が重なりうる。残りは消さずに、次の番号へ進む。
    fn create() -> Self {
        loop {
            let n = SEQ.fetch_add(1, Ordering::SeqCst);
            let dir = std::env::temp_dir().join(format!("fm-core-test-{}-{n}", std::process::id()));
            match fs::create_dir(&dir) {
                Ok(()) => return Self(dir),
                Err(e) if e.kind() == ErrorKind::AlreadyExists => {}
                Err(e) => panic!("{} を作れない: {e}", dir.display()),
            }
        }
    }
}

impl Drop for Parent {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

/// まだ何も無い一時の path。呼んだテストのスレッドが終わると消える。
pub fn temp_path(name: &str) -> PathBuf {
    let n = SEQ.fetch_add(1, Ordering::SeqCst);
    PARENT.with(|parent| parent.0.join(format!("{n}-{name}")))
}
