//! 子プロセスの起動・プロセスグループ停止・単調時計タイムアウト・出力上限・資源標本（FM-4 #295）。
//!
//! - 道具は絶対パス・空環境（`env_clear()`。要る変数は adapter の `envs_for`）・新しいプロセスグループ（`process_group(0)`）で起動する。
//! - タイムアウトは `std::time::Instant` の絶対期限で監視し、終了・停止時はプロセスグループごと停止する。
//! - 終わり方の決定は `scheduler::ExecutionStateMachine` に一本化する。
//! - 常駐メモリと CPU 時間は `ps -o rss=,time=` で標本を取る（記録のためだけで、標本では止めない）。

use crate::adapter_z3::find_executable;
use crate::scheduler::ExecutionStateMachine;
use crate::solver::{
    ExecutionOutcome, ExecutionSpec, MEMORY_SAMPLE_MS, ProcessStats, SolverAdapter,
};
use crate::verdict::End;
use std::io::{Read, Write};
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

#[cfg(unix)]
unsafe extern "C" {
    fn kill(pid: i32, sig: i32) -> i32;
}

/// プロセスグループ（`-pgid`）へ SIGKILL を送る。
pub fn kill_group(pgid: u32) -> bool {
    #[cfg(unix)]
    {
        if pgid == 0 || pgid > i32::MAX as u32 {
            return false;
        }
        let rc = unsafe { kill(-(pgid as i32), 9) };
        rc == 0
    }
    #[cfg(not(unix))]
    {
        let _ = pgid;
        false
    }
}

/// `root` の子孫の pid。`ps` を読めなければ空。
fn descendants(root: u32) -> Vec<u32> {
    let listing = find_executable("ps", None).and_then(|ps| {
        Command::new(ps)
            .args(["-A", "-o", "pid=,ppid="])
            .env_clear()
            .env("LC_ALL", "C")
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .output()
            .ok()
    });
    let text = listing.map_or_else(String::new, |o| {
        String::from_utf8_lossy(&o.stdout).into_owned()
    });
    let pairs: Vec<(u32, u32)> = text
        .lines()
        .filter_map(|l| {
            let mut it = l.split_whitespace().map(str::parse::<u32>);
            Some((it.next()?.ok()?, it.next()?.ok()?))
        })
        .collect();
    let mut found = vec![root];
    let mut at = 0;
    while at < found.len() {
        let parent = found[at];
        for (pid, ppid) in &pairs {
            if *ppid == parent && !found.contains(pid) {
                found.push(*pid);
            }
        }
        at += 1;
    }
    found.split_off(1)
}

/// 実行中の道具を子孫ごと止める。Isabelle は証明のプロセスを別のグループで起こすので、
/// 親を止める前に子孫を数え、それぞれのグループも止める。
fn kill_tree(root: u32) {
    let children = descendants(root);
    kill_group(root);
    for pid in children {
        kill_group(pid);
    }
}

/// `ps -o rss=,time=` の 1 回の標本（`process.mjs` の `sample` 相当）。読めなければ `None`。
pub fn sample_ps(pid: u32) -> Option<(u64, u64)> {
    let ps = find_executable("ps", None)?;
    let output = Command::new(ps)
        .args(["-o", "rss=,time=", "-p", &pid.to_string()])
        .env_clear()
        .env("LC_ALL", "C")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&output.stdout);
    parse_ps_rss_time(text.trim())
}

/// `ps -o rss=,time=` の 1 行（例: `12345 00:01.23` や `12345 1-02:03:04`）を `(rss_bytes, cpu_ms)` にパースする。
pub fn parse_ps_rss_time(line: &str) -> Option<(u64, u64)> {
    let mut parts = line.split_whitespace();
    let rss_kib: u64 = parts.next()?.parse().ok()?;
    let time_str = parts.next()?;
    let (days, hms) = match time_str.split_once('-') {
        Some((d, rest)) => (d.parse::<u64>().ok()?, rest),
        None => (0, time_str),
    };
    let segs: Vec<&str> = hms.split(':').collect();
    let (hours, mins, secs_f): (u64, u64, f64) = match segs.as_slice() {
        [m, s] => (0, m.parse().ok()?, s.parse().ok()?),
        [h, m, s] => (h.parse().ok()?, m.parse().ok()?, s.parse().ok()?),
        _ => return None,
    };
    if !secs_f.is_finite() || secs_f < 0.0 {
        return None;
    }
    let total_secs = ((days * 24 + hours) * 60 + mins) as f64 * 60.0 + secs_f;
    let cpu_ms = (total_secs * 1000.0).round() as u64;
    Some((rss_kib.saturating_mul(1024), cpu_ms))
}

/// 1 回のソルバ実行を OS プロセスとして起動し、単調時計の絶対期限・出力上限・プロセスグループ停止を適用して完了まで待つ。
pub fn run_process(
    executable: &Path,
    spec: &ExecutionSpec,
    adapter: &dyn SolverAdapter,
    abort_flag: &Arc<AtomicBool>,
) -> ExecutionOutcome {
    let not_started =
        |reason: Option<&'static str>, start_failure: Option<String>| ExecutionOutcome {
            execution_id: spec.execution_id.clone(),
            end: End::not_started(),
            stdout: Vec::new(),
            stderr: Vec::new(),
            exit_code: None,
            model_cut: "none",
            start_failure,
            not_started_reason: reason,
            stats: ProcessStats::default(),
            proof: None,
            static_checks: None,
        };

    if abort_flag.load(Ordering::Acquire) {
        return not_started(Some("aborted"), None);
    }
    if spec
        .deadline
        .is_some_and(|d| d.saturating_duration_since(Instant::now()).is_zero())
    {
        return not_started(Some("deadline"), None);
    }

    let args = adapter.args_for(spec);
    let started = Instant::now();
    let mut cmd = Command::new(executable);
    cmd.args(&args)
        .env_clear()
        .envs(adapter.envs_for(spec))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }

    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            return not_started(None, Some(format!("道具を起動できない（{e}）")));
        }
    };
    let pgid = child.id();

    // 標準入力へ query を書いて閉じる（broken pipe は無視）
    if let Some(mut stdin) = child.stdin.take() {
        let query_bytes = spec.query.as_bytes().to_vec();
        thread::spawn(move || {
            let _ = stdin.write_all(&query_bytes);
            let _ = stdin.flush();
        });
    }

    let stop_sampling = Arc::new(AtomicBool::new(false));
    let stats_arc = Arc::new(Mutex::new(ProcessStats::default()));
    let stats_sampler = Arc::clone(&stats_arc);
    let stop_sampler = Arc::clone(&stop_sampling);
    let sampler_handle = thread::spawn(move || {
        while !stop_sampler.load(Ordering::Acquire) {
            if let Some((rss, cpu_ms)) = sample_ps(pgid) {
                if stop_sampler.load(Ordering::Acquire) {
                    break;
                }
                if let Ok(mut st) = stats_sampler.lock() {
                    st.sampled = true;
                    st.peak_rss_bytes = Some(st.peak_rss_bytes.map_or(rss, |cur| cur.max(rss)));
                    st.cpu_time_ms = Some(cpu_ms);
                }
            }
            thread::sleep(Duration::from_millis(MEMORY_SAMPLE_MS));
        }
    });

    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();
    let stderr_handle = thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(mut err) = stderr_pipe {
            let _ = err.read_to_end(&mut buf);
        }
        buf
    });

    let sm = Mutex::new(ExecutionStateMachine::new(spec, adapter));
    let mut exit_code: Option<i32> = None;

    thread::scope(|scope| {
        let sm_ref = &sm;
        scope.spawn(move || {
            let Some(mut out) = stdout_pipe else {
                return;
            };
            let mut chunk = [0u8; 8192];
            loop {
                let n = match out.read(&mut chunk) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => n,
                };
                let should_kill = {
                    let mut guard = sm_ref.lock().unwrap();
                    guard.on_stdout(&chunk[..n])
                };
                if should_kill {
                    kill_tree(pgid);
                }
            }
        });

        loop {
            match child.try_wait() {
                Ok(Some(status)) => {
                    exit_code = status.code();
                    break;
                }
                Ok(None) => {
                    if adapter.enforces_tool_limit()
                        && started.elapsed() >= Duration::from_secs(spec.tool_time_limit_seconds)
                        && sm.lock().unwrap().on_tool_limit()
                    {
                        kill_tree(pgid);
                    }
                    let hit_abort = abort_flag.load(Ordering::Acquire);
                    let hit_deadline = spec.deadline.is_some_and(|d| Instant::now() >= d);
                    if hit_abort || hit_deadline {
                        let should_kill = {
                            let mut guard = sm.lock().unwrap();
                            if hit_deadline {
                                guard.on_deadline()
                            } else {
                                guard.on_abort()
                            }
                        };
                        if should_kill {
                            kill_tree(pgid);
                        }
                    }
                    thread::sleep(Duration::from_millis(5));
                }
                Err(_) => {
                    kill_group(pgid);
                    break;
                }
            }
        }
        // 終了後は残存する子孫プロセスも確実に止める
        kill_group(pgid);
    });

    stop_sampling.store(true, Ordering::Release);
    let _ = sampler_handle.join();
    let stderr = stderr_handle.join().unwrap_or_default();

    let mut stats = stats_arc.lock().unwrap().clone();
    stats.elapsed_ms = Some(started.elapsed().as_millis() as u64);

    let mut sm_owned = sm.into_inner().unwrap();
    sm_owned.on_stderr(&stderr);
    let mut outcome = sm_owned.finish(exit_code, None, stats);
    adapter.settle(spec, &mut outcome);
    outcome
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::adapter_z3::Z3Adapter;
    use crate::verdict::classify_check;
    use std::fs;
    use std::path::PathBuf;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_dir(prefix: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir =
            std::env::temp_dir().join(format!("fm4-proc-{prefix}-{}-{nanos}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[cfg(unix)]
    fn write_executable_script(path: &Path, body: &str) {
        use std::os::unix::fs::PermissionsExt;
        fs::write(path, body).unwrap();
        let mut perms = fs::metadata(path).unwrap().permissions();
        perms.set_mode(0o755);
        fs::set_permissions(path, perms).unwrap();
    }

    #[test]
    fn parse_ps_rss_time_handles_standard_formats() {
        assert_eq!(
            parse_ps_rss_time("1024 00:01.50"),
            Some((1024 * 1024, 1500))
        );
        assert_eq!(
            parse_ps_rss_time("2048 01:02:03"),
            Some((2048 * 1024, (3600 + 120 + 3) * 1000))
        );
        assert_eq!(
            parse_ps_rss_time("512 1-00:00:10"),
            Some((512 * 1024, (86400 + 10) * 1000))
        );
        assert_eq!(parse_ps_rss_time("invalid"), None);
    }

    #[cfg(unix)]
    #[test]
    fn run_process_enforces_absolute_deadline_and_handles_missing_binary() {
        let dir = temp_dir("deadline");
        let sleeper = dir.join("fake-slow-z3.sh");
        write_executable_script(&sleeper, "#!/bin/sh\n/bin/sleep 5\necho unsat\n");

        let z3 = Z3Adapter;
        let spec = ExecutionSpec {
            execution_id: "slow1".into(),
            kind: "contract".into(),
            query: "(check-sat)\n".into(),
            with_model: false,
            expected: "unsat".into(),
            tool_time_limit_seconds: 30,
            deadline: Some(Instant::now() + Duration::from_millis(120)),
            job: None,
        };
        let out = run_process(&sleeper, &spec, &z3, &Arc::new(AtomicBool::new(false)));
        assert_eq!(out.end.stopped_by.as_deref(), Some("時間"));
        assert_eq!(out.end.time_limit_hit.as_deref(), Some("依頼元"));
        assert_eq!(classify_check(&out.end).unwrap(), "時間切れ");
        assert!(out.stats.elapsed_ms.unwrap() < 2000);

        // すでに過ぎた絶対期限 → 起動せずに not_started("deadline")
        let expired_spec = ExecutionSpec {
            deadline: Some(Instant::now()),
            ..spec.clone()
        };
        let out_exp = run_process(
            &sleeper,
            &expired_spec,
            &z3,
            &Arc::new(AtomicBool::new(false)),
        );
        assert!(!out_exp.end.started);
        assert_eq!(out_exp.not_started_reason, Some("deadline"));

        // 存在しないバイナリ → 起動失敗（NOT_STARTED_END）
        let missing = dir.join("no-such-binary");
        let fresh_spec = ExecutionSpec {
            deadline: Some(Instant::now() + Duration::from_secs(5)),
            ..spec
        };
        let out_miss = run_process(
            &missing,
            &fresh_spec,
            &z3,
            &Arc::new(AtomicBool::new(false)),
        );
        assert!(!out_miss.end.started);
        assert!(out_miss.start_failure.is_some());

        let _ = fs::remove_dir_all(&dir);
    }
}
