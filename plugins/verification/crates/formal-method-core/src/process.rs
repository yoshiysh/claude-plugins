//! 子プロセスの起動・プロセスグループ停止・単調時計タイムアウト・出力上限・資源標本（FM-4 #295）。
//!
//! - 道具は絶対パス・空環境（`env_clear()`）・新しいプロセスグループ（`process_group(0)`）で起動する。
//! - タイムアウトは `std::time::Instant`（単調時計）で監視し、終了・停止時はプロセスグループごと停止する。
//! - 常駐メモリと CPU 時間は `ps -o rss=,time=` で標本を取る（記録のためだけで、標本では止めない）。

use crate::adapter_z3::find_executable;
use crate::solver::{
    ExecutionOutcome, ExecutionSpec, MEMORY_SAMPLE_MS, ProcessStats, SolverAdapter,
    TOOL_OUTPUT_MAX_BYTES,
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

struct SharedState {
    decided: Option<End>,
    answer: Option<String>,
    first_line_seen: bool,
    model_cut: &'static str,
    stdout: Vec<u8>,
}

/// 1 回のソルバ実行を OS プロセスとして起動し、単調時計タイムアウト・出力上限・プロセスグループ停止を適用して完了まで待つ。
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
        };

    if abort_flag.load(Ordering::Acquire) {
        return not_started(Some("aborted"), None);
    }
    if spec.deadline_ms == Some(0) {
        return not_started(Some("deadline"), None);
    }

    let args = adapter.args_for(spec);
    let started = Instant::now();
    let mut cmd = Command::new(executable);
    cmd.args(&args)
        .env_clear()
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

    let shared = Arc::new(Mutex::new(SharedState {
        decided: None,
        answer: None,
        first_line_seen: false,
        model_cut: "none",
        stdout: Vec::new(),
    }));

    // stdout 読み取りスレッド（上限・先頭答え行を監視）
    let stdout_pipe = child.stdout.take();
    let shared_out = Arc::clone(&shared);
    let with_model = spec.with_model;
    // adapter の first_answer_line を stdout スレッドでも使えるよう、
    // ここでは一般的な改行検出を行い、判定だけ親で行うのではなく、
    // `first_line_fn` を使わず `Z3` 互換の判定を trait 経由にするため scoped thread を使う。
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

    let stderr_pipe = child.stderr.take();
    let stderr_handle = thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(mut err) = stderr_pipe {
            let _ = err.read_to_end(&mut buf);
        }
        buf
    });

    let mut exit_code: Option<i32> = None;

    thread::scope(|scope| {
        let shared_reader = Arc::clone(&shared);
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
                let bytes = &chunk[..n];
                let mut st = shared_reader.lock().unwrap();
                if st.decided.is_some() {
                    continue;
                }
                let room = TOOL_OUTPUT_MAX_BYTES.saturating_sub(st.stdout.len());
                let keep_len = bytes.len().min(room);
                if keep_len > 0 {
                    st.stdout.extend_from_slice(&bytes[..keep_len]);
                }
                let overflow = bytes.len() > room;
                if with_model
                    && !st.first_line_seen
                    && let Some(fl) = adapter.first_answer_line(&st.stdout)
                {
                    st.first_line_seen = true;
                    if let Some(ans) = fl.answer
                        && fl.newline_at < TOOL_OUTPUT_MAX_BYTES
                    {
                        st.answer = Some(ans);
                    }
                }
                if overflow {
                    if with_model && st.answer.is_some() {
                        st.model_cut = "truncated";
                    } else {
                        st.decided = Some(End::stopped("その他", None, true));
                        drop(st);
                        kill_group(pgid);
                    }
                }
            }
        });

        // 監視ループ（単調時計デッドライン & abort_flag）
        let deadline = spec.deadline_ms.map(Duration::from_millis);
        loop {
            match child.try_wait() {
                Ok(Some(status)) => {
                    exit_code = status.code();
                    break;
                }
                Ok(None) => {
                    let hit_abort = abort_flag.load(Ordering::Acquire);
                    let hit_deadline = deadline.is_some_and(|d| started.elapsed() >= d);
                    if hit_abort || hit_deadline {
                        let mut st = shared.lock().unwrap();
                        if st.decided.is_none() {
                            if with_model && let Some(ans) = st.answer.clone() {
                                if st.model_cut == "none" {
                                    st.model_cut = "stopped_after_answer";
                                }
                                let (tr, tlh) = adapter.answer_result(&ans, &spec.expected);
                                st.decided = Some(End {
                                    started: true,
                                    tool_result: tr.to_string(),
                                    abnormal_exit: false,
                                    unreadable_output: false,
                                    stopped_by: None,
                                    time_limit_hit: tlh.map(String::from),
                                });
                            } else if hit_deadline {
                                st.decided = Some(End::stopped("時間", Some("依頼元"), false));
                            } else {
                                st.decided = Some(End::stopped("その他", None, false));
                            }
                            drop(st);
                            kill_group(pgid);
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
        let _ = shared_out;
    });

    stop_sampling.store(true, Ordering::Release);
    let _ = sampler_handle.join();
    let stderr = stderr_handle.join().unwrap_or_default();

    let mut stats = stats_arc.lock().unwrap().clone();
    stats.elapsed_ms = Some(started.elapsed().as_millis() as u64);

    let st = shared.lock().unwrap();
    let end = st.decided.clone().unwrap_or_else(|| {
        adapter.decode_end(&st.stdout, exit_code, spec.with_model, &spec.expected)
    });

    ExecutionOutcome {
        execution_id: spec.execution_id.clone(),
        end,
        stdout: st.stdout.clone(),
        stderr,
        exit_code,
        model_cut: st.model_cut,
        start_failure: None,
        not_started_reason: None,
        stats,
    }
}
