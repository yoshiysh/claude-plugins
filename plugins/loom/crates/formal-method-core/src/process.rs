//! 子プロセスの起動・プロセスグループ停止・単調時計タイムアウト・出力上限・資源標本（FM-4 #295）。
//!
//! - 道具は絶対パス・空環境（`env_clear()`。要る変数は adapter の `envs_for`）・新しいプロセスグループ（`process_group(0)`）で起動する。
//! - タイムアウトは `std::time::Instant` の絶対期限で監視し、終了・停止時はプロセスグループごと停止する。
//! - 終わり方の決定は `scheduler::ExecutionStateMachine` に一本化する。
//! - 常駐メモリ（道具と全ての子孫の合計）と CPU 時間（道具だけ）は `ps` で標本を取り、メモリが上限を超えたら止める。

use crate::adapter_z3::find_executable;
use crate::scheduler::ExecutionStateMachine;
use crate::solver::{
    ExecutionOutcome, ExecutionSpec, MEMORY_LIMIT_BYTES, MEMORY_SAMPLE_MS, MemoryLimitHit,
    ProcessStats, SolverAdapter,
};
use crate::verdict::End;
use std::collections::BTreeMap;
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

/// 全プロセスの `columns` の一覧。`ps` を読めなければ `None`。
fn ps_all(columns: &str) -> Option<String> {
    let output = Command::new(find_executable("ps", None)?)
        .args(["-A", "-o", columns])
        .env_clear()
        .env("LC_ALL", "C")
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    output
        .status
        .success()
        .then(|| String::from_utf8_lossy(&output.stdout).into_owned())
}

/// `(pid, ppid)` の一覧から、`root` とその全ての子孫の pid を `root` を先頭にして返す。
fn tree(root: u32, pairs: &[(u32, u32)]) -> Vec<u32> {
    let mut found = vec![root];
    let mut at = 0;
    while at < found.len() {
        let parent = found[at];
        for (pid, ppid) in pairs {
            if *ppid == parent && !found.contains(pid) {
                found.push(*pid);
            }
        }
        at += 1;
    }
    found
}

/// 行の先頭の `pid ppid` と、残り。
fn split_pid_ppid(line: &str) -> Option<(u32, u32, &str)> {
    let (pid, rest) = line.trim_start().split_once(char::is_whitespace)?;
    let rest = rest.trim_start();
    let (ppid, rest) = rest.split_once(char::is_whitespace).unwrap_or((rest, ""));
    Some((pid.parse().ok()?, ppid.parse().ok()?, rest))
}

/// `root` の子孫の pid。`ps` を読めなければ空。
fn descendants(root: u32) -> Vec<u32> {
    let listing = ps_all("pid=,ppid=").unwrap_or_default();
    let pairs: Vec<(u32, u32)> = listing
        .lines()
        .filter_map(split_pid_ppid)
        .map(|(pid, ppid, _)| (pid, ppid))
        .collect();
    tree(root, &pairs).split_off(1)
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

/// `ps -A -o pid=,ppid=,rss=,time=` の一覧から、`root` と子孫の常駐メモリの合計と、`root` の CPU 時間を
/// `(rss_bytes, cpu_ms)` で返す。`root` の行が無ければ `None`。
fn parse_ps_tree(listing: &str, root: u32) -> Option<(u64, u64)> {
    let mut pairs = Vec::new();
    let mut usage = BTreeMap::new();
    for (pid, ppid, rest) in listing.lines().filter_map(split_pid_ppid) {
        if let Some(u) = parse_ps_rss_time(rest) {
            pairs.push((pid, ppid));
            usage.insert(pid, u);
        }
    }
    let (_, cpu_ms) = *usage.get(&root)?;
    let rss = tree(root, &pairs).iter().map(|pid| usage[pid].0).sum();
    Some((rss, cpu_ms))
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
/// 道具と子孫の常駐メモリの合計が `MEMORY_LIMIT_BYTES` を超えたら止める。
pub fn run_process(
    executable: &Path,
    spec: &ExecutionSpec,
    adapter: &dyn SolverAdapter,
    abort_flag: &Arc<AtomicBool>,
) -> ExecutionOutcome {
    run_process_with_limit(executable, spec, adapter, abort_flag, MEMORY_LIMIT_BYTES)
}

fn run_process_with_limit(
    executable: &Path,
    spec: &ExecutionSpec,
    adapter: &dyn SolverAdapter,
    abort_flag: &Arc<AtomicBool>,
    memory_limit_bytes: u64,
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

    let stop_sampling = AtomicBool::new(false);
    let stats_shared = Mutex::new(ProcessStats::default());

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

        // 観測した超過は、道具が同時に終わっていても `finish` の前に必ず伝わる（scope がこのスレッドを待つ）
        scope.spawn(|| {
            while !stop_sampling.load(Ordering::Acquire) {
                let sample = ps_all("pid=,ppid=,rss=,time=").and_then(|l| parse_ps_tree(&l, pgid));
                if let Some((rss, cpu_ms)) = sample {
                    let over = rss > memory_limit_bytes;
                    {
                        let mut st = stats_shared.lock().unwrap();
                        st.sampled = true;
                        st.peak_rss_bytes = Some(st.peak_rss_bytes.map_or(rss, |cur| cur.max(rss)));
                        st.cpu_time_ms = Some(cpu_ms);
                        if over {
                            st.memory_limit_hit = Some(MemoryLimitHit {
                                detected_by: "実行側",
                                limit_bytes: memory_limit_bytes,
                            });
                        }
                    }
                    if over && sm_ref.lock().unwrap().on_memory_limit() {
                        kill_tree(pgid);
                    }
                }
                thread::sleep(Duration::from_millis(MEMORY_SAMPLE_MS));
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
        stop_sampling.store(true, Ordering::Release);
    });

    let stderr = stderr_handle.join().unwrap_or_default();

    let mut stats = stats_shared.into_inner().unwrap();
    stats.elapsed_ms = Some(started.elapsed().as_millis() as u64);

    let mut sm_owned = sm.into_inner().unwrap();
    sm_owned.on_stderr(&stderr);
    let mut outcome = sm_owned.finish(exit_code, None, stats);
    if outcome.stats.memory_limit_hit.is_none() {
        outcome.stats.memory_limit_hit =
            adapter.own_memory_limit_hit(&outcome.stdout, outcome.exit_code);
    }
    adapter.settle(spec, &mut outcome);
    outcome
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::adapter_z3::Z3Adapter;
    use crate::solver::MemoryLimitHit;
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

    #[test]
    fn parse_ps_tree_adds_up_every_descendant_and_reads_the_cpu_of_the_root() {
        // 孫が親より先の行にあり、無関係な pid（400 とその子）が混ざる
        let listing = [
            "    1     0  9000   9:00.00",
            "  300   200  4000   0:30.00",
            "  100     1  1000   0:01.50",
            "  400     1 70000   5:00.00",
            "  401   400 80000   5:00.00",
            "  200   100  2000   0:20.00",
            "  201   100   500   0:10.00",
        ]
        .join("\n");
        assert_eq!(parse_ps_tree(&listing, 100), Some((7500 * 1024, 1500)));
        // 根の行が無い（子だけ残っている、出力が空）
        assert_eq!(parse_ps_tree("200 100 2000 0:20.00\n", 100), None);
        assert_eq!(parse_ps_tree("", 100), None);
    }

    /// 起動した sh でなく、その子の awk がメモリを持つ道具。根だけを測ると 20 秒後に自分で終わる。
    #[cfg(unix)]
    #[test]
    fn a_child_over_the_memory_limit_stops_the_run_and_its_answer_is_not_taken() {
        // awk の文字列は 64 MiB 以上、sh の常駐メモリは数 MiB
        const LIMIT: u64 = 48 * 1024 * 1024;
        const HOLD_MEMORY: &str = r#"/usr/bin/awk 'BEGIN {
  s = "x"; while (length(s) < 67108864) s = s s
  system("/bin/sleep 20"); print length(s)
}' > /dev/null &
wait
"#;
        let dir = temp_dir("memory");
        for (answer, with_model) in [("", false), ("echo sat", true)] {
            let tool = dir.join(format!("fake-z3-{with_model}.sh"));
            write_executable_script(&tool, &format!("#!/bin/sh\n{answer}\n{HOLD_MEMORY}"));
            let spec = ExecutionSpec {
                execution_id: "memory".into(),
                kind: "property".into(),
                query: "(check-sat)\n".into(),
                with_model,
                expected: "unsat".into(),
                tool_time_limit_seconds: 60,
                deadline: Some(Instant::now() + Duration::from_secs(60)),
                job: None,
            };
            let abort = Arc::new(AtomicBool::new(false));
            let out = run_process_with_limit(&tool, &spec, &Z3Adapter, &abort, LIMIT);
            assert_eq!(out.end, End::stopped("その他", None, false), "{answer:?}");
            assert_eq!(classify_check(&out.end).unwrap(), "未実行", "{answer:?}");
            let hit = MemoryLimitHit {
                detected_by: "実行側",
                limit_bytes: LIMIT,
            };
            assert_eq!(out.stats.memory_limit_hit, Some(hit), "{answer:?}");
            assert!(out.stats.peak_rss_bytes.unwrap() > LIMIT, "{answer:?}");
            assert!(out.stats.elapsed_ms.unwrap() < 10_000, "{answer:?}");
        }
        let _ = fs::remove_dir_all(&dir);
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
